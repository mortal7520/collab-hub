import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { killProcessTree } from './executor-drivers.mjs';
import { nativeExecutable, childEnvironment, cliRegistry, profileEnvironment } from './cli-session-drivers.mjs';
import { privateTurnDirectory } from './turn-directory.mjs';
import { defaultCliPath, isTaskId } from './task-env-mcp.mjs';

const mcpFile = fileURLToPath(new URL('./task-env-mcp.mjs',import.meta.url));
const toolName = 'mcp__task_env__run';
const failure = (code,message)=>Object.assign(new Error(message),{code});

function buildArguments(id,cliPath) {
  const env={};
  for (const key of ['COLLAB_HUB_ENV_DISTRO','COLLAB_HUB_ENV_STORE']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  const server = {command:process.execPath,args:[mcpFile,'--id',id,'--cli',cliPath],env};
  const config = JSON.stringify({mcpServers:{task_env:server}});
  // Windows Claude Code 2.1.336 retained OAuth in --safe-mode but reported
  // tools:[] and mcp_servers:[] even with this explicit --mcp-config.
  return ['--print','--verbose','--output-format','stream-json','--no-session-persistence',
    '--restricted','--disable-slash-commands','--setting-sources','','--settings','{"disableAllHooks":true}',
    '--no-chrome','--strict-mcp-config','--mcp-config',config,
    '--tools','','--allowedTools',toolName,'--permission-prompts','none'];
}

function parseEvent(event,receipt,calls) {
  if(event.type==='system' && event.subtype==='init') {
    const tools=event.tools;
    if (!Array.isArray(tools) || tools.length!==1 || tools[0]!==toolName) {
      throw failure('TASK_TOOLSET_MISMATCH','Claude must expose exactly the bound task environment tool.');
    }
    if (!event.mcp_servers?.some(s=>s.name==='task_env' && s.status==='connected')) {
      throw failure('TASK_MCP_UNAVAILABLE','Claude could not connect to the bound task environment.');
    }
    receipt.session_id=event.session_id;
    receipt.tools=tools;
  }
  for (const item of event.message?.content ?? []) {
    if (event.type==='assistant' && item.type==='tool_use') {
      if (item.name!==toolName || !receipt.tools || !Array.isArray(item.input?.argv)) {
        throw failure('TASK_TOOLSET_MISMATCH','Unexpected tool in Claude session.');
      }
      calls.set(item.id,{id:item.id,name:item.name,argv:item.input.argv,result:null,is_error:null});
    }
    if (event.type==='user' && item.type==='tool_result') {
      const call=calls.get(item.tool_use_id);
      if (!call) continue;
      const raw = Array.isArray(item.content) ? item.content.filter(v=>v.type==='text').map(v=>v.text).join('') : item.content;
      try { call.result=JSON.parse(raw); } catch { call.result=raw; }
      call.is_error=Boolean(item.is_error);
    }
  }
  if(event.type==='result') {
    if(event.is_error || event.subtype!=='success' || !receipt.session_id || event.session_id!==receipt.session_id) {
      throw failure('TASK_CLAUDE_FAILED','Claude did not complete the bound environment turn.');
    }
    receipt.text=String(event.result ?? '');
  }
}

// The caller binds the ID and CLI once. Claude receives its normal account
// environment. Its MCP server receives arguments, never account materials.
export async function runClaudeTaskEnvironment({id,prompt,provider,executable,cliPath=defaultCliPath,timeoutMs}) {
  const config=provider===undefined ? {protocol:'claude',command:'claude'} : cliRegistry().get(provider);
  if (!config) throw failure('TASK_PROVIDER_UNKNOWN','Unknown task environment provider. Check session providers.');
  if (config.protocol!=='claude') {
    throw failure('TASK_PROVIDER_UNSUPPORTED','This provider has no verified env ask driver. Attach env mcp through the client with its native approval settings.');
  }
  const timeout=timeoutMs ?? (config.timeout_s ?? 300)*1000;
  if (!isTaskId(id) || !path.isAbsolute(cliPath) || typeof prompt!=='string' || !prompt.trim() ||
      !Number.isSafeInteger(timeout) || timeout<=0 || timeout>2147483647) throw failure('INVALID_TASK_ASK','Expected a task UUID, prompt and positive timeout.');
  const profile=profileEnvironment(config,'native');
  const exe=nativeExecutable({...config,native_path:executable ?? config.native_path});
  const scratch=privateTurnDirectory(os.tmpdir(),{hostManaged:true,writableRoot:path.dirname(path.dirname(cliPath)),recoverable:true});
  const receipt={task_id:id,provider:provider ?? 'claude',runtime:'native',session_id:null,tools:null,text:null}, calls=new Map();
  let child, abnormal=false;
  try {
    const cwd=path.join(scratch.directory,'cwd');
    fs.mkdirSync(cwd,{mode:0o700});
    child=spawn(exe,buildArguments(id,cliPath),{cwd,stdio:['pipe','pipe','ignore'],windowsHide:true,
      detached:process.platform!=='win32',env:{...childEnvironment('claude',profile),...profile,ENABLE_TOOL_SEARCH:'false'}});
    await new Promise((resolve,reject)=>{
      let error=null, pending='', bytes=0;
      const decoder=new StringDecoder('utf8');
      function stop(err) {
        if(error) return;
        error=err;abnormal=true;
        killProcessTree(child);
        child.stdin.destroy();
        child.stdout.destroy();
      }
      const timer=setTimeout(()=>stop(failure('TASK_CLAUDE_TIMEOUT','Claude task turn exceeded its deadline. Inspect the original task before retrying.')),timeout);
      const consume=line=>{if(line.trim()) parseEvent(JSON.parse(line),receipt,calls);};
      child.once('spawn',()=>{try{scratch.registerChild(child.pid);child.stdin.end(prompt);}catch(err){stop(err);}});
      child.stdin.on('error',err=>{if(err.code!=='EPIPE') stop(err);});
      child.stdout.on('data',part=>{
        if(error) return;
        bytes+=part.length;
        if(bytes>4*1024*1024) return stop(failure('TASK_OUTPUT_LIMIT','Claude session exceeded its transcript limit.'));
        try {
          pending+=decoder.write(part);
          let pos;
          while((pos=pending.indexOf('\n'))>=0){consume(pending.slice(0,pos));pending=pending.slice(pos+1);}
        } catch(err){ stop(err); }
      });
      child.once('error',err=>{clearTimeout(timer);reject(err);});
      child.once('close',code=>{
        clearTimeout(timer);
        try {
          if(error) throw error;
          consume(pending+decoder.end());
          if(code!==0 || receipt.text===null) throw failure('TASK_CLAUDE_FAILED','Native Claude exited without a completed turn.');
          resolve();
        } catch(err){reject(err);}
      });
    });
    return {...receipt,tool_calls:[...calls.values()]};
  } finally { scratch.removeTemp({uncertain:abnormal}); }
}
