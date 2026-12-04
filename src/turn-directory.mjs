import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { APP_ROOT } from './config.mjs';

const prefix = '.collabhub-tmp-';
const ledger = path.join(APP_ROOT, 'data', 'cli-turn-leases');
const stat = name => fs.lstatSync(name, {bigint:true, throwIfNoEntry:false});
const identity = entry => [String(entry.dev), String(entry.ino)];
const matches = (entry, [dev, ino]) => entry?.isDirectory() && String(entry.dev) === dev && String(entry.ino) === ino;
const warn = error => process.emitWarning('CLI scratch cleanup: ' + error.message);
const fileFor = id => path.join(ledger, id + '.json');

function stillAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

// The private host ledger supplies the parent, inode and random marker.
// Never enumerate or trust candidate directories found in a repository.
function removeOwned(record) {
  const {parent, directory, id} = record;
  if (!path.isAbsolute(parent) || path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith(prefix) || !matches(stat(parent),record.parentIdentity)) return false;
  const quarantine = path.join(parent, prefix + 'gc-' + id);
  const owned = name => matches(stat(name),record.directoryIdentity) && stat(path.join(name,'.owner-' + id))?.isFile();
  if (!stat(quarantine)) {
    if (!stat(directory)) return true;
    if (!owned(directory)) return false;
    fs.renameSync(directory,quarantine);
  }
  // Verify the moved entry again in case a replacement raced with rename.
  if (!owned(quarantine)) return false;
  fs.rmSync(quarantine,{recursive:true,force:true,maxRetries:1});
  return true;
}

function verifyLedger() {
  const expected = path.join(fs.realpathSync(APP_ROOT), 'data', 'cli-turn-leases');
  if (!stat(ledger)?.isDirectory() || path.relative(expected,fs.realpathSync(ledger)) !== '') {
    throw new Error('Turn lease registry was redirected');
  }
}

function storeRecord(record, initial=false) {
  const file=fileFor(record.id);
  if(initial) {
    const data=path.dirname(ledger);
    fs.mkdirSync(data,{recursive:true,mode:0o700});
    if(!stat(data)?.isDirectory()) throw new Error('Turn lease data directory was redirected');
    fs.mkdirSync(ledger,{recursive:true,mode:0o700});
    verifyLedger();
    fs.writeFileSync(file,JSON.stringify(record),{flag:'wx',mode:0o600});
    return;
  }
  verifyLedger();
  const temporary=file+'.'+randomUUID()+'.tmp';
  try {
    fs.writeFileSync(temporary,JSON.stringify(record),{flag:'wx',mode:0o600});
    fs.renameSync(temporary,file);
  } finally {
    fs.rmSync(temporary,{force:true});
  }
}

export function reclaimTurnDirectories() {
  let names;
  try { if(!stat(ledger)) return; verifyLedger(); names=fs.readdirSync(ledger); } catch(error) { if(error.code!=='ENOENT') warn(error); return; }
  for(const name of names) {
    if(!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
    const file=path.join(ledger,name);
    try {
      const info=stat(file);
      if(!info?.isFile() || info.nlink!==1n || info.size>16384n) continue;
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      if(record.version!==1 || name!==record.id+'.json' || record.host!==os.hostname() || record.platform!==process.platform) continue;
      if(record.state!=='released' && (record.state!=='spawned' || stillAlive(record.ownerPid) || stillAlive(record.childPid))) continue;
      if(removeOwned(record)) fs.rmSync(file,{force:true});
    } catch(error) { if(error.code!=='ENOENT') warn(error); }
  }
}

export function privateTurnDirectory(parent, {recoverable=false}={}) {
  if(recoverable) reclaimTurnDirectories();
  parent = fs.realpathSync(parent);
  const directory = fs.mkdtempSync(path.join(parent,prefix));
  const record={version:1, id:randomUUID(), host:os.hostname(), platform:process.platform,
    ownerPid:process.pid, childPid:null, state:'allocating', parent, directory,
    parentIdentity:identity(stat(parent)), directoryIdentity:identity(stat(directory))};
  let registered=false, removed=false;
  function removeTemp() {
    if(removed) return;
    try {
      // This callback means the launcher has exited, or was never started.
      if(registered && record.state!=='released') {
        record.state='released';
        storeRecord(record);
      }
      removed=removeOwned(record);
      if(removed && registered) fs.rmSync(fileFor(record.id),{force:true});
    } catch(error) { warn(error); }
  }
  function registerChild(pid) {
    if(!registered || !pid) return;
    record.state='spawned'; record.childPid=pid;
    storeRecord(record);
  }
  try {
    fs.writeFileSync(path.join(directory,'.owner-'+record.id),'',{flag:'wx',mode:0o600});
    fs.writeFileSync(path.join(directory,'.gitignore'), '*\n', {flag:'wx'});
    if(recoverable) { storeRecord(record,true); registered=true; }
  } catch(error) {
    removeTemp();
    throw error;
  }
  return {directory,removeTemp,registerChild};
}
