import fs from 'node:fs';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { INTEGRATIONS, MAX_PROMPT_BYTES, resolveProjectDir, loadPolicy } from './config.mjs';
import { consumeApprovalTx, createApprovalRequest, evaluateExecutionGates } from './approval-gates.mjs';
import { evaluateBudget } from './budget.mjs';
import { redactArtifactSecrets } from './artifacts.mjs';
import { assertFleetNotPaused } from './executors.mjs';
import { cliRegistry, isSessionId, probeCliProvider, runProviderTurn } from './cli-session-drivers.mjs';

const fail = (code,message,extra={}) => Object.assign(new Error(message),{code,...extra});
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const channelPrefix = 'cli-session/';

function linkedWorktree(dir) {
  // A normal checkout (including a repository with --separate-git-dir) or
  // a hand-written gitfile must not become a provider's writable root.
  const real=file=>fs.realpathSync.native(file);
  const gitfile=path.join(dir,'.git');
  try {
    if(!fs.lstatSync(gitfile).isFile()) return null;
    const env=Object.fromEntries(Object.entries(process.env).filter(([key])=>!/^GIT_/i.test(key)));
    const git=(...args)=>execFileSync('git',['-C',dir,...args],{env,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','ignore'],timeout:4000}).trim();
    const top=real(git('rev-parse','--show-toplevel'));
    const admin=real(git('rev-parse','--absolute-git-dir'));
    const common=real(git('rev-parse','--path-format=absolute','--git-common-dir'));
    if(top!==real(dir) || path.dirname(admin)!==real(path.join(common,'worktrees')) ||
       real(fs.readFileSync(path.join(admin,'gitdir'),'utf8').trim())!==real(gitfile)) return null;
    const st=fs.statSync(dir,{bigint:true});
    return digest([top,admin,common,String(st.dev),String(st.ino)]);
  } catch {return null;}
}

function receipt(row) {
  const {request_id,intent,ephemeral=false} = JSON.parse(row.meta_json);
  return {request_id, intent:intent??'review', role:row.role, ephemeral, resumable:!ephemeral, provider:row.member, runtime:row.channel.slice(channelPrefix.length), project_dir:row.project_dir,
    session_id:row.session_id, state:row.state, created_at:row.session_created_at ?? row.created_at, updated_at:row.updated_at,
    ...(row.error_code ? {error_code:row.error_code} : {})};
}

function respond(action,row) {
  return {ok:row.state === 'completed',action,request_id:JSON.parse(row.meta_json).request_id,session:receipt(row),
    ...(row.result_text !== null ? {result:row.result_text} : {})};
}

function checkActor(db,provider,dir,approvalId,gateInput,needsApproval) {
  assertFleetNotPaused(db);
  const cooldown = db.prepare('SELECT cooldown_until,cooldown_channel FROM member_status WHERE member=?').get(provider);
  if (Date.parse(cooldown?.cooldown_until) > Date.now() &&
      (!cooldown.cooldown_channel || cooldown.cooldown_channel === provider+'-cli' || cooldown.cooldown_channel === gateInput.extra.channel)) {
    throw fail('PROVIDER_COOLDOWN','CLI provider is in cooldown');
  }
  const gate = evaluateExecutionGates(db,{...gateInput,approvalId});
  if(gate.decision==='deny') throw fail(gate.code || 'EXECUTION_BRAKE_DENIED',gate.reason);
  if(gate.decision==='require_approval' || (needsApproval && !gate.consume_approval)) {
    const approval=createApprovalRequest(db,{actionType:'task_dispatch',riskLevel:gate.matched_brake?.risk_level || 'high',
      member:provider,projectDir:dir.path,summary:gateInput.title,payloadSha256:gate.payload_sha256,
      payloadPreview:{provider,project_dir:dir.path,...gateInput.extra},matchedBrakeId:gate.matched_brake?.brake_id,
      resumePayload:{cliSession:{action:gateInput.extra.action,provider,runtime:gateInput.extra.runtime,intent:gateInput.extra.intent,project_dir:dir.path,
        ...(gateInput.extra.ephemeral?{ephemeral:true}:{}), ...(gateInput.extra.role?{role:gateInput.extra.role}:{}),
        ...(gateInput.extra.session_id?{session_id:gateInput.extra.session_id}:{}),request_id:gateInput.extra.request_id,prompt:gateInput.prompt}}});
    return fail('APPROVAL_REQUIRED','Operator approval required for this exact CLI turn',{approval,request_id:gateInput.extra.request_id});
  }
  if(evaluateBudget(db,{member:provider,projectDir:dir.path}).action==='block') throw fail('BUDGET_EXCEEDED','CLI dispatch budget exceeded');
  if(gate.consume_approval) {
    consumeApprovalTx(db,{approvalId,expectedActionType:'task_dispatch',expectedPayloadSha256:gate.payload_sha256});
    if(gateInput.extra.ephemeral) db.prepare('UPDATE approval_requests SET resume_payload_json=NULL WHERE approval_id=?').run(approvalId);
  }
  return null;
}

export async function runCliSession(db,input={},deps={}) {
  const {action,provider,runtime='native',intent='review',ephemeral=false,role=ephemeral?'reviewer':'implementer',session_id:sessionId,approval_id:approvalId}=input;
  if(!['providers','create','resume','list','get'].includes(action)) throw fail('INVALID_SESSION_ACTION','Unknown session action');
  if(!['native','wsl'].includes(runtime)) throw fail('INVALID_SESSION_RUNTIME','Expected native or wsl');
  if(!['review','implement'].includes(intent)) throw fail('INVALID_SESSION_INTENT','Expected review or implement');
  if(typeof ephemeral!=='boolean' || (ephemeral && (action!=='create' || intent!=='review' || role!=='reviewer' ||
      ['session_id','resume_cursor','resumeCursor','cursor'].some(key=>input[key]!==undefined)))) {
    throw fail('INVALID_EPHEMERAL_SESSION','One-shot review requires a fresh review session without a cursor');
  }
  if(!['implementer','reviewer'].includes(role) || (role==='reviewer' && intent!=='review')) throw fail('INVALID_SESSION_ROLE','Expected a role compatible with the session intent');
  const registry=deps.registry ?? cliRegistry();
  if((provider!==undefined || !['list','providers'].includes(action)) && !registry.has(provider)) throw fail('UNKNOWN_CLI_PROVIDER','Unregistered CLI provider');
  if(action==='providers') {
    const entries=provider?[[provider,registry.get(provider)]]:[...registry];
    return {ok:true,action,providers:await Promise.all(entries.map(([id,cfg])=>(deps.probe ?? probeCliProvider)(id,cfg,runtime)))};
  }
  const settings={...deps.projectRoots};
  if(provider==='claude' && !settings.extraRoots) settings.extraRoots=loadPolicy().claudeCliAllowedRoots;
  const dir=resolveProjectDir(input.project_dir,settings);
  if(!fs.statSync(dir.path).isDirectory()) throw fail('INVALID_SESSION_PROJECT','Expected an existing directory');
  const channel=channelPrefix+runtime;
  if(action==='list') {
    const rows=db.prepare(`SELECT * FROM (SELECT member,role,channel,project_dir,session_id,state,meta_json,error_code,created_at,updated_at,
      MIN(created_at) OVER(PARTITION BY member,session_id) AS session_created_at,
      ROW_NUMBER() OVER(PARTITION BY member,session_id ORDER BY created_at DESC,rowid DESC) AS n
      FROM tasks WHERE project_dir=? AND channel=? AND (? IS NULL OR member=?) AND session_id IS NOT NULL)
      WHERE n=1 ORDER BY updated_at DESC LIMIT 200`).all(dir.path,channel,provider??null,provider??null);
    return {ok:true,action,sessions:rows.map(receipt)};
  }
  const requestId=input.request_id ?? randomUUID();
  if(typeof requestId!=='string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(requestId)) throw fail('INVALID_REQUEST_ID','Invalid request_id');
  const taskId='cli-session-'+digest([dir.path,provider,runtime,requestId]);
  const byRequest=()=>db.prepare('SELECT * FROM tasks WHERE task_id=? AND project_dir=? AND channel=? AND member=?').get(taskId,dir.path,channel,provider);
  const bySession=()=>db.prepare(`SELECT *,MIN(created_at) OVER() AS session_created_at FROM tasks
    WHERE project_dir=? AND channel=? AND member=? AND session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(dir.path,channel,provider,sessionId);
  if(action==='get' && input.request_id && sessionId===undefined) {
    const row=byRequest();
    if(!row) throw fail('UNKNOWN_SESSION_REQUEST','No matching request in this project and runtime');
    return respond(action,row);
  }
  if(action!=='create' && !isSessionId(sessionId)) throw fail('INVALID_SESSION_ID','Expected a provider session ID');
  if(action==='create' && sessionId!==undefined) throw fail('INVALID_SESSION_ID','A new session obtains its ID from the provider');
  if(action==='get') {
    const row=bySession();
    if(!row) throw fail('UNKNOWN_SESSION','Session does not belong to this project and runtime');
    return respond(action,row);
  }
  const prompt=input.prompt;
  if(typeof prompt!=='string' || !prompt.trim() || Buffer.byteLength(prompt)>MAX_PROMPT_BYTES) throw fail('INVALID_SESSION_PROMPT','Expected a nonempty prompt within the configured limit');
  const config=registry.get(provider);
  if(ephemeral && !['codex','claude'].includes(config.protocol)) throw fail('EPHEMERAL_UNSUPPORTED','Provider has no supported no-history mode');
  if(intent==='implement' && !['codex','claude'].includes(config.protocol)) throw fail('IMPLEMENT_UNSUPPORTED','Provider has no verified bounded write mode');
  const worktreeKey=intent==='implement'?linkedWorktree(dir.path):null;
  if(intent==='implement' && !worktreeKey) throw fail('LINKED_WORKTREE_REQUIRED','Implementation requires a verified linked Git worktree root');
  const identity=runtime==='wsl'?[INTEGRATIONS.wslDistro,INTEGRATIONS.wslUser]:
    [process.env.HOME,process.env.USERPROFILE,process.env.CODEX_HOME,process.env.CLAUDE_CONFIG_DIR,process.env.APPDATA];
  const extra={channel,runtime,action,intent,worktree_key:worktreeKey,session_id:sessionId??null,request_id:requestId,driver_sha256:digest([config,identity])};
  // Keep legacy requests and pending approvals byte-compatible.
  if(role!=='implementer') extra.role=role;
  if(ephemeral) extra.ephemeral=true;
  const fingerprint=digest([extra,prompt]);
  const title=`${provider} CLI session ${action}`;
  let pending;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing=byRequest();
    if(existing) {
      if(existing.payload_sha256!==fingerprint) throw fail('SESSION_REQUEST_CONFLICT','Request ID already identifies different input');
      db.exec('COMMIT');
      return respond(action,existing);
    }
    if(action==='resume') {
      const prior=bySession();
      if(!prior) throw fail('UNKNOWN_SESSION','Session does not belong to this project and runtime');
      const previous=JSON.parse(prior.meta_json);
      if(previous.ephemeral) throw fail('EPHEMERAL_SESSION','One-shot reviews cannot be resumed');
      if(prior.role!==role) throw fail('SESSION_SCOPE_CHANGED','Session role changed');
      if(previous.driver_sha256!==extra.driver_sha256) throw fail('SESSION_PROVIDER_CHANGED','Provider or runtime identity changed since this session was opened');
      if((previous.intent??'review')!==intent || (previous.worktree_key??null)!==worktreeKey) throw fail('SESSION_SCOPE_CHANGED','Session intent or worktree ownership changed');
      if(['running','uncertain'].includes(prior.state)) throw fail('SESSION_BUSY','Inspect the original request before continuing this session');
    }
    const gateInput={actionType:'task_dispatch',member:provider,role,projectDir:dir.path,title,prompt,extra};
    pending=checkActor(db,provider,dir,approvalId,gateInput,intent==='implement'||deps.requireApproval===true);
    if(!pending) {
      const now=new Date().toISOString();
      db.prepare(`INSERT INTO tasks(task_id,project_dir,member,role,channel,title,prompt,state,session_id,payload_sha256,meta_json,attempted_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,?,?)`).run(taskId,dir.path,provider,role,channel,title,
        ephemeral?'':redactArtifactSecrets(prompt).text,sessionId??null,fingerprint,JSON.stringify({request_id:requestId,driver_sha256:extra.driver_sha256,intent,worktree_key:worktreeKey,ephemeral}),now,now,now);
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  if(pending) throw pending;
  let nativeId=sessionId;
  try {
    if(worktreeKey && linkedWorktree(dir.path)!==worktreeKey) throw fail('WORKTREE_IDENTITY_CHANGED','Approved worktree no longer has the same identity');
    const onId=id=>{
      if(!isSessionId(id) || (nativeId && id!==nativeId)) throw fail('SESSION_ID_MISMATCH','Provider session identity changed');
      const guard=action==='create'?' AND NOT EXISTS (SELECT 1 FROM tasks WHERE member=? AND channel=? AND session_id=? AND task_id<>?)':'';
      const args=action==='create'?[provider,channel,id,taskId]:[];
      if(!db.prepare('UPDATE tasks SET session_id=?,updated_at=? WHERE task_id=?'+guard).run(id,new Date().toISOString(),taskId,...args).changes) {
        throw fail('SESSION_ID_COLLISION','Provider returned an already tracked session ID');
      }
      nativeId=id;
    };
    const result=await (deps.turn ?? runProviderTurn)(config,{runtime,dir,sessionId,prompt,onId,intent,ephemeral});
    if(!nativeId || nativeId!==result.session_id) throw fail('INCOMPLETE_CLI_TURN','Missing provider session receipt');
    const now=new Date().toISOString();
    const output=redactArtifactSecrets(String(result.text??'')).text;
    db.prepare("UPDATE tasks SET state='completed',result_text=?,updated_at=?,completed_at=? WHERE task_id=?").run(ephemeral?null:output,now,now,taskId);
    return {...respond(action,byRequest()),result:output};
  } catch(error) {
    const beforeSend=['CLI_NOT_FOUND','CLI_SPAWN_FAILED','RUNTIME_UNAVAILABLE','INVALID_CLI_REGISTRY','WORKTREE_IDENTITY_CHANGED'].includes(error.code);
    const now=new Date().toISOString();
    db.prepare('UPDATE tasks SET state=?,error_code=?,error_message=?,updated_at=?,completed_at=? WHERE task_id=?')
      .run(beforeSend?'failed':'uncertain',error.code??'CLI_TURN_FAILED',String(error.message).slice(0,300),now,now,taskId);
    throw Object.assign(error,{request_id:requestId,session:receipt(byRequest())});
  }
}
