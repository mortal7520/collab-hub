import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const defaultCliPath = fileURLToPath(new URL('../bin/collab-hub.mjs', import.meta.url));
export const isTaskId = value => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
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

export async function runBoundCommand(id, argv, cliPath=defaultCliPath) {
  if (!isTaskId(id) || !path.isAbsolute(cliPath)) throw new Error('Invalid task environment binding');
  if (!Array.isArray(argv) || !argv.length || argv.length > 256 || !argv[0] ||
      argv.some(arg=>typeof arg !== 'string' || arg.includes('\0')) ||
      argv.reduce((size,arg)=>size+Buffer.byteLength(arg)+1,0) > limit) throw new Error('Invalid command argument vector');
  const env={};
  for (const key of ['PATH','HOME','USERPROFILE','USERNAME','SystemRoot','windir','SystemDrive','TEMP','TMP','TMPDIR','LANG','LC_ALL','COLLAB_HUB_ENV_DISTRO','COLLAB_HUB_ENV_STORE']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  const child = spawn(process.execPath,[cliPath,'env','run','--id',id,'--',...argv],{stdio:['ignore','pipe','pipe'],windowsHide:true,env});
  const out = capture(child.stdout), err = capture(child.stderr);
  const [code,signal] = await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve([code,signal]));
  });
  const stdout = out(), stderr = err();
  return {exit_code:code,signal,stdout:stdout.text,stderr:stderr.text,stdout_truncated:stdout.truncated,stderr_truncated:stderr.truncated};
}

async function dispatch(id,cliPath,message) {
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
      const output=await runBoundCommand(id,args.argv,cliPath);
      result={content:[{type:'text',text:JSON.stringify(output)}],isError:output.exit_code!==0};
    } catch(err) { return error(-32602,err.message); }
  } else return error(-32601,'Method not found');
  return {...response,result};
}

export async function serveTaskEnvironment(id,cliPath=defaultCliPath,input=process.stdin,output=process.stdout) {
  if (!isTaskId(id) || !path.isAbsolute(cliPath)) throw new Error('Invalid task environment binding');
  let parts=[], size=0;
  // MCP stdio frames are newline-delimited UTF-8. Bound unfinished frames too.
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
      if (!frame) continue;
      let reply;
      try {
        const request=JSON.parse(frame);
        reply=request && typeof request==='object' && !Array.isArray(request) ? await dispatch(id,cliPath,request) :
          {jsonrpc:'2.0',id:null,error:{code:-32600,message:'Invalid request'}};
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        reply={jsonrpc:'2.0',id:null,error:{code:-32700,message:'Parse error'}};
      }
      if (reply) await new Promise((resolve,reject)=>output.write(JSON.stringify(reply)+'\n',err=>err?reject(err):resolve()));
    }
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url) {
  try {
    const {values}=parseArgs({options:{id:{type:'string'},cli:{type:'string'}}});
    await serveTaskEnvironment(values.id,values.cli);
  } catch(err) {console.error(err.message);process.exitCode=1;}
}
