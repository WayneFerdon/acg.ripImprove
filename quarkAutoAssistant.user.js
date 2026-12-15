// ==UserScript==
// @name         QuarkAutoAssistant
// @namespace    quark-auto-save
// @version      6.5.0
// @description  夸克网盘平台层：个人页清理（等列表就绪 → 滚动全量统计 → 删过期文件 → 逐条复核后清记录）→ unsafeWindow 挂起门 → 恢复后全量下载 → acg 唤起时走完下载即关页（不等 FDM）；FDM 完成后的云端删除走后台异步轮询。清记录有三道保险（删除结果可信才清、连续两轮确认缺失才清、全程审计留痕）；含 FDM 本地桥（127.0.0.1:8732）、UI、DOM 工具、暂停控制（转存逻辑交给桥接脚本）
// @match        https://pan.quark.cn/*
// @downloadURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/quarkAutoAssistant.user.js
// @updateURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/quarkAutoAssistant.user.js
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  const PREFIX = '[夸克助手]';
  const GM_DL_RECORDS = 'quark_auto_dl_records';
  const _1s = 1000, _1m = 60 * _1s, _1h = 60 * _1m, _1d = 24 * _1h, _1w = 7 * _1d;
  const DL_TTL = _1d;   /* 只用于保留期（删过期文件+清记录），不参与"是否已下载"判断 */
  const THROTTLE = 5 * _1s;
  const BUSY_KEY = 'acgrip_bridge_busy';
  const PAUSE_KEY = 'quark_auto_pause_state';
  /* 跨脚本（同标签页）通信：只放 sessionStorage，不落盘 */
  const ACG_FLAG_KEY = 'acgrip_acg_invoked';
  const GATE_KEY = '__acgripQuarkGate';

  /* 流程参数 */
  const LIST_WAIT_MS = 45 * _1s;      // 等列表就绪
  const NOT_ACG_GRACE_MS = 5 * _1s;   // 非 acg 唤起时，留给桥接自报身份的时间
  const CLOSE_DELAY_MS = 5 * _1s;     // 下载触发后关页延时

  /* FDM（AutoCleanOrMoveFDMCache.pyw）本地桥：拿到"下载已完成"的信号后删云端文件 */
  const FDM_BRIDGE = 'http://127.0.0.1:8732';
  const FDM_POLL_MS = _1m;        // 后台轮询间隔（FDM 完成 → 删云端，异步）
  const FDM_ERR_POLL_MS = _1m;    // FDM 失败（HttpError/412）→ 清记录重下的轮询间隔
  /* FDM 已完成、但本地没有对应下载记录、列表里也确实没有的项：
   * 不立刻 ack（怕误删），先记账，满 7 天且列表确认干净后才 ack 掉，避免永远挂着。 */
  const GM_FDM_UNMATCHED = 'quark_fdm_unmatched';
  const FDM_UNMATCHED_TTL_MS = _1w;
  /* 清记录的三道保险：
   *   GM_DL_MISSING   "文件已不在列表"必须连续两轮（间隔 ≥ 10 分钟）都确认才清，
   *                   单轮扫描漏行 / 假空目录不会造成误清；
   *   GM_CLEAR_AUDIT  每次清记录留痕（原因、fid、文件名、目录），出事可倒查。 */
  const GM_DL_MISSING = 'quark_dl_missing';
  const GM_CLEAR_AUDIT = 'quark_clear_audit';
  const MISSING_MIN_GAP_MS = 10 * _1m;

  const log = (...a) => console.log(PREFIX, ...a);
  const warn = (...a) => console.warn(PREFIX, ...a);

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

  async function sleep(ms, subsecond) {
    if (!ms || ms <= 0) return;
    if (!subsecond || ms >= _1s) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    ms = Math.max(ms, 50);
    return _getTimerWorker()(ms);
  }

  async function until(condition, delay, maxWaitMs, opts = {}) {
    const pollMs = delay === 0 ? 0 : Math.max(50, delay ?? 50);
    const waitMs = Number(maxWaitMs) > 0 ? Number(maxWaitMs) : 0;
    const throwOnTimeout = opts.throwOnTimeout === true;
    const t0 = Date.now();
    for (;;) {
      const result = await condition();
      if (result) return result;
      if (waitMs > 0 && Date.now() - t0 >= waitMs) {
        if (throwOnTimeout) throw new Error(`until 超时：${waitMs}ms`);
        return null;
      }
      await sleep(pollMs, true);
    }
  }

  async function untilStrict(condition, delay, maxWaitMs) {
    return await until(condition, delay, maxWaitMs, { throwOnTimeout: true });
  }

  async function untilOrGiveUp(condition, delay, maxWaitMs) {
    try {
      return { ok: true, result: await until(condition, delay, maxWaitMs, { throwOnTimeout: true }) };
    } catch {
      return { ok: false, result: null };
    }
  }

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

 /* ===== 暂停控制 ===== */
  function isPaused() {
    try { return GM_getValue(PAUSE_KEY) === '1'; } catch { return false; }
  }
  function setPaused(v) {
    try { GM_setValue(PAUSE_KEY, v ? '1' : '0'); } catch {}
    log(v ? '⏸ 暂停标志已写入' : '▶ 恢复标志已写入');
  }
  async function waitWhilePaused() {
    if (!isPaused()) return;
    setStatus('已暂停', 'running');
    log('⏸ 已暂停，等待恢复...');
    while (isPaused()) await sleep(400, true);
    setStatus('继续中...', 'running');
    log('▶ 已恢复');
  }

  function isBridgeBusy() {
    try { return sessionStorage.getItem(BUSY_KEY) === '1'; } catch { return false; }
  }

 /* ===== 页面识别 ===== */
  function isListPage() { return location.pathname.startsWith('/list'); }
  function isSharePage() { return /^\/s\/[a-zA-Z0-9]+/.test(location.pathname); }

 /* ===== 面板 ===== */
  let uiRefs = null;
  let _builtinActions = [];
  let _externalActions = [];

  function mountPanel() {
    if (uiRefs) return uiRefs;
    if (!document.body) return null;
    const panel = document.createElement('div');
    panel.id = 'quark-auto-panel';
    panel.innerHTML = `
      <div class="qap-header">
        <span class="qap-title">夸克助手</span>
        <span class="qap-toggle" title="折叠/展开">−</span>
      </div>
      <div class="qap-body">
        <div class="qap-row"><span class="qap-label">状态</span><span class="qap-status">待机</span></div>
        <div class="qap-row"><span class="qap-label">进度</span><span class="qap-progress">-</span></div>
        <div class="qap-actions" id="qap-actions"></div>
      </div>`;
    const style = document.createElement('style');
    style.textContent = `
      #quark-auto-panel{position:fixed;right:20px;bottom:20px;width:260px;background:#fff;border:1px solid #e0e0e0;border-radius:10px;box-shadow:0 6px 24px rgba(0,0,0,0.12);font-family:"PingFang SC","Microsoft YaHei",sans-serif;font-size:12px;color:#333;z-index:2147483646;user-select:none;overflow:hidden}
      #quark-auto-panel.collapsed .qap-body{display:none}
      #quark-auto-panel .qap-header{display:flex;justify-content:space-between;align-items:center;padding:8px 12px;background:#09AAFF;color:#fff;font-weight:600}
      #quark-auto-panel .qap-toggle{cursor:pointer;padding:0 6px;font-weight:700}
      #quark-auto-panel .qap-body{padding:10px 12px}
      #quark-auto-panel .qap-row{display:flex;justify-content:space-between;padding:3px 0;line-height:1.6}
      #quark-auto-panel .qap-label{color:#888}
      #quark-auto-panel .qap-status{font-weight:600}
      #quark-auto-panel .qap-status.running{color:#09AAFF}
      #quark-auto-panel .qap-status.done{color:#52c41a}
      #quark-auto-panel .qap-status.error{color:#cc3235}
      #quark-auto-panel .qap-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
      #quark-auto-panel .qap-actions:empty{display:none}
      #quark-auto-panel .qap-btn{flex:1 1 46%;padding:6px 0;border:none;border-radius:5px;cursor:pointer;font-size:12px;color:#fff;background:#09AAFF}
      #quark-auto-panel .qap-btn:hover{opacity:.85}
      .qap-grayed .filename-text,.qap-grayed .filename-text *,.qap-grayed .file-name,.qap-grayed .file-name *{color:#999!important;opacity:.65!important}
      .qap-grayed .file-icon,.qap-grayed .file-icon *,.qap-grayed img{filter:grayscale(1)!important;opacity:.5!important}
      #quark-share-progress{position:fixed;right:24px;top:100px;z-index:2147483645;padding:8px 14px;background:rgba(0,0,0,0.75);color:#fff;border-radius:6px;font-size:13px;font-family:"PingFang SC","Microsoft YaHei",sans-serif;pointer-events:none;user-select:none;display:none}
      #quark-share-progress .num{color:#52c41a;font-weight:700;font-size:15px;margin:0 3px}
      #quark-share-progress.all-done .num{color:#faad14}
    `;
    document.head.appendChild(style);
    document.body.appendChild(panel);

    uiRefs = {
      panel,
      status:   panel.querySelector('.qap-status'),
      progress: panel.querySelector('.qap-progress'),
      actions:  panel.querySelector('#qap-actions'),
      toggle:   panel.querySelector('.qap-toggle'),
    };
    uiRefs.toggle.onclick = () => {
      panel.classList.toggle('collapsed');
      uiRefs.toggle.textContent = panel.classList.contains('collapsed') ? '+' : '−';
    };
    renderActions();
    return uiRefs;
  }

  function setStatus(text, cls = '') {
    if (!uiRefs) return;
    uiRefs.status.textContent = text;
    uiRefs.status.className = 'qap-status ' + cls;
  }
  function setProgress(p) {
    if (!uiRefs) return;
    uiRefs.progress.textContent = p;
  }
  function renderActions() {
    if (!uiRefs) return;
    uiRefs.actions.innerHTML = '';
    const all = [..._builtinActions, ..._externalActions];
    for (const a of all) {
      const btn = document.createElement('button');
      btn.className = 'qap-btn';
      const label = typeof a.label === 'function' ? a.label() : (a.label || '动作');
      btn.textContent = label;
      if (a.color) btn.style.background = a.color;
      if (a.title) btn.title = a.title;
      btn.onclick = () => { try { a.onclick && a.onclick(); } catch (e) { warn('按钮出错', e); } };
      uiRefs.actions.appendChild(btn);
    }
  }
  function setActions(list) { _externalActions = list || []; renderActions(); }
  function addBuiltinAction(a) { _builtinActions.push(a); renderActions(); }
  function clearBuiltinActions() { _builtinActions = []; renderActions(); }

 /* ===== 悬浮进度条 ===== */
  let progressEl = null;
  function ensureProgressEl() {
    if (progressEl && progressEl.isConnected) return progressEl;
    progressEl = document.createElement('div');
    progressEl.id = 'quark-share-progress';
    document.body.appendChild(progressEl);
    return progressEl;
  }
  function showProgress(existing, total, label = '已处理') {
    const el = ensureProgressEl();
    if (!total || total <= 0) { el.style.display = 'none'; return; }
    el.style.display = 'block';
    el.classList.toggle('all-done', existing >= total);
    el.innerHTML = `${label} <span class="num">${existing}</span> / <span class="num">${total}</span>`;
  }
  function hideProgress() {
    const el = ensureProgressEl();
    el.style.display = 'none';
  }

 /* ===== DOM 工具 ===== */
  function isVisible(el) {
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

  function realClick(el) {
    if (!el || !el.isConnected) return false;
    const win = el.ownerDocument.defaultView || window;
    const base = { bubbles: true, cancelable: true, view: win, button: 0, buttons: 1 };
    const up = { ...base, buttons: 0 };
    try {
      el.dispatchEvent(new win.PointerEvent('pointerdown', base));
      el.dispatchEvent(new win.MouseEvent('mousedown', base));
      el.dispatchEvent(new win.PointerEvent('pointerup', up));
      el.dispatchEvent(new win.MouseEvent('mouseup', up));
      el.dispatchEvent(new win.MouseEvent('click', up));
    } catch { try { el.click?.(); } catch { return false; } }
    return true;
  }

  function readBgImageUrl(el) {
    if (!el) return '';
    try {
      const win = (el.ownerDocument && el.ownerDocument.defaultView) || window;
      const bg = win.getComputedStyle(el).backgroundImage;
      if (bg && bg !== 'none') {
        const m = bg.match(/url\(["']?(.*?)["']?\)/);
        if (m && m[1]) return m[1];
      }
    } catch {}
    const inline = el.getAttribute && el.getAttribute('style');
    if (inline) {
      const m = String(inline).match(/background(?:-image)?\s*:\s*[^;]*url\(["']?(.*?)["']?\)/i);
      if (m && m[1]) return m[1];
    }
    return '';
  }

  function getFileIconSig(row) {
    let iconEl = row.querySelector('.file-icon, [class*="file-icon"], [class*="FileIcon"]');
    if (!iconEl) {
      const cand = row.querySelector('img[src*="thumbnail"], [style*="thumbnail"], [style*="fid="], [class*="thumb"]');
      if (cand && cand !== row && !/^(TD|TR|TBODY|TABLE)$/.test(cand.tagName)) iconEl = cand;
    }
    if (!iconEl) return '';
    const scope = iconEl;

    const img = scope.querySelector('img');
    if (img) {
      const u = img.currentSrc || img.src || img.getAttribute('src') || '';
      if (u && /^(https?:)?\/\//.test(u)) return 'img:' + u;
    }

    const bgSelf = readBgImageUrl(scope);
    if (bgSelf && /^(https?:)?\/\//.test(bgSelf)) return 'bg:' + bgSelf;
    for (const child of scope.querySelectorAll('div,span,i')) {
      const u = readBgImageUrl(child);
      if (u && /^(https?:)?\/\//.test(u)) return 'bg:' + u;
    }

    const useEl = scope.querySelector('use');
    if (useEl) {
      const href = useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '';
      if (href) return 'svg:' + href;
    }
    const cls = (scope.className || '').trim();
    return cls ? 'cls:' + cls : '';
  }

  function getRowMtimeStr(row) {
    if (!row || typeof row.querySelectorAll !== 'function') return '';
    const tds = row.querySelectorAll('td');
    for (let i = tds.length - 1; i >= 0; i--) {
      const t = (tds[i].textContent || '').trim();
      if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(t)) return t;
    }
    return '';
  }

  /* 文件夹行：显式标记 / class / 图标 / 大小列「N项」/ 无扩展名且没有文件大小 */
  function isFolderRow(row) {
    try {
      if (row.getAttribute('data-row-type') === 'folder' || row.getAttribute('data-is-folder') === '1') return true;
      if (row.querySelector('[class*="folder" i],[class*="Folder"]')) return true;
      for (const u of row.querySelectorAll('use')) {
        const href = u.getAttribute('xlink:href') || u.getAttribute('href') || '';
        if (/folder|[-_/]dir\b/i.test(href)) return true;
      }
      /* 图标签名（背景图/图片/#use/类名）里带 folder/dir 的也算 */
      const iconSig = getFileIconSig(row);
      if (/folder|[-_/]dir\b|wenjianjia/i.test(iconSig)) return true;

      const nameEl = row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
      const nm = String(
        (nameEl && (nameEl.getAttribute('title') || nameEl.textContent)) ||
        (row.querySelector('input.input-edit, .filename input.ant-input') || {}).value || ''
      ).trim();
      const tds = row.querySelectorAll('td');
      const size = tds.length >= 3 ? String(tds[2].textContent || '').trim() : '';

      /* 分享页文件夹的大小列显示「N项」（如 5项 / 12 项），文件显示 1.2M / 800KB。
       * 这个判据与文件名无关，最可靠——先看它。 */
      if (/^\d+\s*(项|个)/.test(size)) return true;

      /* 兜底：文件夹没有扩展名，且大小列为空或 "-"（个人页的文件夹就是这样）。
       * 夸克文件夹行不显示文件大小，这是最稳的通用判据。 */
      if (nm && !/\.[A-Za-z0-9]{1,8}$/.test(nm)) {
        if (!size || /^[-—]+$/.test(size)) return true;
      }
    } catch {}
    return false;
  }

  /* 视频文件白名单：转存 / 记录 / 统计只认这三种扩展名。
   * 字幕（.ass/.srt）、压缩包、图片、nfo 等一律排除，不进入任何下游流程。 */
  const VIDEO_FILE_EXT_RE = /\.(mp4|mkv|ts)$/i;
  function isVideoFileName(name) {
    return VIDEO_FILE_EXT_RE.test(String(name ?? '').trim());
  }

  function scanFileRows(doc = document) {
    const out = [];
    const seen = new Set();
    const rows = doc.querySelectorAll('tr.ant-table-row[data-row-key], tr.ant-table-row');
    for (const row of rows) {
      if (isFolderRow(row)) continue;
      const nameEl = row.querySelector('.filename-text, [class*="filename-text"], .file-name, [class*="file-name"]');
      /* 行内重命名时 .filename-text 会被替换成 <input class="ant-input input-edit">，
       * 此时用 input 的值当名字，保证这一行不会从列表里"消失"（否则它的记录会被误清） */
      const inputEl = row.querySelector('input.input-edit, .filename input.ant-input');
      const name = String(
        (nameEl && (nameEl.getAttribute('title') || nameEl.textContent)) ||
        (inputEl && inputEl.value) || ''
      ).trim();
      const fid = row.getAttribute('data-row-key') || '';
      const key = fid || name;
      if (!name || seen.has(key)) continue;
      /* 视频白名单：非视频文件不进入转存/记录/统计。
       * 行内重命名中间态（inputEl 存在）必须保留——此时名字可能暂不带扩展名，
       * 若过滤掉会让该行从列表消失，进而误清它的转存记录。 */
      if (!inputEl && !isVideoFileName(name)) continue;
      let sizeStr = '';
      const tds = row.querySelectorAll('td');
      if (tds.length >= 3) sizeStr = (tds[2].textContent || '').trim();
      const cb = row.querySelector('input.ant-checkbox-input, input[type="checkbox"]');
      const checked = !!(cb && cb.checked) || row.classList.contains('ant-table-row-selected');
      out.push({
        name, sizeStr, fid,
        mtime: getRowMtimeStr(row),
        iconSig: getFileIconSig(row),
        row, checked,
      });
      seen.add(key);
    }
    return out;
  }

 /* ===== 下载记录 ===== */
  function currentListScope() {
    try {
      const h = String(location.hash || '');
      const m = h.match(/#\/list\/[^/]+\/([^/?#]+)/);
      if (m && m[1]) { try { return decodeURIComponent(m[1]); } catch { return m[1]; } }
      const m2 = h.match(/#\/list\/([^/?#]+)/);
      if (m2 && m2[1]) { try { return decodeURIComponent(m2[1]); } catch { return m2[1]; } }
    } catch {}
    return '';
  }

  /* 真实文件夹视图：#/list/all 或 #/list/all/<guid>-<名字>。
   * recent/video/img/doc/music/bt/myshare/trash 都不是文件夹：
   *   · 它们的 scope 只是虚拟视图名，按它清记录会误伤同名目录的记录；
   *   · 回收站里"删除"是永久删除，绝不能自动跑 TTL 清理。 */
  function isFolderListView() {
    try {
      return /^#\/list\/all(\/|$|\?|&)/.test(String(location.hash || ''));
    } catch { return false; }
  }

  /* 面包屑文本：反映"当前真正渲染的是哪个目录"，比 hash 更贴近 DOM。
   * SPA 切目录时 hash 与 DOM 可能短暂不一致，用它做交叉校验。 */
  function readListCrumb() {
    try {
      const el = document.querySelector('.file-list-breadcrumb .primary');
      if (!el) return '';
      return String(el.textContent || '').replace(/\s+/g, ' ').trim();
    } catch { return ''; }
  }

  function captureListIdentity() {
    return { scope: currentListScope(), crumb: readListCrumb() };
  }

  /* 是否在「来自：分享」转存目录树里（含它的子目录）。
   * 自动删除云端文件只允许发生在这棵树内；其它个人页文件夹只清理"文件已不在"的残留记录。 */
  function isTransferTreeView() {
    try {
      const crumb = readListCrumb();
      if (crumb && /(^|\/)来自[：:]分享(\/|$)/.test(crumb)) return true;
      let h = String(location.hash || '');
      try { h = decodeURIComponent(h); } catch {}
      /* 名字必须正好是「来自：分享」，避免把「来自：分享备份」这类相似名当成转存目录 */
      return /#\/list\/all\/[^/?#]*来自[：:]分享(?=$|[/?#])/.test(h);
    } catch { return false; }
  }

  /* 目录身份是否未变：hash 段必须一致；面包屑只在两边都读到时才比较
   * （React 重渲染的瞬间取不到面包屑，不能因此误判成"换了目录"）。
   * 清理会滚动整表并可按 fid 清记录，一旦"扫的是 A、比的是 B"，B 的记录会被整批误清。 */
  function sameListIdentity(a, b) {
    if (!a || !b) return false;
    if (!a.scope || !b.scope) return false;
    if (a.scope !== b.scope) return false;
    if (a.crumb && b.crumb && a.crumb !== b.crumb) return false;
    return true;
  }

  /* 自动批量下载只针对 acg 转存目录：
   *   https://pan.quark.cn/list#/list/all/<32位guid>-来自：分享
   * 其他个人页（根目录、普通文件夹）只做清理，下载保留给手动点击。 */
  function isAutoDownloadScope() {
    try {
      const raw = String(location.hash || '');
      let h = raw;
      try { h = decodeURIComponent(raw); } catch {}
      return /#\/list\/all\/[0-9a-f]{32}-来自[：:]分享/i.test(h);
    } catch { return false; }
  }

  /* 读取页面"共 N 个/条/项"提示。已补充分页总数等常见选择器。 */
  function getListFileCountHint() {
    try {
      const sels = [
        '.info-stat span',
        '.list-info-stat span',
        '.share-info .info-stat span',
        '.ant-pagination-total-text',
        '.ant-table-title',
        '.list-header .info span',
        '.file-list .list-header span',
      ];
      for (const sel of sels) {
        for (const el of document.querySelectorAll(sel)) {
          const t = (el.textContent || '').trim();
          const m = t.match(/共\s*(\d+)\s*[个条项]/) || t.match(/^(\d+)\s*[个条项]/);
          if (m) return Number(m[1]);
        }
      }
    } catch {}
    return null;
  }

  function loadDlRecords() { return gmGet(GM_DL_RECORDS, {}) || {}; }
  function saveDlRecords(recs) { gmSet(GM_DL_RECORDS, recs); }

  function recordTs(r) { return typeof r === 'number' ? r : (r && r.ts || 0); }

  /* 下载记录 = "已下载"，与时间无关：
   * 记录超过 24h 时文件其实还在（随后由 runCleanupRound 删掉），
   * 如果这里按 TTL 判成"未下载"，就会出现"不置灰 + 重新下载一个马上要被删的文件"。 */
  function isFidDownloaded(fid, recs) {
    if (!fid) return false;
    const m = recs || loadDlRecords();
    return !!m[fid];
  }

  function markFidDownloaded(fid, info = {}, opts = {}) {
    if (!fid) return;
    const keepTs = opts.keepTs === true;
    const recs = loadDlRecords();
    const prev = recs[fid];
    const next = { ...(prev || {}) };
    if (!keepTs || !prev || !prev.ts) next.ts = Date.now();
    if (info.name) next.name = info.name;
    if (info.sizeStr) next.sizeStr = info.sizeStr;
    if (info.iconSig) next.iconSig = info.iconSig;
    if (info.mtime) next.mtime = info.mtime;
    if (info.link) next.link = info.link;
    if (info.scope) next.scope = info.scope;
    else if (!next.scope) next.scope = currentListScope();
    recs[fid] = next;
    saveDlRecords(recs);
    log(`★ 标记已下载 fid=${String(fid).slice(0, 8)} "${next.name || ''}" sizeStr="${next.sizeStr || '-'}" keepTs=${keepTs}`);
  }

  /* 改名后同步记录里的显示名（按 fid）；桥接脚本跨脚本写 GM 无效，必须走这里 */
  function renameDlRecordNames(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return 0;
    const recs = loadDlRecords();
    let n = 0;
    for (const p of pairs) {
      if (!p || !p.fid || !p.next) continue;
      const rec = recs[p.fid];
      if (!rec || typeof rec !== 'object') continue;
      recs[p.fid] = { ...rec, name: p.next };
      n++;
    }
    if (n) saveDlRecords(recs);
    return n;
  }

  /* 每次清记录都留痕：谁清的、哪些 fid、文件名、所在目录。
   * 误清时可以从 GM 存储 `quark_clear_audit` 里直接看到触发来源。 */
  function auditRecordClear(reason, fids, names, meta = {}) {
    if (!fids || !fids.length) return;
    try {
      const list = gmGet(GM_CLEAR_AUDIT, []) || [];
      list.unshift({
        ts: Date.now(),
        time: new Date().toLocaleString('sv-SE'),
        reason: String(reason || 'unknown'),
        count: fids.length,
        fids: fids.slice(0, 50),
        names: (names || []).slice(0, 50),
        scope: currentListScope(),
        info: String(meta.info || ''),
      });
      gmSet(GM_CLEAR_AUDIT, list.slice(0, 60));
    } catch (e) { warn('清记录审计写入失败', e); }
    log(`🗒 清记录审计 [${reason}] ${fids.length} 条` +
        (names && names.length ? `：${names.slice(0, 5).join('、')}${names.length > 5 ? '…' : ''}` : '') +
        (meta.info ? `（${meta.info}）` : ''));
  }

  function clearDlRecordsFids(fids, meta = {}) {
    if (!fids || !fids.length) return 0;
    const recs = loadDlRecords();
    let n = 0;
    const removed = [], names = [];
    for (const fid of fids) {
      if (!recs[fid]) continue;
      const r = recs[fid];
      names.push(String((r && r.name) || fid));
      removed.push(fid);
      delete recs[fid];
      n++;
    }
    saveDlRecords(recs);
    if (n) auditRecordClear(meta.reason || 'unknown', removed, names, meta);
    return n;
  }

  function clearAllDlRecords() {
    try {
      const recs = loadDlRecords();
      const fids = Object.keys(recs);
      auditRecordClear('manual-all', fids, fids.map(f => (recs[f] && recs[f].name) || f), {});
    } catch {}
    saveDlRecords({});
  }


 /* ===== 个人页置灰 + 进度 ===== */
  let _progressLabel = '已处理';
  function setProgressLabel(label) { _progressLabel = label || '已处理'; }

  function refreshGray(doc = document) {
    if (!isListPage()) return { grayed: 0, total: 0 };
    const files = scanFileRows(doc);
    const recs = loadDlRecords();   /* 一次读取，避免每行一次 GM 调用（长列表会很卡） */
    let grayed = 0;
    for (const f of files) {
      if (isFidDownloaded(f.fid, recs)) { f.row.classList.add('qap-grayed'); grayed++; }
      else f.row.classList.remove('qap-grayed');
    }
    if (doc === document) {
      /* 面板进度优先用"全量快照"（虚拟滚动下 DOM 只有十几行，按渲染行显示会严重偏少）；
       * 还没做过全量扫描时，退回当前渲染行并在文案上标明，避免把局部数字当成总数。 */
      const snap = _listSnapshot;
      const snapOk = !!(snap && snap.complete && snap.scope === currentListScope());
      let total = files.length;
      let shown = grayed;
      if (snapOk) {
        total = snap.files.length;
        let n = 0;
        for (const f of snap.files) if (f.fid && isFidDownloaded(f.fid, recs)) n++;
        shown = n;
      }
      if (total > 0) {
        showProgress(shown, total, snapOk ? _progressLabel : `${_progressLabel}（已渲染）`);
        if (uiRefs) uiRefs.progress.textContent = `${shown} / ${total}${snapOk ? '' : '（已渲染）'}`;
      } else {
        /* 只有文件夹或空目录：把旧进度清掉，避免残留上一次的数字 */
        hideProgress();
        if (uiRefs) uiRefs.progress.textContent = '-';
      }
    }
    return { grayed, total: files.length };
  }

  function startGrayPolling() {
    if (!isListPage()) return;
    const tick = () => { try { refreshGray(); } catch {} };
    setInterval(tick, 800);
    let moTimer = null;
    const mo = new MutationObserver(() => {
      if (moTimer) return;
      moTimer = setTimeout(() => { moTimer = null; tick(); }, 200);
    });
    mo.observe(document.body, { childList: true, subtree: true });
    tick();
  }

  function findVisibleModal(doc = document) {
    const sels = [
      '.ant-modal:not(.ant-modal-hidden)',
      '.save-share-file-modal',
      '[class*="save-share"][class*="modal"]',
      '[class*="saveShare"][class*="modal"]',
      '[role="dialog"]',
    ];
    for (const sel of sels) {
      try {
        for (const el of doc.querySelectorAll(sel)) {
          if (isVisible(el)) return el;
        }
      } catch {}
    }
    return null;
  }

  function fixFilenamePlusInUrl(url) {
    if (!url) return url;
    try {
      return String(url).replace(/([?&]filename=)([^&#]*)/gi, (m, prefix, value) => {
        return prefix + value.replace(/\+/g, '%20');
      });
    } catch { return url; }
  }

 /* ===== 下载流程 ===== */
  let downloadRunning = false;

  async function triggerApiDownload() {
    const btnEl = document.querySelector('.quark-button.pl-button');
    if (!btnEl) throw new Error('找不到"下载助手"按钮');
    const win = btnEl.ownerDocument.defaultView || window;
    for (const t of ['mouseenter', 'mouseover']) {
      try { btnEl.dispatchEvent(new win.MouseEvent(t, { bubbles: true, view: win })); } catch {}
    }
    const g = await untilOrGiveUp(
      () => document.querySelector('.pl-button-mode[data-mode="api"]'),
      100, 3 * _1s
    );
    if (!g.ok) throw new Error('找不到 API 下载菜单项');
    const itemEl = g.result;
    const $ = win.jQuery || win.$;
    const popupShown = () => !!document.querySelector('.swal2-popup');
    if ($) {
      try { $(itemEl).trigger('click'); } catch {}
      const p = await untilOrGiveUp(popupShown, 100, 800);
      if (p.ok) return;
    }
    if (popupShown()) return;
    if (itemEl.isConnected) {
      realClick(itemEl);
      const p = await untilOrGiveUp(popupShown, 100, 800);
      if (p.ok) return;
    }
    if (popupShown()) return;
    if (itemEl.isConnected) {
      try { itemEl.click(); } catch {}
    }
  }


  /* 收集下载助手返回的直链。
   * 关键：弹窗里的链接是**陆续渲染**的，旧实现见到第一个 .listener-link-api 就返回，
   * 100+ 个文件会被截成只有前几个。这里等数量稳定（或达到期望数量）再取。 */
  async function collectApiLinks(timeout = 15 * _1s, expectCount = 0) {
    const t0 = Date.now();
    let popup = null;
    let lastCount = -1;
    let stableSince = Date.now();
    while (Date.now() - t0 < timeout) {
      const p = document.querySelector('.swal2-popup');
      if (p) {
        if (p.querySelector('.swal2-icon.swal2-error, .swal2-icon.swal2-warning')) { popup = p; break; }
        const n = p.querySelectorAll('.listener-link-api').length;
        popup = p;
        if (n > 0) {
          if (n !== lastCount) { lastCount = n; stableSince = Date.now(); }
          if (expectCount > 0 && n >= expectCount) break;
          if (Date.now() - stableSince >= 2  * _1s) break;
        }
      }
      await sleep(200, true);
    }
    if (!popup) return null;
    if (popup.querySelector('.swal2-icon.swal2-error, .swal2-icon.swal2-warning')) return null;
    const links = [...popup.querySelectorAll('.listener-link-api')];
    return links.map(a => {
      /* panlinker 各版本把直链放在不同位置：data-link / data-url / href / 文本。
       * 旧实现只读 data-link，遇到没有该属性的版本会存下空 link，
       * 后续按 URL path 匹配 FDM 异常任务就永远匹配不上。 */
      const raw = (() => {
        const cands = [
          a.dataset && a.dataset.link,
          a.dataset && a.dataset.url,
          a.getAttribute && a.getAttribute('href'),
          a.getAttribute && a.getAttribute('data-href'),
          a.textContent,
        ];
        for (const c of cands) {
          const s = String(c || '').trim();
          if (/^https?:\/\//i.test(s)) return s;
        }
        return '';
      })();
      const fixed = fixFilenamePlusInUrl(raw);
      if (fixed && fixed !== raw) {
        try { a.dataset.link = fixed; } catch {}
        try { a.setAttribute('data-link', fixed); } catch {}
        if (raw && a.getAttribute('href') === raw) {
          try { a.setAttribute('href', fixed); } catch {}
        }
      }
      return {
        el: a,
        fid: a.dataset.fid || '',
        filename: a.dataset.filename || '',
        link: fixed || raw || '',
      };
    });
  }

  function waitForApiReady() {
    return until(() => document.querySelector('.quark-button.pl-button'), 500, 20 * _1s);
  }


  async function clearRowSelection() {
    const rows = document.querySelectorAll('tr.ant-table-row, [data-row-key]');
    for (const row of rows) {
      if (!row.classList.contains('ant-table-row-selected')) continue;
      const lbl = row.querySelector('label.ant-checkbox-wrapper');
      if (!lbl) continue;
      realClick(lbl);
      await until(() => {
        const i = row.querySelector('input.ant-checkbox-input');
        return !(i && i.checked) && !row.classList.contains('ant-table-row-selected');
      }, 50, 800);
    }
  }

  async function selectRow(row, timeout = 2 * _1s) {
    const isChecked = () => {
      const i = row.querySelector('input.ant-checkbox-input');
      return !!(i && i.checked) || row.classList.contains('ant-table-row-selected');
    };
    if (isChecked()) return true;
    const lbl = row.querySelector('label.ant-checkbox-wrapper');
    if (!lbl) return false;
    realClick(lbl);
    await until(isChecked, 80, timeout);
    if (!isChecked()) {
      realClick(lbl);
      await until(isChecked, 80, timeout);
    }
    return isChecked();
  }

  /* 直链在 FDM 侧的查询参数：三个候选 URL 覆盖 fixed/原始/+ 与 %20 差异 */
  function fdmLinkPayload(link) {
    const el = link && link.el;
    const urls = [];
    const add = (u) => { if (u && !urls.includes(u)) urls.push(String(u)); };
    add(link && link.link);
    try { add(el && el.dataset && el.dataset.link); } catch {}
    try { add(el && el.getAttribute && el.getAttribute('href')); } catch {}
    return { urls, name: (link && link.filename) || '', windowSec: 180 };
  }

  /* 查询 FDM 里该直链的任务状态：
   *   exists=false                 没有任务
   *   exists=true, state=error     已有任务处于 HttpError/GenericError 等异常
   *   exists=true, state=active/done/stopped  正常任务
   */
  async function fdmTaskState(link) {
    if (!fdmAvailable()) return { ok: false, reason: 'no-api' };
    try {
      const r = await fdmRequest('/queued', { method: 'POST', data: fdmLinkPayload(link), timeout: 2 * _1s });
      if (!r || r.ok !== true) return { ok: false, reason: (r && r.error) || 'bad-response' };
      return {
        ok: true,
        exists: !!r.exists,
        state: r.state || (r.queued ? 'active' : ''),
        error: r.error || '',
        match: r.match || '',
        queued: !!r.queued,
        taskId: r.taskId,
      };
    } catch (e) {
      return { ok: false, reason: (e && e.message) || 'unreachable' };
    }
  }

  /* 等 FDM 确认"上一个链接已入队"：命中即返回，最多等 maxMs（默认 5s 兜底）。
   * 如果命中的任务处于 error 状态，不算入队完成，继续轮询等状态变化
   * （重新触发后 FDM 会新建任务或把原任务重置为 active）。 */
  async function waitFdmQueued(link, maxMs = THROTTLE) {
    const t0 = Date.now();
    const waitMs = Number(maxMs) > 0 ? Number(maxMs) : THROTTLE;
    if (!fdmAvailable()) {
      await sleep(waitMs, true);
      return { ok: false, reason: 'no-api', waitedMs: Date.now() - t0 };
    }
    let reason = 'timeout';
    let lastState = '';
    for (;;) {
      const r = await fdmTaskState(link);
      if (r.ok && r.queued) {
        return { ok: true, match: r.match, state: r.state, taskId: r.taskId, waitedMs: Date.now() - t0 };
      }
      if (r.ok && r.exists && r.state === 'error') {
        lastState = `error:${r.error || '?'}`;
        reason = lastState;
      } else if (!r.ok) {
        reason = r.reason;
      }
      if (Date.now() - t0 >= waitMs) return { ok: false, reason, state: lastState, waitedMs: Date.now() - t0 };
      await sleep(200, true);
    }
  }

  function urlPathOf(u) {
    const s = String(u || '').trim();
    /* 空串/相对路径会被 new URL 解析成当前页地址（`/list`），
     * 拿去比对会变成"永远匹配不上"，还会挡掉按文件名兜底，必须先挡掉 */
    if (!s || !/^(https?:)?\/\//i.test(s)) return '';
    try { return new URL(s, location.href).pathname || ''; } catch { return ''; }
  }

  /* FDM 任务的显示名：title 经常是空的（刚入队/种子），
   * 但 URL 里带着 `filename=` 参数，才是可靠的文件名来源 */
  function fdmErrNameOf(it) {
    if (!it) return '';
    if (it.name) return String(it.name);
    try {
      const u = new URL(String(it.url || ''));
      const f = u.searchParams.get('filename');
      if (f) return String(f);
    } catch {}
    return '';
  }

  /* 纯函数：把 /errors 的条目与下载记录做匹配（独立出来便于回放验证）
   * 规则：
   *   1) 记录有直链 → 用 URL path 精确匹配（同一文件 path 稳定，只有签名参数会变）
   *   2) 记录没有直链（旧记录/panlinker 不给 data-link）→ 退回按文件名匹配，
   *      但**只在该记录属于当前目录时**才算，避免跨目录同名误清
   *   3) 失败时间必须晚于记录创建时间：更早的失败属于上一轮遗留
   *   4) opts.skip 里的 fid 直接忽略（重试次数已用尽） */
  function matchFdmErrors(items, recs, opts = {}) {
    const byPath = new Map();
    const byName = new Map();   /* name → items[]：同名多个错误任务时不做按名匹配 */
    for (const it of items) {
      if (!it) continue;
      if (it.path) byPath.set(it.path, it);
      const nm = fdmErrNameOf(it);
      if (nm) {
        if (!byName.has(nm)) byName.set(nm, []);
        byName.get(nm).push(it);
      }
    }
    const skip = opts.skip instanceof Set ? opts.skip : null;
    const scope = String(opts.scope || '');
    const hit = [];
    for (const [fid, rec] of Object.entries(recs || {})) {
      if (!rec || typeof rec !== 'object') continue;
      if (skip && skip.has(fid)) continue;
      const p = urlPathOf(rec.link || '');
      const nm = String(rec.name || '').trim();
      let it = null;
      let how = '';
      if (p) { it = byPath.get(p) || null; if (it) how = 'path'; }
      if (!it && nm) {
        /* 按名兜底只在本目录内成立：别的目录的同名文件不能拿来清。
         * 同名错误任务不唯一时也不猜（无法确定失败的是哪一个文件）。 */
        const sameScope = !scope || String(rec.scope || '') === scope;
        if (sameScope) {
          const arr = byName.get(nm);
          if (arr && arr.length === 1) { it = arr[0]; how = 'name'; }
        }
      }
      if (!it) continue;
      const recTs = recordTs(rec);
      const failTs = Number(it.lastResultTime || 0) * _1s;
      if (recTs > 0 && failTs > 0 && failTs < recTs) continue;   /* 遗留的旧失败 */
      hit.push({ fid, item: it, name: nm || fdmErrNameOf(it), how });
    }
    /* 多条记录按名命中同一个错误任务 = 无法确定是哪一条：整组跳过
     * （典型场景：同目录下同名文件有多条记录，或记录重复）。
     * path 命中是精确匹配，不受此限。 */
    const nameHitCount = new Map();
    for (const h of hit) {
      if (h.how !== 'name') continue;
      const k = h.item;
      nameHitCount.set(k, (nameHitCount.get(k) || 0) + 1);
    }
    return hit.filter(h => h.how !== 'name' || nameHitCount.get(h.item) === 1);
  }

  /* 清理前二次确认：同一个文件可能同时留着「旧的错误任务」和「新的已排队任务」。
   * /errors 会把旧错误也列出来；若直接清记录并重下，就会把已经排队的任务重复入队。
   * /queued 按 id 倒序取最新匹配任务，state 为 active/done/stopped 都算"已有任务"，
   * 用它兜底可把「已排队」排除在清理范围外。 */
  async function fdmHasNonErrorTask(item) {
    if (!fdmAvailable() || !item) return false;
    const urls = item.url ? [String(item.url)] : [];
    const name = fdmErrNameOf(item);
    /* 桥的 /queued 在 urls 为空时直接返回 exists=false（名字匹配走不到），
     * 这种条目无法可靠确认；保守当作「可能已有任务」跳过清理，宁可不重下也不误清。 */
    if (!urls.length) return !!name;
    try {
      const r = await fdmRequest('/queued', {
        method: 'POST',
        data: { urls, name, windowSec: _1w / _1s },
        timeout: 2 * _1s,
      });
      return !!(r && r.ok && r.queued);
    } catch { return false; }
  }

  /* 纯函数：把匹配到错误任务的文件分成「可清」与「已有非异常任务，跳过」。 */
  async function pickClearableFdmErrors(hits, isActive) {
    const clear = [], skip = [];
    for (const h of (Array.isArray(hits) ? hits : [])) {
      let active = false;
      try { active = !!(await isActive(h)); } catch {}
      (active ? skip : clear).push(h);
    }
    return { clear, skip };
  }

  /* /pending 里的条目 = 本地确实下完并已搬运：这些文件的记录永远不能被异常任务反清。
   * 返回 { paths:Set, names:Set }；桥不可达时返回 null（不阻断，只是少一道保险）。 */
  async function fdmPendingKeys() {
    if (!fdmAvailable()) return null;
    try {
      const r = await fdmRequest('/pending', { timeout: 3 * _1s });
      if (!r || r.ok !== true) return null;
      const paths = new Set(), names = new Set();
      for (const it of (Array.isArray(r.items) ? r.items : [])) {
        if (!it) continue;
        const p = urlPathOf(it.url || '');
        if (p) paths.add(p);
        const n = fdmStripDupSuffix(String(it.name || '').trim());
        if (n) names.add(n);
        try {
          const f = new URL(String(it.url || '')).searchParams.get('filename');
          const fn = fdmStripDupSuffix(String(f || '').trim());
          if (fn) names.add(fn);
        } catch {}
      }
      return { paths, names };
    } catch { return null; }
  }
  function fdmPendingHas(keys, item) {
    if (!keys || !item) return false;
    const p = urlPathOf(item.url || '') || String(item.path || '');
    if (p && keys.paths.has(p)) return true;
    const n = fdmStripDupSuffix(String(item.name || '').trim());
    return !!(n && keys.names.has(n));
  }

  /* 批量下载前 / 看门狗：把 FDM 里处于错误状态的旧任务对应的下载记录清掉，
   * 让这些文件重新进入 pending（否则会被当成"已下载"永远跳过）。
   *
   * 2026-11-28 加固：清之前逐条过闸，任一条不满足就保留记录——
   *   ① 记录刚写下不到 10 分钟（刚点完下载就报的错不算数）
   *   ② 文件已在 /pending（本地确实下完并搬走）
   *   ③ 文件不在当前目录的完整快照里（不归本页管，绝不在别的目录里清）
   *   ④ FDM 里还有非异常任务（排队/下载中/已完成），见 pickClearableFdmErrors */
  async function reconcileFdmErrors(opts = {}) {
    if (!fdmAvailable()) return { ok: false, reason: 'no-api', cleared: 0, errors: 0, fids: [] };
    let r = null;
    try {
      r = await fdmRequest('/errors', {
        method: 'POST',
        data: { windowSec: _1w / _1s, limit: 500 },
        timeout: 3 * _1s,
      });
    } catch (e) {
      return { ok: false, reason: (e && e.message) || 'unreachable', cleared: 0, errors: 0, fids: [] };
    }
    if (!r || r.ok !== true) return { ok: false, reason: (r && r.error) || 'bad-response', cleared: 0, errors: 0, fids: [] };
    const items = Array.isArray(r.items) ? r.items : [];
    if (!items.length) return { ok: true, cleared: 0, errors: 0, fids: [] };

    const recs = loadDlRecords();
    const scope = currentListScope();
    const rawHit = matchFdmErrors(items, recs, { skip: opts.skip, scope });
    if (!rawHit.length) {
      log(`♻️ FDM 异常任务 ${items.length} 个，但当前下载记录里没有需要重下的匹配项`);
      return { ok: true, cleared: 0, errors: items.length, fids: [] };
    }

    const now = Date.now();
    const snap = opts.snapshot || freshListSnapshot();
    const pendingKeys = await fdmPendingKeys();
    const hit = [];
    const held = { recent: [], pending: [], notInList: [] };
    for (const h of rawHit) {
      const ts = recordTs(recs[h.fid]);
      if (ts > 0 && now - ts < ERR_CLEAR_MIN_AGE_MS) { held.recent.push(h); continue; }
      if (fdmPendingHas(pendingKeys, h.item)) { held.pending.push(h); continue; }
      if (snap && !snap.byFid.has(h.fid)) { held.notInList.push(h); continue; }
      hit.push(h);
    }
    const heldMsg = [
      held.recent.length ? `刚标记<10min ${held.recent.length}` : '',
      held.pending.length ? `本地已下完 ${held.pending.length}` : '',
      held.notInList.length ? `不在本目录 ${held.notInList.length}` : '',
    ].filter(Boolean).join('，');
    if (heldMsg) log(`♻️ 异常任务命中 ${rawHit.length} 条，先保留：${heldMsg}`);
    if (!hit.length) {
      return { ok: true, cleared: 0, errors: items.length, fids: [],
               skipped: held.recent.length + held.pending.length + held.notInList.length };
    }

    /* 关键：先按 FDM 当前状态剔除「已排队 / 下载中 / 已完成」的任务，
     * 它们对应的记录必须保留，否则会被重复触发下载。 */
    const plan = await pickClearableFdmErrors(hit, h => fdmHasNonErrorTask(h.item));
    if (plan.skip.length) {
      log(`♻️ 跳过 ${plan.skip.length} 条：FDM 已有非异常任务（排队/下载中/已完成）` +
          plan.skip.slice(0, 8).map(h => h.name || h.fid.slice(0, 8)).join('、'));
    }
    if (!plan.clear.length) {
      return { ok: true, cleared: 0, errors: items.length, fids: [], skipped: plan.skip.length };
    }
    const fids = plan.clear.map(h => h.fid);
    clearDlRecordsFids(fids, {
      reason: 'fdm-error',
      info: `FDM 异常任务 ${items.length} 个，命中 ${rawHit.length}，保留 ${heldMsg || '-'}，跳过已排队 ${plan.skip.length}`,
    });
    log(`♻️ FDM 异常任务 ${items.length} 个，匹配到 ${rawHit.length} 条下载记录（保留 ${heldMsg || '-'}，跳过已排队 ${plan.skip.length} 条），` +
        `已清理 ${fids.length} 条：` +
        plan.clear.slice(0, 8).map(h => h.name || h.fid.slice(0, 8)).join('、') + (plan.clear.length > 8 ? '…' : ''));
    refreshGray();
    return { ok: true, cleared: fids.length, errors: items.length, fids, names: plan.clear.map(h => h.name), skipped: plan.skip.length };
  }

  /* ===== FDM 失败看门狗 =====
   * FDM 报 HttpError（典型：直链 412 过期）通常发生在页面"已经触发完、进入空闲"之后，
   * 没有任何东西会再跑一轮 autoDownloadWorkflow，于是永远不重下。
   * 这里定时查一次异常任务，清掉对应记录并定向重下。
   *
   * 防抖/防循环（2026-11-28 加强）：
   *   1) 刚标记 10 分钟内的记录**不允许**被异常任务反清 —— 点完下载立刻出现的失败，
   *      多半是同一个任务的重试/旧结果，不能把刚写下的"已下载"又抹掉；
   *   2) 重试账本落盘（GM_ERR_RETRY）：刷新/换标签页不再清零，同一 fid 最多重试 3 次；
   *   3) 已在 /pending（本地确实下完并搬走）的文件永不清记录。 */
  const ERR_RETRY_MAX = 3;
  const ERR_RETRY_GAP_MS = 10 * _1m;
  const ERR_CLEAR_MIN_AGE_MS = 10 * _1m;
  const GM_ERR_RETRY = 'quark_err_retry';
  let _errWatchBusy = false;

  function errLedgerLoad() {
    const m = gmGet(GM_ERR_RETRY, {}) || {};
    const out = {};
    const now = Date.now();
    for (const [fid, v] of Object.entries(m)) {
      if (!v || typeof v !== 'object') continue;
      if (now - Number(v.at || 0) > _1d) continue;   /* 24h 前的账不再算 */
      out[fid] = { n: Number(v.n || 0), at: Number(v.at || 0) };
    }
    return out;
  }
  function errLedgerSet(fid, rec) {
    const m = errLedgerLoad();
    m[fid] = rec;
    gmSet(GM_ERR_RETRY, m);
  }
  function errRetryState(fid) { return errLedgerLoad()[fid] || { n: 0, at: 0 }; }
  function errRetryCount(fid) { return errRetryState(fid).n; }
  function errRetryBlocked(fid) {
    const s = errRetryState(fid);
    if (s.n >= ERR_RETRY_MAX) return true;
    return s.n > 0 && (Date.now() - s.at) < ERR_RETRY_GAP_MS;
  }
  function errRetryReset(fid) {
    const m = errLedgerLoad();
    if (!(fid in m)) return;
    delete m[fid];
    gmSet(GM_ERR_RETRY, m);
  }

  async function fdmErrorWatchdog() {
    if (_errWatchBusy) return { ok: false, reason: 'busy' };
    if (!isListPage() || !fdmAvailable()) return { ok: false, reason: 'no-api' };
    /* 不看 document.hidden：acg 打开的页面本来就是后台标签页，
     * 后台若直接跳过，这个看门狗在最需要它的场景里永远不会跑 */
    if (downloadRunning || _cleanupRunning) return { ok: false, reason: 'busy-local' };
    if (!isTransferTreeView()) return { ok: false, reason: 'not-transfer-dir' };
    if (isPaused()) return { ok: false, reason: 'paused' };
    if (GATE.state === 'cleanup' || GATE.state === 'downloading' ||
        GATE.state === 'ready' || GATE.state === 'closing') {
      return { ok: false, reason: 'gate-' + GATE.state };
    }

    const skip = new Set();
    const ledger = errLedgerLoad();
    for (const fid of Object.keys(ledger)) if (errRetryBlocked(fid)) skip.add(fid);

    _errWatchBusy = true;
    try {
      const r = await reconcileFdmErrors({ skip, snapshot: freshListSnapshot() });
      if (!r.ok || !r.cleared) return r;
      const fids = (r.fids || []).filter(f => !errRetryBlocked(f));
      if (!fids.length) return Object.assign({}, r, { retried: 0 });
      for (const f of fids) errLedgerSet(f, { n: errRetryCount(f) + 1, at: Date.now() });
      const maxRound = Math.max.apply(null, fids.map(errRetryCount));
      log(`♻️ 看门狗：${fids.length} 个文件因 FDM 失败需重下（本页第 ${maxRound} 次）`);
      setStatus('重新下载失败的文件...', 'running');
      const rr = await autoDownloadWorkflow({ targetFids: fids, ignoreBusy: true });
      log(`♻️ 看门狗重下结束：${rr.reason}（触发 ${(rr.downloadedFids || []).length} 个）`);
      return { ok: true, cleared: r.cleared, retried: fids.length, result: rr.reason };
    } catch (e) {
      warn('FDM 异常看门狗出错', e);
      return { ok: false, reason: String((e && e.message) || e) };
    } finally {
      _errWatchBusy = false;
    }
  }


  /* 把 API 弹窗里的直链按「文件保存时间」升序排好再点击：
   * 列表里的 mtime 形如 "YYYY-MM-DD HH:mm(:ss)"，字典序即时间序；
   * 先保存的先下载，FDM 按点击顺序入队。fid 找不到时按文件名兜底；
   * 没有时间信息的排在有时间的后面，并保持原有相对顺序（稳定排序）。 */
  function sortLinksBySavedTime(links, fileByFid) {
    const byName = new Map();
    if (fileByFid) {
      for (const f of fileByFid.values()) {
        if (f && f.name && !byName.has(f.name)) byName.set(f.name, f);
      }
    }
    const mtimeOf = (l) => {
      const byFid = l && l.fid && fileByFid ? fileByFid.get(l.fid) : null;
      const f = byFid || (l && l.filename ? byName.get(l.filename) : null);
      return String((f && f.mtime) || '').trim();
    };
    const hasTime = (t) => /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(t);
    return (Array.isArray(links) ? links : [])
      .map((l, i) => ({ l, i, t: mtimeOf(l) }))
      .sort((a, b) => {
        const ta = hasTime(a.t), tb = hasTime(b.t);
        if (ta && tb) {
          if (a.t !== b.t) return a.t < b.t ? -1 : 1;
        } else if (ta !== tb) {
          return ta ? -1 : 1;
        }
        return a.i - b.i;
      })
      .map(x => x.l);
  }

  async function autoDownloadWorkflow(opts = {}) {
    const { throttle = THROTTLE, waitForBusy = false, targetFids = null, ignoreBusy = false } = opts;
    const result = {
      ok: false, reason: 'unknown',
      downloadedFids: [], skippedFids: [],
      totalLinks: 0, pendingAtStart: 0, pendingAfter: 0,
    };
    if (downloadRunning) {
      if (!waitForBusy) {
        warn('★ 自动下载：已有任务在跑，跳过');
        result.reason = 'busy';
        return result;
      }
      const g = await untilOrGiveUp(() => !downloadRunning, 500, 3 * _1m);
      if (!g.ok) {
        warn('★ 自动下载：等待超时，仍被占用');
        result.reason = 'busy-timeout';
        return result;
      }
    }
    if (!isListPage()) { result.reason = 'not-list-page'; return result; }
    if (isPaused()) {
      log('★ 自动下载：暂停中，跳过');
      setStatus('已暂停', 'running');
      result.reason = 'paused';
      return result;
    }
    if (!ignoreBusy && isBridgeBusy()) {
      warn('★ 自动下载：桥接忙碌，跳过');
      setStatus('桥接处理中，暂不下载', 'running');
      result.reason = 'bridge-busy';
      return result;
    }
    downloadRunning = true;
    log('===== 开始批量自动下载 =====');
    try {
      /* 清理还在跑就先等它：同一张列表不能一边删一边勾选下载 */
      if (GATE.state === 'cleanup') {
        setStatus('等待清理完成...', 'running');
        await until(() => GATE.state !== 'cleanup', 300);
      }
      setStatus('等待下载助手...', 'running');
      const ready = await waitForApiReady();
      if (!ready) {
        warn('下载助手未就绪');
        setStatus('未就绪', 'error');
        result.reason = 'api-not-ready';
        return result;
      }
      /* 全量统计：个人页是虚拟滚动 + 分批加载（每批约 100 行），DOM 里永远只有十几行。
       * 先滚完整张表再决定"下载哪些、共多少个"，否则超过单页上限的文件永远轮不到。 */
      setStatus('统计全量列表中...', 'running');
      setProgress('扫描中...');
      const snap = await collectFullList({
        tag: 'download',
        force: true,
        onProgress: (n) => setProgress(`扫描 ${n} 个...`),
      });
      if (!snap.complete) {
        warn(`列表未加载完整（已采集 ${snap.count} 个），为避免漏下，本次不执行`);
        setStatus('列表未加载完整', 'error');
        setProgress('-');
        result.reason = 'list-incomplete';
        return result;
      }
      const files = snap.files;
      const fileByFid = snap.byFid;
      const targetFidsSet = Array.isArray(targetFids) && targetFids.length ? new Set(targetFids) : null;
      /* 直链里的 data-fid 偶尔缺失：按文件名回退，保证"点了下载就一定有记录" */
      const fidByName = new Map();
      for (const [fid, f] of fileByFid) {
        if (f && f.name && !fidByName.has(f.name)) fidByName.set(f.name, fid);
      }
      const fidOfLink = (l) => (l && l.fid) || (l && l.filename ? fidByName.get(l.filename) : '') || '';
      /* 先修正历史失败：FDM 里处于 error 的任务对应记录清掉，让它们重新进入 pending。
       * 看门狗发起的定向重下（targetFids）已经做过一次修正，这里不再重复：
       * 重复调用会在刚标记后又被清一次，正是"刚下完又变未下载"的来源。 */
      if (fdmAvailable() && !targetFidsSet) {
        setStatus('检查 FDM 异常任务...', 'running');
        const fix = await reconcileFdmErrors({ snapshot: snap });
        if (!fix.ok) warn(`  跳过 FDM 异常任务检查（${fix.reason}）`);
        else if (fix.cleared) setProgress(`修正失败记录 ${fix.cleared} 条`);
      }
      const dlRecs = loadDlRecords();
      const pending = files.filter(f => {
        if (!f.fid) return false;
        if (targetFidsSet) return targetFidsSet.has(f.fid) && !isFidDownloaded(f.fid, dlRecs);
        return !isFidDownloaded(f.fid, dlRecs);
      });
      result.pendingAtStart = pending.length;
      log(`批量下载：全量 ${files.length} 个文件，待下载 ${pending.length} 个`);
      if (!pending.length) {
        log('  无待下载文件');
        setStatus('无待下载', 'done');
        setProgress('-');
        result.ok = true;
        result.reason = 'no-pending';
        if (targetFidsSet) result.pendingAfter = targetFids.filter(fid => !isFidDownloaded(fid)).length;
        return result;
      }
      setStatus('批量勾选中...', 'running');
      setProgress(`选中 0/${pending.length}`);
      /* 勾选状态在虚拟滚动里由 React 保存，必须先把"全量已选"清掉，
       * 再按列表顺序滚一遍逐行勾选（只向前滚，不逐条回顶）。 */
      await clearRowSelectionAll();
      let selected = 0;
      const order = pending.map(f => f.fid).filter(Boolean);
      const walked = await forEachRowInOrder(order, async (row) => {
        await waitWhilePaused();
        const done = await selectRow(row);
        if (done) {
          selected++;
          setProgress(`选中 ${selected}/${order.length}`);
        }
      });
      if (walked.missed.length) {
        warn(`  ${walked.missed.length} 个待下载文件在滚动遍历中未找到（列表可能刚刷新），已跳过`);
      }
      log(`已勾选 ${selected} 个文件`);
      if (!selected) {
        warn('没有文件被勾选，终止');
        setStatus('勾选失败', 'error');
        result.reason = 'select-failed';
        return result;
      }
      await waitWhilePaused();
      setStatus('获取链接中...', 'running');
      await triggerApiDownload();
      const links = await collectApiLinks(Math.max(15 * _1s, Math.min(_1m, order.length * 400)), order.length);
      result.totalLinks = links ? links.length : 0;
      if (!links || !links.length) {
        const err = document.querySelector('.swal2-icon.swal2-error, .swal2-icon.swal2-warning');
        if (err) {
          const cb = document.querySelector('.swal2-close');
          if (cb && isVisible(cb)) realClick(cb);
          result.reason = 'api-dialog-error';
          return result;
        }
        result.reason = 'no-links';
        return result;
      }
      log(`★ 获取到 ${links.length} 个下载链接`);
      /* 点击前按保存时间升序排列：早保存的先入 FDM，下载顺序与时间顺序一致 */
      const sortedLinks = sortLinksBySavedTime(links, fileByFid);
      const reordered = sortedLinks.some((l, i) => l !== links[i]);
      if (reordered) log('  ↕ 已按保存时间排序（先保存的先下载）');
      links.splice(0, links.length, ...sortedLinks);
      if (links.length < selected) {
        warn(`  ⚠️ 直链 ${links.length} 个 < 已勾选 ${selected} 个：下载助手只返回了部分（可能被截断），未返回的本次不会下载`);
      }
      let done = 0;
      for (let i = 0; i < links.length; i++) {
        await waitWhilePaused();
        const l = links[i];
        const fid = fidOfLink(l);   /* data-fid 缺失时按文件名回退 */
        if (fid && isFidDownloaded(fid)) {
          log(`  [${i + 1}/${links.length}] 跳过（已下载）: ${l.filename}`);
          result.skippedFids.push(fid);
          done++;
          continue;
        }
        /* FDM 里已有任务且不是异常状态 → 跳过触发，避免重复下载；
         * 处于 HttpError/GenericError 等异常 → 继续触发，让它重建/重试。 */
        if (fdmAvailable()) {
          const ex = await fdmTaskState(l);
          if (ex.ok && ex.exists && ex.state !== 'error') {
            log(`  [${i + 1}/${links.length}] FDM 已有任务（${ex.state}${ex.match ? '/' + ex.match : ''}），跳过触发: ${l.filename}`);
            if (fid) {
              result.skippedFids.push(fid);
              const src = fileByFid.get(fid);
              markFidDownloaded(fid, {
                name: l.filename, link: l.link,
                sizeStr: src ? src.sizeStr : '',
                iconSig: src ? src.iconSig : '',
                mtime: src ? src.mtime : '',
              });
            }
            done++;
            refreshGray();
            continue;
          }
          if (ex.ok && ex.exists && ex.state === 'error') {
            warn(`  [${i + 1}/${links.length}] FDM 已有异常任务（${ex.error || 'error'}），重新触发: ${l.filename}`);
          }
        }
        setStatus('下载中...', 'running');
        setProgress(`${i + 1}/${links.length}  ${l.filename || ''}`);
        try {
          if (!l.el || !l.el.isConnected) {
            warn(`  链接元素已失效: ${l.filename}`);
            continue;
          }
          log(`  [${i + 1}/${links.length}] 下载: ${l.filename}`);
          realClick(l.el);
          if (fid) {
            const src = fileByFid.get(fid);
            markFidDownloaded(fid, {
              name: l.filename, link: l.link,
              sizeStr: src ? src.sizeStr : '',
              iconSig: src ? src.iconSig : '',
              mtime: src ? src.mtime : '',
            });
            result.downloadedFids.push(fid);
          }
          done++;
          refreshGray();
        } catch (e) { warn(`  下载失败 ${l.filename}: ${e.message}`); }
        if (i < links.length - 1) {
          /* 默认 5s 兜底；FDM 桥确认已入队就提前下一个 */
          setStatus('等待 FDM 入队...', 'running');
          const q = await waitFdmQueued(l, throttle);
          if (q.ok) {
            log(`  [${i + 1}/${links.length}] FDM 已入队（${q.waitedMs}ms，${q.match || '-'}）`);
          } else {
            warn(`  [${i + 1}/${links.length}] FDM 入队未确认（${q.reason}，${q.waitedMs}ms），按 ${throttle}ms 兜底继续`);
          }
        }
      }
      const cb = document.querySelector('.swal2-close');
      if (cb && isVisible(cb)) realClick(cb);
      await until(() => !document.querySelector('.swal2-popup'), 100, 3 * _1s);
      /* 下载已触发，必须清空勾选：否则这批文件会一直处于选中态，
       * 后续清理点"删除"时会把它们一并删掉（虚拟滚动下行数很多，逐行清不掉） */
      await clearAllSelection();
      if (targetFidsSet) result.pendingAfter = targetFids.filter(fid => !isFidDownloaded(fid)).length;
      log(`===== 批量下载完成（${done}/${links.length}）=====`);
      setStatus('下载完成', 'done');
      setProgress('-');
      result.ok = true;
      result.reason = 'success';
      return result;
    } catch (e) {
      warn('批量下载出错:', e.message);
      setStatus('出错: ' + e.message, 'error');
      result.reason = 'error: ' + (e && e.message || e);
      const cb = document.querySelector('.swal2-close');
      if (cb && isVisible(cb)) realClick(cb);
      try { await clearAllSelection(); } catch {}
      return result;
    } finally {
      downloadRunning = false;
    }
  }

 /* ===== 列表状态 / 全量扫描 / 行定位 ===== */
  function tableWrap() { return document.querySelector('.ant-table-wrapper'); }
  function tableBody() {
    const w = tableWrap();
    return w ? w.querySelector('.ant-table-body') : null;
  }
  /* 当前渲染出来的数据行数（不含文件夹/灰框/加载行） */
  function renderedDataRowCount() {
    try {
      const w = tableWrap();
      if (w) return w.querySelectorAll('tr.ant-table-row').length;
      return document.querySelectorAll('tr.ant-table-row').length;
    } catch { return 0; }
  }

  /* 整表 loading（刷新/切目录）才叫 loading。
   * 注意：列表分批加载时，底部"加载更多"行常驻 .ant-spin-spinning，
   * 它**不是**整表刷新。旧实现把它算成 loading，导致扫描每轮都 continue、
   * 一步也不滚动，25s 预算用完后只拿到首批 100 行 —— 这就是超多文件列表的根因。 */
  function isLoadingAnimPresent() {
    const w = tableWrap();
    if (!w) return false;
    if (w.querySelector('.table-loading-wrap')) return true;
    if (w.querySelector('.ant-spin-container.ant-spin-blur')) return true;
    for (const el of w.querySelectorAll('.ant-spin-spinning')) {
      /* 行内 spinner（加载更多、上传进度等）不代表整表在刷新 */
      if (el.closest('tr')) continue;
      return true;
    }
    return false;
  }

  /* 空目录 UI 判据。Quark 当前目录没有内容时渲染：
   *   .ant-table.ant-table-empty
   *   thead > tr.tr-header.hide（表头也藏掉）
   *   .ant-table-placeholder > .table-empty-wrap[style="opacity: 1"]
   *     └ .list-all-empty「拖拽/粘贴 到灰框内处上传文件」
   * 此时表体 0 行、高度 0，**底部永远不会渲染 tr.drag-bottom**，
   * 所以空目录只能靠这条判据收工（否则会被当成"到底但没有灰框 = 加载停滞"）。
   *
   * 判定顺序（都是硬性前提）：
   *   1) 不在整表 loading（初始加载/切目录时 ant-table-empty 和占位层就已经存在，
   *      只是 .table-empty-wrap 的内联 opacity 还是 0，绝不能只看类名）
   *   2) 没有"加载更多"行
   *   3) 当前文件表格里一个数据行都没有（挡住"动画过渡帧/旧 DOM 残留"的假空）
   *   4) 占位层可见：computed opacity 或**内联** opacity 任一 > 0.01。
   *      background 标签页里 CSS 淡入可能不跑，computed 停在 0，但内联已经是 1；
   *      反过来初始 loading 的内联是 0，所以两种状态不会混淆。 */
  function isEmptyUiVisible() {
    if (isLoadingAnimPresent()) return false;
    if (hasMoreRow()) return false;            /* 还有下一批：肯定不是空目录 */
    const scope = tableWrap() || document;
    /* 有数据行就不是空目录：切目录时占位层会先显示、旧行还没卸载。
     * 只看当前文件表格 —— 页面其它位置（弹窗/隐藏表格）的行不算，
     * 否则那些残留行会让空目录永远判不出来。 */
    try {
      if (scope.querySelector('tr.ant-table-row')) return false;
    } catch {}

    const wrap = scope.querySelector('.table-empty-wrap') || document.querySelector('.table-empty-wrap');
    if (!wrap) return false;
    /* 占位层可见 = 真空目录。computed 与内联两个来源都看：
     *  - 正常：CSS 淡入完成，computed = 1；
     *  - 后台标签页：动画可能不跑、computed 停在 0，但 React 已把内联设为 1；
     *  - 初始 loading：内联仍是 0 → 不会被误判成空目录。 */
    let computed = '';
    try { computed = getComputedStyle(wrap).opacity; } catch {}
    const inline = (wrap.style && wrap.style.opacity != null) ? String(wrap.style.opacity) : '';
    const shown = (v) => v !== '' && Number.isFinite(Number(v)) && Number(v) > 0.01;
    return shown(computed) || shown(inline);
  }

  function getVirtualScrollInfo(body = null) {
    if (!body) body = tableBody();
    if (!body) return null;
    const vt = body.querySelector('[vt]');
    if (!vt) return null;
    const vtHeight = parseFloat(vt.style.height) || parseFloat(vt.style.maxHeight) || 0;
    const renderedRows = body.querySelectorAll('tr.ant-table-row');
    if (!renderedRows.length) return { vtHeight, renderedCount: 0, rowHeight: 0, dataCount: null, isVirtual: true };
    /* 行高并不均匀（文件夹行矮、上传中/两行文件名更高），用可视行平均高度更稳；
     * 且向下取整：宁可低估总量，也不要因高估而误判"扫描不完整" */
    let sum = 0, n = 0;
    for (const row of renderedRows) {
      let h = row.offsetHeight || 0;
      if (!h) { try { h = row.getBoundingClientRect().height || 0; } catch {} }
      if (h > 0) { sum += h; n++; }
    }
    const rowHeight = n ? sum / n : 0;
    /* vt 高度里还含"非数据行"：底部 拖拽/粘贴 灰框（tr.drag-bottom）、分批加载行等。
     * 不扣掉会把总数抬高（典型：2 个文件 + 1 个灰框 → 推断 3，误报"列表没加载完"） */
    let extraH = 0, extraN = 0;
    try {
      for (const tr of body.querySelectorAll('tr:not(.ant-table-row)')) {
        if (tr.closest && tr.closest('.ant-table-measure-row')) continue;
        const stl = tr.style || {};
        if (stl.display === 'none' || stl.visibility === 'hidden') continue;
        const h = tr.offsetHeight || (tr.getBoundingClientRect ? tr.getBoundingClientRect().height : 0) || 0;
        if (h > 0) { extraH += h; extraN++; }
      }
    } catch {}
    const dataH = Math.max(0, vtHeight - extraH);
    const dataCount = rowHeight > 0 && dataH > 0 ? Math.floor(dataH / rowHeight) : null;
    return {
      vtHeight, extraHeight: extraH, extraRows: extraN,
      renderedCount: renderedRows.length, rowHeight, dataCount, isVirtual: true,
    };
  }

  /* 当前目录列表总条数：优先用虚拟滚动容器高度/行高推断
   * （"共 N 个文件"是整个分享的总数，进子文件夹后不会变，不能用来判断当前目录完整性） */
  function getExpectedRowTotal() {
    const info = getVirtualScrollInfo(tableBody());
    if (info && info.dataCount > 0) return info.dataCount;
    const hint = getListFileCountHint();
    if (typeof hint === 'number' && hint > 0) return hint;
    return null;
  }

  /* 步骤 1：等列表就绪
   * 判据：loading 动画消失 + （有行 或 确认空目录）+ 行数/容器高度连续 2 次不变 */
  async function waitListSettled(opts = {}) {
    const tag = opts.tag || 'list';
    const maxWaitMs = Number(opts.maxWaitMs) > 0 ? Number(opts.maxWaitMs) : LIST_WAIT_MS;

    const hasWrap = await until(() => tableWrap(), 200, 15 * _1s);
    if (!hasWrap) return { ok: false, reason: 'no-table' };

    let lastSig = '';
    let stable = 0;

    const g = await until(() => {
      const state = detectListState();
      /* loading（首屏/下拉加载下一批）和 unknown（行还没挂上）都继续等 */
      if (state === 'loading' || state === 'unknown') { lastSig = ''; stable = 0; return null; }
      const rows = renderedDataRowCount();
      const info = getVirtualScrollInfo(tableBody());
      /* 已经渲染出底部灰框 = 看到最后一行，不必再等签名稳定 */
      if (state === 'bottom') return { state, empty: false, rows, info };
      /* empty 也要连续 2 拍：切目录时旧占位层可能还没撤、新行还没挂上 */
      const sig = state === 'empty'
        ? `E|0|${info ? Math.round(info.vtHeight) : '-'}`
        : `${rows}|${info ? Math.round(info.vtHeight) : '-'}`;
      if (sig === lastSig) stable++; else { lastSig = sig; stable = 1; }
      if (stable < 2) return null;
      return { state, empty: state === 'empty', rows: state === 'empty' ? 0 : rows, info };
    }, 250, maxWaitMs);

    if (!g) {
      warn(`★ [${tag}] 等列表就绪超时（${maxWaitMs}ms）`);
      return { ok: false, reason: 'timeout' };
    }
    const what = g.empty ? '空目录' : `${g.rows} 行渲染${g.state === 'bottom' ? '（已到底）' : ''}`;
    log(`★ [${tag}] 列表就绪：${what}` +
        `（vt=${g.info ? g.info.vtHeight : '-'}，尾行 ${g.info ? (g.info.extraRows || 0) : 0} 行/${g.info ? Math.round(g.info.extraHeight || 0) : 0}px，` +
        `推断数据行=${g.info ? g.info.dataCount : '-'}）`);
    return { ok: true, empty: g.empty, rows: g.rows, info: g.info, total: getExpectedRowTotal() };
  }

  /* 表格底部"加载更多"行（Quark 列表是分批加载的：tr.recent-loading-tr[data-row-config-type=more]） */
  function hasLoadingMore() {
    try {
      const root = tableWrap() || document;
      return !!root.querySelector(
        '.recent-loading-tr .ant-spin-spinning, tr[data-row-config-type="more"] .ant-spin-spinning'
      );
    } catch { return false; }
  }

  /* ===== "已到底"的 UI 判据（不再靠超时/几何推算） =====
   * 依据快照实测：
   *   初始加载   → 无 tr.drag-bottom、无 more 行
   *   分批加载中 → 无 tr.drag-bottom、有 tr[data-row-config-type="more"]
   *   已到底部   → 有 tr.drag-bottom（拖拽/粘贴灰框）、无 more 行
   * 即灰框是虚拟滚动的**最后一行**，只在渲染窗口覆盖到末尾时才存在，是最直接的证据。 */
  function hasBottomDropRow(doc = document) {
    try {
      /* 限定在当前文件表格内：页面上其它表格/拖拽区也可能有 drag-bottom */
      const root = (doc.querySelector && doc.querySelector('.ant-table-wrapper')) || doc;
      const list = root.querySelectorAll('tr.drag-bottom');
      for (const tr of list) {
        if (!tr || !tr.isConnected) continue;
        if (tr.closest && tr.closest('.ant-table-measure-row')) continue;
        return true;
      }
      return false;
    } catch { return false; }
  }
  /* 是否还存在"加载更多"行（不管转圈有没有在转）：有它说明后面还有批次没来 */
  function hasMoreRow(doc = document) {
    try {
      const root = (doc.querySelector && doc.querySelector('.ant-table-wrapper')) || doc;
      return !!root.querySelector(
        'tr[data-row-config-type="more"], tr.recent-loading-tr'
      );
    } catch { return false; }
  }
  /* 列表是否已经真正到最后一行：见到灰框且没有更多批次 */
  function isListAtBottom(doc = document) {
    try {
      if (hasMoreRow(doc)) return false;
      if (hasBottomDropRow(doc)) return true;
      return false;
    } catch { return false; }
  }

  /* ===== 列表状态机（依据 quarkStatus/ 的快照归纳） =====
   * 快照 → 状态：
   *   「个人页 1 初始加载」  table-loading-wrap + ant-spin-blur + ant-table-empty + 占位层 opacity:0 + vt 0 + 0 行
   *   「个人页 2 空列表」    无 loading + **没有 [vt]** + 0 行 + 占位层 opacity:1
   *   「个人页 3 小列表」    无 loading + vt 178 + 2 行（1 文件夹 + 1 文件）+ tr.drag-bottom
   *   「个人页 4-1 中部」    无 loading + vt 2652 + 31 行 + 无 drag-bottom
   *   「个人页 4-2 加载中」  table-loading-wrap + ant-spin-blur + 旧行保留 + vt 变大
   *   「个人页 4-3 底部」    无 loading + vt 3870 + 24 行（只渲染可视窗口）+ tr.drag-bottom
   *
   * 结论：
   *   - 首屏加载和"下拉加载下一批"都表现为整表 loading，统一按 loading 处理；
   *   - 空目录唯一可靠的标志是"占位层可见"（computed 或内联 opacity），
   *     ant-table-empty / placeholder 在初始加载时就存在，不能单独当证据；
   *   - tr.drag-bottom 是虚拟滚动的最后一行，只有滚到末尾才渲染，是"到底"的硬证据；
   *   - 其余有行状态都是 middle，继续往下滚。 */
  function detectListState() {
    if (isLoadingAnimPresent()) return 'loading';
    const rows = renderedDataRowCount();
    if (rows === 0) return isEmptyUiVisible() ? 'empty' : 'unknown';
    if (hasMoreRow()) return 'middle';        /* 老版本会渲染"加载更多"行，兜底 */
    return hasBottomDropRow() ? 'bottom' : 'middle';
  }

  /* 步骤 1.5：全量滚动采集（列表分批加载 + 虚拟滚动）
   * 目标：**不靠时间预算**，把当前目录的数据行全部收齐（个人页单页只渲染十几行，
   * 且每批只加载 100 行，必须滚到底、等每一批到达）。
   *
   * 状态由 detectListState() 统一判定（对照 quarkStatus/ 六份快照）：
   *   0) empty（占位层可见 + 0 数据行）连续 2 拍确认 → 空目录，complete=true；
   *   1) bottom（渲染出 tr.drag-bottom）行集合/滚动高度稳定 → 到底，complete=true；
   *   2) middle + 已滚到底但没灰框：一屏内没有滚动空间（scrollHeight ≈ clientHeight）
   *      → 全部行已渲染，按到底收工；
   *   3) middle + 到底 + 还有下一批：spinner 在转就等，停转且长期无新行 → 加载停滞；
   *   4) loading 持续超过 LIST_WAIT_MS(45s) / unknown 持续多拍 → 未确认，complete=false。
   *
   * 返回 files：按列表顺序排列的全量文件（含最后一次读到的 checked 状态），
   * 后续勾选/标记/清除都基于它，不再用"当前渲染的十几行"。
   */
  async function scanAllRowsWithScroll(opts = {}) {
    return withListScrollLock(() => scanAllRowsWithScrollInner(opts), opts.tag || 'scan');
  }

  async function scanAllRowsWithScrollInner(opts = {}) {
    const tag = opts.tag || 'scan';
    /* 后台标签页渲染仍会被节流，步进等待略放大（用 Worker 定时器，不受 setTimeout 节流） */
    const isHidden = !!document.hidden;
    const sleepStep = isHidden ? 240 : 90;
    const stallLimit = Number(opts.stallRounds) > 0 ? Number(opts.stallRounds) : 20;
    const report = typeof opts.onProgress === 'function' ? opts.onProgress : null;

    const byFid = new Map();
    const allKeys = new Set();          /* 所有已见数据行的 key（含文件夹/无名字行） */
    const files = [];                   /* 全量文件，按首次出现顺序 */
    const addAll = () => {
      /* 只扫当前文件表格：页面其它位置（隐藏表格/弹窗）的行不能混进来，
       * 否则 allKeys/滚动签名会被污染，空目录和"到底"都判不准。 */
      const root = tableWrap() || document;
      for (const f of scanFileRows(root)) {
        const k = f.fid || f.name;
        if (!k) continue;
        if (!byFid.has(k)) { byFid.set(k, f); files.push(f); }
        else {
          const prev = byFid.get(k);
          if (f.checked) prev.checked = true;      /* 勾选状态一旦读到 true 就保留 */
          if (f.row && f.row.isConnected) prev.row = f.row;
        }
      }
      try {
        for (const tr of root.querySelectorAll('tr.ant-table-row[data-row-key]')) {
          const k = tr.getAttribute('data-row-key');
          if (k) allKeys.add(k);
        }
      } catch {}
    };
    const total = getExpectedRowTotal();
    const body = tableBody();

    if (!body) {
      addAll();
      const empty = isEmptyUiVisible();
      /* 没有表格容器：只有"确认空目录"可信；有行但容器丢失说明 DOM 异常，不能用来清记录 */
      const complete = empty;
      return { ok: true, byFid, allKeys, files, count: files.length, allCount: allKeys.size, total, empty, complete, reachedBottom: complete, timedOut: false, stalled: false };
    }

    const originTop = body.scrollTop;
    try { body.scrollTop = 0; } catch {}
    await sleep(100, true);
    addAll();

    const step = Math.max(160, Math.floor((body.clientHeight || 400) * 0.8));
    /* 后台标签页的渲染可能被节流到 ~1s/帧，末尾稳定判定要等更久，避免漏掉最后几行 */
    const bottomStable = isHidden ? 12 : 4;
    let lastSig = '';
    let stable = 0;
    let reachedBottom = false;
    let stalled = false;
    let lastReport = -1;
    let lastDiag = Date.now();
    let noMove = 0;          /* 滚动位置推不动、且没有新行：虚拟容器异常/已无更多内容 */
    let emptyStable = 0;     /* 空目录占位连续确认次数 */
    let emptyConfirmed = false;
    let loadingSince = 0;    /* 整表 loading 从什么时候开始（防止永远等下去） */
    let unknownTicks = 0;    /* 0 行但占位层不可见的连续拍数 */

    for (;;) {
      const state = detectListState();

      /* loading：首屏加载和"下拉加载下一批"都走这里（快照 1 / 4-2），等它结束。
       * 但不能无限等：账号受限/请求卡住时列表会一直转圈，超过一个列表等待
       * 周期就按"未确认"收工，让挂起门尽快 blocked。 */
      if (state === 'loading') {
        const nowTs = Date.now();
        if (!loadingSince) loadingSince = nowTs;
        else if (nowTs - loadingSince >= LIST_WAIT_MS) {
          warn(`  [${tag}] 整表 loading 已持续 ${Math.round((nowTs - loadingSince) / _1s)}s → 按未确认结束（列表没加载出来）`);
          stalled = true;
          break;
        }
        stable = 0; emptyStable = 0; unknownTicks = 0;
        await sleep(160, true);
        continue;
      }
      loadingSince = 0;

      addAll();
      if (report && files.length !== lastReport) { lastReport = files.length; try { report(files.length, allKeys.size); } catch {} }

      /* 空目录（快照 2）：占位层可见 + 0 数据行。连续 2 拍确认后收工。
       * 用当前渲染行数而不是 allKeys：扫描早段可能收过旧目录的残留行，
       * 那些行消失后 allKeys 仍非空，会把空目录挡在门外。 */
      if (state === 'empty') {
        if (++emptyStable >= 2) {
          emptyConfirmed = true; reachedBottom = true;
          /* 残留行属于已消失的旧状态：清掉，别拿它去比记录/删文件 */
          byFid.clear(); allKeys.clear(); files.length = 0;
          break;
        }
        await sleep(150, true);
        continue;
      }
      emptyStable = 0;

      /* 0 行但占位层不可见：通常是加载动画已撤、行还没挂上的过渡帧。
       * 继续等；等不到按未确认收工 —— 绝不当成空目录（否则会清记录）。 */
      if (state === 'unknown') {
        if (++unknownTicks >= stallLimit) {
          warn(`  [${tag}] 0 数据行且占位层不可见持续 ${unknownTicks} 拍 → 按未确认结束`);
          stalled = true;
          break;
        }
        await sleep(200, true);
        continue;
      }
      unknownTicks = 0;

      /* 到这里一定有渲染行：middle / bottom */
      const more = hasMoreRow();
      const scrollH = body.scrollHeight;
      const maxTop = Math.max(0, scrollH - body.clientHeight);
      const atBottom = body.scrollTop >= maxTop - 2;

      const sig = `${allKeys.size}|${Math.round(scrollH)}`;
      const grew = sig !== lastSig;
      lastSig = sig;

      /* 长时间滚动时每 5s 留一条诊断，卡住时能看出卡在"加载更多"还是滚动无效 */
      if (Date.now() - lastDiag >= 5 * _1s) {
        lastDiag = Date.now();
        log(`  [${tag}] 扫描中：文件 ${files.length} / 数据行 ${allKeys.size} / 状态 ${state}，` +
            `scrollTop=${Math.round(body.scrollTop)}/${Math.round(maxTop)}，更多批次=${more}，加载中=${hasLoadingMore()}`);
      }

      /* 底部灰框 = 已渲染到最后一行（快照 3 / 4-3） */
      if (state === 'bottom') {
        if (!grew) stable++; else stable = 0;
        if (stable >= bottomStable) { reachedBottom = true; break; }
        await sleep(120, true);
        continue;
      }

      /* middle + 已滚到底但没灰框：
       *  - 一屏内放得下（没有滚动空间）→ 全部行已渲染，按到底收工
       *    （实测 1 个文件的目录可能不渲染灰框）；
       *  - 否则等足够久仍无灰框 → 未确认（宁可清理失败，也不误删）。 */
      if (atBottom && !more) {
        const contentFits = scrollH <= (body.clientHeight || 0) + 4;
        if (contentFits) {
          if (!grew) stable++; else stable = 0;
          if (stable >= bottomStable) { reachedBottom = true; break; }
          await sleep(160, true);
          continue;
        }
        if (!grew) stable++; else stable = 0;
        if (stable >= bottomStable * 8) {
          warn(`  [${tag}] 已滚到底且无更多批次，但始终没有底部灰框 → 按未确认结束`);
          stalled = true;
          break;
        }
        await sleep(160, true);
        continue;
      }

      if (atBottom) {
        /* 到底但还有下一批：spinner 在转就无限等；spinner 停了且长期无新行 = 加载停滞 */
        if (hasLoadingMore()) stable = 0;
        else {
          if (!grew) stable++; else stable = 0;
          if (stable >= stallLimit) { stalled = true; break; }
        }
        await sleep(180, true);
        continue;
      }

      stable = 0;
      const beforeTop = body.scrollTop;
      try { body.scrollTop = Math.min(maxTop, beforeTop + step); } catch {}
      /* 滚动无位移且没有新行：容器不接受滚动/已没有更多内容，避免无限重试 */
      if (!grew && body.scrollTop <= beforeTop) {
        if (++noMove >= stallLimit) { stalled = true; break; }
      } else noMove = 0;
      await sleep(sleepStep, true);
    }

    addAll();
    /* 回到扫描前的位置：避免清理/统计把用户正在看的列表甩回顶部 */
    try { body.scrollTop = originTop; } catch {}
    await sleep(80, true);

    const empty = emptyConfirmed || (isEmptyUiVisible() && renderedDataRowCount() === 0);
    if (empty) reachedBottom = true;   /* 空目录本身就是"到底" */
    reachedBottom = reachedBottom || isListAtBottom();
    /* 推断值只用于诊断：行高不均会让它偏高/偏低，绝不能拿它当完成判据
     * （之前就因为"推断 55 < 实际 109"误判过） */
    const complete = empty || (reachedBottom && !stalled);
    log(`★ [${tag}] 全量扫描：文件 ${files.length} / 数据行 ${allKeys.size} / 推断 ${total == null ? '?' : total}` +
        `${empty ? '（空目录）' : ''} → 底部灰框=${hasBottomDropRow()} 更多批次=${hasMoreRow()} ` +
        `到底=${reachedBottom}${stalled ? '（加载停滞）' : ''} → ${complete ? '可用' : '未确认'}`);
    if (total != null && allKeys.size < total) {
      warn(`  ⚠️ 数据行 ${allKeys.size} < 推断 ${total}：推断按平均行高估算，仅作参考（以是否滚到底为准）`);
    }
    return { ok: true, byFid, allKeys, files, count: files.length, allCount: allKeys.size, total, empty, complete, reachedBottom, timedOut: false, stalled };
  }

  /* 全量快照：同一目录、刚扫过且完整时复用，避免一次操作里反复滚整表 */
  let _listSnapshot = null;
  function invalidateListSnapshot() { _listSnapshot = null; }
  /* 只返回"当前目录 + 完整 + 10 分钟内"的快照；过期快照不能用来判断文件是否还在列表 */
  function freshListSnapshot(maxAgeMs = 10 * _1m) {
    const s = _listSnapshot;
    if (!s || !s.complete) return null;
    if (s.scope !== currentListScope()) return null;
    if (Date.now() - Number(s.at || 0) > maxAgeMs) return null;
    return s;
  }

  async function collectFullList(opts = {}) {
    const scope = currentListScope();
    const reuseMs = opts.force ? 0 : 2 * _1s;
    if (_listSnapshot && _listSnapshot.complete && _listSnapshot.scope === scope &&
        Date.now() - _listSnapshot.at <= reuseMs) return _listSnapshot;
    const scan = await scanAllRowsWithScroll({ tag: opts.tag || 'full', onProgress: opts.onProgress });
    const snap = { ...scan, scope, at: Date.now() };
    if (scan.complete) _listSnapshot = snap;
    return snap;
  }

  /* 按列表顺序滚动遍历目标 fid：只向前滚，避免每行都从顶部重新找
   * （虚拟滚动 + 100+ 行时，逐条 scrollRowIntoView 会慢十几倍） */
  async function forEachRowInOrder(keys, handler, opts = {}) {
    return withListScrollLock(() => forEachRowInOrderInner(keys, handler, opts), '逐行处理');
  }

  async function forEachRowInOrderInner(keys, handler, opts = {}) {
    const list = (Array.isArray(keys) ? keys : []).filter(Boolean);
    const out = { done: 0, missed: [] };
    if (!list.length) return out;
    const body = tableBody();
    if (!body) { out.missed = list.slice(); return out; }

    const isHidden = !!document.hidden;
    const step = Math.max(160, Math.floor((body.clientHeight || 400) * 0.8));
    const sleepStep = isHidden ? 220 : 90;
    /* 上限只防「永远推不动」，按目标数放大（1000 个文件约需 1100 轮） */
    const maxLoops = Number(opts.maxLoops) > 0 ? Number(opts.maxLoops) : Math.min(20 * _1s, Math.max(600, list.length * 4 + 400));

    const originTop = body.scrollTop;
    try { body.scrollTop = 0; } catch {}
    await sleep(120, true);

    let idx = 0;
    let loops = 0;
    while (idx < list.length && loops++ < maxLoops) {
      /* 先把当前渲染窗口内、顺序连续的目标一次处理完，再滚动一屏：
       * 逐条滚动会让 100+ 行慢一个数量级 */
      let progressed = false;
      while (idx < list.length) {
        const row = findRowByFid(list[idx]);
        if (!row) break;
        try { await handler(row, list[idx], idx); } catch (e) { warn(`  行处理异常 ${String(list[idx]).slice(0, 8)}: ${e.message}`); }
        out.done++;
        idx++;
        progressed = true;
        if (loops++ > maxLoops) break;
      }
      if (idx >= list.length) break;
      if (progressed) continue;

      const before = body.scrollTop;
      const maxTop = Math.max(0, body.scrollHeight - body.clientHeight);
      if (before >= maxTop - 2) {
        /* 到底还没渲染出目标：下一批可能正在加载，等它；确实没有就记为缺失 */
        if (hasMoreRow() || hasLoadingMore()) { await sleep(220, true); continue; }
        out.missed.push(list[idx]);
        idx++;
        continue;
      }
      try { body.scrollTop = Math.min(maxTop, before + step); } catch {}
      await sleep(sleepStep, true);
    }
    try { body.scrollTop = originTop; } catch {}
    return out;
  }

  /* 清空全量勾选：虚拟滚动卸载掉的行不在 DOM 里，逐行清不到，
   * 用表头全选开关（全选 → 取消）让 React 一次性清空 selectedRowKeys */
  async function clearRowSelectionAll() {
    await clearAllSelection();
  }

  function findRowByFid(fid) {
    if (!fid) return null;
    const rows = document.querySelectorAll('tr.ant-table-row[data-row-key]');
    for (const row of rows) {
      if (row.getAttribute('data-row-key') === fid) return row;
    }
    return null;
  }

  /* 同一时刻只允许一个流程改变列表滚动位置：
   * 自动清理、手动下载、记录复核可能并发，一个往下滚、一个回顶，
   * 表现出来就是"在顶部和底部来回跳"，而且会让别的流程读到不完整的行。 */
  let _listScrollBusy = false;
  const _listScrollWaiters = [];
  async function withListScrollLock(fn, label = '') {
    if (_listScrollBusy) {
      if (label) log(`  [滚动锁] ${label} 等待其它列表操作结束...`);
      await new Promise(r => _listScrollWaiters.push(r));
    }
    _listScrollBusy = true;
    try { return await fn(); }
    finally {
      _listScrollBusy = false;
      const next = _listScrollWaiters.shift();
      if (next) next();
    }
  }

  /* 滚动直到目标行进入 DOM（虚拟滚动下必须） */
  async function scrollRowIntoView(fid, opts = {}) {
    return withListScrollLock(() => scrollRowIntoViewRaw(fid, opts), '定位行');
  }

  async function scrollRowIntoViewRaw(fid, opts = {}) {
    const isHidden = !!document.hidden;
    /* 后台标签页里每步 ~1s（定时器节流），必须放大超时，否则长列表找不到目标行 */
    const maxMs = Number(opts.maxMs) > 0 ? Number(opts.maxMs) : (isHidden ? 20 * _1s : 8 * _1s);
    const stepSleep = isHidden ? 260 : 110;
    let row = findRowByFid(fid);
    if (row) return row;
    const body = tableBody();
    if (!body) return null;

    try { body.scrollTop = 0; } catch {}
    await sleep(100, true);

    const step = Math.max(120, Math.floor((body.clientHeight || 400) * 0.7));
    const t0 = Date.now();
    for (;;) {
      row = findRowByFid(fid);
      if (row) return row;
      if (Date.now() - t0 > maxMs) return null;
      const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 2;
      if (atBottom) {
        if (hasLoadingMore()) { await until(() => !hasLoadingMore(), 150, 4 * _1s); continue; }
        await sleep(200, true);
        return findRowByFid(fid);
      }
      try { body.scrollTop = Math.min(body.scrollHeight, body.scrollTop + step); } catch {}
      await sleep(stepSleep, true);
    }
  }

  async function setRowChecked(row, desired) {
    if (!row || !row.isConnected) return false;
    const isOn = () => {
      const i = row.querySelector('input.ant-checkbox-input');
      return !!(i && i.checked) || row.classList.contains('ant-table-row-selected');
    };
    if (isOn() === desired) return true;
    const lbl = row.querySelector('label.ant-checkbox-wrapper');
    if (!lbl) return false;
    realClick(lbl);
    const ok = await until(() => (isOn() === desired ? true : null), 80, 2 * _1s);
    return !!ok;
  }

  function collectToastText() {
    let t = '';
    try {
      for (const sel of ['.ant-message-notice', '.ant-notification-notice', '.swal2-popup']) {
        for (const el of document.querySelectorAll(sel)) {
          if (isVisible(el)) t += ' ' + (el.textContent || '');
        }
      }
    } catch {}
    return t;
  }

  /* 账号被限制时删除/转存都会"假成功"，必须先识别出来
   * 注意：#portal-message 里的提示条常驻 DOM，隐藏态带 out-screen 类，不能只看尺寸 */
  function isAccountLimited() {
    try {
      const box = document.querySelector('#portal-message');
      if (!box) return false;
      const text = box.textContent || '';
      if (!/涉嫌违规|被封禁|禁止使用|限制使用/.test(text)) return false;
      const inner = box.firstElementChild || box;
      const cls = `${box.className || ''} ${inner.className || ''}`;
      if (/out-screen/.test(cls)) return false;
      return isVisible(inner);
    } catch { return false; }
  }

  /* 步骤 2 的"await until 文件已删除"：以行消失 + toast 为准（真伪由刷新后重扫复核） */
  async function awaitRowsGone(fids, timeout = 25 * _1s) {
    const alive = () => fids.filter(fid => !!findRowByFid(fid)).length;
    const t0 = Date.now();
    const r = await until(() => {
      const toast = collectToastText();
      if (/删除失败|无法删除|操作失败|不支持/.test(toast)) return 'fail';
      if (alive() === 0) {
        if (/删除成功|已删除|删除完成/.test(toast)) return 'success';
        if (Date.now() - t0 > 2 * _1s) return 'gone';
      }
      return null;
    }, 250, timeout);
    return r || 'timeout';
  }

  /* 点页面内刷新并等 loading 走完（删除后的唯一可信来源） */
  /* 点页面内刷新并等 loading 走完。
   * 返回值区分两类失败：
   *   settle-timeout → list 还在 loading，DOM 不可信，调用方必须放弃
   *   no-refresh-btn / no-loading-signal → 没点到或没看到动画，但 DOM 仍是"服务端已确认"的状态，可继续 */
  async function refreshListAndWait(opts = {}) {
    const tag = opts.tag || 'refresh';
    const settleMs = Number(opts.settleMs) > 0 ? Number(opts.settleMs) : 20 * _1s;
    let w = tableWrap();
    if (!w) return { ok: false, reason: 'no-table' };
    const btn = document.querySelector('.fl-refresh') ||
      (w.closest('.file-list') && w.closest('.file-list').querySelector('.fl-refresh'));
    if (!btn) return { ok: false, reason: 'no-refresh-btn' };

    for (let attempt = 1; attempt <= 2; attempt++) {
      const target = btn.querySelector('img') || btn;
      realClick(target);
      const appeared = await until(() => isLoadingAnimPresent(), 80, 4 * _1s);
      if (appeared) {
        const gone = await until(() => !isLoadingAnimPresent(), 150, settleMs);
        if (!gone) return { ok: false, reason: 'settle-timeout' };
        invalidateListSnapshot();   /* 列表内容已刷新，旧全量快照作废 */
        const settled = await waitListSettled({ tag, maxWaitMs: 20 * _1s });
        return settled.ok ? { ok: true } : { ok: false, reason: settled.reason };
      }
      warn(`  [${tag}] 第 ${attempt} 次点刷新未见 loading 动画`);
      await sleep(600, true);
    }
    return { ok: false, reason: 'no-loading-signal' };
  }

  /* 刷新失败分两类：卡在 loading/拿不到表格 → 致命；没点到/没动画 → 只是没刷新，DOM 仍可信 */
  function isRefreshFatal(reason) {
    return ['settle-timeout', 'timeout', 'no-table'].includes(String(reason || ''));
  }

  /* 滚动一屏：按"当前渲染窗口里实际显示的行"计算，留一行重叠，避免跳行 */
  function listScreenStep(body) {
    const fallback = Math.max(160, Math.floor((body.clientHeight || 400) * 0.8));
    try {
      const rows = [...body.querySelectorAll('tr.ant-table-row')];
      let sum = 0, n = 0;
      for (const r of rows) {
        const h = r.offsetHeight || (r.getBoundingClientRect ? r.getBoundingClientRect().height : 0) || 0;
        if (h > 0) { sum += h; n++; }
      }
      if (!n) return fallback;
      const avgH = sum / n;
      const visible = Math.max(1, Math.floor((body.clientHeight || 400) / avgH));
      return Math.max(avgH * 0.8, (visible - 1) * avgH);
    } catch { return fallback; }
  }

  /* 步骤 2：逐屏删除。
   *   1) 从顶部逐屏向下滚，直到当前渲染窗口里出现待删文件；
   *   2) 确保没有任何选中；
   *   3) 只勾选当前窗口里的待删文件，立即删除；
   *   4) 删除后刷新；删除前不在底部就回顶部；
   *   5) 重复 1~4，直到滚到底。
   * 这样选中集合永远只有"当前屏的目标"，不可能出现滚出屏幕的残留选中。 */
  async function deleteFilesByFids(fids, opts = {}) {
    return withListScrollLock(() => deleteFilesByFidsByScreens(fids, opts), opts.tag || '删除');
  }

  async function deleteFilesByFidsByScreens(fids, opts = {}) {
    const tag = opts.tag || 'delete';
    const out = { requested: fids.length, picked: 0, pickedFids: [], result: 'none', failed: [], still: [] };
    if (!fids || !fids.length) return out;
    if (isAccountLimited()) {
      warn('⛔ 账号受限提示可见，跳过删除');
      out.result = 'account-limited';
      out.failed = fids.slice();
      return out;
    }

    const targets = [...new Set(fids)];
    const remaining = new Set(targets);
    const failed = new Set();
    if (!tableBody()) { out.result = 'no-table'; out.failed = targets.slice(); return out; }

    const isHidden = !!document.hidden;
    const maxRounds = Math.min(1000, targets.length + 40);
    let round = 0;
    let anyDeleted = false;

    while (remaining.size && round++ < maxRounds) {
      if (isPaused()) { out.result = 'paused'; break; }

      /* 每轮重新取容器：刷新后 React 可能替换 .ant-table-body，旧引用会失效 */
      const body = tableBody();
      if (!body) { out.result = 'no-table'; break; }

      /* 每一轮都从顶部开始逐屏找：删除后列表会重排，从头扫最可靠 */
      try { body.scrollTop = 0; } catch {}
      await sleep(120, true);

      let deletedThisRound = 0;
      let scannedScreens = 0;

      for (;;) {
        if (++scannedScreens > 3000 && !deletedThisRound) {
          warn('  本屏扫描次数异常，结束本轮');
          break;
        }
        if (isLoadingAnimPresent()) { await sleep(160, true); continue; }
        if (isPaused()) { out.result = 'paused'; break; }

        /* 当前渲染窗口里的目标行 */
        const rows = [...body.querySelectorAll('tr.ant-table-row[data-row-key]')];
        const hitRows = rows.filter(r => remaining.has(r.getAttribute('data-row-key')));

        if (hitRows.length) {
          /* 1) 确保没有任何选中 */
          await clearAllSelection();
          if (hasAnyRowSelected()) {
            warn('  仍有残留勾选，放弃本次删除（避免删到目标之外的文件）');
            out.result = 'selection-dirty';
            for (const fid of remaining) failed.add(fid);
            remaining.clear();
            break;
          }

          /* 2) 只勾选当前窗口里的目标 */
          const picked = [];
          for (const row of hitRows) {
            const fid = row.getAttribute('data-row-key');
            if (await setRowChecked(row, true)) picked.push(fid);
          }
          if (picked.length !== hitRows.length) {
            warn(`  本屏只勾选到 ${picked.length}/${hitRows.length} 个，跳过本屏`);
            await clearAllSelection();
            for (const row of hitRows) {
              const fid = row.getAttribute('data-row-key');
              failed.add(fid);
              remaining.delete(fid);
            }
            deletedThisRound++;
            break;
          }
          if (!hasAnyRowSelected()) {
            warn('  勾选后表头显示无选中，放弃本次删除');
            out.result = 'selection-lost';
            break;
          }

          const wasAtBottom = body.scrollTop >= Math.max(0, body.scrollHeight - body.clientHeight) - 2;

          out.picked += picked.length;
          out.pickedFids.push(...picked);
          log(`  第 ${round} 轮/本屏删除 ${picked.length} 个：` +
              picked.slice(0, 6).map(f => String(f).slice(0, 8)).join('、') + (picked.length > 6 ? '…' : ''));

          if (!await clickDeleteButton(8 * _1s)) {
            warn('  未找到顶栏删除按钮');
            out.result = 'delete-button-missing';
            break;
          }
          if (!await confirmDeleteDialog(8 * _1s)) {
            warn('  未找到删除确认按钮');
            await until(() => !document.querySelector('.base-confirm-modal'), 100, 2 * _1s);
            out.result = 'confirm-missing';
            break;
          }

          const st = await awaitRowsGone(picked, 25 * _1s);
          log(`  本屏删除结果：${st}（${picked.length} 个）`);
          await until(() => !document.querySelector('.base-confirm-modal'), 100, 2 * _1s);

          /* 3) 刷新列表 */
          const rf = await refreshListAndWait({ tag: tag + '-refresh' });
          if (!rf.ok && isRefreshFatal(rf.reason)) {
            out.result = 'unverified';
            out.failed = targets.slice();
            return out;
          }
          /* 4) 删除前不在底部 → 回顶部（下一轮本来就从头扫，这里只是立即复位） */
          if (!wasAtBottom) { try { (tableBody() || body).scrollTop = 0; } catch {} }
          await sleep(120, true);

          if (st === 'fail' || st === 'timeout') {
            for (const fid of picked) { failed.add(fid); remaining.delete(fid); }
          } else {
            anyDeleted = true;
            for (const fid of picked) remaining.delete(fid);
          }
          deletedThisRound++;
          break;   /* 回到 while，重新从顶部开始 */
        }

        /* 当前窗口没有目标：向下滚一屏 */
        const maxTop = Math.max(0, body.scrollHeight - body.clientHeight);
        if (body.scrollTop >= maxTop - 2) {
          if (hasMoreRow() || hasLoadingMore()) { await sleep(220, true); continue; }
          for (const fid of [...remaining]) {
            warn(`  目标 ${String(fid).slice(0, 8)} 已不在列表，放弃`);
            failed.add(fid);
            remaining.delete(fid);
          }
          break;
        }
        try { body.scrollTop = Math.min(maxTop, body.scrollTop + listScreenStep(body)); } catch {}
        await sleep(isHidden ? 220 : 90, true);
      }

      if (!deletedThisRound) break;
    }

    /* 暂停：不再滚动复核，未处理的目标全部记为失败 */
    if (out.result === 'paused') {
      out.failed = [...new Set([...failed, ...remaining])];
      log(`★ [${tag}] 逐屏删除暂停：请求 ${out.requested}，勾选 ${out.picked}，未处理 ${remaining.size}`);
      invalidateListSnapshot();
      return out;
    }

    /* 最终复核：完整扫描一次，报告仍在列表的目标 */
    let scan = null;
    /* 本函数已持有滚动锁，这里必须用无锁版本，否则会自己等自己 */
    try { scan = await scanAllRowsWithScrollInner({ tag: tag + '-verify' }); } catch {}
    if (scan && scan.complete) {
      out.still = targets.filter(fid => scan.byFid.has(fid));
    } else {
      warn('  删除后复核扫描未确认完整，只报告本轮失败项');
      out.still = [...failed];
      out.result = 'unverified';
    }
    out.failed = [...new Set([...failed, ...out.still])];
    if (out.result === 'none') {
      out.result = out.still.length ? 'partial' : (anyDeleted ? 'deleted' : 'none');
    }
    log(`★ [${tag}] 逐屏删除汇总：请求 ${out.requested}，勾选 ${out.picked}，仍存在 ${out.still.length}（${out.result}）`);
    invalidateListSnapshot();   /* 文件集已变，旧全量快照作废 */
    return out;
  }

  /* ===== FDM 下载完成 → 删云端文件 =====
   * 页面看不到本地下载进度，真正的"完成"信号由本机 Python 工具
   * （AutoCleanOrMoveFDMCache.pyw）提供：它监听 FDM 的 db.sqlite，搬运成功（已校验大小）
   * 后登记到 quark_pending_delete.json，并通过 http://127.0.0.1:8732 暴露给这里。 */
  function fdmAvailable() {
    try { return typeof GM_xmlhttpRequest === 'function'; } catch { return false; }
  }

  function fdmRequest(path, opts = {}) {
    return new Promise((resolve, reject) => {
      if (!fdmAvailable()) { reject(new Error('GM_xmlhttpRequest 不可用')); return; }
      const data = opts.data ? JSON.stringify(opts.data) : undefined;
      GM_xmlhttpRequest({
        method: opts.method || 'GET',
        url: FDM_BRIDGE + path,
        headers: data ? { 'Content-Type': 'application/json' } : {},
        data,
        timeout: opts.timeout || (4 * _1s),
        onload: (r) => {
          try { resolve(JSON.parse((r && r.responseText) || '{}')); }
          catch { resolve(null); }
        },
        onerror: () => reject(new Error('bridge-unreachable')),
        ontimeout: () => reject(new Error('bridge-timeout')),
        onabort: () => reject(new Error('bridge-abort')),
      });
    });
  }

  function fdmStripDupSuffix(name) {
    return String(name || '').replace(/\s*\(\d+\)(?=\.[^.]+$)/, '').trim();
  }

  function fdmNormName(v) {
    return String(v ?? '')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /* 待删条目可能用到的名字键：自身名字 / 链接里的 filename，以及各自去掉 (1) 副本后缀的形式 */
  function fdmItemNameKeys(it) {
    const keys = new Set();
    const add = (v) => {
      const s = fdmNormName(v);
      if (!s) return;
      keys.add(s);
      const d = fdmStripDupSuffix(s);
      if (d) keys.add(d);
    };
    add(it && it.name);
    try { add(new URL(String((it && it.url) || '')).searchParams.get('filename')); } catch {}
    return [...keys];
  }

  /* FDM 已完成但**没有下载记录**的项：如果当前列表里确实有同名文件，
   * 说明本地那份已经下完/已搬走，云端留着的正是要删的副本 —— 按名字认领后删除。
   * 以前这种情况只会打一句"先留着"，于是文件永远留在云端，还会挡住下一轮转存。
   * 安全约束：必须全表滚动扫到**唯一一个**同名行才认领；多个同名或扫不到都不动。 */
  async function fdmAdoptByName(items, opts = {}) {
    const out = { plan: [], ambiguous: [], scanned: false, count: 0 };
    const list = (items || []).filter(it => fdmItemNameKeys(it).length > 0);
    if (!list.length) return out;

    let scan = opts.scan || null;
    if (!scan) {
      try { scan = await scanAllRowsWithScroll({ tag: 'fdm-adopt', maxMs: opts.scanMs || 20 * _1s }); }
      catch (e) { warn('☁️ 认领扫描异常', e); }
    }
    if (!scan) return out;
    out.scanned = true;
    out.count = scan.count || 0;
    if (!scan.complete) {
      warn(`☁️ FDM 认领：列表扫描未到末尾（底部灰框=${hasBottomDropRow()} 更多批次=${hasMoreRow()}）` +
           `，只认领本轮确实看到的行`);
    }

    const byName = new Map();
    try {
      for (const f of scan.byFid.values()) {
        const n = fdmNormName((f && f.name) || '');
        if (!n || !f.fid) continue;
        if (!byName.has(n)) byName.set(n, []);
        const arr = byName.get(n);
        if (!arr.some(x => x.fid === f.fid)) arr.push(f);
      }
    } catch {}

    for (const it of list) {
      const keys = fdmItemNameKeys(it);
      let hit = null;
      let multi = false;
      for (const k of keys) {
        const arr = byName.get(k);
        if (!arr || !arr.length) continue;
        if (arr.length > 1) { multi = true; continue; }
        hit = arr[0];
        break;
      }
      if (hit) {
        out.plan.push({ fid: hit.fid, how: 'adopted-name', item: it, adopted: it.name || '' });
        log(`⚕ FDM 已完成「${it.name || it.url}」：无下载记录，但列表里有同名文件 → 认领后删除`);
      } else if (multi) {
        out.ambiguous.push(it.name || it.url);
        warn(`☁️ FDM 认领：「${it.name || it.url}」在列表里有多个同名文件，无法唯一定位 → 不删`);
      }
    }
    return out;
  }

  /* 待删条目 → 下载记录里的 fid：先按签名链接精确比，再按文件名兜底。
   * 按名兜底必须限定在当前目录：不同目录（甚至同一目录的不同季）可能同名，
   * 拿别的目录的记录去删当前列表的文件，会把"还在下载/还没下载"的那份清掉。
   * 同名候选不唯一时宁可返回 null（交给认领/残留跟踪），也不猜。 */
  function fdmMatchRecord(recs, item, scope) {
    const url = String(item.url || '').trim();
    if (url) {
      for (const fid of Object.keys(recs)) {
        const r = recs[fid];
        if (r && r.link && String(r.link).trim() === url) return { fid, how: 'url' };
      }
    }
    const names = new Set();
    try {
      const f = new URL(url).searchParams.get('filename');
      if (f) names.add(f.trim());
    } catch {}
    if (item.name) names.add(String(item.name).trim());
    const keys = new Set([...names].map(fdmStripDupSuffix).filter(Boolean));
    if (!keys.size) return null;
    const hitFids = [];
    for (const fid of Object.keys(recs)) {
      const r = recs[fid];
      if (!r || !r.name) continue;
      if (keys.has(String(r.name).trim()) || keys.has(fdmStripDupSuffix(r.name))) hitFids.push(fid);
    }
    if (!hitFids.length) return null;
    const sc = String(scope || '');
    if (sc) {
      const same = hitFids.filter(f => String((recs[f] && recs[f].scope) || '') === sc);
      if (same.length === 1) return { fid: same[0], how: 'name' };
      if (same.length > 1) return null;
      /* 当前目录没有同名记录：只有全表唯一一条、且它没有目录标记（老记录）才接受 */
      if (hitFids.length === 1 && !String((recs[hitFids[0]] && recs[hitFids[0]].scope) || '')) {
        return { fid: hitFids[0], how: 'name' };
      }
      return null;
    }
    return hitFids.length === 1 ? { fid: hitFids[0], how: 'name' } : null;
  }

  let _fdmBusy = false;
  let _fdmFail = 0;
  let _fdmNextAt = 0;
  let _fdmStaleScanAt = 0;

  function fdmUnmatchedKey(it) {
    const url = String((it && it.url) || '').trim();
    if (url) return url;
    return 'name:' + String((it && it.name) || '').trim();
  }

  /* FDM 已完成但没有下载记录的项：先记账（首次见到的时间），
   * 满 7 天 + 列表已加载完 + 列表里确实找不到同名文件 → ack 掉，别让它永远挂在 /pending。 */
  async function reclaimStaleFdmItems(unmatched) {
    const out = { tracked: 0, acked: 0, expired: 0, skipped: 0 };
    if (!unmatched || !unmatched.length) return out;
    const store = gmGet(GM_FDM_UNMATCHED, {}) || {};
    const now = Date.now();
    for (const it of unmatched) {
      const k = fdmUnmatchedKey(it);
      if (!k) continue;
      if (!store[k]) { store[k] = now; out.tracked++; }
    }
    /* 清掉已经不在 /pending 里的跟踪项 */
    const liveKeys = new Set(unmatched.map(fdmUnmatchedKey));
    for (const k of Object.keys(store)) if (!liveKeys.has(k)) delete store[k];

    const aged = unmatched.filter(it => {
      const ts = store[fdmUnmatchedKey(it)] || now;
      return now - ts >= FDM_UNMATCHED_TTL_MS;
    });
    if (out.tracked) {
      const names = unmatched.slice(0, 5).map(it => it.name || it.url).join('、');
      log(`☁️ FDM 残留项：新增跟踪 ${out.tracked} 个（无下载记录，${Math.round(FDM_UNMATCHED_TTL_MS / _1d)} 天后若列表仍无此文件才清理）：`
          + names + (unmatched.length > 5 ? '…' : ''));
    }
    if (!aged.length) { gmSet(GM_FDM_UNMATCHED, store); return out; }

    out.expired = aged.length;
    if (!isListLoaded()) { out.skipped = aged.length; gmSet(GM_FDM_UNMATCHED, store); return out; }
    /* 全表扫描比较重，限制频率 */
    if (now - _fdmStaleScanAt < 10 * _1m) { out.skipped = aged.length; gmSet(GM_FDM_UNMATCHED, store); return out; }
    _fdmStaleScanAt = now;

    let scan = (_listSnapshot && _listSnapshot.complete && _listSnapshot.scope === currentListScope())
      ? _listSnapshot : null;
    if (!scan) {
      try { scan = await scanAllRowsWithScroll({ tag: 'fdm-stale', maxMs: 20 * _1s }); } catch (e) { warn('☁️ 残留项扫描异常', e); }
    }
    if (!scan || scan.complete !== true) {
      log('☁️ FDM 残留项：列表未确认完整，本轮不清理');
      out.skipped = aged.length;
      gmSet(GM_FDM_UNMATCHED, store);
      return out;
    }
    const present = new Set();
    try {
      for (const f of scan.byFid.values()) {
        const n = String((f && f.name) || '').trim();
        if (!n) continue;
        present.add(n);
        present.add(fdmStripDupSuffix(n));
      }
    } catch {}

    const gone = aged.filter(it => {
      const n = String(it.name || '').trim();
      if (!n) return false;
      return !present.has(n) && !present.has(fdmStripDupSuffix(n));
    });
    if (!gone.length) {
      log(`☁️ FDM 残留项：${aged.length} 个已超期，但文件仍在列表中 → 保留跟踪`);
      gmSet(GM_FDM_UNMATCHED, store);
      return out;
    }
    log(`☁️ FDM 残留项：${gone.length} 个超过 7 天且列表中已不存在 → ack 清理（不删任何文件）`);
    try {
      const a = await fdmRequest('/ack', { method: 'POST', data: { urls: gone.map(it => it.url) } });
      out.acked = (a && a.acked) || 0;
    } catch (e) { warn('☁️ 残留项 ack 失败（下轮重试）', e); }
    if (out.acked > 0) {
      for (const it of gone) delete store[fdmUnmatchedKey(it)];
    }
    gmSet(GM_FDM_UNMATCHED, store);
    return out;
  }

  /* 纯执行：拉 /pending → 匹配 fid → 删云端 → 复核 → 清记录 + ack。
   * 不做状态守卫/退避，供清理流程（流程开始）和定时同步共用 */
  async function purgeFdmConfirmed(opts = {}) {
    if (_fdmBusy) return { ok: false, reason: 'busy' };
    if (!isListPage()) return { ok: false, reason: 'not-list-page' };
    if (!fdmAvailable()) return { ok: false, reason: 'no-api' };
    const tag = opts.tag || 'fdm';
    _fdmBusy = true;
    try {
      let res;
      try { res = await fdmRequest('/pending', { timeout: opts.timeout || (4 * _1s) }); }
      catch (e) { return { ok: false, reason: 'bridge-unreachable', message: e.message }; }

      if (!res || res.ok !== true) return { ok: false, reason: 'bad-response' };

      const items = Array.isArray(res.items) ? res.items : [];
      if (!items.length) return { ok: true, pending: 0, deleted: 0, acked: 0 };

      const recs = loadDlRecords();
      const plan = [];
      let unmatched = [];
      for (const it of items) {
        const m = fdmMatchRecord(recs, it, currentListScope());
        if (m) plan.push({ fid: m.fid, how: m.how, item: it });
        else unmatched.push(it);
      }

      /* 没有下载记录的两种情况：
       *  ① 列表里还有同名文件 → 本地已下完，云端这份就是待删的 → 认领后删除（本轮就清掉，
       *     否则会一直留在云端、并且挡住下一轮转存）；
       *  ② 列表里确实没有了 → 记时间戳，7 天后 ack 掉，避免永远挂在 /pending。 */
      if (unmatched.length) {
        try {
          /* 优先复用当前完整快照/清理流程刚扫过的结果，避免 FDM 轮询又整表滚一遍 */
          const useScan = opts.scan || (
            _listSnapshot && _listSnapshot.complete && _listSnapshot.scope === currentListScope()
              ? _listSnapshot : null
          );
          const adopt = await fdmAdoptByName(unmatched, { scanMs: opts.scanMs || 20 * _1s, scan: useScan });
          if (adopt.plan.length) {
            for (const p of adopt.plan) plan.push(p);
            const taken = new Set(adopt.plan.map(p => p.item.url || p.item.name));
            unmatched = unmatched.filter(it => !taken.has(it.url || it.name));
            log(`☁️ [${tag}] 无记录认领 ${adopt.plan.length} 个（列表同名）→ 合并到删除计划`);
          }
          if (adopt.ambiguous.length) {
            warn(`☁️ [${tag}] ${adopt.ambiguous.length} 个无法唯一定位：${adopt.ambiguous.join('、')}`);
          }
        } catch (e) { warn('☁️ FDM 认领异常（继续按残留项处理）', e); }
      }

      let stale = null;
      if (unmatched.length) {
        try { stale = await reclaimStaleFdmItems(unmatched); }
        catch (e) { warn('☁️ 处理 FDM 残留项异常', e); }
      }
      if (!plan.length) {
        return { ok: true, pending: items.length, deleted: 0, acked: (stale && stale.acked) || 0, unmatched: unmatched.length };
      }

      log(`☁️ [${tag}] 云端待删 ${plan.length} 个：${plan.map(p => p.item.name || p.fid.slice(0, 8)).join('、')}`);
      const del = await deleteFilesByFids(plan.map(p => p.fid), { tag });
      const picked = new Set(del.pickedFids || []);
      const still = new Set(del.still || []);
      /* 只有「删除流程完整跑完 + 删除后全量复核可信」时，still 才代表真实剩余集合：
       *   deleted / partial  → 复核扫描 complete，still 可信
       *   paused / unverified / delete-button-missing / confirm-missing / selection-* / no-table
       *                      → still 只是空数组或本轮失败项，用它推导 gone 会把
       *                        「没删成的文件」当成「已删除」清掉记录并 ack，
       *                        于是云端文件留着、记录没了、下一轮还会重复下载。 */
      const delTrusted = del.result === 'deleted' || del.result === 'partial';
      const gone = delTrusted
        ? plan.filter(p => picked.has(p.fid) && !still.has(p.fid))
        : [];
      if (!delTrusted && picked.size) {
        warn(`☁️ [${tag}] 删除结果不可信（${del.result}）：本轮保留 ${picked.size} 条记录、不 ack，下一轮重试`);
      }

      let acked = 0;
      if (gone.length) {
        clearDlRecordsFids(gone.map(p => p.fid), {
          reason: 'fdm-deleted',
          info: `${tag} 云端删除确认 ${gone.length}/${plan.length}`,
        });
        refreshGray();
        try {
          const a = await fdmRequest('/ack', { method: 'POST', data: { urls: gone.map(p => p.item.url) } });
          acked = (a && a.acked) || 0;
        } catch (e) { warn('☁️ ack 失败（下轮会重试）', e); }
      }
      log(`☁️ [${tag}] 云端删除：确认 ${gone.length} / 计划 ${plan.length}（ack ${acked}）`);
      return { ok: true, pending: items.length, deleted: gone.length, acked: acked + ((stale && stale.acked) || 0) };
    } catch (e) {
      warn('☁️ 同步 FDM 完成状态异常', e);
      return { ok: false, reason: String((e && e.message) || e) };
    } finally {
      _fdmBusy = false;
    }
  }

  /* 定时/等待用：加状态守卫与失败退避（清理流程内部直接调 purgeFdmConfirmed） */
  async function syncFdmFinishedDeletes(opts = {}) {
    if (!isListPage()) return { ok: false, reason: 'not-list-page' };
    /* 后台轮询也会删云端文件：只在「来自：分享」目录树里做，其它个人页文件夹一律不动 */
    if (!isTransferTreeView()) return { ok: false, reason: 'not-transfer-dir' };
    if (isPaused()) return { ok: false, reason: 'paused' };
    if (!fdmAvailable()) return { ok: false, reason: 'no-api' };
    if (_fdmBusy) return { ok: false, reason: 'busy' };
    if (!opts.force && Date.now() < _fdmNextAt) return { ok: false, reason: 'backoff' };
    if (GATE.state === 'cleanup' || GATE.state === 'downloading' || downloadRunning) {
      return { ok: false, reason: 'busy-local' };
    }
    const r = await purgeFdmConfirmed(opts);
    if (r.ok) { _fdmFail = 0; _fdmNextAt = 0; return r; }
    if (r.reason === 'bridge-unreachable') {
      _fdmFail++;
      const wait = Math.min(10 * _1m, _1m * _fdmFail);
      _fdmNextAt = Date.now() + wait;
      if (_fdmFail === 1) log(`☁️ 本地桥不可用（${r.message || 'unreachable'}），${Math.round(wait / _1s)}s 后再试`);
    }
    return r;
  }

  function isListLoaded() { return !isLoadingAnimPresent(); }

  /* 清空全量勾选：虚拟滚动卸载掉的行不在 DOM 里，逐行清不到，
   * 必须用表头全选开关（全选 → 取消）让 React 一次性清空 selectedRowKeys。
   * 删除前若残留未清，会连同目标之外的文件一起删掉。 */
  async function clearAllSelection() {
    const rows = document.querySelectorAll('tr.ant-table-row, [data-row-key]');
    for (const row of rows) {
      if (!row.classList.contains('ant-table-row-selected')) continue;
      const lbl = row.querySelector('label.ant-checkbox-wrapper');
      if (!lbl) continue;
      realClick(lbl);
      await until(() => {
        const i = row.querySelector('input.ant-checkbox-input');
        return !(i && i.checked) && !row.classList.contains('ant-table-row-selected');
      }, 50, _1s);
    }
    /* 再走表头：把已卸载行里的选中一并清掉。
     * Ant 表头语义：全选态点一次=清空；部分选中点一次=全选，必须再点一次取消。
     * 旧写法无条件点两次，在"本来是全选"时会变回全选，反而把整页都选中。 */
    const head = document.querySelector('.ant-table-thead input.ant-checkbox-input');
    const wrap = head && head.closest('label.ant-checkbox-wrapper');
    if (!head || !wrap) return;
    if (!head.checked && !head.indeterminate) return;
    const wasChecked = !!head.checked;
    realClick(wrap);
    await sleep(150, true);
    if (!wasChecked) {
      realClick(wrap);
      await sleep(150, true);
    }
    await until(() => {
      const h = document.querySelector('.ant-table-thead input.ant-checkbox-input');
      return h && !h.checked && !h.indeterminate;
    }, 60, 3 * _1s);
  }

  /* 是否还有任何勾选（表头 checked/indeterminate 能覆盖已卸载行） */
  function hasAnyRowSelected() {
    const h = document.querySelector('.ant-table-thead input.ant-checkbox-input');
    if (h && (h.checked || h.indeterminate)) return true;
    return !!document.querySelector('tr.ant-table-row-selected');
  }

  async function clickDeleteButton(timeout = 6 * _1s) {
    const match = (el) => {
      if (!isVisible(el)) return false;
      const txt = (el.textContent || '').replace(/\s+/g, '');
      const title = el.getAttribute('title') || el.getAttribute('aria-label') || '';
      return txt === '删除' || title === '删除';
    };
    const btn = await until(() => {
      for (const el of document.querySelectorAll('.btn-group button.btn-file, .btn-group button.ant-btn')) {
        if (match(el)) return el;
      }
      for (const el of document.querySelectorAll('.btn-operate button, .list-header button, .btn-group button')) {
        if (match(el)) return el;
      }
      for (const el of document.querySelectorAll('button.btn-file, button.ant-btn, button[class*="btn"]')) {
        if (match(el)) return el;
      }
      return null;
    }, 150, timeout);
    if (!btn) return false;
    realClick(btn);
    return true;
  }

  async function confirmDeleteDialog(timeout = 6 * _1s) {
    const btn = await until(() => {
      const modal =
            document.querySelector('.base-confirm-modal .ant-modal') ||
            document.querySelector('.ant-modal-root .ant-modal-wrap[role="dialog"] .ant-modal') ||
            findVisibleModal();
      if (!modal || !isVisible(modal)) return null;
      const primary = modal.querySelector('.ant-modal-footer .ant-btn-primary');
      if (primary && isVisible(primary)) {
        const txt = (primary.textContent || '').replace(/\s+/g, '');
        if (/确认删除|确定删除|^删除$|^确定$|^确认$/.test(txt)) return primary;
      }
      for (const b of modal.querySelectorAll('.ant-modal-footer button')) {
        if (!isVisible(b)) continue;
        const txt = (b.textContent || '').replace(/\s+/g, '');
        if (/确认删除|确定删除|^删除$|^确定$|^确认$/.test(txt)) return b;
      }
      return null;
    }, 200, timeout);
    if (!btn) return false;
    realClick(btn);
    return true;
  }

 /* ================= 清理（步骤 1-3） ================= */

  /* 步骤 3：只按"删除后的列表"清记录 —— 不看时间，只看文件是否还在列表里 */
  /* 扫描结果是否可用来清记录：
   *   只认 UI 证据 —— 已渲染出底部灰框（complete），不再看条数推算，也不看耗时。 */
  function scanTrust(s) {
    return !!(s && s.complete === true);
  }

  /* 步骤 3：只清"文件确实不在列表里"的记录。
   * byFid 由调用方用"已确认到底"的全量扫描给出（scanTrust）。
   * 不能再对每个候选 scrollRowIntoView 判存在：长列表 + 后台节流下 8s 滚不到，
   * 会把仍然存在的文件误判成"已删除"从而清掉记录——这正是误删的来源。
   *
   * 两道保险（2026-11-28 加）：
   *   1) 二次确认：同一条记录必须**连续两轮**（间隔 ≥ MISSING_MIN_GAP_MS）都被判"不在列表"
   *      才清。虚拟滚动/后台节流导致的单轮漏行、切目录瞬间的假空目录，
   *      最多让记录多留一轮，不会直接把整批记录清掉。
   *   2) 抽样反证：本轮待清的记录里随便挑一条滚过去，找到就整批保留。 */
  async function clearRecordsMissingFromList(byFid, scope, opts = {}) {
    const out = { removed: [], kept: 0, noScope: 0, unverified: 0, pendingVerify: 0, names: [] };
    if (!scope) return out;
    const recs = loadDlRecords();
    const candidates = [];
    for (const fid of Object.keys(recs)) {
      const r = recs[fid];
      if (!r) { candidates.push(fid); continue; }   /* 脏数据：没有对象，直接清 */
      const s = String(r.scope || '');
      if (!s) { out.noScope++; continue; }          /* 无归属目录：不猜，保留 */
      if (s !== scope) continue;                    /* 其它目录：不动 */
      if (byFid.has(fid)) { out.kept++; continue; } /* 文件还在：不动 */
      candidates.push(fid);
    }
    if (!candidates.length) return out;
    if (isPaused()) { out.unverified = candidates.length; return out; }

    /* ---- 二次确认：登记本轮缺失，只有上一轮也缺失且间隔够久才清 ---- */
    const now = Date.now();
    const store = gmGet(GM_DL_MISSING, {}) || {};
    /* 只重建当前目录的登记：其它目录的条目原样保留（否则来回切目录永远攒不够两轮） */
    const nextStore = {};
    for (const [fid, st] of Object.entries(store)) {
      if (!st || typeof st !== 'object') continue;
      if (now - Number(st.first || 0) > 30 * _1d) continue;   /* 过期登记丢弃 */
      if (String(st.scope || '') === scope) continue;
      nextStore[fid] = st;
    }
    const confirmed = [], fresh = [];
    for (const fid of candidates) {
      const prev = store[fid];
      const sameDir = prev && String(prev.scope || '') === scope;
      if (sameDir && now - Number(prev.first || 0) >= MISSING_MIN_GAP_MS) confirmed.push(fid);
      else fresh.push(fid);
      nextStore[fid] = sameDir ? prev : { first: now, scope };
    }
    /* 文件回来了 / 换了目录 / 记录已清：对应的缺失标记一起清掉 */
    const keepKeys = Object.keys(nextStore);
    if (keepKeys.length > 800) for (const k of keepKeys.slice(0, keepKeys.length - 800)) delete nextStore[k];
    gmSet(GM_DL_MISSING, nextStore);
    if (fresh.length) {
      out.pendingVerify = fresh.length;
      log(`  记录清理：${fresh.length} 条本轮首次确认不在列表，先保留；下一轮（≥${Math.round(MISSING_MIN_GAP_MS / _1m)} 分钟）复核仍缺失才清`);
    }
    if (!confirmed.length) return out;

    /* 抽样复核（只用于"发现反例"）：找到任何一条就整批不清 */
    const sample = confirmed[0];
    const row = await scrollRowIntoView(sample, {
      maxMs: Number(opts.verifyMs) > 0 ? Number(opts.verifyMs) : 15 * _1s,
    });
    if (row) {
      out.kept += confirmed.length;
      warn(`  抽样复核：记录 ${String(sample).slice(0, 8)}「${(recs[sample] && recs[sample].name) || ''}」仍在列表，本轮不清任何记录`);
      return out;
    }
    if (isLoadingAnimPresent()) {
      out.unverified += confirmed.length;
      warn('  抽样复核期间列表在刷新，本轮不清任何记录');
      return out;
    }

    const dead = confirmed.slice();
    const names = dead.map(fid => (recs[fid] && recs[fid].name) || fid);
    clearDlRecordsFids(dead, {
      reason: 'not-in-list',
      info: `${scope} 连续两轮确认缺失`,
    });
    for (const fid of dead) delete nextStore[fid];
    gmSet(GM_DL_MISSING, nextStore);
    out.removed = dead;
    out.names = names;
    return out;
  }

  let _cleanupRunning = false;
  async function runCleanupRound(opts = {}) {
    if (_cleanupRunning) {
      warn('清理：已有清理在执行，跳过本次');
      return { ok: false, reason: 'busy' };
    }
    _cleanupRunning = true;
    try { return await cleanupRoundCore(opts); }
    finally { _cleanupRunning = false; }
  }

  async function cleanupRoundCore(opts = {}) {
    const tag = opts.tag || 'cleanup';
    const t0 = Date.now();
    if (!isListPage()) return { ok: false, reason: 'not-list-page' };
    if (isPaused() && !opts.manual) return { ok: false, reason: 'paused' };
    if (isAccountLimited()) return { ok: false, reason: 'account-limited' };

    /* 只在真实文件夹视图里做破坏性操作（删文件 + 清记录）。
     * 最近/视频/图片/文档/音频/BT/我的分享/回收站 都不是目录：
     * 它们的 scope 只是视图名，按 scope 清记录会误伤；回收站里删除是永久的。 */
    if (!isFolderListView()) {
      log(`★ [${tag}] 当前不是文件夹视图（${location.hash || '#/list/all'}），跳过清理（不删文件、不清记录）`);
      return { ok: false, reason: 'not-folder-view', skip: true };
    }

    /* ---- 1. 等文件列表加载完 ---- */
    const settled = await waitListSettled({ tag, maxWaitMs: opts.listWaitMs });
    if (!settled.ok) return { ok: false, reason: 'list-' + settled.reason };

    /* 目录身份：整轮清理必须钉在同一个目录。
     * 清理会滚整表再按 fid 清记录，一旦中途 SPA 切了目录（hash 与 DOM 还可能先后错开），
     * 就会变成"扫的是 A、比的是 B"，把 B 的记录整批当成"文件已不存在"清掉。 */
    const id0 = captureListIdentity();
    const scope = id0.scope;
    if (!scope) return { ok: false, reason: 'no-scope' };
    /* 只有「来自：分享」转存目录树里才自动删除云端文件。
     * 其它个人页文件夹：不删文件、不动"文件还在"的记录，只清"文件已经不在"的残留记录。
     * 手动点「立即清理」视为明确授权，仍可删（但会先弹确认）。 */
    const transferDir = isTransferTreeView();
    const allowDelete = transferDir || opts.manual === true;
    if (!transferDir) {
      log(`★ [${tag}] 非「来自：分享」目录（${scope}）：本轮不自动删除云端文件，只清理"文件已不存在"的残留记录`);
    }
    const ensureSameDir = (where) => {
      if (sameListIdentity(id0, captureListIdentity())) return true;
      warn(`⚠️ [${tag}] 目录已变化（${id0.scope}${id0.crumb ? `「${id0.crumb}」` : ''} → ` +
           `${currentListScope()}${readListCrumb() ? `「${readListCrumb()}」` : ''}，${where}）：` +
           `本轮中止，既不删文件也不清记录`);
      return false;
    };

    let scan = await scanAllRowsWithScroll({ tag: tag + '-before', maxMs: opts.scanMs });
    if (!scanTrust(scan)) {
      /* 首屏可能还没把行挂上（list 就绪 ≠ 行已渲染），重试一次再判断 */
      warn(`⚠️ [${tag}] 扫描结果可疑（文件 ${scan.count} / 数据行 ${scan.allCount} / 推断 ${scan.total}），等列表稳定后重试一次`);
      await waitListSettled({ tag: tag + '-retry', maxWaitMs: 15 * _1s }).catch(() => null);
      await sleep(800, true);
      const again = await scanAllRowsWithScroll({ tag: tag + '-retry', maxMs: opts.scanMs });
      if (!again || again.allCount >= scan.allCount) scan = again || scan;
      log(`★ [${tag}] 重试后：文件 ${scan.count} / 数据行 ${scan.allCount} / 推断 ${scan.total}，可信=${scanTrust(scan)}`);
    }
    /* 扫描期间目录被切走：这份 byFid 属于别的目录，任何删除/清记录都不可信 */
    if (!ensureSameDir('扫描后')) return { ok: false, reason: 'scope-changed', rows: scan.count, allRows: scan.allCount };
    /* 扫描不完整时**一个文件都不删、一条记录都不清**：
     * 之前"不可信还继续删"正是误删的来源。 */
    if (!scanTrust(scan)) {
      warn(`⚠️ [${tag}] 列表扫描不可信（文件 ${scan.count} / 数据行 ${scan.allCount} / 推断 ${scan.total}），本轮不删除任何文件`);
      return { ok: false, reason: 'scan-incomplete', rows: scan.count, allRows: scan.allCount, empty: scan.empty };
    }

    /* ---- 1.5 先走 FDM 桥：本地已确认下载完成的，立刻删云端 ----
     * 顺序很重要：先删"确证本地有完整副本"的，再按 24h TTL 兜底删剩下的，
     * 避免 TTL 先动手把还没下到本地的文件删掉。 */
    let fdmDeleted = 0;
    let fdmState = 'skipped';
    if (!allowDelete) {
      fdmState = '非转存目录，跳过';
      log(`★ [${tag}] 非「来自：分享」目录：跳过 FDM 确认删除（不删云端文件）`);
    } else if (fdmAvailable()) {
      const pg = await purgeFdmConfirmed({ tag: tag + '-fdm', scan });
      if (pg.ok) {
        fdmState = pg.pending ? `确认删除 ${pg.deleted}/${pg.pending}` : '无待删';
        if (pg.deleted > 0) {
          fdmDeleted = pg.deleted;
          log(`★ [${tag}] FDM 已完成并删除云端 ${pg.deleted} 个，重新扫描列表后继续`);
          const rescan = await scanAllRowsWithScroll({ tag: tag + '-fdm-after', maxMs: opts.scanMs });
          if (rescan && scanTrust(rescan)) scan = rescan;
          else warn(`⚠️ [${tag}] FDM 删除后重扫不可信，沿用删除前的扫描结果`);
          if (!ensureSameDir('FDM 删除后重扫')) return { ok: false, reason: 'scope-changed', files: { deleted: fdmDeleted } };
        }
      } else if (pg.reason === 'bridge-unreachable') {
        fdmState = '桥不可达';
        log(`★ [${tag}] 本地桥不可达，跳过 FDM 确认（按 24h TTL 兜底）`);
      } else {
        fdmState = pg.reason || 'unknown';
        warn(`⚠️ [${tag}] FDM 确认跳过（${fdmState}）`);
      }
    }

    /* ---- 2. 删除过期文件（TTL 兜底） ---- */
    const recs = loadDlRecords();
    const expired = [];
    const crossScope = [];       /* 记录的 scope 与当前目录不一致，但文件确实在当前列表里 */
    const otherScope = new Set(); /* 记录属于别的目录、当前列表里也看不到 —— 不删，只做诊断 */
    for (const fid of Object.keys(recs)) {
      const r = recs[fid];
      if (!r) continue;
      const inList = scan.byFid.has(fid);
      const sameScope = String(r.scope || '') === scope;
      if (!sameScope) {
        if (inList) crossScope.push({ fid, from: String(r.scope || '(空)'), name: String((scan.byFid.get(fid) || {}).name || '') });
        else otherScope.add(String(r.scope || '(空)'));
      }
      if (!sameScope && !inList) continue;   /* 别的目录的记录，且当前列表里没有 → 不动 */
      const ts = recordTs(r);
      if (!(ts > 0) || Date.now() - ts <= DL_TTL) continue;
      if (!inList) continue;   /* 文件已不在列表：交给第 3 步清记录 */
      expired.push({ fid, name: String((scan.byFid.get(fid) || {}).name || ''), crossScope: !sameScope });
    }
    if (crossScope.length) {
      log(`★ [${tag}] ${crossScope.length} 条记录的目录标记与当前不符但文件就在本列表（可能搬过目录/旧记录）：`
          + crossScope.map(c => `${c.name || c.fid.slice(0, 8)}（原 ${c.from}）`).join('、'));
    }
    if (otherScope.size) {
      log(`★ [${tag}] 另有下载记录属于其它目录（本次不动）：${[...otherScope].join('、')}`);
    }

    /* 非「来自：分享」目录：即使文件已过 TTL 也不删（记录一并保留），
     * 只在第 3 步清理"文件确实已经不在这个目录"的残留记录。 */
    let expiredSkipped = 0;
    if (expired.length && !allowDelete) {
      expiredSkipped = expired.length;
      log(`★ [${tag}] 非转存目录：跳过过期文件删除（${expiredSkipped} 个：`
          + expired.slice(0, 8).map(e => e.name).join('、') + (expiredSkipped > 8 ? '…' : '') + '）');
      expired.length = 0;
    }

    let del = { requested: 0, picked: 0, result: 'none', failed: [], still: [], deleted: 0 };
    /* 手动清理且不在转存目录：删云端文件是不可逆的，必须再确认一次 */
    if (expired.length && !transferDir && opts.manual === true) {
      const names = expired.slice(0, 10).map(e => e.name).join('\n');
      if (!confirm(`当前不是「来自：分享」目录。\n\n确定要删除这 ${expired.length} 个已下载的云端文件？\n\n`
                  + names + (expired.length > 10 ? '\n…' : ''))) {
        log(`★ [${tag}] 用户取消：非转存目录下不删除云端文件（仅清理残留记录）`);
        expiredSkipped = expired.length;
        expired.length = 0;
      }
    }
    if (expired.length) {
      /* 删除前再核一次目录：勾选动作会滚动列表，期间若被切走会删到别的目录 */
      if (!ensureSameDir('删除前')) return { ok: false, reason: 'scope-changed', files: del };
      log(`★ [${tag}] 过期文件 ${expired.length} 个：${expired.map(e => e.name).join('、')}`);
      del = await deleteFilesByFids(expired.map(e => e.fid), { tag });
      if (del.result === 'account-limited') return { ok: false, reason: 'account-limited', files: del };
      if (del.result === 'paused') return { ok: false, reason: 'paused', files: del };
      if (del.result === 'unverified') return { ok: false, reason: 'delete-unverified', files: del };
      /* 勾选范围与计划不一致：一个文件都没点删除，绝不能继续走"删除后"的统计与清记录 */
      if (del.result === 'selection-dirty' || del.result === 'selection-incomplete' || del.result === 'selection-lost') {
        warn(`⚠️ [${tag}] 删除未执行（${del.result}），本轮不删文件也不清记录`);
        return { ok: false, reason: del.result, files: del };
      }

      /* 删除后尽量重新拉一次列表：Quark 的删除不是乐观更新（行在服务端确认后才消失），
       * 所以刷新失败不等于数据不可信；只有"卡在 loading"才必须放弃 */
      const rf = await refreshListAndWait({ tag: tag + '-refresh' });
      if (!rf.ok && isRefreshFatal(rf.reason)) {
        return { ok: false, reason: 'refresh-' + rf.reason, files: del };
      }
      if (!rf.ok) warn(`⚠️ [${tag}] 刷新未确认（${rf.reason}），按当前列表继续`);
      else await waitListSettled({ tag: tag + '-after-refresh', maxWaitMs: 20 * _1s });

      scan = await scanAllRowsWithScroll({ tag: tag + '-after', maxMs: opts.scanMs });
      if (!scanTrust(scan)) {
        warn(`⚠️ [${tag}] 删除后扫描不可信：不判断删除结果、也不清记录`);
        del.still = expired.map(e => e.name);
        del.deleted = 0;
        return { ok: false, reason: 'rescan-incomplete', files: del, expired: expired.length };
      }
      /* 刷新/重扫后目录被切走：这份 byFid 不能用来判断"哪些文件还在" */
      if (!ensureSameDir('删除后重扫')) return { ok: false, reason: 'scope-changed', files: del, expired: expired.length };

      del.still = expired.filter(e => scan.byFid.has(e.fid)).map(e => e.name);
      del.deleted = expired.length - del.still.length;
      if (del.still.length) warn(`⚠️ [${tag}] 删除后仍在列表：${del.still.join('、')}（其记录保留）`);
    }

    /* ---- 2.5 诊断：清理后仍然留在列表里的文件，逐个说明"为什么没删" ---- */
    try {
      const left = [];
      for (const [fid, f] of scan.byFid) {
        const nm = String((f && f.name) || fid.slice(0, 8));
        const r = recs[fid];
        if (!r) { left.push(`${nm}（无下载记录：只能靠本地下载器上报才会删）`); continue; }
        const ts = recordTs(r);
        if (!(ts > 0)) { left.push(`${nm}（下载记录无时间戳）`); continue; }
        const age = Date.now() - ts;
        if (age > DL_TTL) left.push(`${nm}（已超保留期却仍在列表：${allowDelete ? '删除未生效？' : '非转存目录，不自动删除'}）`);
        else left.push(`${nm}（已下载 ${(age / _1h).toFixed(1)}h，${Math.ceil((DL_TTL - age) / _1h)}h 后清理）`);
      }
      if (left.length) {
        log(`★ [${tag}] 清理后仍在列表 ${left.length} 个：` + left.slice(0, 10).join('；') + (left.length > 10 ? '…' : ''));
      }
    } catch (e) { warn('诊断列表失败', e); }

    /* ---- 3. 根据删除后的列表清理记录 ---- */
    /* 兜底：一条文件都没扫到却没能确认"真空目录"时，绝不清记录（但也不中止整轮） */
    let cleared = { removed: [], kept: 0, noScope: 0, unverified: 0, names: [] };
    if (!scanTrust(scan)) {
      warn(`⚠️ [${tag}] 列表扫描不可信（文件 ${scan.count} / 数据行 ${scan.allCount} / 推断 ${scan.total}），本轮保留全部记录`);
    } else if (scan.byFid.size === 0 && !scan.empty) {
      warn(`⚠️ [${tag}] 列表扫到 0 个文件且未确认空目录，跳过记录清理`);
    } else if (!ensureSameDir('清记录前')) {
      /* 这是最关键的一道闸：byFid 与 scope 一旦错位，会把另一个目录的记录整批清掉 */
      return { ok: false, reason: 'scope-changed', files: del, expired: expired.length };
    } else {
      cleared = await clearRecordsMissingFromList(scan.byFid, scope);
    }
    /* 本轮最后一次 scan 就是"删除后的真实全量"，直接作为进度统计快照 */
    if (scanTrust(scan)) _listSnapshot = { ...scan, scope, at: Date.now() };
    const ms = Date.now() - t0;
    log(`★ [${tag}] 清理完成：FDM 确认 ${fdmDeleted}（${fdmState}），过期文件 ${expired.length + expiredSkipped}（删掉 ${del.deleted}` +
        `${expiredSkipped ? ` / 非转存目录跳过 ${expiredSkipped}` : ''}）` +
        `，清记录 ${cleared.removed.length}（保留 ${cleared.kept}，待二次确认 ${cleared.pendingVerify || 0}，待复核 ${cleared.unverified}）` +
        `，文件 ${scan.count} / 数据行 ${scan.allCount}，耗时 ${ms}ms`);
    refreshGray();
    return {
      ok: true, scope, rows: scan.count, allRows: scan.allCount, empty: scan.empty,
      transferDir, fileDeleteSkipped: !allowDelete,
      expired: expired.length + expiredSkipped, expiredSkipped, deleted: del.deleted, still: del.still,
      fdmDeleted, fdmState,
      records: cleared.removed.length, recordNames: cleared.names,
      kept: cleared.kept, unverified: cleared.unverified,
      pendingVerify: cleared.pendingVerify || 0,
      noScope: cleared.noScope, ms,
    };
  }

 /* ================= 挂起门（unsafeWindow，不落盘） ================= */
  function isAcgInvokedFlag() {
    try { return sessionStorage.getItem(ACG_FLAG_KEY) === '1'; } catch { return false; }
  }
  function clearBridgeBusy() {
    try { sessionStorage.removeItem(BUSY_KEY); } catch {}
  }

  const GATE = {
    key: GATE_KEY,
    id: Date.now().toString(36),
    round: 0,
    state: 'init',        /* init | cleanup | ready | blocked | released | aborted | downloading | closing | idle */
    stateAt: Date.now(),
    acg: false,
    acgTag: '',
    readyAt: 0,
    releasedAt: 0,
    abortReason: '',
    cleanup: null,
    result: null,
    note: '',
    _pendingRearm: false,
  };

  function gateSnapshot() {
    return {
      key: GATE.key, id: GATE.id, round: GATE.round, state: GATE.state,
      acg: GATE.acg, acgTag: GATE.acgTag, readyAt: GATE.readyAt,
      releasedAt: GATE.releasedAt, abortReason: GATE.abortReason,
      cleanup: GATE.cleanup, result: GATE.result, note: GATE.note,
    };
  }
  function gateSet(state, note) {
    if (GATE.state !== state) GATE.stateAt = Date.now();
    GATE.state = state;
    if (note !== undefined) GATE.note = String(note || '');
    log(`⛩ 门 → ${state}${GATE.note ? `（${GATE.note}）` : ''}${GATE.acg ? ' [acg]' : ''}`);
  }

  GATE.snapshot = gateSnapshot;
  GATE.isReady = () => GATE.state === 'ready';

  /* 桥接脚本调用：声明"这是 acg 唤起"，若已过门则请求重开一轮 */
  GATE.attach = (tag) => {
    if (!GATE.acg) {
      GATE.acg = true;
      GATE.acgTag = tag || 'bridge';
      log('⛩ 桥接接入（acg 唤起）');
    }
    if (!['init', 'cleanup', 'ready'].includes(GATE.state)) {
      GATE._pendingRearm = true;
      log(`⛩ 门已在 ${GATE.state}，请求重开一轮`);
    }
    return gateSnapshot();
  };

  /* 桥接脚本调用：等挂起标记（timeoutMs=0 表示一直等） */
  GATE.waitReady = async (timeoutMs) => {
    const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
    return await until(
      () => (GATE.state === 'ready' || GATE.state === 'blocked') ? gateSnapshot() : null,
      150, ms
    );
  };

  /* 桥接脚本调用：放行 */
  GATE.release = (info) => {
    if (!['ready', 'cleanup'].includes(GATE.state)) {
      warn(`⛩ release 被忽略（state=${GATE.state}）`);
      return false;
    }
    GATE.releasedAt = Date.now();
    GATE.result = info || null;
    gateSet('released', (info && info.reason) || 'bridge-release');
    return true;
  };

  /* 桥接脚本调用：中止本轮（保持页面，不下载） */
  GATE.abort = (reason) => {
    GATE.abortReason = String(reason || 'aborted');
    gateSet('aborted', GATE.abortReason);
    return true;
  };

  /* 桥接脚本调用：请求重开一轮（重新清理 → 再次挂起） */
  GATE.rearm = () => {
    GATE._pendingRearm = true;
    return gateSnapshot();
  };

 /* ================= 个人页控制器 ================= */
  let _controllerRunning = false;
  async function runPersonalController() {
    if (_controllerRunning) return;
    if (!isListPage()) return;
    _controllerRunning = true;
    let scanRetried = false;   /* 扫描"未确认"只自动重开一轮，避免死循环 */
    try {
      GATE.acg = isAcgInvokedFlag();
      if (GATE.acg) log('⛩ 检测到 acg 唤起标记（sessionStorage，不落盘）');

      for (;;) {
        GATE._pendingRearm = false;
        GATE.round++;
        gateSet('cleanup', `第 ${GATE.round} 轮`);
        if (GATE.acg) setStatus('清理中...', 'running');
        setProgress('-');

        let cleanup;
        try { cleanup = await runCleanupRound({ tag: `round${GATE.round}` }); }
        catch (e) { cleanup = { ok: false, reason: 'exception:' + String(e && e.message || e) }; }
        GATE.cleanup = cleanup;

        if (!cleanup || cleanup.ok !== true) {
          const reason = (cleanup && cleanup.reason) || 'unknown';
          /* 非文件夹视图（最近/回收站等）：不是失败，是主动跳过破坏性操作 */
          if (cleanup && cleanup.skip === true) {
            gateSet('ready', `跳过清理(${reason})`);
            setStatus('非文件夹视图，跳过清理', 'running');
          } else if (GATE.acg) {
            /* 扫描"未确认"多半是列表还在渲染 / 空目录占位层动画没跑完：
             * 这时还没删任何文件，重开一轮再试一次是安全的；仍失败才挂起。 */
            if (reason === 'scan-incomplete' && !scanRetried) {
              scanRetried = true;
              gateSet('cleanup', `扫描重试（${reason}）`);
              setStatus('列表未确认，正在重试...', 'running');
              warn(`⛩ 清理扫描未确认（${reason}）：2s 后重试一轮`);
              await sleep(2 * _1s, true);
              continue;
            }
            /* acg 唤起：清不干净就不动子任务、不下载，挂起等人工/下次重开 */
            gateSet('blocked', reason);
            setStatus(`清理未完成(${reason})`, 'error');
            warn('⛩ 清理未完成：本轮不开子任务、不下载');
            await until(() => GATE._pendingRearm, 300);
            continue;
          }
          /* 非 acg：清理失败只是放弃清理（没有清记录就没有风险），照常下载 */
          gateSet('ready', `降级：清理失败(${reason})`);
          setStatus(`清理失败(${reason})，仅下载`, 'running');
        } else {
          scanRetried = false;
          GATE.readyAt = Date.now();
          const onlyRec = cleanup.fileDeleteSkipped === true;
          gateSet('ready', `${onlyRec ? '仅清记录' : `删文件 ${cleanup.deleted}`} / 清记录 ${cleanup.records}`);
          setStatus(onlyRec ? '已清残留记录（非转存目录不删文件）' : '清理完成，等待下一步', 'running');
          setProgress(`列表 ${cleanup.rows} 个文件（已排除文件夹）`);
        }

        /* ---- 5. 一直 await until：不是 acg 唤起的 / 挂起结束 ---- */
        if (!GATE.acg) await sleep(NOT_ACG_GRACE_MS, true);

        const decision = await until(() => {
          if (GATE._pendingRearm) return { kind: 'rearm' };
          if (GATE.state === 'released') return { kind: 'released' };
          if (GATE.state === 'aborted') return { kind: 'aborted' };
          if (!GATE.acg) {
            if (isAcgInvokedFlag()) { GATE.acg = true; GATE.acgTag = 'late-flag'; return null; }
            return { kind: 'self' };
          }
          return null;
        }, 200);

        if (decision.kind === 'rearm') { log('⛩ 收到重开请求'); continue; }
        if (decision.kind === 'aborted') {
          warn(`⛩ 桥接中止：${GATE.abortReason}，保持本页`);
          setStatus('子任务中止，保持本页', 'error');
          await until(() => GATE._pendingRearm, 500);
          continue;
        }

        /* ---- 6. 执行自动下载 ----
         * 只有 acg 转存目录（/list/all/<32位guid>-来自：分享）才自动批量下载；
         * 其他个人页只做清理，下载保留给手动点击。 */
        if (!isAutoDownloadScope()) {
          log('★ 当前目录不是「-来自：分享」转存目录，跳过自动批量下载（仍可手动点击）');
          gateSet(GATE.acg ? 'blocked' : 'idle', 'not-share-import-dir');
          setStatus('非自动下载目录（可手动下载）');
          setProgress('-');
          await until(() => GATE._pendingRearm, 500);
          continue;
        }
        gateSet('downloading', decision.kind === 'self' ? '非 acg 唤起' : '桥接已放行');
        clearBridgeBusy();
        setStatus('自动下载中...', 'running');
        let dlResult = null;
        try { dlResult = await autoDownloadWorkflow({ ignoreBusy: true }); }
        catch (e) { warn('自动下载异常', e); }

        /* ---- 6.5 FDM 完成后的云端删除：异步，绝不阻塞本页 ----
         * 大文件可能十几分钟，页面不能等：
         *  · acg 唤起：走完下载直接进入关页流程；遗留的待删项等下次手动打开个人页时补删；
         *  · 手动打开：本页常驻，后台轮询（FDM_POLL_MS）发现完成即删，只刷置灰、不打断界面。 */
        const dlFids = (dlResult && Array.isArray(dlResult.downloadedFids)) ? dlResult.downloadedFids : [];
        if (dlFids.length) {
          log(`☁️ 下载已触发 ${dlFids.length} 个；FDM 完成后的云端删除交给后台轮询（不阻塞）`);
          if (!GATE.acg) {
            setTimeout(() => { syncFdmFinishedDeletes({ force: true }).catch(() => {}); }, 5 * _1s);
          }
        }

        /* ---- 7. acg 唤起：执行关闭页面流程 ---- */
        if (GATE.acg) {
          gateSet('closing', `下载已触发，${Math.round(CLOSE_DELAY_MS / _1s)}s 后关闭`);
          setStatus(`下载已触发，${Math.round(CLOSE_DELAY_MS / _1s)}s 后关闭`, 'done');
          setProgress('-');
          await sleep(CLOSE_DELAY_MS, true);
          warn('⛩ acg 唤起：关闭本页');
          try { window.close(); } catch {}
          await sleep(2 * _1s, true);
          gateSet('idle', 'close-blocked');
        } else {
          gateSet('idle', '下载完成');
          setStatus('待机（个人页）');
          setProgress('-');
        }
        await until(() => GATE._pendingRearm, 500);
      }
    } catch (e) {
      warn('⛩ 控制器异常', e);
      gateSet('blocked', 'controller:' + String(e && e.message || e));
    } finally {
      _controllerRunning = false;
    }
  }

  async function markSelectedAsDownloaded() {
    if (!isListPage()) { alert('当前不是列表页'); return 0; }
    if (GATE.state === 'cleanup') {
      setStatus('等待清理完成...', 'running');
      await until(() => GATE.state !== 'cleanup', 300);
    }
    setStatus('扫描全量列表...', 'running');
    setProgress('扫描中...');
    /* 勾选状态在虚拟滚动下只对"已渲染行"可见：滚完整张表，才能把用户滚选过的
     * 100+ 个文件全部读出来（React 在行重新挂载时会恢复 selected 类）。 */
    const snap = await collectFullList({
      tag: 'mark',
      force: true,
      onProgress: (n) => setProgress(`扫描 ${n} 个...`),
    });
    if (!snap.complete) {
      setStatus('列表未加载完整', 'error');
      setProgress('-');
      alert(`列表未加载完整（已采集 ${snap.count} 个），为避免漏标，本次不执行。\n请等列表加载完再试。`);
      return 0;
    }
    const picked = snap.files.filter(f => f.checked && f.fid);
    if (!picked.length) {
      setStatus('待机（个人页）');
      setProgress('-');
      alert(`未勾选任何文件（已扫描全量 ${snap.count} 个）`);
      return 0;
    }
    for (const f of picked) {
      markFidDownloaded(
        f.fid,
        { name: f.name, sizeStr: f.sizeStr, iconSig: f.iconSig, mtime: f.mtime },
        { keepTs: true }
      );
    }
    log(`★ 标记选中为已下载：${picked.length} 个（全量 ${snap.count} 个中）`);
    refreshGray();
    setStatus('待机（个人页）');
    setProgress('-');
    alert(`已标记 ${picked.length} 个文件为已下载`);
    return picked.length;
  }

  async function clearDlRecordsFlow() {
    if (!isListPage()) { alert('当前不是列表页'); return; }
    if (GATE.state === 'cleanup') {
      setStatus('等待清理完成...', 'running');
      await until(() => GATE.state !== 'cleanup', 300);
    }
    setStatus('扫描全量列表...', 'running');
    setProgress('扫描中...');
    const snap = await collectFullList({
      tag: 'clear',
      force: true,
      onProgress: (n) => setProgress(`扫描 ${n} 个...`),
    });
    if (!snap.complete) {
      setStatus('列表未加载完整', 'error');
      setProgress('-');
      alert(`列表未加载完整（已采集 ${snap.count} 个），无法确定"本页全部文件"，本次不执行。\n请等列表加载完再试。`);
      return;
    }
    const files = snap.files;
    const dl = loadDlRecords();
    const checked = files.filter(f => f.checked && f.fid);
    if (checked.length) {
      const hitIds = checked.filter(f => dl[f.fid]).map(f => f.fid);
      if (!hitIds.length) {
        setStatus('待机（个人页）'); setProgress('-');
        alert(`勾选 ${checked.length} 个文件，但均无下载记录`);
        return;
      }
      if (!confirm(`清除勾选的 ${hitIds.length} 条下载记录？`)) { setStatus('待机（个人页）'); setProgress('-'); return; }
      clearDlRecordsFids(hitIds, { reason: 'manual-selected' });
      alert(`已清除 ${hitIds.length} 条（勾选）`);
      refreshGray();
      setStatus('待机（个人页）');
      setProgress('-');
      return;
    }
    if (!files.length) {
      const n = Object.keys(dl).length;
      if (!n) { setStatus('待机（个人页）'); setProgress('-'); alert('无下载记录可清除'); return; }
      if (!confirm(`当前页面无文件，清除全部 ${n} 条下载记录？`)) { setStatus('待机（个人页）'); setProgress('-'); return; }
      clearAllDlRecords();
      alert(`已清全部 ${n} 条`);
      refreshGray();
      setStatus('待机（个人页）');
      setProgress('-');
      return;
    }
    const ids = files.map(f => f.fid).filter(Boolean);
    const hit = ids.filter(id => dl[id]).length;
    if (!hit) { setStatus('待机（个人页）'); setProgress('-'); alert('本页无下载记录'); return; }
    if (!confirm(`未勾选文件，清除本页 ${hit} 条下载记录（全量 ${ids.length} 个文件）？`)) {
      setStatus('待机（个人页）'); setProgress('-'); return;
    }
    clearDlRecordsFids(ids, { reason: 'manual-page' });
    alert(`已清除 ${hit} 条（本页）`);
    refreshGray();
    setStatus('待机（个人页）');
    setProgress('-');
  }

  function installListPageActions() {
    addBuiltinAction({
      label: '⬇️ 下载',
      color: '#52c41a',
      title: '滚动统计全量文件后，批量下载未下载过的文件',
      onclick: () => autoDownloadWorkflow(),
    });
    addBuiltinAction({
      get label() { return isPaused() ? '▶️ 继续下载' : '⏸️ 暂停下载'; },
      get color() { return isPaused() ? '#52c41a' : '#faad14'; },
      title: '暂停/继续自动下载（状态持久化）',
      onclick: () => {
        const next = !isPaused();
        setPaused(next);
        setStatus(next ? '已暂停' : '待机（个人页）', next ? 'running' : '');
        renderActions();
      },
    });
    addBuiltinAction({
      label: '✅ 标记已下载',
      color: '#1677ff',
      title: '滚动统计全量列表后，把勾选的文件标记为已下载',
      onclick: () => markSelectedAsDownloaded(),
    });
    addBuiltinAction({
      label: '🧹 立即清理',
      color: '#d46b08',
      title: '等列表就绪 → 删除过期文件 → 按删除后的列表清理「文件已不存在」的记录',
      onclick: async () => {
        const r = await runCleanupRound({ tag: 'manual', manual: true });
        refreshGray();
        if (r.ok) {
          alert(`清理完成\n\nFDM 已确认完成：${r.fdmDeleted || 0}（${r.fdmState || '-'}）`
                + `\n过期文件：${r.expired}（删掉 ${r.deleted}）`
                + (r.expiredSkipped ? `\n非「来自：分享」目录：${r.expiredSkipped} 个已跳过，不删文件` : '')
                + (r.fileDeleteSkipped ? `\n（本目录只清理残留记录，不自动删除文件）` : '')
                + (r.still && r.still.length ? `\n删除后仍在：${r.still.join('、')}` : '')
                + `\n清理记录：${r.records}`
                + (r.pendingVerify ? `（另有 ${r.pendingVerify} 条首次确认缺失，下一轮复核仍缺失才清）` : '')
                + (r.recordNames && r.recordNames.length ? `\n${r.recordNames.slice(0, 10).join('、')}` : '')
                + `\n列表：${r.rows} 个文件 / ${r.allRows} 个数据行`);
        } else {
          const reasonMap = {
            'busy': '已有清理在执行',
            'not-list-page': '不在个人页',
            'paused': '暂停中',
            'account-limited': '账号被限制（删除/转存都会失败）',
            'no-scope': '无法识别当前目录',
            'list-timeout': '等列表就绪超时',
            'list-no-table': '未找到文件表格',
            'scan-incomplete': '全量扫描不完整',
            'rescan-incomplete': '删除后重扫不完整',
            'delete-unverified': '删除后卡在加载，无法复核',
            'selection-dirty': '勾选未能清空（虚拟滚动残留），已中止删除',
            'selection-incomplete': '只勾选到部分目标，已中止删除（避免删错范围）',
            'selection-lost': '勾选后未检测到选中项，已中止删除',
            'refresh-settle-timeout': '删除后刷新卡在加载',
            'refresh-timeout': '删除后列表未就绪',
            'refresh-no-table': '找不到文件表格',
            'empty-unconfirmed': '扫到 0 行但未确认空目录',
            'not-folder-view': '当前不是文件夹视图（最近/回收站等），已跳过',
            'scope-changed': '清理过程中目录被切换，已中止（不删文件、不清记录）',
          };
          const key = r.reason || '';
          alert(`未清理（${reasonMap[key] || key || '未知原因'}）\n\n本次未改动任何记录。`);
        }
      },
    });
    addBuiltinAction({
      label: '🗑️ 清除下载记录',
      color: '#8c2f1f',
      title: '滚动统计全量列表后，清除本页/全部下载记录（只删记录，不删文件）',
      onclick: () => clearDlRecordsFlow(),
    });
    addBuiltinAction({
      label: '🗒 清记录审计',
      color: '#595959',
      title: '查看最近 60 次自动/手动清除下载记录的原因与文件名（排查误清）',
      onclick: () => showClearAudit(),
    });
  }

  /* 清记录审计查看器：最近 60 次清记录的原因 / 文件名 / 目录 / 时间。
   * 误清时先看这里：fdm-deleted=云端删除确认后清、not-in-list=连续两轮不在列表、
   * fdm-error=FDM 异常任务重下、manual-*=手动。 */
  function showClearAudit() {
    const list = (gmGet(GM_CLEAR_AUDIT, []) || []).slice();
    const recCount = Object.keys(loadDlRecords() || {}).length;
    const ledger = Object.keys(errLedgerLoad()).length;
    const head = `当前下载记录 ${recCount} 条；异常重试账本 ${ledger} 条；清记录审计 ${list.length} 次`;
    if (!list.length) { alert(`${head}\n\n暂无清记录审计（还没有自动或手动清过记录）`); return; }
    const lines = list.slice(0, 20).map((e, i) => {
      const names = (e.names || []).slice(0, 4).join('、');
      return `${i + 1}. ${e.time || new Date(e.ts || 0).toLocaleString('sv-SE')} [${e.reason}] ${e.count} 条`
        + `\n   ${names}${(e.names || []).length > 4 ? '…' : ''}`
        + `\n   目录：${e.scope || '-'}${e.info ? `　${e.info}` : ''}`;
    });
    alert(`${head}\n\n最近清记录（显示前 ${Math.min(20, list.length)} 次）：\n\n` + lines.join('\n\n'));
  }

  /* 捕获阶段：修复 .listener-link-api 的 filename=+ */
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest && e.target.closest('.listener-link-api');
    if (!a) return;
    const original = a.dataset.link || '';
    const fixed = fixFilenamePlusInUrl(original);
    if (fixed !== original) {
      try { a.dataset.link = fixed; } catch {}
      try { a.setAttribute('data-link', fixed); } catch {}
      if (a.getAttribute('href') === original) {
        try { a.setAttribute('href', fixed); } catch {}
      }
    }
  }, true);

  unsafeWindow[GATE_KEY] = GATE;

  unsafeWindow.quarkAssistant = {
    version: '6.4.2',
    isReady: () => true,
    isListPage, isSharePage,
    mountPanel, setStatus, setProgress, setActions,
    addBuiltinAction, clearBuiltinActions,
    refreshGray, setProgressLabel, showProgress, hideProgress,
    isVisible, realClick,
    sleep: (ms) => sleep(ms, true),
    until: (condition, delay, timeout) => until(condition, delay, timeout > 0 ? timeout : 0),
    untilStrict, untilOrGiveUp,
    scanFileRows, getFileIconSig, isVideoFileName,
    isFidDownloaded, isDownloading: () => downloadRunning,
    renameDlRecordNames,
    isPaused, setPaused, waitWhilePaused, isBridgeBusy,
    isListLoaded, isAccountLimited,
    autoDownloadWorkflow, clearAllSelection,
    /* 新流程 */
    gate: GATE,
    runCleanupRound,
    syncFdmFinishedDeletes,
    waitListSettled,
    scanAllRowsWithScroll,
    deleteFilesByFids,
    clearRecordsMissingFromList,
    fixFilenamePlusInUrl,
  };

  (async function boot() {
    if (!document.body) await new Promise(r => window.addEventListener('DOMContentLoaded', r, { once: true }));
    if (isListPage()) {
      mountPanel();
      setProgressLabel('已下载');
      installListPageActions();
      setStatus(isPaused() ? '已暂停' : '待机（个人页）', isPaused() ? 'running' : '');
      log(`平台层就绪（个人页${isPaused() ? '，暂停中' : ''}）v6.4.9`);
      runPersonalController();
      /* 后台补删：FDM 完成时机不受页面控制（可能在关页后、或下次打开时才完成），
       * 所以靠定时轮询把已完成的云端副本删掉，全程不阻塞界面 */
      setTimeout(() => { syncFdmFinishedDeletes().catch(() => {}); }, 5 * _1s);
      setInterval(() => { syncFdmFinishedDeletes().catch(() => {}); }, FDM_POLL_MS);
      /* 失败看门狗：FDM 报 HttpError（多为直链 412 过期）时，页面已经空闲，
       * 没有任何流程会再跑一轮，需要定时发现并重下 */
      setTimeout(() => { fdmErrorWatchdog().catch(() => {}); }, 15 * _1s);
      setInterval(() => { fdmErrorWatchdog().catch(() => {}); }, FDM_ERR_POLL_MS);
    } else if (isSharePage()) {
      log('平台层就绪（分享页，等待桥接 mountPanel）v6.4.9');
    } else {
      log('平台层就绪（其他页）v6.4.9');
    }
    startGrayPolling();
  })();
})();