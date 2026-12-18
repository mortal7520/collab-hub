import { createHash } from 'node:crypto';

export const commands = [
  {name:'evidence', description:'为上一条探索补充缺少的依据', argumentHint:'材料'},
  {name:'plan', description:'预览怎样组队，不调用成员', argumentHint:'目标'},
  {name:'status', description:'查看本项目和可用成员'},
  {name:'progress', description:'查最后一次委托或指定回执，不重派', argumentHint:'[goal:编号]'},
  {name:'explore', description:'从上次候选中选一个未解问题继续', argumentHint:'序号'},
];

function parse(prompt) {
  const {input} = prompt;
  if (prompt.delivery === 'steer' || prompt.outputSchema) throw Error('当前仅支持新目标与查询');
  if (input.type === 'command') return [input.name, (input.arguments??'').trim()];
  if (input.type !== 'message' || input.content.some(p=>p.type!=='text')) throw Error('请只发送文本目标');
  const text = input.content.map(p=>p.text).join('\n').trim();
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text);
  return m ? [m[1],m[2]] : ['team',text];
}

export function progress(task) {
  if (!task) throw Error('该项目没有此回执');
  const h = task.handoff;
  const label = task.active>0 ? '团队正在处理' : task.status==='candidate' ? '候选已形成' : task.status;
  return ['**'+label+'** · '+task.id, h && [h.work,h.next,h.delivery].join(' · '),
    '活动步骤 '+task.active+' · 可用分支 '+task.usable].filter(Boolean).join('\n\n');
}

export function prepare(prompt, cwd, memory, member) {
  const [name,text] = parse(prompt);
  const display = name === 'team' ? text : ('/'+name+' '+text).trim();
  if (!prompt.clientMessageId) throw Error('缺少消息标识，未派发');
  const project = {project_dir:cwd};
  if (name==='status' && !text) return {display, async query(call) {
    const {version,agents,counts} = await call('collab_status',project);
    const ready = agents.filter(a=>a.enabled && a.execution_ready===true).map(a=>a.id);
    const online = agents.filter(a=>a.enabled && a.status==='online' && a.execution_ready==null).map(a=>a.id);
    return 'CollabHub '+version+' · 本项目进行中 '+counts.active+' · 待核 '+counts.uncertain+
      '\n\n可执行成员 · '+(ready.join('、') || '尚未确认')+'\n\n在线，执行能力待验证 · '+online.join('、');
  }};
  if (member && name==='progress') {
    if (!text && memory.waiting) return {display, async query(call) {
      const {counts}=await call('collab_status',project);
      return '同一项目 · 执行中 '+counts.active+' · 送达待核 '+counts.uncertain+'\n\n成员请求 · '+memory.waiting+'\n\n尚未收到任务编号。请查原回执，勿重复发送。';
    }};
    if (text || !memory.task) throw Error('当前会话尚无成员回执');
    return {display, async query(call) {
      const {task} = await call('collab_poll',{task_id:memory.task});
      if (!task || task.member!==member || task.project_dir!==cwd) throw Error('项目或成员不匹配');
      return memberText(task);
    }};
  }
  if (name==='progress') {
    const id = text.replace(/^goal:/,'') || memory.last;
    if (!/^[\w.-][\w.:-]{0,95}$/.test(id||'')) throw Error('请提供当前项目的回执编号');
    return {display, async query(call) {
      return progress((await call('collab_poll',{...project,task_id:'goal:'+id,handoff:true})).task);
    }};
  }
  const request = { ...project, team:true, execute:name!=='plan' };
  if (name==='evidence') {
    if (!text || text.length>12000 || !memory.gap || member) throw Error('需要上一次探索的缺口及有效材料');
    request.request_id = memory.gap.id;
    request.from_team = memory.gap.parent;
    request.evidence = text;
  } else if (name==='explore') {
    const ref = memory.branches?.[Number(text)-1];
    if (!/^[1-9]\d*$/.test(text) || !ref) throw Error('请选择上一次候选列出的问题序号');
    request.from_team = memory.parent;
    request.request_id = ref;
  } else {
    if (!['team','plan'].includes(name) || !text) throw Error('请输入目标或使用 /plan、/status、/progress、/explore');
    request.goal = text;
    request.request_id = 'paseo.'+createHash('sha256').update(JSON.stringify([memory.nativeSessionId,prompt.clientMessageId])).digest('hex');
  }
  if (member && request.execute) {
    if (name!=='team') throw Error('仅团队模式支持问题分支');
    return {display,request:{prompt:text, project_dir:cwd, intent:'review', role:'researcher',
      request_id:request.request_id, member, allow_failover:false, use_worktree:false, execute:true}};
  }
  return {display,request};
}

export function render(r) {
  if (r.status==='preview') return '组队预览 · 只读\n\n统筹 '+r.planner+' · 协作 '+r.worker+
    ' · 问题容量 '+r.question_capacity+'\n\n未调用成员。直接发送目标即可开始。';
  const questions = (r.explorations||[]).map((x,i)=>String(i+1)+'. '+x.question);
  return [r.status==='candidate' ? '**团队候选 · 尚未交付**' : '**'+r.status+'**',
    r.output, r.stop || (r.status==='capability_gap' && r.decisions?.at(-1)?.reason),
    r.evidence_request_id && '可用 /evidence 补充依据。', questions.length && '值得继续的问题 · /explore 序号\n\n'+questions.join('\n')].filter(Boolean).join('\n\n');
}

export function memberText(task) {
  let output = task.status==='completed' ? task.result_text : task.error_code;
  if (task.member==='muse' && typeof output==='string' && output.trimStart().startsWith('{')) {
    try {
      const body=JSON.parse(output);
      if (body.task_id===task.id && body.status==='completed' && typeof body.result==='string' && body.result.trim()) {
        output=[body.result,body.evidence && '依据 · '+body.evidence,
          body.blockers?.length && '未解决 · '+body.blockers.join('、')].filter(Boolean).join('\n\n');
      }
    } catch { /* Unstructured responses stay intact. */ }
  }
  return [task.member+' · '+task.id+' · '+task.status, output || '尚无正文，使用 /progress 查原任务'].join('\n\n');
}
