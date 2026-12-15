// ==UserScript==
// @name acg.ripImprove.Bridge2QuarkPan
// @namespace http://tampermonkey.net/
// @version 3.26.0
// @description acg.rip 桥接：夸克转存业务编排（全表一次滚动 + 内存缓存；单行定位优先可见区 + 估计位置；表头状态快速返回；记录不按时间过期，过期只依据 acg.rip 清单；转存刷新后按 acg 最终名称改名 acg名称+原始文件名；跨标签页即时触发；多个子任务并行转存（同时打开全部分享页；任务/结果按 shareId 独立存键避免并发覆盖）；子任务前等待夸克助手 unsafeWindow 挂起门（清理完成才动子任务）；子任务/刷新/改名确认后放行挂起门，自动下载与关页交给夸克助手；改名时记录曾用名；匹配按最新名→曾用名→[bgm]兜底；全量重转时写入诊断 Debug；扫描不完整时中止转存；后台标签页加大步进与超时；关键等待严格化：超时≠成功；CD 状态按 shareId 去重；面板只显示统一的“待处理”（有下一集且该集未处理）；没有下一集时清掉 CD 且不再显示，悬停可看有下一集/已处理/冷却条目与下次尝试时间；转存记录以 shareId 为 key（不带 URL 前缀）且不再冗余 names/shareId 字段；链接规则行按“播出时间+资源偏移”到点才触发；记录列显示夸克已转存文件名，纯数字文件名或规则里的 ?match= 正则自动推进下集；页面常开时 5 分钟心跳，资源时间/CD 到期自动检查并同步表格）
// @match *://acg.rip/*
// @match https://pan.quark.cn/*
// @downloadURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/acg.ripImprove.Bridge2QuarkPan.user.js
// @updateURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/acg.ripImprove.Bridge2QuarkPan.user.js
// @grant GM_setValue
// @grant GM_getValue
// @grant GM_deleteValue
// @grant GM_listValues
// @grant GM_openInTab
// @grant GM_registerMenuCommand
// @grant GM_addValueChangeListener
// @grant unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const HOST = location.hostname;
  const IS_QUARK = /^pan\.quark\.cn$/i.test(HOST);
  const IS_ACGRIP = /^acg\.rip$/i.test(HOST);
  if (!IS_QUARK && !IS_ACGRIP) return;

  const GM_BANGUMI = 'bangumiData';
  const GM_FOLDER = 'setting_quark_folder_id';
  const GM_CD = 'acgrip_quark_check_state';
  const GM_RECORDS = 'acgrip_quark_records';
  const GM_PENDING_URLS = 'acgrip_bridge_pending_urls';
  const GM_AUTO_TRIGGER = 'acgrip_bridge_auto_trigger';
  const GM_CLEAR_FLAG = 'acgrip_quark_clear_records_flag';
  const GM_TASKS = 'acgrip_bridge_tasks';
  const GM_RESULTS = 'acgrip_bridge_results';
  /* 并行转存时多个子标签页会同时读-改-写上面的共享 map（后写的会覆盖先写的，结果会丢）。
   * 因此任务/结果改为按 shareId 单独存键；GM_COMM_INDEX 仅用于回收旧键，写丢了也不影响正确性。 */
  const GM_TASK_PREFIX = 'acgrip_bridge_task_';
  const GM_RESULT_PREFIX = 'acgrip_bridge_result_';
  const GM_COMM_INDEX = 'acgrip_bridge_comm_index';
  const BUSY_KEY = 'acgrip_bridge_busy';
  const GM_FULL_RESAVE_DEBUG = 'acgrip_quark_full_resave_debug';
  const _1s = 1000, _1m = 60 * _1s, _1h = 60 * _1m, _1d = 24 * _1h, _1w = 7 * _1d;
  const TASK_TTL = 3 * _1m;
  const TAB_RESULT_TIMEOUT = 90 * _1s;
  /* 并行转存：0 = 同时打开全部（默认）；改成 2/3/4 可限制同时打开的分享页数量 */
  const PARALLEL_SAVE_LIMIT = 0;
  const PARALLEL_GRACE_MS = _1m;      /* 并行总超时 = 单页超时 + 宽限 */
  const RESULT_STALE_MS = TAB_RESULT_TIMEOUT + PARALLEL_GRACE_MS;

  const BASE_CD = 30 * _1m;
  const MAX_CD = _1w;
  const AUTO_TTL = 5 * _1m;

  const FULL_RESAVE_DEBUG_MAX = 10;
  /* 关页延时已移交 QuarkAutoAssistant（CLOSE_DELAY_MS），桥接不再关页 */
  const OBSOLETE_TTL_MS = _1w;
  const MIN_QA_VERSION = [6, 0, 0];
  const GATE_KEY = '__acgripQuarkGate';
  const ACG_FLAG_KEY = 'acgrip_acg_invoked';
  const GATE_WAIT_MS = 4 * _1m;

  const log = (...a) => console.log('[桥接]', ...a);
  const warn = (...a) => console.warn('[桥接]', ...a);

  /* ================= Blob Worker 定时器（后台标签页安全） ================= */
  let _timerWorkerFn = null;
  function _getTimerWorker() {
    if (_timerWorkerFn) return _timerWorkerFn;
    try {
      const code = `
        let timerMap = {};
        self.onmessage = (e) => {
          const { id, ms } = e.data;
          timerMap[id] = setTimeout(() => {
            self.postMessage({ id });
            delete timerMap[id];
          }, ms);
        };
      `;
      const blob = new Blob([code], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      const worker = new Worker(url);
      const callbacks = new Map();
      let idCounter = 0;
      worker.onmessage = (e) => {
        const { id } = e.data;
        const resolve = callbacks.get(id);
        if (!resolve) return;
        resolve();
        callbacks.delete(id);
      };
      _timerWorkerFn = (ms) => new Promise((resolve) => {
        const id = idCounter++;
        callbacks.set(id, resolve);
        worker.postMessage({ id, ms });
      });
      return _timerWorkerFn;
    } catch {
      _timerWorkerFn = (ms) => new Promise((r) => setTimeout(r, ms));
      return _timerWorkerFn;
    }
  }

  /* allowZero=true 时，ms<=0 也会 setTimeout(0) 真正让出一次事件循环。
   * 默认（false）仍是"<=0 立即返回"，保持旧调用点语义不变。
   * 轮询必须走这条路：宏任务让出控制权，不会像微任务忙等那样卡死页面。 */
  async function sleep(ms, subsecond, allowZero = false) {
    const n = Number(ms) || 0;
    if (n <= 0) {
      if (!allowZero) return;
      return new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (!subsecond || n >= _1s) {
      return new Promise((resolve) => setTimeout(resolve, n));
    }
    return _getTimerWorker()(Math.max(n, 50));
  }

  /* 一直等到 fn 返回真值。
   * delay/timeout 形参仅为兼容旧调用点保留，**实际一律忽略**：
   *   ① 轮询间隔固定 setTimeout(0)——宏任务会让出事件循环，不会像微任务忙等那样卡死页面；
   *   ② 不设时间上限——异步结果没到就继续等，等的对象是 UI，不是计时器。 */
  async function until(fn, _delay = 0, _timeout = 0) {
    for (;;) {
      const result = await fn();
      if (result) return result;
      await sleep(0, true, true);
    }
  }

  /* 严格版本：可显式给"放弃"上限并抛异常（仅 untilOrGiveUp 这类"给了就放弃"的场景使用）；
   * 轮询间隔同样固定 setTimeout(0)。 */
  async function untilStrict(fn, _delay, maxWaitMs) {
    const waitMs = Number(maxWaitMs) > 0 ? Number(maxWaitMs) : 0;
    const t0 = Date.now();
    for (;;) {
      const result = await fn();
      if (result) return result;
      if (waitMs > 0 && Date.now() - t0 >= waitMs) throw new Error(`untilStrict 超时：${waitMs}ms`);
      await sleep(0, true, true);
    }
  }

  /* 探测型：给一个上限，到点返回 null —— "这段时间内没有出现"本身是有效结论。
   * 只用于"有没有某个信号/元素"的探测（如：有没有保存成功弹窗、有没有确认按钮），
   * 不用于等待异步结果；等待异步结果一律用 until（无上限）。 */
  async function untilMaybe(fn, maxWaitMs) {
    const waitMs = Number(maxWaitMs) > 0 ? Number(maxWaitMs) : 0;
    if (!waitMs) return null;
    const t0 = Date.now();
    for (;;) {
      const result = await fn();
      if (result) return result;
      if (Date.now() - t0 >= waitMs) return null;
      await sleep(0, true, true);
    }
  }

  async function untilOrGiveUp(fn, delay, maxWaitMs) {
    try {
      return { ok: true, result: await untilStrict(fn, delay, maxWaitMs) };
    } catch {
      return { ok: false, result: null };
    }
  }

  function acquireBusy() { try { sessionStorage.setItem(BUSY_KEY, '1'); } catch {} }
  function releaseBusy() { try { sessionStorage.removeItem(BUSY_KEY); } catch {} }

  /* 失败收尾时保留的忙碌标志只在"本页生命周期"内有效。
   * 用户刷新/跳转后不该继续被当成"失败中的 acg 自动任务"（否则要关掉页面重开才能恢复）。 */
  let _busyKeptForFailure = false;
  function markBusyKeptForFailure() { _busyKeptForFailure = true; }
  function installUnloadStateCleanup() {
    const clear = () => {
      if (!_busyKeptForFailure) return;
      _busyKeptForFailure = false;
      try { sessionStorage.removeItem(BUSY_KEY); } catch {}
      try { sessionStorage.removeItem(ACG_FLAG_KEY); } catch {}
    };
    try { window.addEventListener('pagehide', clear, true); } catch {}
    try { window.addEventListener('beforeunload', clear, true); } catch {}
    /* Turbolinks 页内跳转不触发 unload，兜一层 */
    try { document.addEventListener('turbolinks:before-visit', clear, true); } catch {}
  }
  installUnloadStateCleanup();

  function gmGet(key, def) {
    try {
      const v = GM_getValue(key);
      if (v == null || v === '') return def;
      if (typeof v === 'string') {
        try { return JSON.parse(v); } catch { return v; }
      }
      return v;
    } catch { return def; }
  }
  function gmSet(key, val) { try { GM_setValue(key, val); } catch {} }
  /* 真正的删除。旧代码用 GM_setValue(key, null) 当作"清空"，但 TM 只是把值写成 null，
   * 键会一直留着 —— 这就是满屏 `acgrip_bridge_result_xxx: null` 的来源。 */
  function gmDel(key) {
    if (!key) return false;
    try {
      if (typeof GM_deleteValue === 'function') { GM_deleteValue(key); return true; }
    } catch {}
    try { GM_setValue(key, null); } catch {}
    return false;
  }

  /* 清掉所有"值为 null"的通信键（结果/任务）。返回删除个数。
   * 需要 GM_listValues；没有该权限时退回按索引清理。 */
  function sweepEmptyCommKeys() {
    let n = 0;
    try {
      if (typeof GM_listValues === 'function') {
        for (const k of GM_listValues()) {
          if (!k || (!k.startsWith(GM_RESULT_PREFIX) && !k.startsWith(GM_TASK_PREFIX))) continue;
          let v;
          try { v = GM_getValue(k, undefined); } catch { continue; }
          if (v === null || v === undefined) { if (gmDel(k)) n++; }
        }
      }
    } catch {}
    if (!n) {
      /* 没有 listValues 权限：只能按索引尽力清（索引里没记录的就清不到） */
      try {
        const idx = gmGet(GM_COMM_INDEX, {}) || {};
        for (const sid of Object.keys(idx)) {
          for (const p of [GM_RESULT_PREFIX, GM_TASK_PREFIX]) {
            let v;
            try { v = GM_getValue(p + sid, undefined); } catch { continue; }
            if (v === null || v === undefined) { if (gmDel(p + sid)) n++; }
          }
        }
      } catch {}
    }
    return n;
  }

  /* ===== 跨标签页通信 ===== */
  function _pruneByTTL(m, ttl) {
    const now = Date.now();
    let dirty = false;
    for (const k of Object.keys(m)) {
      if (now - (m[k].ts || 0) > ttl) { delete m[k]; dirty = true; }
    }
    return dirty;
  }

  function _commIndexAdd(shareId) {
    if (!shareId) return;
    try {
      const idx = gmGet(GM_COMM_INDEX, {}) || {};
      idx[shareId] = Date.now();
      gmSet(GM_COMM_INDEX, idx);
    } catch {}
  }
  function setTask(shareId, url) {
    if (!shareId) return;
    try { GM_setValue(GM_TASK_PREFIX + shareId, { url, ts: Date.now() }); } catch {}
    _commIndexAdd(shareId);
  }
  function consumeTask(shareId) {
    if (!shareId) return null;
    let t = null;
    try { t = GM_getValue(GM_TASK_PREFIX + shareId, null); } catch {}
    if (!t) {
      /* 兼容旧版共享 map（升级时可能有残留） */
      const m = gmGet(GM_TASKS, {}) || {};
      if (m[shareId]) { t = m[shareId]; delete m[shareId]; gmSet(GM_TASKS, m); }
    }
    /* 没有任务就不要写存储：轮询已改为 0ms，无谓的写会被放大成每秒数百次 */
    if (!t) return null;
    gmDel(GM_TASK_PREFIX + shareId);
    if (!(t.ts > 0)) return null;
    if (Date.now() - t.ts > TASK_TTL) return null;
    return t;
  }
  function clearTask(shareId) {
    if (!shareId) return;
    gmDel(GM_TASK_PREFIX + shareId);
    const m = gmGet(GM_TASKS, {}) || {};
    if (m[shareId]) { delete m[shareId]; gmSet(GM_TASKS, m); }
  }
  function setResult(shareId, obj) {
    if (!shareId) return;
    try { GM_setValue(GM_RESULT_PREFIX + shareId, { ...(obj || {}), ts: Date.now() }); } catch {}
    _commIndexAdd(shareId);
  }
  function consumeResult(shareId) {
    if (!shareId) return null;
    let r = null;
    try { r = GM_getValue(GM_RESULT_PREFIX + shareId, null); } catch {}
    if (!r) {
      const m = gmGet(GM_RESULTS, {}) || {};
      _pruneByTTL(m, TAB_RESULT_TIMEOUT);
      if (m[shareId]) { r = m[shareId]; delete m[shareId]; gmSet(GM_RESULTS, m); }
    }
    /* 没有结果就不要写存储：0ms 轮询下每次写 null 会被放大成每秒数百次 */
    if (!r) return null;
    gmDel(GM_RESULT_PREFIX + shareId);
    /* 上一轮遗留的陈旧结果不能当作本轮结果 */
    if (!(r.ts > 0) || Date.now() - r.ts > RESULT_STALE_MS) return null;
    return r;
  }
  function clearResult(shareId) {
    if (!shareId) return;
    gmDel(GM_RESULT_PREFIX + shareId);
    const m = gmGet(GM_RESULTS, {}) || {};
    if (m[shareId]) { delete m[shareId]; gmSet(GM_RESULTS, m); }
  }
  function cleanupBridgeComm() {
    const now = Date.now();
    const tasks = gmGet(GM_TASKS, {}) || {};
    if (_pruneByTTL(tasks, TASK_TTL)) gmSet(GM_TASKS, tasks);
    const results = gmGet(GM_RESULTS, {}) || {};
    if (_pruneByTTL(results, TAB_RESULT_TIMEOUT)) gmSet(GM_RESULTS, results);
    /* 独立键的旧数据：按索引回收（索引是尽力而为，写丢了最多残留一个小键） */
    const idx = gmGet(GM_COMM_INDEX, {}) || {};
    const keep = Math.max(TASK_TTL, RESULT_STALE_MS) + _1h;
    let changed = false;
    for (const sid of Object.keys(idx)) {
      if (now - (idx[sid] || 0) <= keep) continue;
      delete idx[sid];
      changed = true;
      gmDel(GM_TASK_PREFIX + sid);
      gmDel(GM_RESULT_PREFIX + sid);
    }
    if (changed) gmSet(GM_COMM_INDEX, idx);
    /* 历史遗留：旧版把"清空"写成 GM_setValue(key, null)，留下大量 `...result_xxx: null`
     * 之类的空键。这里顺手真删一次（有 GM_listValues 才能扫全）。 */
    try {
      const swept = sweepEmptyCommKeys();
      if (swept > 0) log(`🧹 已清理 ${swept} 个空通信键`);
    } catch {}
  }

  function getFolderId() {
    const v = GM_getValue(GM_FOLDER, '');
    if (v == null) return '';
    if (typeof v === 'string') {
      const s = v.trim();
      if (s.startsWith('"') && s.endsWith('"')) {
        try { return String(JSON.parse(s)); } catch {}
      }
      return v;
    }
    return String(v);
  }

  function normalizeSizeStr(s) {
    const t = String(s ?? '').trim();
    if (!t) return '';
    if (t === '--' || t === '-' || t === '—' || /^未知|loading/i.test(t)) return '';
    return t.replace(/\s+/g, '').toUpperCase();
  }

  /* ===== 文件名标识符 ===== */
  const FILE_NAME_MARKER = '[bgm]';
  function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function getFileNameMarkerRe() {
    return new RegExp(`${escapeRegExp(FILE_NAME_MARKER)}[\\s\\S]*?${escapeRegExp(FILE_NAME_MARKER)}`, 'gi');
  }
  function sanitizeFileName(s) {
    return String(s ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(getFileNameMarkerRe(), '').trim();
  }
  function normalizeFileName(s) { return sanitizeFileName(s); }
  function getComparableFileName(s) { return normalizeFileName(s); }

  /* 视频文件白名单：与夸克助手同口径（mp4/mkv/ts）。
   * 用改名前的原始名判断：转存后主脚本会加 [bgm] 标记块，扩展名仍在末尾，
   * 因此这里对 sanitize 后的名字取扩展名即可。 */
  const VIDEO_FILE_EXT_RE = /\.(mp4|mkv|ts)$/i;
  function isVideoFileName(name) {
    return VIDEO_FILE_EXT_RE.test(normalizeFileName(name));
  }
  /* 记录里的 fileInfos 可能含历史遗留的非视频条目；在消费端（记录列/下集推进）
   * 再过滤一次，保证显示与计算都不受非视频文件影响。 */
  function videoFileInfos(fileInfos) {
    return (Array.isArray(fileInfos) ? fileInfos : []).filter(fi => isVideoFileName(fi && fi.name));
  }
  function stripMarkerBlock(s) {
    let cur = String(s ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '');
    const re = new RegExp(`^(?:${escapeRegExp(FILE_NAME_MARKER)}[\\s\\S]*?${escapeRegExp(FILE_NAME_MARKER)})+`, 'i');
    for (let i = 0; i < 20; i++) {
      const next = cur.replace(re, '');
      if (next === cur) break;
      cur = next;
    }
    return cur;
  }

  function fitAcgName(acgName, originalName, maxBytes = 250) {
    const base = String(originalName ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(new RegExp(escapeRegExp(FILE_NAME_MARKER), 'g'), '')
    .trim();
    const nm = String(acgName ?? '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(new RegExp(escapeRegExp(FILE_NAME_MARKER), 'g'), '')
    .replace(/\s+/g, ' ')
    .trim();
    if (!base || !nm) return { name: '', truncated: false };
    const build = s => `${s} ${base}`;
    const bytes = s => { try { return new TextEncoder().encode(s).length; } catch { return s.length * 3; } };
    const full = build(nm);
    if (bytes(full) <= maxBytes) return { name: full, truncated: false };
    const cps = Array.from(nm);
    const take = n => cps.slice(0, n).join('');
    let lo = 1, hi = cps.length, best = '';
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bytes(build(take(mid))) <= maxBytes) { best = take(mid); lo = mid + 1; }
      else hi = mid - 1;
    }
    if (!best) return { name: '', truncated: false };
    return { name: build(best), truncated: true };
  }
  function buildRenamedFileName(acgName, originalName) {
    return fitAcgName(acgName, originalName).name;
  }
  function needRename(currentName, acgName) {
    const raw = String(currentName || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!raw) return false;
    const acg = String(acgName || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!acg) return false;
    if (stripMarkerBlock(raw) !== raw) return true;
    if (raw.startsWith(acg + ' ')) {
      const suffix = raw.slice(acg.length + 1);
      if (suffix && suffix.trim()) return false;
    }
    if (raw.startsWith(acg)) {
      const suffix = raw.slice(acg.length);
      if (suffix && suffix.trim() && !suffix.startsWith(' ')) return false;
    }
    return true;
  }
  function isSameFile(a, b) {
    if (!a || !b) return false;
    if (normalizeFileName(a.name) !== normalizeFileName(b.name)) return false;
    const sa = normalizeSizeStr(a.sizeStr);
    const sb = normalizeSizeStr(b.sizeStr);
    if (!sa || !sb) return true;
    if (sa === sb) return true;
    if (sameIconSig(a.iconSig, b.iconSig)) return true;
    return false;
  }
  function normalizeShareKey(url) {
    const m = String(url || '').match(/\/s\/([a-zA-Z0-9]+)/);
    return m ? `https://pan.quark.cn/s/${m[1]}` : String(url).split('?')[0].replace(/\/$/, '');
  }
  function extractShareId(url) {
    const m = String(url || '').match(/\/s\/([a-zA-Z0-9]+)/);
    return m ? m[1] : '';
  }
  /* 转存记录以 shareId 直接作 key（不再带 https://pan.quark.cn/s/ 前缀，也不存 shareId 字段）。
   * 传完整 URL / 带 hash 的 URL / 裸 shareId 都能落到同一个 key。 */
  function recordKey(url) {
    const id = extractShareId(url);
    return id || normalizeShareKey(url);
  }
  function currentCacheKey() { return extractShareId(location.href) || 'default'; }

  /* CD 状态统一按 shareId 存：同一分享的 `#/list/share/<guid>` 与裸链接必须是同一条。
   * 否则会出现两条记录（触发时写带 hash 的键、结果回写写不带 hash 的键），
   * 且“空间不足 30 分钟后再试”会失效——触发时查的是另一条。
   * 历史数据里两种键都写过，读取时合并（以 ts 较新的那条为准）并回写。 */
  function loadCdState() {
    const raw = gmGet(GM_CD, {}) || {};
    const out = {};
    let changed = false;
    for (const url of Object.keys(raw)) {
      const st = raw[url];
      if (!st || typeof st !== 'object') { changed = true; continue; }
      const key = normalizeShareKey(url);
      if (key !== url) changed = true;
      const prev = out[key];
      if (!prev) { out[key] = { ...st }; continue; }
      changed = true;
      const prevTs = Number(prev.ts) || 0;
      const curTs = Number(st.ts) || 0;
      let win;
      if (curTs > prevTs) win = st;
      else if (curTs < prevTs) win = prev;
      else {
        const takeCur = (Number(st.attempts) || 0) > (Number(prev.attempts) || 0);
        win = takeCur ? st : prev;
        if (prev.space || st.space) win = { ...win, space: 1 };
      }
      out[key] = { ...win };
      /* 集数进度取两边的最大值，别在合并时把“已处理到哪一集”丢掉 */
      const doneEp = Math.max(Number(prev.doneEp) || 0, Number(st.doneEp) || 0);
      if (doneEp > 0) out[key].doneEp = doneEp;
      const ep = Math.max(Number(prev.ep) || 0, Number(st.ep) || 0);
      if (ep > 0) out[key].ep = ep;
    }
    if (changed) { try { gmSet(GM_CD, out); } catch {} }
    return out;
  }

  /* ===== bangumiData ===== */
  function loadBangumiData() {
    if (IS_ACGRIP) {
      try {
        const lsRaw = localStorage.getItem(GM_BANGUMI);
        if (lsRaw) {
          const d = JSON.parse(lsRaw);
          if (d && Array.isArray(d.rows)) {
            try { GM_setValue(GM_BANGUMI, lsRaw); } catch {}
            return d;
          }
        }
      } catch {}
    }
    return gmGet(GM_BANGUMI, null);
  }

  function expandUrl(url, row) {
    if (!url) return url;
    const ep = String(Number(row && row.下集) || 1);
    const pad2 = s => String(s).length >= 2 ? s : String(s).padStart(2, '0');
    return String(url).replace(/@@|@/g, m => m === '@@' ? pad2(ep) : ep);
  }

  function isDHHMMValue(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 10000 && n <= 79959;
  }
  function dhhmmIsPassed(v, nowMs) {
    const n = Number(v);
    if (!isDHHMMValue(n)) return null;
    const now = nowMs != null ? new Date(nowMs) : new Date();
    let day = Math.floor(n / 10000);
    let hh = Math.floor(n / 100) % 100;
    const mm = n % 100;
    if (hh >= 24) { hh -= 24; day = day === 7 ? 1 : day + 1; }
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    if (now.getHours() < 4) today.setDate(today.getDate() - 1);
    const dow = today.getDay() || 7;
    const monday = new Date(today);
    monday.setDate(monday.getDate() - (dow - 1));
    const target = new Date(monday);
    target.setDate(target.getDate() + (day - 1));
    target.setHours(hh, mm, 0, 0);
    return target.getTime() <= now.getTime();
  }

  /* 规则是分享链接时，资源列填的是“相对播出时间的偏移”，5 位 DHHMM（D=天、HH=时、MM=分）。
   * 例：00300 = +3 小时；10200 = +1 天 2 小时；00000 = 与播出同时。
   * 只有 5 位纯数字才认（带前导 0 的 "00300" 也是合法偏移）。 */
  function parseDeltaDHHMM(raw) {
    const t = String(raw ?? '').trim();
    if (!/^\d{5}$/.test(t)) return null;
    const d = Number(t[0]);
    const hh = Number(t.slice(1, 3));
    const mm = Number(t.slice(3, 5));
    if (!(d >= 0 && d <= 9) || !(hh >= 0 && hh <= 23) || !(mm >= 0 && mm <= 59)) return null;
    return { d, hh, mm, ms: ((d * 24 + hh) * 60 + mm) * _1m };
  }

  /* 规则列是链接（分享页）还是纯规则（正则/文本） */
  function isUrlRuleRow(row) {
    const rule = expandUrl(String((row && row.规则) || '').trim(), row);
    return /^https?:\/\//i.test(rule);
  }

  /* 该行资源真正可用的时间戳；0 = 无法判断（退回旧逻辑）
   *  - 链接规则：播出时间(_airDate) + 资源偏移
   *  - 纯规则：资源列本身是绝对 DHHMM，交给 dhhmmIsPassed 按周内时段判断 */
  function resourceReadyTs(row) {
    if (!isUrlRuleRow(row)) return 0;
    const air = Number(row && row._airDate) || 0;
    if (!(air > 0)) return 0;
    const delta = parseDeltaDHHMM(row.资源);
    return air + (delta ? delta.ms : 0);
  }

  /* 是否应处理该行：
   *  - 链接规则：等“播出时间 + 资源偏移”（资源时间）到了才处理；
   *  - 纯规则：仍按“下集已播出 + 周内绝对时段”。
   * 关键：链接规则下资源列是偏移，"00300" 这类带前导 0 的不能再当绝对时刻丢弃，
   * 否则会退回只看 _airDate，导致资源还没出来就提前触发。 */
  function shouldIncludeRow(row) {
    if (!row) return true;
    const now = Date.now();
    const airTs = Number(row._airDate) || 0;
    const readyAt = resourceReadyTs(row);
    if (readyAt > 0) return readyAt <= now;
    if (airTs > 0 && airTs > now) return false;
    const resVal = String(row.资源 ?? '').trim();
    if (resVal && isDHHMMValue(resVal)) {
      const passed = dhhmmIsPassed(resVal);
      if (passed != null) return passed;
    }
    if (airTs > 0) return airTs <= now;
    return true;
  }

  /* “已播出”模式：只看播出时间（_airDate = 下集实际放送时刻），
   * 不看资源时间（资源列写成 DHHMM 周更时段时，shouldIncludeRow 会优先用那个时段）。
   * 没有 _airDate 的行退回老规则，避免整行被漏掉。 */
  function shouldIncludeRowAired(row) {
    if (!row) return true;
    const airTs = row._airDate;
    if (typeof airTs === 'number' && Number.isFinite(airTs) && airTs > 0) return airTs <= Date.now();
    return shouldIncludeRow(row);
  }

  /* 规则里可以带 ?match=<regexp> 指定“怎么从文件名里认集数”（给自动更新下集用）。
   * 这个参数只在本地用，打开分享页前要摘掉，别让夸克路由去解析它。 */
  function stripMatchFromHash(hash) {
    const s = String(hash || '');
    const q = s.indexOf('?');
    if (q < 0) return s;
    const head = s.slice(0, q);
    const params = s.slice(q + 1).split('&').filter(p => p && !/^match=/i.test(p));
    return params.length ? `${head}?${params.join('&')}` : head;
  }

  /* 带行上下文的分享目标：url + 归一化 key + 该行当前的“下集”集数。
   * 集数用来判断“这一集是否已经处理过”，也是“没有下一集就停掉 CD”的依据。 */
  function collectShareTargets(bd, opts = {}) {
    if (!bd || !Array.isArray(bd.rows)) return [];
    const include = opts.onlyAired ? shouldIncludeRowAired : shouldIncludeRow;
    const out = [];
    const seen = new Set();
    for (const row of bd.rows) {
      if (!include(row)) continue;
      const ep = Number(row['下集']) || 0;
      for (const f of ['资源', '规则']) {
        const raw = expandUrl(String(row[f] || '').trim(), row);
        const m = raw.match(/https?:\/\/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)([^\s]*)/);
        if (!m) continue;
        const shareId = m[1], suffix = m[2] || '';
        const hashIdx = suffix.indexOf('#');
        const hash = hashIdx >= 0 ? stripMatchFromHash(suffix.substring(hashIdx)) : '';
        const url = `https://pan.quark.cn/s/${shareId}${hash}`.replace(/\/$/, '');
        if (seen.has(url)) continue;
        seen.add(url);
        out.push({ url, key: normalizeShareKey(url), ep });
      }
    }
    return out;
  }

  function collectShareUrls(bd, opts = {}) {
    return collectShareTargets(bd, opts).map(t => t.url);
  }

  /* 当前“仍在清单且已播出”的分享 key 集合（CD 清理/显示用）。
   * 刻意比触发口径宽：已播出但资源偏移还没到的条目，不该被当成“没有下一集”清掉。 */
  function activeShareKeySet(bd) {
    const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : null;
    if (!rows || !rows.length) return { ok: false, keys: new Set() };
    const keys = new Set(collectShareTargets(bd, { onlyAired: true }).map(t => t.key));
    return { ok: true, keys };
  }

  /* 没有下一集（下一集还没播出/资源时间未到）或已移出清单 → 删掉它的 CD：
   * 不再排下一轮，也不再出现在悬停明细里。等下一集到点后重新开始检查。 */
  function pruneCdNotInTargets(bd) {
    const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : null;
    if (!rows || !rows.length) return 0;   /* 清单不可用/为空：不动 CD，避免误删 */
    const keep = activeShareKeySet(bd).keys;
    const state = loadCdState();
    let removed = 0;
    for (const url of Object.keys(state)) {
      const key = normalizeShareKey(url);
      if (keep.has(key)) continue;
      delete state[key];
      removed++;
    }
    if (removed) {
      gmSet(GM_CD, state);
      log(`🧹 CD 清理：${removed} 条已无下一集或已移出清单`);
    }
    return removed;
  }

  /* ===== 转存记录 ===== */
  /* 记录结构：{ [shareId]: { ts, fileInfos, manual?, obsoleteAt? } }
   *  - key 直接用 shareId，不再带 https://pan.quark.cn/s/ 前缀；
   *  - 不再冗余 names（由 fileInfos[].name 动态生成）与 shareId（就是 key 本身）。 */
  let _recordsMigrated = false;
  function migrateRecords(recs) {
    let changed = false;
    const out = {};
    for (const k of Object.keys(recs || {})) {
      const r = recs[k];
      if (!r || typeof r !== 'object') { changed = true; continue; }
      try {
        if (Object.prototype.hasOwnProperty.call(r, 'names')) { delete r.names; changed = true; }
        if (Object.prototype.hasOwnProperty.call(r, 'shareId')) { delete r.shareId; changed = true; }
        const nk = recordKey(k);
        if (nk !== k) changed = true;
        const prev = out[nk];
        if (!prev) { out[nk] = r; continue; }
        /* 同一分享的旧 URL 键与新 shareId 键并存：取较新的元数据，文件列表取并集 */
        changed = true;
        const newer = (Number(r.ts) || 0) >= (Number(prev.ts) || 0) ? r : prev;
        const older = newer === r ? prev : r;
        const merged = Array.isArray(newer.fileInfos) ? newer.fileInfos.slice() : [];
        const seen = new Set(merged.map(fi => normalizeFileName(fi && fi.name)));
        for (const f of (Array.isArray(older.fileInfos) ? older.fileInfos : [])) {
          const nkf = normalizeFileName(f && f.name);
          if (!nkf || seen.has(nkf)) continue;
          seen.add(nkf);
          merged.push({ ...f });
        }
        out[nk] = { ...newer, fileInfos: merged };
      } catch (e) {
        /* 单条异常就原样保留，别因为一条脏数据把整表迁移搞崩 */
        out[k] = r;
        changed = true;
      }
    }
    return { recs: out, changed };
  }
  function loadRecords(opts = {}) {
    const consumeClear = opts.consumeClear !== false;
    const clearTs = Number(GM_getValue(GM_CLEAR_FLAG, 0) || 0);
    if (consumeClear && clearTs > 0) {
      gmSet(GM_RECORDS, {});
      GM_setValue(GM_CLEAR_FLAG, 0);
      log(`★ 响应清空请求，转存记录已清空（ts=${clearTs}）`);
      return {};
    }
    const recs = gmGet(GM_RECORDS, {}) || {};
    /* 旧格式（URL 作 key、冗余 names/shareId）首次读到就迁移并回写，避免 GM 存冗余 */
    if (!_recordsMigrated) {
      _recordsMigrated = true;
      try {
        const mig = migrateRecords(recs);
        if (mig.changed) {
          saveRecords(mig.recs);
          log('🧹 转存记录已迁移：key 改为 shareId，去掉冗余 names/shareId 字段');
        }
        return mig.recs;
      } catch (e) { warn('迁移转存记录失败', e); }
    }
    return recs;
  }
  function saveRecords(recs) { gmSet(GM_RECORDS, recs); }

  /* 并行转存时多个子标签页会同时改 GM_RECORDS（共享 map：后写的会覆盖先写的）。
   * 写完回读校验，发现本次写入被覆盖就重试，保证最终生效。 */
  async function mergeShareRecord(key, files) {
    if (!key) return null;
    key = recordKey(key);
    const wanted = (files || []).map(f => normalizeFileName(f && f.name)).filter(Boolean);
    for (let attempt = 1; attempt <= 4; attempt++) {
      const recs = loadRecords();
      const prev = recs[key] || {};
      const merged = Array.isArray(prev.fileInfos) ? prev.fileInfos.slice() : [];
      for (const f of (files || [])) {
        upsertFileInfo(merged, {
          name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
          fid: f.fid || '', mtime: f.mtime || '',
        });
      }
      recs[key] = {
        ...prev, ts: Date.now(),
        fileInfos: merged,
      };
      saveRecords(recs);
      if (!wanted.length) return recs[key];
      const cur = (loadRecords()[key]) || null;
      const has = new Set(((cur && cur.fileInfos) || []).map(x => normalizeFileName(x && x.name)));
      if (wanted.every(w => has.has(w))) return cur;
      warn(` ⚠️ 记录写入被并发覆盖，重试 ${attempt}/4：${key}`);
      await sleep(120 * attempt, true);
    }
    warn(` ⚠️ 记录写入多次被并发覆盖，放弃重试：${key}`);
    return null;
  }

  function collectSavedInfos(records) {
    return Object.values(records || {}).flatMap(r => Array.isArray(r.fileInfos) ? r.fileInfos : []);
  }
  function getShareFileInfos(shareKey) {
    const recs = loadRecords();
    const r = shareKey ? recs[recordKey(shareKey)] : null;
    return (r && Array.isArray(r.fileInfos)) ? r.fileInfos : [];
  }

  function healShareRecords(shareKey, files) {
    shareKey = recordKey(shareKey);
    const recs = loadRecords();
    const rec = shareKey ? recs[shareKey] : null;
    if (!rec || !Array.isArray(rec.fileInfos)) return [];
    const list = rec.fileInfos;
    if (!Array.isArray(files) || !files.length) return list;
    const byName = new Map();
    for (const f of files) {
      const nk = normalizeFileName(f.name);
      if (nk && !byName.has(nk)) byName.set(nk, f);
    }
    let healed = 0;
    for (const si of list) {
      const nk = normalizeFileName(si && si.name);
      if (!nk) continue;
      const f = byName.get(nk);
      if (!f) continue;
      if (String(si.sizeStr ?? '').trim() !== String(f.sizeStr ?? '').trim()) continue;
      let dirty = false;
      if (!si.fid && f.fid) { si.fid = f.fid; dirty = true; }
      if (!si.mtime && f.mtime) { si.mtime = f.mtime; dirty = true; }
      if (!isIdentifiableIconSig(si.iconSig) && isIdentifiableIconSig(f.iconSig)) {
        si.iconSig = f.iconSig; dirty = true;
      }
      if (dirty) healed++;
    }
    if (healed) {
      rec.ts = Date.now();
      recs[shareKey] = rec;
      saveRecords(recs);
      log(`★ 记录自愈：${shareKey} 补全 ${healed} 条记录的 fid/mtime/iconSig`);
    }
    return list;
  }

  function recordFormerNameByFid(fid, oldName) {
    if (!fid || !oldName) return false;
    const oldKey = String(oldName).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    if (!oldKey) return false;
    const recs = loadRecords();
    let changed = false;
    let hitShare = '';
    for (const key of Object.keys(recs)) {
      const rec = recs[key];
      if (!rec || !Array.isArray(rec.fileInfos)) continue;
      const item = rec.fileInfos.find(fi => fi && String(fi.fid || '') === String(fid));
      if (!item) continue;
      const arr = Array.isArray(item.formerNames) ? item.formerNames.slice() : [];
      const exists = arr.some(x => {
        const k = String(x || '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
        return k === oldKey;
      });
      if (exists) return false;
      arr.push(String(oldName));
      item.formerNames = arr;
      rec.ts = Date.now();
      changed = true;
      hitShare = key;
      break;
    }
    if (changed) {
      saveRecords(recs);
      log(`★ 记录曾用名：${fid} ← ${oldName}（share=${hitShare}）`);
    }
    return changed;
  }

  function collectAllShareKeys(bd) {
    const keys = new Set();
    if (!bd || !Array.isArray(bd.rows)) return keys;
    for (const row of bd.rows) {
      for (const f of ['资源', '规则']) {
        const m = String((row && row[f]) || '').match(/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/);
        if (m && m[1]) keys.add(`https://pan.quark.cn/s/${m[1]}`);
      }
    }
    return keys;
  }

  function upsertFileInfo(merged, item) {
    if (!item || !item.name) return false;
    const nameKey = normalizeFileName(item.name);
    if (!nameKey) return false;
    const idx = merged.findIndex(mi => normalizeFileName(mi && mi.name) === nameKey);
    if (idx >= 0) {
      merged[idx] = { ...merged[idx], ...item };
      return false;
    }
    merged.push(item);
    return true;
  }

  function getAcgDisplayName(row) {
    if (!row) return '';
    const pick = v => {
      const s = String(v ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      return s === '' ? '' : s;
    };
    const cn = pick(row['中文']);
    const nm = pick(row['名称']);
    if (cn) return cn;
    if (nm) return nm;
    let parsed = {};
    try { parsed = parseBgmIdRef(row.BGMID) || {}; } catch {}
    return pick(parsed['中文']) || pick(parsed['名称']) || '';
  }

  function parseBgmIdRef(text) {
    if (!text) return {};
    const plain = String(text)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .trim();
    const parts = plain.split(',');
    return {
      id: (parts[0] || '').trim(),
      名称: (parts[1] || '').trim(),
      中文: (parts[2] || '').trim(),
    };
  }

  function collectShareNamesFromRow(row) {
    if (!row) return [];
    const finalName = getAcgDisplayName(row);
    const out = [];
    for (const f of ['资源', '规则']) {
      const raw = String(row[f] || '').trim();
      if (!raw) continue;
      let expanded = raw;
      try { expanded = expandUrl(raw, row); } catch {}
      const re = /pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/g;
      let m;
      while ((m = re.exec(expanded))) out.push({ key: `https://pan.quark.cn/s/${m[1]}`, finalName });
    }
    return out;
  }

  function collectShareNameMap(bd) {
    const map = new Map();
    const conflict = new Map();
    for (const row of ((bd && Array.isArray(bd.rows)) ? bd.rows : [])) {
      for (const { key, finalName } of collectShareNamesFromRow(row)) {
        if (!finalName) continue;
        if (conflict.has(key)) continue;
        const prev = map.get(key);
        if (prev === undefined) { map.set(key, finalName); continue; }
        if (prev !== finalName) {
          map.delete(key);
          conflict.set(key, `"${prev}" / "${finalName}"`);
        }
      }
    }
    return { map, conflict };
  }

  function sweepObsoleteRecords() {
    const clearTs = Number(GM_getValue(GM_CLEAR_FLAG, 0) || 0);
    if (clearTs > 0) {
      log('★ 过期清理：检测到清空请求（clearFlag > 0），跳过本次');
      return { removed: 0, marked: 0, unmarked: 0 };
    }
    const bd = loadBangumiData();
    if (!bd || !Array.isArray(bd.rows) || !bd.rows.length) {
      log('★ 过期清理：数据不可用，跳过');
      return { removed: 0, marked: 0, unmarked: 0 };
    }
    const live = new Set([...collectAllShareKeys(bd)].map(recordKey));
    if (!live.size) {
      log('★ 过期清理：清单无夸克链接，跳过');
      return { removed: 0, marked: 0, unmarked: 0 };
    }
    const recs = loadRecords({ consumeClear: false });
    const now = Date.now();
    const allKeys = Object.keys(recs);
    const recCount = allKeys.length;
    const tooMany = recCount > live.size + Math.max(5, Math.floor(live.size * 0.5));
    if (tooMany) {
      log(`★ 过期清理：记录 ${recCount} 远多于清单 ${live.size}，跳过`);
      return { removed: 0, marked: 0, unmarked: 0 };
    }
    let removed = 0, marked = 0, unmarked = 0;
    for (const key of allKeys) {
      const rec = recs[key];
      if (!rec || typeof rec !== 'object') continue;
      if (live.has(recordKey(key))) {
        if (rec.obsoleteAt) { delete rec.obsoleteAt; unmarked++; }
      } else {
        if (!rec.obsoleteAt || typeof rec.obsoleteAt !== 'number') {
          rec.obsoleteAt = now; marked++;
        } else if (now - rec.obsoleteAt >= OBSOLETE_TTL_MS) {
          delete recs[key]; removed++;
        }
      }
    }
    if (marked || unmarked || removed) saveRecords(recs);
    log(`★ 过期清理：标记 ${marked}，清除标记 ${unmarked}，删除 ${removed}`);
    return { removed, marked, unmarked };
  }

  /* ===== 是否已转存 ===== */
  function explainIsFileSaved(file, savedInfos, wantReason = false) {
    const out = { saved: false, level: 0, reason: '' };
    if (!file) { if (wantReason) out.reason = '无文件对象'; return out; }
    if (!Array.isArray(savedInfos) || !savedInfos.length) {
      if (wantReason) out.reason = '记录为空';
      return out;
    }
    const rawName = String(file.name || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const name = normalizeFileName(file.name);
    const fid = String(file.fid || '');
    const iconSig = file.iconSig || '';
    const sizeStr = String(file.sizeStr ?? '').trim();
    const sizeCompat = (a, b) => {
      const sa = String(a ?? '').trim();
      const sb = String(b ?? '').trim();
      if (!sa || !sb) return true;
      return sa === sb;
    };
    const sizeStrict = (a, b) => {
      const sa = String(a ?? '').trim();
      const sb = String(b ?? '').trim();
      return !!sa && !!sb && sa === sb;
    };
    if (fid) {
      const hit = savedInfos.find(si => si && si.fid && String(si.fid) === fid);
      if (hit) {
        out.saved = true; out.level = 1;
        if (wantReason) out.reason = `L1 fid=${fid} 命中「${hit.name}」`;
        return out;
      }
    }
    if (isIdentifiableIconSig(iconSig)) {
      const curFid = iconFid(iconSig);
      for (const si of savedInfos) {
        if (!si) continue;
        const savedIcon = si.iconSig || '';
        if (!isIdentifiableIconSig(savedIcon)) continue;
        if (curFid) {
          if (iconFid(savedIcon) && iconFid(savedIcon) === curFid) {
            out.saved = true; out.level = 2;
            if (wantReason) out.reason = `L2 icon fid=${curFid} 命中「${si.name}」`;
            return out;
          }
        } else {
          if (!name) continue;
          if (normalizeFileName(si.name) !== name) continue;
          if (sameIconSig(savedIcon, iconSig)) {
            out.saved = true; out.level = 2;
            if (wantReason) out.reason = `L2 同名+同 icon 命中「${si.name}」`;
            return out;
          }
        }
      }
    }
    if (name) {
      for (const si of savedInfos) {
        if (!si) continue;
        const savedName = normalizeFileName(si.name);
        if (!savedName || savedName !== name) continue;
        if (!sizeCompat(sizeStr, si.sizeStr)) continue;
        out.saved = true; out.level = 3;
        if (wantReason) out.reason = `L3 最新名命中「${si.name}」`;
        return out;
      }
    }
    if (name) {
      for (const si of savedInfos) {
        if (!si) continue;
        const arr = Array.isArray(si.formerNames) ? si.formerNames : [];
        for (const fn of arr) {
          const fnNorm = normalizeFileName(fn);
          if (!fnNorm || fnNorm !== name) continue;
          if (!sizeCompat(sizeStr, si.sizeStr)) continue;
          out.saved = true; out.level = 4;
          if (wantReason) out.reason = `L4 曾用名命中「${si.name}」曾用「${fn}」`;
          return out;
        }
      }
    }
    const pageStripped = stripMarkerBlock(rawName);
    if (pageStripped && pageStripped !== rawName) {
      for (const si of savedInfos) {
        if (!si) continue;
        if (!sizeStrict(sizeStr, si.sizeStr)) continue;
        const tryHitA = (rawCandidate) => {
          const cRaw = String(rawCandidate || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
          const cStripped = stripMarkerBlock(cRaw);
          if (!cStripped) return '';
          if (cStripped === pageStripped) return cStripped;
          if (cStripped.endsWith(' ' + pageStripped)) return cStripped;
          return '';
        };
        const hitA = tryHitA(si.name);
        if (hitA) {
          out.saved = true; out.level = 5;
          if (wantReason) out.reason = `L5a 页面剥离「${pageStripped}」命中记录「${si.name}」`;
          return out;
        }
        const arr = Array.isArray(si.formerNames) ? si.formerNames : [];
        for (const fn of arr) {
          const hitFnA = tryHitA(fn);
          if (hitFnA) {
            out.saved = true; out.level = 5;
            if (wantReason) out.reason = `L5a 页面剥离「${pageStripped}」命中曾用名「${fn}」`;
            return out;
          }
        }
      }
    }
    if (name) {
      for (const si of savedInfos) {
        if (!si) continue;
        if (!sizeStrict(sizeStr, si.sizeStr)) continue;
        const tryHitB = (rawCandidate) => {
          const cRaw = String(rawCandidate || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
          const cStripped = stripMarkerBlock(cRaw);
          if (!cStripped) return '';
          if (name === cStripped) return cStripped;
          if (name.endsWith(' ' + cStripped)) return cStripped;
          if (cStripped !== cRaw && name.endsWith(cStripped)) return cStripped;
          return '';
        };
        const hitB = tryHitB(si.name);
        if (hitB) {
          out.saved = true; out.level = 5;
          if (wantReason) out.reason = `L5b 页面「${name}」匹配记录剥离「${hitB}」`;
          return out;
        }
        const arr = Array.isArray(si.formerNames) ? si.formerNames : [];
        for (const fn of arr) {
          const hitFnB = tryHitB(fn);
          if (hitFnB) {
            out.saved = true; out.level = 5;
            if (wantReason) out.reason = `L5b 页面「${name}」匹配曾用名剥离「${hitFnB}」`;
            return out;
          }
        }
      }
    }
    if (wantReason) {
      out.reason = [
        fid ? `L1 无同 fid` : `L1 无 fid`,
        `L3 最新名未匹配`,
        `L4 曾用名未匹配`,
        `L5 [bgm]兜底未匹配`,
      ].join('；');
    }
    return out;
  }
  function isFileSaved(file, savedInfos) { return explainIsFileSaved(file, savedInfos, false).saved; }

  /* ===== 全量重转 Debug ===== */
  function truncateStr(s, n) {
    const t = String(s ?? '');
    if (t.length <= n) return t;
    return t.slice(0, n) + `…(+${t.length - n})`;
  }
  function loadFullResaveDebug() { return gmGet(GM_FULL_RESAVE_DEBUG, []) || []; }
  function clearFullResaveDebug() { gmSet(GM_FULL_RESAVE_DEBUG, []); }
  function appendFullResaveDebug(entry) {
    const arr = loadFullResaveDebug();
    arr.unshift(entry);
    if (arr.length > FULL_RESAVE_DEBUG_MAX) arr.length = FULL_RESAVE_DEBUG_MAX;
    gmSet(GM_FULL_RESAVE_DEBUG, arr);
  }
  function maybeSaveFullResaveDebug(qa, files, savedInfos, opts = {}) {
    try {
      if (!Array.isArray(files) || !files.length) return null;
      const incomplete = opts.incomplete === true;
      const expected = Number(opts.expected) > 0 ? Number(opts.expected) : null;
      const results = files.map(f => {
        const ex = explainIsFileSaved(f, savedInfos, true);
        const hasSameName = Array.isArray(savedInfos) && savedInfos.some(si =>
          si && normalizeFileName(si.name) === normalizeFileName(f.name)
        );
        return { file: f, ex, hasSameName };
      });
      const savedCount = results.filter(r => r.ex.saved).length;
      if (savedCount !== 0) return null;
      const matchedButFailed = results.filter(r => r.hasSameName);
      const noRecordEntry = results.filter(r => !r.hasSameName);
      const shareKey = normalizeShareKey(location.href);
      const recsAll = loadRecords({ consumeClear: false });
      const recordKeys = Object.keys(recsAll);
      const clearFlag = (opts.clearFlagAtStart != null)
        ? Number(opts.clearFlagAtStart) || 0
        : Number(GM_getValue(GM_CLEAR_FLAG, 0) || 0);
      const savedInfosCount = Array.isArray(savedInfos) ? savedInfos.length : 0;
      let note;
      if (incomplete) note = `扫描不完整（${files.length}/${expected || '?'}）`;
      else if (savedInfosCount === 0) note = clearFlag > 0 ? `无记录+清空请求` : '无记录';
      else if (noRecordEntry.length === files.length) note = `无同名记录`;
      else if (matchedButFailed.length === files.length) note = `有同名但匹配失败`;
      else note = `${matchedButFailed.length} 匹配失败 / ${noRecordEntry.length} 无记录`;
      appendFullResaveDebug({
        ts: Date.now(), time: new Date().toLocaleString(),
        source: opts.source || 'unknown', href: location.href, shareKey,
        shareId: extractShareId(location.href),
        totalFiles: files.length, expectedFiles: expected, incomplete,
        savedCount, savedInfosCount, recordKeys, recordKeysCount: recordKeys.length,
        clearFlag, note,
        files: results.map(r => ({
          name: r.file.name, sizeStr: r.file.sizeStr, mtime: r.file.mtime || '',
          fid: r.file.fid || '', iconSig: truncateStr(r.file.iconSig, 300),
          iconSigLen: String(r.file.iconSig || '').length,
          hasSameName: r.hasSameName, level: r.ex.level, result: r.ex.reason,
        })),
        savedInfos: (Array.isArray(savedInfos) ? savedInfos : []).map(si => ({
          name: si && si.name, sizeStr: si && si.sizeStr, mtime: (si && si.mtime) || '',
          fid: (si && si.fid) || '',
          formerNames: Array.isArray(si && si.formerNames) ? si.formerNames : [],
          iconSig: truncateStr(si && si.iconSig, 300),
          iconSigLen: String((si && si.iconSig) || '').length,
        })),
      });
      warn(`★ 全量重转 Debug 已记录：${note}`);
      return note;
    } catch (e) {
      warn('写入全量重转 Debug 失败', e);
      return null;
    }
  }

  function isFolderFile(f) {
    if (!f) return false;
    if (f.isFolder === true || f.isDir === true || f.type === 'folder' || f.kind === 'folder') return true;
    const name = String(f.name || '');
    if (name.endsWith('/')) return true;
    const sizeStr = String(f.sizeStr || '').trim();
    /* 分享页文件夹的大小列是「N项」（如 5项），文件是 1.2M / 800KB —— 与文件名无关，最可靠 */
    if (/^\d+\s*(项|个)/.test(sizeStr)) return true;
    /* 个人页兜底：文件夹没有扩展名，且大小列为空或 "-" */
    if (name && !/\.[A-Za-z0-9]{1,8}$/.test(name)) {
      if (!sizeStr || /^[-—]+$/.test(sizeStr)) return true;
    }
    const sig = String(f.iconSig || '');
    if (/folder|[-_/]dir\b|wenjianjia/i.test(sig)) return true;
    const row = f.row;
    if (!row || typeof row.querySelector !== 'function') return false;
    if (row.getAttribute('data-row-type') === 'folder' || row.getAttribute('data-is-folder') === '1') return true;
    if (row.querySelector('[class*="folder" i],[class*="Folder"]')) return true;
    for (const u of row.querySelectorAll('use')) {
      const href = u.getAttribute('xlink:href') || u.getAttribute('href') || '';
      if (/folder|[-_/]dir\b/i.test(href)) return true;
    }
    return false;
  }

  /* ===== 全表缓存 ===== */
  let _allFilesCache = null;
  const ALL_FILES_CACHE_TTL = _1m;
  function setAllFilesCache(key, files) { _allFilesCache = { key, files, ts: Date.now() }; }
  function getAllFilesCache(key) {
    if (!_allFilesCache) return null;
    if (key && _allFilesCache.key !== key) return null;
    if (Date.now() - _allFilesCache.ts > ALL_FILES_CACHE_TTL) return null;
    return _allFilesCache.files;
  }

  /* ===== 虚拟滚动 ===== */
  function getTableBody(doc = document) { return doc.querySelector('.ant-table-body'); }
  function isShareTableLoading(doc = document) {
    if (doc.querySelector('.ant-table-wrapper .ant-table-spin-holder.ant-spin-spinning')) return true;
    if (doc.querySelector('.ant-table-wrapper .table-loading-wrap')) return true;
    if (doc.querySelector('.ant-table-wrapper .ant-spin-container.ant-spin-blur')) return true;
    return false;
  }
  function isVirtualScrolling(body) {
    if (!body) return false;
    const inner = body.firstElementChild;
    if (!inner) return false;
    const innerH = inner.getBoundingClientRect().height
    || parseFloat(getComputedStyle(inner).height) || 0;
    return innerH > body.clientHeight + 50;
  }
  function getShareFileCount(doc = document) {
    try {
      const sels = ['.info-stat span', '.share-info .info-stat span'];
      for (const sel of sels) {
        for (const el of doc.querySelectorAll(sel)) {
          const t = (el.textContent || '').trim();
          const m = t.match(/共\s*(\d+)\s*个/);
          if (m) return Number(m[1]);
        }
      }
    } catch {}
    return null;
  }

  /* 分享已失效页（如「该分享已失效，不可访问」）：页面只有 ShareError 容器，
   * 没有任何表格/表头。此时调用方必须按「无文件」返回，不能去等排序表头或表格行数，
   * 否则无超时的 until() 会把子任务一直挂住，最终被父页判为 timeout。 */
  function isShareInvalidPage(doc = document) {
    try {
      const err = doc.querySelector('[class*="ShareError--content"]');
      if (!err) return false;
      const txt = String(err.textContent || '').replace(/\s+/g, '');
      if (!/分享已失效|分享链接已失效|链接已失效|分享不存在|文件已失效|文件不存在|不可访问|已过期/.test(txt)) return false;
      /* 正常分享页不会同时出现错误页容器；若表格确实还在渲染/加载，以表格为准，避免误判。
       * 失效页有时残留一个空 .ant-table-wrapper，光看容器存在会漏判，故要求有真实行或在加载。 */
      const table = doc.querySelector('.ant-table-wrapper');
      if (table && (table.querySelector('tr[data-row-key]') || isShareTableLoading(doc))) return false;
      return true;
    } catch { return false; }
  }

  /* ===== 扫描完整性状态 =====
   * 头部"共 N 个文件"是**整个分享**的口径（含文件夹本身、含各子目录里的文件），
   * 进子文件夹后数字不变，因此它只能当"上界"，不能用来判当前目录是否扫全。
   * 真正的判据是：滚动扫描是否走到了底、且没有超时（见 scanAllRowsByScroll 记录）。 */
  let _lastScan = null;
  function isLastScanComplete(maxAgeMs = 3 * _1h) {
    if (!_lastScan) return false;
    if (Date.now() - _lastScan.at > maxAgeMs) return false;
    /* 只认 UI 证据（已渲染到底部灰框），不再看"有没有超时" */
    return _lastScan.reachedBottom === true;
  }

  /* ===== "已到底"的 UI 判据 =====
   * 快照实测：初始加载无 tr.drag-bottom；分批加载中有 tr[data-row-config-type="more"]；
   * 已到底部才有 tr.drag-bottom（拖拽/粘贴灰框，虚拟滚动的最后一行）。 */
  function hasBottomDropRow(doc = document) {
    try {
      const list = doc.querySelectorAll('tr.drag-bottom');
      for (const tr of list) {
        if (!tr || !tr.isConnected) continue;
        if (tr.closest && tr.closest('.ant-table-measure-row')) continue;
        return true;
      }
      return false;
    } catch { return false; }
  }
  function hasMoreRow(doc = document) {
    try {
      return !!doc.querySelector('tr[data-row-config-type="more"], tr.recent-loading-tr');
    } catch { return false; }
  }
  function isListAtBottom(doc = document) {
    try {
      if (hasMoreRow(doc)) return false;
      return hasBottomDropRow(doc);
    } catch { return false; }
  }

  /* 扫描所有行。返回数组，调用方用 length vs expected 判断完整性。 */
  async function scanAllRowsByScroll(qa, doc = document, opts = {}) {
    const useCache = opts.useCache === true;
    const key = opts.key || null;

    const isHidden = !!doc.hidden;
    const maxMsBase = opts.maxMs || 40 * _1s;
    const maxMs = isHidden ? maxMsBase * 3 : maxMsBase;
    const sleepStep = isHidden ? 300 : 100;
    const sleepSmall = isHidden ? 250 : 150;
    const sleepFinal = isHidden ? 400 : 200;
    const sleepRestore = isHidden ? 250 : 120;
    const loadingMoreWait = (isHidden ? 4.5 : 1.5) * _1s;
    const loadingMoreCheck = isHidden ? 150 : 60;

    if (isHidden) warn(` ⚠️ 检测到后台标签页，扫描步进加大（sleep=${sleepStep}ms, maxMs=${maxMs}ms）`);

    if (useCache && key) {
      const cached = getAllFilesCache(key);
      if (cached) {
        /* 缓存只在"扫到底且未超时"时写入，可直接复用；
         * 不能用头部总数比（它是整个分享口径，进子文件夹后恒大于当前目录行数） */
        const expected0 = getShareFileCount(doc);
        if (expected0 && cached.length < expected0) {
          log(` ★ 复用缓存：${cached.length} 行（头部 ${expected0}，含文件夹本身/其它目录，属正常差额）`);
        } else {
          log(` ★ 复用缓存：${cached.length} 行`);
        }
        return cached;
      }
    }

    /* 这里刻意用"分享总数"（.info-stat）作为上界：它 ≥ 当前目录条数，
     * 不会因为低估而在 visited.size >= expected 时提前 break 掉真行 */
    const expected = getShareFileCount(doc);

    if (isShareTableLoading(doc)) {
      log(` ⏳ 检测到表格仍在初始化加载，等待...`);
      await until(() => !isShareTableLoading(doc), 150, 15 * _1s);
    }

    const body = getTableBody(doc);
    const visibleRows = qa.scanFileRows(doc);
    const needFullScan = !!(expected && visibleRows.length < expected);

    /* 空目录：渲染的是 .table-empty-wrap（"拖拽/粘贴到灰框内上传"），
     * 表体 0 行、高度 0，底部不会有拖拽灰框 —— 滚下去也只会白等到超时。 */
    if (!visibleRows.length && isEmptyListUi(qa, doc)) {
      _lastScan = { count: 0, expected, reachedBottom: true, timedOut: false, empty: true, at: Date.now() };
      if (useCache && key) setAllFilesCache(key, []);
      log(' ★ 空目录：跳过全表扫描');
      return [];
    }

    if (!body || (!isVirtualScrolling(body) && !needFullScan)) {
      /* 非虚拟滚动/无表体：可视区就是全部 */
      _lastScan = { count: visibleRows.length, expected, reachedBottom: true, timedOut: false, at: Date.now() };
      if (useCache && key) setAllFilesCache(key, visibleRows);
      return visibleRows;
    }

    if (!body) {
      warn(` ⚠️ 无 .ant-table-body 但需要全扫（可见 ${visibleRows.length}/${expected}），只能返回可见区`);
      _lastScan = { count: visibleRows.length, expected, reachedBottom: false, timedOut: false, at: Date.now() };
      if (useCache && key) setAllFilesCache(key, visibleRows);
      return visibleRows;
    }

    log(` ★ 全表扫描（可见 ${visibleRows.length} / 期望 ${expected || '?'}${isVirtualScrolling(body) ? ' / 虚拟滚动' : ''}）`);

    const hasLoadingMore = () => !!doc.querySelector(
      '.recent-loading-tr .ant-spin-spinning, tr[data-row-config-type="more"] .ant-spin-spinning'
    );

    const startTop = body.scrollTop;
    const t0 = Date.now();
    const visited = new Map();
    const seenNames = new Set();
    const harvest = () => {
      const rows = qa.scanFileRows(doc);
      let added = 0;
      for (const r of rows) {
        if (!seenNames.has(r.name)) { added++; seenNames.add(r.name); }
        visited.set(r.name, r);
      }
      return added;
    };

    body.scrollTop = 0;
    await qa.sleep(sleepSmall);
    harvest();

    let lastScrollH = body.scrollHeight;
    let lastSize = visited.size;
    let stallCount = 0;
    let reachedBottom = false;
    let geomBottom = false;    /* 几何到底（分享页没有拖拽灰框，只能靠它兜底） */
    let timedOut = false;
    const MAX_STALL_BOTTOM = 5;
    const MAX_STALL_MID = 5;

    while (Date.now() - t0 < maxMs) {
      /* 首选判据（直接看 UI）：底部灰框已渲染且无更多批次 → 已到最后一行 */
      if (isListAtBottom(doc)) {
        reachedBottom = true;
        const added0 = harvest();
        if (added0 === 0 && visited.size === lastSize) {
          if (++stallCount >= 2) break;
        } else stallCount = 0;
        lastSize = visited.size;
        await qa.sleep(sleepStep);
        continue;
      }
      const bodyH = body.clientHeight;
      const scrollH = body.scrollHeight;
      const curTop = body.scrollTop;
      const atBottom = curTop + bodyH >= scrollH - 8;
      geomBottom = atBottom;   /* 只反映"这一轮"是否到底：后续若又加载出更多行，会被覆盖回 false */
      if (atBottom) {
        if (hasMoreRow(doc) || hasLoadingMore()) {
          await qa.until(() => !hasMoreRow(doc) && !hasLoadingMore(), loadingMoreCheck, loadingMoreWait);
        } else {
          await qa.sleep(sleepStep);
        }
        const added = harvest();
        const newH = body.scrollHeight;
        if (newH > lastScrollH + 4) {
          lastScrollH = newH; lastSize = visited.size; stallCount = 0; continue;
        }
        if (added === 0 && visited.size === lastSize && !hasLoadingMore()) {
          stallCount++;
          if (stallCount >= MAX_STALL_BOTTOM) break;
        } else stallCount = 0;
        lastSize = visited.size;
        continue;
      }
      const step = Math.max(200, Math.floor(bodyH * 0.8));
      body.scrollTop = Math.min(curTop + step, scrollH);
      await qa.sleep(sleepStep);
      const added = harvest();
      if (added === 0) { stallCount++; if (stallCount >= MAX_STALL_MID) break; }
      else stallCount = 0;
      lastSize = visited.size;
      lastScrollH = body.scrollHeight;
    }

    timedOut = (Date.now() - t0) >= maxMs;

    await qa.sleep(sleepFinal);
    harvest();
    body.scrollTop = startTop;
    await qa.sleep(sleepRestore);

    const result = [...visited.values()];
    /* 收尾再核一次：
     *   个人页 → 底部拖拽灰框已渲染 = 到底（硬证据）
     *   分享页 → 没有灰框，只能用"这一轮几何到底 且 无更多批次"兜底
     * timedOut 仅记录"循环用满预算"，不参与完整性判定 */
    const uiBottom = isListAtBottom(doc);
    reachedBottom = uiBottom || (geomBottom && !hasMoreRow(doc));
    _lastScan = { count: result.length, expected, reachedBottom, timedOut, uiBottom, geomBottom, at: Date.now() };
    log(` ★ 滚动扫描：收集 ${result.length} 行（头部 ${expected || '?'}，` +
        `底部灰框=${hasBottomDropRow(doc)} 更多批次=${hasMoreRow(doc)} 几何到底=${geomBottom} 到底=${reachedBottom}` +
        `${timedOut ? '，循环用满预算' : ''}）`);

    if (useCache && key) {
      if (reachedBottom) setAllFilesCache(key, result);
      else warn(` ⚠️ 扫描未到末尾（${result.length} 行，未见底部灰框），不写缓存`);
    }
    return result;
  }

  async function scanCheckedRowsByScroll(qa, doc = document, opts = {}) {
    const cacheKey = opts.cacheKey || null;
    const body = getTableBody(doc);
    if (!body || !isVirtualScrolling(body)) {
      return qa.scanFileRows(doc).filter(f => f.checked);
    }
    const all = await scanAllRowsByScroll(qa, doc, { key: cacheKey, useCache: false });
    return all.filter(f => f.checked);
  }

  async function scrollToRowByName(qa, doc, name, opts = {}) {
    const body = getTableBody(doc);
    if (!body) return null;
    let hit = qa.scanFileRows(doc).find(f => f.name === name);
    if (hit) return hit;
    if (!isVirtualScrolling(body)) return null;
    const startTop = body.scrollTop;
    const bodyH = body.clientHeight;
    const totalH = body.scrollHeight;
    const step = Math.max(150, bodyH - 80);
    const maxMs = opts.maxMs || 6 * _1s;
    const t0 = Date.now();
    const key = opts.cacheKey || null;
    let estTop = null;
    if (key) {
      const cached = getAllFilesCache(key);
      if (cached && cached.length > 0) {
        const idx = cached.findIndex(f => f.name === name);
        if (idx >= 0) {
          const maxTop = Math.max(0, totalH - bodyH);
          const rowH = totalH / cached.length;
          estTop = Math.max(0, Math.min(maxTop, idx * rowH - bodyH / 2 + rowH / 2));
        }
      }
    }
    if (estTop != null) {
      body.scrollTop = estTop;
      await qa.sleep(120);
      hit = qa.scanFileRows(doc).find(f => f.name === name);
      if (hit) return hit;
      const lo = Math.max(0, estTop - bodyH * 2);
      const hi = Math.min(totalH - bodyH, estTop + bodyH * 2);
      for (let pos = lo; pos <= hi && Date.now() - t0 < maxMs; pos += step) {
        body.scrollTop = pos;
        await qa.sleep(80);
        hit = qa.scanFileRows(doc).find(f => f.name === name);
        if (hit) return hit;
      }
    }
    for (const dir of [-1, +1]) {
      let pos = startTop;
      while (Date.now() - t0 < maxMs) {
        pos += dir * step;
        if (pos < 0 || pos > totalH - bodyH) break;
        body.scrollTop = pos;
        await qa.sleep(80);
        hit = qa.scanFileRows(doc).find(f => f.name === name);
        if (hit) return hit;
      }
    }
    body.scrollTop = startTop;
    await qa.sleep(60);
    return null;
  }

  /* ===== 分享页置灰 + 进度 ===== */
  const SHARE_GRAY_CLASS = 'qap-grayed';
  let _shareFullCounts = null;
  function applyShareGray(qa, doc = document) {
    const files = qa.scanFileRows(doc);
    const savedInfos = getShareFileInfos(normalizeShareKey(location.href));
    let grayed = 0;
    for (const f of files) {
      if (isFileSaved(f, savedInfos)) { f.row.classList.add(SHARE_GRAY_CLASS); grayed++; }
      else f.row.classList.remove(SHARE_GRAY_CLASS);
    }
    return { grayed, total: files.length };
  }
  function setShareFullCounts(qa, num, total) {
    if (typeof num === 'number' && typeof total === 'number' && total > 0) {
      _shareFullCounts = { num, total };
      qa.showProgress(num, total, '已转存');
      qa.setProgress(`${num} / ${total}`);
    } else {
      _shareFullCounts = null;
      qa.hideProgress();
      qa.setProgress('-');
    }
  }
  function refreshShareUI(qa, doc = document) {
    if (isShareTableLoading(doc)) return;
    applyShareGray(qa, doc);
    if (_shareFullCounts) {
      qa.showProgress(_shareFullCounts.num, _shareFullCounts.total, '已转存');
      qa.setProgress(`${_shareFullCounts.num} / ${_shareFullCounts.total}`);
    }
  }
  let _sharePollingStarted = false;
  function startSharePolling(qa) {
    if (_sharePollingStarted) return;      /* 待机期间补做子任务时会二次进入，避免重复轮询 */
    _sharePollingStarted = true;
    const tick = () => { try { refreshShareUI(qa); } catch {} };
    setInterval(tick, 800);
    let moTimer = null;
    const mo = new MutationObserver(() => {
      if (moTimer) return;
      moTimer = setTimeout(() => { moTimer = null; tick(); }, 200);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    tick();
  }
  async function refreshShareFullCounts(qa, doc = document) {
    try {
      const key = currentCacheKey();
      const allFiles = (await scanAllRowsByScroll(qa, doc, { key, useCache: true }) || []).filter(f => !isFolderFile(f));
      if (!allFiles.length) {
        /* 只有文件夹/空目录：必须清掉旧进度，否则会一直显示上一次的 0 / 1 */
        setShareFullCounts(qa, 0, 0);
        log('★ 全量进度：0 / 0（目录内无文件，已排除文件夹）');
        return;
      }
      const savedInfos = healShareRecords(normalizeShareKey(location.href), allFiles);
      const savedCount = allFiles.filter(f => isFileSaved(f, savedInfos)).length;
      setShareFullCounts(qa, savedCount, allFiles.length);
      log(`★ 全量进度：${savedCount} / ${allFiles.length}`);
    } catch (e) { warn('全量进度统计失败', e); }
  }

  /* ===== 排序 ===== */
  function findTimeSortHeader(doc = document) {
    const ths = doc.querySelectorAll('th.td-file-sort');
    for (const th of ths) {
      const title = (th.querySelector('.ant-table-column-title')?.textContent || '').trim();
      if (/修改日期|修改时间/.test(title)) return th;
    }
    return null;
  }
  function getThSortState(th) {
    const el = th && th.querySelector('.table-order');
    if (!el) return 'none';
    if (el.classList.contains('order-desc')) return 'desc';
    if (el.classList.contains('order-asc')) return 'asc';
    return 'none';
  }
  async function ensureTimeDescSort(qa, doc = document) {
    /* 失效分享页没有表头且永远不会出现，直接返回；由调用方按「无文件」处理 */
    if (isShareInvalidPage(doc)) {
      log(' 分享已失效（无可转存文件），跳过排序等待');
      return { ok: false, reason: 'invalid-share' };
    }
    /* 前置型：列表页必然有"修改日期"表头，等不到只可能是还没渲染 → 一直等 */
    const th0 = await until(() => findTimeSortHeader(doc));
    if (getThSortState(th0) === 'desc') {
      log(' 排序：已是"修改日期"降序');
      return { ok: true, method: 'already' };
    }
    /* 一直点到降序为止（不设次数上限）：每次点击后等"状态真的变了"，等不到就继续等，不放弃 */
    for (let i = 0; ; i++) {
      const th = findTimeSortHeader(doc);
      if (!th) { warn(' 排序：点击过程中表头消失，跳过'); return { ok: false, reason: 'no-th-midway' }; }
      if (getThSortState(th) === 'desc') return { ok: true, method: i === 0 ? 'already' : 'clicked', tries: i };
      const before = getThSortState(th);
      const target = th.querySelector('.table-order') || th;
      try {
        if (qa && typeof qa.realClick === 'function') qa.realClick(target);
        else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      } catch { try { target.click(); } catch {} }
      const got = await until(() => {
        const cur = findTimeSortHeader(doc);
        if (!cur) return null;
        const st = getThSortState(cur);
        if (st === 'desc') return { done: true, st };
        if (st !== before) return { done: false, st };
        return null;
      });
      if (got.done) return { ok: true, method: 'clicked', tries: i + 1 };
    }
  }

  /* ===== 转存原语 ===== */
  function _isVisible(el) {
    if (!el) return false;
    try {
      if (el.classList && el.classList.contains('out-screen')) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const cs = (el.ownerDocument.defaultView || window).getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      return true;
    } catch { return false; }
  }
  /* 严格可见：自身有尺寸，并且从自身到 <html> 的祖先链上没有 display:none / visibility:hidden /
   * opacity:0，也不在 aria-hidden 容器里。
   * 为什么必须这么严：**转存失败时 DOM 里同样存在 .save-share-file-success-modal（文案就是"保存成功"）**，
   * 只是外层 .ant-modal-wrap 被置为 display:none。只看"有没有这个节点/这段文字"必然把失败判成成功。 */
  function _isStrictlyVisible(el) {
    if (!el || !el.isConnected) return false;
    try {
      if (el.classList && el.classList.contains('out-screen')) return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      const doc = el.ownerDocument || document;
      const win = doc.defaultView || window;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (n !== el && n.getAttribute && n.getAttribute('aria-hidden') === 'true') return false;
        const cs = win.getComputedStyle(n);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        if (cs.opacity !== '' && Number(cs.opacity) === 0) return false;
        if (n === doc.documentElement) break;
      }
      return true;
    } catch { return false; }
  }
  /* "保存成功"弹窗是否**真的显示着**。可能有多个实例（上次的隐藏残留 + 本次的），逐个判可见，任一可见即真。 */
  function isSuccessModalPresent(doc = document) {
    try {
      for (const m of doc.querySelectorAll('.save-share-file-success-modal')) {
        if (_isStrictlyVisible(m)) return true;
      }
    } catch {}
    return false;
  }
  /* 更宽的成功信号：Quark 有时不用 .save-share-file-success-modal，而是 ant-message toast /
   * swal2 弹窗，只说"保存成功"。只认 success-modal 会把它判成 unknown → 误判失败。
   * 同样必须严格可见：隐藏容器里的旧文案不能算数。 */
  function isSaveSuccessUiVisible(doc = document) {
    try {
      if (isSuccessModalPresent(doc)) return true;
      const sels = ['.ant-message-notice', '.ant-notification-notice', '.swal2-popup', '.ant-modal', '[role="dialog"]'];
      for (const sel of sels) {
        for (const el of doc.querySelectorAll(sel)) {
          if (!_isStrictlyVisible(el)) continue;
          const t = (el.textContent || '').replace(/\s+/g, '');
          if (/保存成功|转存成功|已保存到|保存到网盘成功|文件已保存/.test(t)) return true;
        }
      }
    } catch {}
    return false;
  }
  /* 视口中心最上层的元素是不是 iframe（= 有全屏/居中 iframe 真的盖在页面上） */
  function isIframeCovering(doc = document) {
    try {
      const w = doc.documentElement.clientWidth;
      const h = doc.documentElement.clientHeight;
      const top = doc.elementFromPoint(Math.floor(w / 2), Math.floor(h / 2));
      if (!top) return false;
      return top.tagName === 'IFRAME' || !!(top.closest && top.closest('iframe'));
    } catch { return false; }
  }

  function scanIframeErrors(doc = document) {
    let text = '';
    const winW = doc.documentElement.clientWidth;
    const winH = doc.documentElement.clientHeight;
    for (const f of doc.querySelectorAll('iframe')) {
      let idoc = null;
      try { idoc = f.contentDocument; } catch {}
      if (idoc && idoc.body) {
        try {
          let hit = false;
          for (const sel of ['.ant-message-notice', '.ant-notification-notice', '.swal2-popup',
            '[role="alert"]', '[role="dialog"]', '[class*="toast"]', '[class*="error"]', '[class*="message"]']) {
            for (const el of idoc.querySelectorAll(sel)) {
              const t = (el.textContent || '').trim();
              if (t) { text += ' ' + t; hit = true; }
            }
          }
          if (!hit) {
            const bodyText = (idoc.body.innerText || '').trim();
            if (bodyText) text += ' ' + bodyText.slice(0, 800);
          }
        } catch {}
        continue;
      }
      /* 跨域 iframe（收银台）：只能靠"是否真的盖住页面"判断。
       * 注意 QKVIP_* 收银台 iframe 常驻 DOM（100%×100%、z-index:999），关闭后依然存在，
       * 只按尺寸判断会把它当成"空间不足"，从而让之后每次保存都误判失败 */
      try {
        const cs = (f.ownerDocument.defaultView || window).getComputedStyle(f);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        if (cs.pointerEvents === 'none') continue;
        const r = f.getBoundingClientRect();
        const w = r.width || parseFloat(cs.width) || 0;
        const h = r.height || parseFloat(cs.height) || 0;
        if (!(w >= winW * 0.9 && h >= winH * 0.9)) continue;
        const z = parseInt(cs.zIndex, 10);
        if (isNaN(z) || z < 0) continue;
        /* 决定性判据：视口中心命中的就是它（说明它在最上层），否则只是留在 DOM 里的残留 */
        let top = null;
        try { top = doc.elementFromPoint(Math.floor(winW / 2), Math.floor(winH / 2)); } catch {}
        const covered = !!top && (top === f || (f.contains && f.contains(top)));
        if (!covered) continue;
        text += ' 空间不足 扩容';
      } catch {}
    }
    return text;
  }
  function findSaveButton(doc = document) {
    const sels = ['.share-save', 'button[class*="share-save"]', '.save-btn', 'button[class*="save"]'];
    for (const sel of sels) {
      try {
        for (const el of doc.querySelectorAll(sel)) {
          const text = (el.textContent || '').trim();
          if (/保存到.*网盘/.test(text) || /保存/.test(text)) return el;
        }
      } catch {}
    }
    try {
      for (const el of doc.querySelectorAll('button')) {
        const text = (el.textContent || '').trim();
        if (text === '保存到网盘' || text === '保存到我的网盘' || text === '保存到夸克网盘') return el;
      }
    } catch {}
    return null;
  }
  /* 前置型等待：保存弹窗已经打开，就必然有可用的"保存到网盘"按钮。
   * 等不到只可能是还没渲染完 → 一直等，不做兜底（兜底会把"没准备好"当成"没这个按钮"）。 */
  async function waitSaveButtonReady(qa, doc = document) {
    const btn = await until(() => {
      const b = findSaveButton(doc);
      if (!b) return null;
      if (b.disabled) return null;
      if (b.classList.contains('ant-btn-loading')) return null;
      if (b.querySelector('.anticon-loading')) return null;
      return b;
    });
    return !!btn;
  }
  function clickSaveButton(qa, doc = document) {
    const btn = findSaveButton(doc);
    if (!btn) throw new Error('未找到"保存到网盘"按钮');
    qa.realClick(btn);
    return true;
  }
  function ensurePackDirUnchecked(qa, doc = document) {
    const cb = doc.querySelector('.pack-check input.ant-checkbox-input')
    || doc.querySelector('.share-pack-dir-tips input.ant-checkbox-input');
    if (!cb) return true;
    if (!cb.checked) return true;
    const label = cb.closest('label') || cb;
    try {
      if (qa && typeof qa.realClick === 'function') qa.realClick(label);
      else label.click();
    } catch { try { cb.click(); } catch {} }
    return !cb.checked;
  }
  function findVisibleModal(doc = document) {
    const sels = ['.ant-modal:not(.ant-modal-hidden)', '.save-share-file-modal',
      '[class*="save-share"][class*="modal"]', '[class*="saveShare"][class*="modal"]', '[role="dialog"]'];
    for (const sel of sels) {
      try { for (const el of doc.querySelectorAll(sel)) if (_isVisible(el)) return el; } catch {}
    }
    return null;
  }
  function findSaveDialog(doc = document) {
    const sels = ['.ant-modal:not(.ant-modal-hidden)', '.save-share-file-modal',
      '[class*="save-share"][class*="modal"]', '[class*="saveShare"][class*="modal"]', '[role="dialog"]'];
    for (const sel of sels) {
      try {
        for (const el of doc.querySelectorAll(sel)) {
          if (!_isVisible(el)) continue;
          const cbs = el.querySelectorAll('input[type="checkbox"], input.ant-checkbox-input');
          if (cbs.length) return el;
        }
      } catch {}
    }
    return null;
  }
  async function clickConfirmInDialog(qa, doc = document, timeout = 6 * _1s) {
    const scope = findSaveDialog(doc) || findVisibleModal(doc) || doc;
    const texts = ['保存到此处', '确定保存', '确认保存', '确定', '确认'];
    const ok = await until(() => {
      for (const t of texts) {
        for (const el of scope.querySelectorAll('button')) {
          const txt = (el.textContent || '').trim();
          if (txt === t && _isVisible(el)) { qa.realClick(el); return true; }
        }
      }
      return false;
    });
    if (!ok) {
      const btns = [...scope.querySelectorAll('button')].map(b => (b.textContent || '').trim()).filter(Boolean);
      warn('clickConfirmInDialog 未找到确认按钮，scope 内按钮：', btns);
    }
    return !!ok;
  }
  function closeDialog(qa, doc = document) {
    const sels = ['.save-share-file-success-modal .ant-modal-close', '.ant-modal-close',
      '.swal2-close', '[class*="modal-close"]'];
    for (const sel of sels) {
      try {
        for (const el of doc.querySelectorAll(sel)) {
          if (el.isConnected) { qa.realClick(el); return true; }
        }
      } catch {}
    }
    return false;
  }
  const P = {
    space: [/空间不足/, /容量不足/, /存储空间.*不足/, /剩余空间.*不足/, /空间.*已满/,
      /请先扩容/, /配额.*不足/, /空间.*不够/, /无法保存.*空间/, /保存.*空间不足/],
    over: [/已超过.*(每日|当天|今日).*(转存|保存)/, /(每日|当天|今日).*(转存|保存).*(次数|上限|限额)/, /转存次数.*已达/],
    fail: [/保存失败/, /转存失败/, /分享链接.*失效/, /链接已失效/, /分享已失效/, /文件.*不存在/],
    ok: [/保存成功/, /已保存/, /转存成功/, /已添加.*网盘/, /已存入/],
  };
  function classify(text) {
    if (!text) return 'unknown';
    for (const p of P.space) if (p.test(text)) return 'space';
    for (const p of P.over) if (p.test(text)) return 'over_limit';
    for (const p of P.fail) if (p.test(text)) return 'fail';
    for (const p of P.ok) if (p.test(text)) return 'success';
    return 'unknown';
  }
  function detectResultQuick(doc = document) {
    let text = '';
    try {
      for (const sel of ['.swal2-popup', '.ant-message-notice', '.ant-notification-notice']) {
        for (const el of doc.querySelectorAll(sel)) if (_isVisible(el)) text += ' ' + (el.textContent || '');
      }
    } catch {}
    text += ' ' + scanIframeErrors(doc);
    const k = classify(text);
    if (k === 'space' || k === 'over_limit' || k === 'fail') return k;
    return null;
  }
  async function waitResult(qa, doc = document, timeout = 8 * _1s) {
    const r = await untilMaybe(() => {
      let text = '';
      try {
        for (const sel of ['.swal2-popup', '.ant-message-notice', '.ant-notification-notice']) {
          for (const el of doc.querySelectorAll(sel)) if (_isVisible(el)) text += ' ' + (el.textContent || '');
        }
      } catch {}
      text += ' ' + scanIframeErrors(doc);
      const k = classify(text);
      if (k === 'space' || k === 'over_limit' || k === 'fail') return k;
      if (isSaveSuccessUiVisible(doc)) return 'success';
      return null;
    }, timeout);
    log('[桥接] waitResult 判定:', r || 'unknown');
    return r || 'unknown';
  }
  async function waitAllModalsGone(qa, doc, timeout = 2 * _1s) {
    const anyVisible = () => {
      const sel = '.ant-modal-wrap, .ant-modal-mask, .swal2-container, .save-share-file-success-modal';
      for (const el of doc.querySelectorAll(sel)) {
        if (!el.isConnected) continue;
        const cs = el.ownerDocument.defaultView.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
      }
      return false;
    };
    await until(() => !anyVisible(), 50, timeout);
  }
  async function clickSaveOnce(qa, doc = document) {
    for (let i = 0; i < 4; i++) {
      if (!isSuccessModalPresent(doc)) break;
      try { closeDialog(qa, doc); } catch {}
      const gone = await untilMaybe(() => !isSuccessModalPresent(doc), _1s * 2);
      if (gone) break;
      const m = doc.querySelector('.save-share-file-success-modal');
      try { m && m.parentNode && m.parentNode.removeChild(m); } catch {}
      await sleep(150, true);
    }
    await waitAllModalsGone(qa, doc, 3 * _1s);
    await sleep(150, true);
    log(' → 等保存按钮就绪');
    const ready = await waitSaveButtonReady(qa, doc);
    if (!ready) { warn(' ⚠️ 保存按钮未就绪'); return 'fail'; }
    log(' → 点击保存按钮');
    try { clickSaveButton(qa, doc); } catch (e) {
      warn(' ⚠️ clickSaveButton 失败：', e);
      return 'fail';
    }
    /* 这里是"等三种结果信号之一"的探测：12s 内都没有 → unknown（不是无限等待）。
     * 用 untilMaybe，否则弹窗既没成功框也没对话框时会永远卡住、子任务不写结果也不关页。 */
    const outcome = await untilMaybe(() => {
      const err = detectResultQuick(doc);
      if (err) return { type: 'error', kind: err };
      if (isSaveSuccessUiVisible(doc)) return { type: 'success' };
      const dlg = findSaveDialog(doc);
      if (dlg) return { type: 'dialog' };
      return null;
    }, 12 * _1s);
    if (!outcome) { warn(' ⚠️ 12s 内无任何结果信号'); return 'unknown'; }
    if (outcome.type === 'success') {
      /* "保存成功"弹窗可能先于真实结果出现（实测存在"保存成功弹窗 + 容量不足收银台"并存的状态），
       * 所以再观察一小段：若收银台真的盖到页面上，就把这次判定为失败 */
      const late = await untilMaybe(() => {
        const k = detectResultQuick(doc);
        return k ? k : null;
      }, _1s * 2);
      if (late) {
        warn(` ⚠️ 成功弹窗后又出现失败信号：${late}，按失败处理`);
        try { closeDialog(qa, doc); } catch {}
        return late;
      }
      log(' → 保存成功');
      try { closeDialog(qa, doc); } catch {}
      return 'success';
    }
    if (outcome.type === 'error') {
      log(` → 直接收到错误：${outcome.kind}`);
      try { closeDialog(qa, doc); } catch {}
      return outcome.kind;
    }
    log(' → 保存对话框已出现');
    const clicked = await clickConfirmInDialog(qa, doc);
    if (!clicked) warn(' ⚠️ 未点到确认按钮');
    const result = await waitResult(qa, doc, 8 * _1s);
    try { closeDialog(qa, doc); } catch {}
    return result;
  }

  /* ===== 行 checkbox ===== */
  function getRowCheckbox(row) {
    return row.querySelector('input.ant-checkbox-input, input[type="checkbox"]');
  }
  async function setRowCheckbox(qa, row, desired) {
    const isDesired = () => {
      const c = getRowCheckbox(row);
      return c && !!c.checked === !!desired ? c : null;
    };
    let cb = getRowCheckbox(row);
    if (!cb) return { ok: false, method: 'no-checkbox' };
    if (!!cb.checked === !!desired) return { ok: true, method: 'already' };
    try { cb.click(); } catch {}
    if (await untilMaybe(isDesired, 500)) return { ok: true, method: 'native-click' };
    cb = getRowCheckbox(row);
    if (cb) {
      try {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked').set;
        setter.call(cb, desired);
        cb.dispatchEvent(new Event('input', { bubbles: true }));
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      } catch {}
      if (await untilMaybe(isDesired, 500)) return { ok: true, method: 'react-setter' };
    }
    cb = getRowCheckbox(row);
    if (cb) {
      const label = cb.closest('label') || row.querySelector('label.ant-checkbox-wrapper');
      if (label) qa.realClick(label);
      if (await untilMaybe(isDesired, 500)) return { ok: true, method: 'label-click' };
    }
    /* 三种方式都点过仍未生效：只可能是 React 还没跟上 → 一直等（勾选是后续步骤的硬前置） */
    await until(isDesired);
    return { ok: true, method: 'slow' };
  }

  /* ===== 表头全选 ===== */
  function getHeaderCheckbox(doc = document) {
    return doc.querySelector('th.ant-table-selection-column input.ant-checkbox-input')
    || doc.querySelector('.ant-table-selection-column input.ant-checkbox-input');
  }
  function isCheckboxIndeterminate(cb) {
    if (!cb) return false;
    const wrap = cb.closest('.ant-checkbox')
    || (cb.closest('label') && cb.closest('label').querySelector('.ant-checkbox'));
    if (wrap && wrap.classList.contains('ant-checkbox-indeterminate')) return true;
    if (cb.indeterminate === true) return true;
    return false;
  }
  function getHeaderCheckState(doc = document) {
    const cb = getHeaderCheckbox(doc);
    if (!cb) return 'none-cb';
    if (isCheckboxIndeterminate(cb)) return 'partial';
    return cb.checked ? 'all' : 'none';
  }
  async function setHeaderCheckbox(qa, doc, desired, perTry = 400) {
    const isDesired = () => {
      const i = getHeaderCheckbox(doc);
      if (!i) return false;
      if (isCheckboxIndeterminate(i)) return false;
      return !!i.checked === !!desired;
    };
    if (!getHeaderCheckbox(doc)) return { ok: false, reason: 'no-header-cb' };
    if (isDesired()) return { ok: true, method: 'already' };
    for (let attempt = 0; attempt < 4; attempt++) {
      const cb = getHeaderCheckbox(doc);
      if (!cb) return { ok: false, reason: 'header-cb-gone' };
      const label = cb.closest('label') || cb;
      try {
        if (qa && typeof qa.realClick === 'function') qa.realClick(label);
        else label.click();
      } catch { try { cb.click(); } catch {} }
      if (await untilMaybe(isDesired, perTry)) {
        return { ok: true, method: 'header-click', tries: attempt + 1 };
      }
    }
    /* 4 轮点完仍没变：只可能是响应慢 → 一直等（全选框状态是后续步骤的硬前置） */
    await until(isDesired);
    return { ok: true, method: 'header-click-slow', tries: 5 };
  }
  async function clearAllViaHeader(qa, doc = document) {
    if (getHeaderCheckState(doc) === 'none') return { ok: true, tries: 0 };
    for (let i = 0; i < 3; i++) {
      const st = getHeaderCheckState(doc);
      if (st === 'none-cb') return { ok: false, reason: 'no-header-cb' };
      const r = await setHeaderCheckbox(qa, doc, false);
      if (!r.ok) return { ok: false, reason: r.reason || 'header-click-failed' };
      await sleep(80, true);
      if (getHeaderCheckState(doc) === 'none') return { ok: true, tries: i + 1 };
    }
    return { ok: getHeaderCheckState(doc) === 'none', reason: 'not-cleared' };
  }

  /* ===== 改名 ===== */
  const RENAME_CONFIRM_TEXTS = ['确定', '确认', '保存', '完成', '确 定'];
  function isRenamePanel(el) {
    try {
      return !!(el && el.closest && (el.closest('#quark-auto-panel') || el.closest('#quark-share-progress')));
    } catch { return false; }
  }
  function findListRowByName(qa, name, doc = document) {
    const want = getComparableFileName(name);
    if (!want) return null;
    const files = qa.scanFileRows(doc) || [];
    return files.find(f => getComparableFileName(f.name) === want) || null;
  }
  function findRowByExactName(qa, name, doc = document) {
    const want = String(name ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!want) return null;
    const files = qa.scanFileRows(doc) || [];
    return files.find(f => String(f.name ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() === want) || null;
  }
  function getNameElInRow(row) {
    if (!row || typeof row.querySelector !== 'function') return null;
    return row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]') || row;
  }
  function getNameCellOnly(row) {
    if (!row || typeof row.querySelector !== 'function') return null;
    return row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
  }
  function getSelectedFids(doc = document) {
    return [...doc.querySelectorAll('tr.ant-table-row-selected')]
    .map(r => r.getAttribute('data-row-key') || '').filter(Boolean);
  }
  function findRowByFid(fid, doc = document) {
    if (!fid) return null;
    return doc.querySelector(`tr.ant-table-row[data-row-key="${fid}"]`);
  }
  async function resetSelectionToRow(qa, file, doc = document) {
    if (!file || !file.fid) return { ok: false, reason: 'no-fid' };
    for (let attempt = 0; attempt < 3; attempt++) {
      await until(() => !isShareTableLoading(doc), 150, 5 * _1s);
      const cleared = await clearAllViaHeader(qa, doc);
      if (!cleared.ok || getHeaderCheckState(doc) !== 'none') {
        try { await qa.clearAllSelection(); } catch {}
        await until(() => getHeaderCheckState(doc) === 'none', 100, 2 * _1s);
        if (getHeaderCheckState(doc) !== 'none') {
          if (attempt < 2) { await sleep(500, true); continue; }
          return { ok: false, reason: `clear-incomplete(${getHeaderCheckState(doc)})` };
        }
      }
      const noSel = await until(() => getSelectedFids(doc).length === 0);
      if (!noSel) {
        /* 表头清不掉时逐行取消残留勾选。残留的上一行就是"改错文件"的另一大来源 */
        for (const r of [...doc.querySelectorAll('tr.ant-table-row-selected')]) {
          try {
            const lbl = r.querySelector('label.ant-checkbox-wrapper');
            if (lbl) qa.realClick(lbl);
            else { const cb = r.querySelector('input.ant-checkbox-input'); if (cb) cb.click(); }
          } catch {}
        }
        await until(() => getSelectedFids(doc).length === 0);
      }
      if (!noSel) {
        const n = getSelectedFids(doc).length;
        if (attempt < 2) { await sleep(500, true); continue; }
        return { ok: false, reason: `residual-selection(${n})` };
      }
      let row = (file.row && file.row.isConnected) ? file.row : findRowByFid(file.fid, doc);
      if (!row) {
        try {
          const found = await scrollToRowByName(qa, doc, file.name, { cacheKey: currentCacheKey(), maxMs: 3 * _1s });
          if (found) { row = found.row; file.row = found.row; }
        } catch {}
      }
      if (!row) {
        if (attempt < 2) { await sleep(500, true); continue; }
        return { ok: false, reason: 'row-gone' };
      }
      const isSel = () => {
        const cur = findRowByFid(file.fid, doc) || row;
        const input = cur && cur.querySelector('input.ant-checkbox-input');
        return !!(cur && (cur.classList.contains('ant-table-row-selected') || (input && input.checked)));
      };
      if (!isSel()) {
        const lbl = row.querySelector('label.ant-checkbox-wrapper');
        if (lbl) { try { qa.realClick(lbl); } catch {} }
        else { try { const cb = row.querySelector('input.ant-checkbox-input'); if (cb) cb.click(); } catch {} }
        await until(isSel, 100, 2 * _1s);
      }
      await until(() => getSelectedFids(doc).length > 0, 100, _1s);
      const state = getHeaderCheckState(doc);
      const fids = getSelectedFids(doc);
      if (fids.length !== 1 || fids[0] !== file.fid) {
        if (attempt < 2) { await sleep(500, true); continue; }
        return { ok: false, reason: `${state}/${fids.length}` };
      }
      if (state === 'all') {
        const rows = qa.scanFileRows(doc) || [];
        const body = getTableBody(doc);
        const virtual = body && isVirtualScrolling(body);
        if (virtual || rows.length !== 1) {
          if (attempt < 2) { await sleep(500, true); continue; }
          return { ok: false, reason: `head-all-not-single(${rows.length}${virtual ? ',virtual' : ''})` };
        }
      }
      return { ok: true };
    }
    return { ok: false, reason: 'max-attempts' };
  }
  function findToolbarRenameButton(doc = document) {
    const els = [...doc.querySelectorAll(
      '.btn-group button, .btn-group [role="button"], .btn-group span, .btn-group a, .section-header button.btn-file'
    )];
    for (const el of els) {
      if (el.closest && el.closest('.btn-main')) continue;
      if (isRenamePanel(el)) continue;
      const txt = (el.textContent || '').replace(/\s+/g, '').trim();
      if (!/^(重命名|重新命名|改名)$/.test(txt)) continue;
      const clickable = (el.closest && el.closest('button, [role="button"], a')) || el;
      if (clickable.closest && clickable.closest('.btn-main')) continue;
      return clickable;
    }
    return null;
  }
  function findNewRenameModal(beforeSet, originalName, doc = document) {
    const want = getComparableFileName(originalName);
    const modals = [...doc.querySelectorAll('.ant-modal, [role="dialog"], .ant-drawer-content')];
    for (const m of modals) {
      if (beforeSet.has(m) || !_isVisible(m)) continue;
      const inputs = [...m.querySelectorAll('input')].filter(i => i.isConnected && _isVisible(i) && !isRenamePanel(i));
      if (!inputs.length) continue;
      const valMatch = inputs.some(i => {
        const v = String(i.value ?? '');
        return !!v && (v === originalName || getComparableFileName(v) === want);
      });
      if (valMatch) return m;
      const txt = (m.textContent || '').replace(/\s+/g, '');
      if (/重命名|重新命名|修改名称/.test(txt)) return m;
    }
    return null;
  }
  async function dismissStrayModals(qa, beforeSet, doc = document) {
    try {
      const stray = [...doc.querySelectorAll('.ant-modal, [role="dialog"], .ant-drawer-content, .ant-dropdown')]
      .filter(el => !beforeSet.has(el) && _isVisible(el));
      for (const el of stray) {
        const close = el.querySelector('.ant-modal-close, .ant-drawer-close');
        if (close) { try { qa.realClick(close); } catch {} }
      }
      if (stray.length) {
        await until(() => !stray.some(el => _isVisible(el)), 150, 2 * _1s);
        if (stray.some(el => _isVisible(el))) { try { pressKeyOn(doc.body, 'Escape'); } catch {} }
        await sleep(150, true);
      }
    } catch {}
  }
  /* 关闭残留的行内改名框 / 弹窗。
   * 上一轮改名若没提交干净，残留的编辑框会让本轮打开的是"上一个文件"的编辑器
   * —— 这正是"把上一个改名条目当成这一个"的根因之一。 */
  async function closeStrayRenameEditors(qa, doc = document) {
    let closedAny = false;
    try {
      const inline = [...doc.querySelectorAll('input.input-edit, input.ant-input.input-edit, .filename input.ant-input')]
      .filter(i => !isRenamePanel(i) && i.isConnected && _isVisible(i));
      for (const i of inline) {
        try { pressKeyOn(i, 'Escape'); } catch {}
        try { i.blur(); } catch {}
      }
      if (inline.length) {
        closedAny = true;
        await until(() => !inline.some(i => i.isConnected && _isVisible(i)), 120, _1s * 2);
        log(` 🧹 清理了 ${inline.length} 个残留的行内改名框`);
      }
    } catch {}
    try {
      const stray = [...doc.querySelectorAll('.ant-modal, [role="dialog"], .ant-drawer-content')]
      .filter(el => !isRenamePanel(el) && el.isConnected && _isVisible(el));
      for (const el of stray) {
        const close = el.querySelector('.ant-modal-close, .ant-drawer-close');
        if (close) { try { qa.realClick(close); } catch {} }
      }
      if (stray.length) {
        closedAny = true;
        await until(() => !stray.some(el => el.isConnected && _isVisible(el)), 150, 2 * _1s);
        if (stray.some(el => el.isConnected && _isVisible(el))) { try { pressKeyOn(doc.body, 'Escape'); } catch {} }
        await sleep(150, true);
        log(` 🧹 清理了 ${stray.length} 个残留弹窗`);
      }
    } catch {}
    return closedAny;
  }

  /* 改名弹窗里的值可能不带扩展名（或空格/大小写有差异），这里做宽松比对。
   * 只剥离"已知扩展名"，避免把 "Show.S02E05" 这类带点的名字误砍掉一段 */
  const KNOWN_EXT_RE = /\.(mp4|mkv|avi|mov|flv|wmv|webm|m4v|m2ts|ts|rmvb|rm|mpg|mpeg|ogm|strm|iso|ass|ssa|srt|sub|idx|zip|rar|7z|tar|gz|pdf|txt)$/i;
  function stripKnownExt(s) {
    let v = String(s ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
    const m = v.match(KNOWN_EXT_RE);
    if (m) v = v.slice(0, v.length - m[0].length);
    return getComparableFileName(v.trim());
  }
  function sameNameIgnoreExt(a, b) {
    const x = stripKnownExt(a), y = stripKnownExt(b);
    return !!x && x === y;
  }

  /* 改名提交失败时，把弹窗里的报错文字抓出来（重名 / 非法字符 / 超长…） */
  function readRenameErrorText(scope, doc = document) {
    const seen = [];
    const push = t => {
      const s = String(t ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
      if (s && s.length <= 60 && !seen.includes(s)) seen.push(s);
    };
    const roots = [];
    try { if (scope && scope.isConnected) roots.push(scope); } catch {}
    try { if (doc && doc.body) roots.push(doc.body); } catch {}
    const sels = [
      '.ant-form-item-explain-error', '.ant-message-error', '.ant-message-notice-content',
      '.ant-alert-error', '.ant-typography-danger', '.error-msg', '.ant-modal-body',
    ];
    const keys = ['已存在', '重名', '重复', '不能为空', '不能超过', '非法', '不支持', '失败', '错误', '无效'];
    for (const root of roots) {
      for (const sel of sels) {
        let els = [];
        try { els = [...root.querySelectorAll(sel)]; } catch { continue; }
        for (const el of els) {
          try {
            if (!_isVisible(el)) continue;
            if (el.closest && el.closest('#quark-auto-panel, #quark-share-progress')) continue;
            const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (keys.some(k => t.includes(k))) push(t);
          } catch {}
        }
      }
    }
    return seen.length ? seen[0] : '';
  }

  async function openRenameViaToolbar(qa, file, originalName, doc = document) {
    if (!file || !file.fid) return null;
    const sel = await resetSelectionToRow(qa, file, doc);
    if (!sel.ok) {
      warn(` ⚠️ 改名：单选复核未通过（${sel.reason}）→ 不点顶栏「重命名」`);
      return null;
    }
    const btn = findToolbarRenameButton(doc);
    if (!btn) { log('   ↳ 顶栏没有「重命名」按钮'); return null; }
    if (btn.disabled || btn.getAttribute('aria-disabled') === 'true' || btn.classList.contains('ant-btn-disabled')) {
      warn(' ⚠️ 改名：顶栏「重命名」按钮禁用，跳过');
      return null;
    }
    const STRAY_SEL = '.ant-modal, [role="dialog"], .ant-drawer-content, .ant-dropdown';
    const before = new Set([...doc.querySelectorAll(STRAY_SEL)]);
    log(` → 改名：点击顶栏「重命名」（已确认仅勾选 1 行）`);
    try { qa.realClick(btn); } catch (e) { warn(' ⚠️ 改名：点击异常', e); return null; }
    const t0 = Date.now();
    while (Date.now() - t0 < _1s * 2) {
      const inline = findInlineRenameInput(originalName, doc);
      if (inline) { log(' ✓ 顶栏「重命名」进入行内编辑'); return inline; }
      const dlg = findNewRenameModal(before, originalName, doc);
      if (dlg) return dlg;
      await sleep(150, true);
    }
    warn(' ⚠️ 改名：点了顶栏「重命名」但没等到弹窗/编辑框');
    await dismissStrayModals(qa, before, doc);
    return null;
  }
  /* fid 是唯一权威：按名字重新找行可能命中"上一个改名条目"（同名/排序变化） */
  async function openRenameDialog(qa, row, nameCell, originalName, doc = document, fid = '') {
    let rowFid = String(fid || '').trim();
    if (rowFid) {
      const byFid = findRowByFid(rowFid, doc);
      if (byFid && byFid.isConnected) {
        if (row !== byFid) log(`   ↳ 改名：按 fid 定位行（${rowFid}）`);
        row = byFid;
        nameCell = getNameElInRow(row);
      }
    }
    if (!row || !row.isConnected) {
      const fresh = findListRowByName(qa, originalName, doc);
      row = fresh && fresh.row;
      if (!nameCell || !nameCell.isConnected) nameCell = getNameElInRow(row);
    }
    if (!row || !row.isConnected) { warn(` ⚠️ 改名：找不到该行 —— ${originalName}`); return null; }
    if (!rowFid && row.getAttribute) rowFid = String(row.getAttribute('data-row-key') || '');

    let file = rowFid ? { fid: rowFid, row, name: originalName } : null;
    if (!file || !file.fid) file = findListRowByName(qa, originalName, doc);
    if (!file || !file.fid) {
      warn(` ⚠️ 改名：找不到带 fid 的行 —— ${originalName}`);
      return null;
    }

    /* 防错行：fid 行的真实名与计划名不一致时，以 fid 行的真实名为准并告警
     * （绝不反过来按名字去匹配别的行，那正是"用成上一个条目"的来源） */
    if (rowFid) {
      const rowName = readRowRealName(rowFid, doc);
      if (rowName && getComparableFileName(rowName) !== getComparableFileName(originalName)) {
        warn(` ⚠️ 改名：fid ${rowFid} 的行名是「${rowName}」，与计划名「${originalName}」不一致 —— 以行内真实名为准`);
        file = { fid: rowFid, row, name: rowName };
        originalName = rowName;
      }
    }
    return await openRenameViaToolbar(qa, file, file.name || originalName, doc);
  }
  function findInlineRenameInput(originalName = '', doc = document) {
    const want = getComparableFileName(originalName);
    const inputs = [...doc.querySelectorAll('input.input-edit, input.ant-input.input-edit, .filename input.ant-input')]
    .filter(i => !isRenamePanel(i) && i.isConnected && _isVisible(i));
    if (!inputs.length) return null;
    if (!originalName) return inputs[0];
    const exact = inputs.find(i => String(i.value ?? '') === originalName);
    if (exact) return exact;
    return inputs.find(i => getComparableFileName(i.value) === want)
        || inputs.find(i => sameNameIgnoreExt(i.value, originalName)) || null;
  }
  function isEditorOpen(input) {
    return !!(input && input.isConnected && _isVisible(input));
  }
  function pressKeyOn(el, key) {
    const win = (el && el.ownerDocument ? el.ownerDocument.defaultView : window) || window;
    const code = { Enter: 13, Escape: 27, F2: 113 }[key] || 0;
    const base = { key, code: key, bubbles: true, cancelable: true, view: win };
    const fire = type => {
      let ev = null;
      try { ev = new win.KeyboardEvent(type, base); } catch { return; }
      try {
        Object.defineProperty(ev, 'keyCode', { get: () => code });
        Object.defineProperty(ev, 'which', { get: () => code });
      } catch {}
      try { el.dispatchEvent(ev); } catch {}
    };
    fire('keydown'); fire('keypress'); fire('keyup');
  }
  function readRowRealName(fid, doc = document) {
    if (!fid) return '';
    const row = findRowByFid(fid, doc);
    if (!row) return '';
    const cell = row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]') || row;
    return String((cell.getAttribute && cell.getAttribute('title')) || cell.textContent || '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  }
  function normExactName(s) {
    return String(s ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
  }

  /* 查找完整名。返回 {found, hit, timedOut}：
   *   found=true      → 命中
   *   found=false timedOut=false → 完整扫描确认不存在
   *   found=false timedOut=true  → 扫描未完成，不能判定"不存在" */
  async function findExactNameAnywhere(qa, name, doc = document, maxMs = 4 * _1s) {
    const want = normExactName(name);
    if (!want) return { found: false, hit: null, timedOut: false };
    const visible = (qa.scanFileRows(doc) || []).find(f => normExactName(f.name) === want);
    if (visible) return { found: true, hit: visible, timedOut: false };

    const expected = getShareFileCount(doc);
    try {
      const all = await scanAllRowsByScroll(qa, doc, { key: currentCacheKey(), useCache: false, maxMs }) || [];
      const hit = all.find(f => normExactName(f.name) === want);
      if (hit) return { found: true, hit, timedOut: false };
      /* 全表扫描结果长度 < expected → 扫描不完整，不能下结论 */
      if (expected && all.length < expected) {
        return { found: false, hit: null, timedOut: true };
      }
      return { found: false, hit: null, timedOut: false };
    } catch {
      return { found: false, hit: null, timedOut: true };
    }
  }

  /* 确认改名生效。返回 {ok, method, reason}：
   *   ok=true   → 可见区稳定或全表确认到新名
   *   ok=false  → 明确失败（旧名仍在 / 超时未能确认）
   *   reason    → 'visible-stable' | 'full-scan-stable' | 'timeout-hit'
   *             | 'old-still-exists' | 'scan-incomplete' | 'not-found' */
  async function confirmRenamedInList(qa, opts = {}) {
    const doc = opts.doc || document;
    const fid = opts.fid || '';
    const oldName = normExactName(opts.oldName);
    const newName = normExactName(opts.newName);
    const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 45 * _1s;
    const stableMs = 2 * _1s;
    const deadline = Date.now() + budgetMs;
    let stableSince = 0;
    let lastFull = 0;
    let lastFullResult = { found: false, hit: null, timedOut: true };
    let lastLog = 0;
    let scrolled = false;
    let scanIncompleteObserved = false;

    const visibleExact = () => {
      const hit = (qa.scanFileRows(doc) || []).find(f => normExactName(f.name) === newName);
      if (!hit) return false;
      if (fid && hit.fid && hit.fid !== fid) return false;
      return true;
    };

    while (Date.now() < deadline) {
      let seen = visibleExact();
      if (!seen && Date.now() - lastFull > 3 * _1s) {
        lastFull = Date.now();
        const r = await findExactNameAnywhere(qa, newName, doc, 4 * _1s);
        lastFullResult = r;
        if (r.timedOut) scanIncompleteObserved = true;
        seen = !!(r.found && r.hit && (!fid || !r.hit.fid || r.hit.fid === fid));
      }
      if (seen) {
        if (!stableSince) stableSince = Date.now();
        if (Date.now() - stableSince >= stableMs) {
          log(` ✓ 改名：按完整名确认到「${newName}」`);
          return { ok: true, method: lastFullResult.found ? 'full-scan-stable' : 'visible-stable' };
        }
      } else {
        stableSince = 0;
      }
      if (!scrolled && Date.now() > deadline - (budgetMs - 5 * _1s)) {
        scrolled = true;
        try { await scrollToRowByName(qa, doc, newName, { cacheKey: currentCacheKey(), maxMs: 4 * _1s }); } catch {}
      }
      if (Date.now() - lastLog > 8 * _1s) {
        lastLog = Date.now();
        const live = fid ? readRowRealName(fid, doc) : '';
        log(`   …仍在等待改名生效（该行当前名：${live ? live.slice(0, 60) : '不在可见区'}）`);
      }
      await sleep(300, true);
    }

    /* 超时：最后再做一次完整判断 */
    const finalR = await findExactNameAnywhere(qa, newName, doc, 5 * _1s);
    if (finalR.found && (!fid || !finalR.hit.fid || finalR.hit.fid === fid)) {
      log(` ✓ 改名：超时前一刻按完整名确认到「${newName}」`);
      return { ok: true, method: 'timeout-hit' };
    }
    if (finalR.timedOut || scanIncompleteObserved) {
      /* 扫描不完整 → 不能判定失败，但也不能当作成功 */
      warn(` ⚠️ 改名：确认期间扫描不完整，无法判定「${newName}」是否已生效`);
      return { ok: false, reason: 'scan-incomplete' };
    }
    if (oldName) {
      const oldR = await findExactNameAnywhere(qa, oldName, doc, 5 * _1s);
      if (oldR.found) return { ok: false, reason: 'old-still-exists' };
      if (oldR.timedOut) return { ok: false, reason: 'scan-incomplete' };
    }
    return { ok: false, reason: 'not-found' };
  }

  async function applyRenameViaInlineEditor(qa, input, oldName, newName, doc = document, fid = '') {
    if (!input || !input.isConnected) return 'fail';
    try { input.focus(); } catch {}
    try { input.select(); } catch {}
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    if (setter) { try { setter.call(input, newName); } catch {} }
    if (input.value !== newName) input.value = newName;
    try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
    try { input.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
    if (input.value !== newName) {
      warn(` ⚠️ 改名：行内输入框未接受新名（当前="${input.value}"）`);
      return 'fail';
    }
    const editorClosed = () => !isEditorOpen(input);
    let closed = false;
    pressKeyOn(input, 'Enter');
    closed = await until(() => editorClosed());
    if (!closed) { try { input.blur(); } catch {} closed = await until(() => editorClosed()); }
    if (!closed) {
      const cell = input.closest('.filename, .file-click-wrap, td') || doc;
      const okBtn = [...cell.querySelectorAll('button, .anticon-check, [class*="confirm"], [class*="sure"], [class*="save"]')]
      .find(b => _isVisible(b) && !isRenamePanel(b));
      if (okBtn) {
        log(' → 改名：点击行内编辑的确认按钮');
        try { qa.realClick(okBtn); } catch {}
        closed = await until(() => editorClosed());
      }
    }
    if (!closed) {
      const errText = readRenameErrorText(input.closest('.filename, .file-click-wrap, td') || doc.body, doc);
      pressKeyOn(input, 'Escape');
      await until(() => editorClosed(), 120, _1s * 2);
      warn(` ⚠️ 改名：行内编辑未提交${errText ? `，提示「${errText}」` : ''}，已按 Esc 放弃`);
      return errText ? `submit-failed(${errText})` : 'submit-failed';
    }
    log(' ⏳ 改名：已提交，等待列表确认新名…');
    return 'submitted';
  }

  function findRenameModal(originalName, doc = document) {
    const want = getComparableFileName(originalName);
    const modals = doc.querySelectorAll('.ant-modal, [role="dialog"], .ant-drawer-content, .base-confirm-modal .ant-modal');
    for (const m of modals) {
      if (!_isVisible(m)) continue;
      const inputs = [...m.querySelectorAll('input[type="text"], input:not([type]), input.ant-input')]
      .filter(i => !isRenamePanel(i) && i.isConnected && _isVisible(i));
      if (!inputs.length) continue;
      for (const i of inputs) {
        const v = String(i.value ?? '');
        if (v && (v === originalName || getComparableFileName(v) === want)) return m;
      }
    }
    return null;
  }

  async function applyRenameInDialog(qa, scope, originalName, newName, doc = document, fid = '') {
    if (!scope || !scope.isConnected) { warn(' ⚠️ 改名：改名编辑器已消失'); return false; }
    const inpSel = 'input.input-edit, input[type="text"], input:not([type]), input.ant-input';
    const collect = () => (typeof scope.querySelectorAll === 'function' && !(scope.tagName === 'INPUT'))
      ? [...scope.querySelectorAll(inpSel)].filter(i => !isRenamePanel(i))
      : [scope];
    const want = getComparableFileName(originalName);
    /* 必须找到"值为待改名文件当前名"的输入框才允许提交。
     * 以前兜底用 inputs[0]，一旦弹窗里是上一个文件／预填值不同，就会把别的文件改掉。
     * 弹窗刚打开时值可能还没渲染，所以这里要等一等再判定。 */
    let input = null;
    let matches = [];
    let vals = [];
    const t0 = Date.now();
    while (Date.now() - t0 < _1s * 2) {
      const ins = collect();
      matches = ins.filter(i => {
        const v = String(i.value ?? '');
        return v && (v === originalName || getComparableFileName(v) === want || sameNameIgnoreExt(v, originalName));
      });
      if (matches.length) break;
      vals = ins.map(i => String(i.value ?? ''));
      await sleep(150, true);
    }
    if (!matches.length) {
      warn(` ⚠️ 改名：改名框里的名字不是「${originalName}」—— 拒绝提交，避免改错文件。`
           + (vals.filter(Boolean).length ? `（框内实际为：${vals.filter(Boolean).join(' | ')}）` : '（框内为空）'));
      return 'wrong-row';
    }
    if (matches.length > 1) log(`   ↳ 改名框内有 ${matches.length} 个同名输入框，取第一个`);
    input = matches[0];
    const setInputValue = v => {
      try { input.focus(); } catch {}
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      if (setter) { try { setter.call(input, v); } catch {} }
      if (input.value !== v) input.value = v;
      try { input.dispatchEvent(new Event('input', { bubbles: true })); } catch {}
      try { input.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
    };
    if (input.classList.contains('input-edit')) {
      return await applyRenameViaInlineEditor(qa, input, originalName, newName, doc, fid);
    }
    setInputValue(newName);
    if (input.value !== newName) {
      warn(` ⚠️ 改名：输入框未接受新名（当前="${input.value}"）`);
      return false;
    }
    const btn = await until(() => {
      for (const t of RENAME_CONFIRM_TEXTS) {
        for (const el of scope.querySelectorAll('.ant-modal-footer button, .ant-drawer-footer button, button')) {
          if (!_isVisible(el) || isRenamePanel(el)) continue;
          if (el.disabled || el.classList.contains('ant-btn-loading')) continue;
          if ((el.textContent || '').replace(/\s+/g, '') === t) return el;
        }
      }
      return null;
    });
    if (!btn) {
      const btns = [...scope.querySelectorAll('button')].map(b => (b.textContent || '').trim()).filter(Boolean);
      warn(' ⚠️ 改名：未找到确认按钮，弹窗内按钮：', btns);
      return false;
    }
    qa.realClick(btn);
    const modalEl = (scope && scope.tagName !== 'INPUT' && scope.isConnected) ? scope : null;
    /* 一直等到"弹窗关闭"这个结论；但服务端明确拒绝（重名/非法字符/超长）会留下报错文案，
     * 那是"失败的结论"而不是"还没到"，出现即立判失败，不空等。 */
    const closeRes = await until(() => {
      const gone = modalEl ? (!modalEl.isConnected || !_isVisible(modalEl)) : !findRenameModal(originalName, doc);
      if (gone) return { ok: true };
      const errText = readRenameErrorText(modalEl || scope, doc);
      if (errText) return { ok: false, errText };
      return null;
    });
    if (!closeRes.ok) {
      const errText = closeRes.errText;
      const dup = await findExactNameAnywhere(qa, newName, doc, 4 * _1s);
      const dupFid = dup.found && dup.hit ? dup.hit.fid : '';
      const looksDup = !!dupFid && (!fid || dupFid !== fid);
      warn(` ⚠️ 改名：确认后弹窗未关闭，提示「${errText}」`
           + `${looksDup ? `；目标名已被占用（fid ${dupFid}）` : ''}`);
      try { pressKeyOn(doc.body, 'Escape'); } catch {}
      await sleep(200, true);
      if (looksDup) return `target-name-exists(${errText})`;
      return `submit-failed(${errText})`;
    }
    log(' ⏳ 改名：弹窗已提交，等待列表确认新名…');
    return 'submitted';
  }

  async function waitRowsForRename(qa, plan, timeout = 8 * _1s, doc = document) {
    const tokens = [];
    for (const e of plan) {
      const base = normalizeFileName(e.old);
      const tail = (base.split(/[\s_]+/).filter(Boolean).pop() || base).slice(0, 24);
      if (tail) tokens.push({ tail, name: base });
    }
    if (!tokens.length) return true;
    const hitAll = () => {
      const rows = qa.scanFileRows(doc) || [];
      const names = rows.map(r => normalizeFileName(r.name));
      return tokens.every(t => names.some(n => n === t.name || n.endsWith(t.tail)));
    };
    const got = await untilMaybe(hitAll, timeout);
    if (got) { log(' ✓ 刷新后列表已出现本次转存文件，开始改名'); return true; }
    warn(` ⚠️ 改名：${timeout}ms 内列表未出现全部目标文件`);
    return false;
  }

  /* 返回值统一为 {ok, confirmed, method?, reason?}：
   *   ok=true  → 新名确认
   *   ok=false → 明确失败（改名没成功 / 扫描不完整无法确认 / 旧名仍在） */
  async function renameOneRow(qa, m, doc = document) {
    const row = (m.row && m.row.isConnected) ? m.row : ((findListRowByName(qa, m.old, doc) || {}).row || null);
    const editor = await openRenameDialog(qa, row, m.nameEl || getNameElInRow(row), m.old, doc, m.fid || '');
    if (!editor) { warn(` ⚠️ 改名：打不开改名编辑器 —— ${m.old}`); return { ok: false, reason: 'no-editor' }; }
    const r = await applyRenameInDialog(qa, editor, m.old, m.next, doc, m.fid || '');
    if (r !== 'submitted' && r !== true) {
      try {
        const close = editor.querySelector && editor.querySelector('.ant-modal-close, .ant-drawer-close');
        if (close) qa.realClick(close);
        else if (editor.blur) editor.blur();
      } catch {}
      /* 只有 'fail' / false 属于提交类失败；其余是带原因的明确失败 */
      const reason = (typeof r === 'string' && r && r !== 'fail') ? r : 'submit-failed';
      return { ok: false, reason };
    }

    const verdict = await confirmRenamedInList(qa, {
      fid: m.fid || '', oldName: m.old, newName: m.next, doc, budgetMs: 45 * _1s,
    });

    if (verdict.ok) {
      log(' ✓ 改名：列表已确认新名');
      await until(() => !isShareTableLoading(doc), 150, 5 * _1s);
      await sleep(300, true);
      return { ok: true, confirmed: true, method: verdict.method };
    }

    /* 超时时如果旧名确实不存在（且扫描完整），可以视作成功 */
    if (verdict.reason === 'not-found' || verdict.reason === 'old-still-exists') {
      const oldR = await findExactNameAnywhere(qa, m.old, doc, 3 * _1s);
      if (!oldR.found && !oldR.timedOut) {
        log(` ✓ 改名：旧名已不在列表，视为改名成功 —— ${m.old} → ${m.next}`);
        await until(() => !isShareTableLoading(doc), 150, 5 * _1s);
        await sleep(300, true);
        return { ok: true, confirmed: true, method: 'old-name-gone' };
      }
      if (oldR.timedOut) {
        warn(` ⚠️ 改名：旧名扫描不完整，无法确认 —— ${m.old}`);
        return { ok: false, reason: 'scan-incomplete' };
      }
      warn(` ⚠️ 改名：失败 —— ${m.old}（${verdict.reason}）`);
      return { ok: false, reason: verdict.reason };
    }

    warn(` ⚠️ 改名：超时且无法确认（${verdict.reason || 'unknown'}）—— ${m.old} → ${m.next}`);
    return { ok: false, reason: verdict.reason || 'unknown' };
  }

  /* 返回 {renamed, failed, skipped, confirmed, failedEntries, pairs}；失败会重试一次 */
  async function applyListRenames(qa, plan, opts = {}) {
    const doc = opts.doc || document;
    const waitMs = Number(opts.waitMs) > 0 ? Number(opts.waitMs) : 8 * _1s;
    const entries = Array.isArray(plan) ? plan.filter(x => x && x.old && x.next) : [];
    if (!entries.length) return { renamed: 0, failed: 0, skipped: 0, confirmed: [], failedEntries: [], pairs: [] };

    log(`★ 改名：待改名 ${entries.length} 个`);
    for (const e of entries) log(` - ${e.old}  →  ${e.next}`);

    /* 计划里若有重复目标名，必然只有第一个能成功，剩下的会撞重名 —— 提前点名 */
    const nameCount = new Map();
    for (const e of entries) {
      const k = normExactName(e.next);
      nameCount.set(k, (nameCount.get(k) || 0) + 1);
    }
    const dupPlanned = [...nameCount.entries()].filter(([, n]) => n > 1).map(([k]) => k);
    if (dupPlanned.length) {
      warn(` ⚠️ 改名：计划里有 ${dupPlanned.length} 个目标名重复（同名的只能成功一个）：${dupPlanned.join('、')}`);
    }

    let renamed = 0, failed = 0, skipped = 0;
    const confirmed = [];
    const takenNames = new Set();   /* 本次已占用的目标名，用于零开销判重 */

    const doOne = async (e, label) => {
      await until(() => !isShareTableLoading(doc), 150, 10 * _1s);
      await sleep(300, true);
      try {
        await clearAllViaHeader(qa, doc);
        await until(() => getHeaderCheckState(doc) === 'none', 100, 2 * _1s);
      } catch {}
      /* 上一轮若留下没提交干净的改名框／弹窗，本轮会打开"上一个文件"的编辑器 */
      try { await closeStrayRenameEditors(qa, doc); } catch {}

      let loaded = null;
      if (e.fid) {
        const row = findRowByFid(e.fid, doc);
        if (row) {
          const nc = row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
          const curName = nc
            ? String(nc.getAttribute('title') || nc.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
            : '';
          loaded = { row, fid: e.fid, name: curName || e.old };
        }
      }
      if (!loaded) loaded = findListRowByName(qa, e.old, doc);
      if (!loaded) loaded = await untilMaybe(() => findListRowByName(qa, e.old, doc), waitMs);
      if (!loaded) loaded = await scrollToRowByName(qa, doc, e.old, { cacheKey: currentCacheKey(), maxMs: 6 * _1s });

      /* ① 已经是目标名（可能上一趟改成功了只是没确认到）→ 直接算成功 */
      let curReal = '';
      try {
        const nc = loaded && loaded.row && loaded.row.querySelector
          && loaded.row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
        curReal = nc ? String(nc.getAttribute('title') || nc.textContent || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim() : '';
      } catch {}
      if (curReal && normExactName(curReal) === normExactName(e.next)) {
        log(` ↺ 改名：${label} 已是目标名，跳过`);
        return { ok: true, missing: false, alreadyDone: true, reason: 'already-target',
                 confirmedEntry: { old: e.old, next: e.next, fid: e.fid || (loaded && loaded.fid) || '' } };
      }
      if (!loaded) {
        /* 可见区找不到：全表滚动再找一次目标名，避免"其实改好了但不在可见区"被判失败 */
        let alreadyNew = { found: false, hit: null };
        try { alreadyNew = await findExactNameAnywhere(qa, e.next, doc, 5 * _1s); } catch {}
        if (alreadyNew.found && alreadyNew.hit) {
          log(` ↺ 改名：${label} 全表已是目标名，跳过 —— ${e.next}`);
          return { ok: true, missing: false, alreadyDone: true, reason: 'already-target-scan',
                   confirmedEntry: { old: e.old, next: e.next, fid: alreadyNew.hit.fid || e.fid || '' } };
        }
        warn(` ⚠️ 改名：${label} 列表里找不到该文件 —— ${e.old}`);
        return { ok: false, missing: true, reason: 'missing' };
      }

      /* ② 该行仍在转存/处理中时改名不会生效，先等它结束 */
      try {
        if (rowLooksBusy(loaded.row)) {
          log(` ⏳ 改名：${label} 该行仍在转存/处理中，等待结束…`);
          await until(() => !rowLooksBusy(loaded.row), 400, 20 * _1s);
          await sleep(300, true);
        }
      } catch {}

      const fid = e.fid || loaded.fid || (loaded.row && loaded.row.getAttribute && loaded.row.getAttribute('data-row-key')) || '';
      let realName = '';
      try {
        if (fid) realName = readRowRealName(fid, doc);
        if (!realName) {
          const nc = loaded.row && loaded.row.querySelector && loaded.row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
          realName = nc ? String(nc.getAttribute('title') || nc.textContent || '').replace(/\s+/g, ' ').trim() : '';
        }
      } catch {}
      const oldName = realName || e.old;
      if (oldName !== e.old) log(`   ↳ 列表真实名：${oldName}（计划名 ${e.old}）`);

      /* 提交前查目标名是否已被占用 —— 重名会让弹窗卡住并报 submit-failed */
      if (takenNames.has(normExactName(e.next))) {
        warn(` ✗ 改名 ${label}：目标名与本次已改好的另一个文件重复 → ${e.next}`);
        return { ok: false, missing: false, reason: 'target-name-exists(与本次另一个条目重名)' };
      }
      try {
        const dup = await findExactNameAnywhere(qa, e.next, doc, 4 * _1s);
        if (dup.found && dup.hit && !dup.timedOut) {
          const dupFid = dup.hit.fid || '';
          if (!dupFid || !fid || dupFid !== fid) {
            warn(` ✗ 改名 ${label}：目标名已被列表中另一个文件占用 → ${e.next}`
                 + (dupFid ? `（占用者 fid ${dupFid}）` : ''));
            return { ok: false, missing: false, reason: 'target-name-exists' };
          }
        }
      } catch {}

      const r = await renameOneRow(qa, { row: loaded.row, nameEl: getNameElInRow(loaded.row), old: oldName, next: e.next, fid }, doc);
      if (r.ok) {
        const row = findRowByExactName(qa, e.next, doc);
        confirmed.push({ old: oldName, next: e.next, fid: row ? row.fid : fid });
        log(` ✓ 改名 ${label} ${oldName} → ${e.next}（${r.method}）`);
      } else {
        warn(` ✗ 改名失败 ${label} ${oldName}（${r.reason}）`);
      }

      try {
        await clearAllViaHeader(qa, doc);
        await until(() => getHeaderCheckState(doc) === 'none', 100, 2 * _1s);
      } catch {}
      await sleep(250, true);
      return { ok: !!r.ok, missing: false, reason: r.ok ? 'renamed' : (r.reason || 'unknown') };
    };

    /* 第一趟 + 最多 2 趟补做：每趟之前等列表稳定并重建行缓存 */
    let queue = entries.map(e => ({ ...e }));
    for (let round = 0; round < 3 && queue.length; round++) {
      if (round > 0) {
        log(`★ 改名：第 ${round} 趟补做 ${queue.length} 个（等待列表稳定并重建行缓存）`);
        await sleep(round === 1 ? 2 * _1s : 5 * _1s, true);
        await until(() => !isShareTableLoading(doc), 150, 10 * _1s);
        try { await scanAllRowsByScroll(qa, doc, { key: currentCacheKey(), useCache: false }); } catch {}
        await sleep(500, true);
      }
      const nextQueue = [];
      for (let i = 0; i < queue.length; i++) {
        const e = queue[i];
        const res = await doOne(e, round === 0 ? `[${i + 1}/${queue.length}]` : `[补做${round} ${i + 1}/${queue.length}]`);
        if (res.ok) {
          renamed++;
          takenNames.add(normExactName(e.next));
          if (res.confirmedEntry) confirmed.push(res.confirmedEntry);
        }
        else nextQueue.push({ ...e, reason: res.reason || 'unknown' });
      }
      queue = nextQueue;
    }

    /* 收尾复核：补做仍失败的，再全表确认一次新名是否已经生效
     * （改名常常其实成功了，只是当时列表扫描不完整没能确认） */
    if (queue.length) {
      log(`★ 改名：${queue.length} 个未成功，做最后一次全表复核`);
      await sleep(2 * _1s, true);
      await until(() => !isShareTableLoading(doc), 150, 10 * _1s);
      const still = [];
      for (const e of queue) {
        let r = { found: false, hit: null, timedOut: true };
        try { r = await findExactNameAnywhere(qa, e.next, doc, 6 * _1s); } catch {}
        if (r.found && r.hit) {
          renamed++;
          confirmed.push({ old: e.old, next: e.next, fid: r.hit.fid || e.fid || '' });
          log(` ✓ 改名：复核确认「${e.next}」已生效（此前未确认到）`);
          continue;
        }
        still.push({ ...e, reason: (r.timedOut && e.reason === 'scan-incomplete') ? 'scan-incomplete' : (e.reason || 'not-found') });
      }
      queue = still;
    }

    const failedEntries = queue;
    failed = failedEntries.filter(e => e.reason !== 'missing').length;
    skipped = failedEntries.filter(e => e.reason === 'missing').length;
    if (failedEntries.length) {
      warn(` ⚠️ 改名：${failedEntries.length} 个文件最终未确认改名成功：`
           + failedEntries.map(e => `${e.old}（${renameReasonText(e.reason)}）`).join('、'));
    }
    try { qa.refreshGray(); } catch {}
    log(`★ 改名完成：成功 ${renamed}，失败 ${failed}，跳过 ${skipped}`);
    return { renamed, failed, skipped, confirmed, failedEntries, pairs: [] };
  }

  /* 改名失败原因 → 人话（用于弹窗与日志） */
  function renameReasonText(reason) {
    const r = String(reason || '').trim();
    const i = r.indexOf('(');
    const base = i > 0 ? r.slice(0, i) : r;
    const extra = i > 0 ? r.slice(i).replace(/[()]/g, '') : '';
    const tail = extra ? `：${extra}` : '';
    switch (base) {
      case 'missing': return '列表里找不到该行' + tail;
      case 'no-editor': return '打不开改名编辑器（单选未通过/顶栏按钮不可用）' + tail;
      case 'submit-failed': return '改名提交未成功（服务端拒绝：重名/非法字符/超长）' + tail;
      case 'wrong-row': return '改名框里的名字不是该文件 —— 已拒绝提交，避免改错行';
      case 'target-name-exists': return '目标名已被列表中另一个文件占用（重名）' + tail;
      case 'residual-selection': return '上一次的勾选没清干净，单选复核未通过';
      case 'scan-incomplete': return '扫描不完整，无法确认' + tail;
      case 'old-still-exists': return '旧名仍在，改名未生效' + tail;
      case 'not-found': return '新名始终未出现' + tail;
      case 'row-busy': return '该行仍在转存/处理中';
      default: return r ? `原因：${r}` : '未知原因';
    }
  }
  /* 行是否还在转存/处理中（此时改名不会生效） */
  function rowLooksBusy(row) {
    if (!row || typeof row.textContent !== 'string') return false;
    return /转存中|上传中|保存中|正在转存|处理中|离线下载中|等待中/.test(row.textContent);
  }



  /* ===== 逐行勾选 ===== */
  async function applyTargetChecks(qa, doc, targets, opts = {}) {
    if (!targets || !targets.size) return { ok: true, applied: 0, failed: 0 };
    const cacheKey = opts.cacheKey || null;
    const body = getTableBody(doc);
    const needScroll = body && isVirtualScrolling(body);
    const entries = [...targets.entries()];
    let applied = 0, failed = 0;
    const failedNames = [];
    for (const [name, desired] of entries) {
      let f;
      if (needScroll) f = await scrollToRowByName(qa, doc, name, { cacheKey });
      else f = qa.scanFileRows(doc).find(x => x.name === name);
      if (!f) { warn(` ⚠️ 找不到行：${name}`); failed++; failedNames.push(name); continue; }
      if (!!f.checked === desired) { applied++; continue; }
      const r = await setRowCheckbox(qa, f.row, desired);
      if (r.ok) applied++;
      else { failed++; failedNames.push(name); }
      await sleep(80, true);
    }
    return { ok: failed === 0, applied, failed, details: failedNames.map(n => ({ name: n })) };
  }

  async function applyTargetChecksViaSelectAll(qa, doc, targets, opts = {}) {
    if (!targets || !targets.size) return { ok: true, applied: 0, failed: 0 };
    const cacheKey = opts.cacheKey || null;
    const entries = [...targets.entries()];
    const trueEntries = entries.filter(([, v]) => v === true);
    const falseEntries = entries.filter(([, v]) => v === false);
    const trueCount = trueEntries.length;
    const falseCount = falseEntries.length;
    const totalCount = entries.length;

    /* 头部总数含"文件夹本身/其它目录"，不可能与当前目录行数相等；
     * 只有在"没扫到底"且行数明显少于头部时才回退逐行勾选 */
    const expected = getShareFileCount(doc);
    const hidden = !!doc.hidden;
    if (hidden || (expected && totalCount < expected && !isLastScanComplete())) {
      warn(` ⚠️ ${hidden ? '后台标签页' : `扫描未确认完整 ${totalCount}/头部 ${expected}`}，回退逐行勾选`);
      const cls = await clearAllViaHeader(qa, doc);
      if (!cls.ok) {
        return {
          ok: false, applied: 0, failed: totalCount,
          details: entries.map(([name]) => ({ name })),
          method: 'clear-failed-before-rowcheck',
        };
      }
      return await applyTargetChecks(qa, doc, targets, { cacheKey });
    }

    const headerState = getHeaderCheckState(doc);
    log(` 表头状态：${headerState}；目标：${trueCount} 勾选 / ${falseCount} 取消`);

    if (trueCount === totalCount && headerState === 'all') return { ok: true, applied: 0, failed: 0, method: 'header-all-satisfied' };
    if (falseCount === totalCount && headerState === 'none') return { ok: true, applied: 0, failed: 0, method: 'header-none-satisfied' };

    if (trueCount > 0 && trueCount < totalCount / 2) {
      log(` ★ 少量勾选（${trueCount}/${totalCount}），走「表头全不选 → 单独勾」`);
      if (headerState !== 'none') {
        const cls = await clearAllViaHeader(qa, doc);
        if (!cls.ok) {
          warn(` ⚠️ 表头清空失败（${cls.reason}），回退逐行`);
          return await applyTargetChecks(qa, doc, targets, { cacheKey });
        }
      }
      let ok = 0;
      const failed = [];
      for (const [name] of trueEntries) {
        const f = await scrollToRowByName(qa, doc, name, { cacheKey });
        if (!f) { failed.push(name); continue; }
        if (f.checked) { ok++; continue; }
        const r = await setRowCheckbox(qa, f.row, true);
        if (r.ok) ok++;
        else failed.push(name);
        await sleep(80, true);
      }
      return {
        ok: failed.length === 0, applied: ok, failed: failed.length,
        details: failed.map(n => ({ name: n })),
        method: 'header-clear+scroll-select',
      };
    }

    const anyTrue = trueCount > 0;
    const targetHeaderState = anyTrue ? 'all' : 'none';
    if (headerState !== targetHeaderState) {
      const hdr = await setHeaderCheckbox(qa, doc, anyTrue);
      if (!hdr.ok) {
        warn(` ⚠️ 表头复选框操作失败（${hdr.reason}），回退逐行`);
        return await applyTargetChecks(qa, doc, targets, { cacheKey });
      }
    }
    if (!falseEntries.length) return { ok: true, applied: 0, failed: 0, method: 'header-only' };
    let ok = 0;
    const failed = [];
    for (const [name] of falseEntries) {
      const f = await scrollToRowByName(qa, doc, name, { cacheKey });
      if (!f) { failed.push(name); continue; }
      if (!f.checked) { ok++; continue; }
      const r = await setRowCheckbox(qa, f.row, false);
      if (r.ok) ok++;
      else failed.push(name);
      await sleep(80, true);
    }
    return {
      ok: failed.length === 0, applied: ok, failed: failed.length,
      details: failed.map(n => ({ name: n })),
      method: 'header+scroll-exclude',
    };
  }

  /* ===== 表格稳定等待 =====
   * 返回 {ok, files, count, expected}：
   *   ok=true   → 行数达到 expected 且稳定（或 expected 未知但行数稳定）
   *   ok=false  → 超时未达 expected；files 是当前可见区
   * 调用方必须检查 .ok，不能直接用 files。 */
  async function waitTableStable(qa, doc = document, maxMs = 20 * _1s) {
    const t0 = Date.now();
    /* 头部总数只作参考：它是整个分享的口径（含文件夹本身/其它目录），
     * 永远大于等于当前目录行数；拿它当等式会让每次保存都白等满 maxMs */
    const expected = getShareFileCount(doc);
    log(` 头部共 ${expected == null ? '?' : expected} 个（仅参考）；等待首屏行数稳定...`);

    await until(() => !isShareTableLoading(doc), 150, maxMs);
    log(` 表格加载层已消失，等待行数稳定...`);

    let lastCount = -1;
    let stableHits = 0;
    let lastWarn = 0;
    const remain = () => Math.max(800, maxMs - (Date.now() - t0));

    const got = await untilMaybe(() => {
      if (isShareTableLoading(doc)) { lastCount = -1; stableHits = 0; return null; }
      const rows = qa.scanFileRows(doc);
      const cnt = rows.length;
      if (cnt > 0 && cnt === lastCount) {
        if (++stableHits >= 2) return { ok: true, files: rows, count: cnt, expected };
      } else {
        if (cnt > 0 && Date.now() - lastWarn > 3 * _1s) {
          lastWarn = Date.now();
          log(`  ⏳ 首屏 ${cnt} 行（头部 ${expected == null ? '?' : expected}），继续等稳定...`);
        }
        stableHits = 0;
      }
      lastCount = cnt;
      return null;
    }, remain());

    if (got) return got;

    const cur = qa.scanFileRows(doc);
    log(` 等待超时，当前扫描到 ${cur.length} 行（期望 ${expected == null ? '?' : expected}）`);
    return { ok: false, files: cur, count: cur.length, expected };
  }

  /* 空目录 UI（"暂无文件"态）：QA 有实现就复用，避免两套判据不一致 */
  function isEmptyListUi(qa, doc = document) {
    try {
      if (qa && typeof qa.isEmptyUiVisible === 'function') return !!qa.isEmptyUiVisible();
    } catch {}
    try {
      const w = doc.querySelector('.table-empty-wrap');
      if (!w) return false;
      const op = getComputedStyle(w).opacity;
      return Number(op) > 0.01;
    } catch { return false; }
  }

  /* 分享页保存弹窗里的"转存至"路径（如「全部文件/来自：分享」） */
  function readSaveTargetPath(doc = document) {
    try {
      const el = doc.querySelector('.share-path .path-name');
      if (!el) return '';
      return String(el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim();
    } catch { return ''; }
  }

  /* 个人页面包屑（如「全部文件/来自：分享」），用于和子任务的转存路径比对 */
  function readListBreadcrumb(doc = document) {
    try {
      const wrap = doc.querySelector('.file-list-breadcrumb .primary')
        || doc.querySelector('.file-list-breadcrumb');
      if (!wrap) return '';
      const parts = [...wrap.querySelectorAll('.bcrumb-filename')]
        .map(el => String(el.getAttribute('title') || el.textContent || '').trim())
        .filter(Boolean);
      return parts.join('/');
    } catch { return ''; }
  }

  /* 判断"刷新后的列表已到位"——只看 UI 事实，一直等到条件成立为止：
   *   ① 表格 spin 已消失（刷新动作结束）
   *   ② 行数/空态连续两次采样一致（列表稳定）
   * 不设时间上限：异步结果没到就继续等，等的对象是 UI，不是计时器。 */
  async function waitForListRowsStable(qa, doc, expectedMin) {
    const expMin = Math.max(1, Number(expectedMin) || 1);
    let lastSig = '', stable = 0;
    let prev = null;
    for (;;) {
      const loading = isShareTableLoading(doc);
      const rows = qa.scanFileRows(doc) || [];
      const empty = loading ? false : isEmptyListUi(qa, doc);
      const sig = `${loading ? 'L' : 'I'}|${empty ? 'E' : 'R'}|${rows.length}`;
      if (sig === lastSig) stable++; else { lastSig = sig; stable = 1; }
      /* 连续 3 拍（600ms）一致才算稳定：避开"刷新请求还没应用、读到旧 DOM"的那一两拍 */
      if (!loading && stable >= 3) {
        const ok = rows.length >= expMin;
        log(ok
          ? ` ★ 刷新后列表到位：${rows.length} 行（期望 ≥${expMin}）`
          : ` ★ 刷新后列表已稳定：${rows.length} 行 < 期望 ${expMin}${empty ? '（UI 显示空目录）' : ''}`);
        return { ok, count: rows.length, expectedMin: expMin, empty, settled: true };
      }
      if (prev !== sig) log(` … 等待列表稳定：${loading ? '加载中' : `${rows.length} 行`}${empty ? '（空目录）' : ''}`);
      prev = sig;
      await sleep(200, true);
    }
  }

  /* 页面内刷新对当前目录有时不生效（尤其空目录/「来自：分享」）。
   * 用 hash 先切到别的路由再切回来，强制 Quark 重新拉一次列表。 */
  async function hardReloadCurrentDir(qa, doc = document) {
    const hash = String(location.hash || '');
    const m = hash.match(/#\/list\/all\/([^/?#]+)/);
    if (!m) { warn(' ↻ 当前 URL 不像目录路由，跳过强制重载'); return false; }
    const fid = m[1];
    log(` ↻ 页面内刷新没带来新行，改用"路由切走再切回"强制重载目录 ${fid}`);
    try { location.hash = '#/list/recent'; } catch { return false; }
    await sleep(900, true);
    try { location.hash = `#/list/all/${fid}/`; } catch { return false; }
    /* 等路由渲染 + 列表 loading 结束（UI 判据，一直等） */
    await until(() => !isShareTableLoading(doc), 150, 0);
    await sleep(400, true);
    log(' ↻ 已切回当前目录');
    return true;
  }

  /* ===== 批次执行器 ===== */
  async function executeBatches(qa, doc, prep, opts = {}) {
    const useSelectAll = opts.useSelectAll === true;
    const batches = (Array.isArray(prep.batches) && prep.batches.length) ? prep.batches : [prep.needSave || []];
    const skipped = prep.skipped || [];
    const needSave = prep.needSave || [];
    const cacheKey = currentCacheKey();
    const savedFiles = [];
    const batchResults = [];
    let overall = null;

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = (batches[bi] || []).filter(Boolean);
      if (!batch.length) continue;
      const batchNames = new Set(batch.map(f => f.name));
      const targets = new Map();
      for (const f of skipped) targets.set(f.name, false);
      for (const f of needSave) targets.set(f.name, batchNames.has(f.name));
      log(` [批 ${bi + 1}/${batches.length}] 设置勾选：勾选 ${batch.length}，取消 ${Math.max(0, targets.size - batch.length)}（方式=${useSelectAll ? '全选+排除' : '逐行'}）`);
      const r = useSelectAll
        ? await applyTargetChecksViaSelectAll(qa, doc, targets, { cacheKey })
        : await applyTargetChecks(qa, doc, targets, { cacheKey });

      if (!r.ok) {
        warn(` ⚠️ 批 ${bi + 1} 勾选失败：${r.failed} 个不匹配`);
        batchResults.push({
          index: bi, count: batch.length, result: 'check-failed',
          recorded: false, names: batch.map(f => f.name),
        });
        return {
          ok: false, kind: 'check-failed', savedFiles, batchResults,
          details: r.details || [], result: overall,
        };
      }

      const result = await clickSaveOnce(qa, doc);
      log(` [批 ${bi + 1}/${batches.length}] 转存结果：${result}`);
      overall = result;

      let recorded = false;
      if (result === 'success'
          || (result === 'unknown' && isSaveSuccessUiVisible(doc) && !isIframeCovering(doc))) {
        const allRows = qa.scanFileRows(doc) || [];
        const actuallySaved = allRows.filter(row => row.checked);
        if (actuallySaved.length) {
          savedFiles.push(...actuallySaved);
          if (actuallySaved.length !== batch.length) {
            warn(` ⚠️ 批 ${bi + 1} 实际勾选 ${actuallySaved.length} 个 ≠ 计划 ${batch.length} 个，按实际记录`);
          }
        } else {
          savedFiles.push(...batch);
        }
        recorded = true;
      } else if (result === 'unknown') {
        warn(` ⚠️ 批 ${bi + 1} 结果 unknown 且未见成功模态框`);
      }

      batchResults.push({
        index: bi, count: batch.length, result, recorded,
        names: batch.map(f => f.name),
      });

      if (bi < batches.length - 1) await waitAllModalsGone(qa, doc, 2 * _1s);
    }
    return { ok: true, kind: 'done', savedFiles, batchResults, result: overall, details: [] };
  }

  /* 根据单次结果回写 CD 状态。
   *  - 空间不足：本轮**不算失败次数**（attempts 归零），下次最多 BASE_CD(30min) 后重试。
   *    否则 attempts 一直 +1，CD 会翻倍到 7 天，空间腾出来了也不会再试。
   *  - 成功 / 部分成功：attempts 归零，按 BASE_CD 起算，并记下已处理到哪一集（doneEp）。
   *  - 其它失败：保持指数退避，并清掉 space 标记。
   * ep/doneEp 用来算“有下一集待转”：doneEp < 表格里的下集 → 仍算待处理。 */
  function updateCdAfterResult(key, r) {
    if (!key || !r) return;
    key = normalizeShareKey(key);
    try {
      const st = loadCdState();
      const prev = st[key] || { ts: 0, attempts: 0 };
      const attemptedEp = Number(prev.ep) || 0;
      const keepEps = (obj) => {
        if (attemptedEp > 0) obj.ep = attemptedEp;
        const doneEp = Number(prev.doneEp) || 0;
        if (doneEp > 0) obj.doneEp = doneEp;
        return obj;
      };
      const reasons = Array.isArray(r.failedReasons) ? r.failedReasons : [];
      if (reasons.includes('space')) {
        st[key] = keepEps({ ts: Date.now(), attempts: 0, space: 1 });
        gmSet(GM_CD, st);
        log(`⏳ 空间不足：${key} → 下次最多 ${Math.round(BASE_CD / _1m)} 分钟后重试（attempts 不累加）`);
        return;
      }
      if (r.kind === 'success' || r.kind === 'partial' || r.kind === 'all-saved') {
        const next = keepEps({ ts: Date.now(), attempts: 0 });
        const savedSome = Array.isArray(r.savedFiles)
          ? r.savedFiles.length > 0
          : (Number(r.saved) || 0) > 0;
        /* all-saved 表示“没抓到新文件”：只有当这个分享本来就有记录时，才算这一集已处理完；
         * 否则保留原 doneEp，让它在待处理里继续显示（分享页可能还没上传新集）。 */
        if (attemptedEp > 0 && (r.kind !== 'all-saved' || savedSome || hasShareRecord(key))) {
          next.doneEp = Math.max(attemptedEp, Number(prev.doneEp) || 0);
        }
        st[key] = next;
        gmSet(GM_CD, st);
        return;
      }
      if (prev.space) { st[key] = keepEps({ ts: prev.ts || Date.now(), attempts: prev.attempts || 0 }); gmSet(GM_CD, st); }
    } catch (e) { warn('回写 CD 失败', e); }
  }

  function hasShareRecord(key) {
    try {
      const rec = (loadRecords({ consumeClear: false }) || {})[recordKey(key)];
      return !!(rec && Array.isArray(rec.fileInfos) && rec.fileInfos.length);
    } catch { return false; }
  }

  function describeExec(exec) {
    const saved = (exec.savedFiles || []).length;
    const batches = exec.batchResults || [];
    const total = batches.reduce((s, b) => s + (b.count || 0), 0);
    const failed = batches.filter(b => !b.recorded);
    const failedNames = failed.flatMap(b => b.names || []);
    const failedReasons = [...new Set(failed.map(b => b.result).filter(Boolean))];
    if (!total) return { kind: 'empty', saved: 0, total: 0, failed: 0, failedReasons: [] };
    if (!failed.length) return { kind: 'success', saved, total, failed: 0, failedReasons: [] };
    if (saved > 0) return { kind: 'partial', saved, total, failed: failedNames.length, failedReasons };
    return { kind: 'fail', saved: 0, total, failed: failedNames.length, failedReasons };
  }

  function fmtNames(arr, maxShow = 20) {
    const names = (arr || []).map(x => (typeof x === 'string' ? x : x.name)).filter(Boolean);
    if (!names.length) return '（无）';
    if (names.length <= maxShow) return names.join('、');
    return names.slice(0, maxShow).join('、') + ` 等 ${names.length} 个`;
  }

  /* ===== 分享页准备 ===== */
  async function prepareShareSave(qa, doc = document, opts = {}) {
    /* 文件/分享已失效 → 与正常空分享走同一条返回路径（子任务写 skip/no-files，父页不重试） */
    if (isShareInvalidPage(doc)) {
      log(' ⚠️ 分享已失效（无可转存文件），按「无文件」返回');
      return { ok: false, kind: 'no-files', files: [] };
    }
    const cacheKey = currentCacheKey();
    await ensureTimeDescSort(qa, doc);

    const stable = await waitTableStable(qa, doc, 20 * _1s);
    let files = (stable.files || []).filter(f => !isFolderFile(f));
    if (!files.length && !stable.ok && stable.expected > 0) {
      warn(` ⚠️ 等待表格稳定超时且无行（期望 ${stable.expected}）`);
      return { ok: false, kind: 'scan-incomplete', files: [], expected: stable.expected };
    }
    if (!files.length) return { ok: false, kind: 'no-files', files: [] };

    await sleep(300, true);
    files = await scanAllRowsByScroll(qa, doc, { key: cacheKey, useCache: true });
    files = (files || []).filter(f => !isFolderFile(f));
    if (!files.length) return { ok: false, kind: 'no-files', files: [] };

    /* 头部总数是整个分享的口径（含文件夹本身、含各子目录的文件），只能当上界；
     * 是否扫全看 scanAllRowsByScroll 有没有"到底 + 未超时" */
    const expected = getShareFileCount(doc);
    if (expected && files.length < expected) {
      if (isLastScanComplete()) {
        warn(` ⚠️ 已扫到底：${files.length} 行 < 头部 ${expected}（头部把文件夹本身/其它目录算进来了），按实际继续`);
      } else {
        warn(` ⚠️ 首次扫描未确认完整（${files.length}/头部 ${expected}），强制全表扫描一次...`);
        await sleep(500, true);
        files = await scanAllRowsByScroll(qa, doc, { key: cacheKey, useCache: false, maxMs: 40 * _1s });
        files = (files || []).filter(f => !isFolderFile(f));
        if (files.length < expected && !isLastScanComplete()) {
          warn(` ⚠️ 二次扫描仍未到底（${files.length}/头部 ${expected}），中止本轮以避免误转存`);
          return { ok: false, kind: 'scan-incomplete', files, expected };
        }
        log(` ✓ 二次扫描：${files.length} 个（到底=${isLastScanComplete()}）`);
      }
    }

    const shareKey = normalizeShareKey(location.href);
    const clearFlagAtStart = Number(GM_getValue(GM_CLEAR_FLAG, 0) || 0);
    const savedInfos = healShareRecords(shareKey, files);

    try {
      const recsAll = loadRecords({ consumeClear: false });
      log(` 分享 key：${shareKey}`);
      log(` 记录 keys（${Object.keys(recsAll).length}）：${Object.keys(recsAll).join(', ') || '（空）'}`);
    } catch {}

    const saved = files.filter(f => isFileSaved(f, savedInfos));
    const pending = files.filter(f => !isFileSaved(f, savedInfos));
    const excludeNames = new Set(saved.map(f => f.name));

    log(` 共 ${files.length} 个（已排除文件夹）：已转存 ${saved.length}，待转存 ${pending.length}`);
    for (const f of files) {
      log(` - ${f.name} sizeStr="${f.sizeStr}" mtime="${f.mtime || '-'}" fid="${f.fid || '-'}" → ${isFileSaved(f, savedInfos) ? 'SAVED' : 'PENDING'}`);
    }

    if (files.length > 0 && saved.length === 0) {
      maybeSaveFullResaveDebug(qa, files, savedInfos, {
        source: opts.source || 'child-task',
        clearFlagAtStart, incomplete: false, expected,
      });
    }

    setShareFullCounts(qa, saved.length, files.length);

    if (!pending.length) {
      return { ok: false, kind: 'all-saved', needSave: [], skipped: saved, excludeNames, files };
    }

    try {
      const okPack = ensurePackDirUnchecked(qa, doc);
      log(` ★ 转存前"保存为文件夹"：${okPack ? '已取消/无此项' : '取消失败'}`);
    } catch (e) { warn('取消"保存为文件夹"异常', e); }

    const batches = [pending];
    log(` ★ 全量转存：单批 ${pending.length} 个`);

    return {
      ok: true, kind: 'ready',
      needSave: pending, skipped: saved, excludeNames, files, batches,
    };
  }

  /* ===== 子任务 ===== */
  async function tryHandleChildTask(qa) {
    const shareId = extractShareId(location.href);
    if (!shareId) return false;
    const task = consumeTask(shareId);
    if (!task) return false;

    if (qa.isPaused && qa.isPaused()) {
      log(`⏸ [子任务] ${shareId} 检测到暂停，直接关闭页面`);
      setResult(shareId, { kind: 'paused' });
      setTimeout(() => { try { window.close(); } catch {} }, 300);
      return true;
    }

    log(`★ [子任务] ${shareId} 开始处理`);
    qa.mountPanel();
    qa.setStatus('子任务处理中...', 'running');
    qa.setProgress('-');
    startSharePolling(qa);

    /* 保存弹窗关闭后读不到"转存至"，所以在准备阶段就抓一份，随结果回传给父页 */
    let savePath = '';
    const finish = (kind, extra = {}) => {
      setResult(shareId, { kind, savePath: savePath || readSaveTargetPath(document), ...extra });
      log(`★ [子任务] 结果已写入：${kind}${savePath ? `（转存至 ${savePath}）` : ''}`);
      setTimeout(() => { try { window.close(); } catch {} }, 800);
    };

    let prep;
    try { prep = await prepareShareSave(qa, document, { source: 'child-task' }); }
    catch (e) {
      warn(' 准备失败', e);
      finish('fail', { message: 'prepare-error:' + String(e && e.message || e) });
      return true;
    }

    if (prep.kind === 'no-files') { finish('skip', { message: 'no-files' }); return true; }
    if (prep.kind === 'all-saved') {
      finish('all-saved', { fileCount: prep.files.length, files: prep.files.map(f => f.name) });
      return true;
    }
    if (prep.kind === 'scan-incomplete') {
      warn(` ⛔ [子任务] 扫描不完整（${prep.files.length}/${prep.expected}），中止转存`);
      finish('fail', { message: `scan-incomplete:${prep.files.length}/${prep.expected}` });
      return true;
    }
    if (!prep.ok) {
      finish('fail', {
        message: 'prep-failed:' + prep.kind,
        details: prep.details ? prep.details.map(f => f.name) : [],
      });
      return true;
    }

    /* 保存前抓"转存至"（保存成功后弹窗会关，之后读不到） */
    try {
      savePath = await until(() => readSaveTargetPath(document));
      if (savePath) log(` 转存至：${savePath}`);
      else warn(' ⚠️ 未读到"转存至"路径（.share-path .path-name）');
    } catch {}

    try {
      const exec = await executeBatches(qa, document, prep, { useSelectAll: true });
      const savedFiles = exec.savedFiles || [];
      if (savedFiles.length) {
        const key = normalizeShareKey(location.href);
        const rec = await mergeShareRecord(key, savedFiles);
        log(` 记录已更新：${key} → ${((rec && rec.fileInfos) || []).length} 条`);
      }
      const summary = describeExec(exec);
      const savedBrief = savedFiles.map(f => ({
        name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
        fid: f.fid || '', mtime: f.mtime || '',
      }));
      let kind = 'fail';
      if (summary.kind === 'success') kind = 'success';
      else if (summary.kind === 'partial') kind = 'partial';
      else if (summary.kind === 'empty') kind = 'skip';
      finish(kind, {
        savedFiles: savedBrief,
        fileCount: prep.files.length,
        totalPlanned: summary.total,
        failedCount: summary.failed || 0,
        failedReasons: summary.failedReasons || [],
      });
    } catch (e) {
      warn(' 子任务异常', e);
      finish('fail', { message: String(e && e.message || e) });
    }
    return true;
  }

  /* 只读地看一眼有没有属于自己的任务（不消费，用于待机期间轮询） */
  function peekTask(shareId) {
    if (!shareId) return null;
    let t = null;
    try { t = GM_getValue(GM_TASK_PREFIX + shareId, null); } catch {}
    if (!t) {
      const m = gmGet(GM_TASKS, {}) || {};
      if (m[shareId]) t = m[shareId];
    }
    if (!t || !(t.ts > 0)) return null;
    if (Date.now() - t.ts > TASK_TTL) return null;
    return t;
  }

  /* 分享页进入待机后仍继续等一小段时间的子任务。
   * 场景：后台标签页脚本执行被浏览器推迟 / 父页分批补开，任务可能写得比本页就绪晚。 */
  function watchChildTaskWhileIdle(qa, ms = _1m) {
    const shareId = extractShareId(location.href);
    if (!shareId) return;
    const t0 = Date.now();
    let handled = false;
    const tick = async () => {
      if (handled) return;
      if (Date.now() - t0 > ms) return;
      let task = null;
      try { task = peekTask(shareId); } catch {}
      if (!task) { setTimeout(tick, _1s * 2); return; }
      handled = true;
      log(`★ [子任务] 待机期间检测到任务 ${shareId}，立即接管`);
      try { await tryHandleChildTask(qa); } catch (e) { warn('待机期间子任务处理异常', e); }
    };
    setTimeout(tick, _1s * 2);
  }


  /* 并行转存：一次性（或按 maxConcurrent 分批）打开所有需要的分享页，再统一收结果。
   * 返回 [{url, shareId, result}]，顺序与入参一致；任务/结果按 shareId 独立存键，互不覆盖。 */
  async function saveShareUrlsInParallel(qa, urls, opts = {}) {
    const stagger = Number(opts.stagger) > 0 ? Number(opts.stagger) : 250;
    const cap = Number(opts.maxConcurrent) > 0 ? Number(opts.maxConcurrent) : 0;   /* 0 = 不限 */
    const timeout = Number(opts.timeout) > 0
      ? Number(opts.timeout)
      : (TAB_RESULT_TIMEOUT + PARALLEL_GRACE_MS);

    /* 同一 shareId 只开一次：重复链接会争抢同一个任务键，导致第二个页面永远拿不到任务 */
    const seenSid = new Set();
    const jobs = (urls || []).map(url => ({
      url, shareId: extractShareId(url) || '', result: null, done: false, opened: false,
    }));
    for (const j of jobs) {
      if (!j.shareId) { j.result = { kind: 'fail', message: 'bad-url' }; j.done = true; continue; }
      if (seenSid.has(j.shareId)) {
        j.result = { kind: 'fail', message: 'duplicate-url' };
        j.done = true;
        continue;
      }
      seenSid.add(j.shareId);
    }
    const todo = jobs.filter(j => !j.done);
    log(`★ 并行转存：${todo.length} 个链接，${cap ? `并发上限 ${cap}` : '同时打开全部'}，` +
        `开页间隔 ${stagger}ms，总超时 ${Math.round(timeout / _1s)}s`);

    const openOne = async (j) => {
      /* 必须先写任务再开页：子页脚本一就绪就会 consumeTask，晚写会让它直接进"待机" */
      try {
        clearResult(j.shareId);
        setTask(j.shareId, j.url);
      } catch (e) {
        warn(' 写入子任务失败', e);
        j.result = { kind: 'fail', message: 'set-task-failed' };
        j.done = true;
        return false;
      }
      try {
        /* 保留句柄：子页自己 window.close() 在"并行开多个"时会被浏览器拒绝
         *（不被视为脚本打开的窗口），父页拿句柄关才可靠 */
        j.tab = GM_openInTab(j.url, { active: false, insert: true, setParent: true }) || null;
        j.opened = true;
        return true;
      } catch (e) {
        clearTask(j.shareId);
        j.result = { kind: 'fail', message: 'open-tab-failed' };
        j.done = true;
        return false;
      }
    };
    const closeJobTab = (j) => {
      try {
        const t = j.tab;
        j.tab = null;
        if (!t) return false;
        if (typeof t.close === 'function' && !t.closed) { t.close(); return true; }
      } catch {}
      return false;
    };
    const collect = () => {
      for (const j of jobs) {
        if (j.done || !j.opened || !j.shareId) continue;
        const r = consumeResult(j.shareId);
        if (r) {
          j.result = r; j.done = true;
          const closed = closeJobTab(j);
          log(` ← 收到结果 ${j.shareId}：${r.kind}${closed ? '（已关闭子页）' : ''}`);
        }
      }
    };
    const pausedNow = () => !!(qa && qa.isPaused && qa.isPaused());

    const t0 = Date.now();
    let openedCount = 0;
    /* 首批：不限并发时就是全部 */
    for (const j of todo) {
      if (cap && openedCount >= cap) break;
      if (pausedNow()) break;
      if (await openOne(j)) {
        openedCount++;
        log(` → 打开标签页（${openedCount}/${todo.length}）：${j.url}`);
        await sleep(stagger, true);
      }
    }

    for (;;) {
      collect();
      const notOpened = jobs.filter(j => !j.done && !j.opened);
      if (notOpened.length) {
        if (pausedNow()) {
          for (const x of notOpened) { clearTask(x.shareId); x.result = { kind: 'paused' }; x.done = true; }
          log(`⏸ 暂停，剩余 ${notOpened.length} 个不再打开`);
        } else if (!cap || jobs.filter(j => j.opened && !j.done).length < cap) {
          const j = notOpened[0];
          if (await openOne(j)) {
            openedCount++;
            log(` → 补开标签页（${openedCount}/${todo.length}）：${j.url}`);
            await sleep(stagger, true);
            continue;
          }
        }
      }
      if (jobs.every(j => j.done)) break;
      if (Date.now() - t0 > timeout) {
        const lost = jobs.filter(j => !j.done);
        for (const j of lost) {
          clearTask(j.shareId);
          closeJobTab(j);
          j.result = j.opened ? { kind: 'timeout', message: 'tab-timeout' } : { kind: 'fail', message: 'not-opened' };
          j.done = true;
        }
        warn(` ⚠️ 并行转存超时（${Math.round((Date.now() - t0) / _1s)}s），${lost.length} 个未收到结果`);
        break;
      }
      try {
        const doneN = jobs.filter(j => j.done).length;
        if (qa && qa.setProgress) qa.setProgress(`${doneN} / ${jobs.length}`);
      } catch {}
      await sleep(500, true);
    }

    /* 收尾：任何仍打开的句柄都关掉，避免留下孤儿标签页 */
    for (const j of jobs) closeJobTab(j);

    const kinds = jobs.reduce((m, j) => {
      const k = (j.result && j.result.kind) || 'none';
      m[k] = (m[k] || 0) + 1;
      return m;
    }, {});
    log(`★ 并行转存结束：${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join('，')}` +
        `（耗时 ${Math.round((Date.now() - t0) / _1s)}s）`);
    return jobs;
  }

  /* ===== 页面内刷新 ===== */
  function findListRefreshButton(doc = document) {
    const el = doc.querySelector('.fl-refresh');
    if (el && _isVisible(el)) return el;
    return null;
  }
  async function clickListRefresh(qa, doc = document) {
    const wrap = findListRefreshButton(doc);
    if (!wrap) return false;
    const target = wrap.querySelector('img') || wrap;
    try {
      if (qa && typeof qa.realClick === 'function') qa.realClick(target);
      else target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    } catch (e) {
      try { target.click(); return true; } catch { return false; }
    }
  }

  /* 返回 {ok, refreshed}：
   *   ok=true,  refreshed=true  → 点到了刷新按钮，loading 已结束（或本无 loading）
   *   ok=false, refreshed=false → 没找到刷新按钮，或刷新后 loading 一直不消失 */
  async function clickListRefreshAndWait(qa, doc = document) {
    const ok = await clickListRefresh(qa, doc);
    if (!ok) return { ok: false, refreshed: false };
    const tableWrap = doc.querySelector('.ant-table-wrapper');
    if (!tableWrap) return { ok: true, refreshed: true };
    /* 点完刷新：先等 spin 出现（证明请求真的发出去了），再等它消失（结果已应用到 UI）。
     * 两段都不设上限 —— 刷新是异步的，等的对象是 UI。 */
    await until(() => !!tableWrap.querySelector('.ant-spin-spinning'));
    await until(() => !tableWrap.querySelector('.ant-spin-spinning'));
    return { ok: true, refreshed: true };
  }

  /* ===== 图标 ===== */
  function normalizeIconSig(sig) {
    let s = String(sig ?? '').trim();
    if (!s) return '';
    s = s.replace(/&amp;/g, '&').replace(/^([A-Za-z]+):/, (m, p) => p.toLowerCase() + ':');
    s = s.replace(/^([a-z]+:)\s*["']?/, '$1').replace(/["']\s*$/, '').trim();
    if (/^bg:.*thumb-.*drive\.quark\.cn\//i.test(s) || /^bg:.*\/thumbnail_/i.test(s)) {
      const q = s.indexOf('?');
      return (q >= 0 ? s.slice(0, q) : s).replace(/\/+$/, '');
    }
    const q = s.indexOf('?');
    if (q < 0) return s.replace(/\/+$/, '');
    const base = s.slice(0, q).replace(/\/+$/, '');
    const params = s.slice(q + 1).split('&').filter(Boolean);
    const fidKv = params.find(p => /^fid=/i.test(p));
    if (fidKv) return base + '?' + fidKv;
    return base + '?' + params.slice().sort().join('&');
  }
  function iconFid(sig) {
    const m = normalizeIconSig(sig).match(/[?&]fid=([^&]+)/i);
    return m ? m[1] : '';
  }
  function isIdentifiableIconSig(sig) {
    const s = String(sig ?? '').trim();
    if (!s || /^(svg|cls):/i.test(s)) return false;
    if (!/^(img|bg|url):/i.test(s)) return /^https?:\/\//i.test(s);
    return /thumbnail|\.(png|jpe?g|webp|gif|avif)/i.test(s) || /[?&]fid=/i.test(s);
  }
  function sameIconSig(a, b) {
    if (!isIdentifiableIconSig(a) || !isIdentifiableIconSig(b)) return false;
    const fa = iconFid(a), fb = iconFid(b);
    if (fa || fb) return !!fa && !!fb && fa.toLowerCase() === fb.toLowerCase();
    const na = normalizeIconSig(a), nb = normalizeIconSig(b);
    return !!na && na === nb;
  }
  function stripDedupSuffix(name) {
    let t = String(name ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    let suffix = 0;
    for (let i = 0; i < 5; i++) {
      const m = t.match(/^(.*?)\s*\((\d{1,3})\)(\.[^.]*)$/);
      if (!m || !m[1]) break;
      const n = Number(m[2]) || 0;
      if (n > suffix) suffix = n;
      t = (m[1] + m[3]).trim();
    }
    return { base: t, suffix };
  }
  function normSizeKey(s) {
    try { return normalizeSizeStr(s); } catch { return String(s ?? '').trim().toUpperCase(); }
  }

  let lastMatchReason = '';
  function matchSavedToListRow(saved, rows, savedBefore, opts = {}) {
    const beforeFids = (opts && opts.beforeFids) || null;
    lastMatchReason = '';
    if (!Array.isArray(rows) || !rows.length) return null;
    const savedName = String((saved && saved.name) || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    if (!savedName) return null;
    const savedIcon = normalizeIconSig(saved && saved.iconSig);
    const savedSize = normSizeKey(saved && saved.sizeStr);
    const wantName = getComparableFileName(savedName);
    const mk = (r, how) => ({ row: r, currentName: r.name, base: stripMarkerBlock(r.name).trim(), how });
    const exactCand = [];
    const baseCand = [];
    for (const r of rows) {
      const cur = String(r.name || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      if (!cur) continue;
      if (stripMarkerBlock(cur) !== cur) continue;
      const curKey = getComparableFileName(cur);
      const rs = stripDedupSuffix(cur);
      if (curKey === wantName) { exactCand.push({ r, cur, suffix: rs.suffix }); continue; }
      if (rs.suffix > 0 && getComparableFileName(rs.base) === wantName) baseCand.push({ r, cur, suffix: rs.suffix });
    }
    const exactAlreadySaved = Array.isArray(savedBefore)
    && savedBefore.some(si => isSameFile(si, { name: savedName, sizeStr: (saved && saved.sizeStr) || '', iconSig: (saved && saved.iconSig) || '' }));
    if (isIdentifiableIconSig(savedIcon)) {
      const sameIcon = rows.filter(r => sameIconSig(r.iconSig, savedIcon));
      if (sameIcon.length) {
        if (iconFid(savedIcon)) {
          if (sameIcon.length === 1) return mk(sameIcon[0], 'icon-fid');
        } else {
          const nameOk = r => {
            const cur = String(r.name || '');
            const curKey = getComparableFileName(cur);
            if (curKey === wantName) return true;
            const rs = stripDedupSuffix(cur);
            return rs.suffix > 0 && getComparableFileName(rs.base) === wantName;
          };
          const oldRows = new Set(exactCand.map(c => c.r));
          const byIcon = sameIcon.filter(r => nameOk(r) && !oldRows.has(r));
          if (byIcon.length) {
            const sized = savedSize ? byIcon.filter(r => normSizeKey(r.sizeStr) === savedSize) : [];
            const allSized = byIcon.every(r => !!normSizeKey(r.sizeStr));
            if (savedSize && allSized && sized.length === 1) return mk(sized[0], 'icon');
            if (!savedSize && byIcon.length === 1 && normSizeKey(byIcon[0].sizeStr)) return mk(byIcon[0], 'icon');
          }
        }
      }
    }
    const allCand = exactCand.concat(baseCand);
    const suffixed = exactCand.filter(c => c.suffix > 0).concat(baseCand);
    const pickBySize = list => {
      if (savedSize) {
        const sized = list.filter(c => normSizeKey(c.r.sizeStr) === savedSize);
        if (sized.length) return sized;
      }
      return list;
    };
    const pickMaxSuffix = list => {
      const p = pickBySize(list).slice();
      p.sort((a, b) => b.suffix - a.suffix);
      return p[0];
    };
    if (beforeFids && beforeFids.size && allCand.length) {
      const fresh = allCand.filter(c => c.r && c.r.fid && !beforeFids.has(c.r.fid));
      if (fresh.length) {
        const pick = fresh.length === 1 ? fresh[0] : pickMaxSuffix(fresh);
        return mk(pick.r, 'new-fid');
      }
    }
    if (allCand.length === 1) return mk(allCand[0].r, 'name-only');
    if (exactAlreadySaved && suffixed.length) return mk(pickMaxSuffix(suffixed).r, 'name');
    if (exactCand.length && baseCand.length) { lastMatchReason = 'ambiguous'; return null; }
    const cand = exactCand.length ? exactCand : baseCand;
    if (cand.length) return mk(pickMaxSuffix(cand).r, 'name');
    const hit = rows.find(r => getComparableFileName(r.name) === wantName);
    if (hit) return mk(hit, 'name-only');
    return null;
  }

  function buildRenamePlan(savedByUrl, bd, listRows = [], alreadySaved = [], beforeFids = null) {
    const { map: nameByShare } = collectShareNameMap(bd);
    const items = [];
    const usedFids = new Set();
    const usedRows = new Set();
    const unmatched = [];
    let ambiguous = [];
    const noName = [];
    for (const entry of (Array.isArray(savedByUrl) ? savedByUrl : [])) {
      if (!entry || !Array.isArray(entry.files) || !entry.files.length) continue;
      const acgName = nameByShare.get(entry.url);
      if (!acgName) {
        for (const f of entry.files) {
          const savedName = String((f && f.name) || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
          if (savedName) noName.push(savedName);
        }
        continue;
      }
      for (const f of entry.files) {
        const savedName = String((f && f.name) || '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
        if (!savedName) continue;
        const freeRows = listRows.filter(r => !usedRows.has(r) && !(r.fid && usedFids.has(r.fid)));
        const m = matchSavedToListRow(f, freeRows, alreadySaved, { beforeFids });
        if (!m) {
          if (lastMatchReason === 'ambiguous') ambiguous.push(savedName);
          else unmatched.push(savedName);
          continue;
        }
        if (m.row) { usedRows.add(m.row); if (m.row.fid) usedFids.add(m.row.fid); }
        items.push({ savedName, acgName, currentName: m.currentName, base: m.base, row: m.row, how: m.how });
      }
    }
    if (!items.length) {
      const empty = [];
      empty.unmatched = unmatched; empty.ambiguous = ambiguous; empty.noName = noName;
      return empty;
    }
    const targetByBase = new Map();
    const conflictNames = new Set();
    let tooLong = 0, truncated = 0;
    for (const it of items) {
      if (!it.base) continue;
      const fit = fitAcgName(it.acgName, it.base);
      if (!fit.name) { tooLong++; continue; }
      if (fit.truncated) truncated++;
      const prev = targetByBase.get(it.base);
      if (prev === undefined) { targetByBase.set(it.base, it.acgName); continue; }
      if (prev !== it.acgName) { targetByBase.delete(it.base); conflictNames.add(it.base); }
    }
    if (tooLong) warn(` ⚠️ 改名：${tooLong} 个文件即使用截短后的 acg 名称也放不下，保留原名不改`);
    if (truncated) log(` ★ 改名：${truncated} 个文件的目标名超过夸克 250 上限，acg 名称已自动截短`);
    const out = [];
    const seenOld = new Set();
    ambiguous = [];
    const notRenamed = unmatched.slice();
    for (const it of items) {
      const oldName = it.currentName;
      if (!oldName || seenOld.has(oldName)) { if (oldName) ambiguous.push(oldName); continue; }
      seenOld.add(oldName);
      if (conflictNames.has(it.base)) { ambiguous.push(oldName); continue; }
      const name = targetByBase.get(it.base);
      if (!name) { notRenamed.push(oldName); continue; }
      const baseForTarget = String(it.base || '').trim();
      if (!baseForTarget) { notRenamed.push(oldName); continue; }
      const next = buildRenamedFileName(name, baseForTarget);
      if (!next) { notRenamed.push(oldName); continue; }
      if (!needRename(it.currentName, name)) continue;
      out.push({
        old: oldName, next, acgName: name,
        truncated: fitAcgName(name, baseForTarget).truncated,
        matchedBy: it.how, fid: (it.row && it.row.fid) || '',
      });
    }
    out.unmatched = notRenamed;
    out.ambiguous = ambiguous;
    out.noName = noName;
    return out;
  }

  /* 改名前的同名旧文件清理
   * 场景：转存前没被清掉的旧文件正好占着本次的目标名 → 改名必然撞重名（以前表现为 submit-failed，
   *      手动改也失败；但删掉旧文件后就能改）。这里在改名之前把这类旧文件删掉。
   * 只删同时满足三个条件的行，宁可不删也不误删：
   *   ① 名字与某个改名目标名完全一致（去零宽字符后逐字相等）
   *   ② 该 fid 出现在"转存前快照"里（即转存前就已经存在）
   *   ③ 该 fid 不是本次转存得到的行（不在 plan[].fid 里）
   * 单次最多 20 个，超过就只提示不执行。 */
  async function purgeConflictingOldRows(qa, plan, preRows, doc = document) {
    const out = { deleted: 0, fids: [], names: [], skipped: 0 };
    if (!Array.isArray(plan) || !plan.length) return out;
    if (!Array.isArray(preRows) || !preRows.length) return out;
    if (!qa || typeof qa.deleteFilesByFids !== 'function') return out;

    const preFidSet = new Set(preRows.map(r => String((r && r.fid) || '')).filter(Boolean));
    const newFidSet = new Set(plan.map(p => String((p && p.fid) || '')).filter(Boolean));
    const targetByKey = new Map();
    for (const p of plan) {
      const k = normExactName(p.next);
      if (k) targetByKey.set(k, p);
    }
    if (!targetByKey.size) return out;

    const victims = [];
    for (const r of preRows) {
      const fid = String((r && r.fid) || '');
      if (!fid || !preFidSet.has(fid) || newFidSet.has(fid)) continue;
      const hit = targetByKey.get(normExactName(r.name));
      if (!hit) continue;
      victims.push({ fid, name: String(r.name || ''), target: hit.next, old: hit.old });
    }
    if (!victims.length) return out;

    if (victims.length > 20) {
      warn(` ⚠️ 改名：检测到 ${victims.length} 个同名旧文件（超过 20 个上限），本轮不自动删除，请人工确认`);
      out.skipped = victims.length;
      return out;
    }

    warn(` 🧹 改名：${victims.length} 个目标名已被转存前的旧文件占用，先删旧文件再改名（否则必然撞重名）`);
    for (const v of victims) log(`    - 旧文件：${v.name}（fid ${v.fid.slice(0, 8)}）占用了目标名「${v.target}」`);

    let del = null;
    try { del = await qa.deleteFilesByFids(victims.map(v => v.fid), { tag: 'rename-dup' }); }
    catch (e) { warn(' ⚠️ 改名：删除同名旧文件异常', e); return out; }

    const gone = new Set(victims.map(v => v.fid));
    const still = new Set((del && del.still) || []);
    const removed = victims.filter(v => gone.has(v.fid) && !still.has(v.fid));
    if (removed.length) {
      out.deleted = removed.length;
      out.fids = removed.map(v => v.fid);
      out.names = removed.map(v => v.name);
      log(` 🧹 改名：已删除 ${removed.length} 个同名旧文件`);
      try { await until(() => !isShareTableLoading(doc), 150, 8 * _1s); } catch {}
      await sleep(500, true);
    }
    if (still.size) {
      warn(` ⚠️ 改名：${still.size} 个同名旧文件删除后仍在列表（可能删除被拒），改名可能仍会撞重名`);
    }
    return out;
  }

  function refreshDlRecordsAfterRename(qa, pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return 0;
    /* GM_setValue 是"按脚本"隔离的：桥接直接写 quark_auto_dl_records 对 QuarkAutoAssistant 无效，
     * 必须走它暴露的 API（否则日志说"已同步"，实际记录里的名字还是旧的） */
    if (!qa || typeof qa.renameDlRecordNames !== 'function') {
      warn('⚠️ 夸克助手未提供 renameDlRecordNames，跳过下载记录改名同步');
      return 0;
    }
    try { return qa.renameDlRecordNames(pairs) || 0; }
    catch (e) { warn('⚠️ 同步下载记录失败', e); return 0; }
  }

  /* ===== 全流程 ===== */
  async function runSaveAllFlow(qa, pendingUrlsOverride) {
    let pending;
    if (Array.isArray(pendingUrlsOverride)) {
      pending = pendingUrlsOverride.slice();
      log(`★ [acg 清单模式] 待处理 ${pending.length} 个 URL`);
      for (const u of pending) log(` → ${u}`);
    } else {
      const bd = loadBangumiData();
      if (!bd) { alert('无 bangumiData'); return; }
      /* 手动入口用“已播出”口径：不因资源偏移还没到而漏掉条目 */
      const urls = collectShareUrls(bd, { onlyAired: true });
      const records = loadRecords();
      log('=== 手动触发：队列分析 ===');
      pending = [];
      for (const u of urls) {
        if (records[recordKey(u)]) log(` [已存在] ${u}`);
        else { log(` [待转存] ${u}`); pending.push(u); }
      }
      if (!pending.length) {
        alert(`所有 URL 均已处理完毕（共 ${urls.length} 个）`);
        return;
      }
    }
    if (!pending.length) return;

    acquireBusy();
    log('★ 已标记桥接忙碌，QuarkAutoAssistant 暂停自动下载');

    const savedNamesBefore = collectSavedInfos(loadRecords())
    .map(si => ({
      name: si.name, sizeStr: si.sizeStr, iconSig: si.iconSig,
      fid: si.fid || '', mtime: si.mtime || '',
    }));

    let renameAllConfirmedOut = true;
    let hadRenamePlan = false;

    let preRows = [];
    try {
      preRows = await scanAllRowsByScroll(qa, document, { key: currentCacheKey(), useCache: false, maxMs: 12 * _1s }) || [];
    } catch (e) {
      warn('⚠️ 改名：转存前快照失败', e);
      preRows = qa.scanFileRows(document) || [];
    }
    log(` ★ 改名：转存前列表快照 ${preRows.length} 行`);

    try {
      qa.setStatus('转存中...', 'running');
      let successCount = 0;
      let partialCount = 0;
      let scanIncompleteCount = 0;
      const savedByUrl = [];

      /* 并行：一次性打开全部（或按上限分批）分享页，再统一收结果 */
      let jobs;
      try { jobs = await saveShareUrlsInParallel(qa, pending, { maxConcurrent: PARALLEL_SAVE_LIMIT }); }
      catch (e) { warn('并行转存异常', e); jobs = pending.map(u => ({ url: u, result: { kind: 'fail', message: String(e && e.message || e) } })); }

      for (let i = 0; i < jobs.length; i++) {
        const url = jobs[i].url;
        const r = jobs[i].result || { kind: 'fail', message: 'no-result' };
        log(`--- [${i + 1}/${jobs.length}] ${url} → ${r.kind}`);

        const key = normalizeShareKey(url);
        /* 回写 CD：空间不足不累加 attempts，最多 30 分钟后再试 */
        updateCdAfterResult(key, r);
        if (r.kind === 'success' || r.kind === 'partial') {
          if (r.kind === 'success') successCount++;
          else partialCount++;
          const rec = await mergeShareRecord(key, r.savedFiles || []);
          const merged = (rec && rec.fileInfos) || [];
          if (r.kind === 'partial') warn(`⚠️ 部分成功（${(r.savedFiles || []).length}/${r.totalPlanned}）：${url}`);
          else log(`✅ 已记录 ${merged.length} 条到 ${key}`);
          if (Array.isArray(r.savedFiles) && r.savedFiles.length) {
            savedByUrl.push({
              url: key,
              files: r.savedFiles.map(f => ({
                name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
                fid: f.fid || '', mtime: f.mtime || '',
              })),
            });
          }
        } else if (r.kind === 'all-saved') {
          log(`⏭️ 该 URL 所有文件都已转存：${url}`);
          /* all-saved：重置 CD 避免下次触发被拖长（保留 ep/doneEp，别把“已处理到哪一集”冲掉） */
          try {
            const st = loadCdState();
            if (st[key]) {
              st[key] = { ...st[key], ts: Date.now(), attempts: 0 };
              delete st[key].space;
              gmSet(GM_CD, st);
            }
          } catch {}
        } else if (r.kind === 'paused') {
          log(`⏸ 子任务因暂停直接关闭：${url}`);
          qa.setStatus('已暂停', 'running');
          break;
        } else if (r.kind === 'fail' && r.message && String(r.message).startsWith('scan-incomplete:')) {
          warn(`⚠️ 扫描不完整，跳过本轮转存：${url}（${r.message}）`);
          scanIncompleteCount++;
        } else {
          warn(`⚠️ 结果 ${r.kind}: ${url}`);
        }
      }

      qa.setStatus('转存完成', 'done');
      /* 结果已在本页合并完：立刻同步记录列与下集（不依赖 GM 变更事件，那个事件只发给其它标签页） */
      try { pushRecordNotesToHost(true); } catch (e) { warn('同步记录列失败', e); }
      try { syncNextEpFromRecords(); } catch (e) { warn('同步下集失败', e); }
      qa.setProgress('-');

      if (scanIncompleteCount > 0) {
        warn(`⚠️ ${scanIncompleteCount} 个 URL 因扫描不完整被跳过（未转存，下次重试）`);
      }

      if (successCount + partialCount > 0) {
        log('★ 有新转存，点击页面内刷新按钮触发列表更新...');
        await sleep(500, true);

        const refreshRes = await clickListRefreshAndWait(qa, document);
        if (refreshRes.ok) log('✓ 已点击刷新并等到列表恢复');
        else warn('⚠️ 未找到页面内刷新按钮');

        const savedTotalForSnap0 = savedByUrl.reduce((n, en) => n + ((en && en.files) || []).length, 0);
        const expectedMin = preRows.length + savedTotalForSnap0;
        /* 本轮实际没有新增文件（如全部命中记录缓存）时，不该要求行数增长 */
        let waitRes = savedTotalForSnap0
          ? await waitForListRowsStable(qa, document, expectedMin)
          : { ok: true, count: preRows.length, expectedMin: preRows.length, skipped: true };
        if (!savedTotalForSnap0) log(' ★ 本轮无新增文件（全部已转存），跳过行数等待');

        /* 只有"UI 明确空目录"才值得强制重载：行数不足但非空，多半只是渲染慢，别打断它。
         * 重载后仍用同一套 UI 判据复核，不靠干等。 */
        if (!waitRes.ok && waitRes.count === 0 && waitRes.empty) {
          const reloaded = await hardReloadCurrentDir(qa, document);
          if (reloaded) waitRes = await waitForListRowsStable(qa, document, expectedMin);
        }

        /* 仍无新行 → 把"文件到底存到哪儿去了"讲清楚，别让用户干瞪眼 */
        if (!waitRes.ok) {
          const crumb = readListBreadcrumb(document);
          const savePaths = [...new Set((jobs || [])
            .map(j => (j.result && j.result.savePath) || '')
            .filter(Boolean))];
          warn(` ⚠️ 转存后当前目录仍无新增行：目录「${crumb || '?'}」现有 ${waitRes.count} 行` +
               `${waitRes.empty ? '（UI 显示空目录）' : ''}`);
          if (savePaths.length) {
            const same = savePaths.some(p => crumb && (p === crumb || p.endsWith(crumb) || crumb.endsWith(p)));
            warn(`   子任务保存时显示「转存至：${savePaths.join(' / ')}」` +
                 (same
                   ? '（与当前目录一致 → 说明列表没反映真实结果，或保存并未真正落盘）'
                   : '（与当前目录不一致 → 文件被存到了别处，这就是找不到行的原因）'));
          } else {
            warn('   子任务未回传"转存至"路径（旧版本子页或未读到 .share-path）');
          }
        }

        let plan = [];
        let planBuildOk = true;
        let planUnmatched = [];
        let planAmbiguous = [];
        let planNoName = [];
        let listScanComplete = false;
        try {
          let listRows = [];
          try {
            listRows = await scanAllRowsByScroll(qa, document, { key: currentCacheKey(), useCache: false }) || [];
          } catch (e) {
            warn('⚠️ 改名：全表扫描失败', e);
            listRows = qa.scanFileRows(document) || [];
          }
          const listHint = getShareFileCount(document);
          /* 「共 N 个文件」是整个分享的口径（含各子目录），只能当上界；
           * 真正的判据是"滚到底且未超时"（scanAllRowsByScroll 记录的 _lastScan） */
          const scrolledToBottom = isLastScanComplete();
          listScanComplete = scrolledToBottom || !listHint || listRows.length >= listHint;
          if (!listScanComplete) {
            warn(` ⚠️ 改名：列表扫描不完整（${listRows.length}/${listHint}），改名计划可能不可靠`);
          }
          log(` ★ 改名：列表共扫到 ${listRows.length} 行用于匹配${listHint ? `（提示 ${listHint}）` : ''}`);

          const savedTotalForSnap = savedByUrl.reduce((n, en) => n + ((en && en.files) || []).length, 0);
          const addedRows = listRows.length - preRows.length;
          let beforeFids = null;
          if (preRows.length && addedRows >= 0 && addedRows <= savedTotalForSnap) {
            beforeFids = new Map(preRows.map(r => [r.fid, String(r.name || '')]));
            log(` ★ 改名：使用转存前快照判定新行（${beforeFids.size} 个 fid，新增 ${addedRows} 行）`);
          } else if (preRows.length) {
            warn(` ⚠️ 改名：转存前 ${preRows.length} 行 / 转存后 ${listRows.length} 行 → 不按快照判定新行`);
          }

          plan = buildRenamePlan(savedByUrl, loadBangumiData(), listRows, savedNamesBefore, beforeFids);
          planUnmatched = plan.unmatched || [];
          planAmbiguous = plan.ambiguous || [];
          planNoName = plan.noName || [];

          /* 目标名被"转存前就存在的旧文件"占着时，改名一定撞重名 → 先删旧文件 */
          if (plan.length) {
            try {
              const purged = await purgeConflictingOldRows(qa, plan, preRows, document);
              if (purged.deleted) {
                log(` 🧹 改名：删除 ${purged.deleted} 个同名旧文件后重建行缓存`);
                try { await scanAllRowsByScroll(qa, document, { key: currentCacheKey(), useCache: false, maxMs: 12 * _1s }); } catch {}
                await sleep(300, true);
              }
            } catch (e) { warn(' ⚠️ 改名：清理同名旧文件失败（继续改名）', e); }
          }
        } catch (e) {
          warn('⚠️ 改名计划构建失败', e);
          planBuildOk = false;
        }
        if (!planBuildOk) {
          qa.setStatus('改名计划构建失败，已暂停下载', 'error');
          warn('⛔ 改名计划构建失败：本轮不下载');
        }

        const savedTotal = savedByUrl.reduce((n, en) => n + ((en && en.files) || []).length, 0);
        if (savedTotal && planUnmatched.length) {
          warn(` ⛔ 改名：${planUnmatched.length} 个已转存文件在列表里没找到对应行：${planUnmatched.join('、')}`);
        }
        if (planAmbiguous.length) warn(` ⚠️ 改名：${planAmbiguous.length} 个文件无法唯一判定：${planAmbiguous.join('、')}`);
        if (planNoName.length) warn(` ⚠️ 改名：${planNoName.length} 个文件清单里没有最终名称：${planNoName.join('、')}`);

        if (plan.length && refreshRes.ok) await waitRowsForRename(qa, plan);
        else if (plan.length) warn(` ★ 改名：未成功刷新，直接在当前列表上尝试改名`);

        let renameReport = { renamed: 0, failed: 0, skipped: 0, pairs: [], confirmed: [], failedEntries: [] };
        let renameStepOk = true;
        if (plan.length) {
          try {
            renameReport = await applyListRenames(qa, plan, { waitMs: refreshRes.ok ? 8 * _1s : _1s * 2 });
          } catch (e) {
            warn('⚠️ 改名过程异常', e);
            renameStepOk = false;
          }

          if (renameReport.renamed > 0) {
            const confirmedWithFid = (renameReport.confirmed || []).filter(c => c && c.fid);
            renameReport.pairs = confirmedWithFid.map(c => ({ fid: c.fid, old: c.old, next: c.next }));
            let wroteCount = 0;
            for (const c of confirmedWithFid) {
              try { if (recordFormerNameByFid(c.fid, c.old)) wroteCount++; } catch (e) { warn('⚠️ 写曾用名异常', e); }
            }
            if (wroteCount) log(` ★ 改名：写入曾用名 ${wroteCount} 条`);
            try {
              const n = refreshDlRecordsAfterRename(qa, renameReport.pairs);
              if (n) log(` ★ 改名：同步 ${n} 条下载记录到新名`);
            } catch (e) { warn('⚠️ 同步下载记录失败', e); }
          }
        }

        const confirmedCount = (renameReport.confirmed || []).length;
        const notConfirmed = (renameReport.failed || 0) + (renameReport.skipped || 0);
        if (plan.length || planUnmatched.length || planAmbiguous.length || planNoName.length) {
          log(`★ 改名结果：按完整名确认 ${confirmedCount} / 应改名 ${plan.length + planUnmatched.length + planAmbiguous.length}`
              + (planNoName.length ? `，清单无名称 ${planNoName.length}` : '')
              + (notConfirmed ? `，本次未确认 ${notConfirmed}` : ''));
        }
        if (planNoName.length) qa.setStatus('注意：有文件清单里没有名称，按原名下载', 'running');

        /* 全部确认条件只看"改名结果本身"：
         *   刷新成功 + 计划构建成功 + 改名步骤成功 + 无未匹配/歧义 + 计划内全部按完整名确认。
         * 行数（waitRes）与列表扫描完整性不再当硬闸门 —— preRows 基线会被"转存前没清掉的旧文件"
         * 污染，虚拟滚动下 count 也不准，拿它们卡关会频繁误报"改名未全部确认"
         * （典型：已确认 1/计划 1，却因 列表行数未达预期 1/2 而中止）。 */
        const renameAllConfirmed = planBuildOk && renameStepOk
        && refreshRes.ok
        && planUnmatched.length === 0
        && planAmbiguous.length === 0
        && (renameReport.failedEntries || []).length === 0
        && confirmedCount >= plan.length;
        renameAllConfirmedOut = renameAllConfirmed;
        hadRenamePlan = plan.length > 0 || planUnmatched.length > 0 || planAmbiguous.length > 0;

        /* 行数/扫描完整性只作提示：不阻塞，但要让人看见 */
        if (renameAllConfirmed && (!waitRes.ok || !listScanComplete)) {
          warn(` ℹ️ 行数校验未通过（${waitRes.count}/${waitRes.expectedMin}，扫描完整=${listScanComplete}），`
               + `但计划内 ${confirmedCount} 个已全部按完整名确认 → 继续下载`);
        }

        await sleep(600, true);

        if (renameAllConfirmed) {
          /* 下载不在桥接里做：交给夸克助手，在挂起门被放行后自己执行 */
          releaseBusy();
          log('★ 刷新/改名已确认，准备放行挂起门（自动下载由夸克助手执行）');
        } else {
          const failedList = (renameReport.failedEntries || []).map(e => `${e.old}（${renameReasonText(e.reason)}）`);
          const failedNames = (renameReport.failedEntries || []).map(e => e.old);
          const allBad = [...new Set([...failedNames, ...planUnmatched, ...planAmbiguous])];
          const reasonLines = [];
          if (!refreshRes.ok) reasonLines.push(`页面内刷新未完成（refreshed=${refreshRes.refreshed}）`);
          if (!waitRes.ok) reasonLines.push(`列表行数未达预期（${waitRes.count}/${waitRes.expectedMin}）`);
          if (!listScanComplete) reasonLines.push('改名期间列表扫描不完整');
          if (!planBuildOk) reasonLines.push('改名计划构建失败');
          if (renameReport.failed) reasonLines.push(`改名步骤失败 ${renameReport.failed} 个`);
          if (renameReport.skipped) reasonLines.push(`列表里找不到 ${renameReport.skipped} 个`);
          warn(`⛔ 改名未全部确认（已确认 ${confirmedCount} / 计划 ${plan.length}，未匹配 ${planUnmatched.length}）`);
          if (failedList.length) warn(`   未确认明细：${failedList.join('；')}`);
          if (reasonLines.length) warn(`   附加原因：${reasonLines.join('；')}`);
          qa.setStatus('改名未确认，已暂停下载', 'error');
          alert(`⚠️ 改名未全部确认，已跳过下载并保持本页。\n\n`
                + `已按完整名（含曾用名）确认：${confirmedCount} / 计划 ${plan.length}\n`
                + (reasonLines.length ? `附加原因：${reasonLines.join('；')}\n` : '')
                + (failedList.length ? `未确认：\n  ${failedList.join('\n  ')}\n` : '')
                + (planUnmatched.length ? `列表里没找到对应行（未改名）：${planUnmatched.join('、')}\n` : '')
                + (planAmbiguous.length ? `无法唯一判定是哪一行：${planAmbiguous.join('、')}\n` : '')
                + (planNoName.length ? `清单里没有最终名称（将按原名下载）：${planNoName.join('、')}\n` : '')
                + (allBad.length ? '\n' : '')
                + `可在文件名上手动改名后，重新点「▶️ 转存」。`);
        }

      } else {
        log('无新转存文件，跳过刷新');
      }
      return { hadPlan: hadRenamePlan, allConfirmed: renameAllConfirmedOut };
    } catch (e) {
      warn('⛔ 转存流程异常，本轮不下载', e);
      qa.setStatus('流程异常，已暂停下载', 'error');
      hadRenamePlan = true;
      renameAllConfirmedOut = false;
      throw e;
    } finally {
      if (renameAllConfirmedOut || !hadRenamePlan) releaseBusy();
      else {
        warn('⛔ 改名未全部确认：保持忙碌标志（本页刷新/跳转后自动解除）');
        markBusyKeptForFailure();
      }
    }
  }

  /* ===== 分享页：手动转存当前页 ===== */
  async function runSaveCurrentPage(qa) {
    if (isShareInvalidPage(document)) { alert('当前页无文件（或仅含文件夹）'); return; }
    await ensureTimeDescSort(qa, document);
    const url = normalizeShareKey(location.href);
    const rkey = recordKey(location.href);
    const cacheKey = currentCacheKey();

    let allFiles = (await scanAllRowsByScroll(qa, document, { key: cacheKey, useCache: true }) || []).filter(f => !isFolderFile(f));
    if (!allFiles.length) { alert('当前页无文件（或仅含文件夹）'); return; }

    const expected = getShareFileCount(document);
    if (expected && allFiles.length < expected && !isLastScanComplete()) {
      warn(` ⚠️ 扫描未确认完整（${allFiles.length}/头部 ${expected}），强制重扫一次`);
      await sleep(500, true);
      const retry = (await scanAllRowsByScroll(qa, document, { key: cacheKey, useCache: false, maxMs: 40 * _1s }) || []).filter(f => !isFolderFile(f));
      if (retry.length > allFiles.length) allFiles = retry;
      if (allFiles.length < expected && !isLastScanComplete()) {
        if (!confirm(`⚠️ 扫描仍不完整（${allFiles.length}/头部 ${expected}，可能还没加载完），可能导致漏转存。\n\n继续？`)) return;
      }
    } else if (expected && allFiles.length < expected) {
      warn(` ⚠️ 已扫到底：${allFiles.length} 行 < 头部 ${expected}（头部含文件夹本身/其它目录），按实际继续`);
    }

    const headerState = getHeaderCheckState(document);
    let usingAll, scope;
    if (headerState === 'all' || headerState === 'none' || headerState === 'none-cb') {
      usingAll = true; scope = allFiles;
    } else {
      log(` 表头 partial，滚动收集所有勾选行...`);
      const checkedAll = await scanCheckedRowsByScroll(qa, document, { cacheKey });
      if (!checkedAll.length) { usingAll = true; scope = allFiles; }
      else { usingAll = false; scope = checkedAll; }
    }

    log(`=== 转存当前页 ===`);
    log(` URL: ${url}`);
    log(` 范围: ${usingAll ? `全部 ${allFiles.length} 个` : `勾选 ${scope.length} 个`}`);

    const clearFlagAtStart = Number(GM_getValue(GM_CLEAR_FLAG, 0) || 0);
    const savedInfos = healShareRecords(url, allFiles);
    const scopeSaved = scope.filter(f => isFileSaved(f, savedInfos));
    const scopePending = scope.filter(f => !isFileSaved(f, savedInfos));
    log(` 已转存跳过 ${scopeSaved.length}`);
    log(` 待转存 ${scopePending.length}`);

    if (usingAll && scope.length > 0 && scopeSaved.length === 0) {
      maybeSaveFullResaveDebug(qa, scope, savedInfos, {
        source: 'save-current-page', clearFlagAtStart,
      });
    }

    if (!scopePending.length) {
      alert(`范围内所有文件都已转存（范围 ${scope.length} 个）\n\n跳过（${scope.length}）：${fmtNames(scope.map(f => f.name))}`);
      refreshShareUI(qa);
      await refreshShareFullCounts(qa);
      return;
    }

    try {
      const okPack = ensurePackDirUnchecked(qa, document);
      log(` ★ "保存为文件夹"：${okPack ? '已取消/无此项' : '取消失败'}`);
    } catch {}

    const batches = [scopePending];
    log(` ★ 转存：单批 ${scopePending.length} 个`);

    const msg =
          `范围：${usingAll ? `全部 ${allFiles.length} 个` : `勾选 ${scope.length} 个`}\n` +
          `转存：${scopePending.length} 个` +
          (usingAll && scopePending.length > 1 ? `（单批全选转存）` : '') + `\n` +
          (scopeSaved.length ? `跳过已转存：${scopeSaved.map(f => f.name).join(', ')}\n` : '') +
          `\n继续？`;
    if (!confirm(msg)) return;

    try {
      const prep = { batches, skipped: scopeSaved, needSave: scopePending, files: allFiles };
      const exec = await executeBatches(qa, document, prep, { useSelectAll: usingAll });
      const savedFiles = exec.savedFiles || [];
      if (savedFiles.length) {
        const recs = loadRecords();
        const prev = recs[rkey] || {};
        const merged = Array.isArray(prev.fileInfos) ? prev.fileInfos.slice() : [];
        for (const f of savedFiles) {
          upsertFileInfo(merged, {
            name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
            fid: f.fid || '', mtime: f.mtime || '',
          });
        }
        recs[rkey] = {
          ...prev, ts: Date.now(),
          fileInfos: merged,
        };
        saveRecords(recs);
        log(`✅ 已记录 ${merged.length} 条到 ${url}`);
      }
      const summary = describeExec(exec);
      const total = summary.total || scopePending.length;
      const skippedNames = scopeSaved.map(f => f.name);
      const savedNames = savedFiles.map(f => f.name);
      const failedNames = (exec.batchResults || []).filter(b => !b.recorded).flatMap(b => b.names || []);
      let title;
      if (summary.kind === 'success') {
        title = summary.saved < total ? `⚠️ 全部成功（${summary.saved} / ${total}）` : `✅ 全部成功（${summary.saved} / ${total}）`;
      } else if (summary.kind === 'partial') title = `⚠️ 部分成功：${summary.saved} / ${total}`;
      else if (summary.kind === 'fail') {
        if (summary.failedReasons.includes('space')) title = '❌ 空间不足';
        else if (summary.failedReasons.includes('over_limit')) title = '❌ 超过转存限额';
        else if (summary.failedReasons.includes('check-failed') || summary.failedReasons.includes('still-unchecked')) title = '❌ 勾选状态设置失败';
        else title = `❌ 转存失败：${summary.failedReasons.join(', ') || '未知原因'}`;
      } else title = '⚠️ 未执行任何转存';
      const lines = [title];
      if (skippedNames.length) lines.push('', `跳过已转存（${skippedNames.length}）：${fmtNames(skippedNames)}`);
      if (savedNames.length) lines.push('', `本次转存（${savedNames.length}）：${fmtNames(savedNames)}`);
      if (failedNames.length) lines.push('', `转存失败（${failedNames.length}）：${fmtNames(failedNames)}`);
      alert(lines.join('\n'));
    } catch (e) {
      warn('转存异常：', e);
      alert('❌ 出错：' + (e && e.message || e));
    }
    qa.refreshGray();
    await refreshShareFullCounts(qa);
  }

  /* ===== 标记 / 清除 ===== */
  async function runMarkFlow(qa) {
    await ensureTimeDescSort(qa, document);
    const url = normalizeShareKey(location.href);
    const rkey = recordKey(location.href);
    const cacheKey = currentCacheKey();
    const allFiles = (await scanAllRowsByScroll(qa, document, { key: cacheKey, useCache: true }) || []).filter(f => !isFolderFile(f));
    if (!allFiles.length) { alert('无文件'); return; }
    const headerState = getHeaderCheckState(document);
    let usingAll, scope;
    if (headerState === 'all' || headerState === 'none' || headerState === 'none-cb') {
      usingAll = true; scope = allFiles;
    } else {
      log(` 表头 partial，滚动收集所有勾选行...`);
      const checkedAll = await scanCheckedRowsByScroll(qa, document, { cacheKey });
      if (!checkedAll.length) { usingAll = true; scope = allFiles; }
      else { usingAll = false; scope = checkedAll; }
    }
    const msg = usingAll ? `无勾选，标记全部 ${allFiles.length} 个文件为已转存？` : `标记勾选的 ${scope.length} 个文件为已转存？`;
    if (!confirm(msg)) return;
    const recs = loadRecords();
    const prev = recs[rkey] || {};
    const merged = Array.isArray(prev.fileInfos) ? prev.fileInfos.slice() : [];
    let added = 0;
    for (const f of scope) {
      if (upsertFileInfo(merged, {
        name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
        fid: f.fid || '', mtime: f.mtime || '',
      })) added++;
    }
    recs[rkey] = {
      ...prev, ts: Date.now(),
      fileInfos: merged, manual: true,
    };
    saveRecords(recs);
    refreshShareUI(qa);
    await refreshShareFullCounts(qa);
    const markedNames = scope.map(f => f.name);
    alert(`✅ 已标记 ${scope.length} 个（新增 ${added}，累计 ${merged.length}）\n\n本次标记（${markedNames.length}）：${fmtNames(markedNames)}`);
  }

  async function runClearShareFlow(qa) {
    await ensureTimeDescSort(qa, document);
    const url = normalizeShareKey(location.href);
    const rkey = recordKey(location.href);
    const cacheKey = currentCacheKey();
    const allFiles = (await scanAllRowsByScroll(qa, document, { key: cacheKey, useCache: true }) || []).filter(f => !isFolderFile(f));
    const headerState = getHeaderCheckState(document);
    let usingAll, scope;
    if (headerState === 'all' || headerState === 'none' || headerState === 'none-cb') {
      usingAll = true; scope = allFiles;
    } else {
      log(` 表头 partial，滚动收集所有勾选行...`);
      const checkedAll = await scanCheckedRowsByScroll(qa, document, { cacheKey });
      if (!checkedAll.length) { usingAll = true; scope = allFiles; }
      else { usingAll = false; scope = checkedAll; }
    }
    const recs = loadRecords();
    const rec = recs[rkey];
    if (!rec) { qa.refreshGray(); await refreshShareFullCounts(qa); alert('当前分享无记录'); return; }
    if (usingAll) {
      if (!confirm(`当前分享无勾选，将删除全部记录（共 ${(rec.fileInfos || []).length} 条）？`)) return;
      delete recs[rkey];
      saveRecords(recs);
      refreshShareUI(qa);
      await refreshShareFullCounts(qa);
      alert('已删除全部记录');
      return;
    }
    const existing = Array.isArray(rec.fileInfos) ? rec.fileInfos : [];
    const toRemove = scope.map(f => ({
      name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig,
      fid: f.fid || '', mtime: f.mtime || '',
    }));
    const hitCount = existing.filter(fi => toRemove.some(tr => isSameFile(tr, fi))).length;
    if (!hitCount) { alert(`勾选的 ${scope.length} 个文件无转存记录`); return; }
    if (!confirm(`从记录中移除 ${hitCount} 个勾选文件？（当前记录共 ${existing.length} 条）`)) return;
    const removedInfos = existing.filter(fi => toRemove.some(tr => isSameFile(tr, fi)));
    const removedNames = removedInfos.map(fi => fi.name);
    const keep = existing.filter(fi => !toRemove.some(tr => isSameFile(tr, fi)));
    if (!keep.length) {
      delete recs[rkey];
      alert(`🗑️ 已移除 ${hitCount} 个，记录已清空\n\n本次移除（${removedNames.length}）：${fmtNames(removedNames)}`);
    } else {
      recs[rkey] = { ...rec, ts: Date.now(), fileInfos: keep };
      alert(`🗑️ 已移除 ${hitCount} 个（剩余 ${keep.length} 条）\n\n本次移除（${removedNames.length}）：${fmtNames(removedNames)}`);
    }
    saveRecords(recs);
    refreshShareUI(qa);
    await refreshShareFullCounts(qa);
  }

  /* ===== acg.rip 端 ===== */
  /* 页面连续开着时，要能在“到点”后自己再检查一轮：
   *  - 链接规则行等资源时间（播出 + 资源偏移）
   *  - CD 冷却中的条目等 CD 到期
   * 精确定时只排 6 小时内的；更远的由 5 分钟心跳兜住（进入窗口后会自然排上精确定时）。 */
  let _resourceTriggerTimer = null;
  let _autoCheckHeartbeat = null;
  let _autoCheckScheduledAt = 0;
  const AUTO_CHECK_TICK_MS = 5 * _1m;
  const AUTO_CHECK_HORIZON_MS = 6 * _1h;

  /* 自动触发只属于列表首页（/page/1 视同首页）；其它页面只留手动入口 */
  function isAutoTriggerPage() {
    return location.href.replace('page/1', '').endsWith('.rip/');
  }

  function scheduleAutoCheck(bd) {
    try {
      if (!isAutoTriggerPage()) return;
      if (_resourceTriggerTimer) { clearTimeout(_resourceTriggerTimer); _resourceTriggerTimer = null; }
      const now = Date.now();
      let next = 0, why = '';
      const consider = (t, reason) => {
        if (!(t > now)) return;
        if (!next || t < next) { next = t; why = reason; }
      };
      for (const row of ((bd && Array.isArray(bd.rows)) ? bd.rows : [])) {
        consider(resourceReadyTs(row), '资源时间');
      }
      const state = loadCdState();
      for (const key of Object.keys(state)) consider(cdNextAtOf(state[key]), 'CD 到期');
      if (!next) { _autoCheckScheduledAt = 0; return; }
      const wait = next - now;
      if (wait > AUTO_CHECK_HORIZON_MS) { _autoCheckScheduledAt = 0; return; }   /* 太远：交给心跳，进入 6 小时窗口再精确排 */
      _resourceTriggerTimer = setTimeout(() => {
        _resourceTriggerTimer = null;
        if (!isAutoTriggerPage()) return;
        try { runQuarkAutoTrigger({ quiet: true }); } catch (e) { warn('到点自动检查失败', e); }
      }, Math.max(5 * _1s, wait + 5 * _1s));
      /* 心跳每 5 分钟会重排一次定时器，只有目标时间真的变了才打日志 */
      if (Math.abs(next - _autoCheckScheduledAt) > 5 * _1s) {
        _autoCheckScheduledAt = next;
        log(`⏰ 下次自动检查（${why}）：${new Date(next).toLocaleString()}（约 ${Math.max(1, Math.round(wait / _1m))} 分钟后）`);
      }
    } catch (e) { warn('安排自动检查失败', e); }
  }

  /* 5 分钟心跳：页面一直开着也不会漏掉资源时间 / CD 到期；
   * 同时把夸克侧写好的转存记录同步到表格（面板没开也会更新下集）。 */
  function startAutoCheckHeartbeat() {
    if (_autoCheckHeartbeat) return;
    _autoCheckHeartbeat = setInterval(() => {
      if (!isAutoTriggerPage()) return;
      /* 下集可能刚被推进，先让主脚本重算 _airDate（资源时间按新集数算），再判断是否到点 */
      try { unsafeWindow.acgripApi?.refreshAirDates?.(); } catch {}
      try { runQuarkAutoTrigger({ quiet: true }); } catch (e) { warn('自动检查失败', e); }
      try { pushRecordNotesToHost(true); } catch (e) { warn('同步记录列失败', e); }
      try { syncNextEpFromRecords(); } catch (e) { warn('同步下集失败', e); }
    }, AUTO_CHECK_TICK_MS);
    log(`💓 自动检查心跳已启动（每 ${Math.round(AUTO_CHECK_TICK_MS / _1m)} 分钟）`);
  }

  function runQuarkAutoTrigger(opts = {}) {
    const { force = false, onlyAired = false, quiet = false } = opts;
    const folderId = getFolderId().trim();
    if (!folderId) return { triggered: false, reason: 'no-folder' };
    const bd = loadBangumiData();
    if (!bd || !Array.isArray(bd.rows)) return { triggered: false, reason: 'no-data' };

    /* 先按“有没有下一集”清理 CD：没有下一集（未播出）或已移出清单的条目，
     * 不该再排下一轮，也不该继续显示。等下一集到点后重新开始检查。 */
    try { pruneCdNotInTargets(bd); } catch (e) { warn('清理 CD 失败', e); }
    try { scheduleAutoCheck(bd); } catch (e) { warn(e); }

    /* 自动触发：按“播出时间 + 资源偏移”判断是否到点；
     * 手动触发（force）用更宽的“已播出”口径，避免手动时被资源偏移挡住。 */
    const targets = collectShareTargets(bd, { onlyAired: onlyAired || force });
    if (!targets.length) return { triggered: false, reason: 'no-urls' };
    const state = loadCdState();
    const now = Date.now();
    const need = [];
    let skippedByCD = 0;
    /* CD 按 shareId 归属：带 `#/list/share/<guid>` 的链接与裸链接共用同一条记录，
     * 否则同一条目会占 2 条 CD（且空间不足的 30 分钟重试会失效）。
     * 另外：表格里的“下集”变了（用户手动更新了集数）就不再等 CD，立即重新检查。 */
    for (const t of targets) {
      const s = state[t.key] || { ts: 0, attempts: 0 };
      const epChanged = t.ep > 0 && Number(s.ep) > 0 && Number(s.ep) !== t.ep;
      const cd = Math.min(BASE_CD * Math.pow(2, s.attempts), MAX_CD);
      if (!force && !epChanged && now - s.ts < cd) { skippedByCD++; continue; }
      need.push(t);
    }
    /* 心跳每 5 分钟会调一次；没有待检查项时不打日志，免得刷屏 */
    if (!quiet || need.length) {
      log(`触发${onlyAired ? '(已播出)' : (force ? '(手动)' : '')}：CD 内跳过 ${skippedByCD}，待检查 ${need.length}（共 ${targets.length} 个 URL）`);
    }
    if (!need.length) return { triggered: false, reason: 'all-cd', total: targets.length };
    const touched = new Set();
    for (const t of need) {
      const s = state[t.key] || { ts: 0, attempts: 0 };
      if (!touched.has(t.key)) {
        if (t.ep > 0 && Number(s.ep) > 0 && Number(s.ep) !== t.ep) s.attempts = 0;
        s.ts = now;
        s.attempts = (Number(s.attempts) || 0) + 1;
        if (t.ep > 0) s.ep = t.ep;
        touched.add(t.key);
      }
      state[t.key] = s;
    }
    gmSet(GM_CD, state);
    gmSet(GM_PENDING_URLS, { ts: now, urls: need.map(t => t.url) });
    GM_setValue(GM_AUTO_TRIGGER, now);
    const url = `https://pan.quark.cn/list#/list/all/${folderId}/`;
    GM_openInTab(url, { active: false, insert: true, setParent: true });
    return { triggered: true, count: need.length, total: targets.length };
  }

  /* ===== acg 表格回写：记录列备注 / 下集 =====
   * 主机（acg 主脚本）不感知夸克业务，只暴露 acgripApi 上的通用写接口：
   *   setRecordNotes({ [规则]: { compact, header, lines } })  → 记录列显示只读清单
   *   updateRowNext(rule, next)                                → 改下集并刷新面板/草稿
   * 这里只负责算数据、调接口。 */

  /* 行对应哪个夸克分享：规则/资源里第一个 pan.quark.cn/s/<id> */
  function rowQuarkKey(row) {
    for (const f of ['规则', '资源']) {
      const raw = expandUrl(String((row && row[f]) || '').trim(), row);
      const m = raw.match(/pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/);
      if (m) return m[1];
    }
    return '';
  }

  /* 纯数字文件名（01.mp4 / 12.mkv / 03.ts，允许补零）→ 最大集数；
   * 只要混有一个不是这种命名的文件就返回 0（交给原来的匹配逻辑，不乱推集数）。 */
  function numericEpFromNames(names) {
    const list = (names || []).map(n => String(n || '').trim()).filter(Boolean);
    if (!list.length) return 0;
    let max = 0;
    for (const n of list) {
      const m = n.match(/^0*(\d+)\.(?:mp4|mkv|ts)$/i);
      if (!m) return 0;
      const ep = Number(m[1]);
      if (!Number.isFinite(ep) || ep <= 0) return 0;
      if (ep > max) max = ep;
    }
    return max;
  }

  /* 规则（或资源）里的 ?match=<regexp>：用它从文件名里认集数，捕获组 1 就是集数。
   * 例：#/list/share/<guid>?match=公司职员.EP(\d+)_婚姻与健美字幕组.mp4 */
  function rowMatchRegex(row) {
    for (const f of ['规则', '资源']) {
      const raw = String((row && row[f]) || '').trim();
      const m = raw.match(/[?&]match=([^&#\s]*)/i);
      if (!m) continue;
      let pat = m[1];
      try { pat = decodeURIComponent(pat); } catch {}
      if (!pat) continue;
      try { return new RegExp(pat); } catch { return null; }
    }
    return null;
  }

  /* 用 match 正则从记录文件名（含曾用名）里取集数，取最大值；一个都没匹配到 → 0 */
  function maxEpByRegex(fileInfos, re) {
    let max = 0;
    for (const fi of (fileInfos || [])) {
      const names = [fi && fi.name].concat(Array.isArray(fi && fi.formerNames) ? fi.formerNames : []);
      for (const n of names) {
        const str = String(n || '').trim();
        if (!str) continue;
        let m = null;
        try { m = str.match(re); } catch { continue; }
        if (!m) continue;
        const raw = m[1] != null ? m[1] : m[0];
        const ep = Number(String(raw == null ? '' : raw).replace(/[^\d]/g, ''));
        if (!Number.isFinite(ep) || ep <= 0) continue;
        if (ep > max) max = ep;
        break;
      }
    }
    return max;
  }

  function acgHostApi() {
    try {
      const api = unsafeWindow.acgripApi;
      return api && typeof api === 'object' ? api : null;
    } catch { return null; }
  }

  /* 把每个带夸克分享的行“已转存文件名（未改名）”推给主脚本的记录列 */
  let _notesSig = '';
  function pushRecordNotesToHost(force) {
    const api = acgHostApi();
    if (!api || typeof api.setRecordNotes !== 'function') return 0;
    const bd = loadBangumiData();
    if (!bd || !Array.isArray(bd.rows) || !bd.rows.length) return 0;
    const recs = loadRecords({ consumeClear: false });
    const map = {};
    for (const row of bd.rows) {
      const rule = String((row && row.规则) || '').trim();
      if (!rule) continue;
      const key = rowQuarkKey(row);
      if (!key) continue;
      const rec = recs[recordKey(key)];
      if (!rec || !Array.isArray(rec.fileInfos) || !rec.fileInfos.length) continue;
      /* 只统计视频文件（mp4/mkv/ts），排除字幕/压缩包等非视频条目 */
      const names = videoFileInfos(rec.fileInfos).map(f => (f && f.name) || '').filter(Boolean);
      if (!names.length) continue;
      map[rule] = { compact: `夸克 ${names.length}`, header: '夸克', lines: names };
    }
    const sig = JSON.stringify(map);
    if (!force && sig === _notesSig) return 0;
    _notesSig = sig;
    try { return api.setRecordNotes(map) || 0; } catch { return 0; }
  }

  /* 纯数字文件名时按 torrent 的做法推进“下集”：
   * 最大集数 == 当前下集 → 下集 +1；不等就不动（不会重复加，也不会回退）。 */
  function syncNextEpFromRecords() {
    const api = acgHostApi();
    if (!api || typeof api.updateRowNext !== 'function') return 0;
    let bd = null;
    try { bd = loadBangumiData(); } catch {}
    if (!bd || !Array.isArray(bd.rows) || !bd.rows.length) return 0;
    const recs = loadRecords({ consumeClear: false });
    const updates = [];
    for (const row of bd.rows) {
      const rule = String((row && row.规则) || '').trim();
      if (!rule) continue;
      const key = rowQuarkKey(row);
      if (!key) continue;
      const rec = recs[recordKey(key)];
      if (!rec || !Array.isArray(rec.fileInfos) || !rec.fileInfos.length) continue;
      /* 视频白名单：推进下集只看 mp4/mkv/ts，字幕/压缩包等不参与 */
      const videoInfos = videoFileInfos(rec.fileInfos);
      if (!videoInfos.length) continue;
      /* 有 ?match= 就按它认集数（比如 公司职员.EP(\d+)_字幕组.mp4）；否则走纯数字文件名 */
      const re = rowMatchRegex(row);
      const maxEp = re
        ? maxEpByRegex(videoInfos, re)
        : numericEpFromNames(videoInfos.map(f => f && f.name));
      if (!maxEp) continue;
      const cur = Number(row.下集) || 0;
      if (maxEp !== cur) continue;
      const total = Number(row.最大) || 0;
      if (total > 0 && maxEp + 1 > total) continue;   /* 到总集数就停 */
      updates.push({ rule, next: maxEp + 1, ep: maxEp, name: getAcgDisplayName(row) || key });
    }
    let changed = 0;
    for (const u of updates) {
      let ok = false;
      try { ok = api.updateRowNext(u.rule, u.next) === true; } catch {}
      if (!ok) continue;
      changed++;
      log(`⏭ 下集自动 +1：${u.name}（第 ${u.ep} 集已转存 → ${u.next}）`);
    }
    return changed;
  }

  let _recordsSyncTimer = null;
  function onQuarkRecordsChanged() {
    if (_recordsSyncTimer) return;
    _recordsSyncTimer = setTimeout(() => {
      _recordsSyncTimer = null;
      try { pushRecordNotesToHost(true); } catch (e) { warn('推送记录列失败', e); }
      try { syncNextEpFromRecords(); } catch (e) { warn('同步下集失败', e); }
    }, 800);
  }

  function watchEditPanel() {
    const tryInject = () => {
      const overlay = document.getElementById('gmEditOverlay');
      if (!overlay) return;
      if (!overlay.querySelector('#acgrip-quark-section')) {
        const host = overlay.querySelector('#lastTableHost');
        if (host) injectQuarkSection(host);
      }
      injectTriggerQuarkButton();
    };
    /* acg.rip 用 Turbolinks 做页内跳转：document.body 会被整体替换，
     * 挂在 body 上的观察器会随旧 body 一起失效，导致重建后的面板里没有夸克区/转存按钮。
     * 改挂 documentElement（跨跳转稳定）即可跟上主脚本恢复出来的面板。 */
    new MutationObserver(tryInject).observe(document.documentElement || document.body, { childList: true, subtree: true });
    for (const ev of ['turbolinks:load', 'turbolinks:render', 'popstate', 'pageshow']) {
      document.addEventListener(ev, () => { try { tryInject(); } catch (e) { console.error('[Bridge] tryInject', e); } }, true);
    }
    tryInject();
  }

  function makeQuarkTriggerHandler(onlyAired) {
    return () => {
      try {
        const r = runQuarkAutoTrigger({ force: true, onlyAired });
        if (r && r.triggered) {
          alert(`已打开夸克处理 ${r.count} 个链接${onlyAired ? '（已播出）' : ''}`);
        } else {
          const reasonMap = {
            'no-folder': '未设置夸克文件夹路径', 'no-data': '无 bangumiData',
            'no-urls': onlyAired ? '清单中没有“已播出”且含夸克链接的条目' : '清单中没有夸克链接',
            'all-cd': '所有链接仍在 CD 内',
          };
          alert('未触发：' + (reasonMap[r && r.reason] || (r && r.reason) || '未知原因'));
        }
      } catch (e) { alert('转存触发失败：' + (e && e.message || e)); }
    };
  }

  function injectTriggerQuarkButton() {
    const primary = document.getElementById('openAiredResourceBtn');
    if (!primary) return;

    /* ① 工具条末尾的“转存” */
    const bar = primary.parentElement;
    if (bar && !bar.querySelector('#acgrip-trigger-quark-btn')) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'acgrip-trigger-quark-btn';
      btn.textContent = '转存';
      btn.title = '立即触发夸克转存（忽略 CD）';
      btn.addEventListener('click', makeQuarkTriggerHandler(false));
      bar.appendChild(btn);
    }

    /* ② “转存已播出”挂在每个“转存 / 立即转存”后面。
     * 旧做法挂在“已播出”后面：结果排到了“转存”前面，夸克区那个“立即转存”后面则完全没插。 */
    ensureAiredButtonAfter('acgrip-trigger-quark-btn', 'acgrip-trigger-quark-aired-btn');
    ensureAiredButtonAfter('triggerQuarkBtn', 'acgrip-trigger-quark-aired-btn-section');
    startTriggerTitleTimer();
  }

  function ensureAiredButtonAfter(anchorId, airedId) {
    const anchor = document.getElementById(anchorId);
    if (!anchor || !anchor.parentElement) return;
    const existing = document.getElementById(airedId);
    if (existing && existing.previousElementSibling === anchor) return;
    let btn = existing;
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.id = airedId;
      btn.dataset.acgripAired = '1';
      btn.textContent = '转存已播出';
      btn.title = '立即触发夸克转存：只挑“播出时间已过”的条目（忽略 CD）';
      btn.addEventListener('click', makeQuarkTriggerHandler(true));
    }
    anchor.insertAdjacentElement('afterend', btn);
  }

  /* ===== 转存按钮的悬浮倒计时：资源时间 / CD 到期里最早的那个 ===== */
  let _triggerTitleTid = null;
  function nextAutoTriggerAt() {
    const now = Date.now();
    let next = 0;
    const consider = (t) => { if (t > now && (!next || t < next)) next = t; };
    let bd = null;
    try { bd = loadBangumiData(); } catch {}
    if (bd && Array.isArray(bd.rows)) {
      for (const row of bd.rows) { try { consider(resourceReadyTs(row)); } catch {} }
    }
    try {
      const state = loadCdState();
      for (const key of Object.keys(state)) consider(cdNextAtOf(state[key]));
    } catch {}
    return next;
  }
  function fmtTriggerClock(ts) {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }
  function refreshTriggerTitles() {
    const plain = ['acgrip-trigger-quark-btn', 'triggerQuarkBtn']
      .map(id => document.getElementById(id)).filter(Boolean);
    const aired = [...document.querySelectorAll('button[data-acgrip-aired="1"]')];
    if (!plain.length && !aired.length) return;
    const at = nextAutoTriggerAt();
    const extra = at
      ? `\n下次自动转存：${fmtTriggerClock(at)}（${fmtRemain(at - Date.now())} 后）`
      : '\n下次自动转存：暂无排程（5 分钟心跳检查）';
    for (const b of plain) b.title = '立即触发夸克转存（忽略 CD）' + extra;
    for (const b of aired) b.title = '立即触发夸克转存：只挑“播出时间已过”的条目（忽略 CD）' + extra;
  }
  function startTriggerTitleTimer() {
    refreshTriggerTitles();
    if (_triggerTitleTid) return;
    _triggerTitleTid = setInterval(refreshTriggerTitles, _1s);
  }

  /* ===== CD 明细悬浮提示：悬停插入的 UI（如“CD N”）时，列出正在 CD 的条目与下一次尝试时间 ===== */
  const CD_TIP_ID = 'acgrip-quark-cd-tip';
  const CD_TIP_MAX_ROWS = 12;
  const CD_NAME_TTL = 10 * _1s;
  let _cdTipAnchor = null;
  let _cdTipTimer = null;
  let _cdTipReposition = null;
  let _cdNameCache = { at: 0, idx: null };

  /* 与 runQuarkAutoTrigger 里的 CD 计算保持同一口径 */
  function cdNextAtOf(st) {
    const ts = Number(st && st.ts) || 0;
    if (!ts) return 0;
    const attempts = Math.max(0, Number(st && st.attempts) || 0);
    return ts + Math.min(BASE_CD * Math.pow(2, attempts), MAX_CD);
  }

  function fmtRemain(ms) {
    const sec = Math.max(0, Math.floor(ms / _1s));
    const d = Math.floor(sec / _1d / _1s);
    const h = Math.floor((sec % (_1d / _1s)) / (_1h / _1s));
    const m = Math.floor((sec % (_1h / _1s)) / (_1m / _1s));
    const s = sec % (_1m / _1s);
    if (d > 0) return `${d} 天 ${h} 小时`;
    if (h > 0) return `${h} 小时 ${m} 分`;
    if (m > 0) return `${m} 分 ${s} 秒`;
    return `${s} 秒`;
  }

  function fmtClock(ts) {
    const d = new Date(ts), now = new Date();
    if (isNaN(d.getTime())) return '-';
    const pad = n => String(n).padStart(2, '0');
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    const dayStart = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const deltaDays = Math.round((dayStart(d) - dayStart(now)) / _1d);
    if (deltaDays === 0) return hm;
    if (deltaDays === 1) return `明天 ${hm}`;
    if (deltaDays === -1) return `昨天 ${hm}`;
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  }

  /* 分享链接 → { names, eps }，用来把 CD 里的 URL 还原成条目名
   * （CD 的 key 带 #hash，比对前统一走 normalizeShareKey 去掉 hash） */
  function cdNameIndex() {
    if (_cdNameCache.idx && Date.now() - _cdNameCache.at < CD_NAME_TTL) return _cdNameCache.idx;
    const idx = new Map();
    let bd = null;
    try { bd = loadBangumiData(); } catch {}
    for (const row of ((bd && Array.isArray(bd.rows)) ? bd.rows : [])) {
      if (!row) continue;
      let name = '';
      try { name = getAcgDisplayName(row); } catch {}
      const ep = Number(row['下集']) || 0;
      for (const f of ['资源', '规则']) {
        const raw = String(row[f] || '').trim();
        if (!raw) continue;
        let expanded = raw;
        try { expanded = expandUrl(raw, row); } catch {}
        const re = /pan\.quark\.cn\/s\/([a-zA-Z0-9]+)/g;
        let m;
        while ((m = re.exec(expanded))) {
          const key = `https://pan.quark.cn/s/${m[1]}`;
          let e = idx.get(key);
          if (!e) { e = { names: new Set(), eps: new Set() }; idx.set(key, e); }
          if (name) e.names.add(name);
          if (ep > 0) e.eps.add(ep);
        }
      }
    }
    _cdNameCache = { at: Date.now(), idx };
    return idx;
  }

  /* 统一“待处理”口径：当前**有下一集（已播出）**且这一集还没处理成功的条目数。
   *  - 有下一集：下集播出时间已到（资源偏移未到也算，触发时机会另行等资源时间）；
   *    下一集还没播出 → 不算待处理，也不排 CD；
   *  - 已处理：CD 里记的 doneEp 已覆盖表格里的“下集”（success/partial 由结果回写时记录）；
   *  - 其它口径（CD 冷却 / 本次待触发 / Debug）只在悬浮提示里展开。 */
  function isEpHandled(key, ep, state) {
    if (ep > 0) {
      const st = state && state[key];
      const doneEp = st ? (Number(st.doneEp) || 0) : 0;
      return doneEp >= ep;
    }
    return hasShareRecord(key);
  }

  function collectPendingStats() {
    const bd = loadBangumiData();
    const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : null;
    const pend = gmGet(GM_PENDING_URLS, {}) || {};
    const base = {
      hasData: !!(rows && rows.length),
      total: 0,
      done: 0,
      pending: 0,
      batch: Array.isArray(pend.urls) ? pend.urls.length : 0,
      debug: loadFullResaveDebug().length,
    };
    if (!base.hasData) return base;

    /* 同一分享多行（不同集数）时取最大集数：doneEp 覆盖它才算处理完。
     * 这里用“已播出”口径（不看资源偏移）：刚播完、等资源的那一集同样算待处理，
     * 具体什么时候触发由 shouldIncludeRow（播出时间+偏移）决定。 */
    const byKey = new Map();
    for (const t of collectShareTargets(bd, { onlyAired: true })) {
      const prev = byKey.get(t.key);
      if (!prev || t.ep > prev.ep) byKey.set(t.key, t);
    }
    const state = loadCdState();
    let done = 0;
    for (const [key, t] of byKey) {
      if (isEpHandled(key, t.ep, state)) done++;
    }
    return {
      ...base,
      total: byKey.size,
      done,
      pending: Math.max(0, byKey.size - done),
    };
  }

  function collectCdEntries() {
    const state = loadCdState();
    const now = Date.now();
    const idx = cdNameIndex();
    /* 没有下一集（未播出）或已移出清单的条目不再显示；等下一集到点后重新出现 */
    const active = activeShareKeySet(loadBangumiData());
    const out = [];
    for (const url of Object.keys(state)) {
      const st = state[url];
      if (!st || typeof st !== 'object') continue;
      const key = normalizeShareKey(url);
      if (active.ok && !active.keys.has(key)) continue;
      const meta = idx.get(key) || null;
      const eps = meta ? [...meta.eps].sort((a, b) => a - b) : [];
      const nextAt = cdNextAtOf(st);
      out.push({
        url,
        key,
        name: meta && meta.names.size ? [...meta.names].join(' / ') : '',
        epText: !eps.length ? '' : (eps.length === 1 ? `第 ${eps[0]} 集` : `第 ${eps[0]}~${eps[eps.length - 1]} 集`),
        attempts: Math.max(0, Number(st.attempts) || 0),
        space: !!st.space,
        nextAt,
        remain: nextAt - now,
      });
    }
    /* 正在 CD 的排前面，按“下次尝试时间”升序；已到期的排后面 */
    out.sort((a, b) => {
      const aa = a.remain > 0 ? 0 : 1, bb = b.remain > 0 ? 0 : 1;
      if (aa !== bb) return aa - bb;
      return a.nextAt - b.nextAt;
    });
    return out;
  }

  function ensureCdTip() {
    let el = document.getElementById(CD_TIP_ID);
    if (el && el.isConnected) return el;
    el = document.createElement('div');
    el.id = CD_TIP_ID;
    el.style.cssText = 'position:fixed;z-index:100000;display:none;box-sizing:border-box;'
      + 'max-width:min(560px,calc(100vw - 24px));padding:8px 10px;border-radius:6px;'
      + 'background:#1e1e1e;color:#d4d4d4;border:1px solid #444;color-scheme:dark;'
      + 'box-shadow:0 6px 18px rgba(0,0,0,.65);font-size:11pt;line-height:1.5;'
      + 'font-family:inherit;text-align:left;pointer-events:none;';
    document.body.appendChild(el);
    return el;
  }

  function renderCdTip(el, entries, stats) {
    const now = Date.now();
    const active = entries.filter(e => e.nextAt > now);
    const expired = entries.length - active.length;
    el.textContent = '';
    const add = (text, css) => {
      const d = document.createElement('div');
      if (css) d.style.cssText = css;
      d.textContent = text;
      el.appendChild(d);
      return d;
    };
    /* 面板上只显示统一的“待处理”，其余口径都在这里展开 */
    if (!stats || !stats.hasData) {
      add('待处理 —（清单数据不可用）', 'font-weight:bold;color:#e6e6e6;');
    } else {
      add(`待处理 ${stats.pending} 条（有下一集 ${stats.total} · 已处理 ${stats.done}）`, 'font-weight:bold;color:#e6e6e6;');
    }
    const sub = [`CD 冷却中 ${active.length} 条`];
    if (stats && stats.batch > 0) sub.push(`本次待触发 ${stats.batch} 条`);
    if (stats && stats.debug > 0) sub.push(`Debug ${stats.debug} 条`);
    add(sub.join(' · '), 'color:#9a9a9a;font-variant-numeric:tabular-nums;');

    if (!active.length) {
      add(entries.length ? '当前没有处于 CD 的条目' : '暂无 CD 记录', 'margin-top:5px;color:#dcdcdc;');
    }
    for (const e of active.slice(0, CD_TIP_MAX_ROWS)) {
      const title = e.name ? (e.epText ? `${e.name} · ${e.epText}` : e.name) : e.key;
      add(title, 'margin-top:5px;color:#dcdcdc;word-break:break-all;');
      const bits = [`下次尝试 ${fmtClock(e.nextAt)}（还剩 ${fmtRemain(e.nextAt - now)}）`];
      if (e.attempts > 0) bits.push(`已尝试 ${e.attempts} 次`);
      if (e.space) bits.push('上次因空间不足失败');
      add(bits.join(' · '), 'color:#9a9a9a;font-variant-numeric:tabular-nums;');
    }
    if (active.length > CD_TIP_MAX_ROWS) {
      add(`… 另有 ${active.length - CD_TIP_MAX_ROWS} 个冷却中未显示`, 'margin-top:5px;color:#7f7f7f;');
    }
    if (expired > 0) {
      add(`另有 ${expired} 个已过 CD，下次自动触发会重新检查`, 'margin-top:6px;padding-top:5px;border-top:1px dashed #3a3a3a;color:#7f7f7f;');
    }
  }

  function placeCdTip(el, anchor) {
    const pad = 8;
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth, h = el.offsetHeight;
    let left = r.left;
    if (left + w > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pad - w);
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - pad) top = Math.max(pad, r.top - 6 - h);
    el.style.left = `${Math.round(left)}px`;
    el.style.top = `${Math.round(top)}px`;
  }

  function hideCdTip() {
    _cdTipAnchor = null;
    if (_cdTipTimer) { clearInterval(_cdTipTimer); _cdTipTimer = null; }
    if (_cdTipReposition) {
      window.removeEventListener('scroll', _cdTipReposition, true);
      window.removeEventListener('resize', _cdTipReposition);
      _cdTipReposition = null;
    }
    const el = document.getElementById(CD_TIP_ID);
    if (el) el.style.display = 'none';
  }

  function showCdTip(anchor) {
    if (!anchor) return;
    _cdTipAnchor = anchor;
    const paint = () => {
      const a = _cdTipAnchor;
      if (!a || !a.isConnected || !a.getClientRects().length) { hideCdTip(); return; }
      const el = ensureCdTip();
      el.style.display = 'block';
      el.style.left = '0px';
      el.style.top = '0px';
      renderCdTip(el, collectCdEntries(), collectPendingStats());
      placeCdTip(el, a);
    };
    paint();
    if (_cdTipTimer) clearInterval(_cdTipTimer);
    _cdTipTimer = setInterval(paint, _1s);
    /* 面板内部可滚动：滚动/缩放时立即跟随，不必等下一秒的定时刷新 */
    if (!_cdTipReposition) {
      _cdTipReposition = () => {
        const a = _cdTipAnchor;
        const el = document.getElementById(CD_TIP_ID);
        if (!a || !el || el.style.display === 'none') return;
        placeCdTip(el, a);
      };
      window.addEventListener('scroll', _cdTipReposition, true);
      window.addEventListener('resize', _cdTipReposition);
    }
  }

  function injectQuarkSection(host) {
    const sec = document.createElement('div');
    sec.id = 'acgrip-quark-section';
    sec.style.cssText = 'margin-bottom:10px;padding-bottom:8px;border-bottom:1px dashed #3a3a3a;';
    const folder = getFolderId().trim();
    sec.innerHTML = `
 <label><strong>夸克网盘</strong></label>：
 <button type="button" id="resetQuarkCdBtn">重置 CD</button>
 <button type="button" id="triggerQuarkBtn">立即转存</button>
 <button type="button" id="clearQuarkDebugBtn" title="清空全量重转 Debug，并删除值为 null 的通信残留键">清 Debug</button>
 <span class="hint" id="quarkCdInfo" style="cursor:help;border-bottom:1px dotted #666;"></span>
 <span class="hint" style="margin:2px 0 4px 0;display:block;">
 打开夸克个人页时使用的文件夹路径（留空则不自动触发）。
 </span>
 <input id="inpQuarkFolder" type="text"
 placeholder="81c6136399d64c1b8a7cbb794a238860-来自：分享"
 value="${folder.replace(/"/g, '&quot;')}"
 style="width:100%;box-sizing:border-box;font-family:monospace;">
 `;
    host.parentNode.insertBefore(sec, host);
    try { injectTriggerQuarkButton(); } catch {}
    const inp = sec.querySelector('#inpQuarkFolder');
    const info = sec.querySelector('#quarkCdInfo');
    function refreshInfo() {
      /* 只留一个统一口径：待处理（有下一集、但这一集还没处理成功的条目数）。
       * CD / 已处理 / 本次待触发 / Debug 明细放到悬停提示里。 */
      try { pruneCdNotInTargets(loadBangumiData()); } catch {}
      try { pushRecordNotesToHost(); } catch {}
      try { syncNextEpFromRecords(); } catch {}
      const st = collectPendingStats();
      info.textContent = st.hasData ? `待处理 ${st.pending}` : '待处理 —';
    }
    /* 悬停“待处理”时展开其余口径：有下一集/已处理、CD 冷却条目与下次尝试时间（每秒刷新倒计时） */
    info.addEventListener('mouseenter', () => showCdTip(info));
    info.addEventListener('mouseleave', hideCdTip);
    /* 转存结果由夸克端写 GM，acg 页收不到事件；面板开着时定期刷新一次，别让数字停在旧值 */
    const infoTimer = setInterval(() => {
      if (!info.isConnected) { clearInterval(infoTimer); return; }
      refreshInfo();
    }, 10 * _1s);
    inp.addEventListener('input', () => { GM_setValue(GM_FOLDER, inp.value.trim()); refreshInfo(); });
    inp.addEventListener('blur', () => { inp.value = getFolderId().trim(); refreshInfo(); });
    sec.querySelector('#resetQuarkCdBtn').onclick = () => {
      if (!confirm('重置所有 URL 的检查 CD？')) return;
      gmSet(GM_CD, {}); refreshInfo();
    };
    sec.querySelector('#triggerQuarkBtn').onclick = () => {
      const r = runQuarkAutoTrigger({ force: true });
      alert(r.triggered ? `已打开夸克处理 ${r.count} 个链接` : `未触发：${r.reason}`);
      refreshInfo();
    };
    sec.querySelector('#clearQuarkDebugBtn').onclick = () => {
      const dbg = loadFullResaveDebug().length;
      if (!confirm(`清理调试数据？\n\n全量重转 Debug：${dbg} 条\n以及所有值为 null 的通信残留键`)) return;
      clearFullResaveDebug();
      const n = sweepEmptyCommKeys();
      refreshInfo();
      alert(`已清理：全量重转 Debug ${dbg} 条，空通信键 ${n} 个`);
    };
    refreshInfo();
    try { injectTriggerQuarkButton(); } catch {}
  }

  function registerFullResaveDebugMenu() {
    try {
      GM_registerMenuCommand('🐞 查看全量重转 Debug', () => {
        const arr = loadFullResaveDebug();
        if (!arr.length) { alert('暂无全量重转 Debug'); return; }
        const lines = arr.map((e, i) => {
          const head = `#${i + 1} ${e.time} [${e.source}]`;
          const sum = `文件 ${e.totalFiles}，记录 ${e.savedInfosCount}，记录keys ${e.recordKeysCount}，clearFlag=${e.clearFlag}`;
          const note = e.note || '';
          const first = (e.files || []).slice(0, 3).map(f =>
            `  - ${f.name} (${f.sizeStr || '-'}/${f.mtime || '-'}/${f.fid || '-'}) → ${f.result || ''}`
          ).join('\n');
          return `${head}\n${sum}\n${note}\n${first}`;
        }).join('\n\n');
        alert(lines + '\n\n完整 JSON 见控制台：acgripQuarkBridge.fullResaveDebug()');
      });
      GM_registerMenuCommand('🗑️ 清空全量重转 Debug', () => {
        if (!confirm('清空全量重转 Debug？')) return;
        clearFullResaveDebug();
        alert('已清空');
      });
    } catch {}
  }

  async function initAcgRipSide() {
    /* 顺手做一次通信残留清理（含值为 null 的历史空键），不必等打开夸克页 */
    try { cleanupBridgeComm(); } catch {}
    if (isAutoTriggerPage()) {
      setTimeout(() => { try { runQuarkAutoTrigger(); } catch (e) { warn(e); } }, 5 * _1s);
    }
    /* 页面一直开着也要能到点触发（资源时间/CD 到期），并定期把记录同步进表格 */
    try { startAutoCheckHeartbeat(); } catch (e) { warn('启动自动检查心跳失败', e); }
    /* 子任务在别的标签页写转存记录 → 这里收到 GM 变更：刷新记录列，纯数字文件名顺便推进“下集” */
    try { GM_addValueChangeListener(GM_RECORDS, () => { try { onQuarkRecordsChanged(); } catch (e) { warn(e); } }); } catch {}
    setTimeout(() => {
      try { pushRecordNotesToHost(true); } catch (e) { warn(e); }
      try { syncNextEpFromRecords(); } catch (e) { warn(e); }
    }, 3 * _1s);
    window.addEventListener('acgrip-bangumi-saved', () => {
      try {
        unsafeWindow.acgripApi?.refreshAirDates?.();
        runQuarkAutoTrigger();
        /* 规则/集数可能刚被编辑过：按最新清单重推一次记录列备注 */
        pushRecordNotesToHost(true);
      } catch (e) { warn(e); }
    });
    watchEditPanel();
    try {
      GM_registerMenuCommand('🔄 重置夸克检查 CD', () => { gmSet(GM_CD, {}); alert('已重置。'); });
      GM_registerMenuCommand('🗑️ 清空转存记录', () => {
        if (!confirm('清空所有转存记录？')) return;
        GM_setValue(GM_CLEAR_FLAG, Date.now());
        alert('已发送清空请求。');
      });
      GM_registerMenuCommand('📊 查看状态', () => {
        const st = collectPendingStats();
        const recs = loadRecords({ consumeClear: false });
        const auto = Number(GM_getValue(GM_AUTO_TRIGGER, 0) || 0);
        const cdList = collectCdEntries();
        const cdActive = cdList.filter(e => e.nextAt > Date.now()).length;
        alert(
          `待处理：${st.hasData ? `${st.pending} 条（有下一集 ${st.total}，已处理 ${st.done}）` : '清单数据不可用'}\n` +
          `CD：${cdList.length} 个 URL（冷却中 ${cdActive}）\n` +
          `本次待触发：${st.batch} 项\n` +
          `转存记录：${Object.keys(recs).length} 条\n` +
          `自动触发标记：${auto ? new Date(auto).toLocaleTimeString() : '无'}\n` +
          `全量重转 Debug：${st.debug} 条`
        );
      });
    } catch {}
    registerFullResaveDebugMenu();
    setTimeout(() => { try { sweepObsoleteRecords(); } catch (e) { warn('过期清理失败', e); } }, 2 * _1s);
    setInterval(() => { try { sweepObsoleteRecords(); } catch (e) { warn('过期清理失败', e); } }, 6 * _1h);
    try {
      unsafeWindow.acgripQuarkBridge = {
        version: '1.7.0',
        trigger: (opts = {}) => runQuarkAutoTrigger({ force: opts.force !== false }),
        status: () => {
          const state = loadCdState();
          const recs = loadRecords({ consumeClear: false });
          const stp = collectPendingStats();
          return {
            todo: stp.pending,
            list: stp.total,
            doneInList: stp.done,
            cd: Object.keys(state).length,
            saved: Object.keys(recs).length,
            pending: stp.batch,
            fullResaveDebug: stp.debug,
          };
        },
        fullResaveDebug: () => loadFullResaveDebug(),
        clearFullResaveDebug: () => clearFullResaveDebug(),
        cdEntries: () => collectCdEntries(),
        /* 调试/手动用：把记录列备注和下集同步立刻跑一遍 */
        syncAcgTable: () => {
          const n = pushRecordNotesToHost(true);
          const m = syncNextEpFromRecords();
          return { notes: n, nextEp: m };
        },
        /* 自动检查状态：心跳是否在跑、下一次定时检查排到什么时候 */
        autoCheck: () => ({
          page: isAutoTriggerPage(),
          heartbeat: !!_autoCheckHeartbeat,
          nextAt: _autoCheckScheduledAt || 0,
          nextText: _autoCheckScheduledAt ? new Date(_autoCheckScheduledAt).toLocaleString() : '',
        }),
      };
    } catch (e) { warn('暴露 acgripQuarkBridge 失败', e); }
    log('已启动（acg.rip 端）');
  }

  /* ===== 夸克端入口 ===== */
  async function waitForQA(timeout = 10 * _1s) {
    /* 探测型：QA 脚本没装/未启用时，等不到也要能返回 null（否则子页永远不处理任务） */
    return await untilMaybe(() => {
      const qa = unsafeWindow.quarkAssistant;
      return qa && qa.isReady && qa.isReady() ? qa : null;
    }, timeout);
  }

  function isQAVersionOk(qa) {
    const ver = String((qa && qa.version) || '');
    const m = ver.match(/^(\d+)\.(\d+)\.(\d+)/);
    if (!m) return { ok: false, ver, reason: 'cannot-parse' };
    const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const [ra, rb, rc] = MIN_QA_VERSION;
    if (a > ra) return { ok: true, ver };
    if (a < ra) return { ok: false, ver, reason: `需要 ≥${ra}.${rb}.${rc}` };
    if (b > rb) return { ok: true, ver };
    if (b < rb) return { ok: false, ver, reason: `需要 ≥${ra}.${rb}.${rc}` };
    if (c >= rc) return { ok: true, ver };
    return { ok: false, ver, reason: `需要 ≥${ra}.${rb}.${rc}` };
  }

  /* ===== 挂起门（夸克助手 unsafeWindow 上的内存标记，不落盘） ===== */
  function getGate() {
    try {
      const qa = unsafeWindow.quarkAssistant;
      const g = (qa && qa.gate) || unsafeWindow[GATE_KEY];
      if (g && typeof g.waitReady === 'function' && typeof g.release === 'function') return g;
    } catch {}
    return null;
  }

  /* 声明"本次是 acg 唤起"：写 sessionStorage（同标签页共享） + 通知门 */
  function markAcgInvoked(tag) {
    try { sessionStorage.setItem(ACG_FLAG_KEY, '1'); } catch {}
    const g = getGate();
    if (g) { try { g.attach(tag); } catch (e) { warn('门 attach 失败', e); } }
    return g;
  }

  /* 步骤 3：等夸克助手挂起（清理完成）标记 */
  async function waitGateReady(tag) {
    const g = getGate();
    if (!g) {
      warn(`⛔ [${tag}] 夸克助手未提供挂起门（需要 QuarkAutoAssistant ≥${MIN_QA_VERSION.join('.')}）`);
      return { ok: false, reason: 'gate-missing', gate: null };
    }
    const verCheck = isQAVersionOk(unsafeWindow.quarkAssistant);
    if (!verCheck.ok) {
      warn(`⛔ [${tag}] 夸克助手版本过低：${verCheck.ver}（${verCheck.reason}）`);
      return { ok: false, reason: 'version-too-old', gate: g };
    }
    try { g.attach(tag); } catch {}
    warn(`★ [${tag}] 等待挂起标记（清理完成）...`);
    const t0 = Date.now();
    const st = await g.waitReady(GATE_WAIT_MS);
    if (!st) {
      warn(`⛔ [${tag}] 等待挂起标记超时（${Math.round((Date.now() - t0) / _1s)}s）`);
      return { ok: false, reason: 'gate-timeout', gate: g };
    }
    warn(`★ [${tag}] 挂起门：state=${st.state}，round=${st.round}，note=${st.note || '-'}` +
         `（等待 ${Math.round((Date.now() - t0) / _1s)}s）`);
    if (st.state !== 'ready') return { ok: false, reason: 'gate-' + st.state, gate: g, snap: st };
    if (st.cleanup && st.cleanup.ok !== true) {
      warn(`⛔ [${tag}] 挂起门是"降级放行"（清理未完成：${st.cleanup.reason || '?'}），不打开子任务`);
      return { ok: false, reason: 'gate-degraded', gate: g, snap: st };
    }
    return { ok: true, gate: g, snap: st };
  }

  let _autoRunning = false;
  async function handleAutoTriggerIfAny(qa) {
    if (_autoRunning) { log('自动触发：已有任务在跑，跳过'); return false; }
    const autoTs = Number(GM_getValue(GM_AUTO_TRIGGER, 0) || 0);
    if (!(autoTs > 0)) return false;
    if ((Date.now() - autoTs) >= AUTO_TTL) { log('自动触发：标记已过期，跳过'); return false; }
    /* ★ 只有"acg 触发之后才打开"的标签页才有资格消费这个标记。
     * 自动触发标记是 GM 值，所有已打开的夸克个人页都在监听 GM 变更：
     * 用户手动开着的个人页会先于 acg 新开的页面收到变更并抢着消费，
     * 结果就是"不是 acg 打开的页面也在跑转存流程"。
     * 用页面导航时间区分：老页面 timeOrigin < 触发时间，直接放行给新页面。 */
    const navTs = (() => {
      try {
        if (performance && typeof performance.timeOrigin === 'number' && performance.timeOrigin > 0) return performance.timeOrigin;
        if (performance && performance.timing && performance.timing.navigationStart) return performance.timing.navigationStart;
      } catch {}
      return 0;
    })();
    if (navTs > 0 && navTs < autoTs - 3 * _1s) {
      log(`自动触发：本页在触发前 ${Math.round((autoTs - navTs) / _1s)}s 就已打开，不消费（留给 acg 打开的页面）`);
      return false;
    }
    _autoRunning = true;
    try {
      const ts2 = Number(GM_getValue(GM_AUTO_TRIGGER, 0) || 0);
      if (ts2 !== autoTs) { log('自动触发：已被其他标签页消费，跳过'); return false; }
      /* 步骤 2：夸克端开始，清理标识 */
      GM_setValue(GM_AUTO_TRIGGER, 0);
      markAcgInvoked('auto-trigger');
      warn('★ 自动触发：开始处理（已消费标记）');

      if (qa.isPaused && qa.isPaused()) {
        warn('⏸ 自动任务：暂停中，关闭页面');
        try { const g = getGate(); g && g.abort('paused'); } catch {}
        setTimeout(() => { try { window.close(); } catch {} }, 300);
        return true;
      }

      const pack = gmGet(GM_PENDING_URLS, null);
      const urls = (pack && Array.isArray(pack.urls)) ? pack.urls : null;
      if (!urls || !urls.length) {
        warn('自动触发但 pending_urls 为空，跳过');
        try { const g = getGate(); g && g.abort('no-urls'); } catch {}
        return true;
      }

      /* 步骤 3：等 QA 挂起标记 */
      const wg = await waitGateReady('auto-trigger');
      if (!wg.ok) {
        warn(`⛔ 挂起门未就绪（${wg.reason}），本轮不打开子任务`);
        try { qa.setStatus && qa.setStatus(`清理未就绪(${wg.reason})`, 'error'); } catch {}
        if (wg.gate) { try { wg.gate.abort(wg.reason); } catch {} }
        return true;
      }

      /* 步骤 4：依次执行子任务（个人页在此等待） */
      warn(`★ 开始 ${urls.length} 个链接的子任务`);
      let flow = null;
      try { flow = await runSaveAllFlow(qa, urls); }
      catch (e) { warn('自动转存流程异常', e); }

      /* 步骤 6：移除 QA 挂起标志 */
      const g = wg.gate;
      if (flow && flow.allConfirmed === true) {
        warn('★ 子任务完成（含刷新/改名确认），放行挂起门 → 夸克助手执行自动下载');
        releaseBusy();
        try { g.release({ source: 'acg-trigger', urls: urls.length }); } catch (e) { warn('release 失败', e); }
        return true;
      }
      warn('⛔ 未确认子任务完成，保持本页（不放行挂起门）');
      releaseBusy();
      try { g.abort((flow && flow.reason) || 'flow-unconfirmed'); } catch {}
      return true;
    } finally {
      _autoRunning = false;
    }
  }

  /* 桥接端 collectApiLinks：修复 filename=+（复用 QA 的修复函数） */

  async function initQuarkSide() {
    cleanupBridgeComm();
    const qa = await waitForQA();
    if (!qa) { warn('quarkAssistant 未就绪'); return; }
    log('quarkAssistant 就绪 v' + qa.version);

    registerFullResaveDebugMenu();

    const isChild = await tryHandleChildTask(qa);
    if (isChild) {
      log('★ 子任务已处理，本标签页即将关闭');
      return;
    }

    const isShare = qa.isSharePage();
    const isList = qa.isListPage();

    if (isShare) {
      qa.mountPanel();
      qa.setActions([
        { label: '📥 转存当前页', color: '#13c2c2', onclick: () => runSaveCurrentPage(qa) },
        { label: '🏷️ 标记', color: '#da9328', onclick: () => runMarkFlow(qa) },
        { label: '🗑️ 清除当前记录', color: '#cc3235', onclick: () => runClearShareFlow(qa) },
      ]);
      qa.setProgressLabel('已转存');
      qa.setStatus('待机（分享页）');
      qa.setProgress('-');
      startSharePolling(qa);
      ensureTimeDescSort(qa, document).then(async (r) => {
        log(`★ 分享页初始化排序结果：${JSON.stringify(r)}`);
        if (r && r.ok && r.method !== 'already') {
          await until(() => !isShareTableLoading(document), 150, 15 * _1s);
          refreshShareUI(qa);
        }
      });
      (async () => {
        await until(() => !isShareTableLoading(document), 150, 20 * _1s);
        refreshShareUI(qa);
        log(`★ 分享页初始化（可见区）：扫描 ${qa.scanFileRows(document).length}`);
      })();
      log(`★ 分享页初始化（等待用户操作 / 子任务触发）`);
      watchChildTaskWhileIdle(qa);
    } else if (isList) {
      qa.setActions([
        {
          label: '▶️ 转存', color: '#09AAFF',
          title: '等夸克助手清理完成（挂起门就绪）后，逐条转存；刷新后按 acg 名称+原始文件名改名；确认后放行挂起门',
          onclick: async () => {
            warn('★ [manual-trigger] 用户点击「▶️ 转存」，先等挂起门就绪');
            markAcgInvoked('manual-trigger');
            const wg = await waitGateReady('manual-trigger');
            if (!wg.ok) {
              alert(`清理未就绪：${wg.reason}\n请检查控制台 [桥接]/[夸克助手] 日志。`);
              return;
            }
            let flow = null;
            try { flow = await runSaveAllFlow(qa, null); }
            catch (e) { warn('⚠️ [manual-trigger] 转存异常', e); }
            const g = wg.gate;
            if (flow && flow.allConfirmed === true) {
              releaseBusy();
              try { g.release({ source: 'manual-trigger' }); } catch {}
            } else {
              releaseBusy();
              try { g.abort((flow && flow.reason) || 'manual-unconfirmed'); } catch {}
            }
          },
        },
        // {
        //   label: '🏷️ 测试改名', color: '#da9328',
        //   title: '对当前可见的第一个文件试改名（用 acg名称+原始文件名 的新格式）',
        //   onclick: () => runRenameSmokeTest(qa),
        // },
        // {
        //   label: '🔍 改名诊断', color: '#8c8c8c',
        //   title: '只报告改名入口的 DOM/按钮/勾选状态，不改动任何文件',
        //   onclick: () => runRenameDiagnose(qa),
        // },
      ]);
      qa.setStatus('待机（个人页）');
      try {
        GM_addValueChangeListener(GM_AUTO_TRIGGER, (name, oldVal, newVal, remote) => {
          if (!remote) return;
          const ts = Number(newVal) || 0;
          if (ts <= 0) return;
          if (Date.now() - ts > AUTO_TTL) return;
          setTimeout(() => {
            handleAutoTriggerIfAny(qa).catch(e => warn('自动触发处理异常', e));
          }, 500);
        });
        log('已注册 GM_AUTO_TRIGGER 监听（跨标签页即时触发）');
      } catch (e) { warn('注册 GM_AUTO_TRIGGER 监听失败', e); }
      await handleAutoTriggerIfAny(qa);
    }
    log('已启动（夸克端）');
  }

  if (IS_QUARK) initQuarkSide();
  else if (IS_ACGRIP) initAcgRipSide();
})();