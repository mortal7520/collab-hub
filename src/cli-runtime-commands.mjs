import { APP_ROOT, WORKSPACE_ROOT } from './config.mjs';
import { discoverLocalAgents } from './discovery.mjs';
import { createHotBackup, listWorkspaceProjects, runSystemDoctor } from './doctor.mjs';
import { probeAllMembers } from './prober.mjs';
import { listAgents, registerAgent, removeAgent } from './registry.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, reconcileStaleTasks, saveIncidentLesson, toggleIncidentLesson } from './self-improve.mjs';
import { computeAgentTelemetry } from './telemetry.mjs';
import { getToolkitStatus } from './toolkit.mjs';

export const commands = {
  init() {
    console.log(JSON.stringify({ ok: true, app_root: APP_ROOT, workspace_root: WORKSPACE_ROOT, initialized: true }, null, 2));
  },
  async probe({ db }) {
    console.log(JSON.stringify({ ...(await probeAllMembers(db)), toolkit: getToolkitStatus() }, null, 2));
  },
  agents({ db, flag, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') {
      console.log(JSON.stringify(listAgents(db, { includeDisabled: true }), null, 2));
    } else if (sub === 'add') {
      const agentId = flag('id') || positionals[1];
      const name = flag('name') || positionals[2] || agentId;
      const driver = flag('driver') || positionals[3];
      const cfgRaw = flag('config', '{}');
      console.log(JSON.stringify(registerAgent(db, {
        agentId,
        name,
        driver,
        roles: String(flag('roles', 'researcher,reviewer')).split(',').map((s) => s.trim()).filter(Boolean),
        config: JSON.parse(cfgRaw),
      }), null, 2));
    } else if (sub === 'remove') {
      console.log(JSON.stringify(removeAgent(db, flag('id') || positionals[1]), null, 2));
    } else {
      throw new Error(`Unknown agents subcommand "${sub}". Use: list | add | remove`);
    }
  },
  async discover({ db }) {
    console.log(JSON.stringify(await discoverLocalAgents(db), null, 2));
  },
  async doctor({ db, flags }) {
    const rep = await runSystemDoctor(db);
    if (flags.backup) rep.backup = createHotBackup(db);
    console.log(JSON.stringify(rep, null, 2));
  },
  'self-check'({ db }) {
    console.log(JSON.stringify(diagnoseSystem(db), null, 2));
  },
  'self-heal'({ db, flags }) {
    if (flags.apply !== undefined && flags.apply !== true && flags.apply !== 'true' && flags.apply !== 'false') {
      throw new Error('--apply accepts only true/false or bare flag');
    }
    console.log(JSON.stringify(applySelfHeal(db, {
      apply: flags.apply === true || flags.apply === 'true',
      recordLessons: flags['no-lessons'] ? false : true,
    }), null, 2));
  },
  lessons({ db, flag, flags, positionals }) {
    const sub = positionals[0] || 'list';
    if (sub === 'list') console.log(JSON.stringify({ lessons: listIncidentLessons(db) }, null, 2));
    else if (sub === 'save') {
      console.log(JSON.stringify({
        lesson: saveIncidentLesson(db, {
          project: flag('project', '*'),
          member: flag('member', '*'),
          role: flag('role', '*'),
          errorCode: flag('code', ''),
          pattern: flag('pattern'),
          guardrail: flag('guardrail'),
        }),
      }, null, 2));
    } else if (sub === 'toggle') {
      console.log(JSON.stringify({ lesson: toggleIncidentLesson(db, Number(positionals[1] || flag('id')), flags.active !== 'false' && !flags.disable) }, null, 2));
    } else throw new Error(`Unknown lessons subcommand "${sub}". Use: list | save | toggle`);
  },
  backup({ db }) {
    console.log(JSON.stringify(createHotBackup(db), null, 2));
  },
  metrics({ db, flag }) {
    console.log(JSON.stringify(computeAgentTelemetry(db, { days: Number(flag('days', '30')) }), null, 2));
  },
  workspaces() {
    console.log(JSON.stringify(listWorkspaceProjects(), null, 2));
  },
  'reconcile-stale'({ db, flag, flags }) {
    console.log(JSON.stringify(reconcileStaleTasks(db, {
      taskIds: flag('ids') ? String(flag('ids')).split(',').map((s) => s.trim()).filter(Boolean) : null,
      resolution: flag('resolution', 'cancelled'),
      note: flag('note', ''),
      confirmed: flags.confirm === true,
    }), null, 2));
  },
};
