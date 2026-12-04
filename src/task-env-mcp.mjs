import { spawn } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { killProcessTree } from './executor-drivers.mjs';

import { defaultCliPath, inspectTaskEnvironment, isTaskId, taskBindingEnvironment } from './task-env.mjs';
export { defaultCliPath, isTaskId };
const versions = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'];
const limit = 64 * 1024;
const tool = {
  name:'run',
  description:'Run an argument vector in the assigned task environment. The task owner fixed the filesystem and network permissions at creation.',
  inputSchema:{type:'object',properties:{argv:{type:'array',items:{type:'string'},minItems:1,maxItems:256}},required:['argv'],additionalProperties:false},
};

// Keep the first bytes of each stream and continue draining until natural EOF.
function capture(stream) {
  const chunks = [];
  let size = 0, truncated = false;
  stream.on('data',part=>{
    const available = limit - size;
    if (part.length > available) truncated = true;
    if (available > 0) {
      const kept = part.subarray(0,available);
      chunks.push(kept);
      size += kept.length;
    }
  });
  return () => ({ text:Buffer.concat(chunks).toString('utf8'), truncated });
}

export async function runBoundCommand(id, argv, cliPath=defaultCliPath, {signal,timeoutMs=300000,binding}={}) {
  if (!isTaskId(id) || !path.isAbsolute(cliPath)) throw new Error('Invalid task environment binding');
  if (!Array.isArray(argv) || !argv.length || argv.length > 256 || !argv[0] ||
      argv.some(arg=>typeof arg !== 'string' || arg.includes('\0')) ||
      argv.reduce((size,arg)=>size+Buffer.byteLength(arg)+1,0) > limit) throw new Error('Invalid command argument vector');
  const env={};
  for (const key of ['PATH','HOME','USERPROFILE','USERNAME','SystemRoot','windir','SystemDrive','TEMP','TMP','TMPDIR','LANG','LC_ALL','COLLAB_HUB_ENV_DISTRO','COLLAB_HUB_ENV_STORE']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs<1 || timeoutMs>2147483647) throw new Error('Invalid task deadline');
  const lifetime=AbortSignal.any([AbortSignal.timeout(timeoutMs),...(signal?[signal]:[])]);
  lifetime.throwIfAborted();
  const args = [cliPath, 'env', 'run', '--id', id, '--mcp-control-stdin'];
  if (binding) {
    Object.assign(env, taskBindingEnvironment(binding));
    args.push('--binding-id', binding.binding_id);
  }
  const child = spawn(process.execPath,[...args,'--',...argv],{stdio:['pipe','pipe','pipe'],windowsHide:true,detached:process.platform!=='win32',env});
  // Closing only this pipe asks the guest-side supervisor to stop its own PID
  // namespace; Windows process-tree signals do not cross the WSL boundary.
  let watchdog;
  const cancel=()=>{
    child.stdin.destroy();
    watchdog ??= setTimeout(()=>{killProcessTree(child);child.stdout.destroy();child.stderr.destroy();},5000);
  };
  lifetime.addEventListener('abort',cancel,{once:true});
  child.stdin.on('error',()=>cancel());
  const out = capture(child.stdout), err = capture(child.stderr);
  const [code,exitSignal] = await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve([code,signal]));
  }).finally(()=>{lifetime.removeEventListener('abort',cancel);clearTimeout(watchdog);});
  lifetime.throwIfAborted();
  const stdout = out(), stderr = err();
  return {exit_code:code,signal:exitSignal,stdout:stdout.text,stderr:stderr.text,stdout_truncated:stdout.truncated,stderr_truncated:stderr.truncated};
}

async function dispatch(id,cliPath,message,lifetime) {
  const {method,params, id:requestId}=message;
  const response = {jsonrpc:'2.0',id:requestId ?? null};
  const error=(code,message)=>({...response,error:{code,message}});
  if(message.jsonrpc!=='2.0'||typeof method!=='string') return error(-32600,'Invalid request');
  if (!Object.hasOwn(message,'id')) return null;
  let result;
  if (method==='initialize') result={
    protocolVersion:versions.includes(params?.protocolVersion)?params.protocolVersion:versions[0],
    capabilities:{tools:{}},serverInfo:{name:'collabhub-task-environment',version:'1.0.0'},
  };
  else if (method==='tools/list') result={tools:[tool]};
  else if (method==='ping') result={};
  else if (method==='tools/call') {
    const args=params?.arguments;
    if (params?.name!=='run' || !args || Object.keys(args).length!==1 || !Object.hasOwn(args,'argv')) return error(-32602,'Expected run({argv})');
    try {
      const output=await runBoundCommand(id,args.argv,cliPath,lifetime);
      result={content:[{type:'text',text:JSON.stringify(output)}],isError:output.exit_code!==0};
    } catch(err) {
      if (err.name==='AbortError') return error(-32800,'Task command cancelled');
      if (err.name==='TimeoutError') return error(-32001,'Task command deadline exceeded');
      return error(-32602,err.message);
    }
  } else return error(-32601,'Method not found');
  return {...response,result};
}

