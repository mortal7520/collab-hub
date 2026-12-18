import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { commands, prepare, render, progress, memberText } from './team.mjs';
import { connect } from './transport.mjs';

const supported = ['prompt.message','prompt.command','session.persistence'];
const catalog = { models:[{id:'team',label:'CollabHub Team'}], defaultModel:'team',
  modes:[{id:'review',label:'只读协作'}], defaultMode:'review' };

export function connection(request, open = connect, member) {
  if (!request.versions.includes(1)) throw Error('Paseo provider v1 required');
  const capabilities = supported.filter(x=>request.capabilities.includes(x));
  const sessions = new Map(), listeners = new Set();
  let closed = false;
  const emit = e => { if (!closed) for (const fn of listeners) fn(e); };
  function begin(q) {
    const {sessionId, config, persistence} = q;
    if (sessions.has(sessionId) || config.wrap?.length || !isAbsolute(config.cwd)) throw Error('Unsupported launch');
    const cwd = realpathSync(config.cwd);
    const prior = persistence?.data;
    if (persistence && (persistence.version!==1 || prior?.cwd!==cwd || !prior.nativeSessionId)) throw Error('项目与原会话不匹配');
    if (prior && prior.member!==member) throw Error('会话不能在不同成员间复用');
    const data = prior ? {...prior} : {nativeSessionId:randomUUID(),cwd,...(member?{member}:{})};
    const s = {cwd,data};
    sessions.set(sessionId,s);
    emit({type:'session.opened',requestId:q.requestId,sessionId,capabilities,restoration:'core',
      cwd:config.cwd,title:config.title,persistence:{version:1,data:{...data}}});
    emit({type:'session.commands',sessionId,commands:member?commands.filter(c=>['progress','status'].includes(c.name)):commands});
    emit({type:'session.ready',requestId:q.requestId,sessionId});
  }
  async function turn(q,s) {
    const {sessionId,prompt} = q;
    const {clientMessageId} = prompt;
    const publish = e => { if (sessions.get(sessionId)===s) emit({...e,sessionId}); };
    const result = value => publish({type:'session.prompt_result',clientMessageId,result:value});
    let job;
    try {
      job = prepare(prompt,s.cwd,s.data,member);
      if (s.busy || (s.pending && !job.query)) throw Error('团队正在处理上一个目标');
      if (member && job.request?.execute===false) throw Error('请在 CollabHub 团队模式预览分工');
    } catch(e) { result({type:'failed',error:{message:e.message}}); return; }
    const turnId = randomUUID();
    const item = (type,text) => publish({type:'timeline.item', item:{type,id:randomUUID(),text,
      ...(type==='user_message'?{clientMessageId}:{})}});
    const finish = (state,error) => publish({type:'session.turn',turnId,state,...(error?{error}:{})});
    const save = () => {
      if (capabilities.includes('session.persistence')) publish({type:'session.persistence',persistence:{version:1,data:{...s.data}}});
    };
    s.busy = turnId;
    if (member && job.request) s.pending=true;
    item('user_message',job.display);
    result({type:'turn',turnId});
    publish({type:'session.turn',turnId,state:'started'});
    let rpc, timer;
    try {
      rpc = open(s.cwd);
      if (job.query) {
        const reply=await job.query(rpc.call);
        if (s.busy!==turnId) return;
        item('assistant_message',reply);
      }
      else {
        const r = job.request;
        if (r.execute && member) {
          s.data.waiting=r.request_id;
          save();
          item('assistant_message','正在联系 '+member+' · '+r.request_id);
        }
        if (r.execute && !member) {
          s.data.last = r.request_id;
          save();
          item('assistant_message','只读协作中 · /progress goal:'+r.request_id);
          let reading=false, previous='';
          timer = setInterval(async()=>{
            if (reading || s.busy!==turnId || closed || !sessions.has(sessionId)) return;
            reading=true;
            try {
              const {task} = await rpc.call('collab_poll',{project_dir:s.cwd,task_id:'goal:'+r.request_id});
              const line = progress(task);
              if (s.busy===turnId && line!==previous) item('assistant_message',line);
              previous=line;
            } catch { /* A goal can be unclaimed while the planner starts. */ }
            finally { reading=false; }
          },5000);
        }
        const response = await rpc.call('collab_run',r);
        if (member) {
          const task = response.task;
          if (task && task.member!==member) throw Error('成员不匹配');
          const taskId=task?.id || response.task_id;
          if (taskId) {
            s.data.task=taskId;
            delete s.data.waiting;
            save();
          }
          if (s.busy!==turnId) return;
          if (response.replayed) throw Error('已存在相同委托，请用 /progress 查看原任务');
          if (!task) throw Error('缺少成员回执');
          item('assistant_message',memberText(task));
          if (task.status!=='completed' || !task.result_text?.trim()) {
            finish('failed',{message:task.error_code || task.status}); return;
          }
          finish('completed'); return;
        }
        if (s.busy!==turnId) return;
        if (r.execute && (response.status==='candidate' || response.status==='capability_gap')) {
          if (response.evidence_request_id) s.data.gap={parent:r.from_team,id:response.evidence_request_id};
          else delete s.data.gap;
          s.data.parent = r.request_id;
          s.data.branches = (response.explorations||[]).map(x=>x.request_id);
          save();
        }
        item('assistant_message',render(response));
        if (response.status!=='preview' && response.status!=='candidate') {
          finish('failed',{message:response.stop||response.status||'未取得候选'}); return;
        }
      }
      finish('completed');
    } catch(e) { if (s.busy===turnId) finish('failed',{message:e.message}); }
    finally {
      if (member && job.request) s.pending=false;
      clearInterval(timer);
      if (s.busy===turnId) s.busy=null;
      rpc?.close();
    }
  }
  return {
    version:1,capabilities,
    onEvent(fn) { listeners.add(fn); return ()=>listeners.delete(fn); },
    async send(q) {
      if (closed) throw Error('Closed');
      const {sessionId,requestId} = q;
      if (q.type==='catalog') {
        const info = member ? {...catalog,models:[{id:member,label:member}],defaultModel:member} : catalog;
        return emit({type:'catalog',requestId,catalog:info});
      }
      if (q.type==='session.open') return begin(q);
      const s=sessions.get(sessionId);
      if (!s) throw Error('Unknown session');
      if (q.type==='session.prompt') { void turn(q,s); return; }
      if (q.type==='session.close') {
        sessions.delete(sessionId);
        emit({type:'session.closed',sessionId});
      } else if (q.type==='session.interrupt') {
        if (s.busy) {
          emit({type:'session.notice',sessionId,notice:{id:randomUUID(),severity:'info',
            title:'已停止等待。原任务仍由 CollabHub 执行，使用 /progress 查询。'}});
          emit({type:'session.turn',sessionId,turnId:s.busy,state:'canceled'});
          s.busy=null;
        }
      } else throw Error('Unsupported input '+q.type);
      emit({type:'request.completed',requestId});
    },
    async close() {closed=true;listeners.clear();sessions.clear();},
  };
}
