import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { INTEGRATIONS, MAX_PROMPT_BYTES, resolveProjectDir, loadPolicy } from './config.mjs';
import { claimApprovalForExecutionTx, createApprovalRequest, evaluateExecutionGates, finalizeApprovalExecutionTx, releaseClaimedApprovalTx } from './approval-gates.mjs';
import { isProcessAlive, logEvent } from './db.mjs';
import { evaluateBudget } from './budget.mjs';
import { redactArtifactSecrets } from './artifacts.mjs';
import { assertFleetNotPaused } from './executors.mjs';
import { cliRegistry, isSessionId, probeCliProvider, runProviderTurn } from './cli-session-drivers.mjs';

import { readTurnContext, frameTurnContext } from './session-context.mjs';

const fail = (code,message,extra={}) => Object.assign(new Error(message),{code,...extra});
const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const channelPrefix = 'cli-session/';
const preSendErrors = new Set(['CLI_NOT_FOUND','CLI_SPAWN_FAILED','CLI_SCRATCH_UNAVAILABLE','RUNTIME_UNAVAILABLE','INVALID_CLI_REGISTRY','INVALID_CLI_PROFILE','CLI_PROFILE_UNSUPPORTED','INVALID_EPHEMERAL_SESSION','EPHEMERAL_UNSUPPORTED','WORKTREE_IDENTITY_CHANGED']);

function atomic(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result=fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}

function driverIdentity(config,runtime) {
  if (runtime==='wsl') return digest([config,[INTEGRATIONS.wslDistro,INTEGRATIONS.wslUser]]);
  const env=process.env;
  const home=[env.HOME,env.USERPROFILE,env.APPDATA,env.LOCALAPPDATA,env.XDG_CONFIG_HOME,env.XDG_DATA_HOME];
  const profile=config.protocol==='codex' ? [env.CODEX_HOME] : config.protocol==='claude' ? [env.CLAUDE_CONFIG_DIR]
    : [env.GEMINI_HOME,env.ANTIGRAVITY_HOME,env.AGY_HOME];
  return digest([config,home,profile]);
}

function projectForProvider(input,protocol,settings={}) {
  if (protocol==='claude' && !settings.extraRoots) {
    const roots=loadPolicy().claudeCliAllowedRoots;
    if(!Array.isArray(roots) || !roots.length) throw fail('SCOPE_DENIED','Claude CLI has no configured project roots');
    settings={...settings,workspaceRoot:roots[0],extraRoots:roots.slice(1)};
  }
  return resolveProjectDir(input,settings);
}

function matchesLegacyDriver(meta,config,runtime) {
  if(meta.owner_host || config.protocol==='acp') return false;
  const env=process.env;
  const identity=runtime==='wsl' ? [INTEGRATIONS.wslDistro,INTEGRATIONS.wslUser]
    : [env.HOME,env.USERPROFILE,env.CODEX_HOME,env.CLAUDE_CONFIG_DIR,env.APPDATA];
  return meta.driver_sha256===digest([config,identity]);
}

