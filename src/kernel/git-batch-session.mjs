import { spawn } from 'node:child_process';

const HEADER = /^(\S+) (blob|tree|commit|tag) (\d+)$/;

export function createBatchSession(cwd, { idleMs = 30000 } = {}) {
  let child = null;
  let idleTimer = null;
  const queue = [];
  let head = 0;

  function reset(error) {
    clearTimeout(idleTimer);
    idleTimer = null;
    const previous = child;
    child = null;
    previous?.stdin.end();
    previous?.kill();
    while (head < queue.length) queue[head++].reject(error);
    queue.length = 0;
    head = 0;
  }

  function idle() {
    child.unref();
    child.stdin.unref?.();
    child.stdout.unref?.();
    idleTimer = setTimeout(close, idleMs);
    idleTimer.unref();
  }

  function finish(result) {
    queue[head].resolve(result);
    queue[head++] = undefined;
    if (head === queue.length) {
      queue.length = 0;
      head = 0;
      idle();
    } else if (head >= 1024 && head * 2 >= queue.length) {
      queue.splice(0, head);
      head = 0;
    }
  }

  function consume(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const job = queue[head];
      if (!job) throw new Error('Unexpected git cat-file response without a pending request');
      if (!job.header) {
        const newline = chunk.indexOf(10, offset);
        if (newline < 0) {
          job.parts.push(chunk.subarray(offset));
          return;
        }
        job.parts.push(chunk.subarray(offset, newline));
        const line = Buffer.concat(job.parts).toString('utf8').replace(/\r$/, '');
        job.parts.length = 0;
        offset = newline + 1;
        if (line.endsWith(' missing')) {
          finish({ missing: true, oid: line.slice(0, -8), type: null, size: 0, content: null });
          continue;
        }
        const match = HEADER.exec(line);
        if (!match || !Number.isSafeInteger(Number(match[3]))) {
          throw new Error(`Unexpected git cat-file header: ${line.slice(0, 120)}`);
        }
        job.header = { missing: false, oid: match[1], type: match[2], size: Number(match[3]) };
        if (job.infoOnly) {
          finish({ ...job.header, content: null });
          continue;
        }
        job.remaining = job.header.size;
      }
      const count = Math.min(job.remaining, chunk.length - offset);
      if (count) job.parts.push(chunk.subarray(offset, offset + count));
      job.remaining -= count;
      offset += count;
      if (offset === chunk.length) return;
      if (chunk[offset++] !== 10) throw new Error('Invalid git cat-file object terminator');
      finish({ ...job.header, content: Buffer.concat(job.parts, job.header.size) });
    }
  }

  function start() {
    const proc = spawn('git', ['--no-optional-locks', 'cat-file', '--batch-command'], {
      cwd,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    child = proc;
    const fail = (error) => { if (child === proc) reset(error); };
    proc.on('error', fail);
    proc.stdin.on('error', fail);
    proc.stdout.on('error', fail);
    proc.stdout.on('data', (chunk) => {
      if (child !== proc) return;
      try { consume(chunk); } catch (error) { fail(error); }
    });
    // 'close' follows the last stdout frame, even when 'exit' arrives first.
    proc.on('close', () => fail(new Error('git cat-file --batch-command exited unexpectedly')));
    return proc;
  }

  function readObject(spec, { infoOnly = false } = {}) {
    return new Promise((resolve, reject) => {
      const clean = String(spec || '').replace(/[\r\n\0]/g, '');
      if (!clean) throw new Error('Empty git object spec');
      const proc = child ?? start();
      if (head === queue.length) {
        clearTimeout(idleTimer);
        idleTimer = null;
        proc.ref();
        proc.stdin.ref?.();
        proc.stdout.ref?.();
      }
      queue.push({ header: null, parts: [], infoOnly, resolve, reject });
      try {
        proc.stdin.write(`${infoOnly ? 'info' : 'contents'} ${clean}\n`);
      } catch (error) {
        reset(error);
      }
    });
  }

  function close() {
    reset(new Error('git cat-file batch session closed'));
  }

  return { readObject, close, inFlightCount: () => queue.length - head };
}
