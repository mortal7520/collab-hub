/* CollabHub Glance Diagrams (v3.3)
 * Zero-dependency, strict CSP-safe vanilla JS module exposing window.CollabGlanceDiagrams.
 * Components:
 *   1. renderAttentionQueue(containerEl, glance, handlers)
 *   2. renderHerdBoard(containerEl, glance, handlers)
 *   3. renderCircuitMap(containerEl, stateData, handlers)
 *   4. renderSwimlaneTimeline(containerEl, stateData, handlers)
 *   5. animateNumber(el, nextText)
 */
'use strict';

(function (root) {
  const I18N = {
    en: {
      needsYou: 'Needs you',
      moreCount: '+{n} more',
      approve: 'Approve',
      reject: 'Reject',
      resolve: 'Resolve',
      takeControlDone: 'Take Control Done',
      dismiss: 'Dismiss',
      inspectToRetry: 'Inspect & Retry',
      resume: 'Resume',
      inspect: 'Inspect',
      hintAltJ: 'Alt+J',
      noAgents: 'No agents registered',
      stepsLabel: '{done}/{total} steps',
      stWorking: 'working',
      stIdle: 'idle',
      stDone: 'done',
      stReady: 'ready',
      stNeedsYou: 'needs you',
      stBlocked: 'blocked',
      stFailed: 'failed',
      stOffline: 'offline',
      stQueued: 'queued',
      actStandingBy: 'Standing by',
      actRunning: 'Running task',
      actNeedsAttn: 'Needs attention',
      actOffline: 'Offline',
      tasksNode: 'Tasks',
      approvalsNode: 'Approvals',
      mergeNode: 'Merge Queue',
      routerHub: 'CollabHub Router',
      subActive: '{n} active',
      subPending: '{n} pending',
      subQueued: '{n} in queue',
      hubSub: '{online}/{total} ready | {active} active',
      circuitAria: 'CollabHub Agent Routing Circuit',
      timelineTitle: 'Activity Timeline',
      legendWorking: 'Running',
      legendDone: 'Done',
      legendUrgent: 'Blocked / Failed',
      legendQueued: 'Queued',
      nowLabel: 'Now',
      timelineEmpty: 'No recent task timeline activity',
      openDetails: 'Open details ->',
      closeDetail: 'Dismiss',
      durationNow: 'in progress',
    },
    zh: {
      needsYou: '等你确认',
      moreCount: '另有 {n} 项',
      approve: '批准',
      reject: '拒绝',
      resolve: '已处理',
      takeControlDone: '接管完成',
      dismiss: '忽略',
      inspectToRetry: '查看并重试',
      resume: '恢复',
      inspect: '查看',
      hintAltJ: 'Alt+J',
      noAgents: '暂无已注册 Agent',
      stepsLabel: '步骤 {done}/{total}',
      stWorking: '执行中',
      stIdle: '空闲',
      stDone: '已完成',
      stReady: '就绪',
      stNeedsYou: '待确认',
      stBlocked: '已阻塞',
      stFailed: '失败',
      stOffline: '离线',
      stQueued: '排队中',
      actStandingBy: '待命中',
      actRunning: '任务执行中',
      actNeedsAttn: '等待确认处理',
      actOffline: '离线',
      tasksNode: '任务队列',
      approvalsNode: '审批闸门',
      mergeNode: '合并队列',
      routerHub: 'CollabHub 路由中枢',
      subActive: '{n} 活跃',
      subPending: '{n} 待审批',
      subQueued: '{n} 队列中',
      hubSub: '{online}/{total} 就绪 | {active} 活跃',
      circuitAria: 'CollabHub Agent 路由电路图',
      timelineTitle: '协同进度时间轴',
      legendWorking: '执行中',
      legendDone: '已完成',
      legendUrgent: '阻塞 / 失败',
      legendQueued: '排队中',
      nowLabel: '现在',
      timelineEmpty: '暂无近期时间轴任务记录',
      openDetails: '查看详情 ->',
      closeDetail: '收起',
      durationNow: '进行中',
    },
  };

  const containerMeta = new WeakMap();
  const numPrevMap = new WeakMap();

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function pickLang(handlers) {
    let raw = handlers && handlers.lang ? String(handlers.lang) : '';
    if (!raw && typeof document !== 'undefined' && document.documentElement) {
      raw = String(document.documentElement.lang || '');
    }
    return raw.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }

  function msg(lang, key, vars) {
    const dict = I18N[lang] || I18N.en;
    let out = dict[key] != null ? dict[key] : (I18N.en[key] != null ? I18N.en[key] : key);
    if (vars) {
      out = String(out).replace(/\{(\w+)\}/g, (m, k) => (vars[k] != null ? String(vars[k]) : m));
    }
    return out;
  }

  function sanitizeOneLine(str) {
    return String(str == null ? '' : str).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function truncateChars(str, maxChars) {
    const clean = sanitizeOneLine(str);
    if (!clean || clean.length <= maxChars) return clean;
    if (maxChars <= 3) return clean.slice(0, maxChars);
    return `${clean.slice(0, maxChars - 3).trimEnd()}...`;
  }

  function truncateCols(str, maxCols) {
    const clean = sanitizeOneLine(str);
    if (!clean) return '';
    let cols = 0;
    let endIdx = 0;
    for (let i = 0; i < clean.length; i += 1) {
      const code = clean.charCodeAt(i);
      const w = code > 0x2e7f ? 1.85 : 1;
      if (cols + w > maxCols) {
        let cut = endIdx;
        while (cut > 0) {
          const prev = clean.slice(0, cut);
          let c = 0;
          for (let j = 0; j < prev.length; j += 1) c += prev.charCodeAt(j) > 0x2e7f ? 1.85 : 1;
          if (c + 3 <= maxCols) break;
          cut -= 1;
        }
        return `${clean.slice(0, cut).trimEnd()}...`;
      }
      cols += w;
      endIdx = i + 1;
    }
    return clean;
  }

  function parseTs(value) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (!value) return 0;
    const t = Date.parse(String(value));
    return Number.isFinite(t) ? t : 0;
  }

  function formatAge(ms, lang) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '--';
    const sec = Math.floor(n / 1000);
    if (sec < 60) return lang === 'zh' ? `${sec}秒` : `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return lang === 'zh' ? `${min}分钟` : `${min}m`;
    const hr = Math.floor(min / 60);
    const remMin = min % 60;
    if (hr < 24) {
      if (remMin === 0) return lang === 'zh' ? `${hr}小时` : `${hr}h`;
      return lang === 'zh' ? `${hr}小时${remMin}分` : `${hr}h ${remMin}m`;
    }
    const day = Math.floor(hr / 24);
    const remHr = hr % 24;
    if (remHr === 0) return lang === 'zh' ? `${day}天` : `${day}d`;
    return lang === 'zh' ? `${day}天${remHr}时` : `${day}d ${remHr}h`;
  }

  function formatDurationMs(ms, lang) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '--';
    if (n < 1000) return `${Math.round(n)}ms`;
    const sec = n / 1000;
    if (sec < 10) return `${sec.toFixed(1)}s`;
    if (sec < 60) return `${Math.round(sec)}s`;
    const min = Math.floor(sec / 60);
    const rem = Math.round(sec % 60);
    if (min < 60) {
      return lang === 'zh'
        ? `${min}分${String(rem).padStart(2, '0')}秒`
        : `${min}m ${String(rem).padStart(2, '0')}s`;
    }
    const hr = Math.floor(min / 60);
    return lang === 'zh' ? `${hr}小时${min % 60}分` : `${hr}h ${min % 60}m`;
  }

  function formatTokens(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return null;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 10_000 ? 0 : 1)}k`;
    return String(Math.round(v));
  }

  function normalizeStatusBucket(status, statusColor) {
    const st = String(status || '').toLowerCase();
    const col = String(statusColor || '').toLowerCase();
    if (['needs_you', 'blocked', 'failed', 'stalled', 'uncertain', 'needs_input', 'error', 'cancelled'].includes(st) || col === 'red') {
      return 'urgent';
    }
    if (['working', 'running', 'busy', 'active', 'dispatching', 'dispatched'].includes(st) || col === 'amber') {
      return 'working';
    }
    if (['offline', 'stale', 'cooldown', 'unknown'].includes(st) || col === 'gray') {
      return 'offline';
    }
    if (['idle', 'done', 'ready', 'online', 'completed'].includes(st) || col === 'green') {
      return 'ready';
    }
    return 'offline';
  }

  function statusWord(status, bucket, lang) {
    const st = String(status || '').toLowerCase();
    if (st === 'working' || st === 'running' || st === 'dispatching') return msg(lang, 'stWorking');
    if (st === 'done' || st === 'completed') return msg(lang, 'stDone');
    if (st === 'ready' || st === 'online') return msg(lang, 'stReady');
    if (st === 'idle') return msg(lang, 'stIdle');
    if (st === 'needs_you' || st === 'needs_input' || st === 'uncertain') return msg(lang, 'stNeedsYou');
    if (st === 'blocked' || st === 'stalled') return msg(lang, 'stBlocked');
    if (st === 'failed' || st === 'error' || st === 'cancelled') return msg(lang, 'stFailed');
    if (st === 'queued' || st === 'dispatched' || st === 'pending') return msg(lang, 'stQueued');
    if (st === 'offline' || st === 'stale' || st === 'cooldown') return msg(lang, 'stOffline');
    if (bucket === 'working') return msg(lang, 'stWorking');
    if (bucket === 'urgent') return msg(lang, 'stBlocked');
    if (bucket === 'ready') return msg(lang, 'stReady');
    return msg(lang, 'stOffline');
  }

  function defaultActivity(bucket, lang) {
    if (bucket === 'working') return msg(lang, 'actRunning');
    if (bucket === 'urgent') return msg(lang, 'actNeedsAttn');
    if (bucket === 'offline') return msg(lang, 'actOffline');
    return msg(lang, 'actStandingBy');
  }

  function prefersReducedMotion() {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }

  function isTabHidden() {
    return typeof document !== 'undefined' && Boolean(document.hidden);
  }

  function ensureContainerRecord(el) {
    let rec = containerMeta.get(el);
    if (!rec) {
      rec = { handlers: {}, data: {}, boundKinds: new Set(), selectedTaskId: null, lastHtml: '' };
      containerMeta.set(el, rec);
    }
    return rec;
  }

  /* ------------------------------------------------------------------ */
  /* 5. animateNumber(el, nextText)                                     */
  /* ------------------------------------------------------------------ */

  function animateNumber(el, nextText) {
    if (!el) return;
    const next = String(nextText == null ? '' : nextText);
    const prev = numPrevMap.has(el)
      ? numPrevMap.get(el)
      : String(el.textContent == null ? '' : el.textContent);

    numPrevMap.set(el, next);
    if (prev === next) {
      if (el.textContent !== next) el.textContent = next;
      return;
    }

    el.textContent = next;
    if (prefersReducedMotion() || isTabHidden()) return;

    if (el.classList) {
      el.classList.remove('cg-num-enter');
      void el.offsetWidth;
      el.classList.add('cg-num-enter');

      if (el._cgNumTimer) clearTimeout(el._cgNumTimer);
      el._cgNumTimer = setTimeout(() => {
        el.classList.remove('cg-num-enter');
        el._cgNumTimer = 0;
      }, 200);
    }
  }

  /* ------------------------------------------------------------------ */
  /* 1. renderAttentionQueue(containerEl, glance, handlers)             */
  /* ------------------------------------------------------------------ */

  function bindAttentionEvents(containerEl, rec) {
    if (rec.boundKinds.has('attention')) return;
    rec.boundKinds.add('attention');
    containerEl.addEventListener('click', (event) => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-cg-attn-action]') : null;
      if (!btn || !containerEl.contains(btn)) return;
      const action = btn.getAttribute('data-cg-attn-action');
      const top = rec.data.topAttention;
      const h = rec.handlers || {};
      if (!top) return;
      const itemId = top.id || top.approval_id || top.task_id || '';
      const taskId = top.task_id || top.id || '';
      if (action === 'approve' && typeof h.onApprove === 'function') {
        h.onApprove(itemId, top);
      } else if (action === 'reject' && typeof h.onReject === 'function') {
        h.onReject(itemId, top);
      } else if (action === 'resolve' && typeof h.onResolve === 'function') {
        h.onResolve(top);
      } else if (action === 'open') {
        if (top.kind === 'approval' && typeof h.onOpenApproval === 'function') {
          h.onOpenApproval(itemId, top);
        } else if (typeof h.onOpenTask === 'function') {
          h.onOpenTask(taskId, top);
        } else if (typeof h.onOpenApproval === 'function') {
          h.onOpenApproval(itemId, top);
        }
      } else if (action === 'inspect') {
        if (typeof h.onOpenTask === 'function') {
          h.onOpenTask(taskId, top);
        } else if (typeof h.onOpenApproval === 'function') {
          h.onOpenApproval(itemId, top);
        }
      }
    });
  }

  function renderAttentionQueue(containerEl, glance, handlers) {
    if (!containerEl) return;
    const rec = ensureContainerRecord(containerEl);
    rec.handlers = handlers || {};

    const queue = glance && Array.isArray(glance.attention_queue) ? glance.attention_queue : [];
    if (queue.length === 0) {
      rec.data.topAttention = null;
      rec.lastHtml = '';
      containerEl.hidden = true;
      containerEl.innerHTML = '';
      return;
    }

    bindAttentionEvents(containerEl, rec);
    const lang = pickLang(handlers);
    const top = queue[0] || {};
    rec.data.topAttention = top;
    containerEl.hidden = false;

    const agent = sanitizeOneLine(top.agent || top.member || 'system');
    const summary = truncateChars(top.one_liner || top.summary || top.title || '', 72);
    const waitMs = top.wait_ms != null
      ? Number(top.wait_ms)
      : Math.max(0, Date.now() - (parseTs(top.created_at || top.updated_at) || Date.now()));
    const waitAge = formatAge(waitMs, lang);
    const countText = String(queue.length);
    const moreText = queue.length > 1 ? ` | ${msg(lang, 'moreCount', { n: queue.length - 1 })}` : '';
    const kind = String(top.kind || '').toLowerCase();
    let actionHtml = `<button type="button" class="cg-btn" data-cg-attn-action="inspect">${esc(msg(lang, 'inspect'))}</button>`;
    if (kind === 'approval') {
      actionHtml =
        `<button type="button" class="cg-btn cg-btn-approve" data-cg-attn-action="approve">${esc(msg(lang, 'approve'))}</button>
         <button type="button" class="cg-btn cg-btn-reject" data-cg-attn-action="reject">${esc(msg(lang, 'reject'))}</button>
         <button type="button" class="cg-btn" data-cg-attn-action="inspect">${esc(msg(lang, 'inspect'))}</button>`;
    } else if (kind === 'needs_input') {
      actionHtml =
        `<button type="button" class="cg-btn cg-btn-approve" data-cg-attn-action="resolve">${esc(msg(lang, 'takeControlDone'))}</button>
         <button type="button" class="cg-btn" data-cg-attn-action="inspect">${esc(msg(lang, 'inspect'))}</button>`;
    } else if (kind === 'cooldown_ready') {
      actionHtml =
        `<button type="button" class="cg-btn cg-btn-approve" data-cg-attn-action="inspect">${esc(msg(lang, 'inspectToRetry'))}</button>
         <button type="button" class="cg-btn" data-cg-attn-action="resolve">${esc(msg(lang, 'dismiss'))}</button>`;
    } else if (kind === 'stalled_task' || kind === 'failed_task') {
      actionHtml =
        `<button type="button" class="cg-btn" data-cg-attn-action="resolve">${esc(msg(lang, 'dismiss'))}</button>
         <button type="button" class="cg-btn" data-cg-attn-action="inspect">${esc(msg(lang, 'inspect'))}</button>`;
    }

    const nextHtml = `
      <div class="cg-attention" role="region" aria-label="${esc(msg(lang, 'needsYou'))}">
        <div class="cg-attn-main">
          <span class="cg-attn-badge">
            <span class="cg-status-dot" data-status="urgent" aria-hidden="true"></span>
            <span>${esc(msg(lang, 'needsYou'))} (<span class="cg-num" data-cg-attn-count="1">${esc(countText)}</span>)</span>
          </span>
          <span class="cg-attn-sep" aria-hidden="true"></span>
          <button type="button" class="cg-attn-item-btn" data-cg-attn-action="open" title="${esc(`[${agent}] ${sanitizeOneLine(top.one_liner || top.summary || top.title || '')} | ${waitAge}`)}">
            <span class="cg-attn-agent">[${esc(agent)}]</span>
            <span class="cg-attn-line">${esc(summary)}</span>
          </button>
          <span class="cg-attn-age">${esc(waitAge)}${esc(moreText)}</span>
        </div>
        <div class="cg-attn-actions">
          ${actionHtml}
          <kbd class="cg-kbd" title="Jump to attention">${esc(msg(lang, 'hintAltJ'))}</kbd>
        </div>
      </div>`;

    const existingCountEl = containerEl.querySelector('[data-cg-attn-count]');
    const prevCount = existingCountEl ? existingCountEl.textContent : '';
    if (rec.lastHtml !== nextHtml || !containerEl.firstElementChild) {
      rec.lastHtml = nextHtml;
      containerEl.innerHTML = nextHtml;
      const nextCountEl = containerEl.querySelector('[data-cg-attn-count]');
      if (nextCountEl && prevCount && prevCount !== countText) {
        numPrevMap.set(nextCountEl, prevCount);
        animateNumber(nextCountEl, countText);
      } else if (nextCountEl) {
        numPrevMap.set(nextCountEl, countText);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* 2. renderHerdBoard(containerEl, glance, handlers)                  */
  /* ------------------------------------------------------------------ */

  function activateHerdRow(rowEl, rec) {
    if (!rowEl) return;
    const idx = Number(rowEl.getAttribute('data-cg-herd-idx'));
    const list = rec.data.herdRows || [];
    const item = Number.isInteger(idx) ? list[idx] : null;
    if (!item) return;
    const h = rec.handlers || {};
    if (item.current_task_id && typeof h.onOpenTask === 'function') {
      h.onOpenTask(item.current_task_id, item);
    } else if (typeof h.onSelectAgent === 'function') {
      h.onSelectAgent(item.member || item.name, item);
    }
  }

  function bindHerdEvents(containerEl, rec) {
    if (rec.boundKinds.has('herd')) return;
    rec.boundKinds.add('herd');
    containerEl.addEventListener('click', (event) => {
      const row = event.target && event.target.closest ? event.target.closest('.cg-herd-row') : null;
      if (!row || !containerEl.contains(row)) return;
      activateHerdRow(row, rec);
    });
    containerEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target && event.target.closest ? event.target.closest('.cg-herd-row') : null;
      if (!row || !containerEl.contains(row)) return;
      event.preventDefault();
      activateHerdRow(row, rec);
    });
  }

  function computeFivePips(item, bucket) {
    const raw = item && item.step_pips ? item.step_pips : null;
    const doneRaw = raw && raw.done != null ? Number(raw.done) : (bucket === 'ready' && String(item?.status || '').toLowerCase() === 'done' ? 1 : 0);
    const totalRaw = raw && raw.total != null ? Math.max(1, Number(raw.total)) : 1;
    const clampedDone = Math.max(0, Math.min(totalRaw, doneRaw));
    let filled = 0;
    if (clampedDone > 0) {
      filled = clampedDone >= totalRaw ? 5 : Math.max(1, Math.min(5, Math.round((clampedDone / totalRaw) * 5)));
    }
    return { done: clampedDone, total: totalRaw, filled };
  }

  function renderHerdBoard(containerEl, glance, handlers) {
    if (!containerEl) return;
    const rec = ensureContainerRecord(containerEl);
    rec.handlers = handlers || {};
    bindHerdEvents(containerEl, rec);

    const lang = pickLang(handlers);
    const compact = handlers?.compact !== false;
    const herd = Array.isArray(glance?.herd)
      ? glance.herd
      : (Array.isArray(glance) ? glance : []);

    rec.data.herdRows = herd;

    if (herd.length === 0) {
      const emptyHtml = `<div class="cg-empty">${esc(msg(lang, 'noAgents'))}</div>`;
      if (rec.lastHtml !== emptyHtml || !containerEl.firstElementChild) {
        rec.lastHtml = emptyHtml;
        containerEl.innerHTML = emptyHtml;
      }
      return;
    }

    const rowsHtml = herd.map((item, idx) => {
      const bucket = normalizeStatusBucket(item.status || item.state, item.status_color);
      const name = sanitizeOneLine(item.name || item.member || 'agent');
      const branch = sanitizeOneLine(item.branch || item.branch_name || '');
      const activity = truncateChars(item.one_liner || defaultActivity(bucket, lang), 56);
      const pips = computeFivePips(item, bucket);

      let ageMs = null;
      if (item.elapsed_ms != null && Number.isFinite(Number(item.elapsed_ms))) {
        ageMs = Number(item.elapsed_ms);
      } else if (item.age_s != null && Number.isFinite(Number(item.age_s))) {
        ageMs = Number(item.age_s) * 1000;
      } else {
        const ts = parseTs(item.updated_at || item.checked_at);
        if (ts > 0) ageMs = Math.max(0, Date.now() - ts);
      }
      const ageText = ageMs != null ? formatAge(ageMs, lang) : '--';
      const tokVal = item.today_tokens != null
        ? item.today_tokens
        : (item.tokens != null ? item.tokens : (glance?.tokens_by_member?.[item.member] ?? null));
      const tokStr = tokVal != null ? formatTokens(tokVal) : null;
      const metaText = tokStr != null ? `${ageText} / ${tokStr} tok` : ageText;

      const pipSpans = Array.from({ length: 5 }, (_, pIdx) => (
        `<span class="cg-pip${pIdx < pips.filled ? ' is-on' : ''}" data-status="${esc(bucket)}"></span>`
      )).join('');

      const stText = statusWord(item.status || item.state, bucket, lang);
      const aria = `${name} | ${stText} | ${activity}`;

      return `
        <div class="cg-herd-row" role="button" tabindex="0" data-cg-herd-idx="${idx}" aria-label="${esc(aria)}">
          <span class="cg-status-dot" data-status="${esc(bucket)}" title="${esc(stText)}" aria-hidden="true"></span>
          <span class="cg-herd-name" title="${esc(name)}">${esc(name)}</span>
          <span class="cg-herd-branch${branch ? '' : ' is-empty'}" title="${esc(branch || '--')}">${esc(branch || '--')}</span>
          <span class="cg-herd-activity" title="${esc(sanitizeOneLine(item.one_liner || activity))}">${esc(activity)}</span>
          <span class="cg-herd-pips" title="${esc(msg(lang, 'stepsLabel', { done: pips.done, total: pips.total }))}" aria-label="${esc(msg(lang, 'stepsLabel', { done: pips.done, total: pips.total }))}">${pipSpans}</span>
          <span class="cg-herd-meta">${esc(metaText)}</span>
        </div>`;
    }).join('');

    const nextHtml = `<div class="cg-herd${compact ? ' cg-herd--compact' : ''}">${rowsHtml}</div>`;
    if (rec.lastHtml !== nextHtml || !containerEl.firstElementChild) {
      rec.lastHtml = nextHtml;
      containerEl.innerHTML = nextHtml;
    }
  }

  /* ------------------------------------------------------------------ */
  /* 3. renderCircuitMap(containerEl, stateData, handlers)              */
  /* ------------------------------------------------------------------ */

  function orthogonalRoundedPath(x1, y1, x2, y2, midX, radius) {
    const r = radius == null ? 10 : radius;
    const dy = y2 - y1;
    if (Math.abs(dy) < 1.5) {
      return `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    }
    const signY = dy > 0 ? 1 : -1;
    const dx1 = Math.abs(midX - x1);
    const dx2 = Math.abs(x2 - midX);
    const rr = Math.max(0, Math.min(r, Math.abs(dy) / 2, dx1, dx2));
    const yCorner1 = y1 + signY * rr;
    const yCorner2 = y2 - signY * rr;
    return [
      `M ${x1.toFixed(1)} ${y1.toFixed(1)}`,
      `L ${(midX - rr).toFixed(1)} ${y1.toFixed(1)}`,
      `Q ${midX.toFixed(1)} ${y1.toFixed(1)} ${midX.toFixed(1)} ${yCorner1.toFixed(1)}`,
      `L ${midX.toFixed(1)} ${yCorner2.toFixed(1)}`,
      `Q ${midX.toFixed(1)} ${y2.toFixed(1)} ${(midX + rr).toFixed(1)} ${y2.toFixed(1)}`,
      `L ${x2.toFixed(1)} ${y2.toFixed(1)}`,
    ].join(' ');
  }

  function setCircuitHover(containerEl, activeAgent) {
    const circuit = containerEl.querySelector('.cg-circuit');
    if (!circuit) return;
    circuit.classList.toggle('cg-has-hover', Boolean(activeAgent));
    const nodes = circuit.querySelectorAll('[data-agent]');
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      const match = Boolean(activeAgent) && node.getAttribute('data-agent') === activeAgent;
      node.classList.toggle('cg-hot', match);
    }
  }

  function bindCircuitEvents(containerEl, rec) {
    if (rec.boundKinds.has('circuit')) return;
    rec.boundKinds.add('circuit');

    containerEl.addEventListener('click', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.cg-agent-node') : null;
      if (!node || !containerEl.contains(node)) return;
      const member = node.getAttribute('data-agent') || '';
      const taskId = node.getAttribute('data-task-id') || null;
      if (typeof rec.handlers?.onSelectAgent === 'function') {
        rec.handlers.onSelectAgent(member, taskId);
      }
    });

    containerEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const node = event.target && event.target.closest ? event.target.closest('.cg-agent-node') : null;
      if (!node || !containerEl.contains(node)) return;
      event.preventDefault();
      const member = node.getAttribute('data-agent') || '';
      const taskId = node.getAttribute('data-task-id') || null;
      if (typeof rec.handlers?.onSelectAgent === 'function') {
        rec.handlers.onSelectAgent(member, taskId);
      }
    });

    containerEl.addEventListener('mouseover', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.cg-agent-node') : null;
      setCircuitHover(containerEl, node && containerEl.contains(node) ? node.getAttribute('data-agent') : null);
    });

    containerEl.addEventListener('mouseleave', () => {
      setCircuitHover(containerEl, null);
    });

    containerEl.addEventListener('focusin', (event) => {
      const node = event.target && event.target.closest ? event.target.closest('.cg-agent-node') : null;
      if (node && containerEl.contains(node)) {
        setCircuitHover(containerEl, node.getAttribute('data-agent'));
      }
    });

    containerEl.addEventListener('focusout', (event) => {
      const next = event.relatedTarget;
      const nextNode = next && next.closest ? next.closest('.cg-agent-node') : null;
      if (!nextNode || !containerEl.contains(nextNode)) {
        setCircuitHover(containerEl, null);
      }
    });
  }

  function deriveCircuitAgents(stateData, lang) {
    const glance = stateData?.glance || {};
    const herd = Array.isArray(glance.herd) ? glance.herd : [];
    const members = Array.isArray(stateData?.members) ? stateData.members : [];
    const tasks = Array.isArray(stateData?.tasks) ? stateData.tasks : [];

    const memberByKey = new Map();
    for (const m of members) {
      const k = String(m.member || m.name || '').toLowerCase();
      if (k) memberByKey.set(k, m);
    }

    const tasksByKey = new Map();
    for (const t of tasks) {
      const k = String(t.member || '').toLowerCase();
      if (!k) continue;
      if (!tasksByKey.has(k)) tasksByKey.set(k, []);
      tasksByKey.get(k).push(t);
    }

    const out = [];
    const seen = new Set();

    for (const h of herd) {
      const rawKey = String(h.member || h.name || '').trim();
      const lower = rawKey.toLowerCase();
      if (!rawKey || seen.has(lower)) continue;
      seen.add(lower);
      const m = memberByKey.get(lower);
      const bucket = normalizeStatusBucket(h.status || h.state, h.status_color);
      out.push({
        member: rawKey,
        name: sanitizeOneLine(h.name || m?.name || rawKey),
        status: h.status || h.state || bucket,
        bucket,
        task_id: h.current_task_id || null,
        label: sanitizeOneLine(h.one_liner || defaultActivity(bucket, lang)),
      });
      if (out.length >= 6) break;
    }

    if (out.length < 6) {
      for (const m of members) {
        const rawKey = String(m.member || m.name || '').trim();
        const lower = rawKey.toLowerCase();
        if (!rawKey || seen.has(lower)) continue;
        seen.add(lower);
        const list = tasksByKey.get(lower) || [];
        const urgent = list.find((t) => ['stalled', 'uncertain', 'needs_input', 'failed'].includes(t.state));
        const running = list.find((t) => ['running', 'dispatching', 'dispatched'].includes(t.state));
        const ref = urgent || running || list[0] || null;
        let st = m.state || 'idle';
        if (urgent) st = urgent.state === 'failed' ? 'failed' : 'needs_you';
        else if (running) st = 'working';
        else if (list[0]?.state === 'completed') st = 'done';
        const bucket = normalizeStatusBucket(st);
        out.push({
          member: rawKey,
          name: sanitizeOneLine(m.name || rawKey),
          status: st,
          bucket,
          task_id: ref?.task_id || null,
          label: sanitizeOneLine(ref?.title || ref?.error_message || m.detail || defaultActivity(bucket, lang)),
        });
        if (out.length >= 6) break;
      }
    }

    return out;
  }

  function renderCircuitMap(containerEl, stateData, handlers) {
    if (!containerEl) return;
    const rec = ensureContainerRecord(containerEl);
    rec.handlers = handlers || {};
    bindCircuitEvents(containerEl, rec);

    const lang = pickLang(handlers);
    const data = stateData || {};
    const glance = data.glance || {};
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const approvals = data.approvals;
    const mergeQueue = data.merge_queue;
    const agents = deriveCircuitAgents(data, lang);

    const activeTasksCount = tasks.filter((t) => ['running', 'dispatching', 'dispatched', 'stalled', 'uncertain', 'needs_input'].includes(t.state)).length;
    const tasksCount = tasks.length || Number(glance.counts?.working || 0) + Number(glance.counts?.needs_you || 0);

    const approvalsCount = Array.isArray(approvals)
      ? approvals.filter((a) => !a.status || a.status === 'pending').length
      : Number(approvals?.pending ?? (Array.isArray(glance.attention_queue) ? glance.attention_queue.filter((q) => q.kind === 'approval').length : 0));

    const mergeCount = Array.isArray(mergeQueue)
      ? mergeQueue.filter((m) => !['merged', 'done'].includes(m.status)).length
      : (mergeQueue && typeof mergeQueue === 'object'
        ? Number(mergeQueue.ready || 0) + Number(mergeQueue.queued || 0) + Number(mergeQueue.conflict || 0)
        : Number(glance.counts?.queued_merges || 0));

    const activeAgentCount = agents.filter((a) => a.bucket === 'working' || a.bucket === 'urgent').length;
    const readyAgentCount = agents.filter((a) => a.bucket === 'working' || a.bucket === 'ready' || a.bucket === 'urgent').length;
    const hubActiveCount = activeTasksCount > 0 ? activeTasksCount : activeAgentCount;

    const leftNodes = [
      { id: 'tasks', title: msg(lang, 'tasksNode'), count: tasksCount, sub: msg(lang, 'subActive', { n: activeTasksCount }), y: 30, cy: 58, hubY: 118 },
      { id: 'approvals', title: msg(lang, 'approvalsNode'), count: approvalsCount, sub: msg(lang, 'subPending', { n: approvalsCount }), y: 112, cy: 140, hubY: 140 },
      { id: 'merge', title: msg(lang, 'mergeNode'), count: mergeCount, sub: msg(lang, 'subQueued', { n: mergeCount }), y: 194, cy: 222, hubY: 162 },
    ];

    const leftTraces = leftNodes.map((n) => {
      const d = orthogonalRoundedPath(192, n.cy, 290, n.hubY, 241, 10);
      return `<path class="cg-wire-base" d="${d}" />`
        + `<circle class="cg-port" cx="192" cy="${n.cy}" r="2.5" />`
        + `<circle class="cg-port" cx="290" cy="${n.hubY}" r="2.5" />`;
    }).join('');

    const leftBoxes = leftNodes.map((n) => `
      <g class="cg-left-node" data-left-node="${esc(n.id)}">
        <rect class="cg-node-box" x="16" y="${n.y}" width="176" height="56" rx="8" />
        <text class="cg-node-title" x="28" y="${n.y + 23}">${esc(n.title)}</text>
        <text class="cg-node-count" x="180" y="${n.y + 25}" text-anchor="end">${esc(String(n.count))}</text>
        <text class="cg-node-sub" x="28" y="${n.y + 42}">${esc(truncateCols(n.sub, 22))}</text>
      </g>`).join('');

    const nAgents = Math.max(1, agents.length);
    const nodeH = nAgents >= 6 ? 36 : (nAgents === 5 ? 40 : 42);
    const nodeGap = nAgents >= 6 ? 7 : (nAgents === 5 ? 9 : 13);
    const totalStackH = nAgents * nodeH + (nAgents - 1) * nodeGap;
    const startY = Math.max(12, (280 - totalStackH) / 2);

    const traceMeta = [];
    const agentCircuits = agents.length
      ? agents.map((ag, idx) => {
        const ny = startY + idx * (nodeH + nodeGap);
        const cy = ny + nodeH / 2;
        const portSpread = Math.min(11, 52 / Math.max(1, nAgents));
        const hubOutY = 140 + (idx - (nAgents - 1) / 2) * portSpread;
        const distFromEdge = Math.min(idx, nAgents - 1 - idx);
        const midX = 508 + distFromEdge * 12;
        const traceD = orthogonalRoundedPath(482, hubOutY, 578, cy, midX, 10);

        const isAnimated = ag.bucket === 'working' || ag.bucket === 'urgent';
        const stateText = statusWord(ag.status, ag.bucket, lang);
        const nameDisplay = truncateCols(ag.name, 16);
        const labelDisplay = truncateCols(ag.label, 29);
        const dotId = `cg-dot-${idx}`;
        if (isAnimated) traceMeta.push({ dotId, d: traceD });

        const flowMarkup = isAnimated
          ? `<path class="cg-wire-flow" data-status="${esc(ag.bucket)}" d="${traceD}" />
             <circle class="cg-wire-dot" data-cg-dot-id="${dotId}" data-status="${esc(ag.bucket)}" cx="0" cy="0" r="2.7" />`
          : '';

        const fullTip = `${ag.name} | ${stateText} | ${ag.label}`;
        return `
          <g class="cg-agent-circuit" data-agent="${esc(ag.member)}">
            <g class="cg-wire-group" data-agent="${esc(ag.member)}">
              <path class="cg-wire-base${isAnimated ? ' is-active' : ''}" data-status="${esc(ag.bucket)}" d="${traceD}" />
              ${flowMarkup}
              <circle class="cg-port" data-status="${esc(ag.bucket)}" cx="482" cy="${hubOutY.toFixed(1)}" r="2.3" />
              <circle class="cg-port" data-status="${esc(ag.bucket)}" cx="578" cy="${cy.toFixed(1)}" r="2.5" />
            </g>
            <g class="cg-agent-node" role="button" tabindex="0" data-agent="${esc(ag.member)}" data-task-id="${esc(ag.task_id || '')}" data-status="${esc(ag.bucket)}" aria-label="${esc(fullTip)}">
              <title>${esc(fullTip)}</title>
              <rect class="cg-node-box" x="578" y="${ny.toFixed(1)}" width="246" height="${nodeH}" rx="8" />
              <circle class="cg-svg-dot" data-status="${esc(ag.bucket)}" cx="593" cy="${(ny + 13).toFixed(1)}" r="3.6" />
              <text class="cg-node-title" x="603" y="${(ny + 16.5).toFixed(1)}">${esc(nameDisplay)}</text>
              <text class="cg-agent-state" data-status="${esc(ag.bucket)}" x="813" y="${(ny + 16).toFixed(1)}" text-anchor="end">${esc(stateText)}</text>
              <text class="cg-node-sub" x="603" y="${(ny + nodeH - 7.5).toFixed(1)}">${esc(labelDisplay)}</text>
            </g>
          </g>`;
      }).join('')
      : `<g>
           <path class="cg-wire-base" d="M 482.0 140.0 L 578.0 140.0" />
           <rect class="cg-node-box" x="578" y="116" width="246" height="48" rx="8" />
           <text class="cg-node-sub" x="701" y="144" text-anchor="middle">${esc(msg(lang, 'noAgents'))}</text>
         </g>`;

    const hubSub = msg(lang, 'hubSub', { online: readyAgentCount, total: agents.length, active: hubActiveCount });

    const nextHtml = `
      <div class="cg-circuit">
        <svg class="cg-circuit-svg" viewBox="0 0 840 280" role="img" aria-label="${esc(msg(lang, 'circuitAria'))}">
          ${leftTraces}
          ${leftBoxes}
          <g class="cg-center-hub">
            <rect class="cg-hub-box" x="290" y="84" width="192" height="112" rx="10" />
            <text class="cg-hub-title" x="386" y="109" text-anchor="middle">${esc(msg(lang, 'routerHub'))}</text>
            <text class="cg-hub-count" x="386" y="145" text-anchor="middle">${esc(String(hubActiveCount))}</text>
            <text class="cg-node-sub" x="386" y="168" text-anchor="middle">${esc(truncateCols(hubSub, 28))}</text>
          </g>
          ${agentCircuits}
        </svg>
      </div>`;

    if (rec.lastHtml !== nextHtml || !containerEl.firstElementChild) {
      rec.lastHtml = nextHtml;
      containerEl.innerHTML = nextHtml;
      for (let i = 0; i < traceMeta.length; i += 1) {
        const item = traceMeta[i];
        const dotEl = containerEl.querySelector(`[data-cg-dot-id="${item.dotId}"]`);
        if (dotEl && dotEl.style) {
          dotEl.style.setProperty('--cg-trace-path', `path("${item.d}")`);
        }
      }
    }
    const circuitEl = containerEl.querySelector('.cg-circuit');
    if (circuitEl) circuitEl.classList.toggle('cg-paused', isTabHidden());
  }

  /* ------------------------------------------------------------------ */
  /* 4. renderSwimlaneTimeline(containerEl, stateData, handlers)        */
  /* ------------------------------------------------------------------ */

  function taskStateKind(state) {
    const st = String(state || '').toLowerCase();
    if (['running', 'dispatching'].includes(st)) return 'working';
    if (['completed', 'done'].includes(st)) return 'done';
    if (['blocked', 'stalled', 'uncertain', 'needs_input', 'failed', 'error', 'cancelled'].includes(st)) return 'urgent';
    return 'queued';
  }

  function parseDependsOn(task) {
    if (Array.isArray(task?.depends_on)) return task.depends_on.map((x) => String(x)).filter(Boolean);
    if (typeof task?.depends_on_json === 'string' && task.depends_on_json.trim()) {
      try {
        const parsed = JSON.parse(task.depends_on_json);
        if (Array.isArray(parsed)) return parsed.map((x) => String(x)).filter(Boolean);
      } catch { /* ignore malformed json */ }
    }
    return [];
  }

  function isActiveTaskState(state) {
    const st = String(state || '').toLowerCase();
    return ['running', 'dispatching', 'dispatched', 'queued', 'pending', 'stalled', 'uncertain', 'needs_input'].includes(st);
  }

  function bindSwimlaneEvents(containerEl, rec) {
    if (rec.boundKinds.has('swimlane')) return;
    rec.boundKinds.add('swimlane');

    containerEl.addEventListener('click', (event) => {
      const openBtn = event.target && event.target.closest ? event.target.closest('[data-cg-swim-open]') : null;
      if (openBtn && containerEl.contains(openBtn)) {
        const taskId = openBtn.getAttribute('data-cg-swim-open');
        const task = rec.data.taskById?.get(taskId) || null;
        if (taskId && typeof rec.handlers?.onSelectTask === 'function') {
          rec.handlers.onSelectTask(taskId, task);
        }
        return;
      }

      const closeBtn = event.target && event.target.closest ? event.target.closest('[data-cg-swim-close]') : null;
      if (closeBtn && containerEl.contains(closeBtn)) {
        rec.selectedTaskId = null;
        updateSwimlaneSelectionDom(containerEl, rec);
        return;
      }

      const bar = event.target && event.target.closest ? event.target.closest('.cg-swim-bar') : null;
      if (bar && containerEl.contains(bar)) {
        const taskId = bar.getAttribute('data-task-id');
        rec.selectedTaskId = taskId || null;
        updateSwimlaneSelectionDom(containerEl, rec);
      }
    });

    containerEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const bar = event.target && event.target.closest ? event.target.closest('.cg-swim-bar') : null;
      if (!bar || !containerEl.contains(bar)) return;
      event.preventDefault();
      const taskId = bar.getAttribute('data-task-id');
      rec.selectedTaskId = taskId || null;
      updateSwimlaneSelectionDom(containerEl, rec);
    });
  }

  function updateSwimlaneSelectionDom(containerEl, rec) {
    const lang = pickLang(rec.handlers);
    const bars = containerEl.querySelectorAll('.cg-swim-bar');
    for (let i = 0; i < bars.length; i += 1) {
      const b = bars[i];
      b.classList.toggle('is-selected', Boolean(rec.selectedTaskId) && b.getAttribute('data-task-id') === rec.selectedTaskId);
    }

    const links = containerEl.querySelectorAll('.cg-swim-link-path');
    for (let i = 0; i < links.length; i += 1) {
      const p = links[i];
      const hot = Boolean(rec.selectedTaskId)
        && (p.getAttribute('data-from') === rec.selectedTaskId || p.getAttribute('data-to') === rec.selectedTaskId);
      p.classList.toggle('is-hot', hot);
    }

    const detailEl = containerEl.querySelector('[data-cg-swim-detail]');
    if (!detailEl) return;
    const item = rec.selectedTaskId ? rec.data.placedById?.get(rec.selectedTaskId) : null;
    if (!item) {
      detailEl.hidden = true;
      detailEl.innerHTML = '';
      return;
    }

    const task = item.task;
    const agent = sanitizeOneLine(task.member || item.laneLabel || 'agent');
    const title = sanitizeOneLine(task.title || task.prompt || task.task_id || '');
    const stateLabel = statusWord(task.state, taskStateKind(task.state) === 'done' ? 'ready' : (taskStateKind(task.state) === 'working' ? 'working' : (taskStateKind(task.state) === 'urgent' ? 'urgent' : 'offline')), lang);
    const durText = item.isOngoing
      ? `${formatDurationMs(item.durationMs, lang)} (${msg(lang, 'durationNow')})`
      : formatDurationMs(item.durationMs, lang);
    const line = `${agent} | ${title} | ${stateLabel} | ${durText}`;

    detailEl.hidden = false;
    detailEl.innerHTML = `
      <span class="cg-swim-detail-copy" title="${esc(line)}">${esc(line)}</span>
      <span class="cg-swim-detail-actions">
        <button type="button" class="cg-btn" data-cg-swim-open="${esc(task.task_id)}">${esc(msg(lang, 'openDetails'))}</button>
        <button type="button" class="cg-btn" data-cg-swim-close="1" aria-label="${esc(msg(lang, 'closeDetail'))}">x</button>
      </span>`;
  }

  function buildSwimlaneLanes(stateData) {
    const glance = stateData?.glance || {};
    const herd = Array.isArray(glance.herd) ? glance.herd : [];
    const members = Array.isArray(stateData?.members) ? stateData.members : [];
    const tasks = Array.isArray(stateData?.tasks) ? stateData.tasks : [];

    const lanes = [];
    const byKey = new Map();

    const addLane = (rawKey, label, bucket) => {
      const k = String(rawKey || '').trim().toLowerCase();
      if (!k || byKey.has(k) || lanes.length >= 6) return;
      const lane = { key: k, rawKey: String(rawKey).trim(), label: sanitizeOneLine(label || rawKey), bucket: bucket || 'offline', tasks: [] };
      byKey.set(k, lane);
      lanes.push(lane);
    };

    for (const h of herd) {
      addLane(h.member || h.name, h.name || h.member, normalizeStatusBucket(h.status || h.state, h.status_color));
    }
    for (const m of members) {
      addLane(m.member || m.name, m.name || m.member, normalizeStatusBucket(m.state));
    }
    for (const t of tasks) {
      addLane(t.member, t.member, 'offline');
    }

    for (const t of tasks) {
      const k = String(t.member || '').trim().toLowerCase();
      const lane = byKey.get(k);
      if (lane) lane.tasks.push(t);
    }

    return lanes;
  }

  function renderSwimlaneTimeline(containerEl, stateData, handlers) {
    if (!containerEl) return;
    const rec = ensureContainerRecord(containerEl);
    rec.handlers = handlers || {};
    bindSwimlaneEvents(containerEl, rec);

    const lang = pickLang(handlers);
    const data = stateData || {};
    const tasks = Array.isArray(data.tasks) ? data.tasks : [];
    const lanes = buildSwimlaneLanes(data);

    const taskById = new Map();
    for (const t of tasks) {
      if (t && t.task_id) taskById.set(String(t.task_id), t);
    }
    rec.data.taskById = taskById;
    if (rec.selectedTaskId && !taskById.has(rec.selectedTaskId)) {
      rec.selectedTaskId = null;
    }

    if (lanes.length === 0) {
      rec.data.placedById = new Map();
      const emptyHtml = `<div class="cg-empty">${esc(msg(lang, 'timelineEmpty'))}</div>`;
      if (rec.lastHtml !== emptyHtml || !containerEl.firstElementChild) {
        rec.lastHtml = emptyHtml;
        containerEl.innerHTML = emptyHtml;
      }
      return;
    }

    let maxTaskTs = 0;
    let minTaskTs = Infinity;
    for (const lane of lanes) {
      for (const t of lane.tasks) {
        const tsList = [parseTs(t.created_at), parseTs(t.attempted_at), parseTs(t.started_at), parseTs(t.updated_at), parseTs(t.completed_at), parseTs(t.finished_at)];
        for (const ts of tsList) {
          if (ts > 0) {
            if (ts > maxTaskTs) maxTaskTs = ts;
            if (ts < minTaskTs) minTaskTs = ts;
          }
        }
      }
    }

    const wallNow = Date.now();
    const explicitNow = parseTs(data.nowMs || data.generated_at);
    const refNow = explicitNow > 0
      ? explicitNow
      : (maxTaskTs > 0 && Math.abs(wallNow - maxTaskTs) > 24 * 3600_000 ? maxTaskTs : Math.max(wallNow, maxTaskTs));

    const recentCutoff = refNow - 24 * 3600_000;
    let windowStart = refNow - 60 * 60_000;
    if (Number.isFinite(minTaskTs) && minTaskTs < refNow) {
      const candidate = minTaskTs >= recentCutoff ? minTaskTs : recentCutoff;
      const rawSpan = Math.max(5 * 60_000, refNow - candidate);
      windowStart = candidate - rawSpan * 0.05;
    }
    const windowSpan = Math.max(60_000, refNow - windowStart);
    const nowGuidePct = 97;

    const placedById = new Map();
    const rowStep = 24;
    const lanePadY = 6;
    let runningTop = 0;

    const laneLayouts = lanes.map((lane) => {
      const sorted = lane.tasks.slice().sort((a, b) => {
        const ta = parseTs(a.attempted_at || a.started_at || a.created_at) || refNow;
        const tb = parseTs(b.attempted_at || b.started_at || b.created_at) || refNow;
        return ta - tb;
      });

      const subRowEnds = [];
      const bars = [];
      for (let i = 0; i < sorted.length; i += 1) {
        const t = sorted[i];
        const tStartRaw = parseTs(t.attempted_at || t.started_at || t.created_at) || (refNow - 300_000);
        const ongoing = isActiveTaskState(t.state) && !parseTs(t.completed_at || t.finished_at);
        const tEndRaw = ongoing
          ? refNow
          : (parseTs(t.completed_at || t.finished_at || t.updated_at) || Math.min(refNow, tStartRaw + 120_000));
        const durationMs = Math.max(0, tEndRaw - tStartRaw);

        const clampedStart = Math.max(windowStart, Math.min(refNow, tStartRaw));
        const clampedEnd = Math.max(clampedStart, Math.min(refNow, tEndRaw));
        const leftPct = ((clampedStart - windowStart) / windowSpan) * nowGuidePct;
        const rightPct = ((clampedEnd - windowStart) / windowSpan) * nowGuidePct;
        const widthPct = Math.max(2.2, Math.min(nowGuidePct - leftPct, rightPct - leftPct));
        const safeLeftPct = Math.min(nowGuidePct - 2.2, Math.max(0.5, leftPct));

        let subRow = 0;
        while (subRow < subRowEnds.length && subRowEnds[subRow] > safeLeftPct - 0.6) {
          subRow += 1;
        }
        subRowEnds[subRow] = safeLeftPct + widthPct;

        const barInfo = {
          task: t,
          laneLabel: lane.label,
          kind: taskStateKind(t.state),
          leftPct: safeLeftPct,
          widthPct,
          endPct: Math.min(nowGuidePct, safeLeftPct + widthPct),
          subRow,
          durationMs,
          isOngoing: ongoing,
          centerY: runningTop + lanePadY + subRow * rowStep + 10,
        };
        bars.push(barInfo);
        if (t.task_id) placedById.set(String(t.task_id), barInfo);
      }

      const subRowsCount = Math.max(1, subRowEnds.length);
      const laneH = lanePadY * 2 + subRowsCount * rowStep - 4;
      const layout = { lane, bars, top: runningTop, height: laneH };
      runningTop += laneH;
      return layout;
    });

    rec.data.placedById = placedById;
    const totalTrackH = Math.max(36, runningTop);

    const edgeSet = new Set();
    const connectorEdges = [];
    const pushEdge = (fromId, toId) => {
      if (!fromId || !toId || fromId === toId) return;
      const key = `${fromId}->${toId}`;
      if (edgeSet.has(key)) return;
      const a = placedById.get(fromId);
      const b = placedById.get(toId);
      if (!a || !b) return;
      edgeSet.add(key);
      connectorEdges.push({ fromId, toId, a, b });
    };

    for (const [id, info] of placedById.entries()) {
      const deps = parseDependsOn(info.task);
      for (const depId of deps) pushEdge(depId, id);
      if (info.task.parent_task_id) pushEdge(String(info.task.parent_task_id), id);
    }

    const byBatch = new Map();
    for (const info of placedById.values()) {
      const bid = info.task.batch_id ? String(info.task.batch_id) : '';
      if (!bid) continue;
      if (!byBatch.has(bid)) byBatch.set(bid, []);
      byBatch.get(bid).push(info);
    }
    for (const group of byBatch.values()) {
      if (group.length < 2) continue;
      group.sort((x, y) => x.leftPct - y.leftPct);
      for (let i = 0; i < group.length - 1; i += 1) {
        const cur = group[i];
        const nxt = group[i + 1];
        if (cur.task.task_id && nxt.task.task_id && cur.laneLabel !== nxt.laneLabel) {
          pushEdge(String(cur.task.task_id), String(nxt.task.task_id));
        }
      }
    }

    const linkPaths = connectorEdges.slice(0, 24).map(({ fromId, toId, a, b }) => {
      const x1 = (a.endPct / 100) * 1000;
      const y1 = a.centerY;
      const x2 = (b.leftPct / 100) * 1000;
      const y2 = b.centerY;
      let d;
      if (x2 >= x1 + 6) {
        const mx = (x1 + x2) / 2;
        d = orthogonalRoundedPath(x1, y1, x2, y2, mx, 8);
      } else {
        const exitX = Math.min(992, x1 + 14);
        const entryX = Math.max(6, x2 - 14);
        const midY = (y1 + y2) / 2;
        d = [
          `M ${x1.toFixed(1)} ${y1.toFixed(1)}`,
          `L ${exitX.toFixed(1)} ${y1.toFixed(1)}`,
          `L ${exitX.toFixed(1)} ${midY.toFixed(1)}`,
          `L ${entryX.toFixed(1)} ${midY.toFixed(1)}`,
          `L ${entryX.toFixed(1)} ${y2.toFixed(1)}`,
          `L ${x2.toFixed(1)} ${y2.toFixed(1)}`,
        ].join(' ');
      }
      const hot = rec.selectedTaskId && (fromId === rec.selectedTaskId || toId === rec.selectedTaskId);
      return `<path class="cg-swim-link-path${hot ? ' is-hot' : ''}" vector-effect="non-scaling-stroke" data-from="${esc(fromId)}" data-to="${esc(toId)}" d="${d}" />`;
    }).join('');

    const labelsHtml = laneLayouts.map((lay, idx) => `
      <div class="cg-swim-lane-label" data-cg-swim-label="${idx}">
        <span class="cg-status-dot" data-status="${esc(lay.lane.bucket)}" aria-hidden="true"></span>
        <span class="cg-swim-lane-name" title="${esc(lay.lane.label)}">${esc(lay.lane.label)}</span>
      </div>`).join('');

    const tracksHtml = laneLayouts.map((lay, lIdx) => {
      const barsHtml = lay.bars.map((b, bIdx) => {
        const t = b.task;
        const title = sanitizeOneLine(t.title || t.prompt || t.task_id || '');
        const stWord = statusWord(t.state, b.kind === 'done' ? 'ready' : (b.kind === 'working' ? 'working' : (b.kind === 'urgent' ? 'urgent' : 'offline')), lang);
        const selCls = rec.selectedTaskId && t.task_id === rec.selectedTaskId ? ' is-selected' : '';
        const aria = `${lay.lane.label} | ${title} | ${stWord}`;
        return `<button type="button" class="cg-swim-bar${selCls}" data-task-id="${esc(t.task_id || '')}" data-state-kind="${esc(b.kind)}" data-cg-bar-pos="${lIdx}-${bIdx}" aria-label="${esc(aria)}" title="${esc(aria)}">${esc(truncateChars(title, 40))}</button>`;
      }).join('');
      return `<div class="cg-swim-lane-track" data-cg-swim-track="${lIdx}">${barsHtml}</div>`;
    }).join('');

    const nextHtml = `
      <div class="cg-swimlane">
        <div class="cg-swim-head">
          <span class="cg-swim-title">${esc(msg(lang, 'timelineTitle'))}</span>
          <div class="cg-swim-head-right">
            <div class="cg-swim-legend">
              <span class="cg-legend-item"><span class="cg-legend-swatch" data-kind="working"></span>${esc(msg(lang, 'legendWorking'))}</span>
              <span class="cg-legend-item"><span class="cg-legend-swatch" data-kind="done"></span>${esc(msg(lang, 'legendDone'))}</span>
              <span class="cg-legend-item"><span class="cg-legend-swatch" data-kind="urgent"></span>${esc(msg(lang, 'legendUrgent'))}</span>
              <span class="cg-legend-item"><span class="cg-legend-swatch" data-kind="queued"></span>${esc(msg(lang, 'legendQueued'))}</span>
            </div>
            <span class="cg-swim-now-tag">${esc(msg(lang, 'nowLabel'))}</span>
          </div>
        </div>
        <div class="cg-swim-body">
          <div class="cg-swim-labels">${labelsHtml}</div>
          <div class="cg-swim-tracks">
            <div class="cg-swim-now-line" aria-hidden="true"></div>
            <svg class="cg-swim-links" viewBox="0 0 1000 ${totalTrackH}" preserveAspectRatio="none" aria-hidden="true">${linkPaths}</svg>
            ${tracksHtml}
          </div>
        </div>
        <div class="cg-swim-detail" data-cg-swim-detail="1" hidden></div>
      </div>`;

    containerEl.innerHTML = nextHtml;
    rec.lastHtml = nextHtml;

    for (let lIdx = 0; lIdx < laneLayouts.length; lIdx += 1) {
      const lay = laneLayouts[lIdx];
      const lbl = containerEl.querySelector(`[data-cg-swim-label="${lIdx}"]`);
      const trk = containerEl.querySelector(`[data-cg-swim-track="${lIdx}"]`);
      if (lbl && lbl.style) lbl.style.height = `${lay.height}px`;
      if (trk && trk.style) trk.style.height = `${lay.height}px`;
      for (let bIdx = 0; bIdx < lay.bars.length; bIdx += 1) {
        const b = lay.bars[bIdx];
        const barEl = containerEl.querySelector(`[data-cg-bar-pos="${lIdx}-${bIdx}"]`);
        if (barEl && barEl.style) {
          barEl.style.left = `${b.leftPct.toFixed(2)}%`;
          barEl.style.width = `${b.widthPct.toFixed(2)}%`;
          barEl.style.top = `${lanePadY + b.subRow * rowStep}px`;
        }
      }
    }

    if (rec.selectedTaskId) {
      updateSwimlaneSelectionDom(containerEl, rec);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Visibility pause sync (.cg-paused on .cg-circuit)                  */
  /* ------------------------------------------------------------------ */

  function syncVisibilityPause() {
    if (typeof document === 'undefined') return;
    const paused = Boolean(document.hidden);
    const circuits = document.querySelectorAll('.cg-circuit, .cg-root');
    for (let i = 0; i < circuits.length; i += 1) {
      circuits[i].classList.toggle('cg-paused', paused);
    }
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', syncVisibilityPause);
  }

  const api = Object.freeze({
    renderAttentionQueue,
    renderHerdBoard,
    renderCircuitMap,
    renderSwimlaneTimeline,
    animateNumber,
  });

  if (typeof window !== 'undefined') {
    window.CollabGlanceDiagrams = api;
  }
  if (root && typeof root === 'object') {
    root.CollabGlanceDiagrams = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