function reconcileRequest(db,row,input) {
  if (input.outcome!=='abandon' || input.provider_stopped!==true || typeof input.note!=='string' || !input.note.trim() || input.note.length>500) {
    throw fail('RECONCILE_CONFIRMATION_REQUIRED','Confirm the provider stopped and supply an abandonment note of 1–500 characters');
  }
  if (!row) throw fail('UNKNOWN_SESSION_REQUEST','No matching request in this project and runtime');
  if (row.error_code==='SESSION_ABANDONED') return {...respond('reconcile',row),ok:true};
  if (!['running','uncertain'].includes(row.state)) throw fail('SESSION_NOT_RECONCILABLE','Only interrupted or uncertain requests need reconciliation');
  const meta=JSON.parse(row.meta_json);
  if ((meta.owner_host && meta.owner_host!==os.hostname()) || (meta.owner_platform && meta.owner_platform!==process.platform)) {
    throw fail('SESSION_HOST_MISMATCH','Reconcile on the recorded execution host and platform');
  }
  if ((row.state==='running' && isProcessAlive(meta.coordinator_pid)) || isProcessAlive(meta.provider_pid)) {
    throw fail('SESSION_PROCESS_ACTIVE','The original coordinator or provider process is still alive');
  }
  if (meta.claimed_approval_id) finalizeApprovalExecutionTx(db,{approvalId:meta.claimed_approval_id});
  const now=new Date().toISOString();
  const note=redactArtifactSecrets(input.note.trim()).text;
  db.prepare("UPDATE tasks SET state='failed',error_code='SESSION_ABANDONED',error_message=?,updated_at=?,completed_at=? WHERE task_id=?")
    .run(note,now,now,row.task_id);
  logEvent(db,{eventType:'cli_session.abandoned',actor:'operator',payload:{task_id:row.task_id,request_id:meta.request_id,note}});
  return {...respond('reconcile',{...row,state:'failed',error_code:'SESSION_ABANDONED',updated_at:now}),ok:true};
}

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
  const {request_id,intent,ephemeral=false,retryable_before_send,turn_context} = JSON.parse(row.meta_json);
  return {request_id, intent:intent??'review', role:row.role, ephemeral, resumable:!ephemeral && Boolean(row.session_id) && !['running','uncertain'].includes(row.state), provider:row.member, runtime:row.channel.slice(channelPrefix.length), project_dir:row.project_dir,
    session_id:row.session_id, state:row.state, created_at:row.session_created_at ?? row.created_at, updated_at:row.updated_at,
    ...(turn_context ? {turn_context} : {}), ...(row.error_code ? {error_code:row.error_code,retryable_before_send:Boolean(retryable_before_send)} : {})};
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
      resumePayload:(gateInput.extra.ephemeral || gateInput.extra.turn_context) ? null : {cliSession:{action:gateInput.extra.action,provider,runtime:gateInput.extra.runtime,intent:gateInput.extra.intent,project_dir:dir.path,
        ...(gateInput.extra.ephemeral?{ephemeral:true}:{}), ...(gateInput.extra.role?{role:gateInput.extra.role}:{}),
        ...(gateInput.extra.session_id?{session_id:gateInput.extra.session_id}:{}),request_id:gateInput.extra.request_id,prompt:gateInput.prompt}}});
    return fail('APPROVAL_REQUIRED','Operator approval required for this exact CLI turn',{approval,request_id:gateInput.extra.request_id});
  }
  if(evaluateBudget(db,{member:provider,projectDir:dir.path}).action==='block') throw fail('BUDGET_EXCEEDED','CLI dispatch budget exceeded');
  if(gate.consume_approval) {
    claimApprovalForExecutionTx(db,{approvalId,expectedActionType:'task_dispatch',expectedPayloadSha256:gate.payload_sha256});
  }
  return null;
}

