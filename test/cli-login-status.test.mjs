import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { probeCliProvider } from '../src/cli-session-drivers.mjs';

test('login status uses only explicit provider receipts and never exposes raw account output',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'hub-login-probe-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const script=path.join(root,'provider.mjs'),record=path.join(root,'invoked');
  fs.writeFileSync(script,`
    import fs from 'node:fs';
    const [record,state,...args]=process.argv.slice(2);
    const help='acp  Start ACP\\n--mode\\n--sandbox\\n--include-default-customizations\\n--json --skip-git-repo-check --ignore-user-config --output-format --safe-mode --restricted --permission-prompts';
    if(args.includes('--version')) console.log('1.2.3');
    else if(args.includes('--help')) console.log(help);
    else{
      fs.appendFileSync(record,JSON.stringify(args)+'\\n');
      if(state==='fail'){console.error('fixture-private@example.test: status unavailable');process.exit(2);}
      if(args.join(' ')==='login status') console.error(state==='in'?'Logged in using fixture-private@example.test':'Not logged in');
      else if(args.join(' ')==='auth status --json') console.log(JSON.stringify({loggedIn:state==='in',email:'fixture-private@example.test',token:'secret-fixture-token'}));
      else process.exit(3);
      process.exitCode=state==='in'?0:1;
    }
  `);
  for(const protocol of ['codex','claude','acp']) {
    const config={protocol,command:protocol==='acp'?'agy':protocol};
    const resolver=state=>()=>({exe:process.execPath,prefix:[script,record,state],cwd:root});
    const untouched=await probeCliProvider(protocol,config,'native',resolver('in'));
    assert.equal(untouched.authentication,'not_checked');
    assert.equal(fs.existsSync(record),false);
    for(const [state,expected] of [['in','logged_in'],['out','logged_out'],['fail','unknown']]) {
      const got=await probeCliProvider(protocol,config,'native',{resolveLaunch:resolver(state),checkLogin:true});
      assert.equal(got.available,true);
      assert.equal(got.authentication,protocol==='acp'?'unsupported':expected);
      assert.doesNotMatch(JSON.stringify(got),/fixture-private|secret-fixture-token/);
      if(protocol==='acp') assert.equal(fs.existsSync(record),false);
      else {
        assert.deepEqual(JSON.parse(fs.readFileSync(record,'utf8')),protocol==='codex'?['login','status']:['auth','status','--json']);
        fs.unlinkSync(record);
      }
    }
  }
});
