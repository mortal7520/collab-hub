import { sendJsonResult } from './http-json-result.mjs';
import { createHotBackup } from './doctor.mjs';
import { applySelfHeal, diagnoseSystem, listIncidentLessons, saveIncidentLesson, toggleIncidentLesson } from './self-improve.mjs';
import { readBoundedJson } from './dashboard-http.mjs';

export function createDashboardHealthRoutes(db, { dispatchDeps, sendJson, getCachedCass }) {
  return {
    "GET /api/system/self-check": function getSystemSelfCheck(req, res) {
      sendJson(res, 200, diagnoseSystem(db, { worktreeDir: dispatchDeps.worktreeRoot }));
    },
    "POST /api/system/self-heal": async function postSystemSelfHeal(req, res) {
      const parsed = await readBoundedJson(req);
      try {
        if (parsed.apply !== undefined && typeof parsed.apply !== 'boolean') {
          sendJson(res, 400, { error: 'apply must be a strict boolean (true or false)' });
          return;
        }
        sendJson(res, 200, applySelfHeal(db, {
          apply: parsed.apply === true,
          recordLessons: parsed.record_lessons !== false,
          worktreeDir: dispatchDeps.worktreeRoot,
          memoryDir: dispatchDeps.memoryDir,
        }));
      } catch (err) { sendJson(res, 400, { error: String(err.message || err) }); }
    },
    "GET /api/lessons": function getLessons(req, res, url) {
      const member = url.searchParams.get('member') || null;
      const activeOnly = url.searchParams.get('active') === '1';
      sendJson(res, 200, { lessons: listIncidentLessons(db, { member, activeOnly }) });
    },
    "POST /api/lessons/save": async function postLessonsSave(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({
          lesson: saveIncidentLesson(db, {
            project: parsed.project || '*',
            member: parsed.member || '*',
            role: parsed.role || '*',
            errorCode: parsed.error_code || '',
            pattern: parsed.pattern,
            guardrail: parsed.guardrail,
            active: parsed.active !== false,
            autoLearned: false,
          }),
        }));
    },
    "POST /api/lessons/toggle": async function postLessonsToggle(req, res) {
      const parsed = await readBoundedJson(req);
      sendJsonResult(res, sendJson, () => ({ lesson: toggleIncidentLesson(db, parsed.id, Boolean(parsed.active)) }));
    },
    "POST /api/system/backup": async function postSystemBackup(req, res) {
      await readBoundedJson(req);
      try {
        sendJson(res, 200, createHotBackup(db, dispatchDeps.backupDir ? { backupDir: dispatchDeps.backupDir } : {}));
      } catch (err) { sendJson(res, 500, { error: String(err.message || err) }); }
    },
  };
}