export async function runCliSession(db,input={},deps={}) {
  const {action,provider,runtime='native',intent='review',ephemeral=false,role=intent==='review'?'reviewer':'implementer',session_id:sessionId,approval_id:approvalId}=input;
  if(!['providers','create','resume','list','get','reconcile'].includes(action)) throw fail('INVALID_SESSION_ACTION','Unknown session action');
  if((input.retry_before_send || action==='reconcile') && deps.operator!==true) throw fail('OPERATOR_AUTHORITY_REQUIRED','A local operator must authorize session recovery');
  if((input.retry_before_send || action==='reconcile') && !input.request_id) throw fail('INVALID_REQUEST_ID','Recovery requires the exact original request_id');
  if(!['native','wsl'].includes(runtime)) throw fail('INVALID_SESSION_RUNTIME','Expected native or wsl');
  if(!['review','implement'].includes(intent)) throw fail('INVALID_SESSION_INTENT','Expected review or implement');
  if(typeof ephemeral!=='boolean' || (ephemeral && (action!=='create' || intent!=='review' || role!=='reviewer' ||
      ['session_id','resume_cursor','resumeCursor','cursor'].some(key=>input[key]!==undefined)))) {
    throw fail('INVALID_EPHEMERAL_SESSION','One-shot review requires a fresh review session without a cursor');
  }
  if(role!==(intent==='review'?'reviewer':'implementer')) throw fail('INVALID_SESSION_ROLE','Expected a role compatible with the session intent');
  const context=readTurnContext(input.turn_context,action,ephemeral);
  const registry=deps.registry ?? cliRegistry();
  if((provider!==undefined || !['list','providers'].includes(action)) && !registry.has(provider)) throw fail('UNKNOWN_CLI_PROVIDER','Unregistered CLI provider');
  if(action==='providers') {
    const entries=provider?[[provider,registry.get(provider)]]:[...registry];
    return {ok:true,action,providers:await Promise.all(entries.map(([id,cfg])=>(deps.probe ?? probeCliProvider)(id,cfg,runtime,{checkLogin:input.check_login===true})))};
  }
  const config=registry.get(provider);
  const dir=projectForProvider(input.project_dir,config?.protocol,deps.projectRoots);
  if(!fs.statSync(dir.path).isDirectory()) throw fail('INVALID_SESSION_PROJECT','Expected an existing directory');
  const channel=channelPrefix+runtime;
  if(action==='list') {
    const rows=db.prepare(`SELECT * FROM (SELECT member,role,channel,project_dir,session_id,state,meta_json,error_code,created_at,updated_at,
      MIN(created_at) OVER(PARTITION BY member,session_id) AS session_created_at,
      ROW_NUMBER() OVER(PARTITION BY member,session_id ORDER BY created_at DESC,rowid DESC) AS n
      FROM tasks WHERE project_dir=? AND channel=? AND (? IS NULL OR member=?) AND session_id IS NOT NULL)
      WHERE n=1 ORDER BY updated_at DESC LIMIT 200`).all(dir.path,channel,provider??null,provider??null);
    let visible=rows;
    if(!provider && rows.some(row=>registry.get(row.member)?.protocol==='claude')) {
      try { projectForProvider(input.project_dir,'claude',deps.projectRoots); }
      catch { visible=rows.filter(row=>registry.get(row.member)?.protocol!=='claude'); }
    }
    return {ok:true,action,sessions:visible.map(receipt)};
  }
  const requestId=input.request_id ?? randomUUID();
  if(typeof requestId!=='string' || !/^[a-zA-Z0-9_.-]{1,100}$/.test(requestId)) throw fail('INVALID_REQUEST_ID','Invalid request_id');
  const taskId='cli-session-'+digest([dir.path,provider,runtime,requestId]);
  const byRequest=()=>db.prepare('SELECT * FROM tasks WHERE task_id=? AND project_dir=? AND channel=? AND member=?').get(taskId,dir.path,channel,provider);
  if(action==='reconcile') return atomic(db,()=>reconcileRequest(db,byRequest(),input));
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
  if(ephemeral && !['codex','claude'].includes(config.protocol)) throw fail('EPHEMERAL_UNSUPPORTED','Provider has no supported no-history mode');
  if(intent==='implement' && !['codex','claude'].includes(config.protocol)) throw fail('IMPLEMENT_UNSUPPORTED','Provider has no verified bounded write mode');
  const worktreeKey=intent==='implement'?linkedWorktree(dir.path):null;
  if(intent==='implement' && !worktreeKey) throw fail('LINKED_WORKTREE_REQUIRED','Implementation requires a verified linked Git worktree root');
  const extra={channel,runtime,action,intent,worktree_key:worktreeKey,session_id:sessionId??null,request_id:requestId,driver_sha256:driverIdentity(config,runtime)};
  if(role!=='implementer') extra.role=role;
  if(ephemeral) extra.ephemeral=true;
  if(context) extra.turn_context=context.identity;
  const fingerprint=digest([extra,prompt]);
  const title=`${provider} CLI session ${action}`;
  let pending, frame;
  db.exec('BEGIN IMMEDIATE');
  try {
    const existing=byRequest();
    if(existing) {
      const previous=JSON.parse(existing.meta_json);
      if(existing.payload_sha256!==fingerprint) {
        const old={...extra,driver_sha256:previous.driver_sha256};
        if(existing.role==='implementer') delete old.role;
        if(previous.owner_host || input.retry_before_send || existing.payload_sha256!==digest([old,prompt])) {
          throw fail('SESSION_REQUEST_CONFLICT','Request ID already identifies different input');
        }
      }
      if(!input.retry_before_send) { db.exec('COMMIT'); return respond(action,existing); }
      if(existing.state!=='failed' || !previous.retryable_before_send || (previous.claimed_approval_id??null)!==(approvalId??null)) {
        throw fail('SESSION_NOT_RETRYABLE','Only a confirmed pre-send failure can retry with the original approval');
      }
    } else if(input.retry_before_send) {
      throw fail('UNKNOWN_SESSION_REQUEST','No pre-send receipt for this request');
    }
    let previousContext, anchorId;
    if(action==='resume') {
      const prior=bySession();
      if(!prior) throw fail('UNKNOWN_SESSION','Session does not belong to this project and runtime');
      if(input.retry_before_send && prior.task_id!==taskId) throw fail('SESSION_NOT_RETRYABLE','A later turn already exists for this session');
      const previous=JSON.parse(prior.meta_json);
      if(context) {
        // A proven pre-send failure cannot change the provider's conversation.
        // Any other incomplete turn or intervening ordinary turn invalidates the anchor.
        let anchor=prior;
        if(prior.state==='failed' && previous.retryable_before_send) {
          anchor=db.prepare(`SELECT task_id,state,meta_json FROM tasks WHERE project_dir=? AND channel=? AND member=? AND session_id=?
            AND NOT(state='failed' AND COALESCE(json_extract(meta_json,'$.retryable_before_send'),0)=1)
            ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(dir.path,channel,provider,sessionId);
        }
        anchorId=anchor?.task_id;
        if(anchor?.state==='completed') previousContext=JSON.parse(anchor.meta_json).turn_context;
      }
      if(previous.ephemeral) throw fail('EPHEMERAL_SESSION','One-shot reviews cannot be resumed');
      const legacy=matchesLegacyDriver(previous,config,runtime);
      if(previous.driver_sha256!==extra.driver_sha256 && !legacy) throw fail('SESSION_PROVIDER_CHANGED','Cannot verify the original provider profile; inspect the original request or start a fresh conversation');
      if(prior.role!==role && !(legacy && prior.role==='implementer' && role==='reviewer' && previous.intent==='review')) throw fail('SESSION_SCOPE_CHANGED','Session role changed');
      if((previous.intent??'review')!==intent || (previous.worktree_key??null)!==worktreeKey) throw fail('SESSION_SCOPE_CHANGED','Session intent or worktree ownership changed');
      if(['running','uncertain'].includes(prior.state)) throw fail('SESSION_BUSY','Inspect the original request before continuing this session');
    }
    if(context) frame=frameTurnContext(context,prompt,previousContext);
    const gateInput={actionType:'task_dispatch',member:provider,role,projectDir:dir.path,title,prompt:frame?.full ?? prompt,
      extra:frame ? {...extra,context_predecessor:anchorId??null,wire_sha256:digest(frame.wire)} : extra};
    pending=checkActor(db,provider,dir,approvalId,gateInput,intent==='implement'||deps.requireApproval===true);
    if(!pending) {
      const now=new Date().toISOString();
      db.prepare(`INSERT INTO tasks(task_id,project_dir,member,role,channel,title,prompt,state,session_id,payload_sha256,meta_json,attempted_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,'running',?,?,?,?,?,?)
        ON CONFLICT(task_id) DO UPDATE SET state='running',meta_json=excluded.meta_json,attempted_at=excluded.attempted_at,
          updated_at=excluded.updated_at,completed_at=NULL,error_code=NULL,error_message=NULL`).run(taskId,dir.path,provider,role,channel,title,
        ephemeral?'':redactArtifactSecrets(prompt).text,sessionId??null,fingerprint,JSON.stringify({request_id:requestId,driver_sha256:extra.driver_sha256,intent,worktree_key:worktreeKey,ephemeral,
          owner_host:os.hostname(),owner_platform:process.platform,coordinator_pid:process.pid,claimed_approval_id:approvalId??null}),now,now,now);
    }
    db.exec('COMMIT');
  } catch(error) {db.exec('ROLLBACK');throw error;}
  if(pending) throw pending;
  let nativeId=sessionId;
  let started=false;
  try {
    if(worktreeKey && linkedWorktree(dir.path)!==worktreeKey) throw fail('WORKTREE_IDENTITY_CHANGED','Approved worktree no longer has the same identity');
    const onId=id=>{
      started=true;
      if(!isSessionId(id) || (nativeId && id!==nativeId)) throw fail('SESSION_ID_MISMATCH','Provider session identity changed');
      const guard=action==='create'?' AND NOT EXISTS (SELECT 1 FROM tasks WHERE member=? AND channel=? AND session_id=? AND task_id<>?)':'';
      const args=action==='create'?[provider,channel,id,taskId]:[];
      if(!db.prepare("UPDATE tasks SET session_id=?,updated_at=? WHERE state='running' AND task_id=?"+guard).run(id,new Date().toISOString(),taskId,...args).changes) {
        throw fail('SESSION_ID_COLLISION','Provider returned an already tracked session ID');
      }
      nativeId=id;
    };
    const onSpawn=({pid})=>{
      started=true;
      if(!Number.isSafeInteger(pid) || pid<1) throw fail('INVALID_PROVIDER_PID','Missing spawned provider PID');
      const updated=db.prepare("UPDATE tasks SET meta_json=json_set(meta_json,'$.provider_pid',?) WHERE task_id=? AND state='running'").run(pid,taskId);
      if(!updated.changes) throw fail('SESSION_NOT_RUNNING','Original request is no longer active');
    };
    const result=await (deps.turn ?? runProviderTurn)(config,{runtime,dir,sessionId,prompt:frame?.wire ?? prompt,onId,onSpawn,intent,role,ephemeral});
    if(!nativeId || nativeId!==result.session_id) throw fail('INCOMPLETE_CLI_TURN','Missing provider session receipt');
    const now=new Date().toISOString();
    const output=redactArtifactSecrets(String(result.text??'')).text;
    atomic(db,()=>{
      if(!db.prepare("UPDATE tasks SET state='completed',result_text=?,updated_at=?,completed_at=? WHERE task_id=? AND state='running'").run(ephemeral?null:output,now,now,taskId).changes) throw fail('SESSION_NOT_RUNNING','Original request is no longer active');
      if(frame) db.prepare("UPDATE tasks SET meta_json=json_set(meta_json,'$.turn_context',json(?)) WHERE task_id=?").run(JSON.stringify(frame.receipt),taskId);
      if(approvalId) finalizeApprovalExecutionTx(db,{approvalId});
    });
    return {...respond(action,byRequest()),result:output};
  } catch(error) {
    const beforeSend=!started && preSendErrors.has(error.code);
    const now=new Date().toISOString();
    atomic(db,()=>{
      const updated=db.prepare("UPDATE tasks SET state=?,error_code=?,error_message=?,meta_json=json_set(meta_json,'$.retryable_before_send',?),updated_at=?,completed_at=? WHERE task_id=? AND state='running'")
        .run(beforeSend?'failed':'uncertain',error.code??'CLI_TURN_FAILED',ephemeral?'Provider turn failed':redactArtifactSecrets(String(error.message).slice(0,300)).text,beforeSend?1:0,now,now,taskId);
      if(updated.changes && beforeSend && approvalId && !releaseClaimedApprovalTx(db,{approvalId}).released) throw fail('APPROVAL_NOT_EXECUTING','Could not release the original approval claim');
    });
    throw Object.assign(error,{request_id:requestId,session:receipt(byRequest())});
  }
}
