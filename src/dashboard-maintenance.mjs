import path from 'node:path';
import fsSync from 'node:fs';
import { expireStaleApprovals } from './approval-gates.mjs';
import { APP_VERSION, DATA_DIR, DB_PATH } from './config.mjs';
import { canonicalFilePath, getMemberStatuses, getPreparedStmt } from './db.mjs';
import { checkExpiredCooldowns } from './triggers.mjs';

export function startDashboardMaintenance(db, isClosing) {
  const writeMaterializedStatusline = () => {
    if (isClosing() || !db || db.isOpen === false) return;
    if (db.__collabHubCanonicalPath !== canonicalFilePath(DB_PATH)) return;
    let tmp = null;
    try {
      const members = getMemberStatuses(db);
      const ready = members.filter((m) => ['online', 'idle'].includes(m.state)).length;
      const activeTasks = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM tasks WHERE state IN ('running', 'dispatching', 'dispatched')").get()?.c || 0);
      const pendingApprovals = Number(getPreparedStmt(db, "SELECT COUNT(*) AS c FROM approval_requests WHERE status = 'pending'").get()?.c || 0);
      const line = `CollabHub v${APP_VERSION} | fleet ${ready}/${members.length} | active ${activeTasks} | approvals ${pendingApprovals}`;
      if (fsSync.existsSync(DATA_DIR)) {
        const dst = path.join(DATA_DIR, 'statusline.txt');
        tmp = `${dst}.tmp.${process.pid}`;
        fsSync.writeFileSync(tmp, `${line}\n`, 'utf8');
        fsSync.renameSync(tmp, dst);
        tmp = null;
      }
    } catch {
      if (tmp) {
        try { fsSync.unlinkSync(tmp); } catch {}
      }
    }
  };

  const maintenanceSweepTimer = setInterval(() => {
    try { checkExpiredCooldowns(db); } catch {}
    try { expireStaleApprovals(db); } catch {}
    writeMaterializedStatusline();
  }, 30000);
  maintenanceSweepTimer.unref?.();
  writeMaterializedStatusline();

  return () => clearInterval(maintenanceSweepTimer);
}
