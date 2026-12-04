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

function within(root, target) {
  const relative=path.relative(root,target);
  return relative==='' || (!path.isAbsolute(relative) && relative!=='..' && !relative.startsWith('..'+path.sep));
}

// Resolve missing suffixes against their real existing ancestor before mkdir.
// Mounted Windows volumes enforce Windows ACLs; native POSIX staging must be
// owned by the current user and have no group/other access.
function nearest(target) {
  let current=path.resolve(target);
  while(!stat(current)) {
    const parent=path.dirname(current);
    if(parent===current) throw Object.assign(new Error('Volume is unavailable'),{code:'ENOENT'});
    current=parent;
  }
  return {real:fs.realpathSync(current), suffix:path.relative(current,path.resolve(target))};
}

function canonical(target) {
  const {real,suffix}=nearest(target);
  return path.join(real,suffix);
}

function privateStage(root) {
  const entry=stat(root);
  if(!entry?.isDirectory() || path.relative(root,fs.realpathSync(root))!=='') return false;
  if(process.platform==='win32') return true;
  if(entry.uid!==BigInt(process.getuid())) return false;
  const v9fs=fs.statfsSync(root).type===0x01021997;
  return v9fs || (entry.mode & 0o077n)===0n;
}

function stageFor(parent, project) {
  const configured=process.env.COLLAB_HUB_TURN_STAGING_ROOT;
  const roots=[path.join(APP_ROOT,'data','cli-turn-staging'),
    ...(configured && path.isAbsolute(configured)?[configured]:[]),
    path.join(os.homedir(),'.collab-hub','cli-turn-staging')];
  for(const target of roots) {
    try {
      const {real,suffix}=nearest(target);
      const absolute=path.join(real,suffix);
      if(fs.statSync(real,{bigint:true}).dev!==stat(parent).dev || within(project,absolute)) continue;
      // Reject redirections in the selected host path, including junctions.
      if(path.relative(path.resolve(target),absolute)!=='') continue;
      fs.mkdirSync(absolute,{recursive:true,mode:0o700});
      if(privateStage(absolute)) return absolute;
    } catch(error) {
      if(!['ENOENT','EACCES','EPERM','EROFS','ENOTDIR','EEXIST'].includes(error.code)) throw error;
    }
  }
  throw Object.assign(new Error('Configure COLLAB_HUB_TURN_STAGING_ROOT to a private same-volume directory outside the project'),
    {code:'CLI_SCRATCH_UNAVAILABLE'});
}

// The private host ledger supplies the parent, inode and random marker.
// Never enumerate or trust candidate directories found in a repository.
function removeOwned(record, certify) {
  const {parent, directory, id} = record;
  if (!path.isAbsolute(parent) || path.dirname(directory) !== parent ||
      !path.basename(directory).startsWith(prefix) || !matches(stat(parent),record.parentIdentity)) return false;
  const {stage, project}=record;
  if(within(project,stage) || !privateStage(stage) || !matches(stat(stage),record.stageIdentity)) {
    throw new Error('Private cleanup staging changed; original scratch retained');
  }
  const quarantine = path.join(stage,id);
  const owned = name => matches(stat(name),record.directoryIdentity) && stat(path.join(name,'.owner-' + id))?.isFile();
  if (!stat(quarantine)) {
    if (!stat(directory)) return true;
    if (!owned(directory)) return false;
    fs.renameSync(directory,quarantine);
  }
  // Verify the moved entry again in case a replacement raced with rename.
  if (!matches(stat(quarantine),record.directoryIdentity) || (!record.quarantined && !owned(quarantine))) {
    throw new Error('Moved scratch identity changed; preserved for inspection at ' + quarantine);
  }
  if (!record.quarantined && certify) {
    record.quarantined=true;
    certify(record);
  }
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
      if(record.version!==2 || name!==record.id+'.json' || record.host!==os.hostname() || record.platform!==process.platform) continue;
      if(record.state!=='released' && (record.state!=='spawned' || stillAlive(record.ownerPid) || stillAlive(record.childPid))) continue;
      if(removeOwned(record,storeRecord)) fs.rmSync(file,{force:true});
    } catch(error) { if(error.code!=='ENOENT') warn(error); }
  }
}

export function privateTurnDirectory(parent, {recoverable=false,writableRoot=parent}={}) {
  parent = fs.realpathSync(parent);
  const project=fs.realpathSync(writableRoot);
  if(recoverable && within(project,canonical(ledger))) {
    throw Object.assign(new Error('CLI ownership ledger must be outside the project'),{code:'CLI_SCRATCH_UNAVAILABLE'});
  }
  if(recoverable) reclaimTurnDirectories();
  const stage=stageFor(parent,project);
  const directory = fs.mkdtempSync(path.join(parent,prefix));
  const record={version:2, project, stage, stageIdentity:identity(stat(stage)), id:randomUUID(), host:os.hostname(), platform:process.platform,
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
      removed=removeOwned(record,registered?storeRecord:undefined);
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
