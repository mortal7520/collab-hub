import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { APP_ROOT } from './config.mjs';

const prefix = '.collabhub-tmp-';
const ledger = path.join(APP_ROOT, 'data', 'cli-turn-leases');
const stat = name => fs.lstatSync(name, {bigint:true, throwIfNoEntry:false});
const identity = entry => [String(entry.dev), String(entry.ino)];
const matches = (entry, [dev, ino]) => entry?.isDirectory() && String(entry.dev) === dev && String(entry.ino) === ino;
const warn = error => process.emitWarning('CLI scratch cleanup: ' + error.message);
const stagingLedgerName = '.leases-' + createHash('sha256').update(path.resolve(APP_ROOT)).digest('hex');
const location = Symbol('verified registry location');
const fileFor = record => path.join(record[location] ?? ledger, record.id + '.json');

function stillAlive(pid, group=false) {
  if (!Number.isSafeInteger(pid) || pid < 1) return true;
  try { process.kill(group ? -pid : pid, 0); return true; }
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

function stageRoots() {
  const configured=process.env.COLLAB_HUB_TURN_STAGING_ROOT;
  return [path.join(APP_ROOT,'data','cli-turn-staging'),
    ...(configured && path.isAbsolute(configured)?[configured]:[]),
    path.join(os.homedir(),'.collab-hub','cli-turn-staging')];
}

function stageFor(parent, project) {
  for(const target of stageRoots()) {
    try {
      const {real,suffix}=nearest(target);
      const absolute=path.join(real,suffix);
      if(within(project,absolute) || (parent && fs.statSync(real,{bigint:true}).dev!==stat(parent).dev)) continue;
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
    // Node has no portable no-replace directory rename. A directory link
    // reopens the original name atomically if it is free; EEXIST preserves
    // the replacement exactly. Never recursively remove the staged entry.
    let restored=false;
    if(stat(quarantine)?.isDirectory()) {
      try {fs.symlinkSync(quarantine,directory,process.platform==='win32'?'junction':'dir'); restored=true;}
      catch(error) {if(error.code!=='EEXIST') warn(error);}
    }
    throw Object.assign(new Error('Foreign directory preserved at '+quarantine+
      (restored?' and linked from ':'; inspect original name ')+directory),{recoveryPath:quarantine});
  }
  if (!record.quarantined && certify) {
    record.quarantined=true;
    certify(record);
  }
  fs.rmSync(quarantine,{recursive:true,force:true,maxRetries:1});
  return true;
}

function verifyLedger(dir) {
  if(dir!==ledger) {
    if(!privateStage(path.dirname(dir)) || !privateStage(dir)) throw new Error('Private staging registry was redirected');
    return;
  }
  const expected = path.join(fs.realpathSync(APP_ROOT), 'data', 'cli-turn-leases');
  if (!stat(ledger)?.isDirectory() || path.relative(expected,fs.realpathSync(ledger)) !== '') {
    throw new Error('Turn lease registry was redirected');
  }
}

function storeRecord(record, initial=false) {
  const file=fileFor(record), dir=path.dirname(file);
  if(initial) {
    const data=path.dirname(dir);
    fs.mkdirSync(data,{recursive:true,mode:0o700});
    if(!stat(data)?.isDirectory()) throw new Error('Turn lease data directory was redirected');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    verifyLedger(dir);
    fs.writeFileSync(file,JSON.stringify(record),{flag:'wx',mode:0o600});
    return;
  }
  verifyLedger(dir);
  const temporary=file+'.'+randomUUID()+'.tmp';
  const sleepView = process.platform === 'win32' ? new Int32Array(new SharedArrayBuffer(4)) : null;
  try {
    fs.writeFileSync(temporary,JSON.stringify(record),{flag:'wx',mode:0o600});
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(temporary,file); break; }
      catch (err) {
        if (process.platform === 'win32' && attempt < 6 && (err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES')) {
          Atomics.wait(sleepView, 0, 0, 5 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } finally {
    fs.rmSync(temporary,{force:true});
  }
}

function retain(record, reason, recoveryPath=record.directory) {
  record.state='inspection';
  record.reason=reason;
  record.recovery_path=recoveryPath;
  storeRecord(record);
  warn(new Error(reason+'; retained '+recoveryPath+'; receipt '+fileFor(record)));
}

function groupActive(record) {
  return process.platform!=='win32' && record.childPid && stillAlive(record.groupPid ?? record.childPid,true);
}

function cleanRecord(record) {
  try {
    if(removeOwned(record,storeRecord)) { fs.rmSync(fileFor(record),{force:true}); return true; }
    retain(record,'Scratch identity changed before cleanup');
  } catch(error) {
    const staged=path.join(record.stage,record.id);
    retain(record,error.message,error.recoveryPath ?? (stat(staged)?staged:record.directory));
  }
  return false;
}

export function reclaimTurnDirectories(project) {
  const candidates=[ledger,...stageRoots().map(stage=>path.join(stage,stagingLedgerName))];
  for(const dir of new Set(candidates)) {
    if(!project || !within(project,path.resolve(dir))) reclaimFrom(dir,project);
  }
}

function reclaimFrom(dir,project) {
  let names;
  try {
    if(!stat(dir) || (project && within(project,fs.realpathSync(dir)))) return;
    verifyLedger(dir); names=fs.readdirSync(dir);
  } catch(error) { if(error.code!=='ENOENT') warn(error); return; }
  for(const name of names) {
    if(!/^[0-9a-f-]{36}\.json$/.test(name)) continue;
    const file=path.join(dir,name);
    try {
      const info=stat(file);
      if(!info?.isFile() || info.nlink!==1n || info.size>16384n) continue;
      const record=JSON.parse(fs.readFileSync(file,'utf8'));
      record[location]=dir;
      if(record.version!==2 || name!==record.id+'.json' || record.host!==os.hostname() || record.platform!==process.platform) continue;
      if(!['allocating','spawned','released','waiting_for_group'].includes(record.state)) continue;
      if(!['waiting_for_group','released'].includes(record.state) && stillAlive(record.ownerPid)) continue;
      if(record.childPid && (stillAlive(record.childPid) || groupActive(record))) continue;
      if(record.state==='allocating' || (process.platform==='win32' && record.proof!=='no_child')) {
        retain(record,'Foreground I/O completion could not be confirmed after restart');
        continue;
      }
      cleanRecord(record);
    } catch(error) { if(error.code!=='ENOENT') warn(error); }
  }
}

export function privateTurnDirectory(parent, {recoverable=false,writableRoot=parent,hostManaged=false}={}) {
  parent = fs.realpathSync(parent);
  const project=fs.realpathSync(writableRoot);
  const ledgerInProject=recoverable && within(project,canonical(ledger));
  if(ledgerInProject && !hostManaged) {
    throw Object.assign(new Error('CLI ownership ledger must be outside the project'),{code:'CLI_SCRATCH_UNAVAILABLE'});
  }
  if(recoverable) reclaimTurnDirectories(project);
  const stage=stageFor(hostManaged ? null : parent,project);
  if(hostManaged) parent=stage;
  const directory = fs.mkdtempSync(path.join(parent,prefix));
  const record={version:2, project, stage, stageIdentity:identity(stat(stage)), id:randomUUID(), host:os.hostname(), platform:process.platform,
    ownerPid:process.pid, childPid:null, state:'allocating', parent, directory,
    parentIdentity:identity(stat(parent)), directoryIdentity:identity(stat(directory))};
  if(ledgerInProject) record[location]=path.join(stage,stagingLedgerName);
  let registered=false, removed=false;
  function removeTemp({uncertain=false}={}) {
    if(removed || record.state==='inspection') return;
    try {
      if(!registered) { removed=removeOwned(record); return; }
      if(process.platform==='win32' && uncertain && record.childPid) {
        retain(record,'Original output pipes did not reach a confirmed natural close');
        return;
      }
      if(groupActive(record)) {
        record.state='waiting_for_group';
        storeRecord(record);
        return;
      }
      record.state='released';
      record.proof=record.childPid?'foreground_eof':'no_child';
      storeRecord(record);
      removed=cleanRecord(record);
    } catch(error) { warn(error); }
  }
  function registerChild(pid) {
    if(!registered || !pid) return;
    record.state='spawned'; record.childPid=pid;
    if(process.platform!=='win32') record.groupPid=pid;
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

export function turnTemporaryEnvironment(directory) {
  return { TEMP: directory, TMP: directory, TMPDIR: directory };
}
