import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isAbsolute } from 'node:path';

export function endpoint() {
  const command = process.env.COLLABHUB_NODE || 'C:/Program Files/nodejs/node.exe';
  const entry = process.env.COLLABHUB_ENTRY || 'D:/Apps/CollabHub/bin/collab-hub-release.mjs';
  if (!isAbsolute(command) || !isAbsolute(entry)) throw Error('Use absolute paths for CollabHub.');
  return { type: 'stdio', command, args: [entry, 'mcp'] };
}

// One stdio connection per turn. The agent cannot choose the program, flags or environment.
export function connect(cwd, target = endpoint()) {
  const proc = spawn(target.command, target.args, { cwd, windowsHide: true, stdio: ['pipe','pipe','ignore'] });
  const lines = createInterface({input: proc.stdout, crlfDelay: Infinity});
  const pending = new Map();
  let seq = 0, ended = false;
  const stop = () => {
    if (ended) return;
    ended = true;
    lines.close();
    for (const p of pending.values()) p.reject(Error('CollabHub 连接中断。请查原回执，勿重派。'));
    pending.clear();
    proc.stdin.end();
  };
  proc.once('error', stop);
  proc.stdin.on('error', stop);
  proc.once('close', stop);
  lines.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { stop(); return; }
    const slot = pending.get(msg.id);
    if (!slot) return;
    pending.delete(msg.id);
    const r = msg.result;
    if (msg.error || r?.isError || !r) {
      let code = msg.error?.code;
      try { code = JSON.parse(r.content[0].text).code; } catch {}
      slot.reject(Error('CollabHub · ' + (code || 'RPC_ERROR')));
    } else slot.resolve(r);
  });
  function request(method, params) {
    return new Promise((resolve,reject) => {
      if (ended) return reject(Error('CollabHub 已断开'));
      const id = ++seq;
      pending.set(id, {resolve,reject});
      proc.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n');
    });
  }
  const ready = request('initialize', {protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'paseo-collabhub',version:'1'}})
    .then(() => !ended && proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n'));
  ready.catch(stop);
  return {
    async call(name, args) {
      await ready;
      const result = await request('tools/call', {name, arguments:args});
      if (!result.structuredContent) throw Error('CollabHub 返回内容不完整');
      return result.structuredContent;
    },
    close: stop,
  };
}
