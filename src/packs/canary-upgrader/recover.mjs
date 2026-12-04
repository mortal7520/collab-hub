import { parseArgs } from 'node:util';
import { recoverInterruptedRestore } from './index.mjs';

const usage = 'node src/packs/canary-upgrader/recover.mjs --db PATH [--export-original | --after-writers-stopped rollback|keep_publication]';

function main() {
  const { values } = parseArgs({ options: {
    db: { type: 'string' }, help: { type: 'boolean' },
    'export-original': { type: 'boolean' }, 'after-writers-stopped': { type: 'string' },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.db) throw new Error(usage);
  const report = recoverInterruptedRestore({
    target_db_path: values.db,
    export_offline_copy: values['export-original'],
    after_writers_stopped: values['after-writers-stopped'],
  });
  console.log(JSON.stringify(report, null, 2));
  const exported = values['export-original'] && report.warnings.length > 0 && report.warnings.every(warning => warning.offline_recovery?.copy);
  if (!report.ok && !exported) process.exitCode = 1;
}

if (import.meta.main) {
  try { main(); }
  catch (err) { console.error(err.message); process.exitCode = 1; }
}