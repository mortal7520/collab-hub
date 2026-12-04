import path from 'node:path';
import { WORKSPACE_ROOT } from './config.mjs';
import { getMemberStatuses } from './db.mjs';
import { analyzeArchitectureHealth, computeAssetCoverage, computeBlastRadius, distillGraphContext, rankAssetsPageRank, scanProjectAssets } from './dual-graph.mjs';
import { buildA2AAgentCard, exportOtlpGenAiTraces } from './interop.mjs';
import { auditTokenEfficiency, getLiveAgentUsageAsync } from './live-usage.mjs';
import { planDispatch } from './prober.mjs';
import { decomposeFirstPrinciplesSquad, planWorkOrder } from './router.mjs';
import { encodeToon } from './toon.mjs';
import { detectStuckPatterns } from './stuck-detector.mjs';
import { bootstrapWorkspace } from './bootstrap.mjs';
import { buildSessionBrief } from './session-hooks.mjs';

export const commands = {
  async usage({ db, flag, flags }) {
    const out = flags.audit
      ? auditTokenEfficiency(db, { includeLocalScan: !flags['no-scan'] })
      : (flags.traces
        ? exportOtlpGenAiTraces(db, {
          batchId: flag('batch') || null,
          taskId: flag('task') || null,
          limit: Number(flag('limit', '50')),
        })
        : await getLiveAgentUsageAsync(db, {
          includeLocalScan: !flags['no-scan'],
          includeOllama: flags.ollama !== false,
        }));
    console.log(flag('format') === 'toon' ? encodeToon(out) : JSON.stringify(out, null, 2));
  },
  plan({ db, flag, flags, positionals }) {
    const planPrompt = flag('prompt', positionals.join(' '));
    const planOut = planDispatch(db, {
      role: flag('role', 'researcher'),
      prompt: planPrompt,
      title: flag('title', ''),
      taskCategory: flag('category'),
      complexity: flag('complexity'),
      strategy: flag('strategy', 'balanced'),
      requireBackgroundAuto: flags.bg === true,
    });
    if (flags.squad === true) {
      planOut.squad = decomposeFirstPrinciplesSquad(getMemberStatuses(db), {
        goal: planPrompt || '',
      });
    }
    if (flags['work-order'] === true) {
      planOut.work_order = planWorkOrder(getMemberStatuses(db), {
        goal: planPrompt || '',
        projectDir: flag('dir') || null,
        strategy: flag('strategy', 'balanced'),
      });
    }
    console.log(flag('format') === 'toon' ? encodeToon(planOut) : JSON.stringify(planOut, null, 2));
  },
  graph({ db, flag, positionals }) {
    const sub = positionals[0] || 'coverage';
    if (sub === 'scan') {
      console.log(JSON.stringify(scanProjectAssets(db, {
        projectDir: flag('dir') || null,
        project: flag('project'),
        maxFiles: Number(flag('max', '200')),
      }), null, 2));
    } else if (sub === 'coverage') {
      console.log(JSON.stringify(computeAssetCoverage(db, {
        project: flag('project'),
        missionId: flag('mission'),
      }), null, 2));
    } else if (sub === 'rank') {
      const focusRaw = flag('focus', '');
      console.log(JSON.stringify(rankAssetsPageRank(db, {
        project: flag('project'),
        focusAssets: focusRaw ? String(focusRaw).split(',').map((s) => s.trim()).filter(Boolean) : [],
        limit: Number(flag('limit', '30')),
      }), null, 2));
    } else if (sub === 'impact') {
      const rawTargets = positionals[1] || flag('target') || '';
      const targetAssets = String(rawTargets).split(',').map((s) => s.trim()).filter(Boolean);
      console.log(JSON.stringify(computeBlastRadius(db, {
        project: flag('project'),
        targetAssets,
        maxDepth: Number(flag('depth', '4')),
      }), null, 2));
    } else if (sub === 'distill') {
      const focusRaw = flag('focus', '');
      console.log(distillGraphContext(db, {
        project: flag('project'),
        missionId: flag('mission'),
        focusFiles: focusRaw ? String(focusRaw).split(',').map((s) => s.trim()).filter(Boolean) : [],
        maxChars: Number(flag('max', '1800')),
      }));
    } else if (sub === 'stuck') {
      console.log(JSON.stringify(detectStuckPatterns(db, {
        windowMinutes: Number(flag('window', '120')),
        project: flag('project'),
        batchId: flag('batch'),
        missionId: flag('mission'),
      }), null, 2));
    } else {
      throw new Error(`Unknown graph subcommand "${sub}". Use: scan | coverage | rank | impact | distill | stuck`);
    }
  },
  bootstrap({ db, flag }) {
    console.log(JSON.stringify(bootstrapWorkspace(db, {
      workspaceRoot: flag('dir', WORKSPACE_ROOT),
      maxRepos: Number(flag('max-repos', '6')),
    }), null, 2));
  },
  brief({ db, flag }) {
    const res = buildSessionBrief(db, {
      projectDir: flag('dir') || null,
      client: flag('client', 'cli'),
      mode: flag('mode', 'standard'),
    });
    console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
  },
  'arch-health'({ db, flag }) {
    const res = analyzeArchitectureHealth(db, {
      projectDir: flag('dir') ? path.resolve(flag('dir')) : WORKSPACE_ROOT,
      project: flag('project') || null,
      maxFiles: Number(flag('max', '200')),
      persistScan: false,
    });
    console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
  },
  'a2a-card'({ db }) {
    console.log(JSON.stringify(buildA2AAgentCard(db), null, 2));
  },
};