async function serveTaskEnvironment(id,cliPath,input,output,binding,{timeoutMs=300000}={}) {
  if (!isTaskId(id) || !path.isAbsolute(cliPath)) throw new Error('Invalid task environment binding');
  let parts=[], size=0, queued=0, closing=false, queue=Promise.resolve(), failure;
  const pending=new Map();
  function shutdown() {
    if (closing) return;
    closing=true;
    for (const controller of pending.values()) controller.abort();
    input.destroy();
  }
  function schedule(frame) {
    let req, malformed;
    try { req=JSON.parse(frame); } catch { malformed={code:-32700,message:'Parse error'}; }
    if (req?.jsonrpc==='2.0' && req.method==='notifications/cancelled' && !Object.hasOwn(req,'id')) {
      pending.get(req.params?.requestId)?.abort();
      return;
    }
    if (++queued>64) throw new Error('Too many pending task RPC requests');
    if (!malformed && (!req || typeof req!=='object' || Array.isArray(req))) malformed={code:-32600,message:'Invalid request'};
    let controller;
    if (!malformed && req.method==='tools/call' && Object.hasOwn(req,'id')) {
      if (pending.has(req.id)) malformed={code:-32600,message:'Request ID already in use'};
      else {controller=new AbortController(); pending.set(req.id,controller);}
    }
    // Execute requests in wire order while the reader can receive cancellation.
    queue=queue.then(async()=>{
      if (closing) return;
      const reply=malformed ? {jsonrpc:'2.0',id:req?.id??null,error:malformed} :
        await dispatch(id,cliPath,req,{signal:controller?.signal,timeoutMs,binding});
      if (reply && !closing) await new Promise((resolve,reject)=>output.write(JSON.stringify(reply)+'\n',err=>err?reject(err):resolve()));
    }).catch(err=>{failure=err;shutdown();}).finally(()=>{
      queued--;
      if (controller) pending.delete(req.id);
    });
  }
  const host = input===process.stdin;
  const parent=process.ppid;
  // EOF on stdin alone is a legal half-close. For a dead local client, also
  // watch the parent identity while awaiting completion of its final request.
  const monitor = host && parent>1 ? setInterval(()=>{
    if (!pending.size) return;
    try {
      if (process.ppid!==parent) shutdown();
      else process.kill(parent,0);
    } catch(err){if(err.code==='ESRCH') shutdown();}
  },1000) : null;
  monitor?.unref();
  if (host) for (const signal of ['SIGTERM','SIGINT']) process.on(signal,shutdown);
  output.on('error',shutdown);output.on('close',shutdown);
  try {
    for await (const chunk of input) {
      let offset=0;
      while (offset<chunk.length) {
        const newline=chunk.indexOf(10,offset);
        const part=chunk.subarray(offset,newline<0?chunk.length:newline);
        size+=part.length;
        if (size>2*limit) throw new Error('Task RPC frame exceeded its size limit');
        parts.push(part);
        if(newline<0) break;
        const frame=Buffer.concat(parts).toString('utf8').trim();
        parts=[];size=0;offset=newline+1;
        if (frame) schedule(frame);
      }
    }
  } catch(err) {if (!closing) {failure=err;shutdown();}}
  finally {
    await queue;
    clearInterval(monitor);
    if (host) for (const signal of ['SIGTERM','SIGINT']) process.off(signal,shutdown);
    output.off('error',shutdown);output.off('close',shutdown);
  }
  if (failure) throw failure;
}

export function startBoundTaskEnvironment(id, expectedBinding, cliPath=defaultCliPath, options) {
  const binding = inspectTaskEnvironment(id, cliPath);
  if (expectedBinding !== undefined && binding.binding_id !== expectedBinding) {
    throw Object.assign(new Error('This client is attached to a different task instance'), { code: 'TASK_BINDING_CHANGED' });
  }
  return serveTaskEnvironment(id,cliPath,process.stdin,process.stdout,binding,options);
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {
    const {values}=parseArgs({options:{id:{type:'string'},cli:{type:'string'},'binding-id':{type:'string'}}});
    await startBoundTaskEnvironment(values.id,values['binding-id'],values.cli);
  } catch(err) {console.error(err.message);process.exitCode=1;}
}
