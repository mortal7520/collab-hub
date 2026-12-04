import fs from 'node:fs';
import path from 'node:path';
import { WORKSPACE_ROOT } from './config.mjs';
import { compressContextPayload } from './context-compressor.mjs';
import { encodeToon } from './toon.mjs';
import { runDogfoodAudit } from './dogfood.mjs';
import { auditDeliverableQuality, scaffoldDesignSystemMd, scaffoldVibeSpecMd } from './quality-gate.mjs';

export const commands = {
  async dogfood({ db, flag, flags }) {
    const res = await runDogfoodAudit(db, {
      projectDir: flag('dir') ? path.resolve(flag('dir')) : process.cwd(),
      baseUrl: flag('url') || null,
      spawnEphemeralServer: flags.ephemeral === true || !flag('url'),
      recordItems: flags['no-record'] !== true,
      includeArchHealth: flags['arch-health'] === true,
    });
    console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
  },
  quality({ db, flag, flags }) {
    const rawFiles = flag('files', '');
    const files = rawFiles ? String(rawFiles).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const res = auditDeliverableQuality(db, {
      projectDir: flag('dir') ? path.resolve(flag('dir')) : WORKSPACE_ROOT,
      files,
      project: flag('project') || null,
      maxFiles: Number(flag('max', '160')),
      strict: flags.strict === true,
      recordReceipt: flags.record === true,
      actor: flag('actor', 'cli'),
      taskId: flag('task') || null,
    });
    console.log(flag('format') === 'toon' ? encodeToon(res) : JSON.stringify(res, null, 2));
  },
  'design-md'({ flag, flags }) {
    const res = scaffoldDesignSystemMd({
      projectDir: flag('dir') ? path.resolve(flag('dir')) : null,
      projectName: flag('name') || null,
      preset: flag('preset', 'precision-obsidian'),
      outputPath: flag('out', 'DESIGN.md'),
      write: flags.write === true,
      overwrite: flags.overwrite === true,
    });
    console.log(JSON.stringify(res, null, 2));
  },
  'vibe-spec'({ flag, flags, positionals }) {
    const res = scaffoldVibeSpecMd({
      projectDir: flag('dir') ? path.resolve(flag('dir')) : null,
      projectName: flag('name') || null,
      goal: flag('goal', positionals.join(' ')),
      outputPath: flag('out', 'SPEC.md'),
      write: flags.write === true,
      overwrite: flags.overwrite === true,
    });
    console.log(JSON.stringify(res, null, 2));
  },
  compress({ flag, flags, positionals }) {
    const targetFile = flag('file', '');
    let rawInput = flag('text', positionals.join(' '));
    if (targetFile) {
      const absFile = path.resolve(targetFile);
      const st = fs.statSync(absFile);
      if (st.size > 5 * 1024 * 1024) throw new Error('Input file exceeds 5MB limit');
      rawInput = fs.readFileSync(absFile, 'utf8');
    } else if (!rawInput && flags.stdin === true) {
      rawInput = fs.readFileSync(0, 'utf8');
    }
    const res = compressContextPayload(rawInput, {
      mode: flag('mode', 'auto'),
      maxChars: Number(flag('max-chars', '12000')),
    });
    console.log(JSON.stringify(res, null, 2));
  },
};
