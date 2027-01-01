// ==UserScript==
// @name         acg.ripImprove
// @namespace    http://tampermonkey.net/
// @version      1.12.14
// @description  acg.rip torrent auto download（记录列支持外部脚本推送的只读备注；外部脚本更新下集时按“已保存”刷新面板并重新排序；Bangumi 同步只认首页「在看」模块；新增排除规则（✘ 开关：数字转 \d+、仅作用于「未查看」、再点即取消并 24 小时后删记录、180 天未命中自动失效；仅区间内变暗，未查看边界最旧一条标浅蓝））
// @author       WayneFerdon
// @include      *acg.rip*
// @include      /^https?:\/\/(?:www\.)?(?:bgm|bangumi)\.tv\/subject\/\d+\/?$/
// @match        https://bgm.tv
// @match        https://bangumi.tv
// @downloadURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/acg.ripImprove.user.js
// @updateURL https://github.com/WayneFerdon/acg.ripImprove/raw/refs/heads/main/acg.ripImprove.user.js
// @connect      bangumi.tv
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        GM_addValueChangeListener
// @grant        unsafeWindow
// ==/UserScript==

const _1s = 1000, _1m = 60 * _1s, _1h = 60 * _1m, _1d = 24 * _1h, _1w = 7 * _1d;
/* 运行中的脚本版本（面板里显示，方便确认油猴装的是哪一版） */
const SCRIPT_VERSION = (() => {
  try { return (typeof GM_info !== 'undefined' && GM_info && GM_info.script && GM_info.script.version) || 'dev'; }
  catch { return 'dev'; }
})();
const colors = { last: 'palegreen', tracking: 'crimson', downloaded: 'rebeccapurple', viewed: 'grey', oldestUnviewed: '#4db8ff' };
const timeOpt = { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false };
const url2num = url => 1 * `${url ?? ''}`.replace('/t/', '');
const WEEKDAY_LABEL = ['日七', '月一', '火二', '水三', '木四', '金五', '土六'];
const KANJI_MONTH = { 1: '一', 4: '四', 7: '七', 10: '十' };
const UPDATED_KEY = 'updated', LAST_KEY = 'last', BANGUMI_INTERVAL = _1d;
const DRAFT_KEY = 'acgrip_draft_edit';
const IS_ACGRIP_PAGE = /acg\.rip/i.test(location.hostname);

let trackingItems = {}, tracking = [], downloaded = {};
let last, lastDownload, lastViewed;
let inferredTimes = {}, display, downloadInProgress = false;
let _gmEditOverlay = null, _gmEditShow = null, _gmEditHide = null;
let inferredTimesCache = {}, _inferredCacheLoaded = false, _inferScannedThisSession = false;
let inferenceStatus = { phase: 'idle', pending: 0, found: 0, page: 0, message: '', scanning: false };
const IMPORT_HEADER_ALIASES = {
  '下集':'下集','中文':'中文','名称':'名称','年':'年','开播':'开播','放送':'放送','最大':'最大',
  '初始':'初始','前季':'前季','更新':'更新','BGMID':'BGMID','BGMIDURL':'BGMIDURL','资源':'资源','规则':'规则',
  '延周':'延周','延日':'延日','已下载':'已下载','记录':'已下载',
};
let _gmEditRelayout = null;
const PANEL_OPEN_KEY = 'acgrip_panel_open';

const $ajax = initAjax();
new MutationObserver(muts => muts.forEach(onHandle)).observe(document.documentElement, { childList: true });
/* ===== 页面内跳转（Turbolinks / SPA）后的 UI 状态恢复 =====
 * acg.rip 用 Turbolinks 做页内跳转（/page/N、index 等），不会重新触发 DOMContentLoaded，
 * 脚本也不会重跑，但 document.body 会被整体替换 → 挂在 body 上的编辑面板、时间浮标会失联。
 * 因此沿用「页面链接着色」（onHandle + MutationObserver）的触发时机来检测导航并恢复：
 *   - URL 变化 或 document.body 被替换 → 判定发生了一次页内跳转
 *   - 防抖 300ms 后统一恢复，避免 Turbolinks 分阶段替换 DOM 时重复重建
 * 同时监听 turbolinks:* / popstate / pageshow，覆盖前进后退与 bfcache。 */
var _spaLastUrl = null, _spaLastBody = null, _spaTimer = null;
var SPA_NAV_EVENTS = ['turbolinks:load', 'turbolinks:render', 'turbolinks:visit', 'popstate', 'hashchange', 'pageshow'];
/** 面板是否需要重建（恢复"打开"状态） */
function spaUiPanelShouldReopen() {
  if (_gmEditOverlay) {
    if (_gmEditOverlay.isConnected) return false;   // 还在 DOM 里，无需恢复
    return _gmEditOverlay.style.display !== 'none'; // 被换掉之前是打开的
  }
  try { return localStorage.getItem(PANEL_OPEN_KEY) === '1'; } catch (e) { return false; }
}
function spaUiScheduleRestore(delay) {
  if (_spaTimer) clearTimeout(_spaTimer);
  _spaTimer = setTimeout(() => { _spaTimer = null; spaUiRestoreNow(); }, delay > 0 ? delay : 300);
}
/* 丢弃一个已经脱离文档的旧面板：摘掉它注册的全局监听，清空闭包引用。
 * 不这么做的话 _gmEditShow 会一直指向游离节点 —— 按 Esc 只在内存里设 display，
 * 页面上什么也不会出现；旧面板的 Esc/Ctrl+S 监听还会抢事件。 */
function cleanupStalePanel() {
  const ov = _gmEditOverlay;
  if (ov) {
    if (typeof ov._acgripDetach === 'function') {
      try { ov._acgripDetach(); } catch (e) { console.error('[panel] detach', e); }
    }
    if (ov.parentNode) ov.parentNode.removeChild(ov);
  }
  _gmEditShow = null; _gmEditHide = null; _gmEditRelayout = null; _gmEditOverlay = null;
}
function spaUiRestoreNow() {
  if (_spaTimer) { clearTimeout(_spaTimer); _spaTimer = null; }
  if (!IS_ACGRIP_PAGE) return;
  if (!document.body) { spaUiScheduleRestore(200); return; }
  try {
    /* 时间浮标：挂在 header 上（新版内联到控制台左侧）。新版 Vue 路由切换会 patch 掉
     * 插进 header 的浮标节点 → 这里检测失联/位置错误并重挂（ensureDisplayMounted）。 */
    try { ensureDisplayMounted(); } catch (e) { console.error('[spaUiRestore] display', e); }
    /* 初始加载时脚本可能先于 Vue 渲染执行（当时没有 article，autoReload 提前返回），
     * 这里补一次：display 尚未创建时重新尝试（autoReload 内部会再判断列表是否存在）。 */
    if (!display) { try { autoReload().catch(e => console.error('[spaUiRestore] autoReload', e)); } catch {} }
    if (display) positionDisplay(display);
    /* 新版 Vue SPA 路由切换只替换 #app 内部 DOM（document.body 未变），新渲染的列表行
     * 没有着色 —— 整份列表都要重画一遍（颜色/✔✘ 按钮/未查看徽标）。 */
    try { onHandleItems(setDisplayHighlight); } catch (e) { console.error('[spaUiRestore] recolor', e); }
    try { ensureListAutomation('spaUiRestore'); } catch (e) { console.error('[spaUiRestore] automation', e); }
    try { setTimeHover(); } catch {}
    /* 编辑面板：旧实例已随旧 body 一起被丢弃，整体重建（重建时会恢复选中行/焦点格） */
    const needReopen = spaUiPanelShouldReopen();     /* 必须在清引用之前判断 */
    if (needReopen) {
      cleanupStalePanel();
      showEditDialog();
    } else if (_gmEditOverlay && !_gmEditOverlay.isConnected) {
      cleanupStalePanel();                           /* 关着的旧面板也要把失效引用清掉 */
    }
  } catch (e) {
    console.error('[spaUiRestore]', e);
  }
}
/** 由 onHandle（MutationObserver）与导航事件调用；force=true 表示外部已知发生了跳转 */
function spaUiRestoreTick(force) {
  if (!IS_ACGRIP_PAGE) return;
  let navigated = false;
  if (!_spaLastUrl) {
    _spaLastUrl = location.href; _spaLastBody = document.body;
  } else if (location.href !== _spaLastUrl || document.body !== _spaLastBody) {
    _spaLastUrl = location.href; _spaLastBody = document.body;
    navigated = true;
  }
  if (force || navigated) spaUiScheduleRestore(force && !navigated ? 400 : 300);
}
(function setupSpaUiRestore() {
  if (!IS_ACGRIP_PAGE) return;
  for (const ev of SPA_NAV_EVENTS) {
    document.addEventListener(ev, () => { try { spaUiRestoreTick(true); } catch (e) { console.error('[spaUiRestore]', e); } }, true);
  }
  /* 新版 Vue SPA 路由切换用 history.pushState/replaceState（不触发 popstate）：
   * 包装这两个方法，在跳转发生后排一次恢复（重挂浮标 + 重画列表高亮）。 */
  try {
    for (const fn of ['pushState', 'replaceState']) {
      const orig = history[fn];
      if (typeof orig !== 'function') continue;
      history[fn] = function patched(...args) {
        const ret = orig.apply(this, args);
        try { spaUiRestoreTick(true); } catch (e) { console.error('[spaUiRestore] history', e); }
        return ret;
      };
    }
  } catch (e) { console.error('[spaUiRestore] hook history', e); }
  /* 首次（等同页面加载完）也走同一条恢复路径 */
  spaUiRestoreTick(true);
})();
/* 列表 DOM 变化监听：新版 Vue 路由切换只替换 #app 内部 DOM（documentElement 的直接子节点
 * 不变），原来的 MutationObserver 捕捉不到 → 切换页面后条目不再着色。
 * 这里额外观察 body 子树，只在「行元素 (article/tr) 增删」时节流重画高亮并守护浮标挂载。 */
(function setupListMutationWatch() {
  if (!IS_ACGRIP_PAGE) return;
  if (typeof MutationObserver === 'undefined') return;
  const hasRow = (muts) => {
    const hit = (node) => node && node.nodeType === 1 &&
      ((node.matches && node.matches('article, tr')) || (node.querySelector && node.querySelector('article, tr')));
    for (const m of muts) {
      for (const n of m.addedNodes) if (hit(n)) return true;
      for (const n of m.removedNodes) if (hit(n)) return true;
    }
    return false;
  };
  let refreshTimer = null;
  const scheduleRefresh = () => {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      try { ensureDisplayMounted(); } catch {}
      /* 初始加载竞态：脚本执行时 Vue 尚未渲染出列表 → autoReload 提前返回、display 没创建。
       * 列表行出现后这里补一次，创建浮标并启动倒计时循环。 */
      try { if (!display) autoReload().catch(e => console.error('[listWatch] autoReload', e)); } catch {}
      try { onHandleItems(setDisplayHighlight); } catch (e) { console.error('[listWatch]', e); }
      try { ensureListAutomation('listWatch'); } catch (e) { console.error('[listWatch] automation', e); }
      try { setTimeHover(); } catch {}
      try { updateUnviewedCount(); } catch {}
    }, 80);
  };
  const start = () => {
    const root = document.body || document.documentElement;
    if (!root) return;
    new MutationObserver((muts) => { if (hasRow(muts)) scheduleRefresh(); })
      .observe(root, { childList: true, subtree: true });
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
/* ===== 非 acg.rip 页面：注入打开编辑面板的按钮 ===== */
(function setupExternalPanelButton() {
  if (IS_ACGRIP_PAGE) return;
  const mount = () => {
    if (!document.body || document.getElementById('acgrip-open-editor-btn')) return;
    const btn = cE('button');
    btn.id = 'acgrip-open-editor-btn';
    btn.type = 'button';
    btn.textContent = '⚙ 设置';
    btn.title = '打开 acg.ripImprove 设置';
    btn.style.cssText = [
      'position:fixed', 'right:14px', 'bottom:14px', 'z-index:9998',
      'background:#2d2d2d', 'color:#d4d4d4', 'border:1px solid #555',
      'border-radius:6px', 'padding:6px 12px', 'font-size:13px',
      'line-height:1.4', 'font-family:system-ui,sans-serif',
      'cursor:pointer', 'box-shadow:0 2px 10px rgba(0,0,0,0.45)',
      'opacity:.85', 'transition:opacity .15s'
    ].join(';');
    btn.addEventListener('mouseenter', () => { btn.style.opacity = '1'; });
    btn.addEventListener('mouseleave', () => { btn.style.opacity = '.85'; });
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      showEditDialog();
    });
    document.body.appendChild(btn);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }
})();
/* 并排判定 + 浮标位置刷新（窗口变化时统一处理） */
let _globalResizeTimer = null;
function handleGlobalResize() {
  if (_globalResizeTimer) clearTimeout(_globalResizeTimer);
  _globalResizeTimer = setTimeout(() => {
    _globalResizeTimer = null;
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const uiVisible = _gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none';
    const shouldSplit = vw >= 1400;

    if (uiVisible) {
      if (_gmEditRelayout) _gmEditRelayout();
    } else {
      if (document.body.classList.contains('acgrip-split') !== shouldSplit) {
        if (shouldSplit) document.body.classList.add('acgrip-split');
        else document.body.classList.remove('acgrip-split');
      }
      void document.body.offsetWidth;
      requestAnimationFrame(() => positionDisplay());
    }
  }, 150);
}
window.addEventListener('resize', handleGlobalResize);

/* 界面关闭时按 Esc：打开编辑界面（仅 acg.rip 页面） */
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!IS_ACGRIP_PAGE) return;
  /* 必须是「还在文档里」的面板才算已打开：Turbolinks 换 body 后旧引用会变成游离节点 */
  if (_gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none') return;
  if (document.getElementById('importOverlay')) return;
  const ae = document.activeElement;
  if (ae && ae !== document.body && ae !== document.documentElement) {
    const tag = ae.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || ae.isContentEditable) return;
  }
  e.preventDefault();
  showEditDialog();
}, true);

/* ===== updated / last 存储 ===== */
function getUpdated() {
  const u = getValue(UPDATED_KEY);
  if (!u || typeof u !== 'object' || Array.isArray(u)) return { bangumi: 0, quarter: '', schedule: {} };
  return {
    bangumi: Number(u.bangumi) || 0,
    quarter: typeof u.quarter === 'string' ? u.quarter : '',
    schedule: (u.schedule && typeof u.schedule === 'object' && !Array.isArray(u.schedule)) ? { ...u.schedule } : {},
  };
}
function setUpdated(partial) { const u = getUpdated(); Object.assign(u, partial); setValue(UPDATED_KEY, u); return u; }
function saveLastData() {
  const idVal = (last != null && !Number.isNaN(url2num(last))) ? url2num(last) : '';
  const viewedVal = (lastViewed != null && !Number.isNaN(url2num(lastViewed))) ? url2num(lastViewed) : '';
  setValue(LAST_KEY, { id: idVal, match: lastDownload ?? '', viewed: viewedVal });

  if (_gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none'
      && typeof _gmEditOverlay._refreshLastInputs === 'function') {
    _gmEditOverlay._refreshLastInputs();
  }
}
function idToHref(v) {
  if (v == null || v === '') return undefined;
  const s = String(v).replace(/^\/t\//, '').trim();
  return /^\d+$/.test(s) ? '/t/' + s : undefined;
}

/* ===== 面板按钮的倒计时（悬浮 title） ===== */
function fmtLeft(ms) {
  const sec = Math.max(0, Math.floor(ms / _1s));
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600),
        m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s} 秒`;
  return `${s} 秒`;
}
function fmtClock(ts) {
  const d = new Date(Number(ts) || 0);
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
/* 最近的一条「下次播出」：到点页面会刷新并重新匹配调度 */
function nextAirAt() {
  let bd;
  try { bd = getValue('bangumiData'); } catch { return 0; }
  if (!bd || !Array.isArray(bd.rows) || !bd.rows.length) return 0;
  if (pruneOrphanDelayFor(bd)) setValue('bangumiData', bd);
  const delayData = (bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : { rows: [] };
  const now = Date.now();
  let min = 0;
  for (const row of bd.rows) {
    if (!String(row.规则 || '').trim()) continue;
    let air;
    try {
      air = getAirDate(row, parseBGMID(row.BGMID), (r, p) => lookupDelayFromData(r, p, delayData));
    } catch { continue; }
    if (!air) continue;
    const t = air.getTime();
    if (Number.isFinite(t) && t > now && (!min || t < min)) min = t;
  }
  return min;
}
function updatePanelAutoTitles(dialog) {
  const btnUpdate = dialog && dialog.querySelector('#resetBangumiUpdate');
  if (btnUpdate) {
    const base = '立即从 Bangumi 抓取更新（新增在看条目，并回刷日期未解析的已有行）';
    const ts = Number(getUpdated().bangumi) || 0;
    if (!ts) btnUpdate.title = base + '\n下次自动更新：还没有同步记录';
    else {
      const next = ts + BANGUMI_INTERVAL;
      const left = next - Date.now();
      btnUpdate.title = base + (left > 0
        ? `\n下次自动更新：${fmtClock(next)}（${fmtLeft(left)} 后）`
        : '\n下次自动更新：已到点，打开首页时触发');
    }
  }
  const btnMatch = dialog && dialog.querySelector('#resetInferredTimes');
  if (btnMatch) {
    const base = '立即重新匹配调度时间，并刷新表格显示';
    const at = nextAirAt();
    btnMatch.title = base + (at
      ? `\n下次播出：${fmtClock(at)}（${fmtLeft(at - Date.now())} 后）；到点会重算调度`
      : '\n下次播出：没有可推算的条目');
  }
}

/* ===== 已下载转换 ===== */
function parseDownloadedToList(v) {
  const norm = s => { const n = String(s).replace(/^\/t\//, '').trim(); return /^\d+$/.test(n) ? Number(n) : null; };
  const items = Array.isArray(v) ? v.flatMap(x => String(x ?? '').split(/[;\n,]+/)) : String(v ?? '').split(/[;\n,]+/);
  return Array.from(new Set(items.map(norm).filter(n => n !== null)));
}
function parseDownloadedToText(v) { return parseDownloadedToList(v).join('\n'); }

/* ===== 记录列备注（由外部脚本 push，主脚本不关心来源）=====
 * acgripApi.setRecordNotes({ [规则]: { compact, header, lines } }) 写入；
 * 记录列把它显示在数字 id 后面（紧凑显示 compact，展开/悬停显示 header + lines）。 */
const recordNotes = new Map();
const recordNoteHeaders = new Set();
function recordNoteFor(row) {
  const key = String((row && row.规则) || '').trim();
  return key ? (recordNotes.get(key) || null) : null;
}
function parseTextToDownloaded(text) {
  const norm = s => { const n = String(s).replace(/^\/t\//, '').trim(); return /^\d+$/.test(n) ? Number(n) : null; };
  /* 展开时会在数字后面附一段只读备注（header + 文件名清单），提交时不能当 id 解析 */
  let raw = String(text ?? '');
  let cut = -1;
  for (const h of recordNoteHeaders) {
    const i = h ? raw.indexOf(h) : -1;
    if (i >= 0 && (cut < 0 || i < cut)) cut = i;
  }
  if (cut >= 0) raw = raw.slice(0, cut);
  const parts = raw.split(/[\s,;]+/).map(norm).filter(n => n !== null);
  return Array.from(new Set(parts));
}
function toDownloadedIndex(arr) { return parseDownloadedToList(arr).map(n => '/t/' + n); }

/* 未聚焦时的紧凑显示：`14+13` / `14+13 · 备注` / `备注` */
function buildDownloadedCompact(items, note) {
  const base = items.length === 0
    ? ''
    : (items.length === 1 ? String(items[0]) : `${items[items.length - 1]}+${items.length - 1}`);
  if (!note || !note.compact) return base;
  return base ? `${base} · ${note.compact}` : note.compact;
}
/* 聚焦/展开时的文本：数字 id 每行一个，空行后附备注清单（提交时按 header 截断，不会写回） */
function buildDownloadedExpanded(row) {
  const nums = parseDownloadedToText(row.已下载);
  const note = recordNoteFor(row);
  if (!note || !note.lines.length) return nums;
  const shown = note.lines.slice(0, 20);
  const more = note.lines.length > shown.length ? `\n… 共 ${note.lines.length} 个` : '';
  const head = nums ? `${nums}\n\n` : '';
  return `${head}${note.header}：\n${shown.join('\n')}${more}`;
}
/* 备注或下集变化后刷新记录列 */
function refreshRecordCells() {
  try {
    if (!_gmEditOverlay || !_gmEditOverlay.isConnected || _gmEditOverlay.style.display === 'none') return 0;
    let n = 0;
    for (const tr of _gmEditOverlay.querySelectorAll('tbody tr')) {
      if (typeof tr._updateDerived === 'function') { tr._updateDerived(); n++; }
    }
    return n;
  } catch (e) { return 0; }
}
function normRuleKey(s) { return String(s ?? '').replace(/^\/|\/$/g, ''); }
function getDownloadedList(found) {
  if (!found) return null;
  if (Object.prototype.hasOwnProperty.call(downloaded, found)) return downloaded[found];
  const target = normRuleKey(found);
  for (const k of Object.keys(downloaded)) if (normRuleKey(k) === target) return downloaded[k];
  return null;
}
function isDownloaded(found, href) {
  if (!href) return false;
  if (found && Array.isArray(downloaded[found]) && downloaded[found].includes(href)) return true;
  if (found) {
    const target = normRuleKey(found);
    for (const k of Object.keys(downloaded)) {
      if (normRuleKey(k) === target) {
        const list = downloaded[k];
        if (Array.isArray(list) && list.includes(href)) return true;
      }
    }
  }
  for (const k of Object.keys(downloaded)) {
    const list = downloaded[k];
    if (Array.isArray(list) && list.includes(href)) return true;
  }
  return false;
}
function cleanRowObject(row) {
  if (!row) return row;
  for (const k of Object.keys(row)) if (row[k] === '') delete row[k];
  return row;
}
function isRuleInferable(key) {
  if (!key) return false;
  let k = String(key).trim();
  if (!k) return false;
  if (k.startsWith('/') && k.endsWith('/') && k.length >= 2) k = k.slice(1, -1);
  if (!k) return false;
  if (/^https?:\/\//i.test(k)) return false;
  return true;
}

/* ===== BGMID 拆分 / 迁移 ===== */
/* 从粘贴的 HTML 中提取 BGMID 的文本部分和 URL 部分。 */
function splitBGMIDHtml(html) {
  if (!html) return { text: '', url: '' };
  const tmp = document.createElement('div');
  tmp.innerHTML = String(html);
  let url = '';
  const a = tmp.querySelector('a[href]');
  if (a) url = decodeHtmlEntities(a.getAttribute('href') || '').trim();
  const parts = [];
  const walk = (node) => {
    for (const ch of node.childNodes) {
      if (ch.nodeType === Node.TEXT_NODE) parts.push(ch.textContent);
      else if (ch.nodeType === Node.ELEMENT_NODE) {
        if (ch.tagName === 'BR') parts.push('\n');
        else walk(ch);
      }
    }
  };
  walk(tmp);
  const text = decodeHtmlEntities(parts.join('')).replace(/\s+/g, ' ').trim();
  return { text, url };
}

/* 迁移用：旧版本 BGMID 存的是含 <a href> 的 HTML；新版本 BGMID 存纯文本，URL 存 BGMIDURL。 */
function migrateBGMIDFields(row) {
  if (!row) return { changed: false, text: '', url: '' };
  const rawBGMID = String(row.BGMID ?? '');
  const existingURL = String(row.BGMIDURL ?? '').trim();
  if (existingURL) {
    if (/</.test(rawBGMID)) {
      const { text } = splitBGMIDHtml(rawBGMID);
      row.BGMID = text;
      return { changed: true, text, url: existingURL };
    }
    return { changed: false, text: rawBGMID.trim(), url: existingURL };
  }
  if (!rawBGMID) return { changed: false, text: '', url: '' };
  if (!/</.test(rawBGMID)) {
    return { changed: false, text: rawBGMID.trim(), url: '' };
  }
  const { text, url } = splitBGMIDHtml(rawBGMID);
  row.BGMID = text;
  if (url) row.BGMIDURL = url;
  return { changed: true, text, url };
}

/* 行签名比较用的列与数值列。 */
const CMP_ROW_FIELDS = ['下集','中文','名称','年','开播','放送','最大','初始','前季','更新','BGMID','BGMIDURL','资源','规则','延周','延日','已下载'];
const CMP_NUMERIC_FIELDS = new Set(['下集', '初始', '最大', '前季']);

/* ===== 修复历史污染 & 数据加载 ===== */
function repairBangumiRows(bd) {
  if (!Array.isArray(bd.rows)) return false;
  const slashRows = new Map();
  for (const r of bd.rows) {
    const rule = String(r.规则 || '').trim();
    if (rule.startsWith('/') && rule.endsWith('/') && rule.length >= 2) slashRows.set(rule.slice(1, -1), r);
  }
  const toRemove = new Set();
  let changed = false;
  for (const r of bd.rows) {
    const rule = String(r.规则 || '').trim();
    if (!rule || (rule.startsWith('/') && rule.endsWith('/'))) continue;
    const target = slashRows.get(rule);
    if (!target || target === r) continue;
    const existing = Array.isArray(target.已下载) ? target.已下载.slice() : [];
    const incoming = Array.isArray(r.已下载) ? r.已下载.slice() : [];
    target.已下载 = Array.from(new Set([...existing, ...incoming]));
    for (const f of ['资源','下集','中文','名称','年','开播','放送','最大','初始','前季','更新','BGMID','BGMIDURL','延周','延日']) {
      const tv = String(target[f] ?? '').trim(), rv = String(r[f] ?? '').trim();
      if (!tv && rv) target[f] = r[f];
    }
    toRemove.add(r); changed = true;
  }
  if (toRemove.size) bd.rows = bd.rows.filter(r => !toRemove.has(r));
  return changed;
}
function findRowByRule(bd, rule) {
  const r = String(rule).trim();
  if (!r) return null;
  let row = bd.rows.find(x => (x.规则 || '').trim() === r);
  if (row) return row;
  if (!(r.startsWith('/') && r.endsWith('/'))) {
    row = bd.rows.find(x => (x.规则 || '').trim() === `/${r}/`);
    if (row) return row;
  }
  if (r.startsWith('/') && r.endsWith('/') && r.length >= 2) {
    const src = r.slice(1, -1);
    row = bd.rows.find(x => (x.规则 || '').trim() === src);
    if (row) return row;
    row = bd.rows.find(x => {
      const rr = (x.规则 || '').trim();
      if (!(rr.startsWith('/') && rr.endsWith('/') && rr.length >= 2)) return false;
      return rr.slice(1, -1) === src;
    });
    if (row) return row;
  }
  return null;
}
function loadDatas() {
  loadInferredCache();
  let bd = getValue('bangumiData');
  if (!bd || typeof bd !== 'object' || Array.isArray(bd)) bd = { rows: [], delay: { rows: [] } };
  if (!Array.isArray(bd.rows)) bd.rows = [];
  if (!bd.delay || !Array.isArray(bd.delay.rows)) bd.delay = { rows: [] };
  let migrated = false;
  if (repairBangumiRows(bd)) { migrated = true; setUpdated({ bangumi: 0 }); }
  if (bd.tracking) { delete bd.tracking; migrated = true; }
  if (bd.trackingDownloaded) { delete bd.trackingDownloaded; migrated = true; }
  /* 脏数据超过保留期（3 个月）在此真正删除；孤儿延周留到实际取用时再清理。 */
  if (pruneExpiredTrash(bd)) migrated = true;
  /* BGMID 迁移：旧版本 BGMID 存 HTML，新版本 BGMID 存纯文本，URL 单独存 BGMIDURL */
  for (const r of bd.rows) {
    const mig = migrateBGMIDFields(r);
    if (mig.changed) migrated = true;
  }
  // 用推断缓存回填空的「资源」列（缓存命中过但从未写回存储）
  for (const r of bd.rows) {
    const rule = String(r.规则 || '').trim();
    if (!rule) continue;
    if (isDHHMM(r.资源)) continue;
    const cached = inferredTimesCache[rule];
    if (isDHHMM(cached)) {
      r.资源 = cached;
      migrated = true;
    }
  }
  if (migrated) setValue('bangumiData', bd);
  trackingItems = {}; downloaded = {};
  for (const r of bd.rows) {
    const rule = String(r.规则 || '').trim();
    if (!rule) continue;
    trackingItems[rule] = r.资源 || '';
    const m = rule.match(/^\/([\s\S]*)\/$/);
    const keyNoSlash = m ? m[1] : rule, keyWithSlash = m ? rule : '/' + rule + '/';
    const idx = toDownloadedIndex(r.已下载);
    downloaded[keyNoSlash] = idx; downloaded[keyWithSlash] = idx;
    r.已下载 = parseDownloadedToList(r.已下载);
  }
  tracking = Object.keys(trackingItems).map(k => k.match(/^\/.*\/$/) ? new RegExp(k.replace(/^\/|\/$/g, '')) : k);
  /* 推断缓存里不属于当前表格的规则一律清掉：改名/删除后残留的旧键
   * 会让「匹配」/标题倒计时指向表格中不存在的条目。 */
  if (bd.rows.length) {
    let stale = false;
    for (const k of Object.keys(inferredTimesCache)) {
      if (!Object.prototype.hasOwnProperty.call(trackingItems, k)) { delete inferredTimesCache[k]; stale = true; }
    }
    if (stale) saveInferredCache();
  }
  const lastData = getValue(LAST_KEY);
  if (lastData && typeof lastData === 'object' && !Array.isArray(lastData)) {
    last = idToHref(lastData.id);
    lastDownload = lastData.match || undefined;
    lastViewed = idToHref(lastData.viewed);
  } else { last = lastDownload = lastViewed = undefined; }
}
/* ===== 脏数据区（软删除）=====
 * 主记录在 subject 页标为「看过」时移入 trash.rows；
 * 延周推迟到实际取用时，若主记录已无对应名称再移入 trash.delayRows。
 * 两者都从正式记录中移除，因此显示/计算天然不参与；保留 TRASH_TTL_MS 后彻底删除。 */
const TRASH_TTL_MS = 90 * _1d; /* 3 个月 */

function ensureTrash(bd) {
  if (!bd || typeof bd !== 'object' || Array.isArray(bd)) return null;
  if (!bd.trash || typeof bd.trash !== 'object' || Array.isArray(bd.trash)) bd.trash = {};
  if (!Array.isArray(bd.trash.rows)) bd.trash.rows = [];
  if (!Array.isArray(bd.trash.delayRows)) bd.trash.delayRows = [];
  return bd.trash;
}
/* 清掉超过保留期的脏数据；返回是否有变更。removedAt 非法也视为过期，避免永久残留。 */
function pruneExpiredTrash(bd, now = Date.now()) {
  const trash = ensureTrash(bd);
  if (!trash) return false;
  let changed = false;
  for (const key of ['rows', 'delayRows']) {
    const kept = trash[key].filter(e => {
      const t = Number(e && e.removedAt);
      return Number.isFinite(t) && t > 0 && (now - t) < TRASH_TTL_MS;
    });
    if (kept.length !== trash[key].length) { trash[key] = kept; changed = true; }
  }
  return changed;
}
/* 主记录仍然有效的名称（与 lookupDelayFromData 的匹配口径一致）。 */
function activeDelayNames(bd) {
  const names = new Set();
  const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : [];
  for (const row of rows) {
    if (!row || rowIsEmpty(row)) continue;
    const parsed = parseBGMID(row.BGMID);
    for (const key of ['中文', '名称']) {
      const n = String(effective(row, key, parsed) || '').trim();
      if (n) names.add(n);
    }
  }
  return names;
}
/* 延周软删除：主记录中已无对应名称的延周行移入脏数据区。
 * 名称为空的行跳过（可能是刚新增、尚未填名的占位行）。 */
function pruneOrphanDelayRows(bd, now = Date.now()) {
  if (!bd || typeof bd !== 'object') return false;
  const delay = (bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : null;
  const trash = ensureTrash(bd);
  if (!delay || !trash) return false;
  const names = activeDelayNames(bd);
  const keep = [], orphan = [];
  for (const dr of delay.rows) {
    const n = String((dr && dr.名称) || '').trim();
    if (!n || names.has(n)) keep.push(dr);
    else orphan.push(dr);
  }
  let changed = false;
  if (orphan.length) {
    for (const dr of orphan) trash.delayRows.push({ removedAt: now, data: dr });
    delay.rows = keep;
    changed = true;
    console.log('[脏数据] 延周无对应主记录，移入回收站', orphan.map(d => d.名称).join(' / '));
  }
  if (pruneExpiredTrash(bd, now)) changed = true;
  return changed;
}
let _orphanDelayPruneAt = 0;
/* 计算路径的节流入口：延周被实际查询时，在持有 bd 的调用方对同一对象清理，
 * 避免查询函数内部写 GM 后被调用方的旧 bd 引用覆盖。返回是否变更。 */
function pruneOrphanDelayFor(bd) {
  if (!bd) return false;
  const now = Date.now();
  if (now - _orphanDelayPruneAt < 1500) return false;
  _orphanDelayPruneAt = now;
  try { return pruneOrphanDelayRows(bd, now); }
  catch (e) { console.error('[脏数据] 延周清理失败', e); return false; }
}
/** 从 bangumiData.delay 里查延周（不依赖面板 DOM，可在无 UI 环境调用） */
function lookupDelayFromData(row, parsed, delayData) {
  const keys = [
    String(effective(row, '中文', parsed) || '').trim(),
    String(effective(row, '名称', parsed) || '').trim(),
  ].filter(Boolean);
  if (!keys.length || !delayData || !Array.isArray(delayData.rows)) {
    return { total: 0, matched: false };
  }
  const currentEP = Number(row.下集) || 0;
  let total = 0, matched = false;
  for (const dr of delayData.rows) {
    const name = String(dr.名称 || '').trim();
    const exclude = String(dr.排除 || '').trim();
    if (!name || !keys.includes(name) || exclude) continue;
    matched = true;
    const episodes = Array.isArray(dr.episodes) ? dr.episodes : [];
    const weeks = Array.isArray(dr.weeks) ? dr.weeks : [];
    for (let i = 0; i < episodes.length; i++) {
      const ep = Number(episodes[i]);
      if (!Number.isFinite(ep) || ep <= 0) continue;
      if (currentEP >= ep) {
        const wkRaw = weeks[i];
        const wk = (wkRaw === '' || wkRaw == null) ? 1 : Number(wkRaw);
        if (Number.isFinite(wk)) total += wk;
      }
    }
  }
  return { total, matched };
}
function saveBangumiData() {
  const bd = getValue('bangumiData') ?? { rows: [], delay: { rows: [] } };
  if (!Array.isArray(bd.rows)) bd.rows = [];
  for (const row of bd.rows) {
    const rule = String(row.规则 || '').trim();
    if (!rule) continue;
    if (Object.prototype.hasOwnProperty.call(trackingItems, rule)) row.资源 = trackingItems[rule];
    const m = rule.match(/^\/([\s\S]*)\/$/);
    const keyNoSlash = m ? m[1] : rule, keyWithSlash = m ? rule : '/' + rule + '/';
    const list = downloaded[keyNoSlash] ?? downloaded[keyWithSlash];
    if (list) row.已下载 = parseDownloadedToList(list);
  }
  for (const row of bd.rows) cleanRowObject(row);
  pruneOrphanDelayFor(bd); /* 同一 bd 对象上清理，末尾统一 setValue */
  const delayData = (bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : { rows: [] };
  for (const row of bd.rows) {
    try {
      const parsed = parseBGMID(row.BGMID);
      const delayGetter = (r, p) => lookupDelayFromData(r, p, delayData);
      const air = getAirDate(row, parsed, delayGetter);
      row._airDate = air ? air.getTime() : 0;
    } catch (e) {
      row._airDate = 0;
    }
  }
  setValue('bangumiData', bd);
}

/* ===== onHandle ===== */
/* 全局样式（一次性注入 <head>）：
 * 新版（Vue）article.grid 的最后一列（操作区）固定 6.5rem，.post-actions 又写了 md:w-24(96px)，
 * 放入 ✔/✘ 后放不下被挤出框外。这里把操作列加宽、操作区改为自适应宽，
 * 标题列（minmax(0,1fr)）相应收窄 —— 即「缩小标题列以适配」。 */
let _acgripGlobalStyleInjected = false;
function ensureGlobalStyle() {
  if (_acgripGlobalStyleInjected) return;
  const host = document.head || document.documentElement;
  if (!host) return;
  const st = cE('style');
  st.id = 'acgrip-global-style';
  st.textContent = `
    /* 新版 article 卡片：操作列需容纳 5 个 32px 按钮（复制磁链/✔/种子/✘/磁链），
     * 最后一列改为 max-content 自适应宽，标题列 minmax(0,1fr) 相应收窄。
     * 用 :has(.post-actions) 而不写 Vue scoped 的 data-v-xxxx（hash 随构建变化）。 */
    article:has(.post-actions) {
      grid-template-columns: 8rem minmax(0, 1fr) 5.5rem max-content !important;
    }
    article .post-actions,
    article .post-actions.md\\:w-24 {
      width: auto !important;
      min-width: 0 !important;
      gap: 2px !important;
    }
    /* 原生「复制磁链/种子/磁链」按钮：移动端 size-11(44px)，md 以上 size-8(32px)。
     * 注入的 ✔/✘ 跟随同尺寸，居中显示，去掉原内联 padding 造成的偏移。 */
    article .post-actions > button.acgrip-view-btn,
    article .post-actions > button.acgrip-exclude-btn {
      flex: 0 0 auto;
      width: 44px !important;
      height: 44px !important;
      padding: 0 !important;
      display: grid !important;
      place-items: center !important;
      line-height: 1 !important;
      border-radius: 8px !important;
      transition: background-color .15s, color .15s !important;
    }
    @media (min-width: 768px) {
      article .post-actions > button.acgrip-view-btn,
      article .post-actions > button.acgrip-exclude-btn {
        width: 32px !important;
        height: 32px !important;
      }
    }
    /* ✔/✘ 与原生按钮一致的 hover / active 反馈：hover:bg-inset hover:text-link active:bg-action-hover */
    article .post-actions > button.acgrip-view-btn:hover,
    article .post-actions > button.acgrip-exclude-btn:hover {
      background-color: var(--color-inset, #f5f5f5) !important;
      color: var(--color-link, #337ab7) !important;
    }
    article .post-actions > button.acgrip-view-btn:active,
    article .post-actions > button.acgrip-exclude-btn:active {
      background-color: var(--color-action-hover, #e5f1fb) !important;
    }
    /* 已排除行用站点主题自己的 muted 色（浅色 #777 / 深色 #a0afc0），
     * 而不是旧版暗色主题下的白字；叠加原有 0.55 变淡，操作区不受影响。 */
    article.acgrip-excluded > :not(.post-actions),
    article.acgrip-excluded > :not(.post-actions) a,
    tr.acgrip-excluded > td:not(.action),
    tr.acgrip-excluded > td:not(.action) a {
      color: var(--color-muted, #777) !important;
    }
    article .post-actions > .sr-only { order: 99; }
    /* 顶部浮标里的「标记已查看」：与编辑面板 #gmEditOverlay button 同款样式 */
    #acgrip-view-button {
      background:#2d2d2d; color:#d4d4d4; border:1px solid #444; border-radius:4px;
      cursor:pointer; padding:2px 10px; font-size:10pt; line-height:1.3;
    }
    #acgrip-view-button:hover { background:#3a3a3a; }
  `;
  host.appendChild(st);
  _acgripGlobalStyleInjected = true;
}

/* ===== 列表就绪后的自动化（自动推进 / 自动下载 / 自动排除过期检查）=====
 * 旧版 onHandle 依赖 document.documentElement 的 childList 变化触发，且假定执行时
 * 列表已在 DOM 中。新版 Vue 页面只替换 #app 内部，脚本可能早于列表渲染执行，导致
 * 自动推进、自动下载、自动排除一律不跑。统一收敛到本入口，由 onHandle、SPA 恢复
 * 和列表 MutationObserver 共同调用；每个页面实例只跑一次，避免重复下载/重复推进。 */
let _automationPageKey = null;
function isAutoDownloadHome() {
  return /^https?:\/\/(?:www\.)?acg\.rip\/(?:(?:page\/1\/?)|(?:\?[^#]*)?)?(?:#.*)?$/i
    .test(window.location.href);
}
function ensureListAutomation(reason) {
  if (!IS_ACGRIP_PAGE) return false;
  if (!getListRows().length) return false;   /* 列表尚未渲染：等下一次 DOM 就绪通知 */
  let bodyKey = document.body && document.body._acgripAutomationKey;
  if (!bodyKey && document.body) bodyKey = document.body._acgripAutomationKey = 'acgrip_' + Math.random().toString(36).slice(2);
  const key = `${location.href}|${bodyKey || 'nobody'}`;
  if (_automationPageKey === key) return false;
  _automationPageKey = key;

  /* 已下载 / 已排除的条目不该占着「未查看」，边界先推到位再刷一次颜色 */
  try { if (syncViewedBoundary() > 0) onHandleItems(setDisplayHighlight); } catch (e) { console.error('[未查看] 边界同步失败', e); }
  /* 页面长期开着时也要让 >180 天没命中的规则失效 */
  try { loadExcludes(); pruneExcludes(); } catch (e) { console.error('[排除] 过期检查失败', e); }
  if (isAutoDownloadHome()) {
    /* 绿色「上次已查看」标识的条目被删时移到最新一条（仅最新列表页可判定） */
    try { if (syncDeletedLastMarker()) onHandleItems(setDisplayHighlight); } catch (e) { console.error('[标识] 删除同步失败', e); }
    autoUpdateFromBangumi().catch(e => console.error(e));
    autoUpdateQuarter().catch(e => console.error(e));
    asyncDownloadTorrents();
    precomputeAirDatesGlobal();
  }
  try { updateUnviewedCount(); } catch {}
  return true;
}

function onHandle() {
  loadInferredCache();
  try { ensureGlobalStyle(); } catch (e) { console.error('[globalStyle]', e); }
  try { autoReload().catch(e => console.error('autoReload error:', e)); } catch (e) { console.error(e); }
  onHandleItems(setDisplayHighlight);
  ensureListAutomation('onHandle');
  setTimeHover();
  /* 页内跳转（Turbolinks，无 onload）检测：与链接着色同一触发时机 */
  try { spaUiRestoreTick(); } catch (e) { console.error('[spaUiRestore] tick', e); }
  if (/^https?:\/\/(bangumi\.tv|bgm\.tv)\/subject\/\d+/.test(window.location.href)) {
    updateFromBangumiSubjectPage().catch(e => console.error('[SubjectPage] error:', e));
    return;
  }
}

function precomputeAirDatesGlobal() {
  try {
    const bd = getValue('bangumiData');
    if (!bd || !Array.isArray(bd.rows)) return;
    let changed = false;
    if (pruneOrphanDelayFor(bd)) changed = true;
    const delayData = (bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : { rows: [] };
    for (const row of bd.rows) {
      const parsed = parseBGMID(row.BGMID);
      const delayGetter = (r, p) => lookupDelayFromData(r, p, delayData);
      const air = getAirDate(row, parsed, delayGetter);
      const newTs = air ? air.getTime() : 0;
      if (row._airDate !== newTs) { row._airDate = newTs; changed = true; }
    }
    if (changed) setValue('bangumiData', bd);
  } catch (e) { /* ignore */ }
}

/* ===== 每天 04:00 (UTC+8) 自动刷新表格显示 =====
 * 场景：页面长期开着跨过 4 点（前一天打开、次日凌晨 4 点后还没刷新），
 * 需要重算"今日"对应的日期并让表格跟着刷新：
 *   - 重算每行 row._airDate（"今日"高亮判定、排序都依赖它）
 *   - 重建已打开的编辑面板 → 恢复选中行/焦点格、重新排序、"今日"高亮刷新、记录列刷新
 *   - 刷新顶部浮动条的"下次播出"倒计时
 * 若面板当前未打开：只做轻量刷新（面板每次打开本身就会重新计算"今日"）。
 */
function _utc8DayStart(ts) {
  return Math.floor((ts + 8 * _1h) / _1d) * _1d - 8 * _1h;
}
function _todayRefreshAt(ts) { return _utc8DayStart(ts) + 4 * _1h; }
function _msUntilNextDailyRefresh() {
  const now = Date.now();
  let next = _todayRefreshAt(now);
  if (next <= now) next += _1d;   /* 今天 4:00 已过 → 顺延到明天 4:00 */
  return next - now;
}

function performDailyTableRefresh() {
  if (!IS_ACGRIP_PAGE) return;
  /* 1) 重算每行 _airDate：跨天后"今日"判定和排序都要跟着换 */
  try { precomputeAirDatesGlobal(); } catch (e) { console.error('[dailyRefresh] airDate', e); }

  /* 2) 已打开的编辑面板：清理旧实例 → 重建
   *    重建会恢复选中行/焦点格，并重新排序、刷新"今日"高亮与记录列 */
  const ov = _gmEditOverlay;
  if (ov && ov.isConnected && ov.style.display !== 'none') {
    try {
      cleanupStalePanel();
      showEditDialog();
    } catch (e) { console.error('[dailyRefresh] rebuild panel', e); }
  } else {
    /* 面板未打开：仅刷新列表着色；下次打开时本身就会重新计算"今日" */
    try { onHandleItems(setDisplayHighlight); } catch {}
  }

  /* 3) 顶部浮动条的"下次播出"倒计时也刷新一下 */
  try { setTimeHover(); } catch {}
}

/* 异步循环：sleep 到下一个 04:00 → 刷新 → 继续
 * 说明：
 *   - sleep 的 ms 远大于 _1s，走的是 setTimeout 分支，无轮询、无 worker
 *   - 每轮重算目标时刻，浏览器挂起 tab 延迟唤醒后恢复不会累积漂移
 *   - 用 while(true) 而非 setInterval，避免上一次刷新没结束就被下一次触发 */
(async function dailyRefreshLoop() {
  if (!IS_ACGRIP_PAGE) return;
  while (true) {
    try {
      await sleep(_msUntilNextDailyRefresh());
      performDailyTableRefresh();
    } catch (e) {
      console.error('[dailyRefresh]', e);
      /* 出异常也要继续，否则循环终止后再也不会刷新 */
      await sleep(_1m);
    }
  }
})();

/* ===== 悬浮显示 =====
 * 旧版（Bootstrap）：header.navbar > .container，导航栏右侧有 #session-bar；
 *   浮标是 position:fixed 单独悬浮，按 #session-bar 的位置贴右。
 * 新版（Vue，2026-12）：header.sticky > div.mx-auto，无 .container 也无 #session-bar。
 *   改为「内联」：把浮标直接插进 header 容器、放在「控制台」链接（a[href="/ncp/"]）左侧，
 *   随 sticky 顶部栏一起固定；不再用 position:fixed 单独悬浮。
 *   旧版没有 /ncp/ 链接，可用它来区分两套布局。 */
const DISPLAY_HOST_SELECTOR = 'header > .container, header > div.mx-auto, header > div';
function getDisplayHost() {
  return document.querySelector(DISPLAY_HOST_SELECTOR) ?? document.querySelector('header') ?? document.body;
}
function getNcpLink() { return document.querySelector('header a[href="/ncp/"]'); }
function isInlineDisplay() { return !document.getElementById('session-bar') && !!getNcpLink(); }
/* 浮标（及其时间文本）的样式：新版内联进 header 随顶部栏固定，旧版 fixed 单独悬浮。 */
function applyDisplayMode(disp, inline) {
  if (!disp) return;
  disp.style.cssText = inline
    /* 新版内联进 header：随 sticky 顶部栏一起固定，不单独悬浮 */
    ? 'position:static;flex:0 0 auto;display:inline-flex;flex-direction:row;align-items:center;gap:6px;background:rgba(0,0,0,0.6);color:#fff;padding:4px 8px;border-radius:4px;font-size:12px;font-family:monospace;line-height:1.4;cursor:pointer;white-space:pre;max-width:100%;min-width:0;'
    /* 旧版：单独悬浮在 header 右侧 */
    : 'z-index: 2000;position:fixed;z-index:9998;display:inline-flex;flex-direction:row;align-items:center;gap:6px;background:rgba(0,0,0,0.6);color:#fff;padding:4px 8px;border-radius:4px;font-size:12px;font-family:monospace;line-height:1.4;cursor:pointer;white-space:pre';
}
function applyTimeTextMode(timeText, inline) {
  if (!timeText) return;
  /* 内联进 header 时用较小的最小宽（header 宽 1152 内要放 logo+导航+控制台），
   * 旧版单独悬浮维持 320px 更易读。 */
  timeText.style.cssText = 'white-space:pre; text-align:left; display:flex; flex-direction:column; align-items:stretch; '
    + (inline ? 'min-width:0; max-width:calc(min(100vw, 1167px) - 693px); overflow:hidden;' : 'min-width:320px;');
}
/* 把浮标挂到正确位置：新版内联到「控制台」链接前，旧版追加进 header 容器。 */
function mountDisplay(disp) {
  if (!disp) return;
  if (isInlineDisplay()) {
    const ncp = getNcpLink();
    if (ncp && ncp.parentNode) { ncp.parentNode.insertBefore(disp, ncp); return; }
    const host = getDisplayHost();
    if (host) host.appendChild(disp);
    return;
  }
  const host = getDisplayHost();
  if (host) host.appendChild(disp);
}
/* 浮标守护：新版 Vue 路由切换会 patch 掉插进 header 的浮标（节点脱离文档），
 * 或初次渲染时浮标落在了错误位置。这里检测并重新挂载/纠正样式。 */
function ensureDisplayMounted() {
  if (!display) return;
  const ncp = getNcpLink();
  if (ncp) {
    /* 新版：应紧挨「控制台」链接左侧、且为内联样式（position:static） */
    if (ncp.previousElementSibling !== display || display.style.position !== 'static') {
      applyDisplayMode(display, true);
      applyTimeTextMode(display.timeText, true);
      mountDisplay(display);
    }
  } else if (!display.isConnected) {
    mountDisplay(display);
  }
}
function getDisplay() {
  if (display?.isConnected) { positionDisplay(display); return display; }
  display = cE('span');
  display.id = 'acgrip-display';
  const inline = isInlineDisplay();
  applyDisplayMode(display, inline);
  display.title = '点击编辑GM存储数据（Ctrl+点击清空推断缓存）';
  display.addEventListener('click', showEditDialog);
  display.addEventListener('click', (e) => {
    if (e.ctrlKey) {
      e.preventDefault(); e.stopPropagation();
      inferredTimesCache = {};
      _inferredCacheLoaded = true; _inferScannedThisSession = false;
      saveInferredCache();
      inferenceStatus = { phase: 'idle', pending: 0, found: 0, page: 0, message: '已清空推断缓存', scanning: false };
      showToast('已清空推断缓存，刷新页面后重新扫描');
    }
  }, true);
  const btn = createViewedButton();
  display.appendChild(btn);
  /* 「标记已查看」后面挂一个未查看条数徽标（没有未查看条目时隐藏） */
  const unviewedCount = cE('span');
  unviewedCount.id = 'acgrip-unviewed-count';
  unviewedCount.title = '当前页未查看的条目数（不含已排除）';
  unviewedCount.style.cssText = 'display:none;background:#c0392b;color:#fff;border-radius:9px;padding:0 6px;font-size:11px;line-height:15px;font-family:inherit;';
  display.appendChild(unviewedCount);
  const timeText = cE('div');
  timeText.id = 'acgrip-time-text';
  applyTimeTextMode(timeText, inline);
  display.appendChild(timeText);
  display.timeText = timeText;
  if (inline) {
    /* 新版内联：插到 header 里的「控制台」链接前，随顶部栏一起固定。
     * 不再单独悬浮，因此不需要 positionDisplay 计算（resize/scroll 走空操作）。 */
    mountDisplay(display);
    bindDisplayPositioning(display);
  } else {
    mountDisplay(display);
    bindDisplayPositioning(display);
    positionDisplay(display);
  }
  updateViewedButton(btn);
  return display;
}
function positionDisplay(disp = display) {
  if (!disp?.isConnected) return;
  /* 新版内联进 header：定位由 flex 布局决定，不做固定定位计算。 */
  if (isInlineDisplay()) return;
  const bar = document.getElementById('session-bar');
  if (!bar) return;
  const rect = bar.getBoundingClientRect();
  disp.style.top = `${Math.max(0, rect.top)}px`;
  disp.style.right = `${Math.max(0, window.innerWidth - rect.left - 8)}px`;
  disp.style.left = 'auto';
}
function bindDisplayPositioning(disp) {
  let scheduled = false;
  const schedule = () => { if (scheduled) return; scheduled = true; requestAnimationFrame(() => { scheduled = false; positionDisplay(disp); }); };
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule, true);
  setInterval(() => {
    /* Vue 可能 patch 掉插进 header 的浮标：每次 tick 检查一次并重新挂载 */
    try { ensureDisplayMounted(); } catch {}
    schedule();
    try { updateUnviewedCount(); } catch (e) {}
  }, _1s);
}

/* ===== 未查看标记 ===== */
function isViewed(href) {
  if (lastViewed == null) return true;
  const t = url2num(href), v = url2num(lastViewed);
  if (Number.isNaN(t) || Number.isNaN(v)) return true;
  return t <= v;
}
function markLatestViewed() {
  let newest;
  for (const item of getListRows()) {
    const a = getListTitleLink(item);
    if (!a) continue;
    const href = a.getAttribute('href');
    if (!href || Number.isNaN(url2num(href))) continue;
    if (newest === undefined || url2num(href) > url2num(newest)) newest = href;
  }
  if (newest === undefined) return;
  if (lastViewed != null && url2num(newest) <= url2num(lastViewed)) return;
  lastViewed = newest; saveLastData(); updateViewedButton();
  /* 标为已看后，紧邻的已下载/已排除条目也应自动推进边界 */
  try { syncViewedBoundary(); } catch (e) { console.error('[未查看] 边界同步失败', e); }
  onHandleItems(setDisplayHighlight);
}
function createViewedButton() {
  const btn = cE('button');
  btn.id = 'acgrip-view-button';
  btn.style.cssText = 'cursor:pointer;';
  btn.title = '将当前最新的链接及其之前的链接标记为已查看';
  btn.addEventListener('click', (e) => { e.stopPropagation(); markLatestViewed(); });
  return btn;
}
function updateViewedButton(btn) {
  btn = btn ?? document.getElementById('acgrip-view-button');
  if (btn) btn.textContent = '全部✔';
  updateUnviewedCount();
}
/* 当前页「未查看」条数：id 大于 lastViewed 且没被排除（排除条目不再算未查看） */
function updateUnviewedCount() {
  const el = document.getElementById('acgrip-unviewed-count');
  if (!el) return;
  let n = 0;
  if (lastViewed != null) {
    const v = url2num(lastViewed);
    for (const tr of getListRows()) {
      const a = getListTitleLink(tr);
      if (!a) continue;
      const href = a.getAttribute('href');
      const num = url2num(href);
      if (!Number.isFinite(num) || num <= v) continue;
      let excluded = false;
      try { excluded = !!matchExcludeRule(a.innerHTML.replace(/\s+/g, ' '), false); } catch {}
      if (!excluded) n++;
    }
  }
  const text = n > 0 ? String(n) : '';
  if (el.textContent !== text) {
    el.textContent = text;
    el.style.display = n > 0 ? 'inline-block' : 'none';
  }
}

/* ===== 繁 → 简（仅字形差异的 1:1 映射） =====
 * 排除匹配与规则排序时把「偵探」和「侦探」当成同一个字：
 * 正则源码和标题都先过 toSimp()，再比较。表按 OpenCC/zhconv 常用字对生成（4303 条）。 */
const T2S_TRAD = '㑮㑯㑳㑶㒓㒺㓂㓄㓨㔋㕁㕑㕘㕥㖮㗲㗿㘉㘓㘔㘚㘭㛝㜄㜏㜐㜗㜢㜷㝛㝠㞞㟺㠀㠏㠣㠯㠶㡌㢗㢘㢝㤙㥦㥮㦎㦛㦞㨗㨪㨻㨿㩋㩗㩜㩦㩳㩵㪎㪚㪟㬉㬪㯤㯭㰙㱃㳒㴱㵗㵾㶆㷍㷿㸇㹽㺏㺜㻶㼝㽞㿖㿗㿜㿧䀉䀹䁪䁻䂎䃮䅐䅳䆉䈰䉑䉙䉬䉲䉶䊀䊭䊷䊺䋃䋔䋙䋚䋦䋹䋻䋼䋿䌈䌋䌖䌝䌟䌥䌰䍤䍦䍽䎙䎱䓣䕤䕳䖅䗅䗬䗿䘏䘑䘚䙔䙡䙱䚩䛄䛐䛡䛳䜀䜖䝔䝭䝻䝼䞈䞋䞓䟃䟆䟐䠀䠆䠱䠶䡐䡩䡵䢨䤤䥄䥇䥑䥕䥗䥥䥩䥯䥱䦘䦛䦟䦯䦳䧢䪊䪏䪗䪘䪴䪾䫀䫂䫟䫴䫶䫻䫾䬃䬓䬘䬝䬞䬧䭀䭃䭑䭔䭾䭿䮄䮝䮞䮠䮫䮰䮳䮾䯀䯤䰟䰾䱀䱁䱙䱧䱬䱰䱷䱸䱽䲁䲅䲖䲘䲰䳘䳜䳢䳤䳧䳫䴉䴋䴬䴱䴴䴽䵳䵴䶊䶕䶲丟丣並乗乹乾亁亂亙亝亞亱亷亾佇佈佔併來侖侶侷俁係俓俔俠俥俬俻倀倆倈倉個倐們倖倣倫倲倸偉偑側偵偽傌傑傖傘備傚傢傭傯傳傴債傷傾僂僅僉僊働僑僕僞僤僥僨僱價儀儁儂億儈儉儌儎儐儔儕儘償儣優儭儲儷儸儺儻儼兇兌兎兒兗兠內兩冄冊冐冑冪冺凈凍凙凜凢凱凴別刦刧刪刼剄則剉剋剎剏剗剙剛剝剮剳剴創剷剹剾劃劄劇劉劊劌劍劏劑劒劚効勁勅勌勑動務勛勝勞勢勣勦勩勱勳勵勸勻匟匭匯匱匲匳區協卹卻卽厀厙厠厤厭厰厲厴參叄叢吒吚吳吶呂呌呪咊咼員哯哶唄唓唕唘唚唸啎問啑啓啗啞啟啢啣喎喚喪喫喬單喲嗁嗆嗇嗊嗎嗚嗩嗰嗶嗹嘆嘍嘑嘓嘔嘖嘗嘜嘠嘩嘪嘮嘯嘰嘳嘵嘷嘸嘺嘽噁噅噉噓噚噝噞噠噥噦噯噲噴噸噹嚀嚇嚌嚐嚕嚙嚛嚥嚦嚧嚨嚮嚲嚳嚴嚶嚽囀囁囂囃囅囈囉囌囑囒囓囙囪圅圇國圍園圓圖團圞坿垜垻埡埨埬埰執堅堊堖堚堝堯報場塊塋塏塒塗塚塟塢塤塲塵塸塹塿墊墖墜墠墮墰墲墳墶墻墾壇壈壋壎壓壗壘壙壚壜壞壟壠壢壣壩壪壯壺壻壼壽夘夠夢夥夾奐奧奩奪奬奮奼妝妬妳妷姉姍姙姦姪姸娙娛婁婡婣婦婬婭媈媍媧媯媰媼媽媿嫋嫗嫰嫵嫺嫻嫿嬀嬃嬇嬈嬋嬌嬙嬝嬡嬣嬤嬦嬪嬭嬰嬸嬻嬾孃孄孆孇孋孌孎孫學孻孼孾孿宂宮寀寃寑寠寢實寧審寫寬寳寵寶尅將專尋對導尒尙尟尠尷屆屍屓屛屜屢層屨屩屬屭岅岡峝峯峴島峽崍崑崗崙崢崬嵐嵗嵼嵽嵾嶁嶃嶄嶇嶈嶔嶗嶘嶠嶢嶧嶨嶮嶸嶹嶺嶼嶽巊巋巒巔巖巗巘巠巰巵巹帀帋帥師帬帳帶幀幃幇幑幓幗幘幙幚幝幟幣幩幫幬幹幾庫庻庽廁廂廄廈廎廐廕廚廝廞廟廠廡廢廣廧廩廬廳廵廹廻弒弔弳張強彃彄彆彈彌彎彔彙彞彠彥彫彲彿徃後徑從徠徧復徵徹徿怱怳恆恠恡恥悅悞悤悵悶悽惏惡惥惱惲惷惻愛愜愨愴愷愻愽愾慄態慍慘慙慚慟慣慤慪慫慮慳慴慶慺慼慽慾憂憇憊憍憐憑憒憖憚憢憤憫憮憲憶憸憹懀懇應懌懍懎懞懟懣懤懧懨懲懶懷懸懺懼懾戀戇戔戞戧戩戰戱戲戶戹扞抝拋拚挩挱挵挾捄捨捫捱捲掃掄掆掗掙掚掛採掽揀揑揚換揫揮揯揷揹搆搇搉損搖搗搤搥搨搯搵搶搾摃摋摐摑摜摟摯摳摶摺摻撈撊撏撐撓撝撟撡撣撥撦撧撫撲撳撻撾撿擁擄擇擊擋擓擔擕據擟擠擣擥擧擫擬擯擰擱擲擴擷擺擻擼擽擾攄攆攋攏攔攖攙攛攜攝攢攣攤攩攪攬攷敂敍敎敓敗敘敵數敺斂斃斅斆斕斬斷斸於旂旣旤旹旾昇昬時晉晛晝暈暉暐暘暢暫暱曄曆曇曉曊曏曖曠曡曥曨曬書會朞朢朥朧朮朶東杴枱枴柵柺査栁栞栢栰桒桮桱桺桿梔梖梘梜條梟梲棄棊棖棗棟棡棧棲棶椏椗椲椶椷椾楇楊楓楥楨業極榘榦榪榮榲榿構槍槓槕槤槧槨槫槮槳槶槼樁樂樅樑樓標樞樠樢樣樤樧樫樳樸樹樺樿橈橋橜機橢橫橯檁檉檔檜檟檢檣檭檮檯檳檵檸檻櫃櫅櫈櫍櫓櫚櫛櫝櫞櫟櫠櫥櫧櫨櫪櫫櫬櫱櫳櫸櫻欄欅欇權欍欏欐欑欒欓欖欘欝欞欵欽歎歐歛歟歡歲歴歷歸歿殀殘殞殢殤殨殫殭殮殯殰殲殺殻殼毀毆毊毧毬毿氂氈氊氌氣氫氬氭氳氷氾汎汙汚決沒沖況泝洩洶浹浿涇涖涗涼淒淚淛淥淨淩淪淵淶淺渖渙減渢渦測渾湊湋湞湧湯湼溈準溝溡溫溮溳溼滄滅滌滎滙滛滬滯滲滷滸滻滾滿漁漊漍漚漢漣漬漲漵漸漿潁潄潑潔潕潙潚潛潣潤潯潰潷潿澀澁澅澆澇澐澗澠澤澦澩澫澬澮澱澾濁濃濄濆濇濕濘濚濛濜濟濤濧濫濰濱濶濺濼濾濿瀂瀃瀅瀆瀇瀉瀋瀏瀕瀘瀝瀟瀠瀦瀧瀨瀰瀲瀾灃灄灋灍灑灒灕灘灙灝灠灡灣灤灧灩災為烏烖烴無煇煉煑煒煗煙煢煥煩煬煱熂熅熈熉熌熒熓熗熚熡熰熱熲熾燀燁燄燈燉燒燖燙燜營燦燬燭燴燶燻燼燾爃爄爇爍爐爖爗爛爥爧爭爲爺爾牀牆牋牎牐牓牕牘牠牴牽犖犛犞犢犧狀狥狹狽猂猌猙猨猶猻獁獃獄獅獊獎獘獧獨獩獪獫獮獰獱獲獵獷獸獺獻獼玀玁玅珼現琖琱琺琿瑇瑋瑒瑣瑤瑩瑪瑯瑲瑻瑽璉璊璕璗璝璡璢璣璦璫璯環璵璸璼璽璾璿瓄瓅瓊瓏瓔瓕瓚瓛甌甎甕甖甞產産甦甯畂畆畝畢畧畫畮異畱畵當畼疇疊疎疘疿痐痙痠痮痲痺痾瘂瘉瘋瘍瘓瘖瘞瘡瘧瘮瘱瘲瘺瘻療癄癅癆癇癈癉癐癒癘癟癡癢癤癥癧癩癬癭癮癰癱癲發皁皐皚皜皟皰皷皸皺盃盇盌盜盞盡監盤盧盨盪眎眝眞眡眥眾睍睏睜睞睠睪瞇瞖瞘瞜瞞瞤瞭瞶瞼矁矇矉矑矓矙矚矯矽砲硃硜硤硨硯碕碙碩碪碭碸確碼碽磑磚磟磠磣磧磯磽磾礄礆礎礐礒礙礦礪礫礬礮礱祕祘祿禍禎禕禡禦禪禮禰禱禿秈秊秌秖稅稈稉稏稜稟稬稭種稱稾穀穇穌積穎穠穡穢穤穨穩穫穭穽窓窩窪窮窯窰窵窶窺窻竄竅竇竈竊竚竝竢竪竱競筆筍筞筧筩筯筴箇箋箏箒箠節範築篋篔篘篛篠篢篤篩篳篸簀簂簍簑簒簞簡簢簣簫簮簷簹簽簾籃籅籋籌籐籔籙籛籜籟籠籤籩籪籬籮籲粃粧粵糉糝糞糧糰糲糴糶糹糺糾紀紂紃約紅紆紇紈紉紋納紐紓純紕紖紗紘紙級紛紜紝紞紟紡紥紬紮細紱紲紳紵紹紺紼紿絀絁終絃組絅絆絍絎絏結絕絙絛絝絞絡絢絥給絧絨絪絰統絲絳絶絹絺綀綁綃綄綆綇綈綉綋綌綎綏綐綑經綖綜綝綞綟綠綡綢綣綧綪綫綬維綯綰綱網綳綴綵綸綹綺綻綽綾綿緄緇緊緋緍緐緑緒緓緔緗緘緙線緜緝緞緟締緡緣緤緥緦編緩緬緮緯緰緱緲練緶緷緸緹緻緼縈縉縊縋縍縎縐縑縕縗縛縝縞縟縣縧縫縬縭縮縯縰縱縲縳縴縵縶縷縸縹縺總績繂繃繅繆繈繏繐繒繓織繕繖繙繚繞繟繡繢繦繨繩繪繫繬繭繮繯繰繳繶繷繸繹繻繼繽繾繿纁纆纇纈纊續纍纏纓纔纕纖纗纘纚纜缐缽罃罇罈罋罌罎罰罵罷罸羅羆羈羋羗羢羣羥羨義羵羶翄習翫翬翶翹翽耡耬耮聖聞聯聰聲聳聵聶職聹聻聽聾肅肎肐肧胷脃脅脇脈脗脛脣脥脩脫脹腁腎腖腡腦腪腫腳腸膃膓膕膚膞膠膢膩膹膽膾膿臈臉臋臍臏臕臗臘臙臚臝臟臠臢臥臨臯臺與興舉舊舖舘舩艙艢艣艤艦艪艫艱艷芲芻茘茲荊荳莊莖莢莧菕菫華菴菸萇萊萬萲萴萵葉葒葝葠葤葦葯葷蒍蒐蒓蒔蒕蒞蒭蒼蓀蓆蓋蓡蓧蓮蓯蓴蓽蔄蔔蔕蔘蔞蔣蔥蔦蔭蔯蔿蕁蕆蕎蕒蕓蕕蕘蕚蕝蕢蕩蕪蕭蕳蕷蕽蕿薀薆薈薊薌薑薔薘薟薦薩薳薴薵薹薺藍藎藝藥藪藭藴藶藷藹藺藼蘀蘄蘆蘇蘊蘋蘐蘓蘚蘞蘟蘢蘤蘭蘺蘿虆虉處虛虜號虧虯蚘蛕蛺蛻蜆蜋蜖蜨蝀蝕蝟蝦蝨蝯蝱蝸螄螎螞螡螢螮螻螿蟁蟂蟄蟇蟈蟎蟘蟜蟣蟬蟯蟲蟳蟶蟻蠀蠁蠅蠆蠍蠏蠐蠑蠒蠔蠙蠟蠣蠦蠨蠭蠱蠶蠻蠾衂衆衇衊術衕衚衛衝衞衺袞袟袵裊裌裏補裝裠裡製複褌褘褭褲褳褸褻襀襃襇襉襍襏襓襖襗襘襝襠襤襪襬襯襰襲襴襵覇覈覊見覎規覓覔視覘覛覡覥覦覩親覬覯覲覷覹覺覼覽覿觀觝觴觶觸訁訂訃計訊訌討訏訐訑訒訓訕訖託記訛訜訝訞訟訢訣訥訨訩訪設許訴訶診註証詀詁詆詊詎詐詑詒詓詔評詖詗詘詛詝詞詠詡詢詣試詩詪詫詬詭詮詰話該詳詵詶詷詼詿誂誄誅誆誇誋誌認誑誒誕誖誘誚語誠誡誣誤誥誦誨說誫説誰課誳誴誶誷誹誺誼誾調諂諄談諉請諍諏諑諒諓論諗諛諜諝諞諟諡諢諣諤諥諦諧諫諭諮諯諰諱諲諳諴諶諷諸諺諼諾謀謁謂謄謅謆謉謊謌謎謏謐謔謖謗謙謚講謝謠謡謨謫謬謭謯謱謳謸謹謾譁譂譅譆證譊譌譎譏譑譓譔譖識譙譚譜譞譟譨譫譭譯議譴護譸譼譽譾讀讁讅變讋讌讎讐讒讓讕讖讚讜讞讬谘豈豎豐豓豔豬豵豶貍貓貗貙貛貝貞貟負財貢貧貨販貪貫責貯貰貲貳貴貶買貸貺費貼貽貿賀賁賂賃賄賅資賈賉賊賑賒賓賕賙賚賛賜賝賞賟賠賡賢賣賤賦賧質賫賬賭賰賴賵賷賺賻購賽賾贃贄贅贇贈贉贊贋贍贏贐贑贓贔贖贗贚贛贜赬趂趕趙趨趲跡跥踁踐踫踰踴蹌蹏蹔蹕蹟蹠蹣蹤蹧蹳蹵蹺蹻躂躉躊躋躍躎躑躒躓躕躘躚躝躡躥躦躪躭躳躶軀軉車軋軌軍軏軑軒軔軕軗軛軜軝軟軤軨軫軬軲軷軸軹軺軻軼軾軿較輄輅輇輈載輊輋輒輓輔輕輖輗輙輛輜輝輞輟輢輥輦輨輩輪輬輭輮輯輳輶輷輸輻輼輾輿轀轂轄轅轆轇轉轊轍轎轐轔轗轟轠轡轢轣轤辠辢辤辦辭辮辯農辳迴迻逈逕這連逥逩逬週進遉遊運過達違遙遜遞遠遡適遯遱遲遶遷選遺遼邁還邇邊邏邐郟郵鄆鄉鄒鄔鄖鄟鄧鄩鄭鄰鄲鄳鄴鄶鄺酇酈酖酧醃醆醕醖醜醞醟醣醫醬醯醱醲醶醻醼釀釁釃釅釋釐釒釓釔釕釗釘釙釚針釟釣釤釦釧釨釩釬釲釳釴釵釷釹釺釾釿鈀鈁鈃鈄鈅鈆鈇鈈鈉鈋鈍鈎鈐鈑鈒鈔鈕鈖鈗鈛鈞鈠鈡鈣鈥鈦鈧鈮鈯鈰鈲鈳鈴鈷鈸鈹鈺鈽鈾鈿鉀鉁鉄鉅鉆鉈鉉鉊鉋鉍鉑鉔鉕鉗鉚鉛鉝鉞鉠鉢鉤鉥鉦鉧鉨鉬鉭鉮鉲鉳鉶鉷鉸鉺鉻鉽鉾鉿銀銁銂銃銅銈銊銍銏銑銓銖銘銚銛銜銠銣銥銦銨銩銪銫銬銱銲銳銶銷銹銻銼鋁鋂鋃鋅鋇鋉鋌鋏鋐鋒鋗鋙鋝鋟鋠鋣鋤鋥鋦鋨鋩鋪鋭鋮鋯鋰鋱鋶鋸鋹鋼錀錁錂錄錆錇錈錏錐錒錕錘錙錚錛錜錝錞錟錠錡錢錤錥錦錨錩錫錮錯録錳錶錸錼錽鍀鍁鍃鍄鍅鍆鍇鍈鍉鍊鍋鍍鍒鍔鍘鍚鍛鍠鍤鍥鍩鍫鍬鍭鍮鍰鍳鍵鍶鍺鍼鍾鎂鎄鎇鎈鎊鎌鎍鎓鎔鎖鎗鎘鎙鎚鎛鎝鎞鎡鎢鎣鎦鎧鎩鎪鎬鎭鎮鎯鎰鎲鎳鎵鎶鎷鎸鎻鎿鏃鏆鏇鏈鏉鏌鏍鏏鏐鏑鏗鏘鏚鏜鏝鏞鏟鏡鏢鏤鏥鏦鏨鏰鏵鏷鏹鏺鏻鏽鏾鐃鐄鐇鐈鐋鐍鐎鐏鐐鐒鐓鐔鐘鐙鐝鐠鐥鐦鐧鐨鐩鐪鐫鐮鐯鐲鐳鐵鐶鐸鐺鐼鐽鐿鑀鑄鑈鑉鑊鑌鑑鑒鑔鑕鑚鑛鑞鑠鑣鑤鑥鑪鑭鑰鑱鑲鑴鑵鑷鑹鑼鑽鑾鑿钁钂钜锺镟長門閂閃閆閈閉開閌閍閎閏閐閑閒間閔閗閘閙閝閞閡閣閤閥閧閨閩閫閬閭閱閲閵閶閹閻閼閽閾閿闃闆闇闈闉闊闋闌闍闐闑闒闓闔闕闖闚關闞闠闡闢闤闥阨阬陗陘陜陝陞陣陰陳陸陻陽陿隂隄隉隊階隑隕隖際隣隤隨險隮隯隱隴隷隸隻雋雖雙雛雜雞離難雲電霑霢霣霧霼霽靂靄靆靈靉靚靜靝靦靧靨靭靱鞀鞏鞝鞦鞵鞽鞾韁韃韆韈韉韋韌韍韓韙韚韛韜韝韞韠韤韮韻響頁頂頃項順頇須頊頌頍頎頏預頑頒頓頔頗領頜頟頠頡頤頦頫頭頮頰頲頴頵頷頸頹頻頼頽顂顃顅顆顇顋題額顎顏顒顓顔顗願顙顛類顢顣顥顦顧顫顬顯顰顱顳顴風颭颮颯颰颱颳颶颷颸颺颻颼颾飀飃飄飆飈飋飛飜飠飢飣飤飥飦飩飪飫飭飯飱飲飴飵飶飼飽飾飿餁餃餄餅餈餉養餌餎餏餑餒餓餔餕餖餗餘餚餛餜餞餡餦餧館餪餫餬餭餱餳餵餶餷餸餹餺餻餼餽餾餿饁饃饅饈饉饊饋饌饍饑饒饗饘饜饝饞饟饠饢馀馬馭馮馯馱馳馴馹馼駁駃駈駉駊駎駐駑駒駓駔駕駘駙駚駛駝駞駟駡駢駤駧駩駪駫駭駰駱駶駸駻駼駿騁騂騃騄騅騉騊騌騍騎騏騐騑騔騖騙騚騜騝騞騟騠騣騤騧騪騫騭騮騰騱騴騵騶騷騸騻騼騾驀驁驂驃驄驅驊驋驌驍驎驏驓驕驗驘驙驚驛驟驢驤驥驦驨驪驫骯骽骾髈髏髒體髕髖髥髮鬀鬆鬉鬍鬖鬚鬠鬢鬥鬦鬧鬨鬩鬪鬮鬰鬱鬹魎魘魚魛魟魢魥魦魨魯魴魵魷魺魽鮀鮁鮃鮄鮅鮆鮈鮊鮋鮍鮎鮐鮑鮒鮓鮚鮜鮝鮞鮟鮠鮡鮣鮤鮦鮪鮫鮭鮮鮯鮰鮳鮵鮶鮸鮺鮿鯀鯁鯄鯆鯇鯉鯊鯒鯔鯕鯖鯗鯛鯝鯞鯡鯢鯤鯧鯨鯪鯫鯬鯰鯱鯴鯶鯷鯻鯽鯾鯿鰁鰂鰃鰆鰈鰉鰊鰋鰌鰍鰏鰐鰑鰒鰓鰕鰛鰜鰟鰠鰣鰤鰥鰦鰧鰨鰩鰫鰭鰮鰱鰲鰳鰵鰶鰷鰹鰺鰻鰼鰽鰾鱀鱂鱄鱅鱆鱇鱈鱉鱊鱒鱔鱖鱗鱘鱚鱝鱟鱠鱢鱣鱤鱧鱨鱭鱮鱯鱲鱷鱸鱺鳥鳧鳩鳬鳲鳳鳴鳶鳷鳼鳽鳾鴀鴃鴅鴆鴇鴈鴉鴐鴒鴔鴕鴗鴛鴜鴝鴞鴟鴣鴥鴦鴨鴮鴯鴰鴲鴳鴴鴷鴻鴽鴿鵁鵂鵃鵊鵏鵐鵑鵒鵓鵚鵜鵝鵞鵟鵠鵡鵧鵩鵪鵫鵬鵮鵯鵰鵲鵶鵷鵾鶄鶇鶉鶊鶌鶒鶓鶖鶗鶘鶚鶠鶡鶥鶦鶩鶪鶬鶭鶯鶰鶱鶲鶴鶹鶺鶻鶼鶿鷀鷁鷂鷄鷅鷈鷉鷊鷐鷓鷔鷖鷗鷙鷚鷟鷣鷤鷥鷦鷨鷩鷫鷭鷯鷰鷲鷳鷴鷷鷸鷹鷺鷽鷿鸂鸇鸊鸋鸌鸎鸏鸑鸕鸗鸘鸚鸛鸝鸞鹵鹹鹺鹻鹼鹽麗麥麨麩麪麫麬麯麲麳麴麵麷麹麺麼麽黃黌點黨黲黴黶黷黽黿鼂鼃鼇鼈鼉鼕鼴齊齋齎齏齒齔齕齗齘齙齜齟齠齡齣齦齧齩齪齬齭齮齯齰齲齴齶齷齼齾龍龎龐龑龓龔龕龜龭龯鿁鿐鿓';
const T2S_SIMP = '𫝈㑔㑇㐹𠉂罔寇𪠟刾𪟎却厨参以𪠵𠵾𪡛𠰱𪢌𫬐㘎坳𫝦㚯㛣𫝧𡞋𡞱𡝠宿冥𪨊𪩇岛㟆𫵷以帆帽𪪑廉𢋈恩惬㤘𢛯𢗓𪫷捷晃𪮃据𪮋携㨫携㧐擜𪯋散敦暖叠𣘐橹𣗙饮法深𣳆𪷍𫞛𤆢𤈷𤎺𫞣𤠋𪺻𪼋碗留𪽮𤻊瘪𤽯𥁢𥅴𥇢䀥𥎝鿎𫀨𫀬𫁂筲𫁲𥬀𫂈𥮜𫁷糊𥺅䌶𫄚𫄜𫄞䌺䌻𫄩䌿䌾𫄮𦈓𦈖𦈘𦈜𦈟𦈞𦈠𦈙𫅅䍠𦍠𫅭䎬𬜯𫟕𦰴𫟑𫊪蜂𧉞恤脉卒𫋲䙌𧜭𫌯𫍠词话𫍫䜧𫟢獾𫎧𧹕䞍𧹑𫎪𫎭𫎺𫎳𫎱蹚𫏃𨅛射𫟤𫟥𫟦𨑹𫟺𫠀䦂鿏𬭯𫔋镰𨱖𫔆䥾𨸄䦶䦷𫔵𨷿𨸟𫖅𩏼𩐀𩏿𫖫𫖬𫖱𫖰𫖲𩖗𫖺𫗇𫠈飒𫗊𩙮𩙯𩙧𫗟𩠇𩠈𫗱𫗰驮𩧭𫠊𩧰𩨁𩧿𩨇𫘮𩨏𩧪䯅𩩈魂鲃𫚐𫚏𩾈𫚠𩾊𩾋䲣𫠑䲝鳚𫚜𩾂鳤𪉂鹅𫛬𫛰𫛮𫛺𫛼鹮𫜅𪎈𫜒𪎋𫜔𪑅𫜙衄𫜨𫜳丢卯并乘干干干乱亘斋亚夜廉亡伫布占并来仑侣局俣系𠇹伣侠伡私备伥俩俫仓个倏们幸仿伦㑈睬伟㐽侧侦伪㐷杰伧伞备效家佣偬传伛债伤倾偻仅佥仙动侨仆伪𫢸侥偾雇价仪俊侬亿侩俭侥傤傧俦侪尽偿𠆲优𠋆储俪㑩傩傥俨凶兑兔儿兖兜内两冉册冒胄幂泯净冻𪞝凛凡凯凭别劫劫删劫刭则锉克刹创刬创刚剥剐札剀创铲戮𠛅划札剧刘刽刿剑㓥剂剑㔉效劲敕倦𠡠动务勋胜劳势𪟝剿勚劢勋励劝匀炕匦汇匮奁奁区协恤却即膝厍厕历厌厂厉厣参叁丛咤咿吴呐吕叫咒和呙员𠯟咩呗𪠳唣启吣念忤问喋启啖哑启唡衔㖞唤丧吃乔单哟啼呛啬唝吗呜唢𠮶哔𪡏叹喽呼啯呕啧尝唛嘎哗𪡃唠啸叽𪡞哓嗥呒𪡀啴恶𠯠啖嘘㖊咝𪡋哒哝哕嗳哙喷吨当咛吓哜尝噜啮𪠸咽呖𠰷咙向亸喾严嘤𪢕啭嗫嚣𠱞冁呓啰苏嘱𪢠啮因囱函囵国围园圆图团𪢮附垛坝垭𫭢𪣆采执坚垩垴𪣒埚尧报场块茔垲埘涂冢葬坞埙场尘𫭟堑𪣻垫塔坠𫮃堕坛𪢸坟垯墙垦坛𡒄垱埙压𡋤垒圹垆坛坏垄垅坜𪤚坝塆壮壶婿壸寿卯够梦伙夹奂奥奁夺奖奋姹妆妒你侄姊姗妊奸侄妍𫰛娱娄𫝫姻妇淫娅𫝨妇娲妫㛀媪妈愧袅妪嫩妩娴娴婳妫媭𫝬娆婵娇嫱袅嫒𪥰嬷𫝩嫔奶婴婶𪥿懒娘𫝮𫝭𪥫㛤娈𡠟孙学𡥧孽𪧀孪冗宫采冤寝𪧘寝实宁审写宽宝宠宝克将专寻对导尔尚鲜鲜尴届尸屃屏屉屡层屦𪨗属屃坂冈峒峰岘岛峡崃昆岗仑峥岽岚岁𡶴𫶇㟥嵝崭崭岖𡺃嵚崂𡺄峤峣峄峃崄嵘𫝵岭屿岳𪩎岿峦巅岩𪨷𪩘𢀖巯卮卺匝纸帅师裙帐带帧帏帮徽㡎帼帻幕帮𪩷帜币𪩸帮帱干几库庶寓厕厢厩厦庼厩荫厨厮𫷷庙厂庑废广𪪞廪庐厅巡迫回弑吊弪张强𪪼𫸩别弹弥弯录汇彝彟彦雕彨佛往后径从徕遍复征彻𪫌匆恍恒怪吝耻悦悮匆怅闷凄婪恶恿恼恽蠢恻爱惬悫怆恺𢙏博忾栗态愠惨惭惭恸惯悫怄怂虑悭慑庆㥪戚戚欲忧憩惫㤭怜凭愦慭惮𢙒愤悯怃宪忆𪫺𢙐𢙓恳应怿懔𢠁蒙怼懑㤽㤖恹惩懒怀悬忏惧慑恋戆戋戛戗戬战戯戏户厄捍拗抛拼捝挲弄挟救舍扪挨卷扫抡㧏挜挣𪭵挂采碰拣捏扬换揪挥搄插背构揿榷损摇捣扼捶拓掏揾抢榨扛𢫬𪭢掴掼搂挚抠抟折掺捞𪭾挦撑挠㧑挢操掸拨扯𪮖抚扑揿挞挝捡拥掳择击挡㧟担携据𪭧挤捣㧛举𢬍拟摈拧搁掷扩撷摆擞撸㧰扰摅撵𪮶拢拦撄搀撺携摄攒挛摊挡搅揽考叩叙教敚败叙敌数驱敛毙𢽾敩斓斩断𣃁于旗既祸时春升昏时晋𬀪昼晕晖𬀩旸畅暂昵晔历昙晓𪰶向暧旷叠𣆐昽晒书会期望𦛨胧术朵东锨台拐栅拐查柳刊柏筏桑杯𣐕柳杆栀𪱷枧𬂩条枭棁弃棋枨枣栋㭎栈栖梾桠碇㭏棕缄笺𣒌杨枫楦桢业极矩干杩荣榅桤构枪杠桌梿椠椁𣏢椮桨椢椝桩乐枞梁楼标枢𣗊㭤样𣔌榝㭴桪朴树桦椫桡桥橛机椭横𣓿檩柽档桧槚检樯𣘴梼台槟𪲛柠槛柜𪲎凳𬃊橹榈栉椟橼栎𪲮橱槠栌枥橥榇蘖栊榉樱栏榉𪳍权𣐤椤𪲔𪴙栾𣗋榄𣚚郁棂款钦叹欧敛欤欢岁历历归殁夭残殒𣨼殇㱮殚僵殓殡㱩歼杀壳壳毁殴𪵑绒球毵牦毡毡氇气氢氩𣱝氲冰泛泛污污决没冲况溯泄汹浃𬇙泾莅涚凉凄泪浙渌净凌沦渊涞浅沈涣减沨涡测浑凑𣲗浈涌汤涅沩准沟𪶄温浉涢湿沧灭涤荥汇淫沪滞渗卤浒浐滚满渔溇𬇹沤汉涟渍涨溆渐浆颍漱泼洁𣲘沩㴋潜𫞗润浔溃滗涠涩涩𣶩浇涝沄涧渑泽滪泶𬇕𫞚浍淀㳠浊浓㳡𣸣涩湿泞溁蒙浕济涛㳔滥潍滨阔溅泺滤𪵱澛𣽷滢渎㲿泻沈浏濒泸沥潇潆潴泷濑弥潋澜沣滠法𫞝洒𪷽漓滩𣺼灏漤㳕湾滦滟滟灾为乌灾烃无𪸩炼煮炜暖烟茕焕烦炀㶽𪸕煴熙𤈶𤇄荧𤆡炝𤇹𤋏𬉼热颎炽𬊤烨焰灯炖烧𬊈烫焖营灿毁烛烩㶶熏烬焘𫞡𤇃𦶟烁炉𤇭烨烂𪹳𫞠争为爷尔床墙笺窗闸榜窗牍它抵牵荦牦𪺭犊牺状徇狭狈悍𪺽狰猿犹狲犸呆狱狮𪺷奖毙狷独𤞃狯猃狝狞㺍获猎犷兽獭献猕猡𤞤妙𫞥现盏雕珐珲玳玮玚琐瑶莹玛琅玱𪻲𪻐琏𫞩𬍤𬍡𪻺琎瑠玑瑷珰㻅环玙瑸𫞨玺𫞦璇𪻨𬍛琼珑璎𤦀瓒𤩽瓯砖瓮罂尝产产苏宁亩亩亩毕略画亩异留画当𪽈畴叠疏肛痱蛔痉酸𪽪痳痹疴痖愈疯疡痪喑瘗疮疟瘆𪽷疭瘘瘘疗憔瘤痨痫废瘅𤶊愈疠瘪痴痒疖症疬癞癣瘿瘾痈瘫癫发皂皋皑皓𤾀疱鼓皲皱杯盍碗盗盏尽监盘卢𪾔荡视𪾣真视眦众𪾢困睁睐眷睾眯翳眍䁖瞒𥆧了瞆睑瞅蒙𪾸𪾦眬瞰瞩矫硅炮朱硁硖砗砚埼𥐻硕砧砀砜确码䂵硙砖碌硵碜碛矶硗䃅硚硷础𬒈𥐟碍矿砺砾矾𪿫砻秘算禄祸祯祎祃御禅礼祢祷秃籼年秋只税秆粳䅉棱禀糯秸种称稿谷䅟稣积颖秾穑秽糯颓稳获穞阱窗窝洼穷窑窑窎窭窥窗窜窍窦灶窃𥩟并俟竖𫁟竞笔笋策笕筒箸䇲个笺筝帚棰节范筑箧筼𥬠箬筿𬕂笃筛筚𥮾箦𫂆篓蓑篡箪简𫂃篑箫簪檐筜签帘篮𥫣𥬞筹藤䉤箓篯箨籁笼签笾簖篱箩吁秕妆粤粽糁粪粮团粝籴粜纟𫄙纠纪纣𬘓约红纡纥纨纫纹纳纽纾纯纰纼纱纮纸级纷纭纴𬘘𫄛纺扎䌷扎细绂绁绅纻绍绀绋绐绌𫄟终弦组䌹绊𫟃绗绁结绝𫄠绦绔绞络绚𫄢给𫄡绒𬘡绖统丝绛绝绢𫄨𦈌绑绡𬘫绠𦈋绨绣𫟄绤𬘩绥䌼捆经𫄧综𬘭缍𫄫绿𫟅绸绻𬘯𬘬线绶维绹绾纲网绷缀彩纶绺绮绽绰绫绵绲缁紧绯𦈏繁绿绪绬绱缃缄缂线绵缉缎𫟆缔缗缘𫄬褓缌编缓缅𫄭纬𦈕缑缈练缏𦈉𦈑缇致缊萦缙缢缒𫄰𦈔绉缣缊缞缚缜缟缛县绦缝𦈚缡缩𬙂𫄳纵缧䌸纤缦絷缕𫄲缥𦈐总绩𫄴绷缫缪𫄶𦈝𰬸缯𦈛织缮伞翻缭绕𦈎绣缋襁𫄤绳绘系𫄱茧缰缳缲缴𫄷𫄣䍁绎𦈡继缤缱䍀𫄸𬙊颣缬纩续累缠缨才𬙋纤𫄹缵𫄥缆线钵䓨樽坛瓮罂坛罚骂罢罚罗罴羁芈羌绒群羟羡义𫅗膻翅习玩翚翱翘翙锄耧耢圣闻联聪声耸聩聂职聍𫆏听聋肃肯胳胚胸脆胁胁脉吻胫唇𣍰修脱胀胼肾胨脶脑𣍯肿脚肠腽肠腘肤䏝胶𦝼腻𪱥胆脍脓腊脸臀脐膑膘𣎑腊胭胪裸脏脔臜卧临皋台与兴举旧铺馆船舱樯𫇛舣舰橹舻艰艳花刍荔兹荆豆庄茎荚苋𰰨堇华庵烟苌莱万萱荝莴叶荭𫈎参荮苇药荤𫇭搜莼莳蒀莅𫇴苍荪席盖参𦰏莲苁莼荜𬜬卜蒂参蒌蒋葱茑荫𫈟𫇭荨蒇荞荬芸莸荛萼𫈵蒉荡芜萧𫈉蓣𫇽萱蕰𫉁荟蓟芗姜蔷荙莶荐萨䓕苧䓓苔荠蓝荩艺药薮䓖蕴苈𫉄蔼蔺萱萚蕲芦苏蕴苹萱苏藓蔹𦻕茏花兰蓠萝蔂𬟁处虚虏号亏虬蛔蛔蛱蜕蚬螂蛔蝶𬟽蚀猬虾虱猿虻蜗蛳融蚂蚊萤䗖蝼螀蚊𫋇蛰蟆蝈螨𫋌𫊸虮蝉蛲虫𫊻蛏蚁𧏗蚃蝇虿蝎蟹蛴蝾茧蚝𧏖蜡蛎𫊮蟏蜂蛊蚕蛮𧑏衄众脉蔑术同胡卫冲卫邪衮帙衽袅袷里补装裙里制复裈袆袅裤裢褛亵𫌀褒裥裥杂袯𫋹袄𫋷𫋻裣裆褴袜摆衬𧝝袭襕𫌇霸核羁见觃规觅觅视觇𫌪觋觍觎睹亲觊觏觐觑𫌭觉𫌨览觌观抵觞觯触讠订讣计讯讧讨𬣙讦𫍙讱训讪讫托记讹𫍛讶𫍚讼䜣诀讷𫟞讻访设许诉诃诊注证𧮪诂诋𫟟讵诈𫍡诒𫍜诏评诐诇诎诅𬣞词咏诩询诣试诗𬣳诧诟诡诠诘话该详诜酬𫍣诙诖𫍥诔诛诓夸𫍪志认诳诶诞悖诱诮语诚诫诬误诰诵诲说𫍨说谁课𫍮𫟡谇𫍬诽𫍧谊訚调谄谆谈诿请诤诹诼谅𬣡论谂谀谍谞谝𬤊谥诨𫍩谔𫍳谛谐谏谕咨𫍱𫍰讳𬤇谙𫍯谌讽诸谚谖诺谋谒谓誊诌𫍸𫍷谎歌谜𫍲谧谑谡谤谦谥讲谢谣谣谟谪谬谫𫍹𫍴讴𫍵谨谩哗𫟠𰶎𫍻证𫍢讹谲讥𫍤𬤝撰谮识谯谭谱𫍽噪𫍦谵毁译议谴护诪䛓誉谫读谪谉变詟䜩雠雠谗让谰谶赞谠谳托咨岂竖丰艳艳猪𫎆豮狸猫𫎌䝙獾贝贞贠负财贡贫货贩贪贯责贮贳赀贰贵贬买贷贶费贴贻贸贺贲赂赁贿赅资贾恤贼赈赊宾赇赒赉赞赐𫎩赏𧹖赔赓贤卖贱赋赕质赍账赌䞐赖赗赍赚赙购赛赜𧹗贽赘赟赠𫎫赞赝赡赢赆𫎬赃赑赎赝𫎦赣赃赪趁赶赵趋趱迹跺胫践碰逾踊跄蹄𫏐跸迹跖蹒踪糟𫏆蹴跷𫏋跶趸踌跻跃䟢踯跞踬蹰𨀁跹𨅬蹑蹿躜躏耽躬裸躯𨉗车轧轨军𫐄轪轩轫𫐅𨐅轭𫐇𬨂软轷𫐉轸𫐊轱𫐈轴轵轺轲轶轼𫐌较𨐈辂辁辀载轾𪨶辄挽辅轻𫐏𫐐辄辆辎辉辋辍𫐎辊辇𫐑辈轮辌软𫐓辑辏𬨎𫐒输辐辒辗舆辒毂辖辕辘𫐖转𫐕辙轿𫐗辚𫐘轰𫐙辔轹𫐆轳罪辣辞办辞辫辩农农回移迥迳这连回奔迸周进侦游运过达违遥逊递远溯适遁𫐷迟绕迁选遗辽迈还迩边逻逦郏邮郓乡邹邬郧𫑘邓𬩽郑邻郸𫑡邺郐邝酂郦鸩酬腌盏醇酝丑酝蒏糖医酱酰酦𬪩𫑷酬宴酿衅酾酽释厘钅钆钇钌钊钉钋𫟲针𫓥钓钐扣钏𫓦钒焊𫟳𨰿𬬩钗钍钕钎䥺𬬱钯钫钘钭钥𫓪𫓧钚钠𨱂钝钩钤钣钑钞钮𫟴𫟵𫓨钧𨱁钟钙钬钛钪铌𨱄铈𨱃钶铃钴钹铍钰钚铀钿钾𨱅铁巨钻铊铉𬬿铇铋铂𫓬钷钳铆铅𫟷钺𫓭钵钩𬬸钲𬭁鿭钼钽𬬹锎锫铏𫟹铰铒铬𫟸𫓴铪银𫓲𫟻铳铜𫓯𫓰铚𫟶铣铨铢铭铫铦衔铑铷铱铟铵铥铕铯铐铞焊锐𨱇销锈锑锉铝镅锒锌钡𨱈铤铗𬭎锋𫓶铻锊锓𫓵铘锄锃锔锇铓铺锐铖锆锂铽锍锯𬬮钢𬬭锞𨱋录锖锫锩铔锥锕锟锤锱铮锛𫓻𫓽𬭚锬锭锜钱𫓹𫓾锦锚锠锡锢错录锰表铼镎𫓸锝锨锪𨱉钫钔锴锳𫔂炼锅镀𫔄锷铡钖锻锽锸锲锘锹锹𬭤𨱎锾鉴键锶锗针钟镁锿镅𫟿镑镰𫔅𬭩镕锁枪镉𫔈锤镈锝𫔇镃钨蓥镏铠铩锼镐镇镇𨱍镒镋镍镓鿔𨰾镌锁镎镞𨱌旋链𨱒镆镙𬭬镠镝铿锵𬭭镗镘镛铲镜镖镂𫔊𫓩錾镚铧镤镪䥽𬭸锈𫔌铙𨱑𫔍𫓱铴𫔎𨱓𨱔镣铹镦镡钟镫镢镨䦅锎锏镄𬭼𫓺镌镰䦃镯镭铁镮铎铛𫔁𫟼镱锿铸鿭𫠁镬镔鉴鉴镲锧钻矿镴铄镳刨镥𬬻镧钥镵镶𫔔罐镊镩锣钻銮凿镢镋巨钟旋长门闩闪闫闬闭开闶𨸂闳闰𨸃闲闲间闵𫔯闸闹𫠂𫔰阂阁合阀哄闺闽阃阆闾阅阅𫔴阊阉阎阏阍阈阌阒板暗闱𬮱阔阕阑阇阗𫔶阘闿阖阙闯窥关阚阓阐辟阛闼厄坑峭陉陕陕升阵阴陈陆堙阳狭阴堤陧队阶𬮿陨坞际邻𬯎随险𬯀陦隐陇隶隶只隽虽双雏杂鸡离难云电沾霡𫕥雾𪵣霁雳霭叇灵叆靓静靔腼𫖃靥韧韧鼗巩绱秋鞋鞒𫖇缰鞑千袜鞯韦韧韨韩韪𫠅𫖔韬鞲韫𫖒袜韭韵响页顶顷项顺顸须顼颂𫠆颀颃预顽颁顿𬱖颇领颌额𬱟颉颐颏𫖯头颒颊颋颕𫖳颔颈颓频赖颓𩓋𩖖𫖶颗悴腮题额颚颜颙颛颜𫖮愿颡颠类颟𫖹颢憔顾颤颥显颦颅颞颧风飐飑飒𩙥台刮飓𩙪飔飏飖飕𩙫飗飘飘飙飚𫗋飞翻饣饥饤饲饦𫗞饨饪饫饬饭飧饮饴𫗢𫗣饲饱饰饳饪饺饸饼糍饷养饵饹饻饽馁饿𫗦馂饾𫗧余肴馄馃饯馅𫗠𫗪馆𫗬𫗥糊𫗮糇饧喂馉馇𩠌糖馎糕饩馈馏馊馌馍馒馐馑馓馈馔膳饥饶飨𫗴餍馍馋𫗵𫗩馕余马驭冯𫘛驮驰驯驲𫘜驳𫘝驱𬳶𫘟𩧨驻驽驹𬳵驵驾骀驸𩧫驶驼𫘞驷骂骈𫘠𩧲𩧴𬳽𫘡骇骃骆𩧺骎𫘣𬳿骏骋骍𫘤𫘧骓𫘥𫘦骔骒骑骐验𬴂𩨀骛骗𩨊𫘩𩨃𬴃𩨈𫘨鬃骙䯄𩨄骞骘骝腾𫘬𫘫𫘪驺骚骟𫘭𫠋骡蓦骜骖骠骢驱骅𩧯骕骁𬴊骣𫘯骄验骡𫘰惊驿骤驴骧骥骦𫘱骊骉肮腿鲠膀髅脏体髌髋髯发剃松鬃胡𩭹须𫘽鬓斗斗闹哄阋斗阄郁郁鬶魉魇鱼鱽𫚉鱾𩽹𫚌鲀鲁鲂𫚍鱿鲄𫠐𬶍鲅鲆𫚒𫚑𫚖𬶋鲌鲉鲏鲇鲐鲍鲋鲊鲒鲘鲞鲕𩽾𬶏𬶐䲟𫚓鲖鲔鲛鲑鲜𫚗𫚔鲓𫚛鲪𩾃鲝𫚚鲧鲠𩾁𫚙鲩鲤鲨鲬鲻鲯鲭鲞鲷鲴𫚡鲱鲵鲲鲳鲸鲮鲰𫚞鲶𩾇鲺𩽼鳀𬶟鲫𫚣鳊鳈鲗鳂䲠鲽鳇𬶠𫚢䲡鳅鲾鳄𫚊鳆鳃𫚥鳁鳒鳑鳋鲥𫚕鳏𫚤䲢鳎鳐𫚦鳍鳁鲢鳌鳓鳘𬶭鲦鲣鲹鳗鳛𫚧鳔𬶨鳉𫚋鳙𫠒𩾌鳕鳖𫚪鳟鳝鳜鳞鲟𬶮鲼鲎鲙𫚫鳣鳡鳢鲿鲚𫚈鳠𫚭鳄鲈鲡鸟凫鸠凫鸤凤鸣鸢𫛛𪉃𫛚䴓𫛜𫛞𫛝鸩鸨雁鸦𫛤鸰𫛡鸵𫁡鸳𪉈鸲鸮鸱鸪𫛣鸯鸭𫛦鸸鸹𪉆𫛩鸻䴕鸿𫛪鸽䴔鸺鸼𫛥𬷕鹀鹃鹆鹁𪉍鹈鹅鹅𫛭鹄鹉𫛨𫛳鹌𫛱鹏鹐鹎雕鹊鸦鹓鹍䴖鸫鹑鹒𫛵𫛶鹋鹙𫛸鹕鹗𬸘鹖鹛𫛷鹜䴗鸧𫛯莺𫛫𬸣鹟鹤鹠鹡鹘鹣鹚鹚鹢鹞鸡𫛽䴘䴘鹝𫜀鹧𪉑鹥鸥鸷鹨𬸦𫜃𫛴鸶鹪𪉊𫜁鹔𬸪鹩燕鹫鹇鹇𫜄鹬鹰鹭鸴𬸯㶉鹯䴙𫛢鹱莺鹲𬸚鸬𫛟鹴鹦鹳鹂鸾卤咸鹾碱碱盐丽麦𪎊麸面面𤿲曲𪎉𪎌曲面𫜑曲面么么黄黉点党黪霉黡黩黾鼋鼌蛙鳌鳖鼍冬鼹齐斋赍齑齿龀龁龂𬹼龅龇龃龆龄出龈啮𫜪龊龉𫜭𬺈𫠜𫜬龋𫜮腭龌𬺓𫜰龙厐庞䶮𫜲龚龛龟𩨎𨱆䜤䲤鿒';
let _t2sMap = null;
function toSimp(s) {
  const str = String(s ?? '');
  if (!str) return '';
  if (!_t2sMap) {
    _t2sMap = new Map();
    /* 用 Array.from 按码点对齐：部分生僻简化字在 BMP 之外（JS 里是代理对），
     * 直接按 UTF-16 下标会整表错位。 */
    const trad = Array.from(T2S_TRAD), simp = Array.from(T2S_SIMP);
    for (let i = 0; i < trad.length; i++) _t2sMap.set(trad[i], simp[i]);
  }
  let out = '';
  for (const ch of str) out += (_t2sMap.get(ch) || ch);
  return out;
}
/* 简 → 繁 反查：把自动生成规则里的每个字扩成「简/繁」等价字符集（含一简对多繁） */
let _s2tMap = null;
function toTradVariants(ch) {
  if (!_s2tMap) {
    _s2tMap = new Map();
    toSimp('');   /* 初始化 _t2sMap */
    for (const [trad, simp] of _t2sMap) {
      if (!_s2tMap.has(simp)) _s2tMap.set(simp, new Set());
      _s2tMap.get(simp).add(trad);
    }
  }
  const simp = toSimp(ch);
  return [...new Set([ch, simp, ...(_s2tMap.get(simp) || [])])];
}
function variantAwarePattern(text) {
  const SEP = '[\\s‧·・．.\\-*]*';
  let out = '', digits = false, needSep = false;
  for (const ch of String(text ?? '')) {
    if (/\d/.test(ch)) {
      if (!digits) { out += (needSep ? SEP : '') + '\\d+'; digits = true; needSep = false; }
      continue;
    }
    digits = false;
    if (/[\s‧·・．.\-*]/.test(ch)) { needSep = true; continue; }
    const vs = toTradVariants(ch);
    out += (needSep ? SEP : '') + (vs.length === 1
      ? ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      : '[' + vs.map(c => c.replace(/[\\\]^-]/g, '\\$&')).join('') + ']');
    needSep = true;   /* 允许发布组在名称任意位置插入标点/空格 */
  }
  return out;
}
/* 名称/中文名称与发布标题比较时，先做繁→简并忽略标点空白差异 */
function normMatchKey(s) {
  return toSimp(String(s ?? ''))
    .replace(/[\s‧·・．.。、，,;；:：\-–—_/\\()（）\[\]【】「」『』〈〉《》~～!！?？'"“”‘’]/g, '')
    .toLowerCase();
}

/* ===== 排除规则（只作用于「未查看」，不影响 torrent 下载） =====
 * 列表页每行「下载」按钮旁新增 ✘：把该条标题转成正则加进排除列表；
 * 转换时把所有连续数字换成 \d+，于是同一部番的 07/08/12 都命中同一条规则；
 * 命中排除、或已经下载过的条目不再算「未查看」，未查看边界会自动后移；
 * 下载流程完全不看排除列表 —— 该下的照旧下。
 * 生效中的规则每命中一次刷新时间，超过 180 天没再命中就整条删掉。
 * ✘ 是开关：对已排除的条目再点一次 → 立刻按「未排除」显示与判定，
 * 同时记下取消时间，满 24 小时后才真正删除这条规则及其记录。 */
const EXCLUDE_KEY = 'acgrip_exclude_rules';
const EXCLUDE_TTL = 90 * _1d;
const EXCLUDE_OFF_TTL = _1d;
let excludeRules = null;
let _excludeSaveTid = null;

/* 标题 → 正则源码：先转义全部正则元字符，再把任意连续数字替换成 \d+ */
function titleToExcludePattern(title) {
  return String(title ?? '')
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\d+/g, '\\d+');
}

function loadExcludes() {
  if (excludeRules) return excludeRules;
  const raw = getValue(EXCLUDE_KEY);
  const list = [];
  if (Array.isArray(raw)) {
    for (const it of raw) {
      const re = String((it && it.re) || '').trim();
      if (!re) continue;
      list.push({ re, ts: Number(it.ts) || 0, hits: Number(it.hits) || 0, offAt: Number(it.offAt) || 0, _re: null });
    }
  }
  excludeRules = list;
  pruneExcludes();
  return excludeRules;
}

/* 编辑面板开着时刷新规则表。force=true 时忽略「正在输入就不重建」的保护，
 * 用于页面上点了 ✘ 之后强制同步（此时输入框已经失焦并提交过了）。 */
function refreshExcludeTableInOverlay(force = false) {
  const ov = _gmEditOverlay;
  if (!ov || !ov.isConnected || ov.style.display === 'none') return;
  if (typeof ov._refreshExcludeTable !== 'function') return;
  try { ov._refreshExcludeTable(force); } catch (e) { console.error('[exclude] refresh table', e); }
}

function saveExcludes() {
  if (_excludeSaveTid) { clearTimeout(_excludeSaveTid); _excludeSaveTid = null; }
  setValue(EXCLUDE_KEY, (excludeRules || []).map(r => ({ re: r.re, ts: r.ts, hits: r.hits, offAt: r.offAt || 0 })));
  /* 编辑面板开着时规则表跟着刷新（新增/取消/重新排除都会走到这里） */
  refreshExcludeTableInOverlay();
}

function scheduleSaveExcludes() {
  if (_excludeSaveTid) return;
  _excludeSaveTid = setTimeout(() => { _excludeSaveTid = null; saveExcludes(); }, 1500);
}

/* 另一标签页/另一份脚本实例改了规则：清缓存、刷新面板表格、重算页面
 * （本实例自己写值时不会触发这个监听，走 saveExcludes 里的同步刷新） */
try {
  GM_addValueChangeListener(EXCLUDE_KEY, () => {
    excludeRules = null;
    refreshExcludeTableInOverlay(true);
    try { onHandleItems(setDisplayHighlight); } catch (e) { console.error('[exclude] sync from other tab', e); }
  });
} catch {}

/* 清理：
 *  - 已取消排除的规则，满 24 小时整条删除（记录一并删掉）；
 *  - 生效中的规则，距上次命中超过 180 天删除。 */
function pruneExcludes() {
  if (!Array.isArray(excludeRules)) return 0;
  const now = Date.now();
  const kept = excludeRules.filter(r => {
    if (r.offAt) return now - r.offAt < EXCLUDE_OFF_TTL;
    return r.ts > 0 && now - r.ts <= EXCLUDE_TTL;
  });
  const removed = excludeRules.length - kept.length;
  if (removed) { excludeRules = kept; saveExcludes(); console.log(`[排除] 已删除 ${removed} 条过期/已取消的规则`); }
  return removed;
}

/* 排除规则中未转义、且不在字符类内的 简/繁/日 自动兼容三者。
 * 采用非捕获组，避免插入捕获组后改变用户正则里已有的 \1 等反向引用编号。
 * 字符类（如 [简繁]）本身已是“任一”语义，保持原样；转义序列也保持原样。 */
function expandExcludeLangChars(reSrc) {
  let out = '';
  let escaped = false;
  let inClass = false;
  for (const ch of String(reSrc ?? '')) {
    if (escaped) { out += ch; escaped = false; continue; }
    if (ch === '\\') { out += ch; escaped = true; continue; }
    if (ch === '[') { inClass = true; out += ch; continue; }
    if (ch === ']') { inClass = false; out += ch; continue; }
    if (!inClass && (ch === '简' || ch === '繁' || ch === '日')) out += '(?:简|繁|日)';
    else out += ch;
  }
  return out;
}
function normExcludeRule(rule) {
  if (rule._re === undefined || rule._re === null) {
    try { rule._re = new RegExp(expandExcludeLangChars(toSimp(rule.re)), 'i'); } catch { rule._re = false; }
  }
  return rule._re;
}

/* 找命中的规则。includeOff=false 时跳过「已取消排除」（offAt）的规则，
 * 所以取消后显示与判定立即按未排除处理，只是记录还留 24 小时。 */
function findExcludeRule(title, includeOff = false) {
  const s = toSimp(title);
  if (!s) return null;
  for (const rule of loadExcludes()) {
    if (!includeOff && rule.offAt) continue;
    const re = normExcludeRule(rule);
    if (!re || !re.test(s)) continue;
    return rule;
  }
  return null;
}

/* 命中判定：touch=true 时刷新该规则的「上次排除时间」与命中次数 */
function matchExcludeRule(title, touch = true) {
  const rule = findExcludeRule(title, false);
  if (!rule) return null;
  if (touch) { rule.ts = Date.now(); rule.hits = (rule.hits || 0) + 1; scheduleSaveExcludes(); }
  return rule;
}

function matchViewed(id) {
  let list = getValue('viewedList', true) ?? [];
  return list.includes(id);
}

/* 取消排除：立即失效（显示/边界都不再生效），记录留到 24 小时后由 pruneExcludes 删除 */
function deactivateExcludeRule(rule) {
  if (!rule) return false;
  rule.offAt = Date.now();
  saveExcludes();
  return true;
}

function updateViewed(id) {
  let list = getValue('viewedList', true) ?? [];
  let toRemove;
  if (id) {
    if (!list.includes(id)) {
      list.push(id);
    } else {
      toRemove = id;
    }
  }
  setValue('viewedList', list.filter(x => x !== toRemove && x > url2num(lastViewed)));
  refreshExcludeTableInOverlay();
}

/* 24 小时内再点一次：恢复为生效 */
function reactivateExcludeRule(rule) {
  if (!rule) return false;
  rule.offAt = 0;
  rule.ts = Date.now();
  saveExcludes();
  return true;
}

function addExcludeRule(title) {
  const re = titleToExcludePattern(title);
  if (!re) return null;
  loadExcludes();
  let rule = excludeRules.find(r => r.re === re);
  if (rule) { rule.ts = Date.now(); rule.offAt = 0; }
  else { rule = { re, ts: Date.now(), hits: 0, offAt: 0, _re: null }; excludeRules.push(rule); }
  saveExcludes();
  return rule;
}

function removeExcludeRule(re) {
  loadExcludes();
  const i = excludeRules.findIndex(r => r.re === re);
  if (i < 0) return false;
  excludeRules.splice(i, 1);
  saveExcludes();
  return true;
}

/* 未查看边界自动后移：从最旧的一条「未查看」开始，只要它已下载过或被排除，
 * 就把边界推到它上面，直到最旧的一条既没下载、也没被排除。返回推进条数。 */
function syncViewedBoundary() {
  if (!IS_ACGRIP_PAGE || lastViewed == null) return 0;
  const cur = url2num(lastViewed);
  if (!Number.isFinite(cur) || cur <= 0) return 0;

  const rows = [];
  for (const tr of getListRows()) {
    const a = getListTitleLink(tr);
    if (!a) continue;
    const href = a.getAttribute('href');
    const n = url2num(href);
    if (!Number.isFinite(n) || n <= 0) continue;
    rows.push({ n, href, title: a.innerHTML.replace(/\s+/g, ' ') });
  }
  if (!rows.length) return 0;
  rows.sort((x, y) => x.n - y.n);   /* 旧 → 新 */

  let boundary = cur, advanced = 0;
  for (const row of rows) {
    if (row.n <= boundary) continue;
    const { found } = matchTitle(row.title);
    if (!isDownloaded(found, row.href) && !matchExcludeRule(row.title) && !matchViewed(row.n)) break;
    boundary = row.n;
    advanced++;
  }
  if (!advanced) return 0;
  const next = idToHref(boundary);
  if (!next) return 0;
  lastViewed = next;
  saveLastData();
  updateViewed();
  updateViewedButton();
  console.log(`[未查看] 边界后移 ${advanced} 条 → ${next}`);
  return advanced;
}

/* 绿色「上次已查看」标识（lastViewed 指向的最新已看条）被站点删除时：
 * 最新列表页（首页 / page=1）上最大的条目 id 都小于它 → 该条必然已不存在，
 * 把标识移到当前最新一条，避免绿行凭空消失。返回是否移动。
 * 只在最新列表页判定：翻页页上 id 小于标识不代表条目被删。 */
function syncDeletedLastMarker() {
  if (!IS_ACGRIP_PAGE || lastViewed == null) return false;
  const lastN = url2num(lastViewed);
  if (!Number.isFinite(lastN) || lastN <= 0) return false;
  let newest, newestN = -Infinity;
  for (const tr of getListRows()) {
    const a = getListTitleLink(tr);
    if (!a) continue;
    const href = a.getAttribute('href');
    const n = url2num(href);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (n > newestN) { newestN = n; newest = href; }
  }
  if (newest === undefined || newestN >= lastN) return false;
  lastViewed = newest;
  saveLastData();
  console.log(`[标识] 上次已查看条目已不存在（最新 id ${newestN} < ${lastN}），绿色标识移至最新一条`);
  return true;
}

function decorateButtons(item, title, href, strongColor = false) {
  if (!item || item.ownerDocument !== document) return;
  const action = getListAction(item);
  if (!action) return;
  action.style.cssText += 'white-space:nowrap;';
  const viewBtn = ensureViewButton(item, action);
  const btn = ensureExcludeButton(item, action);


/* 每行「下载」按钮旁的 ✔ */
function ensureViewButton(item, action) {
  const id = url2num(getListTitleLink(item)?.getAttribute('href'));
  const btn = ensureItemButton(item, action, 'view', '✔', () => updateViewed(id));
  btn.style.color = (matchViewed(id) || url2num(lastViewed) >= id) ? '#999' : 'green';
}

/* 每行「下载」按钮旁的 ✘：排除 / 取消排除 开关 */
function ensureExcludeButton(item, action) {
  const btn = ensureItemButton(item, action, 'exclude', '✘', () => {
    const a = getListTitleLink(item);
    const title = a ? a.innerHTML.replace(/\s+/g, ' ') : '';
    if (!title) return;
    const active = matchExcludeRule(title, false);
    if (active) {
      /* 已排除 → 取消：立刻按未排除显示与判定，记录 24 小时后才删 */
      deactivateExcludeRule(active);
      showToast('已取消排除（24 小时后删除该规则）');
    } else {
      const offRule = findExcludeRule(title, true);   /* 含已取消的规则 */
      if (offRule) {
        reactivateExcludeRule(offRule);
        showToast(`已重新排除：${offRule.re}`);
      } else {
        const rule = addExcludeRule(title);
        if (!rule) return true;
        showToast(`已排除：${rule.re}`);
      }
    }
  });

  const hit = title ? matchExcludeRule(title, false) : null;
  /* 命中生效排除规则的条目一律用排除样式（主题 muted 色 + 变淡），不因未查看边界
   * 越过它而变回默认白字；但状态色（红/紫/浅蓝/浅绿，含「最新一条已看」）优先级更高，
   * 不能被排除样式盖掉；是否已排除看 ✘ 的颜色。 */
  const mark = !!hit && !strongColor;
  item.classList.toggle('acgrip-excluded', mark);
  /* 排除变淡只作用于行内容（标题/发布者/时间等），动作区（.post-actions / td.action）
   * 保持原生明亮 —— 以前整行设 opacity:0.55 会把操作区按钮一并变淡。 */
  item.style.removeProperty('opacity');
  for (const child of item.children) {
    if (child === action) { child.style.removeProperty('opacity'); continue; }
    if (mark) child.style.opacity = '0.55';
    else child.style.removeProperty('opacity');
  }
  if (!btn) return;
  /* ✘ 的颜色表示「可点」而不是「已排除」：
   *   还没排除 → 红色（可以点它排除）；已在排除列表 → 灰色（再点是取消）。
   * 行文字配色只受「未查看区间」与红/紫状态色影响。 */
  btn.style.color = hit ? '#999' : '#e06c75';
  btn.style.borderColor = hit ? '#666' : '#e06c75';
  btn.title = !hit
    ? '把这条加入排除列表（数字自动换成 \\d+）：该条不再算「未查看」，但不影响 torrent 下载'
    : (mark
       ? `已排除：${hit.re}\n点击改为「未排除」（显示与判定立即生效，24 小时后删除该规则）`
       : `已在排除列表，但该条有更高优先级的状态配色（只看 ✘ 判断是否排除）\n${hit.re}\n点击可取消排除`);
}

  function ensureItemButton(item, action, type, context, onclick) {
    if (!item || item.ownerDocument !== document || !action) return null;
    if (!action) return null;
    const classname = `acgrip-${type}-btn`;
    let btn = action.querySelector('.'+classname);
    if (btn) return btn;
    btn = cE('button');
    btn.type = 'button';
    btn.className = classname;
    btn.textContent = context;
    btn.style.cssText = 'padding-bottom:5px;font-size:15px;line-height:1.2;background:transparent;border:0;color:#999;cursor:pointer;vertical-align:middle;';
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (onclick()) return;
      const moved = syncViewedBoundary();
      onHandleItems(setDisplayHighlight);
      if (moved) showToast(`未查看边界后移 ${moved} 条`);
    });
    /* 插入位置：新版 .post-actions 里带一个 .sr-only（读屏用状态区），
     * 要求它留在末尾 —— 按钮插到它前面，并把 .sr-only 挪到最后；
     * 旧版没有 .sr-only，直接追加到末尾。 */
    const srOnly = action.querySelector(':scope > .sr-only');
    if (srOnly) {
      action.insertBefore(btn, srOnly);
      if (srOnly !== action.lastElementChild) action.appendChild(srOnly);
    } else {
      action.appendChild(btn);
    }
    return btn;
  }
}

/* 菜单：查看 / 删除排除规则 */
function manageExcludeRules() {
  const list = loadExcludes();
  if (!list.length) { alert('排除列表为空'); return; }
  const lines = list.map((r, i) => {
    if (r.offAt) {
      const left = Math.max(0, Math.ceil((EXCLUDE_OFF_TTL - (Date.now() - r.offAt)) / _1h));
      return `${i + 1}. ${r.re}\n   已取消排除，${left} 小时后删除该规则`;
    }
    const days = Math.max(0, Math.floor((Date.now() - r.ts) / _1d));
    return `${i + 1}. ${r.re}\n   命中 ${r.hits || 0} 次，上次排除 ${days} 天前`;
  }).join('\n');
  let ans;
  try { ans = prompt(`排除规则（${list.length} 条，生效中：超过 180 天未命中自动删除；已取消：24 小时后删除）：\n\n${lines}\n\n输入要删除的序号（多个用逗号分隔），输入 all 清空，留空取消：`, ''); }
  catch { ans = null; }
  if (ans == null || !ans.trim()) return;
  const v = ans.trim();
  if (/^all$/i.test(v)) {
    if (!confirm('清空全部排除规则？')) return;
    excludeRules = [];
    saveExcludes();
    showToast('已清空排除规则');
  } else {
    const idxs = v.split(/[,\s]+/).map(n => parseInt(n, 10)).filter(n => Number.isFinite(n));
    let n = 0;
    for (const i of idxs) { const r = list[i - 1]; if (r && removeExcludeRule(r.re)) n++; }
    showToast(`已删除 ${n} 条排除规则`);
  }
  onHandleItems(setDisplayHighlight);
}
try { GM_registerMenuCommand('排除规则：查看 / 删除', manageExcludeRules); } catch {}

/* ===== 列表条目（兼容新旧两版 acg.rip 页面） =====
 * 旧版：<tr> 行，标题链接在 .title .title a，操作区 td.action。
 * 新版（2026-12 站点升级）：<article> 卡片，标题链接在 .post-title a（/t/N，排除 /team/N），
 * 操作区 .post-actions（种子的 .torrent 链接与「复制磁链」按钮都在里面），时间仍在 <time datetime>，
 * 但 datetime 由秒级时间戳改成了 ISO 8601 字符串。 */
const LIST_ROW_SELECTOR = 'tr, article';
const LIST_TITLE_SELECTOR = '.title .title a, .post-title a[href*="/t/"]';
const LIST_ACTION_SELECTOR = 'td.action, .post-actions';
function getListRows(doc) { return [...gE(LIST_ROW_SELECTOR, 'all', doc ?? document)]; }
function getListTitleLink(item) { return item ? item.querySelector(LIST_TITLE_SELECTOR) : null; }
function getListAction(item) { return item ? item.querySelector(LIST_ACTION_SELECTOR) : null; }
/* 条目的「发布/首条消息」时间戳（毫秒）。datetime 既可能是秒级时间戳，也可能是 ISO 字符串 */
function parseRowDatetime(timeEl) {
  if (!timeEl) return 0;
  const raw = String(timeEl.getAttribute('datetime') ?? '').trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw) * _1s;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : 0;
}
function getRowDatetimeMs(item) { return parseRowDatetime(item ? item.querySelector('time') : null); }

/* ===== 时间悬浮 ===== */
function setTimeHover() {
  for (const timeObj of gE('time', 'all')) {
    if (gE('.local', timeObj)) continue;
    const dt = parseRowDatetime(timeObj);
    if (!dt) continue;
    timeObj.defaultHTML = timeObj.innerHTML;
    /* 已绑定过（SPA 重画会反复调用 setTimeHover）：只刷新 defaultHTML，避免重复挂监听 */
    if (timeObj._acgripHoverBound) continue;
    const gap = timeObj.innerHTML.match(`(分)|(时)|(天)|(月)|(年)`)?.reverse().findIndex(x => x);
    let opt = JSON.parse(JSON.stringify(timeOpt));
    if (gap >= 3) opt.day = undefined;
    if (gap >= 2) opt.month = undefined;
    if (gap >= 1) opt.year = undefined;
    if (gap === 0) { [opt.hour, opt.minute, opt.second] = [undefined, undefined, undefined]; opt.year = '2-digit'; }
    timeObj.hoverHTML = `<span class="local" style="color:cyan">${new Date(dt).toLocaleString('zh-CN', opt).replaceAll('/', '-')}</span>`;
    timeObj.addEventListener('mouseenter', () => { timeObj.innerHTML = timeObj.hoverHTML; });
    timeObj.addEventListener('mouseleave', () => { timeObj.innerHTML = timeObj.defaultHTML; });
    timeObj._acgripHoverBound = true;
  }
}

/* ===== 页面高亮 ===== */
function setDisplayHighlight({ item, found, href, title, oldestUnviewedHref }) {
  const color = getColor();
  /* 状态色优先于排除样式：红/紫（需要下载 / 已下载待下）、浅蓝（最旧未查看）、
   * 浅绿（最新一条已看 lastViewed）都不能被排除的 muted 灰 / 变淡盖掉。 */
  const strongColor = color === colors.tracking || color === colors.downloaded
    || color === colors.last || color === colors.oldestUnviewed;
  for (const el of [item, ...gE('a', 'all', item)]) {
    /* 动作区（.post-actions 里的种子/磁链/复制等原生控件）不参与行着色：
     * 保持站点原生颜色，不随行状态变灰；清掉之前可能残留的内联 color。 */
    if (el !== item && el.closest && el.closest('.post-actions')) {
      el.style.removeProperty('color');
      continue;
    }
    if (color) el.style.color = color;
    else el.style.removeProperty('color');
  }
  try { decorateButtons(item, title, href, strongColor); } catch (e) { console.error('[exclude] decorate', e); }
  function getColor() {
    switch (true) {
      /* 「未查看」的最旧一条优先标浅蓝：它是继续浏览的起点，不能被番组状态色盖掉 */
      case !!href && href === oldestUnviewedHref: return colors.oldestUnviewed;
      case !!found: return isDownloaded(found, href) ? colors.downloaded : colors.tracking;
      /* 「上次已查看」= 未查看边界 lastViewed 指向的那条（最新一条已看）。
       * 旧写法用 last（最近下载的条 id），自动推进后 last 与 lastViewed 不再同步：
       * last 停在旧值（如 370824），而边界已推进到 370825，绿色就错标在第二条上。
       * 因此绿色统一以 lastViewed 为准；last 只用于「最近下载」等其它用途。 */
      case lastViewed != null && href === lastViewed: return colors.last;
      case isViewed(href): return colors.viewed;
    }
  }
}

/* 最旧的一条「未查看」= 所有 id > lastViewed 里最小的那条 */
function findOldestUnviewedHref(rows) {
  if (lastViewed == null) return undefined;      /* 未标记过：全部视为已查看 */
  const v = url2num(lastViewed);
  if (!Number.isFinite(v) || v < 0) return undefined;
  let best, bestN = Infinity;
  for (const row of (rows || [])) {
    const n = url2num(row && row.href);
    if (!Number.isFinite(n) || n <= v) continue;
    if (n < bestN) { bestN = n; best = row.href; }
  }
  return best;
}

/* ===== 未匹配的手动下载种子：最近 10 条 + 规则添加候选 ===== */
const UNMATCHED_SEED_KEY = 'acgrip_manual_unmatched_seeds';
const UNMATCHED_SEED_MAX = 10;
function loadUnmatchedSeeds() {
  try {
    const raw = getValue(UNMATCHED_SEED_KEY);
    if (!Array.isArray(raw)) return [];
    return raw.filter(s => s && typeof s === 'object').slice(0, UNMATCHED_SEED_MAX);
  } catch { return []; }
}
function saveUnmatchedSeeds(list) {
  setValue(UNMATCHED_SEED_KEY, (Array.isArray(list) ? list : []).slice(0, UNMATCHED_SEED_MAX));
}
function recordUnmatchedSeed(seed) {
  if (!seed || !seed.href) return;
  const list = loadUnmatchedSeeds().filter(s => s.href !== seed.href);
  list.unshift(seed);
  saveUnmatchedSeeds(list);
}
function collectUnmatchedSeedFromItem(item, title, href) {
  if (!item || !title || !href) return null;
  const id = (String(href).match(/\/t\/(\d+)/) || [])[1] || '';
  const dt = getRowDatetimeMs(item);
  const dhhmm = dt ? (timeToDHHMM(dt) || 0) : 0;
  return { id, href, title, datetime: dt || 0, dhhmm, ts: Date.now() };
}
function nameIsDistinct(s) {
  const v = String(s ?? '').trim();
  if (!v) return false;
  const cjk = (v.match(/[\u4e00-\u9fff]/g) || []).length;
  return cjk >= 2 || v.length >= 4;
}
function findUnmatchedCandidateRows(seed) {
  if (!seed || !seed.title) return [];
  const bd = getValue('bangumiData');
  const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : [];
  const title = toSimp(String(seed.title).replace(/\s+/g, ' ').trim());
  const out = [];
  for (const row of rows) {
    if (!row || rowIsEmpty(row)) continue;
    const parsed = parseBGMID(row.BGMID);
    const name = String(effective(row, '名称', parsed) ?? '').trim();
    const cn = String(effective(row, '中文', parsed) ?? '').trim();
    const hit = [name, cn].some(n => nameIsDistinct(n) && title.includes(toSimp(n)));
    if (!hit) continue;
    out.push({ row, name, cn, rule: String(row.规则 ?? '').trim() });
  }
  return out;
}
function seedToRulePattern(title) {
  return '/' + titleToExcludePattern(String(title ?? '').replace(/\s+/g, ' ').trim()) + '/';
}
/* ===== 未匹配种子：规则添加弹窗 ===== */
let _unmatchedDialogCleanup = null;
function closeUnmatchedDialog() {
  try { if (_unmatchedDialogCleanup) _unmatchedDialogCleanup(); } catch {}
  _unmatchedDialogCleanup = null;
}
function makeUnmatchedDialog(titleText, subtitleText) {
  closeUnmatchedDialog();
  const ov = cE('div');
  ov.id = 'acgrip-unmatched-dialog';
  ov.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,0.55);display:flex;align-items:flex-start;justify-content:center;padding:40px 12px;box-sizing:border-box;color:#d4d4d4;font-family:system-ui,sans-serif;font-size:13px;';
  const box = cE('div');
  box.style.cssText = 'width:min(760px,calc(100vw - 24px));max-height:calc(100vh - 80px);overflow:auto;background:#1e1e1e;border:1px solid #4a9eff;border-radius:8px;box-shadow:0 8px 30px rgba(0,0,0,0.65);padding:14px 16px;box-sizing:border-box;';
  const h = cE('div');
  h.textContent = titleText;
  h.style.cssText = 'font-size:15px;font-weight:bold;margin-bottom:8px;color:#fff;';
  const sub = cE('div');
  sub.textContent = subtitleText || '';
  sub.style.cssText = 'color:#9ac;white-space:pre-wrap;word-break:break-all;margin-bottom:10px;';
  box.append(h, sub);
  ov.appendChild(box);
  const esc = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    closeUnmatchedDialog();
  };
  window.addEventListener('keydown', esc, true);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) closeUnmatchedDialog(); });
  _unmatchedDialogCleanup = () => {
    window.removeEventListener('keydown', esc, true);
    if (ov.parentNode) ov.parentNode.removeChild(ov);
    _unmatchedDialogCleanup = null;
  };
  document.body.appendChild(ov);
  return { ov, box };
}
function makeUnmatchedButton(text, onClick, color) {
  const b = cE('button');
  b.type = 'button';
  b.textContent = text;
  b.style.cssText = `background:#2d2d2d;color:${color || '#d4d4d4'};border:1px solid #555;border-radius:4px;padding:3px 10px;cursor:pointer;font-size:13px;`;
  b.addEventListener('click', onClick);
  return b;
}
function findBdRowForOverlayRow(row) {
  const bd = getValue('bangumiData');
  const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : [];
  if (rows.includes(row)) return row;
  const rule = String((row && row.规则) ?? '').trim();
  if (rule) {
    const hit = rows.find(r => String((r && r.规则) ?? '').trim() === rule);
    if (hit) return hit;
  }
  const bgm = String((row && row.BGMID) ?? '').trim();
  const p = parseBGMID(bgm);
  const nm = String(effective(row, '名称', p) ?? '').trim();
  const cn = String(effective(row, '中文', p) ?? '').trim();
  return rows.find(r => {
    if (!r) return false;
    const rp = parseBGMID(r.BGMID);
    const rbgm = String(r.BGMID ?? '').trim();
    return (bgm && rbgm === bgm) ||
      (nm && String(effective(r, '名称', rp) ?? '').trim() === nm) ||
      (cn && String(effective(r, '中文', rp) ?? '').trim() === cn);
  }) || null;
}
function isValidRuleText(text) {
  const s = String(text ?? '').trim();
  if (!s) return false;
  try {
    const src = (s.startsWith('/') && s.endsWith('/') && s.length >= 2) ? s.slice(1, -1) : s;
    new RegExp(src);
    return true;
  } catch { return false; }
}
function applyUnmatchedRule(seed, overlayRow, ruleText, candidates) {
  const rule = String(ruleText ?? '').trim();
  if (!rule || !isValidRuleText(rule)) { showToast('规则不是有效正则'); return false; }
  const target = findBdRowForOverlayRow(overlayRow);
  if (!target) { showToast('未找到对应表格行'); return false; }
  const bd = getValue('bangumiData') ?? { rows: [], delay: { rows: [] } };
  target.规则 = rule;
  if (seed.dhhmm) target.资源 = String(seed.dhhmm);
  const ids = parseDownloadedToList([...(Array.isArray(target.已下载) ? target.已下载 : parseDownloadedToList(target.已下载)), seed.href]);
  target.已下载 = ids;
  const hrefs = ids.map(n => '/t/' + n);
  const m = rule.match(/^\/([\s\S]*)\/$/);
  const keyNoSlash = m ? m[1] : rule, keyWithSlash = m ? rule : '/' + rule + '/';
  downloaded[keyNoSlash] = hrefs.slice();
  downloaded[keyWithSlash] = hrefs.slice();
  setValue('bangumiData', bd);
  loadDatas();
  saveBangumiData();
  syncNextEpisode(rule, seed.title);
  lastDownload = rule; saveLastData();
  onHandleItems(setDisplayHighlight);
  try {
    if (_gmEditOverlay && _gmEditOverlay.isConnected && typeof _gmEditOverlay._refreshUnifiedTable === 'function') {
      _gmEditOverlay._refreshUnifiedTable();
      /* refreshDialogTableDisplay 只补新行；已存在的行需直接同步业务字段。 */
      for (const tr of _gmEditOverlay.querySelectorAll('#unifiedTableHost tbody tr')) {
        if (!tr._row || (tr._row !== overlayRow && findBdRowForOverlayRow(tr._row) !== target)) continue;
        tr._row.规则 = target.规则;
        tr._row.资源 = target.资源;
        tr._row.下集 = target.下集;
        tr._row.已下载 = target.已下载.slice();
        const resInput = tr.querySelector('.u-res'); if (resInput) resInput.value = String(target.资源 ?? '');
        const ruleInput = tr.querySelector('.u-rule'); if (ruleInput) ruleInput.value = String(target.规则 ?? '');
        const nextInput = tr.querySelector('.u-next'); if (nextInput) nextInput.value = pad2Display(target.下集);
        if (typeof tr._updateDerived === 'function') tr._updateDerived();
      }
    }
  } catch {}
  /* 同一弹窗里其它候选卡片可能引用同一个规则输入，提交后不再重复处理。 */
  if (Array.isArray(candidates)) candidates.length = 0;
  showToast(`已添加规则：${rule}`);
  return true;
}
function openUnmatchedRuleDialog(seed, candidates, onDone) {
  if (!seed) return;
  if (!candidates || !candidates.length) { showToast('没有匹配到可添加的条目'); return; }
  const { box } = makeUnmatchedDialog('添加未匹配种子到条目', `种子名称：${seed.title}`);
  const hint = cE('div');
  hint.textContent = '规则默认不生成集数捕获组；如需自动更新下集，请在下方编辑框中手动添加（例如把数字段改成 (\\d+)）。';
  hint.style.cssText = 'color:#ffc000;margin-bottom:10px;line-height:1.5;';
  box.appendChild(hint);
  for (const cand of candidates) {
    const card = cE('div');
    card.style.cssText = 'border:1px solid #3a3a3a;background:#242424;border-radius:6px;padding:8px 10px;margin:8px 0;';
    const info = cE('div');
    info.style.cssText = 'line-height:1.6;margin-bottom:6px;word-break:break-all;';
    info.innerHTML = `原始名称：<b>${escapeHtml(cand.name || '-')}</b><br>中文：<b>${escapeHtml(cand.cn || '-')}</b><br>条目当前正则：<span style="color:#9ac">${escapeHtml(cand.rule || '(空)')}</span>`;
    const label = cE('div');
    label.textContent = '需要添加的正则：';
    label.style.cssText = 'margin:6px 0 3px;color:#cfcfcf;';
    const input = cE('input');
    input.type = 'text';
    input.value = seedToRulePattern(seed.title);
    input.style.cssText = 'width:100%;box-sizing:border-box;background:#252525;color:#d4d4d4;border:1px solid #555;border-radius:4px;padding:5px 7px;font-family:monospace;';
    const btn = makeUnmatchedButton('添加', () => {
      if (!isValidRuleText(input.value)) { input.style.borderColor = '#e06c75'; showToast('规则不是有效正则'); return; }
      if (applyUnmatchedRule(seed, cand.row, input.value, candidates)) {
        closeUnmatchedDialog();
        if (typeof onDone === 'function') onDone();
      }
    }, '#8c8');
    btn.style.marginTop = '6px';
    card.append(info, label, input, btn);
    box.appendChild(card);
  }
  const cancel = makeUnmatchedButton('取消', closeUnmatchedDialog, '#e88');
  cancel.style.marginTop = '6px';
  box.appendChild(cancel);
}
function openUnmatchedSeedPicker(row, onDone) {
  const seeds = loadUnmatchedSeeds();
  if (!seeds.length) { showToast('暂无最近未匹配种子'); return; }
  const { box } = makeUnmatchedDialog('选择最近未匹配的种子', '点击一条后进入规则确认界面。');
  for (const seed of seeds) {
    const item = cE('div');
    item.style.cssText = 'border:1px solid #3a3a3a;background:#242424;border-radius:6px;padding:8px 10px;margin:8px 0;cursor:pointer;word-break:break-all;';
    item.innerHTML = `<span style="color:#9ac">${escapeHtml(seed.id || '-')}</span>　${escapeHtml(seed.title || '')}`;
    item.addEventListener('click', () => {
      closeUnmatchedDialog();
      const matched = findUnmatchedCandidateRows(seed);
      let candidates = matched.filter(c => c.row === row || findBdRowForOverlayRow(c.row) === findBdRowForOverlayRow(row));
      if (!candidates.length) {
        const parsed = parseBGMID(row && row.BGMID);
        candidates = [{
          row,
          name: String(effective(row, '名称', parsed) ?? '').trim(),
          cn: String(effective(row, '中文', parsed) ?? '').trim(),
          rule: String((row && row.规则) ?? '').trim(),
        }];
      }
      openUnmatchedRuleDialog(seed, candidates, onDone);
    });
    box.appendChild(item);
  }
  const cancel = makeUnmatchedButton('取消', closeUnmatchedDialog, '#e88');
  cancel.style.marginTop = '6px';
  box.appendChild(cancel);
}
/* ===== 手动点击下载 ===== */
document.addEventListener('click', function (e) {
  const a = e.target.closest('a');
  if (e.altKey && a) {
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    return;
  }
  const target = e.target.closest('a[href*=".torrent"]');
  if (!target || target._acgripHandled) return;
  target._acgripHandled = true;
  e.preventDefault();
  window.open(target.href, '_blank', 'noopener');
  const item = target.closest(LIST_ROW_SELECTOR);
  if (!item) return;
  const titleLink = getListTitleLink(item);
  if (!titleLink) return;
  const href = titleLink.getAttribute('href');
  const title = titleLink.innerHTML.replace(/\s+/g, ' ');
  const { found, key } = matchTitle(title);
  if (found && !isDownloaded(found, href)) {
    let list = getDownloadedList(found);
    if (!list) { list = []; downloaded[found] = list; }
    list.push(href);
    saveBangumiData();
    lastDownload = found;
    saveLastData();
  }
  if (found) {
    console.log('[手动下载] 尝试同步下集', { key, title });
    syncNextEpisode(key, title);
  }
  if (key && !trackingItems[key]) {
    const dt = getRowDatetimeMs(item);
    if (dt) {
      const dhhmm = timeToDHHMM(dt);
      if (dhhmm) { trackingItems[key] = dhhmm; saveBangumiData(); loadDatas(); }
    }
  }
  if (!found) {
    const plainTitle = String(titleLink.textContent || '').replace(/\s+/g, ' ').trim();
    const seed = collectUnmatchedSeedFromItem(item, plainTitle, href);
    if (seed) {
      recordUnmatchedSeed(seed);
      const candidates = findUnmatchedCandidateRows(seed);
      if (candidates.length) openUnmatchedRuleDialog(seed, candidates);
    }
  }
  onHandleItems(setDisplayHighlight);
});

/* ===== 自动下载 ===== */
async function asyncDownloadTorrents() {
  downloadInProgress = true;
  try {
    let page = 0, html, done;
    let latest = last;
    while (!done && !html?.includes(last) && ++page <= 10) {
      html = page === 1 ? document.documentElement.outerHTML : await $ajax.fetch(`/page/${page}`);
      const firstPage = page === 1;
      onHandleItems(({ item, found, key, title, href }) => {
        /* 首页永远全量检查：last 可能已被旧版逻辑推到第二新条目（如 370842），
         * 若按 `href <= last` 跳过，370840 这类尚未下载的条目就再也不会自动下载。
         * 翻页页仍按 last 水位停止，避免每次加载扫完所有历史页。 */
        if (!firstPage && (done = (url2num(href) <= url2num(last)))) return;
        if (!found || isDownloaded(found, href)) return;

        const bd = getValue('bangumiData') ?? { rows: [] };
        const row = (bd.rows || []).find(r => String(r.规则 || '').trim() === key);
        if (row) {
          const parsed = parseBGMID(row.BGMID);
          const max = Number(parsed.最大) || 0, next = Number(row.下集) || 0;
          if (max > 0 && next > max) return;
        }

        const torrentLink = item.querySelector('a[href*=".torrent"]');
        if (torrentLink) torrentLink._acgripHandled = true;
        window.open(href + '.torrent', '_blank', 'noopener');
        let list = getDownloadedList(found);
        if (!list) { list = []; downloaded[found] = list; }
        list.push(href); saveBangumiData();
        /* 先同步业务状态（下集 / 资源时间），再更新 latest：
         * 旧写法里 latest 一旦被第 1 页最新条刷新，后续 fetch 到的第 2 页及以后
         * （条目 id 更小）就会命中 `<= latest` 提前 return，导致下集永远不同步。 */
        if (found) {
          console.log('[自动下载] 尝试同步下集', { key, title });
          syncNextEpisode(key, title);
        }
        if (key && !trackingItems[key]) {
          const dt = getRowDatetimeMs(item);
          if (dt) {
            const dhhmm = timeToDHHMM(dt);
            if (dhhmm) { trackingItems[key] = dhhmm; saveBangumiData(); }
          }
        }
        if (url2num(href) > url2num(latest)) {
          latest = href; lastDownload = found; saveLastData();
        }
      }, $doc(html));
      onHandleItems(setDisplayHighlight);
      await sleep(_1s);
    }
    /* last 是「最近下载的条 id」，只能随真实下载推进。
     * 旧写法无条件把它设成页面第二新条目（trs[1]）：一旦 370840 这类条目还没下载，
     * 下次加载 `href <= last` 就会直接跳过它，自动下载永久失效。 */
    if (latest && url2num(latest) > url2num(last)) { last = latest; saveLastData(); }
    /* 刚下载/刚被排除的条目不算未查看：边界推到位后重刷颜色 */
    try { if (syncViewedBoundary() > 0) onHandleItems(setDisplayHighlight); } catch (e) { console.error('[未查看] 边界同步失败', e); }
  } finally { downloadInProgress = false; }
}
function extractEpisodeFromRule(key, title) {
  if (!key || !key.startsWith('/') || !key.endsWith('/') || key.length < 3) return null;
  try {
    const m = title.match(new RegExp(key.slice(1, -1)));
    if (!m || m[1] == null) return null;
    const ep = parseInt(m[1], 10);
    return Number.isFinite(ep) ? ep : null;
  } catch { return null; }
}
async function downloadSince(sinceUrl, onlyRules = null) {
  const since = url2num(sinceUrl);
  if (!since) return;
  let page = 0, html, done = false;
  while (!done && ++page <= 10) {
    html = page === 1 ? document.documentElement.outerHTML : await $ajax.fetch(`/page/${page}`);
    const doc = page === 1 ? document : $doc(html);
    let pageMin = Infinity;
    onHandleItems(({ item, found, key, title, href }) => {
      const n = url2num(href);
      if (!Number.isNaN(n) && n < pageMin) pageMin = n;
      if (Number.isNaN(n) || n <= since) return;
      if (onlyRules && !onlyRules.has(key)) return;
      if (!found || isDownloaded(found, href)) return;
      const torrentLink = item.querySelector('a[href*=".torrent"]');
      if (torrentLink) torrentLink._acgripHandled = true;
      window.open(href + '.torrent', '_blank', 'noopener');
      let list = getDownloadedList(found);
      if (!list) { list = []; downloaded[found] = list; }
      list.push(href); saveBangumiData();
      lastDownload = found; saveLastData();
      if (found) {
        console.log('[downloadSince] 尝试同步下集', { key, title });
        syncNextEpisode(key, title);
      }
      if (key && !trackingItems[key]) {
        const dt = getRowDatetimeMs(item);
        if (dt) {
          const dhhmm = timeToDHHMM(dt);
          if (dhhmm) { trackingItems[key] = dhhmm; saveBangumiData(); }
        }
      }
    }, doc);
    if (pageMin === Infinity || pageMin <= since) done = true;
    if (!done) await sleep(_1s);
  }
  onHandleItems(setDisplayHighlight);
}

/* 已出资源 / 已播出：
 * 分母 = 播出时间已过的非空行（与「已播出」按钮同口径）；
 * 分子 = 其中「资源实际时刻已到」的行——只看时间是否到点，与资源类型无关
 *        （http 链接与 torrent 类 DHHMM 一视同仁）。
 * 资源时刻口径同倒计时：规则是链接用播出+delta，torrent 类用资源 DHHMM
 * 配合下集播出日期定位七日内下一个星期X；绝不直接用 getAirDate 的播出时刻。 */
function airedResourceCountText() {
  const bd = getValue('bangumiData');
  const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : [];
  if (bd && pruneOrphanDelayFor(bd)) setValue('bangumiData', bd);
  const delayData = (bd && bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : { rows: [] };
  const delayGetter = (r, p) => lookupDelayFromData(r, p, delayData);
  const nowMs = Date.now();
  let aired = 0, withResource = 0;
  for (const row of rows) {
    if (!row || rowIsEmpty(row)) continue;
    const air = getAirDate(row, parseBGMID(row.BGMID), delayGetter);
    if (!air || air.getTime() >= nowMs) continue;
    aired++;
    const resMs = rowResourceMomentMs(row, delayGetter);
    if (resMs > 0 && resMs <= nowMs) withResource++;
  }
  return (aired || withResource) ? `${withResource}/${aired}` : '';
}
/* 第一行左 n/m、右 @时间；其余行保持原样。 */
function renderTimeText(el, countText, atText, restLines = []) {
  if (!el) return;
  el.textContent = '';
  const first = cE('div');
  first.style.cssText = 'display:flex;justify-content:space-between;gap:12px;white-space:pre;';
  const left = cE('span');
  left.textContent = String(countText ?? '0/0');
  const right = cE('span');
  right.style.cssText = 'text-align:right;white-space:pre;';
  right.textContent = String(atText ?? '');
  first.appendChild(left);
  first.appendChild(right);
  el.appendChild(first);
  if (restLines.length) {
    const rest = cE('div');
    rest.style.cssText = 'white-space:pre;';
    rest.textContent = restLines.join('\n');
    el.appendChild(rest);
  }
}
/* 倒计时白名单：该规则对应的转存记录里至少有一个 mp4/mkv/ts 文件才纳入。
 * recordNotes 由桥接脚本 setRecordNotes 推送（lines = 白名单文件名清单）；
 * 无记录备注的条目（纯 torrent 规则、尚未走夸克转存）不做限制，保持旧行为。 */
const COUNTDOWN_VIDEO_EXT_RE = /\.(mp4|mkv|ts)$/i;
function ruleHasWhitelistedResource(key) {
  const note = (typeof recordNoteFor === 'function') ? recordNoteFor({ 规则: key }) : null;
  if (!note || !Array.isArray(note.lines) || !note.lines.length) return true; /* 无记录备注不限制 */
  return note.lines.some(n => COUNTDOWN_VIDEO_EXT_RE.test(String(n ?? '').trim()));
}
/* 倒计时范围：资源实际时刻须落在 [当前-2h, 当前+60d) 内。
 * 排除「现在 12 月却算到 4 月」这类跨太远的条目。返回 true 表示纳入。 */
const COUNTDOWN_RANGE_FUTURE = 60 * _1d;
function inCountdownRange(resOffset, current) {
  if (!Number.isFinite(resOffset)) return true; /* 无资源偏移走 fallback，不额外排除 */
  const delta = resOffset - current;
  return delta >= -2 * _1h && delta < COUNTDOWN_RANGE_FUTURE;
}

/* 按规则 key 找到表格行，算它的资源实际时刻偏移（相对本周一 00:00）。
 * 规则是链接 → 用播出时刻 + delta；规则非链接(torrent 类) → 用资源列 DHHMM
 * 配合「下集」播出日期定位七日内下一个星期X。找不到行/时间返回 NaN（走 fallback）。 */
function ruleResourceWeekOffset(key, dh) {
  try {
    const bd = getValue('bangumiData');
    if (!bd || !Array.isArray(bd.rows)) return NaN;
    const row = bd.rows.find(r => r && String(r.规则 ?? '').trim() === key);
    if (!row) return NaN;
    const delayData = (bd.delay && Array.isArray(bd.delay.rows)) ? bd.delay : { rows: [] };
    const delayGetter = (r, p) => lookupDelayFromData(r, p, delayData);
    const off = rowResourceWeekOffset(row, delayGetter);
    return off > 0 ? off : NaN;
  } catch { return NaN; }
}

/* ===== 倒计时 ===== */
async function autoReload() {
  /* 列表容器：旧版 table.post-index；新版 article 卡片列表（存在 article 即视为列表页） */
  if (!gE('.post-index') && !gE('article')) return;
  if (display) {
    if (!display.isConnected) mountDisplay(display);
    positionDisplay(display);
    return;
  }
  const disp = getDisplay();
  const now0 = new Date();
  const last = `${pad(now0.getMonth() + 1)}/${pad(now0.getDate())} 周${WEEKDAY_LABEL[now0.getDay()]} ${pad(now0.getHours())}:${pad(now0.getMinutes())}:${pad(now0.getSeconds())}`;
  let total = Infinity, next, nextTimeRaw = 0, done = false;
  const waitDuration = 2 * _1h, digits = 100;
  function computeCurrent() {
    const d = new Date();
    const [dd, h, m, s] = [(d.getDay() || 7) - 1, d.getHours(), d.getMinutes(), d.getSeconds()];
    return (((dd * _1d / _1h + h) * _1h / _1m + m) * _1m / _1s + s) * _1s;
  }
  function getRemain([i, t, resOffset], current) {
    /* 优先用资源实际时刻偏移（已按「下集」播出日期定周次、资源 DHHMM 定时分）；
     * 没有时退回旧的「DHHMM 当本周时刻」解析（兼容无播出日期的条目与测试桩）。 */
    let time = resOffset;
    if (!Number.isFinite(time)) {
      const rawDay  = Math.floor(t / digits / digits);
      const rawHour = Math.floor((t / digits) % digits);
      const rawMin  = t % digits;
      let day = rawDay, hour = rawHour;
      if (hour >= 24) { hour -= 24; day = day === 7 ? 1 : day + 1; }
      time = (day - 1) * _1d + hour * _1h + rawMin * _1m;
    }
    /* 保留 2h 过渡窗口：刚过点的条目继续显示「已过 X」，逐步过渡到后续条目，
     * 避免最早未下载的一条把倒计时永久卡住。 */
    const delta = time + waitDuration - current;
    return [i, t, delta <= 0 ? time + _1w + waitDuration - current : delta];
  }
  function findNext(current) {
    /* 倒计时只针对"规则是纯文本或正则"的条目；
     * 规则是 URL（分享链接等）的条目即使资源字段里填了 DHHMM 时间，
     * 也不进入倒计时——它们不是"到期去看 torrent 列表"的规则。 */
    let items = Object.entries(trackingItems)
    .filter(([k]) => isRuleInferable(k))
    .map(([k, t]) => {
      const dh = isDHHMM(t) ? t : (inferredTimes[k] || 0);
      if (!dh) return null;
      const resOffset = ruleResourceWeekOffset(k, dh);
      /* 白名单：转存记录里只有非视频文件时，不纳入倒计时 */
      if (!ruleHasWhitelistedResource(k)) return null;
      /* 范围：资源时刻须在 [当前-2h, 当前+60d) 内，排除跨太远的条目 */
      if (!inCountdownRange(resOffset, current)) return null;
      return [k, dh, resOffset];
    })
    .filter(Boolean);
    if (!items.length) return null;
    items.sort((x, y) => getRemain(x, current)[2] - getRemain(y, current)[2]);
    items = items.filter(it => getRemain(it, current)[2] !== Infinity);
    if (!items.length) return null;
    /* 取"最近将到点"的一条，与「匹配」按钮的 nextAirAt 口径一致。
     * 旧实现用 lastDownload 在按剩余时间排序的列表里取 (idx+1)%len，
     * 但 lastDownload 只是规则名、没有周次信息；当它恰好是当天最后一档时，
     * 会把当天尚未播出的条目全部跳过，直接跳到下星期的条目（与表格明显不符）。
     * lastDownload 仅用于"上次下载"标记，不再参与倒计时选条。 */
    return items[0];
  }
  loadDatas();
  inferredTimes = { ...inferredTimesCache, ...buildInferredTimesFromCurrentPage() };
  {
    const current = computeCurrent();
    const item = findNext(current);
    if (item) { [next, nextTimeRaw, total] = getRemain(item, current); total = Math.abs(total - waitDuration); }
    else { next = undefined; nextTimeRaw = 0; total = Infinity; }
  }
  (async () => {
    while (!done) {
      loadDatas();
      while (downloadInProgress) await sleep(_1s);
      const more = await buildInferredTimes();
      /* 整表替换而非增量叠加：规则被删/改名后，旧的推断键不能继续留在
       * inferredTimes 里（否则倒计时可能命中表格中已不存在的条目）。 */
      inferredTimes = { ...more };
      const current = computeCurrent();
      const item = findNext(current);
      if (item) { [next, nextTimeRaw, total] = getRemain(item, current); total = Math.abs(total - waitDuration); }
      else { next = undefined; nextTimeRaw = 0; total = Infinity; }
      await sleep(_1s);
    }
  })();
  let remain, previous, waiting, start;
  while (!done) {
    const aired = airedResourceCountText();
    if (next === undefined) {
      inferredTimes = { ...inferredTimesCache, ...buildInferredTimesFromCurrentPage() };
      const current = computeCurrent();
      const item = findNext(current);
      if (item) { [next, nextTimeRaw, total] = getRemain(item, current); total = Math.abs(total - waitDuration); continue; }
      const pendingKeys = [];
      for (const k of Object.keys(trackingItems)) {
        if (!isDHHMM(trackingItems[k]) && isRuleInferable(k)) pendingKeys.push(k);
      }
      const lines = ['（等待调度信息…）'];
      lines.push(`待推断: ${pendingKeys.length} 条 | 已推断: ${Object.keys(inferredTimesCache).length} 条`);
      lines.push(inferenceStatus.message || inferenceStatus.phase);
      if (inferenceStatus.page) lines.push(`已扫描页: ${inferenceStatus.page}`);
      if (pendingKeys.length && pendingKeys.length <= 5) lines.push('待推断键:\n' + pendingKeys.map(k => '  ' + k).join('\n'));
      renderTimeText(disp.timeText, aired, '@' + last, lines);
      await sleep(_1s);
      continue;
    }
    const now = new Date() * 1;
    if (next !== waiting) [previous, waiting, start] = [total, next, now];
    remain = previous - now + start;
    if (remain <= 0) { done = true; break; }
    const days = Math.floor(remain / _1h / 24);
    const time = `${days ? days+'+' : ''}${Math.floor(remain % (_1d) / _1h)}:${pad(Math.floor(remain % _1h / _1m))}:${pad(Math.floor(remain % _1m / _1s))}`;
    const nextTimeDisplay = `${pad(Math.floor(nextTimeRaw / digits / digits), ' ')}-${pad(Math.floor(nextTimeRaw / digits) % digits)}:${pad(Math.floor(nextTimeRaw % digits))}`;
    document.title = (aired ? aired + '|' : '') + time;
    renderTimeText(disp.timeText, aired, '@' + last, [`${time}@${nextTimeDisplay}|${next} `]);
    await sleep(_1s);
  }
  if (!done) return;
  await sleep(_1s);
  window.location = window.location.href;
}

/* ===== 存储读写 ===== */
function coerceObject(v) {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch { return undefined; } }
  if (typeof v === 'object') return v;
  return undefined;
}
function getValue(key) {
  try {
    const gm = GM_getValue(key);
    const gmObj = coerceObject(gm);
    if (gmObj !== undefined) { try { localStorage[key] = JSON.stringify(gmObj); } catch {} return gmObj; }
  } catch {}
  const localObj = coerceObject(localStorage[key]);
  if (localObj !== undefined) return localObj;
  return undefined;
}
function setValue(key, value) {
  try { localStorage[key] = JSON.stringify(value); } catch {}
  GM_setValue(key, value);
}
function showToast(msg) {
  const t = cE('div');
  t.textContent = msg;
  t.style.cssText = 'position:fixed;top:24px;left:50%;transform:translateX(-50%);z-index:10001;background:rgba(0,0,0,0.85);color:#eee;padding:6px 14px;border-radius:4px;font-size:12pt;pointer-events:none;opacity:1;transition:opacity .3s';
  document.body.appendChild(t);
  setTimeout(() => { t.style.opacity = '0'; }, _1s);
  setTimeout(() => { t.remove(); }, _1s);
}

/* ===== 辅助函数 ===== */
function decodeHtmlEntities(s) {
  if (s == null) return s;
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}
function escapeHtml(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function escapeAttr(s) { return escapeHtml(s).replace(/"/g, '&quot;'); }
function matchTitle(title) {
  const m = tracking.find(t => t instanceof RegExp ? title.match(t) : title.includes(t));
  if (!m) return { found: '', key: '' };
  if (m instanceof RegExp) return { found: m.source, key: `/${m.source}/` };
  return { found: m, key: m };
}
function matchTitleWithKey(title, key) {
  if (key.startsWith('/') && key.endsWith('/') && key.length >= 2) {
    try { return new RegExp(key.slice(1, -1)).test(title); } catch { return false; }
  }
  return title.includes(key);
}
function effective(row, key, parsed) {
  const v = row[key];
  if (v !== '' && v != null) return v;
  return parsed?.[key] ?? '';
}
/* 最终显示名：中文 > 名称 > 空
 * 原本定义在 showEditDialog 内部，但 acgripApi.getDisplayName 在模块作用域调用它，
 * 需提升到模块作用域。面板内的引用全部指向这一份。 */
function getDisplayName(row, parsed) {
  return String(effective(row, '中文', parsed) || effective(row, '名称', parsed) || '').trim();
}
function parseBGMID(text) {
  if (!text) return {};
  const plain = decodeHtmlEntities(String(text).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').trim());
  const parts = plain.split(',');
  return { id: (parts[0] || '').trim(), 名称: (parts[1] || '').trim(), 中文: (parts[2] || '').trim(), 年: (parts[3] || '').trim(), 开播: (parts[4] || '').trim(), 最大: (parts[5] || '').trim() };
}
function getBgmIdFromBGMID(text) {
  const plain = decodeHtmlEntities(String(text || '').replace(/<[^>]+>/g, '')).trim();
  const m = plain.match(/^(\d+)(?:,|$)/);
  return m ? m[1] : '';
}
/* 年/开播为 0 / 0000 视为尚未解析，而不是"已确认为空"。 */
function bgmDateLooksMissing(v) {
  const s = String(v ?? '').trim();
  return !s || /^0+$/.test(s);
}
function isDHHMM(v) { const n = Number(v); return Number.isInteger(n) && n >= 10000 && n <= 79959; }
/** DHHMM 跨日显示：0:00~3:59 一律显示为前一日 24:00~27:59（幂等） */
function formatDHHMM(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || !isDHHMM(n)) return String(v ?? '');
  const d = Math.floor(n / 10000);
  const hh = Math.floor(n / 100) % 100;
  const mm = n % 100;
  if (hh < 4) {
    const newD = d === 1 ? 7 : d - 1;
    return String(newD * 10000 + (hh + 24) * 100 + mm);
  }
  return String(n);
}
/* 把 DHHMM 文本的分钟个位替换为资源域名首字母。
 * 大小写规则：被省去的分钟个位 >= 5 → 大写，否则小写。 */
function formatDHHMMWithLetter(dhhmmValue, letter) {
  const formatted = String(formatDHHMM(dhhmmValue) ?? '');
  if (!formatted) return '';
  const lastChar = formatted.charAt(formatted.length - 1);
  const lastDigit = Number(lastChar);
  if (!Number.isInteger(lastDigit)) return formatted;
  const initial = String(letter || '');
  if (!initial) return formatted;
  const cased = lastDigit >= 5 ? initial.toUpperCase() : initial.toLowerCase();
  return formatted.slice(0, -1) + cased;
}
function isHttpUrl(v) { return /^https?:\/\//i.test(decodeHtmlEntities(String(v ?? '').trim())); }
function extractDomainLastTwo(url) {
  try {
    const host = new URL(decodeHtmlEntities(String(url))).hostname;
    const parts = host.split('.');
    return parts.length < 2 ? host : parts[parts.length - 2];
  } catch { return String(url).slice(0, 40); }
}
function extractFirstUrl(text) {
  if (!text) return '';
  const s = String(text);
  let m = s.match(/href\s*=\s*["']([^"']+)["']/i);
  if (m) return decodeHtmlEntities(m[1]);
  m = s.match(/https?:\/\/[^\s<>"']+/);
  return m ? decodeHtmlEntities(m[0]) : '';
}
function pad2Episode(ep) { const s = String(ep ?? ''); return s.length >= 2 ? s : s.padStart(2, '0'); }
function expandResourceUrl(url, row) {
  if (!url) return url;
  const decoded = decodeHtmlEntities(url);
  const ep = String(Number(row?.下集) || 1);
  return decoded.replace(/@@|@/g, (m) => m === '@@' ? pad2Episode(ep) : ep);
}
/* 规则是链接时，资源列填的是"相对播出时间的 delta"，格式 DHHMM（D=天、HH=时、MM=分）。
 * 例：00030 = +30 分钟；10200 = +1 天 2 小时；00000 = 与播出同时。
 * 不足 5 位先左侧补 0 到 5 位再解析：500 与 00500 等价，都是 +5 小时；
 * 解析失败返回 null（此时退回"直接用播出时间"）。 */
function parseDeltaDHHMM(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d{1,5}$/.test(s)) return null;
  const t = s.padStart(5, '0');
  const d = Number(t[0]);
  const hh = Number(t.slice(1, 3));
  const mm = Number(t.slice(3, 5));
  if (!(hh >= 0 && hh <= 23) || !(mm >= 0 && mm <= 59)) return null;
  return { d, hh, mm, ms: ((d * 24 + hh) * 60 + mm) * _1m };
}

/* 取该行资源列"实际显示的时间"（DHHMM 数字），与写入格式解耦：
 *   规则是链接 → 资源字段是 delta → 播出时间 + delta
 *                  （delta 没填/解析不了 → 直接用播出时间，source='air'）
 *   规则不是链接 → 资源字段本身就是绝对 DHHMM（source='abs'）
 * 返回 { dh, source: 'delta'|'abs'|'air'|'none' } */
function getResourceTimeValue(row) {
  const rawRes = String(row?.资源 ?? '').trim();
  const ruleStr = expandResourceUrl(String(row?.规则 ?? '').trim(), row);
  const air = Number(row?._airDate) || 0;
  if (isHttpUrl(ruleStr)) {
    const delta = parseDeltaDHHMM(rawRes);
    if (delta && air > 0) {
      const dh = timeToDHHMM(air + delta.ms);
      if (isDHHMM(dh)) return { dh, source: 'delta' };
    }
    if (air > 0) {
      const dh = timeToDHHMM(air);
      if (isDHHMM(dh)) return { dh, source: 'air' };
    }
    return { dh: 0, source: 'none' };
  }
  if (isDHHMM(rawRes)) return { dh: Number(rawRes), source: 'abs' };
  return { dh: 0, source: 'none' };
}

/* ===== 资源实际时刻 =====
 * DHHMM 只带「星期+时分」、不带周数。若直接当本周时刻，第12话的资源时间
 * （如周二 20:55）会在本周二 20:55 被误判为「刚过 10 分钟」，进入倒计时的
 * 2h 过渡窗口并被选中，同时被 withResource 误判为「资源已到」。
 * 口径：以「下集」推算的播出日期为锚点，取七日内（含本日、不含下周同一日）
 * 的下一个星期X，时刻取资源 DHHMM；绝不直接使用 getAirDate 返回的播出时刻。
 * 这样「周日播出、周一出资源」会落到次日周一，而不是倒推回上一周。 */
function weekStartMs(date) {
  const d = (date instanceof Date && !isNaN(date.getTime())) ? date : new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() || 7) - 1)).getTime();
}
function dhhmmParts(dh) {
  let day = Math.floor(dh / 10000);
  let hh = Math.floor((dh / 100) % 100);
  const mm = dh % 100;
  if (hh >= 24) { hh -= 24; day = day === 7 ? 1 : day + 1; }
  return { day, hh, mm };
}
/* 以 anchorDate 当天为起点，取「七日内（含本日）的下一个星期 day」的 Date。
 * day：1=周一…7=周日；返回日期必落在 [anchor, anchor+7d) 区间内。 */
function nextWeekdayWithin7(day, anchorDate) {
  const anchor = (anchorDate instanceof Date && !isNaN(anchorDate.getTime())) ? anchorDate : new Date();
  const cur = anchor.getDay() || 7;
  return new Date(anchor.getFullYear(), anchor.getMonth(), anchor.getDate() + (day - cur + 7) % 7);
}
/* 资源 DHHMM 相对「本周一 00:00」的毫秒偏移，周次由 nextWeekdayWithin7 决定。
 * 无 airDate 时以当前日期为锚点（兼容尚无播出日期的条目）。 */
function dhhmmWeekOffset(dh, airDate) {
  const { day, hh, mm } = dhhmmParts(dh);
  const target = nextWeekdayWithin7(day, airDate || new Date());
  target.setHours(hh, mm, 0, 0);
  return target.getTime() - weekStartMs(new Date());
}
/* 行资源实际时刻相对「本周一 00:00」的偏移：
 * 规则是链接 → 播出时刻 + delta（delta 缺失按播出时刻）；
 * 规则非链接(torrent 类) → 资源列绝对 DHHMM，周次借下集播出日期。 */
/* 行资源实际时刻的绝对毫秒时间戳；算不出返回 0。 */
function rowResourceMomentMs(row, delayGetter) {
  if (!row) return 0;
  const rule = expandResourceUrl(String(row.规则 ?? '').trim(), row);
  const air = getAirDate(row, parseBGMID(row.BGMID), delayGetter);
  if (!air) return 0;
  if (isHttpUrl(rule)) {
    /* 链接类必须有显式 delta 才算「有资源时间」；无 delta 时不参与资源已到统计 */
    const delta = parseDeltaDHHMM(String(row.资源 ?? '').trim());
    return delta ? air.getTime() + delta.ms : 0;
  }
  const rawRes = String(row.资源 ?? '').trim();
  if (!isDHHMM(rawRes)) return 0;
  return weekStartMs(new Date()) + dhhmmWeekOffset(Number(rawRes), air);
}
/* 相对本周一 00:00 的偏移，供倒计时与统计共用。 */
function rowResourceWeekOffset(row, delayGetter) {
  const ms = rowResourceMomentMs(row, delayGetter);
  return ms > 0 ? ms - weekStartMs(new Date()) : 0;
}
/* 当前时刻相对「本周一 00:00」的偏移，与 dhhmmWeekOffset 同基准 */
function weekNowOffset() {
  const now = new Date();
  return now.getTime() - weekStartMs(now);
}

function getResourceDisplayInfo(row) {
  const rawRule = String(row.规则 ?? '').trim();
  const rawRes = String(row.资源 ?? '').trim();
  const ruleStr = expandResourceUrl(rawRule, row);
  const resStr = expandResourceUrl(rawRes, row);

  let url = '';
  if (isHttpUrl(ruleStr)) url = ruleStr;
  else if (!isDHHMM(row.资源) && isHttpUrl(resStr)) url = resStr;
  else if (!isDHHMM(row.资源) && isHttpUrl(rawRes)) url = rawRes;

  const initialOf = u => {
    const d = extractDomainLastTwo(u);
    return d ? String(d).charAt(0) : '';
  };

  /* highlight 字段含义：
   *   'last'  → 只高亮文本最后 1 个字符（域名首字母）。表示"资源时间真实存在"。
   *   'full'  → 整条高亮。表示"资源时间缺失"（用播出时间推算或退回域名文本）。
   *   ''      → 不高亮。 */
  const t = getResourceTimeValue(row);
  if (t.dh) {
    const initial = initialOf(url);
    /* 只有"没填 delta、纯用播出时间兜底"才算缺失；delta 是用户显式配置的，按真实时间显示 */
    const hl = t.source === 'air' ? 'full' : '';
    if (url && initial) return { text: formatDHHMMWithLetter(t.dh, initial), href: url, highlight: hl||'last' };
    return { text: formatDHHMM(t.dh), href: url, highlight: hl };
  }

  if (url) {
    const initial = initialOf(url);
    if (initial && typeof row._airDate === 'number' && row._airDate > 0) {
      const d = new Date(row._airDate);
      if (!isNaN(d.getTime())) {
        const dh = timeToDHHMM(d.getTime());
        if (isDHHMM(dh)) {
          return { text: formatDHHMMWithLetter(dh, initial), href: url, highlight: 'full' };
        }
      }
    }
    return { text: extractDomainLastTwo(url), href: url, highlight: 'full' };
  }

  if (ruleStr) return { text: '-', href: '', highlight: '' };
  return { text: resStr, href: '', highlight: '' };
}
function normalizeKai(kai) {
  const n = Number(kai) || 0;
  if (n <= 0) return 0;
  /* <100 视为月份，补为 MM00（10 -> 1000）；<1000 视为 MDD，补为 0MDD（515 -> 0515）。 */
  if (n < 100) return String(n * 100).padStart(4, '0');
  if (n < 1000) return String(n).padStart(4, '0');
  return n;
}
/* 年份显示：20XX / 19XX 只显示末两位，单双位补 0 到两位。 */
function normalizeYearDisplay(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (/^(?:19|20)\d{2}$/.test(s)) return s.slice(2);
  if (/^\d{1,2}$/.test(s)) return s.padStart(2, '0');
  return s;
}
/* 放送显示：不足四位前补 0。 */
function normalizeHouDisplay(v) {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s)) return s;
  return s.padStart(4, '0');
}
function pad2Display(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  if (!/^\d+$/.test(s)) return s;
  return s.padStart(2, '0');
}
function getTotalEpisodes(row) {
  const next = Number(row.下集) || 0, prev = Number(row.前季) || 0;
  return (next * prev) ? next + prev : 0;
}

/* ===== 延日公式求值器 ===== */
function tokenizeDelay(s) {
  const tokens = []; let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(s[i + 1] || ''))) {
      let j = i; while (j < s.length && /[\d.]/.test(s[j])) j++;
      tokens.push({ t: 'num', v: parseFloat(s.slice(i, j)) }); i = j; continue;
    }
    if (ch === '@') { tokens.push({ t: 'at' }); i++; continue; }
    if (ch === '{') {
      let j = i + 1, depth = 1;
      while (j < s.length && depth > 0) {
        if (s[j] === '{') depth++;
        else if (s[j] === '}') { depth--; if (depth === 0) break; }
        j++;
      }
      const arr = s.slice(i + 1, j).split(',').map(x => parseFloat(x.trim())).filter(x => !isNaN(x));
      tokens.push({ t: 'arr', v: arr }); i = j + 1; continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i; while (j < s.length && /[A-Za-z0-9_]/.test(s[j])) j++;
      tokens.push({ t: 'ident', v: s.slice(i, j).toUpperCase() }); i = j; continue;
    }
    const two = s.substr(i, 2);
    if (['>=', '<=', '==', '!='].includes(two)) { tokens.push({ t: 'op', v: two }); i += 2; continue; }
    if ('+-*/()<>^,'.includes(ch)) { tokens.push({ t: 'op', v: ch }); i++; continue; }
    i++;
  }
  return tokens;
}
function toRPN(tokens) {
  const out = [], stack = [];
  const prec = { '==': 1, '!=': 1, '>': 2, '<': 2, '>=': 2, '<=': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 5 };
  const rightAssoc = new Set(['^']);
  const funcs = new Set(['SUM', 'MIN', 'MAX', 'ABS', 'AVG']);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.t === 'num' || t.t === 'at' || t.t === 'arr') { out.push(t); continue; }
    if (t.t === 'ident') { if (funcs.has(t.v)) stack.push({ t: 'func', v: t.v }); continue; }
    if (t.v === '(') { stack.push(t); continue; }
    if (t.v === ')') {
      while (stack.length && stack[stack.length - 1].v !== '(') out.push(stack.pop());
      if (stack.length && stack[stack.length - 1].v === '(') stack.pop();
      if (stack.length && stack[stack.length - 1].t === 'func') out.push(stack.pop());
      continue;
    }
    if (t.v === ',') { while (stack.length && stack[stack.length - 1].v !== '(') out.push(stack.pop()); continue; }
    if (t.v === '-' || t.v === '+') {
      const p = tokens[i - 1];
      const unary = !p || (p.t === 'op' && (p.v === '(' || p.v === ',' || ['+','-','*','/','^','<','>','<=','>=','==','!='].includes(p.v)));
      if (unary) { if (t.v === '-') stack.push({ t: 'op', v: 'u-' }); continue; }
    }
    while (stack.length && stack[stack.length - 1].t === 'op' && stack[stack.length - 1].v !== '(') {
      const top = stack[stack.length - 1];
      const p1 = prec[t.v] ?? 0, p2 = prec[top.v === 'u-' ? '-' : top.v] ?? 0;
      if (p2 > p1 || (p2 === p1 && !rightAssoc.has(t.v))) out.push(stack.pop());
      else break;
    }
    stack.push(t);
  }
  while (stack.length) {
    const top = stack.pop();
    if (top.t === 'op' && top.v === '(') continue;
    out.push(top);
  }
  return out;
}
function evalRPN(rpn, ep) {
  const stack = [];
  const isArr = a => Array.isArray(a);
  const mapBinOp = (a, b, fn) => {
    if (isArr(a) && isArr(b)) return a.map((x, i) => fn(x, b[i]));
    if (isArr(a)) return a.map(x => fn(x, b));
    if (isArr(b)) return b.map(x => fn(a, x));
    return fn(a, b);
  };
  for (const t of rpn) {
    if (t.t === 'num') { stack.push(t.v); continue; }
    if (t.t === 'at') { stack.push(ep); continue; }
    if (t.t === 'arr') { stack.push(t.v); continue; }
    if (t.t === 'func') {
      const arg = stack.pop();
      const flat = isArr(arg) ? arg : [arg];
      let v = 0;
      switch (t.v) {
        case 'SUM': v = flat.reduce((a, b) => a + Number(b || 0), 0); break;
        case 'MIN': v = Math.min(...flat.map(Number)); break;
        case 'MAX': v = Math.max(...flat.map(Number)); break;
        case 'ABS': v = Math.abs(Number(flat[0] || 0)); break;
        case 'AVG': v = flat.reduce((a, b) => a + Number(b || 0), 0) / flat.length; break;
      }
      stack.push(v); continue;
    }
    if (t.t === 'op') {
      if (t.v === 'u-') { const a = stack.pop(); stack.push(isArr(a) ? a.map(x => -Number(x)) : -Number(a)); continue; }
      const b = stack.pop(), a = stack.pop();
      let v;
      switch (t.v) {
        case '+': v = mapBinOp(a, b, (x, y) => Number(x) + Number(y)); break;
        case '-': v = mapBinOp(a, b, (x, y) => Number(x) - Number(y)); break;
        case '*': v = mapBinOp(a, b, (x, y) => Number(x) * Number(y)); break;
        case '/': v = mapBinOp(a, b, (x, y) => Number(x) / Number(y)); break;
        case '^': v = mapBinOp(a, b, (x, y) => Math.pow(Number(x), Number(y))); break;
        case '>':  v = mapBinOp(a, b, (x, y) => Number(x) > Number(y)  ? 1 : 0); break;
        case '<':  v = mapBinOp(a, b, (x, y) => Number(x) < Number(y)  ? 1 : 0); break;
        case '>=': v = mapBinOp(a, b, (x, y) => Number(x) >= Number(y) ? 1 : 0); break;
        case '<=': v = mapBinOp(a, b, (x, y) => Number(x) <= Number(y) ? 1 : 0); break;
        case '==': v = mapBinOp(a, b, (x, y) => Number(x) === Number(y) ? 1 : 0); break;
        case '!=': v = mapBinOp(a, b, (x, y) => Number(x) !== Number(y) ? 1 : 0); break;
      }
      stack.push(v); continue;
    }
  }
  const result = stack[0];
  if (Array.isArray(result)) return result.reduce((a, b) => a + Number(b || 0), 0);
  return result;
}
function evalDelayFormula(expr, row) {
  if (expr == null || expr === '') return NaN;
  const s = String(expr).trim();
  if (!s) return NaN;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  const ep = Number(row && row['下集']) || 0;
  try { return evalRPN(toRPN(tokenizeDelay(s)), ep); }
  catch (e) { console.error('evalDelayFormula error:', e); return NaN; }
}

/* ===== 时间推断 ===== */
function timeToDHHMM(ms) {
  const d = new Date(ms);
  if (isNaN(d.getTime())) return 0;
  let day = d.getDay() || 7;
  let hh = d.getHours();
  const mm = d.getMinutes();
  if (hh < 4) {
    hh += 24;
    day = day === 1 ? 7 : day - 1;
  }
  return day * 10000 + hh * 100 + mm;
}

function loadInferredCache() {
  if (_inferredCacheLoaded) return;
  _inferredCacheLoaded = true;
  inferredTimesCache = getUpdated().schedule;
  /* 清理历史脏数据：URL 类型（不可推断）的键不应该出现在推断缓存中。
   * 旧版本可能往 schedule 里写入过 URL 的 key，会让倒计时误把 URL 当成"下一刷新条目"。 */
  let dirty = false;
  for (const k of Object.keys(inferredTimesCache)) {
    if (!isRuleInferable(k)) {
      delete inferredTimesCache[k];
      dirty = true;
    }
  }
  if (dirty) saveInferredCache();
}
function saveInferredCache() { setUpdated({ schedule: { ...inferredTimesCache } }); }
function writeInferredTime(key, val) {
  if (isDHHMM(trackingItems[key])) return false;
  trackingItems[key] = val;
  const bd = getValue('bangumiData');
  if (!bd || !Array.isArray(bd.rows)) return false;
  let changed = false;
  for (const r of bd.rows) if (String(r.规则 || '').trim() === key) { r.资源 = val; changed = true; break; }
  if (changed) setValue('bangumiData', bd);
  return changed;
}
function buildInferredTimesFromCurrentPage() {
  const map = {};
  const pending = Object.keys(trackingItems).filter(k => !isDHHMM(trackingItems[k]) && !inferredTimesCache[k] && isRuleInferable(k));
  if (!pending.length) return map;
  for (const item of getListRows().reverse()) {
    const a = getListTitleLink(item); if (!a) continue;
    const title = a.innerHTML.replace(/\s+/g, ' ');
    const dt = getRowDatetimeMs(item);
    if (!dt) continue;
    for (const key of pending) {
      if (matchTitleWithKey(title, key)) {
        const val = timeToDHHMM(dt);
        map[key] = val; inferredTimesCache[key] = val; writeInferredTime(key, val);
      }
    }
  }
  if (Object.keys(map).length) saveInferredCache();
  return map;
}
async function buildInferredTimes(opts = {}) {
  let waitCount = 0;
  while (downloadInProgress && waitCount < 60) {
    await sleep(_1s);
    waitCount++;
  }
  /* 显式点「匹配」时，为规则为空的新增条目从发布列表自动生成下载规则 + 资源时间。
   * 自动调度（页面加载）不启用，避免未经确认就新增下载规则。 */
  const bd = opts.allowAutoRule ? getValue('bangumiData') : null;
  const ruleless = (bd && Array.isArray(bd.rows)) ? bd.rows
    .filter(r => r && !rowIsEmpty(r) && !String(r.规则 ?? '').trim())
    .map(r => {
      const p = parseBGMID(r.BGMID);
      const tokens = [...new Set([effective(r, '中文', p), effective(r, '名称', p)]
        .map(v => String(v ?? '').trim()).filter(nameIsDistinct))];
      return tokens.length ? { row: r, tokens } : null;
    }).filter(Boolean) : [];
  const allPending = Object.keys(trackingItems).filter(k => !isDHHMM(trackingItems[k]) && isRuleInferable(k));
  if (!allPending.length && !ruleless.length) return { ...inferredTimesCache };
  if (inferenceStatus.scanning || _inferScannedThisSession) {
    const cur = {};
    for (const k of allPending) if (inferredTimesCache[k]) cur[k] = inferredTimesCache[k];
    return cur;
  }
  inferenceStatus = { ...inferenceStatus, scanning: true };
  const stillPending = allPending.filter(k => !isDHHMM(trackingItems[k]) && !inferredTimesCache[k] && isRuleInferable(k));
  if (!stillPending.length && !ruleless.length) {
    _inferScannedThisSession = true;
    inferenceStatus = { ...inferenceStatus, phase: 'done', pending: 0, found: 0, page: 0, message: '全部命中缓存', scanning: false };
    return { ...inferredTimesCache };
  }
  const oneWeekAgo = Date.now() - _1w;
  const remaining = new Set(stillPending);
  let page = 0, roundHits = 0, ruleHits = 0;
  while ((remaining.size || ruleless.length) && page < 50) {
    page++;
    inferenceStatus = { ...inferenceStatus, phase: 'fetching', page, pending: remaining.size, found: roundHits, message: `扫描第 ${page} 页…` };
    let html, doc;
    if (page === 1) { html = document.documentElement.outerHTML; doc = document; }
    else {
      try { html = await $ajax.fetch(`/page/${page}`); }
      catch { inferenceStatus = { ...inferenceStatus, phase: 'failed', message: `第 ${page} 页抓取失败` }; break; }
      if (!html) break;
      doc = $doc(html);
    }
    let pageOldest = Infinity;
    for (const item of getListRows(doc).reverse()) {
      const a = getListTitleLink(item); if (!a) continue;
      const title = a.innerHTML.replace(/\s+/g, ' ');
      let dt = getRowDatetimeMs(item);
      if (dt) { if (dt < pageOldest) pageOldest = dt; }
      for (const key of [...remaining]) {
        if (!matchTitleWithKey(title, key) || !dt) continue;
        const val = timeToDHHMM(dt);
        inferredTimesCache[key] = val; writeInferredTime(key, val);
        remaining.delete(key); roundHits++;
        saveInferredCache();
      }
      /* 规则为空的新增行：从带 "- <集数>" 的发布标题生成通用正则并写入资源时间。
       * 名称/中文名称按简繁归一比较，生成的正则逐字兼容简繁字形；
       * 只接受「播出时间前一周 ~ 当前」之间的链接，更早的不尝试匹配。 */
      if (ruleless.length && dt) {
        const matchTitleKey = normMatchKey(title);
        const nowMs = Date.now();
        for (let i = ruleless.length - 1; i >= 0; i--) {
          const cand = ruleless[i];
          if (!cand.tokens.some(tok => matchTitleKey.includes(normMatchKey(tok))) || !/ - \d+/.test(title)) continue;
          const airDate = getAirDate(cand.row, parseBGMID(cand.row.BGMID), null);
          const minDt = airDate ? airDate.getTime() - _1w : -Infinity;
          if (dt < minDt || dt > nowMs + _1m) continue;
          const escaped = cand.tokens.map(variantAwarePattern).join('|');
          const rule = `/.*(?:${escaped}).* - (\\d+)/`;
          try { if (!new RegExp(rule.slice(1, -1)).test(title)) continue; } catch { continue; }
          const val = timeToDHHMM(dt);
          if (!isDHHMM(val)) continue;
          cand.row.规则 = rule;
          cand.row.资源 = String(val);
          ruleless.splice(i, 1);
          ruleHits++;
          console.log('[匹配] 自动生成下载规则', { name: cand.tokens[0], rule, dhhmm: val });
        }
        if (ruleHits) { setValue('bangumiData', bd); loadDatas(); }
      }
      if (!remaining.size && !ruleless.length) break;
    }
    if (pageOldest === Infinity || pageOldest < oneWeekAgo) break;
    if ((remaining.size || ruleless.length) && page < 50) await sleep(_1s);
  }
  saveInferredCache();
  _inferScannedThisSession = true;
  inferenceStatus = {
    phase: 'done', pending: remaining.size, found: roundHits, page,
    message: `扫描 ${page} 页：命中 ${roundHits} 条，新增规则 ${ruleHits} 条，仍未命中 ${remaining.size} 条`,
    scanning: false,
  };
  return { ...inferredTimesCache };
}
function syncNextEpisode(key, title) {
  if (!key) { console.log('[syncNextEpisode] 空 key'); return false; }
  try {
    if (!(key.startsWith('/') && key.endsWith('/') && key.length >= 3)) {
      console.log('[syncNextEpisode] 非正则规则，跳过', { key });
      return false;
    }
    const ep = extractEpisodeFromRule(key, title);
    if (ep == null) {
      console.log('[syncNextEpisode] 未能从标题提取集数', { key, title });
      return false;
    }

    let newNextValue = null;
    let hitInfo = null;

    const bd = getValue('bangumiData');
    if (bd && Array.isArray(bd.rows)) {
      for (const r of bd.rows) {
        if ((r.规则 || '').trim() !== key) continue;

        const curNext = Number(r.下集) || 0;
        const total = getTotalEpisodes(r);
        const hitNext = (ep === curNext);
        const hitTotal = (total > 0 && ep === total);

        hitInfo = { key, ep, curNext, total, hitNext, hitTotal };
        console.log('[syncNextEpisode] 检查', hitInfo);

        if (hitNext || hitTotal) {
          newNextValue = curNext + 1;
          r.下集 = String(newNextValue);
          setValue('bangumiData', bd);
          console.log('[syncNextEpisode] 存储已更新', { key, old: curNext, new: newNextValue });
        } else {
          console.log('[syncNextEpisode] 未命中（ep≠下集 且 ep≠总集），不改', hitInfo);
        }
        break;
      }
    }

    if (newNextValue == null) return false;

    if (_gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none'
        && typeof _gmEditOverlay._syncRowUpdate === 'function') {
      _gmEditOverlay._syncRowUpdate(key, newNextValue);
    }

    try {
      const draftRaw = localStorage.getItem(DRAFT_KEY);
      if (draftRaw) {
        const draft = JSON.parse(draftRaw);
        if (draft && Array.isArray(draft.rows)) {
          let draftChanged = false;
          for (const r of draft.rows) {
            if ((r.规则 || '').trim() === key && String(r.下集 || '') !== String(newNextValue)) {
              r.下集 = String(newNextValue);
              draftChanged = true;
              break;
            }
          }
          if (draftChanged) {
            draft.ts = Date.now();
            localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
            console.log('[syncNextEpisode] 草稿已同步', { key, new: newNextValue });
          }
        }
      }
    } catch {}

    return true;
  } catch (e) {
    console.error('[syncNextEpisode] 出错', e, { key, title });
    return false;
  }
}

/* ===== 更新节奏 / 播出时间 ===== */
function parseUpdateColumn(text) {
  const episodes = Array(7).fill(0);
  if (!text) return { episodes };
  const s = String(text), tokens = [], seps = [];
  let cur = '';
  for (const ch of s) {
    if (ch === '|' || ch === ',') { tokens.push(cur); seps.push(ch); cur = ''; }
    else cur += ch;
  }
  tokens.push(cur);
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i].trim();
    if (tok === '') { i++; continue; }
    const num = parseInt(tok, 10);
    if (!Number.isFinite(num) || num < 1 || num > 7) { i++; continue; }
    if (seps[i] === ',') {
      const nextTok = (tokens[i + 1] ?? '').trim();
      if (nextTok !== '') {
        const ep = Number(nextTok);
        episodes[num - 1] = (Number.isFinite(ep) && ep > 0) ? ep : 1;
        i += 2; continue;
      }
    }
    episodes[num - 1] = 1; i++;
  }
  return { episodes };
}
function getMultiUpdateDuration(startDay, startEP, currentEP, episodes) {
  if (currentEP <= startEP) return 0;
  const allZero = episodes.every(e => !e);
  const epArr = allZero ? Array(7).fill(1) : episodes;
  let duration = 0, day = startDay, ep = startEP, safety = 0;
  while (ep < currentEP) {
    duration++;
    day = day === 7 ? 1 : day + 1;
    ep += epArr[day - 1] || 0;
    if (++safety > 5000) break;
  }
  return duration;
}
function getAirDate(row, parsed, delayGetter) {
  parsed = parsed ?? parseBGMID(row.BGMID);
  const year = Number(effective(row, '年', parsed));
  const kai = normalizeKai(Number(effective(row, '开播', parsed)));
  if (!year || !kai) return null;
  /* MM00 表示“只有月份、日期未知”，排程时按该月 1 日计算；显示仍保留 00 并高亮。 */
  const mm = Math.floor(kai / 100), dd = kai % 100 || 1;
  const houRaw = String(effective(row, '放送', parsed) ?? '').trim();
  let hh = 0, mi = 0;
  if (houRaw && !isNaN(Number(houRaw))) { const hou = Number(houRaw); hh = Math.floor(hou / 100); mi = hou % 100; }
  const startDate = new Date(2000 + year, mm - 1, dd, hh, mi, 0);
  if (isNaN(startDate.getTime())) return null;
  const startEP = Number(effective(row, '初始', parsed)) || 1;
  const currentEP = Number(row.下集) || startEP;
  const updateText = String(row.更新 ?? '').trim();
  let duration;
  if (updateText) {
    const { episodes } = parseUpdateColumn(updateText);
    duration = getMultiUpdateDuration(startDate.getDay() || 7, startEP, currentEP, episodes);
  } else duration = (currentEP - startEP) * 7;
  let delayWeeks = 0;
  const manualW = String(row.延周 ?? '').trim();
  if (manualW) { const n = Number(manualW); if (Number.isFinite(n)) delayWeeks = n; }
  else if (typeof delayGetter === 'function') { const r = delayGetter(row, parsed); if (r && Number.isFinite(r.total)) delayWeeks = r.total; }
  let delayDays = 0;
  const manualD = String(row.延日 ?? '').trim();
  if (manualD) {
    if (/^-?\d+(\.\d+)?$/.test(manualD)) delayDays = Number(manualD);
    else { const v = evalDelayFormula(manualD, row); if (Number.isFinite(v)) delayDays = v; }
  }
  return new Date(startDate.getTime() + (duration + delayWeeks * 7 + delayDays) * _1d);
}
function getAirDateAdjusted(row, delayGetter) {
  const airDate = getAirDate(row, null, delayGetter);
  if (!airDate) return null;
  return new Date(airDate.getTime() - 4 * _1h);
}
function computeAirTimeText(row, parsed, delayGetter) {
  parsed = parsed ?? parseBGMID(row.BGMID);
  const airDate = getAirDate(row, parsed, delayGetter);
  if (!airDate) return '';
  const houRaw = String(effective(row, '放送', parsed) ?? '').trim();
  const hasTime = houRaw !== '' && !isNaN(Number(houRaw)) && Number(houRaw) > 0;
  const adjusted = hasTime ? new Date(airDate.getTime() - 4 * _1h) : airDate;
  const base = `${pad(adjusted.getMonth() + 1)}/${pad(adjusted.getDate())} ${WEEKDAY_LABEL[adjusted.getDay()]}`;
  /* 缺少放送时刻时，用等宽空格补齐 " hh:mm"（6 字符），使播出列与有完整时间的行对齐；
   * 单元格需 white-space:pre，否则 HTML 会折叠连续空格（见 .u-air 样式）。 */
  if (!hasTime) return `${base}<text style="position: relative;left: 5px;color:#545454">--:--</text>`;
  const hh = airDate.getHours(), mm = airDate.getMinutes();
  const displayH = hh < 4 ? hh + 24 : hh;
  return `${base} ${pad(displayH)}:${pad(mm)}`;
}
const BG_LEVELS = [
  '#000000',
  '#121212',
  '#1e1e1e',
  '#2a2a2a',
  '#363636',
  '#424242',
  '#4e4e4e',
  '#5a5a5a',
  '#666666',
  '#727272',
  '#7e7e7e',
];
const BG_EMPTY_MIN_LEVEL = -1;

function align4(date) {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  if (date.getHours() < 4) d.setDate(d.getDate() - 1);
  return d;
}

function getBgLevel(airDate) {
  if (!airDate) return 9;
  const now = new Date();
  const today4 = new Date(align4(now));
  today4.setHours(4, 0, 0, 0);
  if (now < today4) today4.setDate(today4.getDate() - 1);
  const nowMs = now.getTime();
  const today4Ms = today4.getTime();
  const tomorrow4Ms = today4Ms + _1d;
  const t = airDate.getTime();
  if (t < today4Ms) return 0;
  if (t < nowMs) return 1;
  if (t < tomorrow4Ms + 0 * _1d) return 2;
  if (t < tomorrow4Ms + 1 * _1d) return 3;
  if (t < tomorrow4Ms + 2 * _1d) return 4;
  if (t < tomorrow4Ms + 3 * _1d) return 5;
  if (t < tomorrow4Ms + 4 * _1d) return 6;
  if (t < tomorrow4Ms + 5 * _1d) return 7;
  if (t < tomorrow4Ms + 6 * _1d) return 8;
  return 9;
}

function getBgByLevel(level, allowNegative) {
  const minLevel = allowNegative ? -1 : 0;
  if (level < minLevel) level = minLevel;
  if (level > 9) level = 9;
  return BG_LEVELS[level + 1];
}

function getBgByDate(airDate) {
  return getBgByLevel(getBgLevel(airDate), false);
}
function darkerColor(hex) {
  if (!hex) return hex;
  let r, g, b;
  if (hex.startsWith('#')) {
    const h = hex.slice(1);
    if (h.length === 3) { r = parseInt(h[0] + h[0], 16); g = parseInt(h[1] + h[1], 16); b = parseInt(h[2] + h[2], 16); }
    else { r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16); }
  } else if (hex.startsWith('rgb')) { const m = hex.match(/\d+/g); [r, g, b] = m.map(Number); }
  else return hex;
  const f = 0.55;
  return `rgb(${Math.max(0, Math.round(r * f))},${Math.max(0, Math.round(g * f))},${Math.max(0, Math.round(b * f))})`;
}
function dateKey(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
function parseDateKey(s) { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); }
function collectTrackingFromRows(rows) {
  const t = {};
  for (const r of rows) { if (!r.规则) continue; t[r.规则] = isDHHMM(r.资源) ? r.资源 : ''; }
  return t;
}

/* ===== 导入 / 富文本 ===== */
function importTableHtml(html) {
  const doc = document.implementation.createHTMLDocument('');
  doc.body.innerHTML = html;
  const table = doc.querySelector('table');
  if (!table) return [];
  const rows = [...table.querySelectorAll('tr')];
  if (rows.length < 2) return [];
  const headers = [...rows[0].querySelectorAll('td,th')].map(c => c.textContent.trim());
  const result = [];
  for (let i = 1; i < rows.length; i++) {
    const cells = [...rows[i].querySelectorAll('td,th')];
    if (!cells.length) continue;
    const obj = {}; let resourceCell = null;
    for (let j = 0; j < Math.min(headers.length, cells.length); j++) {
      const mapped = IMPORT_HEADER_ALIASES[headers[j]];
      if (!mapped) continue;
      const cell = cells[j];
      if (mapped === 'BGMID') {
        const { text, url } = splitBGMIDHtml(cell.innerHTML);
        obj.BGMID = text;
        if (url) obj.BGMIDURL = url;
      }
      else if (mapped === 'BGMIDURL') {
        const u = cell.textContent.trim();
        if (u) obj.BGMIDURL = u;
      }
      else if (mapped === '资源') resourceCell = cell;
      else obj[mapped] = cell.textContent.trim();
    }
    if (resourceCell) {
      const cellHtml = resourceCell.innerHTML;
      const linkMatch = cellHtml.match(/<a[^>]+href\s*=\s*["']([^"']+)["']/i);
      if (linkMatch) { if (!obj['规则']) obj['规则'] = decodeHtmlEntities(linkMatch[1]); }
      else { if (!obj['资源']) obj['资源'] = decodeHtmlEntities(resourceCell.textContent.trim()); }
    }
    if (Object.values(obj).some(v => v)) result.push(obj);
  }
  return result;
}
function cleanPastedHtml(html) {
  const tmp = document.createElement('div'); tmp.innerHTML = html;
  const result = [];
  function walk(node) {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) result.push(escapeHtml(child.textContent));
      else if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.tagName === 'A' && child.getAttribute('href')) {
          result.push(`<a href="${escapeAttr(decodeHtmlEntities(child.getAttribute('href')))}">${escapeHtml(child.textContent || '')}</a>`);
        } else if (child.tagName === 'BR') result.push('\n');
        else walk(child);
      }
    }
  }
  walk(tmp);
  return result.join('');
}
/* BGMID 现在存纯文本；这个函数只负责把可能的 HTML 转为纯文本。 */
function cleanBGMID(html) {
  if (!html) return '';
  const tmp = document.createElement('div');
  tmp.innerHTML = String(html);
  return (tmp.textContent || '').replace(/\s+/g, ' ').trim();
}

/* ===== Bangumi 定时更新 ===== */
function pad2(n) { return String(n).padStart(2, '0'); }
/* 与 BangumiHotkey 的 padNumber 规则一致：不足两位补 0，超过两位取末两位。 */
function bgmPadNumber(num, fill = 2) {
  const s = String(num ?? '').trim();
  if (!s || /^0+$/.test(s)) return '0'.repeat(fill);
  return s.length > fill ? s.slice(-fill) : s.padStart(fill, '0');
}
function parseBangumiSubject(html, subjectId) {
  const doc = document.implementation.createHTMLDocument('');
  doc.documentElement.innerHTML = html;
  let officialUrl = '';
  const infoItems = doc.querySelectorAll('#infobox li');
  for (const li of infoItems) {
    const span = li.querySelector('span');
    if (span && /官方网站/.test(span.textContent)) {
      const a = li.querySelector('a');
      if (a && a.href) { officialUrl = a.href; break; }
    }
  }
  if (!officialUrl) {
    const nameSingleA = doc.querySelector('.nameSingle a');
    if (nameSingleA && /^https?:\/\//i.test(nameSingleA.href)) officialUrl = nameSingleA.href;
  }
  let bgmName = '', bgmTrans = '';
  const nameA = doc.querySelector('h1.nameSingle a') || doc.querySelector('.nameSingle a[href^="/subject/"]');
  if (nameA) {
    const textContent = (nameA.textContent || '').trim();
    const titleAttr = (nameA.getAttribute('title') || '').trim();
    const cjkText = (textContent.match(/[\u4e00-\u9fff]/g) || []).length;
    const cjkTitle = (titleAttr.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cjkText > cjkTitle) { bgmTrans = textContent; bgmName = titleAttr || textContent; }
    else if (cjkTitle > cjkText) { bgmName = textContent; bgmTrans = titleAttr; }
    else { bgmName = textContent || titleAttr; bgmTrans = titleAttr || ''; }
  }
  let y = '0', md = '0000', eps = 0;
  /* 与 BangumiHotkey 统一：取“开始/放送”行的值节点，按 年|月|日|-|/ 拆分后各取末两位。
   * 2027年1月 -> ["2027","1",""] -> 27 / 0100；2026-10-04 -> 26 / 1004。 */
  for (const li of infoItems) {
    const span = li.querySelector('span');
    const label = span ? (span.textContent || '').trim() : '';
    if (!/开始|放送|上映日/.test(label) && !/开始|放送|上映日/.test((li.textContent || '').trim())) continue;
    const raw = (li.lastChild && (li.lastChild.textContent || li.lastChild.nodeValue)) || (li.textContent || '');
    const start = String(raw).trim().split(/年|月|日|-|\//);
    if (!/(^|\D)\d{4}(\D|$)/.test(start[0] || '')) continue;
    y = bgmPadNumber(start[0]);
    md = bgmPadNumber(start[1] ?? 0) + bgmPadNumber(start[2] ?? 0);
    /* MM00 存紧凑月份值（0100 -> 1、1000 -> 10）；显示层再补回 MM00。 */
    if (!(md % 100)) md = Math.floor(md / 100);
    break;
  }
  const prg = doc.querySelectorAll('.prg_list li');
  for (const ep of prg) { if (ep.classList.contains('subtitle')) break; eps++; }
  const bgmText = `${subjectId},${bgmName},${bgmTrans},${y},${md},${eps}`;
  const bgmUrl = officialUrl || '';
  return { id: subjectId, name: bgmName, trans: bgmTrans, bgmText, bgmUrl, bgmName, bgmTrans:bgmTrans||'', y:y||'', md:md||'', eps:eps||'', officialUrl:officialUrl||'' };
}
/* ===== subject 页 BGMID 信息行（从 BangumiHotkey 迁移过来） ===== */
const BGM_INFO_ATTR = 'data-acgrip-bgm-info';
function bgmInfoTextOf(info) {
  /* 解析层存紧凑月份值（1 / 10），显示层统一补回 0100 / 1000。 */
  const md = normalizeKai(info.md ?? 0);
  return `${info.id},${info.name || ''},${info.trans || ''},${info.y || ''},${md || ''},${info.eps || ''}`;
}
function parseBgmInfoLine(text) {
  const parts = String(text ?? '').trim().split(',');
  if (parts.length < 6 || !/^\d+$/.test(parts[0].trim())) return null;
  return {
    id: parts[0].trim(), name: parts[1].trim(), trans: parts[2].trim() || '',
    y: parts[3].trim() || '', md: parts[4].trim() || '', eps: parts[5].trim() || '',
  };
}
/* 确保 .nameSingle 下只有一条信息行；若旧 BangumiHotkey 仍留有无标记的同格式行，直接接管。 */
function upsertBgmInfoDisplay(info) {
  const host = document.querySelector('.nameSingle');
  if (!host) return null;
  for (const a of [...host.querySelectorAll('a')]) {
    if (!a.hasAttribute(BGM_INFO_ATTR) && /^\d+,/.test((a.textContent || '').trim())) a.remove();
  }
  let el = host.querySelector(`a[${BGM_INFO_ATTR}]`);
  if (!el) {
    el = document.createElement('a');
    el.setAttribute(BGM_INFO_ATTR, '1');
    host.appendChild(document.createElement('br'));
    host.appendChild(el);
  }
  el.textContent = bgmInfoTextOf(info);
  const url = String(info.bgmUrl || '').trim();
  if (url) el.href = url;
  else el.removeAttribute('href');
  return el;
}
function waitForBgmInfoLine(subjectId, timeout = 8 * _1s, interval = 150) {
  return bgHomeWaitForEl(() => {
    const host = document.querySelector('.nameSingle');
    if (!host) return null;
    return host.querySelector(`a[${BGM_INFO_ATTR}]`) ||
      [...host.querySelectorAll('a')].find(a => (a.textContent || '').trim().startsWith(subjectId + ','));
  }, timeout, interval);
}
/* 条目页是否已把该 subject 标为「在看」。
 * 真实 subject 页结构：#panelInterestWrapper 下 .interest_now.do / .SidePanel.do-border /
 * 已勾选的 #do（value=3）。部分页面/旧结构才有 .secTab 的 selected/focus。 */
function bgmSubjectMarkedWatching(doc = document) {
  if (!doc || !doc.querySelector) return false;
  const panel = doc.querySelector('#panelInterestWrapper, .panelInterestWrapper');
  if (panel) {
    const nowEl = panel.querySelector('.interest_now');
    if (nowEl) return nowEl.classList.contains('do') || /在看/.test((nowEl.textContent || '').trim());
    const borderEl = panel.querySelector('.SidePanel[class*="-border"]');
    if (borderEl) return borderEl.classList.contains('do-border');
    const checked = panel.querySelector('.collectType input[name="interest"]:checked');
    if (checked) return checked.id === 'do' || String(checked.value) === '3';
  }
  const links = [...doc.querySelectorAll('.secTab li a')];
  if (!links.length) return false;
  const a = links.find(x => /在看/.test((x.textContent || '').trim())) || links[2];
  if (!a) return false;
  return a.classList.contains('selected') || a.classList.contains('focus') ||
    (a.parentElement && a.parentElement.classList.contains('selected'));
}
/* 条目页是否已把该 subject 的「收藏状态」标为看过。
 * 只看收藏盒（.interest_now.collect / .SidePanel.collect-border / #collect:checked），
 * 绝不读集数标记（.epBtnWatched / #watchedeps），两者是互相独立的状态。 */
function bgmSubjectMarkedCollected(doc = document) {
  if (!doc || !doc.querySelector) return false;
  const panel = doc.querySelector('#panelInterestWrapper, .panelInterestWrapper');
  if (panel) {
    const nowEl = panel.querySelector('.interest_now');
    if (nowEl) return nowEl.classList.contains('collect') || /看过|读过|玩过|听过/.test((nowEl.textContent || '').trim());
    const borderEl = panel.querySelector('.SidePanel[class*="-border"]');
    if (borderEl) return borderEl.classList.contains('collect-border');
    const checked = panel.querySelector('.collectType input[name="interest"]:checked');
    if (checked) return checked.id === 'collect' || String(checked.value) === '2';
  }
  const links = [...doc.querySelectorAll('.secTab li a')];
  if (!links.length) return false;
  const a = links.find(x => /看过|读过|玩过|听过/.test((x.textContent || '').trim()));
  if (!a) return false;
  return a.classList.contains('selected') || a.classList.contains('focus') ||
    (a.parentElement && a.parentElement.classList.contains('selected'));
}
function rowIsEmpty(r) {
  if (!r) return true;
  const keys = ['下集','中文','名称','年','开播','放送','最大','初始','前季','更新','BGMID','BGMIDURL','资源','规则','延周','延日','已下载'];
  return keys.every(k => {
    const v = r[k];
    if (Array.isArray(v)) return v.length === 0;
    return String(v ?? '').trim() === '';
  });
}
/* 首页「在看」模块（#cloumnSubjectInfo）里的 subject id。
 * 以前是全页抓 /subject/ 链接（[class*=infoWrapper] 命中所有模块，兜底更是全页），
 * 于是「每日放送」「热门」「他人收藏」都被当成本人在看，凭空加出没在追的条目。
 * 现在只认 #cloumnSubjectInfo 里的 .epGird，每个 grid 只取它自己的条目链接。 */
function bgHomeSubjectIdsFromDoc(doc) {
  const col = (doc && typeof doc.getElementById === 'function') ? doc.getElementById('cloumnSubjectInfo') : null;
  if (!col) return { ids: [], ok: false, reason: 'no-column' };

  const ids = [];
  const seen = new Set();
  const push = (raw) => {
    const id = String(raw || '').trim();
    if (!id || !/^\d+$/.test(id) || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  const idOf = (a) => {
    if (!a) return '';
    const ds = a.dataset && a.dataset.subjectId;
    if (ds) return ds;
    const m = String(a.getAttribute('href') || '').match(/\/subject\/(\d+)/);
    return m ? m[1] : '';
  };

  const grids = col.querySelectorAll('.epGird');
  if (grids.length) {
    for (const g of grids) {
      push(idOf(
        g.querySelector('a[data-subject-id][href^="/subject/"]') ||
        g.querySelector('.tinyHeader a[href^="/subject/"]') ||
        g.querySelector('a.textTip[href^="/subject/"]') ||
        g.querySelector('a[href^="/subject/"]')
      ));
    }
    return { ids, ok: ids.length > 0, reason: ids.length ? 'grid' : 'grid-empty' };
  }

  /* 结构变动兜底：仍然只在这个容器内收链接，不再退回整页 */
  for (const a of col.querySelectorAll('a[href^="/subject/"]')) push(idOf(a));
  return { ids, ok: ids.length > 0, reason: ids.length ? 'links' : 'empty' };
}

async function fetchBangumiHomeIds() {
  const html = await $ajax.fetch('https://bangumi.tv/', null, 'GET');
  const doc = document.implementation.createHTMLDocument('');
  doc.documentElement.innerHTML = html;
  const r = bgHomeSubjectIdsFromDoc(doc);
  if (!r.ok) {
    console.warn(`[Bangumi] 首页未解析到「在看」条目（${r.reason}），本轮不新增任何行`);
  }
  return r;
}
async function fetchBangumiSubject(id) {
  const html = await $ajax.fetch(`https://bangumi.tv/subject/${id}`, null, 'GET');
  return parseBangumiSubject(html, id);
}
async function autoUpdateFromBangumi() {
  const u = getUpdated();
  if (Date.now() - u.bangumi < BANGUMI_INTERVAL) return;
  setUpdated({ bangumi: Date.now() });
  let homeResult;
  try { homeResult = await fetchBangumiHomeIds(); }
  catch (e) {
    console.error('fetchBangumiHomeIds failed:', e);
    /* 网络失败：1 小时后再试，别把 24h 的计时直接耗掉 */
    setUpdated({ bangumi: Date.now() - BANGUMI_INTERVAL + _1h });
    return;
  }
  /* 没解析到「在看」模块：一行都不新增（宁可这次不加，也不能加错），1 小时后再试 */
  if (!homeResult.ok) {
    setUpdated({ bangumi: Date.now() - BANGUMI_INTERVAL + _1h });
    return;
  }
  const bd = getValue('bangumiData') ?? { rows: [], delay: { rows: [] } };
  if (!Array.isArray(bd.rows)) bd.rows = [];
  const existingIds = new Set();
  for (const r of bd.rows) { const bid = getBgmIdFromBGMID(r.BGMID); if (bid) existingIds.add(bid); }
  let added = 0, i = 0;
  for (const id of homeResult.ids) {
    showToast(`正在从 Bangumi 更新…${i++}/${homeResult.ids}`);
    if (existingIds.has(id)) continue;

    try {
      const info = await fetchBangumiSubject(id);
      let target = null;
      if (bd.rows.length && rowIsEmpty(bd.rows[bd.rows.length - 1])) target = bd.rows[bd.rows.length - 1];
      if (!target) { target = {}; bd.rows.push(target); }
      Object.assign(target, {
        下集: '01', 中文: '', 名称: '', 年: '', 开播: '', 放送: '', 最大: '', 初始: '', 前季: '', 更新: '',
        BGMID: info.bgmText, BGMIDURL: info.bgmUrl || '',
        资源: '', 规则: '', 延周: '', 延日: '', 已下载: [],
      });
      existingIds.add(id); added++;
    } catch (e) { console.error('fetchBangumiSubject failed:', id, e); }
    await sleep(_1s);
  }
  if (added) {
    setValue('bangumiData', bd);
    console.log(`[Bangumi] 在看 ${homeResult.ids.length} 个，新增 ${added} 行`);
  } else {
    console.log(`[Bangumi] 在看 ${homeResult.ids.length} 个，均已存在，无新增`);
  }
}
async function autoUpdateQuarter() {
  const now = new Date();
  const month = now.getMonth() + 1;
  if (![1, 4, 7, 10].includes(month)) return;
  const qKey = `${now.getFullYear()}-Q${Math.floor((month - 1) / 3) + 1}`;
  if (getUpdated().quarter === qKey) return;
  setUpdated({ quarter: qKey });
  const bd = getValue('bangumiData') ?? { rows: [], delay: { rows: [] } };
  if (!Array.isArray(bd.rows)) bd.rows = [];
  let changed = false;
  for (const r of bd.rows) {
    const bgmId = getBgmIdFromBGMID(r.BGMID);
    if (!bgmId) continue;
    const parsed = parseBGMID(r.BGMID);
    const missCN = !String(parsed.中文 ?? '').trim();
    const missYear = bgmDateLooksMissing(parsed.年);
    const missKai = bgmDateLooksMissing(parsed.开播);
    const missMax = !String(parsed.最大 ?? '').trim();
    const missUrl = !String(r.BGMIDURL ?? '').trim() && !extractFirstUrl(r.BGMID);
    if (!(missCN || missYear || missKai || missMax || missUrl)) continue;
    try {
      const info = await fetchBangumiSubject(bgmId);
      r.BGMID = info.bgmText;
      if (info.bgmUrl) r.BGMIDURL = info.bgmUrl;
      else delete r.BGMIDURL;
      changed = true;
    } catch (e) { console.error('quarter update failed:', bgmId, e); }
    await sleep(_1s);
  }
  if (changed) setValue('bangumiData', bd);
}
/* 手动「更新」时回刷已有行的 Bangumi 元数据：
 * 只处理年/开播仍是 0/0000 的条目，避免覆盖已经解析好的行。 */
async function refreshExistingBgmInfo() {
  const bd = getValue('bangumiData');
  if (!bd || !Array.isArray(bd.rows)) return 0;
  const seen = new Set();
  const targets = [];
  for (const r of bd.rows) {
    const id = getBgmIdFromBGMID(r.BGMID);
    if (!id || seen.has(id)) continue;
    const parsed = parseBGMID(r.BGMID);
    if (!bgmDateLooksMissing(parsed.年) && !bgmDateLooksMissing(parsed.开播)) continue;
    seen.add(id);
    targets.push({ row: r, id });
  }
  let changed = 0;
  for (const { row, id } of targets) {
    try {
      const info = await fetchBangumiSubject(id);
      const urlChanged = info.bgmUrl && String(row.BGMIDURL ?? '').trim() !== info.bgmUrl;
      if (row.BGMID !== info.bgmText || urlChanged) {
        row.BGMID = info.bgmText;
        if (info.bgmUrl) row.BGMIDURL = info.bgmUrl;
        changed++;
      }
    } catch (e) { console.error('[Bangumi] 已有条目元数据刷新失败', id, e); }
    await sleep(_1s);
  }
  if (changed) setValue('bangumiData', bd);
  return changed;
}
async function updateFromBangumiSubjectPage() {
  const m = window.location.href.match(/\/subject\/(\d+)/);
  if (!m) return;
  const subjectId = m[1];

  /* subject 页可能异步渲染：先等标题容器，再按统一规则解析并补上信息行。 */
  await bgHomeWaitForEl(() => document.querySelector('.nameSingle'), 12 * _1s, 200);
  const info = parseBangumiSubject(document.documentElement.innerHTML, subjectId);
  upsertBgmInfoDisplay(info);

  /* 等待信息行就绪（兼容旧 BangumiHotkey 先插入的情况），以页面最终信息行为准回写。 */
  const lineEl = await waitForBgmInfoLine(subjectId, 8 * _1s, 150);
  const lineText = (lineEl && (lineEl.textContent || '').trim()) || info.bgmText;
  const parsedLine = parseBgmInfoLine(lineText);
  const bgmText = parsedLine ? lineText : info.bgmText;
  const bgmUrl = (lineEl && lineEl.getAttribute('href')) || info.bgmUrl || '';
  console.log('[SubjectPage] BGMID 信息行', subjectId, bgmText);

  const bd = getValue('bangumiData');
  if (!bd || !Array.isArray(bd.rows)) return;

  /* 收藏盒标为「看过」：直接移除该 subject 在表格中的全部记录。
   * 判定只依据收藏状态（bgmSubjectMarkedCollected），与单集 watched 标记无关；
   * 信息行已在上面补写，删除不受元数据回写影响。 */
  if (bgmSubjectMarkedCollected(document)) {
    const before = bd.rows.length;
    /* 不硬删除：整行移入脏数据区（带移除时间），正式 rows 中立刻移除，
     * 因此显示/计算都不再参与；满 3 个月后由 loadDatas 真正清除。
     * 延周此刻不动，等面板显示或延周计算时再按主记录是否仍存在清理。 */
    const removedRows = bd.rows.filter(row => getBgmIdFromBGMID(row.BGMID) === subjectId);
    bd.rows = bd.rows.filter(row => getBgmIdFromBGMID(row.BGMID) !== subjectId);
    const removed = before - bd.rows.length;
    if (removed) {
      const at = Date.now();
      const trash = ensureTrash(bd);
      for (const row of removedRows) trash.rows.push({ removedAt: at, data: row });
      pruneExpiredTrash(bd, at);
      setValue('bangumiData', bd);
      console.log('[SubjectPage] 已标为看过，移入脏数据区', subjectId, `(移除 ${removed} 行；保留 ${TRASH_TTL_MS / _1d} 天)`,
        removedRows.map(r => `${r.规则 || ''} | ${r.BGMID || ''}`).join(' ; '));
      showToast(`已移除看过的条目（${removed} 行，保留 90 天可恢复）`);
    } else {
      console.log('[SubjectPage] 已标为看过，表格无对应记录', subjectId);
    }
    return;
  }

  let changed = false;
  let added = false;
  let rowCount = 0;
  let target = null;
  for (const row of bd.rows) {
    const id = getBgmIdFromBGMID(row.BGMID);
    if (id !== subjectId) continue;
    target = row;
    rowCount++;
    if (row.BGMID !== bgmText || (row.BGMIDURL || '') !== bgmUrl) {
      row.BGMID = bgmText;
      if (bgmUrl) row.BGMIDURL = bgmUrl;
      else delete row.BGMIDURL;
      changed = true;
    }
  }

  /* 表格没有但该条目已标为「在看」：与首页在看模块一致，直接新增一行。 */
  if (!target && bgmSubjectMarkedWatching(document)) {
    if (bd.rows.length && rowIsEmpty(bd.rows[bd.rows.length - 1])) target = bd.rows[bd.rows.length - 1];
    else { target = {}; bd.rows.push(target); }
    Object.assign(target, {
      下集: '01', 中文: '', 名称: '', 年: '', 开播: '', 放送: '', 最大: '', 初始: '', 前季: '', 更新: '',
      BGMID: bgmText, 资源: '', 规则: '', 延周: '', 延日: '', 已下载: [],
    });
    if (bgmUrl) target.BGMIDURL = bgmUrl;
    else delete target.BGMIDURL;
    rowCount++; changed = true; added = true;
    console.log('[SubjectPage] 新增在看条目', subjectId, bgmText);
  } else if (!target) {
    console.log('[SubjectPage] 表格无此行且未标为在看，跳过新增', subjectId);
  }

  if (changed) {
    setValue('bangumiData', bd);
    console.log('[SubjectPage] 已更新 BGMID', subjectId, `(影响 ${rowCount} 行)`);
    showToast(added ? `已新增条目信息（${rowCount} 行）` : `已更新条目信息（${rowCount} 行）`);
  } else {
    console.log('[SubjectPage] 无需更新', subjectId);
  }
}
/* 表格列定义（唯一来源）：[表头, 宽度, 约束]
 *  约束 'pin'：width / min-width / max-width 全部 !important，列宽完全固定
 *       'lock'：锁 width / max-width，内容不会把列撑宽
 *       'min' ：只锁 min-width，内容多时可以自行变宽
 *       省略   ：只给表头 th 写内联宽度
 * 表头宽度和列宽 CSS 都由这份数组生成，调整宽度只改这里。 */
const headerCols = [
  ['名称', '210px', 'pin'], ['资源', '76px', 'lock'],
  ['下集', '36px'], ['总集', '36px'], ['播出', '135px', 'lock'],
  ['延周', '36px'], ['延日', '36px'], ['BGMID', '100px', 'pin'],
  ['名称', '64px', 'lock'], ['中文', '64px'],
  ['年', '36px'], ['开播', '46px', 'min'], ['放送', '46px', 'min'], ['最大', '36px'],
  ['更新', '36px'], ['初始', '36px'], ['前季', '36px'], ['记录', '38px'],
];

/* 由 headerCols 生成列宽 CSS（阈值写死的行宽规则据此淘汰，避免同一宽度两处维护） */
function buildColumnWidthCss(cols) {
  const rules = [];
  cols.forEach(([, w, mode], i) => {
    const px = parseInt(w, 10) || 0;
    if (!px || !mode) return;
    const decl = [];
    if (mode === 'pin' || mode === 'lock') decl.push(`width: ${px}px !important`);
    if (mode === 'pin' || mode === 'min') decl.push(`min-width: ${px}px !important`);
    if (mode === 'pin' || mode === 'lock') decl.push(`max-width: ${px}px !important`);
    const n = i + 1;
    rules.push(`#gmEditOverlay .u-main-table th:nth-child(${n}), #gmEditOverlay .u-main-table td:nth-child(${n}) { ${decl.join('; ')}; }`);
  });
  return rules.join('\n    ');
}

/* ============ 编辑对话框 ============ */
function showEditDialog() {
  /* SPA/Turbolinks 换过 body、或脚本被重载过：旧 overlay 已不在文档里，
   * 先清掉失效的闭包与监听，否则 _gmEditShow() 只是给游离节点设 display，看不见任何东西 */
  if (_gmEditOverlay && !_gmEditOverlay.isConnected) cleanupStalePanel();
  if (_gmEditShow) { _gmEditShow(); return; }
  const orphan = document.getElementById('gmEditOverlay');
  if (orphan) orphan.remove();          /* 没有配套闭包的僵尸节点，删掉重建 */

  let bd = getValue('bangumiData') ?? { rows: [], delay: { rows: [] } };
  /* 面板要显示延周表，属于「用到延周」：此时清理主记录已无对应条目的延周行。 */
  try {
    if (pruneOrphanDelayRows(bd)) setValue('bangumiData', bd);
  } catch (e) { console.error('[脏数据] 面板延周清理失败', e); }
  let draftLast = null;
  try {
    const draftRaw = localStorage.getItem('acgrip_draft_edit');
    if (draftRaw) {
      const draft = JSON.parse(draftRaw);
      if (draft && Array.isArray(draft.rows) && draft.rows.length) {
        bd = { rows: draft.rows, delay: draft.delay || { rows: [] } };
        draftLast = draft.last || null;
      }
    }
  } catch {}

  const storedRows = Array.isArray(bd.rows) ? bd.rows.map(r => ({ ...r })) : [];
  const storedLastData = getValue(LAST_KEY);
  const storedLast = draftLast?.id ?? ((storedLastData && typeof storedLastData === 'object') ? (storedLastData.id ?? '') : '');
  const storedLastDownload = draftLast?.match ?? ((storedLastData && typeof storedLastData === 'object') ? (storedLastData.match ?? '') : '');
  const storedLastViewed = draftLast?.viewed ?? ((storedLastData && typeof storedLastData === 'object') ? (storedLastData.viewed ?? '') : '');
  const oldTrackingKeys = new Set(Object.keys(collectTrackingFromRows(storedRows)));
  let delayData = { rows: [] };
  if (bd.delay && Array.isArray(bd.delay.rows)) delayData = { rows: bd.delay.rows };

  const overlay = cE('div');
  overlay.id = 'gmEditOverlay';
  overlay.style.cssText = `position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.8);z-index:1000;display:flex;justify-content:center;align-items:center;color-scheme:dark;box-sizing:border-box;`;
  let hideDialog = () => {};
  const dialog = cE('div');
  dialog.style.cssText = `background:#1e1e1e;color:#d4d4d4;padding:12px;border-radius:8px;width:max-content;max-width:calc(100vw - 40px);max-height:calc(100vh - 20px);overflow:hidden;display:flex;flex-direction:column;box-shadow:0 4px 12px rgba(0,0,0,0.6);border:1px solid #333;box-sizing:border-box;`;
  const styleTag = cE('style');
  styleTag.textContent = `
    #gmEditOverlay .u-main-table td:nth-child(6) input,
    #gmEditOverlay .u-main-table td:nth-child(7) input,
    #gmEditOverlay .u-main-table td:nth-child(9) input,
    #gmEditOverlay .u-main-table td:nth-child(10) input,
    #gmEditOverlay .u-main-table td:nth-child(11) input,
    #gmEditOverlay .u-main-table td:nth-child(12) input,
    #gmEditOverlay .u-main-table td:nth-child(13) input,
    #gmEditOverlay .u-main-table td:nth-child(14) input,
    #gmEditOverlay .u-main-table td:nth-child(15) input,
    #gmEditOverlay .u-main-table td:nth-child(16) input,
    #gmEditOverlay .u-main-table td:nth-child(17) input,
    #gmEditOverlay .u-main-table td:nth-child(18) textarea.u-downloaded { color: #8F8F8F; }

    #gmEditOverlay .u-main-table td:nth-child(9) input::placeholder,
    #gmEditOverlay .u-main-table td:nth-child(10) input::placeholder,
    #gmEditOverlay .u-main-table td:nth-child(11) input::placeholder,
    #gmEditOverlay .u-main-table td:nth-child(12) input::placeholder,
    #gmEditOverlay .u-main-table td:nth-child(13) input::placeholder,
    #gmEditOverlay .u-main-table td:nth-child(14) input::placeholder { color: #545454; }

    #gmEditOverlay, #gmEditOverlay * { color-scheme: dark; font-size: 12pt; }
    #gmEditOverlay { color:#d4d4d4; }
    #gmEditOverlay h2 { font-size: 15pt; margin: 0 0 6px 0; display:flex; align-items:center; }
    #gmEditOverlay .info-icon { display:inline-block; margin-left:8px; cursor:help; color:#66c6ff; font-size:13pt; user-select:none; }

    #gmEditOverlay button { background:#2d2d2d; color:#d4d4d4; border:1px solid #444; border-radius:4px; cursor:pointer; padding:2px 10px; font-size: 12pt; line-height: 1.3; }
    #gmEditOverlay button:hover { background:#3a3a3a; }

    #gmEditOverlay input,
    #gmEditOverlay select { background:#252525; color:#d4d4d4; border:1px solid #444; font-size: 12pt; }
    #gmEditOverlay textarea { color:#d4d4d4; border:1px solid #444; font-size: 12pt; }
    #gmEditOverlay input:focus, #gmEditOverlay textarea:focus { outline:1px solid #555; }
    #gmEditOverlay .hint { color:#909090; font-size: 11pt; line-height: 1.5; }

    #gmEditOverlay table.u-main-table { border-collapse: collapse; table-layout: fixed; width: max-content; }
    #gmEditOverlay table.u-main-table th {
      padding:0 2px; border-right:1px solid #444; background:#000000; color:#cfcfcf;
      height:22px; white-space:nowrap; position:sticky; top:0; z-index:10;
      overflow:hidden; text-overflow:ellipsis; font-size: 12pt; line-height: 22px;
    }
    #gmEditOverlay .divider-row td { border-left: 1px solid #444; }

    #gmEditOverlay table.u-main-table thead th:first-child {
      left: 0;
      z-index: 15;
      will-change: transform;
      transform: translateZ(0);
    }
    #gmEditOverlay table.u-main-table tbody td.u-cell:first-child {
      position: sticky;
      left: 0;
      z-index: 3;
      will-change: transform;
      transform: translateZ(0);
      display: block;
      border: 0;
    }
    #gmEditOverlay .divider-row td { padding: 0; position: relative; z-index: 1; }
    #gmEditOverlay .divider-row .divider-inner {
      position: sticky;
      left: 0;
      z-index: 1;
      display: block;
      width: max-content;
      padding: 2px 8px;
      font-weight: bold;
      font-size: 12pt;
      line-height: 22px;
      white-space: nowrap;
      will-change: transform;
      transform: translateZ(0);
    }

    #gmEditOverlay .u-cell {
      padding:0 1px; border:1px solid #333; height:22px; max-height:22px;
      overflow:hidden; white-space:nowrap; vertical-align:middle; text-overflow:ellipsis;
      color:#d4d4d4; font-size: 12pt; line-height: 22px; position: relative; z-index: 2;
    }
    #gmEditOverlay .u-cell input {
      width:100%; height:20px; line-height:20px; padding:0 1px; box-sizing:border-box;
      border:none; outline:none; background:transparent; color:#d4d4d4;
      text-overflow:ellipsis; font-size: 12pt; font-family: inherit;
    }
    #gmEditOverlay .u-cell input:focus { background:#2f2f2f; }
    #gmEditOverlay .u-cell.c-total, #gmEditOverlay .u-cell.c-air { text-align:center; font-weight:bold; }
    /* 播出列用空格补齐缺失的 hh:mm：必须保留连续空格，否则 HTML 会折叠为单个空格 */
    #gmEditOverlay .u-cell.c-air { white-space: pre; text-align: left;}
    #gmEditOverlay .u-cell.c-downloaded { color: #9ac; }
    #gmEditOverlay .u-cell input.u-extd.extd-formula {
      font-weight: bold;
    }
    #gmEditOverlay .u-cell input.u-name,
    #gmEditOverlay .u-cell input.u-cn,
    #gmEditOverlay .u-cell input.u-update {
      text-align: left !important;
      direction: ltr !important;
      unicode-bidi: plaintext !important;
      text-overflow: ellipsis;
      overflow: hidden;
      white-space: nowrap;
      padding-left: 2px;
      padding-right: 2px;
    }
    #gmEditOverlay .u-cell.editing-expand input.u-name,
    #gmEditOverlay .u-cell.editing-expand input.u-cn,
    #gmEditOverlay .u-cell.editing-expand input.u-update {
      text-align: left !important;
      direction: ltr !important;
      unicode-bidi: plaintext !important;
    }

    #gmEditOverlay .hl-end { color: #B966FE !important; font-weight:bold; }
    #gmEditOverlay .hl-warn { color: #FFC000 !important; font-weight:bold; }
    #gmEditOverlay input.hl-warn,
    #gmEditOverlay td.hl-warn input {
      color: #FFC000 !important;
      font-weight: bold !important;
    }
    #gmEditOverlay .u-res-display a .hl-warn,
    #gmEditOverlay .u-res-display .hl-warn {
      color: #FFC000 !important;
      font-weight: bold !important;
    }

    #gmEditOverlay a { color: inherit !important; text-decoration: underline; }
    #gmEditOverlay .u-res-display a[href],
    #gmEditOverlay .u-bgmid-display[href] { cursor: pointer; }
    #gmEditOverlay .from-default { font-weight: bold; }
    /* 手动输入覆盖了非空默认值（BGMID 解析值）的格子加粗。 */
    #gmEditOverlay .u-main-table td.override-default input { font-weight: bold; }

    #gmEditOverlay .u-res-display { cursor:default; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; }
    #gmEditOverlay .u-res-edit-btn { cursor:pointer; background:none; border:none; padding:0 2px; flex-shrink:0; color:#ccc; font-size: 12pt; line-height: 20px; }
    #gmEditOverlay .u-res-display-layer,
    #gmEditOverlay .u-res-edit-layer { display:flex; gap:2px; align-items:center; height:100%; width:100%; }
    #gmEditOverlay .u-cell.u-combined { position: relative; }
    #gmEditOverlay .u-cell.u-combined:focus { outline: 1px solid #4a9eff; outline-offset: -2px; }
    #gmEditOverlay .u-cell.u-combined.editing { overflow: visible; z-index: 20; }
    #gmEditOverlay .u-cell.u-combined.editing .u-res-edit-layer {
      position: absolute; left: 0; top: 0; min-width: 100%; z-index: 30;
      background: #1e1e1e; border: 1px solid #4a9eff; padding: 0 2px;
      border-radius: 3px; box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box; height: 22px;
    }
    #gmEditOverlay .u-cell.u-combined.u-focus-expand {
      overflow: visible;
      z-index: 20;
    }
    /* 普通列（名称 raw / 中文 / 更新）聚焦展开：也要解除 overflow，否则 input 溢出部分被裁剪，
     * 内容短时恰好落在 td 外 → 视觉上完全空白。 */
    #gmEditOverlay .u-cell.u-focus-expand {
      overflow: visible;
      z-index: 20;
    }
    #gmEditOverlay .u-cell.u-combined.u-focus-expand .u-res-display-layer {
      position: absolute;
      left: 0;
      top: 0;
      min-width: 100%;
      width: max-content;
      max-width: calc(100vw - 80px);
      z-index: 30;
      background: #1e1e1e;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box;
      height: auto;
      overflow: visible;
      padding: 2px 4px;
      display: flex;
      flex-direction: row;
      align-items: flex-start;
      gap: 4px;
    }
    #gmEditOverlay .u-cell.u-combined.u-focus-expand .u-res-display-layer > .u-res-display,
    #gmEditOverlay .u-cell.u-combined.u-focus-expand .u-res-display-layer > .u-res-display a {
      white-space: pre-wrap;
      word-break: break-all;
      overflow: visible;
      text-overflow: clip;
      cursor: text;
      flex: 1 1 auto;
      min-width: 0;
    }
    #gmEditOverlay .u-cell.u-combined.u-focus-expand .u-res-display-layer > a.u-res-display[href] {
      cursor: pointer;
    }
    #gmEditOverlay .u-res-edit-layer input {
      height:20px; line-height:20px; padding:0 2px; box-sizing:border-box;
      border:1px solid #444; background:#252525; color:#d4d4d4; outline:none;
      font-size: 12pt; font-family: inherit;
    }
    #gmEditOverlay .u-res-edit-layer input.u-res { width:60px; flex-shrink:0; }
    #gmEditOverlay .u-res-edit-layer input.u-rule { flex:1; min-width:0; }

    /* ===== BGMID 复合单元格（文本 + URL） ===== */
    #gmEditOverlay .c-bgmid.u-combined { position: relative; }
    #gmEditOverlay .c-bgmid .u-res-display-layer { display:flex; align-items:center; gap:2px; height:100%; width:100%; }
    #gmEditOverlay .c-bgmid .u-bgmid-display {
      overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      flex: 1; min-width: 0;
      color: inherit;
      text-decoration: underline;
    }
    #gmEditOverlay .c-bgmid .u-bgmid-display:not([href]) {
      text-decoration: none;
      cursor: default;
    }
    #gmEditOverlay .c-bgmid.editing .u-bgmid-edit-layer {
      position: absolute; left: 0; top: 0; min-width: 260px; z-index: 30;
      background: #1e1e1e; border: 1px solid #4a9eff; padding: 4px;
      border-radius: 3px; box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box;
      display: flex; flex-direction: column; gap: 4px;
    }
    #gmEditOverlay .c-bgmid .u-bgmid-text-input,
    #gmEditOverlay .c-bgmid .u-bgmid-url-input {
      width: 100%; box-sizing: border-box;
      height: 20px; line-height: 20px; padding: 0 2px;
      border: 1px solid #444; background: #252525; color: #d4d4d4; font-size: 12pt; font-family: inherit;
    }

    #gmEditOverlay .u-cell.editing-expand {
      overflow: visible;
      z-index: 20;
    }
    #gmEditOverlay .u-cell.editing-expand input,
    #gmEditOverlay .u-cell.editing-expand select,
    #gmEditOverlay .u-cell.u-focus-expand input {
      position: absolute;
      right: 0;
      left: auto;
      top: 0;
      height: auto;
      min-height: 22px;
      max-height: 40vh;
      background: #1e1e1e;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box;
      padding: 2px 4px;
      z-index: 30;
      color: #d4d4d4;
      font-size: 12pt;
      font-family: inherit;
      outline: none;
      overflow: auto;
      text-overflow: clip;
      white-space: pre-wrap;
      word-break: break-all;
    }
    /* 名称 / 中文 / 更新：聚焦时展开为完整宽度（非编辑态） */
    #gmEditOverlay .u-cell.u-focus-expand input.u-name,
    #gmEditOverlay .u-cell.u-focus-expand input.u-cn,
    #gmEditOverlay .u-cell.u-focus-expand input.u-update {
      position: absolute;
      right: 0;
      left: auto;
      top: 0;
      height: auto;
      min-height: 22px;
      background: #1e1e1e;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box;
      padding: 2px 4px;
      z-index: 30;
      color: #d4d4d4;
      font-size: 12pt;
      font-family: inherit;
      outline: none;
      overflow: hidden;
      text-overflow: clip;
      white-space: pre;
    }
    #gmEditOverlay .u-cell.c-bgmid { overflow: visible; }
    #gmEditOverlay .u-cell.editing-expand textarea {
      position: absolute;
      left: 0;
      top: 0;
      width: auto;
      min-width: 80px;
      height: auto;
      min-height: 22px;
      line-height: 1.4;
      padding: 2px 4px;
      background: #1e1e1e;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      box-sizing: border-box;
      resize: none;
      overflow: hidden;
      white-space: pre;
      z-index: 30;
      color: #d4d4d4;
      font-size: 12pt;
      font-family: inherit;
      outline: none;
    }

    #gmEditOverlay .divider-row td { user-select:none; color:#cfcfcf; font-weight:bold; font-size: 12pt; }

    #gmEditOverlay tr.row-selected .u-cell:first-child { box-shadow: inset 2px 0 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top .u-cell:first-child { box-shadow: inset 2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-bottom .u-cell:first-child { box-shadow: inset 2px 0 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top.sel-bottom .u-cell:first-child { box-shadow: inset 2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected .u-cell:last-child { box-shadow: inset -2px 0 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top .u-cell:last-child { box-shadow: inset -2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-bottom .u-cell:last-child { box-shadow: inset -2px 0 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top.sel-bottom .u-cell:last-child { box-shadow: inset -2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top .u-cell:not(:first-child):not(:last-child) { box-shadow: inset 0 2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-bottom .u-cell:not(:first-child):not(:last-child) { box-shadow: inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.row-selected.sel-top.sel-bottom .u-cell:not(:first-child):not(:last-child) { box-shadow: inset 0 2px 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    /* 时间分隔行（colSpan 整行、无 .u-cell）的选中轮廓 */
    #gmEditOverlay tr.divider-row.row-selected > td { box-shadow: inset 2px 0 0 0 #4a9eff, inset -2px 0 0 0 #4a9eff; }
    #gmEditOverlay tr.divider-row.row-selected.sel-top > td { box-shadow: inset 2px 0 0 0 #4a9eff, inset -2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff; }
    #gmEditOverlay tr.divider-row.row-selected.sel-bottom > td { box-shadow: inset 2px 0 0 0 #4a9eff, inset -2px 0 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay tr.divider-row.row-selected.sel-top.sel-bottom > td { box-shadow: inset 2px 0 0 0 #4a9eff, inset -2px 0 0 0 #4a9eff, inset 0 2px 0 0 #4a9eff, inset 0 -2px 0 0 #4a9eff; }
    #gmEditOverlay .u-cell.c-disp:focus,
    #gmEditOverlay .u-cell.c-total:focus,
    #gmEditOverlay .u-cell.c-air:focus {
      outline: 1px solid #4a9eff;
      outline-offset: -2px;
    }
    /* 首列（名称 display）聚焦浮层：显示完整名称（通常被 ellipsis 截断） */
    #gmEditOverlay .u-cell.c-disp.u-focus-expand {
      overflow: visible;
      z-index: 20;
    }
    #gmEditOverlay .u-disp-float {
      position: absolute;
      left: 0;
      top: 0;
      z-index: 30;
      background: #1e1e1e;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      padding: 2px 4px;
      min-width: 100%;
      width: max-content;
      overflow: visible;
      white-space: pre-wrap;
      word-break: break-all;
      font-size: 12pt;
      font-family: inherit;
      color: #d4d4d4;
      box-sizing: border-box;
      line-height: 1.4;
    }
    ${buildColumnWidthCss(headerCols)}

    #gmEditOverlay .u-cell textarea.u-downloaded {
      width: 100%;
      height: 20px;
      line-height: 20px;
      padding: 0 1px;
      box-sizing: border-box;
      border: none;
      outline: none;
      background: transparent !important;
      color: #8F8F8F;
      font-size: 12pt;
      font-family: inherit;
      text-align: left;
      resize: none;
      overflow: hidden;
      white-space: pre;
      display: block;
    }
    #gmEditOverlay .u-cell textarea.u-downloaded:focus {
      background: #2f2f2f !important;
      text-align: left;
    }
    #gmEditOverlay .u-cell.c-downloaded { overflow: visible; }
    #gmEditOverlay .u-cell.c-downloaded.editing-expand textarea.u-downloaded,
    #gmEditOverlay .u-cell.c-downloaded.u-focus-expand textarea.u-downloaded {
      position: absolute;
      left: 0;
      top: 0;
      width: auto;
      min-width: 80px;
      height: auto;
      min-height: 22px;
      line-height: 1.4;
      padding: 2px 4px;
      background: #1e1e1e !important;
      border: 1px solid #4a9eff;
      border-radius: 3px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.8);
      resize: none;
      overflow: hidden;
      white-space: pre;
      z-index: 30;
      text-align: left;
    }
    #gmEditOverlay .u-cell.cell-temp-edited { background: #1a2f5a !important; }
    #gmEditOverlay .u-cell.cell-temp-edited textarea.u-downloaded { background: transparent !important; }

    #gmEditOverlay #lastTableHost { background:#242424; border:1px solid #3a3a3a; border-radius:4px; padding:6px 8px; }
    #gmEditOverlay #lastTableHost table { border-collapse:collapse; width:100%; }
    #gmEditOverlay #lastTableHost th { background:#2a2a2a; color:#cfcfcf; border:1px solid #444; padding:2px 6px; font-size:12pt; text-align:left; }
    #gmEditOverlay #lastTableHost td { border:1px solid #333; padding:2px; }
    #gmEditOverlay #lastTableHost input.last-temp-edited {
      background: #1a2f5a !important;
    }
    #gmEditOverlay #delayTableHost { background:#1a1a1a; border:1px solid #3a3a3a; }
    #gmEditOverlay #delayTableHost th { background:#2a2a2a !important; color:#cfcfcf !important; border:1px solid #444 !important; padding: 2px 4px; }
    #gmEditOverlay #delayTableHost td { background:#1f1f1f !important; border:1px solid #333 !important; padding: 2px 4px; }
    #gmEditOverlay #delayTableHost tr.delay-sub td { background:#232323 !important; }
    #gmEditOverlay #delayTableHost input { background:#252525; color:#d4d4d4; border:1px solid #444; }
    /* 延时表"名称/排除"：高度填满所在 td；文本自动折行；非编辑态超过 3 行截断显示省略号 */
    #gmEditOverlay #delayTableHost td.delay-cell { position: relative; padding: 0 !important; }
    #gmEditOverlay #delayTableHost td.delay-cell > .delay-field {
      position: absolute; inset: 0;
      box-sizing: border-box;
      min-height: 1.6em;
      padding: 2px 4px;
      font-size: 12pt; line-height: 1.3;
      color: #d4d4d4; background: #252525;
      white-space: pre-wrap;
      word-break: break-word;
      overflow-wrap: anywhere;
      overflow: hidden;
      cursor: text;
      outline: none;
    }
    #gmEditOverlay #delayTableHost td.delay-cell > .delay-field:not(:focus) {
      display: -webkit-box;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 3;
      text-overflow: ellipsis;
    }
    #gmEditOverlay #delayTableHost td.delay-cell > .delay-field:focus {
      display: block;
      overflow: auto;
      outline: 1px solid #4a90d9;
    }
    #gmEditOverlay #delayTableHost .delay-name.no-match {
      color: #FFC000 !important;
      font-weight: bold !important;
      background: #2a2418 !important;
    }
    body.acgrip-split { overflow-x: hidden !important; }
    body.acgrip-split > header.navbar,
    body.acgrip-split > header.navbar > .container,
    body.acgrip-split > .container,
    body.acgrip-split > .footer {
      width: 50vw !important;
      max-width: 50vw !important;
      box-sizing: border-box;
    }
    body.acgrip-split > header.navbar > .container,
    body.acgrip-split > .container {
      margin-left: 0 !important;
      margin-right: auto !important;
      padding-left: 12px !important;
      padding-right: 12px !important;
    }
    /* 新版（2026-12）页面为 Vue 单页：主体是 #app > div > main，header 在 #app 内 */
    body.acgrip-split > #app {
      width: 50vw !important;
      max-width: 50vw !important;
      box-sizing: border-box;
    }
    body.acgrip-split > #app header.sticky {
      width: 50vw !important;
      max-width: 50vw !important;
      box-sizing: border-box;
    }
    body.acgrip-split > #app main {
      width: 50vw !important;
      max-width: 50vw !important;
      margin-left: 0 !important;
      margin-right: auto !important;
      padding-left: 12px !important;
      padding-right: 12px !important;
      box-sizing: border-box;
    }
    #unifiedTableHost::-webkit-scrollbar { display: none; width: 0; height: 0; }
    /* 展开态 td 提升合成层与 z-index，避免下一行 sticky td 遮挡浮层 */
    #gmEditOverlay table.u-main-table tbody td.u-cell.u-focus-expand,
    #gmEditOverlay table.u-main-table tbody td.u-cell.editing-expand {
      z-index: 50 !important;
      transform: translateZ(0);
      will-change: transform;
    }
    #gmEditOverlay .u-disp-float,
    #gmEditOverlay .u-cell.u-focus-expand .u-res-display-layer,
    #gmEditOverlay .u-cell.editing-expand .u-res-edit-layer,
    #gmEditOverlay .u-cell.editing-expand .u-bgmid-edit-layer,
    #gmEditOverlay .u-cell.u-focus-expand > input,
    #gmEditOverlay .u-cell.u-focus-expand > textarea {
      transform: translateZ(0);
    }
  `;
  dialog.appendChild(styleTag);

  const form = cE('form');
  form.id = 'gmEditForm';
  form.style.cssText = 'display:flex;flex-direction:column;flex:1;min-height:0;';
  form.innerHTML = `
        <h2 style="flex-shrink:0;">设置<span class="info-icon" title="资源/规则列：@ 表示当前下集（1、2、10、101），@@ 表示补零两位（01、02、10、101）。
资源列：规则为链接时填“与播出时间的 delta”，格式 DHHMM（5 位：D天 HH时 MM分）。例 00030=+30 分钟、10200=+1 天 2 小时、00000=与播出同时；显示值＝播出时间＋delta。
规则不是链接时，资源列直接填绝对时间 DHHMM（如 31200＝周三 12:00）。
延日列：支持算式与函数，@ 表示当前下集数字。如 @*2、@+7、@-5；
或 =SUM((@&gt;={8,10,12,14,16})*-1) 表示下集达到 8,10,12,14,16 时各提前 1 天，并累计。
BGMID 列：显示层合并文本 + 链接（🔗），点单元格或 ✎ 进入编辑，可分别填写文本与 URL。粘贴含链接的富文本时会自动拆到两个 input。
年列：20XX/19XX 显示为 XX（补 0 到两位）。开播列：输入 &lt;100 的数字视为月份，补为 MM00（如 10 → 1000）；输入 &lt;1000 的 3 位数补为 0MDD（如 515 → 0515）。只有月份（%100=0）的格子高亮。放送列：不足 4 位前补 0（如 200 → 0200）。
排除规则表（last.* 表下方）：日期列 MMDD、规则列正则，都可直接改；顶部空白行输入规则后回车即新增；清空规则或点行尾 × 即删除；回车或点别处生效，并立刻刷新页面配色与未查看边界。规则中的 简/繁/日 会自动互相兼容（匹配三者任一）。

快捷键：
  Esc：退出编辑（编辑中则取消编辑，多行选中则恢复单选，未打开时打开面板）
  Ctrl+S：保存
  F2：切换编辑/非编辑
  Ctrl+方向键：按内容跳格（跳过空格，连续非空格落到末尾）
  Alt+点击链接：选中该行而非打开链接
  Backspace / Delete（非编辑态）：清空该格
  Shift+方向键（非编辑态）：扩展行选择
">ⓘ</span>
    <div style="display:flex;gap:6px;flex-wrap:wrap;">
      <button type="submit">保存</button>
      <button type="button" id="gmEditCancel">关闭</button>
      <button type="button" id="discardChangesBtn" style="color:#e88;">放弃</button>
      <button type="button" id="addUnifiedRow">+ 添加</button>
      <button type="button" id="importTableBtn">导入</button>
      <button type="button" id="openResourceBtn">资源</button>
      <button type="button" id="openBgmBtn">BGM</button>
      <button type="button" id="openBgmIdLinkBtn">链接</button>
      <button type="button" id="deleteSelectedBtn" style="color:#e88;">删除</button>
      <button type="button" id="resetBangumiUpdate" title="立即从 Bangumi 抓取更新（新增在看条目，并回刷日期未解析的已有行）">更新</button>
      <button type="button" id="resetInferredTimes" title="立即重新匹配调度时间，并刷新表格显示">匹配</button>
      <button type="button" id="openAiredResourceBtn" title="打开所有播出时间已过、且有资源链接的条目">已播出</button>
    </div></h2>
<div id="gmEditScroll" style="flex:1;min-height:0;min-width:0;overflow-y:auto;overflow-x:hidden;margin-top:6px;display:flex;flex-direction:column;">
            <div id="unifiedTableHost" style="border:1px solid #333;background:#1a1a1a;box-sizing:border-box;width:100%;flex:1 0 auto;min-width:0;min-height:0;overflow-y:auto;overflow-x:hidden;scrollbar-width:none;-ms-overflow-style:none;"></div>
      <div style="margin-top:10px;border:1px solid #3a3a3a;border-radius:4px;padding:6px 8px;background:#242424;box-sizing:border-box;width:100%;flex-shrink:0;">
        <div style="margin-bottom:10px;padding-bottom:8px;border-bottom:1px dashed #3a3a3a;">
          <label><strong>延周计算</strong>：</label>
          <span class="hint" style="margin:2px 0 4px 0;">奇数行为需要延时的集数，偶数行为对应的周数（默认 1）。名称匹配表格"名称"列。</span>
          <div id="delayTableHost" style="overflow:auto;border:1px solid #3a3a3a;background:#1a1a1a;"></div>
          <button type="button" id="addDelayRow" style="margin-top:4px;">+ 添加延周行</button>
        </div>

        <div id="lastTableHost">
          <table>
            <thead><tr>
              <th style="width:33.33%;">last.viewed</th>
              <th style="width:33.33%;">last.id</th>
              <th style="width:33.34%;">last.match</th>
            </tr></thead>
            <tbody><tr>
              <td><input id="inpLastViewed" value="${storedLastViewed}" style="width:100%;box-sizing:border-box;"></td>
              <td><input id="inpLast" value="${storedLast}" style="width:100%;box-sizing:border-box;"></td>
              <td><input id="inpLastDownload" value="${storedLastDownload}" style="width:100%;box-sizing:border-box;"></td>
            </tr></tbody>
          </table>
          <table id="excludeRuleTable" style="margin-top:8px;">
            <thead><tr>
              <th style="width:92px;">last.excluded</th>
              <th>rule<span style="float:right;font-weight:normal;font-size:9pt;color:#666;">v${SCRIPT_VERSION}</span></th>
            </tr></thead>
            <tbody id="excludeRuleTbody"></tbody>
          </table>
        </div>
      </div>
    </div>
  `;
  dialog.appendChild(form);
  overlay.appendChild(dialog);
  document.body.appendChild(overlay);
  const inpLastViewed = dialog.querySelector('#inpLastViewed');
  const inpLast = dialog.querySelector('#inpLast');
  const inpLastDownload = dialog.querySelector('#inpLastDownload');
  const lastModified = { viewed: false, id: false, match: false };

  function refreshLastEditedMark() {
    if (inpLastViewed) inpLastViewed.classList.toggle('last-temp-edited', lastModified.viewed);
    if (inpLast) inpLast.classList.toggle('last-temp-edited', lastModified.id);
    if (inpLastDownload) inpLastDownload.classList.toggle('last-temp-edited', lastModified.match);
  }

  inpLastViewed.addEventListener('input', () => {
    const expected = lastViewed != null && !Number.isNaN(url2num(lastViewed)) ? String(url2num(lastViewed)) : '';
    lastModified.viewed = inpLastViewed.value !== expected;
    refreshLastEditedMark();
  });
  inpLast.addEventListener('input', () => {
    const expected = last != null && !Number.isNaN(url2num(last)) ? String(url2num(last)) : '';
    lastModified.id = inpLast.value !== expected;
    refreshLastEditedMark();
  });
  inpLastDownload.addEventListener('input', () => {
    const expected = lastDownload ?? '';
    lastModified.match = inpLastDownload.value !== expected;
    refreshLastEditedMark();
  });

  overlay._refreshLastInputs = () => {
    if (!lastModified.viewed) {
      inpLastViewed.value = (lastViewed != null && !Number.isNaN(url2num(lastViewed))) ? String(url2num(lastViewed)) : '';
    }
    if (!lastModified.id) {
      inpLast.value = (last != null && !Number.isNaN(url2num(last))) ? String(url2num(last)) : '';
    }
    if (!lastModified.match) {
      inpLastDownload.value = lastDownload ?? '';
    }
  };

  /* 排除规则一览：上一次匹配时间（MMDD）+ 规则，两个格都能直接改原始值。
   * 行按规则字符串排序；24 小时内被取消的规则也列出来（变淡 + 悬停看剩余时间），方便再点回来。 */
  const excludeTbody = dialog.querySelector('#excludeRuleTbody');
  let _excludeRendering = false;
  let _excludeSig = '';            /* 上次渲染时存储里的规则快照 */
  let _excludePollTid = null;
  /* 直接读 GM 存储而不是内存缓存：另一个标签页/另一份脚本实例改了规则也能发现 */
  function excludeStorageSig() {
    try { return JSON.stringify(getValue(EXCLUDE_KEY) || []); } catch { return ''; }
  }
  function fmtExcludeMMDD(ts) {
    const t = Number(ts) || 0;
    if (t <= 0) return '—';
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return '—';
    return String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  }
  /* MMDD（也接受 M/D、M-D）→ 时间戳。沿用原来的时分；必须是过去 180 天内 */
  function parseExcludeMMDD(text, oldTs) {
    const s = String(text ?? '').trim();
    let mm, dd, m;
    if ((m = s.match(/^(\d{2})(\d{2})$/))) { mm = +m[1]; dd = +m[2]; }
    else if ((m = s.match(/^(\d{1,2})[\/\-.](\d{1,2})$/))) { mm = +m[1]; dd = +m[2]; }
    else return null;
    if (mm < 1 || mm > 12 || dd < 1 || dd > 31) return null;
    const base = oldTs ? new Date(oldTs) : new Date();
    const hh = base.getHours(), mi = base.getMinutes();
    const d = new Date(new Date().getFullYear(), mm - 1, dd, hh, mi, 0, 0);
    if (d.getMonth() !== mm - 1 || d.getDate() !== dd) return null;   /* 0231 这类不存在的日期 */
    const now = Date.now();
    const today = new Date();
    let ts = d.getTime();
    if (ts > now) {
      /* 今天但时分超了 → 收到当前时刻；其它未来日期一律拒绝 */
      if (d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()) {
        ts = now - _1m;
      } else return null;
    }
    if (now - ts > EXCLUDE_TTL) return null;                           /* 超过 180 天会被自动清理 */
    return ts;
  }
  /* 改完规则/时间后，把页面配色与未查看边界立刻重算 */
  function applyExcludeEdit() {
    saveExcludes();
    try { syncViewedBoundary(); } catch (e) { console.error('[exclude] boundary', e); }
    try { onHandleItems(setDisplayHighlight); } catch (e) { console.error('[exclude] refresh page', e); }
  }
  /* 删除一条规则：落盘 → 立刻重建表（绕开"正在输入不重建"的保护）→ 刷新页面 */
  function deleteExcludeRuleNow(re, toast) {
    if (!re || !removeExcludeRule(re)) return false;
    renderExcludeRuleTable(true);
    applyExcludeEdit();
    showToast(toast || '已删除规则');
    return true;
  }
  /* 顶部常驻的空白新增行：输入规则后回车即添加；留空什么都不做（不参与删除流程） */
  function buildExcludeAddRow() {
    const tr = cE('tr');
    tr.dataset.newRow = '1';
    const tdTime = cE('td');
    tdTime.textContent = '—';
    tdTime.style.cssText = 'width:92px;text-align:center;color:#777;';
    const tdRule = cE('td');
    const inRule = cE('input');
    inRule.type = 'text';
    inRule.className = 'ex-rule ex-new';
    inRule.autocomplete = 'off';
    inRule.spellcheck = false;
    inRule.placeholder = '＋ 输入新规则（正则）后回车添加';
    inRule.style.cssText = 'width:100%;box-sizing:border-box;font-family:Consolas,monospace;padding:1px 4px;';
    inRule.title = '在这里输入新规则，回车或点别处即添加；留空不会删除任何东西';
    tdRule.appendChild(inRule);
    tr.appendChild(tdTime); tr.appendChild(tdRule);
    return tr;
  }
  function addExcludeRuleFromInput(inp) {
    const v = inp.value.trim();
    if (!v) { inp.value = ''; return; }   /* 空白行留空：什么都不做，顺手把空格清掉 */
    const list = loadExcludes() || [];
    if (list.some(r => r.re === v)) { showToast('已存在相同的规则'); return; }
    try { new RegExp(v, 'i'); } catch (e) {
      showToast('正则无效：' + ((e && e.message) || e));
      return;
    }
    list.push({ re: v, ts: Date.now(), hits: 0, offAt: 0, _re: null });
    applyExcludeEdit();
    renderExcludeRuleTable(true);        /* 重新排序，并让顶部再出现一行空白 */
    showToast('已新增规则：' + v);
  }
  function commitExcludeEdit(inp) {
    const tr = inp.closest('tr');
    if (!tr) return;
    if (tr.dataset.newRow) { addExcludeRuleFromInput(inp); return; }
    if (!tr.dataset.re) return;
    const rule = (loadExcludes() || []).find(r => r.re === tr.dataset.re);
    if (!rule) return;
    if (inp.classList.contains('ex-time')) {
      const ts = parseExcludeMMDD(inp.value, rule.ts);
      if (ts == null) {
        inp.value = fmtExcludeMMDD(rule.ts);
        showToast('日期要写成 MMDD，且必须在最近 180 天内');
        return;
      }
      inp.value = fmtExcludeMMDD(ts);
      if (ts === rule.ts) return;
      rule.ts = ts;
      applyExcludeEdit();
      return;
    }
    const v = inp.value.trim();
    if (v === rule.re) return;
    /* 规则清空 = 删除这条（等价于点行尾的 ×） */
    if (!v) { deleteExcludeRuleNow(rule.re, '规则为空，已删除该条'); return; }
    if ((loadExcludes() || []).some(r => r !== rule && r.re === v)) {
      inp.value = rule.re;
      showToast('已存在相同的规则');
      return;
    }
    try { new RegExp(v, 'i'); } catch (e) {
      inp.value = rule.re;
      showToast('正则无效：' + ((e && e.message) || e));
      return;
    }
    rule.re = v;
    rule._re = null;
    tr.dataset.re = v;
    inp.value = v;
    applyExcludeEdit();
    showToast('规则已更新');
  }
  /* 排序键：忽略开头的 \[...\]、【...】（如【喵萌奶茶屋】）以及左括号 / 转义左括号，
   * 让同名字幕组/同系列规则按真正的标题聚在一起；剥完仍相同再按原始字符串排。
   * 特例：开头的 (...) 里如果**整块**只是 [...] / 【...】 包着的组名（如 (\[C组\])、(【喵萌奶茶屋】)），
   * 连同右括号一起忽略，否则会剩下一个孤零零的 `)`。
   * 另：规则里的通配 `.*`/`.+`（含惰性 `.*?`）与空白符不参与排序比较，
   * 让 `组名.*Apple` 与 `组名 Apple` 排在一起。 */
  function excludeSortKey(re) {
    let s = String(re ?? '');
    for (let i = 0; i < 8; i++) {
      const before = s;
      s = s.replace(/^(?:\(\s*(?:\\\[[\s\S]*?\\\]|【[\s\S]*?】|\[[\s\S]*?\])\s*\)|\\\[[\s\S]*?\\\]|【[\s\S]*?】|\[[\s\S]*?\]|\\\[|【|\\?\()/, '');
      s = s.trim();
      if (s === before) break;
    }
    s = s.replace(/\.[*+]\??/g, '').replace(/\s+/g, '');
    return toSimp(s);
  }
  function renderExcludeRuleTable(force = false) {
    if (!excludeTbody || _excludeRendering) return;
    /* 正在这格里输入时不要重建（定时保存会触发刷新），否则光标和半截输入会丢 */
    if (!force && excludeTbody.contains(document.activeElement)) return;
    _excludeRendering = true;
    _excludeSig = excludeStorageSig();
    try {
      const list = (loadExcludes() || []).slice()
        .sort((a, b) => {
          const ka = excludeSortKey(a.re), kb = excludeSortKey(b.re);
          if (ka !== kb) return ka < kb ? -1 : 1;
          return a.re < b.re ? -1 : a.re > b.re ? 1 : 0;
        });
      excludeTbody.textContent = '';
      excludeTbody.appendChild(buildExcludeAddRow());
      if (!list.length) return;
      for (const rule of list) {
        const tr = cE('tr');
        tr.dataset.re = rule.re;
        const tdTime = cE('td'), tdRule = cE('td');
        tdTime.style.cssText = 'width:92px;white-space:nowrap;';
        tdRule.style.cssText = 'word-break:break-all;';
        const inTime = cE('input');
        inTime.type = 'text';
        inTime.className = 'ex-time';
        inTime.autocomplete = 'off';
        inTime.value = fmtExcludeMMDD(rule.ts);
        inTime.style.cssText = 'width:76px;box-sizing:border-box;text-align:center;font-variant-numeric:tabular-nums;padding:1px 2px;';
        inTime.title = '上一次匹配排除的日期（MMDD，本地时间，沿用原来的时分）。回车或点别处生效，必须在最近 180 天内';
        const inRule = cE('input');
        inRule.type = 'text';
        inRule.className = 'ex-rule';
        inRule.autocomplete = 'off';
        inRule.spellcheck = false;
        inRule.value = rule.re;
        inRule.style.cssText = 'flex:1 1 auto;min-width:0;box-sizing:border-box;font-family:Consolas,monospace;padding:1px 4px;';
        inRule.title = '排除规则（正则，忽略大小写）。回车或点别处生效；清空后回车即删除这条';
        const delBtn = cE('button');
        delBtn.type = 'button';
        delBtn.className = 'ex-del';
        delBtn.textContent = '×';
        delBtn.title = '删除这条排除规则（立即生效并刷新页面）';
        delBtn.style.cssText = 'flex:0 0 auto;padding:0 6px;line-height:1.2;color:#e88;border-color:#633;';
        const ruleWrap = cE('div');
        ruleWrap.style.cssText = 'display:flex;align-items:center;gap:4px;';
        ruleWrap.appendChild(inRule);
        ruleWrap.appendChild(delBtn);
        tdTime.appendChild(inTime);
        tdRule.appendChild(ruleWrap);
        if (rule.offAt) {
          tr.style.opacity = '0.45';
          const left = Math.max(0, Math.ceil((EXCLUDE_OFF_TTL - (Date.now() - rule.offAt)) / _1h));
          tr.title = `已取消排除，${left} 小时后删除该规则`;
        }
        tr.appendChild(tdTime); tr.appendChild(tdRule);
        excludeTbody.appendChild(tr);
      }
    } finally { _excludeRendering = false; }
  }
  excludeTbody.addEventListener('change', (e) => {
    const inp = e.target;
    if (inp && inp.tagName === 'INPUT') commitExcludeEdit(inp);
  });
  excludeTbody.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target || e.target.tagName !== 'INPUT') return;
    e.preventDefault();          /* 别让 Enter 触发表单"保存" */
    e.target.blur();             /* blur 会触发 change，由上面的 handler 提交 */
  });
  /* 行尾 ×：删掉这一条。mousedown 阻止默认可避免按钮抢焦点 ——
   * 否则输入框先 blur 触发 change，可能先把表格重建掉，click 就落空了。 */
  excludeTbody.addEventListener('mousedown', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button.ex-del') : null;
    if (btn) e.preventDefault();
  });
  excludeTbody.addEventListener('click', (e) => {
    const btn = e.target && e.target.closest ? e.target.closest('button.ex-del') : null;
    if (!btn) return;
    e.preventDefault();
    const tr = btn.closest('tr');
    const re = tr && tr.dataset.re;
    if (re) deleteExcludeRuleNow(re, '已删除规则');
  });
  renderExcludeRuleTable();
  overlay._refreshExcludeTable = renderExcludeRuleTable;
  /* 兜底轮询：面板开着时，只要存储里的规则变了就重建一次。
   * 覆盖「另一标签页点 ✘」「GM 值变更事件没触发」「上一次刷新被输入焦点挡掉」等情况。 */
  function startExcludePoll() {
    if (_excludePollTid) return;
    _excludePollTid = setInterval(() => {
      if (overlay.style.display === 'none') return;
      if (excludeStorageSig() === _excludeSig) return;
      if (excludeTbody.contains(document.activeElement)) return;   /* 正在输入，下轮再试 */
      excludeRules = null;                                        /* 丢掉缓存，重新读存储 */
      try { loadExcludes(); } catch (e) { console.error('[exclude] poll load', e); return; }
      renderExcludeRuleTable(true);
    }, _1s);
  }
  function stopExcludePoll() {
    if (_excludePollTid) { clearInterval(_excludePollTid); _excludePollTid = null; }
  }
  /* 「更新 / 匹配」按钮的悬浮倒计时：面板开着时每秒刷新一次 */
  let _autoTitleTid = null;
  function startAutoTitleTimer() {
    if (_autoTitleTid) return;
    const tick = () => { try { updatePanelAutoTitles(dialog); } catch (e) { console.error('[panel] title', e); } };
    tick();
    _autoTitleTid = setInterval(tick, _1s);
  }
  function stopAutoTitleTimer() {
    if (_autoTitleTid) { clearInterval(_autoTitleTid); _autoTitleTid = null; }
  }
  const host = dialog.querySelector('#unifiedTableHost');
  const _activeFloats = new Set();
  let _floatPadRafPending = false;
  function _recomputeFloatPad() {
    if (_floatPadRafPending) return;
    _floatPadRafPending = true;
    requestAnimationFrame(() => {
      _floatPadRafPending = false;
      const hostEl = document.getElementById('unifiedTableHost');
      if (!hostEl) return;
      const hostRect = hostEl.getBoundingClientRect();
      const curPad = parseInt(hostEl.style.paddingBottom, 10) || 0;
      /* 基于"去掉当前 padding 的内容底边"计算，避免上一次的 padding 影响本次结果 */
      const contentBottom = hostRect.bottom - curPad;
      let maxPad = 0;
      for (const el of [..._activeFloats]) {
        if (!el || !el.isConnected) { _activeFloats.delete(el); continue; }
        /* 只统计仍处于展开/编辑态的 td 内的浮层，避免切换格子时旧浮层残留干扰 */
        const ownerTd = el.closest('td.u-cell');
        if (ownerTd && !ownerTd.classList.contains('u-focus-expand') &&
            !ownerTd.classList.contains('editing-expand')) {
          _activeFloats.delete(el);
          continue;
        }
        const r = el.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        const overflow = r.bottom - contentBottom;
        if (overflow > maxPad) maxPad = overflow;
      }
      const target = maxPad > 0 ? Math.ceil(maxPad + 12) : 0;
      if (target !== curPad) {
        hostEl.style.paddingBottom = target > 0 ? target + 'px' : '';
      }
    });
  }
  const tbody = cE('tbody');
  const delayHost = dialog.querySelector('#delayTableHost');
  const delayTbody = cE('tbody');
  const storedRowsForBaseline = (() => {
    const bd = getValue('bangumiData');
    return (bd && Array.isArray(bd.rows)) ? bd.rows : [];
  })();

  const baselineRowKeys = (() => {
    const ids = new Set(), content = new Set();
    for (const r of storedRowsForBaseline) {
      for (const k of rowIdentityKeysOf(r)) ids.add(k);
      content.add(rowCompareKey(r));
    }
    return { ids, content };
  })();

  const appendedStoredRowKeys = new Set();

  const storedIndex = (() => {
    const map = new Map();
    for (const r of storedRowsForBaseline) {
      const id = getBgmIdFromBGMID(String(r.BGMID ?? ''));
      if (id) map.set('id:' + id, r);
      const rule = String(r.规则 ?? '').trim();
      if (rule) map.set('rule:' + rule, r);
      const cn = String(r.中文 ?? '').trim();
      if (cn) map.set('cn:' + cn, r);
      const nm = String(r.名称 ?? '').trim();
      if (nm) map.set('nm:' + nm, r);
    }
    return map;
  })();

  const EMPTY_SNAPSHOT = {
    资源: '', 规则: '', 下集: '', 延周: '', 延日: '', BGMID: '', BGMIDURL: '',
    名称: '', 中文: '', 年: '', 开播: '', 放送: '', 最大: '',
    更新: '', 初始: '', 前季: '', 已下载: '[]',
  };

  function storedRowSnapshot(row) {
    const id = getBgmIdFromBGMID(String(row.BGMID ?? ''));
    if (id && storedIndex.has('id:' + id)) return snapshotRowValues(storedIndex.get('id:' + id));
    const rule = String(row.规则 ?? '').trim();
    if (rule && storedIndex.has('rule:' + rule)) return snapshotRowValues(storedIndex.get('rule:' + rule));
    const cn = String(row.中文 ?? '').trim();
    if (cn && storedIndex.has('cn:' + cn)) return snapshotRowValues(storedIndex.get('cn:' + cn));
    const nm = String(row.名称 ?? '').trim();
    if (nm && storedIndex.has('nm:' + nm)) return snapshotRowValues(storedIndex.get('nm:' + nm));
    return { ...EMPTY_SNAPSHOT };
  }
  const measureCanvas = document.createElement('canvas');
  const measureCtx = measureCanvas.getContext('2d');
  function measureTextWidth(text, font = '16px sans-serif') {
    measureCtx.font = font;
    return measureCtx.measureText(text || '').width;
  }
  /* 参考历史版本 1.3.2：逗号后插入换行，实现聚焦态多行展示。 */
  function setBgmidMultiline(div, expand) {
    if (!div) return;
    if (expand) {
      if (div.dataset.multilineExpanded === '1') return;
      const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        node.nodeValue = node.nodeValue.replace(/,/g, ',\n');
      }
      div.dataset.multilineExpanded = '1';
    } else {
      if (div.dataset.multilineExpanded !== '1') return;
      const walker = document.createTreeWalker(div, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        node.nodeValue = node.nodeValue.replace(/,?\n/g, ',');
      }
      delete div.dataset.multilineExpanded;
    }
  }

  /* 展开态浮层宽度自适应（参考 1.3.2）。
   * - containerRight 用 clientWidth 排除滚动条
   * - 最小宽度 = 列宽；内容宽度 + 按钮 + 缓冲超界则自动换行
   * - textEl 用 flex: 1 1 auto 允许收缩换行
   */
  function autoResizeFloatingText(layer, textEl) {
    if (!layer || !textEl) return;
    const container = layer.closest('#unifiedTableHost') || layer.closest('#gmEditOverlay') || document.body;
    const cRect = container.getBoundingClientRect();
    const containerRight = cRect.left + container.clientWidth;
    const td = layer.closest('td');
    const tdRect = td ? td.getBoundingClientRect() : layer.getBoundingClientRect();
    const availRight = Math.max(100, containerRight - tdRect.left - 8);

    const clone = document.createElement('span');
    clone.textContent = textEl.textContent || '';
    const cs = getComputedStyle(textEl);
    Object.assign(clone.style, {
      position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
      top: '-9999px', left: '0',
      width: 'max-content', minWidth: '0', maxWidth: 'none',
      padding: '0', border: '0', boxSizing: 'border-box',
      whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflow: 'visible',
      fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
      fontStyle: cs.fontStyle, lineHeight: cs.lineHeight || '1.4',
    });
    document.body.appendChild(clone);
    void clone.offsetWidth;
    const measuredW = clone.getBoundingClientRect().width;
    clone.remove();

    const btn = layer.querySelector('.u-res-edit-btn');
    const btnW = btn ? Math.max(16, Math.ceil(btn.getBoundingClientRect().width)) : 20;
    /* +4 额外留白 */
    const extraW = btnW + 4 + 4 + 2 + 4;

    const targetW = Math.min(availRight, Math.max(tdRect.width, Math.ceil(measuredW) + extraW));
    layer.style.setProperty('width', targetW + 'px', 'important');
    layer.style.setProperty('max-width', availRight + 'px', 'important');
    layer.style.setProperty('box-sizing', 'border-box', 'important');
    textEl.style.setProperty('flex', '1 1 auto', 'important');
    textEl.style.setProperty('min-width', '0', 'important');
  }

  let selAnchorTr = null;
  let selDragging = false;
  let refreshTimer = null;
  let pendingEditMode = false;
  let _restoringSelection = false;
  let draftSaveTimer = null;
  let _suppressDraft = false;

  function scheduleDraftSave() {
    if (_suppressDraft) return;

    try {
      const rows = collectUnifiedRows();
      const delay = collectDelayData();
      const last = {
        id: dialog.querySelector('#inpLast').value,
        match: dialog.querySelector('#inpLastDownload').value,
        viewed: dialog.querySelector('#inpLastViewed').value,
      };
      setDiscardBtnEnabled(hasAnyChange(rows, delay, last));
    } catch (e) {
      console.error('scheduleDraftSave check error', e);
    }

    if (draftSaveTimer) clearTimeout(draftSaveTimer);
    draftSaveTimer = setTimeout(() => {
      draftSaveTimer = null;
      flushDraftSave();
    }, 300);
  }
  function setDiscardBtnEnabled(enabled) {
    const btn = dialog.querySelector('#discardChangesBtn');
    if (!btn) return;
    btn.disabled = !enabled;
    btn.style.opacity = enabled ? '' : '0.5';
    btn.style.cursor = enabled ? '' : 'not-allowed';
  }


  function rowCompareKey(r) {
    const src = r || {};
    const bgm = String(src.BGMID ?? '').trim();
    const bgmUrl = String(src.BGMIDURL ?? '').trim();
    const parsed = parseBGMID(bgm);
    const parts = [];
    for (const k of CMP_ROW_FIELDS) {
      let v;
      if (k === 'BGMID') v = bgm;
      else if (k === 'BGMIDURL') v = bgmUrl;
      else if (k === '已下载') v = parseDownloadedToList(src[k]).join(',');
      else {
        v = String(src[k] ?? '').trim();
        const def = String(parsed[k] ?? '').trim();
        if (def && v === def) v = '';
        if (v !== '' && CMP_NUMERIC_FIELDS.has(k)) {
          const n = Number(v);
          if (Number.isFinite(n)) v = String(n);
        }
      }
      parts.push(k + '=' + v);
    }
    return parts.join('\u0001');
  }
  function rowsCompareSignature(rows) {
    return (Array.isArray(rows) ? rows : [])
    .filter(r => !rowIsEmpty(r))
    .map(rowCompareKey)
    .sort()
    .join('\u0002');
  }

  function hasAnyChange(panelRows, panelDelay, _panelLast) {
    try {
      for (const tr of tbody.children) {
        if (!tr._row) continue;
        for (const td of tr.children) {
          if (td.classList && td.classList.contains('cell-temp-edited')) return true;
        }
      }
      for (const sel of ['#inpLast', '#inpLastDownload', '#inpLastViewed']) {
        const inp = dialog.querySelector(sel);
        if (inp && inp.classList && inp.classList.contains('last-temp-edited')) return true;
      }
      const bd = getValue('bangumiData') ?? {};
      const storedDelay = bd.delay || { rows: [] };
      const delayNorm = (d) => JSON.stringify({
        rows: (d.rows || []).map(r => ({
          名称: String(r.名称 || '').trim(),
          排除: String(r.排除 || '').trim(),
          episodes: (r.episodes || []).map(String),
          weeks: (r.weeks || []).map(String),
        })),
      });
      if (delayNorm(panelDelay) !== delayNorm(storedDelay)) return true;
      const storedRows = Array.isArray(bd.rows) ? bd.rows : [];
      const curRows = (Array.isArray(panelRows) && panelRows.length) ? panelRows : collectUnifiedRows();
      if (rowsCompareSignature(curRows) !== rowsCompareSignature(storedRows)) return true;
      return false;
    } catch (e) {
      console.error('hasAnyChange error', e);
      return true;
    }
  }
  function clearDraft() {
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
  }
  function flushDraftSave() {
    if (draftSaveTimer) { clearTimeout(draftSaveTimer); draftSaveTimer = null; }
    try {
      for (const tr of tbody.children) {
        if (tr._row) refreshTempEditedMark(tr);
      }

      const rows = collectUnifiedRows();
      const delay = collectDelayData();
      const last = {
        id: dialog.querySelector('#inpLast').value,
        match: dialog.querySelector('#inpLastDownload').value,
        viewed: dialog.querySelector('#inpLastViewed').value,
      };

      if (!hasAnyChange(rows, delay, last)) {
        try { localStorage.removeItem(DRAFT_KEY); } catch {}
        setDiscardBtnEnabled(false);
        return;
      }

      localStorage.setItem(DRAFT_KEY, JSON.stringify({ rows, delay, last, ts: Date.now() }));
      setDiscardBtnEnabled(true);
    } catch (e) {
      console.error('draft save error', e);
    }
  }

  /* ===== 延周表 ===== */
  function computeDelayCols() {
    let max = 0;
    for (const dr of delayData.rows) {
      const eps = dr.episodes || [];
      const wks = dr.weeks || [];
      const len = Math.max(eps.length, wks.length);
      for (let i = 0; i < len; i++) {
        const ep = String(eps[i] ?? '').trim();
        const wk = String(wks[i] ?? '').trim();
        if (ep !== '' || wk !== '') max = Math.max(max, i + 1);
      }
    }
    return max + 1;
  }
  /* 延时表的"名称/排除"改用 contenteditable：<input> 无法自动折行，也做不了多行省略号。 */
  function delayFieldText(el) {
    if (!el) return '';
    return String(el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }
  function makeDelayTextField(className, value) {
    const el = cE('div');
    el.className = 'delay-field ' + className;
    el.contentEditable = 'plaintext-only';
    /* 不支持 plaintext-only 的浏览器会回落到 inherit/不可编辑，这里退化成普通可编辑 */
    if (String(el.contentEditable).toLowerCase() !== 'plaintext-only') el.contentEditable = 'true';
    el.spellcheck = false;
    el.textContent = value || '';
    /* Enter 不产生真实换行：折行只靠 CSS，值必须是单行，否则名称/排除的精确匹配会失效 */
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); try { el.blur(); } catch {} }
    });
    el.addEventListener('paste', (e) => {
      e.preventDefault();
      const t = String((e.clipboardData && e.clipboardData.getData('text')) || '')
        .replace(/\s*\n+\s*/g, ' ').trim();
      if (t) { try { document.execCommand('insertText', false, t); } catch {} }
    });
    el.addEventListener('input', onDelayInput);
    return el;
  }
  function onDelayInput() {
    updateDelayNameHighlight();
    scheduleRefresh();
    ensureDelayExtraColumn();
  }
  function ensureDelayExtraColumn() {
    const mainTrs = delayTbody.querySelectorAll('.delay-main');
    if (!mainTrs.length) return;
    let need = false;
    for (const mt of mainTrs) {
      const eps = mt.querySelectorAll('.delay-episode');
      const lastEp = eps[eps.length - 1];
      if (lastEp && lastEp.value.trim() !== '') { need = true; break; }
      const st = mt.nextElementSibling;
      const wks = st ? st.querySelectorAll('.delay-week') : [];
      const lastWk = wks[wks.length - 1];
      if (lastWk && lastWk.value.trim() !== '') { need = true; break; }
    }
    if (need) appendDelayColumn();
  }
  function makeDelayEpisodeInput(v) {
    const i = cE('input'); i.type = 'text'; i.inputMode = 'decimal'; i.autocomplete = 'off';
    i.className = 'delay-episode'; i.value = v ?? '';
    i.style.cssText = 'width:50px;box-sizing:border-box;text-align:center;font-size:12pt;';
    i.addEventListener('input', onDelayInput); return i;
  }
  function makeDelayWeekInput(v) {
    const i = cE('input'); i.type = 'text'; i.inputMode = 'decimal'; i.autocomplete = 'off';
    i.className = 'delay-week'; i.placeholder = '1';
    i.value = (v === '' || v == null) ? '' : v;
    i.style.cssText = 'width:50px;box-sizing:border-box;text-align:center;font-size:12pt;';
    i.addEventListener('input', onDelayInput); return i;
  }
  function appendDelayColumn() {
    for (const mt of delayTbody.querySelectorAll('.delay-main')) {
      const st = mt.nextElementSibling, tdDel = mt.lastElementChild;
      const tdEp = cE('td'); tdEp.style.cssText = 'padding:2px;border:1px solid #333;';
      tdEp.appendChild(makeDelayEpisodeInput('')); mt.insertBefore(tdEp, tdDel);
      if (st) {
        const tdWk = cE('td'); tdWk.style.cssText = 'padding:2px;border:1px solid #333;background:#232323;';
        tdWk.appendChild(makeDelayWeekInput('')); st.appendChild(tdWk);
      }
    }
    const thead = delayHost.querySelector('thead tr');
    if (thead) {
      const thDel = thead.lastElementChild;
      const idx = thead.querySelectorAll('th').length - 2;
      const thNew = cE('th'); thNew.textContent = '集数' + idx;
      thNew.style.cssText = 'padding:2px 4px;border:1px solid #444;background:#2a2a2a;color:#cfcfcf;min-width:56px;font-size:12pt;';
      thead.insertBefore(thNew, thDel);
    }
  }
  function addDelayPair(data = {}) {
    const cols = computeDelayCols();
    const mainTr = cE('tr'); mainTr.className = 'delay-main';
    const tdName = cE('td'); tdName.rowSpan = 2; tdName.className = 'delay-cell delay-cell-name';
    tdName.style.cssText = 'padding:0;border:1px solid #333;vertical-align:top;min-width:130px;';
    const nameInput = makeDelayTextField('delay-name', data.名称 || '');
    tdName.appendChild(nameInput);
    const tdExc = cE('td'); tdExc.rowSpan = 2; tdExc.className = 'delay-cell delay-cell-exclude';
    tdExc.style.cssText = 'padding:0;border:1px solid #333;vertical-align:top;min-width:60px;';
    const excInput = makeDelayTextField('delay-exclude', data.排除 || '');
    tdExc.appendChild(excInput);
    const tdDel = cE('td'); tdDel.rowSpan = 2;
    tdDel.style.cssText = 'padding:2px;border:1px solid #333;text-align:center;vertical-align:middle;';
    const delBtn = cE('button'); delBtn.type = 'button'; delBtn.textContent = '✕';
    delBtn.style.cssText = 'cursor:pointer;color:#e55;background:none;border:none;font-size:12pt;';
    delBtn.addEventListener('click', () => { mainTr.remove(); if (subTr) subTr.remove(); scheduleRefresh(); });
    tdDel.appendChild(delBtn);
    mainTr.append(tdName, tdExc);
    const episodes = data.episodes || [], weeks = data.weeks || [];
    for (let i = 0; i < cols; i++) {
      const td = cE('td'); td.style.cssText = 'padding:2px;border:1px solid #333;';
      td.appendChild(makeDelayEpisodeInput(episodes[i])); mainTr.appendChild(td);
    }
    mainTr.appendChild(tdDel);
    const subTr = cE('tr'); subTr.className = 'delay-sub';
    for (let i = 0; i < cols; i++) {
      const td = cE('td'); td.style.cssText = 'padding:2px;border:1px solid #333;background:#232323;';
      td.appendChild(makeDelayWeekInput(weeks[i])); subTr.appendChild(td);
    }
    delayTbody.append(mainTr, subTr);
  }
  function renderDelayTable() {
    delayTbody.innerHTML = '';
    if (!delayData.rows.length) addDelayPair({});
    else for (const dr of delayData.rows) addDelayPair(dr);
  }
  function buildDelayTable() {
    delayHost.innerHTML = '';
    const table = cE('table'); table.style.cssText = 'border-collapse:collapse;font-size:12pt;';
    const thead = cE('thead'), trh = cE('tr');
    const thName = cE('th'); thName.textContent = '名称';
    thName.style.cssText = 'padding:2px 4px;border:1px solid #444;background:#2a2a2a;color:#cfcfcf;font-size:12pt;';
    trh.appendChild(thName);
    const thExc = cE('th'); thExc.textContent = '排除';
    thExc.style.cssText = 'padding:2px 4px;border:1px solid #444;background:#2a2a2a;color:#cfcfcf;font-size:12pt;';
    trh.appendChild(thExc);
    const cols = computeDelayCols();
    for (let i = 1; i <= cols; i++) {
      const th = cE('th'); th.textContent = '集数' + i;
      th.style.cssText = 'padding:2px 4px;border:1px solid #444;background:#2a2a2a;color:#cfcfcf;min-width:56px;font-size:12pt;';
      trh.appendChild(th);
    }
    const thDel = cE('th'); thDel.textContent = '×';
    thDel.style.cssText = 'padding:2px 4px;border:1px solid #444;background:#2a2a2a;color:#cfcfcf;width:36px;font-size:12pt;';
    trh.appendChild(thDel);
    thead.appendChild(trh); table.appendChild(thead); table.appendChild(delayTbody);
    delayHost.appendChild(table);
  }
  buildDelayTable(); renderDelayTable();
  dialog.querySelector('#addDelayRow').addEventListener('click', () => {
    delayData = collectDelayData();
    delayData.rows.push({ 名称: '', 排除: '', episodes: [], weeks: [] });
    buildDelayTable(); renderDelayTable(); scheduleRefresh();
  });
  function rowIdentityKeysOf(row) {
    const keys = [];
    const id = getBgmIdFromBGMID(String((row && row.BGMID) ?? ''));
    if (id) keys.push('id:' + id);
    const rule = String((row && row.规则) ?? '').trim();
    if (rule) keys.push('rule:' + rule);
    const cn = String((row && row.中文) ?? '').trim();
    if (cn) keys.push('cn:' + cn);
    const nm = String((row && row.名称) ?? '').trim();
    if (nm) keys.push('nm:' + nm);
    return keys;
  }
  function appendMissingRowsFromStorage() {
    const bd = getValue('bangumiData');
    const rows = (bd && Array.isArray(bd.rows)) ? bd.rows : [];
    if (!rows.length) return 0;

    const presentIds = new Set();
    const presentContent = new Set();
    for (const tr of tbody.children) {
      if (!tr._row) continue;
      for (const k of rowIdentityKeysOf(tr._row)) presentIds.add(k);
      presentContent.add(rowCompareKey(tr._row));
    }

    let added = 0;
    for (const r of rows) {
      if (rowIsEmpty(r)) continue;
      const keys = rowIdentityKeysOf(r);
      const contentKey = rowCompareKey(r);
      const storedKey = keys.length ? keys.join('\u0004') : contentKey;
      if (appendedStoredRowKeys.has(storedKey)) continue;
      const inBaseline = keys.length
        ? keys.some(k => baselineRowKeys.ids.has(k))
        : baselineRowKeys.content.has(contentKey);
      if (inBaseline) continue;
      const already = keys.length
        ? keys.some(k => presentIds.has(k))
        : presentContent.has(contentKey);
      if (already) continue;

      buildRow({ ...r });
      appendedStoredRowKeys.add(storedKey);
      for (const k of keys) presentIds.add(k);
      presentContent.add(contentKey);
      added++;
    }
    if (added) sortMainRows();
    return added;
  }
  function refreshDialogTableDisplay() {
    try {
      appendMissingRowsFromStorage();
      /* 「匹配」自动生成规则后，同步到面板里已存在（规则原本为空）的行 */
      const bdNow = getValue('bangumiData');
      const storedRows = (bdNow && Array.isArray(bdNow.rows)) ? bdNow.rows : [];
      for (const tr of tbody.querySelectorAll('tr')) {
        if (!tr._row || String(tr._row.规则 ?? '').trim()) continue;
        const myKeys = rowIdentityKeysOf(tr._row);
        const stored = storedRows.find(r => r && (
          (myKeys.length && rowIdentityKeysOf(r).some(k => myKeys.includes(k)))
          || (!myKeys.length && rowCompareKey(r) === rowCompareKey(tr._row))
        ));
        if (!stored || !String(stored.规则 ?? '').trim()) continue;
        tr._row.规则 = String(stored.规则);
        tr._row.资源 = stored.资源;
        const ruleInp = tr.querySelector('.u-rule'); if (ruleInp) ruleInp.value = String(stored.规则);
        const resInp = tr.querySelector('.u-res'); if (resInp) resInp.value = String(stored.资源 ?? '');
      }
      for (const tr of tbody.querySelectorAll('tr')) if (tr._row) updateDerived(tr);
      scheduleRefresh();
    } catch (e) { console.error('刷新表格显示失败', e); }
  }
  overlay._refreshUnifiedTable = refreshDialogTableDisplay;

  let _updatingFromBangumi = false;
  dialog.querySelector('#resetBangumiUpdate').addEventListener('click', async () => {
    if (_updatingFromBangumi) { showToast('正在更新中…'); return; }
    _updatingFromBangumi = true;
    const btn = dialog.querySelector('#resetBangumiUpdate');
    if (btn) btn.disabled = true;
    showToast('正在从 Bangumi 更新…');
    try {
      setUpdated({ bangumi: 0 });
      await autoUpdateFromBangumi();
      const refreshed = await refreshExistingBgmInfo();
      refreshDialogTableDisplay();
      showToast(refreshed ? `更新完成（回刷 ${refreshed} 行元数据）` : '更新完成');
    } catch (e) {
      console.error('更新失败', e);
      showToast('更新失败：' + (e && e.message || e));
    } finally {
      _updatingFromBangumi = false;
      if (btn) btn.disabled = false;
    }
  });

  let _matchingInferred = false;
  dialog.querySelector('#resetInferredTimes').addEventListener('click', async () => {
    if (_matchingInferred) { showToast('正在匹配中…'); return; }
    _matchingInferred = true;
    const btn = dialog.querySelector('#resetInferredTimes');
    if (btn) btn.disabled = true;
    showToast('正在重新匹配调度时间…');
    try {
      inferredTimesCache = {}; _inferredCacheLoaded = true; _inferScannedThisSession = false;
      saveInferredCache();
      inferenceStatus = { phase: 'idle', pending: 0, found: 0, page: 0, message: '正在重新匹配…', scanning: false };
      const more = await buildInferredTimes({ allowAutoRule: true });
      for (const k in more) inferredTimes[k] = more[k];
      refreshDialogTableDisplay();
      const rulesN = inferenceStatus.message.match(/新增规则 (\d+) 条/)?.[1] || '0';
      showToast(`匹配完成：命中 ${Object.keys(more || {}).length} 条，新增规则 ${rulesN} 条`);
    } catch (e) {
      console.error('匹配失败', e);
      showToast('匹配失败：' + (e && e.message || e));
    } finally {
      _matchingInferred = false;
      if (btn) btn.disabled = false;
    }
  });
  function collectDelayData() {
    const rows = [];
    for (const mainTr of delayTbody.querySelectorAll('.delay-main')) {
      const name = delayFieldText(mainTr.querySelector('.delay-name'));
      if (!name) continue;
      const exclude = delayFieldText(mainTr.querySelector('.delay-exclude'));
      const epInputs = mainTr.querySelectorAll('.delay-episode');
      const subTr = mainTr.nextElementSibling;
      const wkInputs = subTr ? subTr.querySelectorAll('.delay-week') : [];
      const episodes = [...epInputs].map(i => i.value.trim());
      const weeks = [...wkInputs].map(i => i.value.trim());
      while (episodes.length && episodes[episodes.length - 1] === '') episodes.pop();
      while (weeks.length && weeks[weeks.length - 1] === '') weeks.pop();
      rows.push({ 名称: name, 排除: exclude, episodes, weeks });
    }
    return { rows };
  }
  function updateDelayNameHighlight() {
    const validNames = new Set();
    for (const tr of tbody.children) {
      if (!tr._row) continue;
      const parsed = parseBGMID(tr._row.BGMID);
      const cn = String(effective(tr._row, '中文', parsed) || '').trim();
      const nm = String(effective(tr._row, '名称', parsed) || '').trim();
      if (cn) validNames.add(cn);
      if (nm) validNames.add(nm);
    }
    for (const mainTr of delayTbody.querySelectorAll('.delay-main')) {
      const nameInput = mainTr.querySelector('.delay-name');
      if (!nameInput) continue;
      const name = delayFieldText(nameInput);
      if (!name) { nameInput.classList.remove('no-match'); continue; }
      if (validNames.has(name)) nameInput.classList.remove('no-match');
      else nameInput.classList.add('no-match');
    }
  }

  function lookupDelay(row, parsed) {
    const keys = [String(effective(row, '中文', parsed) || '').trim(), String(effective(row, '名称', parsed) || '').trim()].filter(Boolean);
    if (!keys.length) return { total: 0, matched: false };
    const currentEP = Number(row.下集) || 0;
    let total = 0, matched = false;
    for (const mainTr of delayTbody.querySelectorAll('.delay-main')) {
      const name = delayFieldText(mainTr.querySelector('.delay-name'));
      const exclude = delayFieldText(mainTr.querySelector('.delay-exclude'));
      if (!name || !keys.includes(name) || exclude) continue;
      matched = true;
      const epInputs = mainTr.querySelectorAll('.delay-episode');
      const subTr = mainTr.nextElementSibling;
      const wkInputs = subTr ? subTr.querySelectorAll('.delay-week') : [];
      for (let i = 0; i < epInputs.length; i++) {
        const ep = Number(epInputs[i].value);
        if (!Number.isFinite(ep) || ep <= 0) continue;
        if (currentEP >= ep) {
          const wkRaw = wkInputs[i] ? wkInputs[i].value.trim() : '';
          const wk = wkRaw === '' ? 1 : Number(wkRaw);
          if (Number.isFinite(wk)) total += wk;
        }
      }
    }
    return { total, matched };
  }
  function isEmptyRow(tr) {
    const row = tr._row;
    if (!row) return true;
    return rowIsEmpty(row);
  }
  function ensureTrailingEmpty() {
    const last = tbody.lastElementChild;
    if (!last || !last._row || !isEmptyRow(last)) buildRow({});
  }

  /* ===== 选中与轮廓 =====
   * 可选中的行包括普通数据行（含末尾空行）与时间分隔行（.divider-row）。
   * 数据行操作（打开资源/删除等）仍用 getSelectedRows() 只取 tr._row，
   * 选中/持久化 UI 用 getSelectableTrs()/getSelectedTrs()。 */
  function isSelectableTr(tr) {
    return !!(tr && (tr._row || tr.classList.contains('divider-row')));
  }
  function getSelectableTrs() { return [...tbody.children].filter(isSelectableTr); }
  function getSelectedTrs() { return getSelectableTrs().filter(tr => tr.classList.contains('row-selected')); }
  function clearRowSelection() {
    for (const tr of tbody.children) tr.classList.remove('row-selected');
    updateSelectionBorders();
  }
  function getSelectedRows() { return [...tbody.children].filter(tr => tr._row && tr.classList.contains('row-selected')); }
  function updateSelectionBorders() {
    const mainRows = getSelectableTrs();
    for (let i = 0; i < mainRows.length; i++) {
      const tr = mainRows[i];
      if (!tr.classList.contains('row-selected')) { tr.classList.remove('sel-top', 'sel-bottom'); continue; }
      const prevSel = i > 0 && mainRows[i - 1].classList.contains('row-selected');
      const nextSel = i < mainRows.length - 1 && mainRows[i + 1].classList.contains('row-selected');
      tr.classList.toggle('sel-top', !prevSel);
      tr.classList.toggle('sel-bottom', !nextSel);
    }
    for (const tr of mainRows) {
      const isSel = tr.classList.contains('row-selected');
      if (tr._lastSelectedState !== isSel) {
        tr._lastSelectedState = isSel;
        try { applyRowBackground(tr); } catch {}
      }
    }
    if (!_restoringSelection) {
      try { saveLastCellState(); } catch {}
    }
  }
  function getMainTrs() {
    return [...tbody.children].filter(tr => tr._row);
  }



  function selectSingle(tr) {
    for (const t of tbody.children) t.classList.remove('row-selected');
    tr.classList.add('row-selected');
    updateSelectionBorders();
  }

  function toggleSelect(tr) {
    tr.classList.toggle('row-selected');
    updateSelectionBorders();
  }

  function setRangeSelection(baseTr, curTr) {
    const trs = getSelectableTrs();
    const a = trs.indexOf(baseTr);
    const b = trs.indexOf(curTr);
    if (a < 0 || b < 0) return;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    for (let i = 0; i < trs.length; i++) {
      trs[i].classList.toggle('row-selected', i >= lo && i <= hi);
    }
    updateSelectionBorders();
  }
  /** Shift+上下：从 anchor 扩展区间选择到"当前行上下移动一格"的行，焦点移到目标行的同列。 */
  function extendRowSelection(cell, delta) {
    const tr = cell && cell.tr;
    if (!tr) return;
    const trs = getSelectableTrs();
    const curIdx = trs.indexOf(tr);
    if (curIdx < 0) return;
    const base = (selAnchorTr && selAnchorTr.isConnected) ? selAnchorTr : tr;
    if (!selAnchorTr || !selAnchorTr.isConnected) selAnchorTr = base;
    const newIdx = curIdx + delta;
    if (newIdx < 0 || newIdx >= trs.length) return;
    setRangeSelection(base, trs[newIdx]);
    const rowCells = getRowCells(tr);
    const colIdx = rowCells.indexOf(cell);
    const targetCells = getRowCells(trs[newIdx]);
    const target = targetCells[Math.min(colIdx, targetCells.length - 1)] || targetCells[0];
    if (target) try { target.host.focus({ preventScroll: true }); } catch {}
  }
  function selectRange(from, to) {
    clearRowSelection();
    const list = getSelectableTrs();
    const i1 = list.indexOf(from), i2 = list.indexOf(to);
    if (i1 < 0 || i2 < 0) return;
    const [a, b] = i1 <= i2 ? [i1, i2] : [i2, i1];
    for (let i = a; i <= b; i++) list[i].classList.add('row-selected');
    updateSelectionBorders();
  }

  /* ===== 单元格模块 ===== */
  function setReadOnly(el, ro) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') el.readOnly = ro;
    else el.contentEditable = ro ? 'false' : 'true';
  }
  function getRowCells(tr) {
    const out = [];
    for (const td of tr.children) {
      if (td.colSpan > 1) continue;
      const c = td._acgripCell;
      if (!c) continue;
      const list = c._list ?? [c];
      for (const item of list) out.push(item);
    }
    return out;
  }
  function getCellList(trs) {
    const out = [];
    for (const tr of trs) for (const c of getRowCells(tr)) out.push(c);
    return out;
  }
  /* 可选中行的稳定标识：普通行用显示名（与旧版 rowNames 兼容），
   * 末尾空行与时间分隔行用特殊前缀 + 分隔文案，供重新打开面板后再次选中。 */
  function selectableRowKey(tr) {
    if (tr.classList.contains('divider-row')) {
      const inner = tr.querySelector('.divider-inner');
      return '__DIVIDER__:' + (inner ? inner.textContent : '');
    }
    const row = tr._row;
    if (!row) return '';
    const parsed = parseBGMID(row.BGMID);
    const name = getDisplayName(row, parsed) || '';
    if (name) return name;
    if (rowIsEmpty(row)) return '__EMPTY__';
    return '';
  }
  function saveLastCellState() {
    const rows = getSelectedTrs();
    if (!rows.length) return;

    const rowKeys = [];
    for (const tr of rows) {
      const k = selectableRowKey(tr);
      if (k) rowKeys.push(k);
    }
    if (!rowKeys.length) return;

    const ae = document.activeElement;
    const cell = ae?._acgripCell ?? ae?.closest('td')?._acgripCell;
    let colIndex = 0;
    if (cell && cell.tr) {
      const idx = [...cell.tr.children].indexOf(cell.td);
      if (idx >= 0) colIndex = idx;
    }

    try {
      localStorage.setItem('acgrip_last_cell', JSON.stringify({ rowNames: rowKeys, rowKeys, colIndex }));
    } catch {}
  }
  function restoreLastCellState() {
    let saved = null;
    try {
      const s = localStorage.getItem('acgrip_last_cell');
      if (s) saved = JSON.parse(s);
    } catch {}

    if (saved && !Array.isArray(saved.rowNames)) {
      saved.rowNames = saved.rowName ? [saved.rowName] : [];
    }
    const wantedNames = (saved && Array.isArray(saved.rowKeys)) ? saved.rowKeys
      : (saved && Array.isArray(saved.rowNames)) ? saved.rowNames : [];
    const colIndex = (saved && typeof saved.colIndex === 'number') ? saved.colIndex : 0;

    const keyToTr = new Map();
    for (const tr of getSelectableTrs()) {
      const k = selectableRowKey(tr);
      if (k && !keyToTr.has(k)) keyToTr.set(k, tr);
    }

    const selectedTrs = [];
    for (const k of wantedNames) {
      const tr = keyToTr.get(k);
      if (tr && !selectedTrs.includes(tr)) selectedTrs.push(tr);
    }

    if (!selectedTrs.length) {
      const first = getSelectableTrs()[0];
      if (!first) return;
      selectedTrs.push(first);
    }

    const allTrs = getSelectableTrs();
    selectedTrs.sort((a, b) => allTrs.indexOf(a) - allTrs.indexOf(b));

    _restoringSelection = true;
    clearRowSelection();
    for (const tr of selectedTrs) tr.classList.add('row-selected');
    selAnchorTr = selectedTrs[0];
    updateSelectionBorders();
    _restoringSelection = false;

    const focusTr = selectedTrs[0];
    let td = null;
    if (colIndex >= 0 && colIndex < focusTr.children.length) td = focusTr.children[colIndex];
    if (!td) td = focusTr.children[0];
    const cell = td?._acgripCell;
    setTimeout(() => {
      try { (cell ? cell.host : td)?.focus?.({ preventScroll: true }); } catch {}
      try { td?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' }); } catch {}
    }, 0);
  }
  function isCellEmpty(cell) {
    if (!cell) return true;
    if (cell.isCombined) {
      const resVal = String(cell.editor?.value ?? '').trim();
      const ruleVal = String(cell._ruleCell?.editor?.value ?? '').trim();
      return !resVal && !ruleVal;
    }
    const editor = cell.editor;
    if (!editor) return true;
    if (editor.tagName === 'INPUT' || editor.tagName === 'TEXTAREA') return !String(editor.value ?? '').trim();
    return !String(editor.textContent ?? '').trim();
  }

  function ctrlArrowTarget(cell, key) {
    const allTrs = [...tbody.children].filter(t => t._row);
    const rowIdx = allTrs.indexOf(cell.tr);
    const rowCells = getRowCells(cell.tr);
    const colIdx = rowCells.indexOf(cell);
    if (colIdx < 0) return null;

    const currentEmpty = isCellEmpty(cell);

    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const dir = key === 'ArrowLeft' ? -1 : 1;
      const nextIdx = colIdx + dir;
      if (nextIdx < 0 || nextIdx >= rowCells.length) return null;
      const nextCell = rowCells[nextIdx];
      const nextEmpty = isCellEmpty(nextCell);

      if (nextEmpty || currentEmpty) {
        let i = nextIdx;
        while (i >= 0 && i < rowCells.length && isCellEmpty(rowCells[i])) i += dir;
        if (i >= 0 && i < rowCells.length) return rowCells[i];
        return rowCells[dir > 0 ? rowCells.length - 1 : 0];
      }
      let last = nextIdx;
      let i = nextIdx + dir;
      while (i >= 0 && i < rowCells.length && !isCellEmpty(rowCells[i])) {
        last = i;
        i += dir;
      }
      return rowCells[last];
    }

    const dir = key === 'ArrowUp' ? -1 : 1;
    const nextRowIdx = rowIdx + dir;
    if (nextRowIdx < 0 || nextRowIdx >= allTrs.length) return null;

    const getVerticalCell = (tr) => {
      const rc = getRowCells(tr);
      return rc[Math.min(colIdx, rc.length - 1)];
    };

    const nextCell = getVerticalCell(allTrs[nextRowIdx]);
    const nextEmpty = isCellEmpty(nextCell);

    if (nextEmpty || currentEmpty) {
      let i = nextRowIdx;
      while (i >= 0 && i < allTrs.length && isCellEmpty(getVerticalCell(allTrs[i]))) i += dir;
      if (i >= 0 && i < allTrs.length) return getVerticalCell(allTrs[i]);
      const edgeRow = allTrs[dir > 0 ? allTrs.length - 1 : 0];
      return getVerticalCell(edgeRow);
    }
    let last = nextCell;
    let i = nextRowIdx + dir;
    while (i >= 0 && i < allTrs.length) {
      const cc = getVerticalCell(allTrs[i]);
      if (isCellEmpty(cc)) break;
      last = cc;
      i += dir;
    }
    return last;
  }
  function makeDisplayCell(td, tr) {
    if (td.tabIndex < 0) td.tabIndex = 0;
    const cell = {
      td, host: td, editor: td, isCombined: false, isDisplayOnly: true, tr,
      _list: [null], _editing: false, _original: null, _applyStyle: null,
      _enterEdit() {},
      _exitEdit() {},
    };
    cell._list = [cell];
    td._acgripCell = cell;
    return cell;
  }
  function makeCell(td, input, tr) {
    setReadOnly(input, true);
    const cell = {
      td, host: input, editor: input, isCombined: false, tr,
      _list: null, _editing: false, _original: null, _applyStyle: null,
      _enterEdit(clearFirst) {
        if (this._editing) return;
        const isInput = (input.tagName === 'INPUT' || input.tagName === 'TEXTAREA');
        this._original = isInput ? (input.value ?? '') : (input.innerHTML ?? '');
        this._editing = true;
        setReadOnly(input, false);
        if (input.classList && input.classList.contains('u-extd')) {
          if (input.dataset.exprRaw != null) {
            input.value = input.dataset.exprRaw;
            delete input.dataset.exprRaw;
          } else {
            input.value = String(tr._row?.延日 ?? '');
          }
          const s = String(input.value || '').trim();
          const isFormula = s !== '' && !/^-?\d+(\.\d+)?$/.test(s);
          input.classList.toggle('extd-formula', isFormula);
        }
        if (input.classList && (input.classList.contains('u-name') || input.classList.contains('u-cn') || input.classList.contains('u-update'))) {
          input.style.setProperty('text-align', 'left', 'important');
          input.style.setProperty('direction', 'ltr', 'important');
        }

        const applyCursor = () => {
          if (!input.isContentEditable) return;
          try {
            const range = document.createRange();
            range.selectNodeContents(input);
            range.collapse(clearFirst ? true : false);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          } catch {}
        };

        if (document.activeElement === input) {
          if (this._applyStyle) this._applyStyle();
          if (input.isContentEditable) {
            requestAnimationFrame(() => { if (this._editing) applyCursor(); });
          }
        } else {
          try { input.focus({ preventScroll: true }); } catch {}
          if (input.isContentEditable) {
            requestAnimationFrame(() => {
              if (!this._editing) return;
              if (document.activeElement !== input) {
                try { input.focus({ preventScroll: true }); } catch {}
              }
              applyCursor();
            });
          }
        }

        if (clearFirst) {
          if (isInput) input.value = '';
          else input.innerHTML = '';
          input.dispatchEvent(new Event('input', { bubbles: true }));
          if (input.setSelectionRange) { try { input.setSelectionRange(0, 0); } catch {} }
          if (input.isContentEditable) {
            requestAnimationFrame(() => { if (this._editing) applyCursor(); });
          }
        }
      },
      _exitEdit(commit) {
        if (!this._editing) return;
        const orig = this._original;
        this._editing = false;
        this._original = null;
        if (td.tabIndex < 0) td.tabIndex = 0;
        if (!commit && orig != null) {
          if (input.tagName === 'INPUT' || input.tagName === 'TEXTAREA') input.value = orig;
          else input.innerHTML = orig;
        }
        setReadOnly(input, true);
        td.classList.remove('editing-expand');
        input.style.width = '';
        input.style.maxWidth = '';

        td.classList.remove('u-focus-expand');

        if (commit) {
          updateDerived(tr);
          scheduleDraftSave();
          setTimeout(() => {
            if (document.activeElement !== input) updateDerived(tr);
          }, 0);
        }
      },
    };
    cell._list = [cell];
    td._acgripCell = cell;
    input._acgripCell = cell;
    return cell;
  }
  function initCell(cell) {
    const { host, editor, td } = cell;
    const isDisplayOnly = !!cell.isDisplayOnly;

    const applyStyle = () => {
      if (cell.isCombined || isDisplayOnly) return;
      const isRecord = editor.classList && editor.classList.contains('u-downloaded');
      if (isRecord) {
        if (cell._editing) td.classList.add('editing-expand');
        else td.classList.add('u-focus-expand');
        requestAnimationFrame(() => autoResizeTextarea(editor));
        return;
      }
      td.classList.add('editing-expand');
      requestAnimationFrame(() => autoResizeInput(editor));
    };
    cell._applyStyle = applyStyle;

    const keydown = (e) => onCellKeydown(e, cell);
    if (!cell.skipHostKeydown) host.addEventListener('keydown', keydown);
    if (editor !== host) editor.addEventListener('keydown', keydown);

    if (!isDisplayOnly) {
      const compositionStart = () => { if (!cell._editing) cell._enterEdit(true); };
      if (!cell.skipHostKeydown) host.addEventListener('compositionstart', compositionStart);
      if (editor !== host) editor.addEventListener('compositionstart', compositionStart);

      const paste = (e) => {
        if (cell._editing) return;
        e.preventDefault();
        if (cell.isCombined) {
          cell._enterEdit(false);
          editor.value = e.clipboardData.getData('text/plain');
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          scheduleDraftSave();
        } else {
          if (editor.tagName === 'INPUT' || editor.tagName === 'TEXTAREA') editor.value = e.clipboardData.getData('text/plain');
          else {
            const html = e.clipboardData.getData('text/html');
            const text = e.clipboardData.getData('text/plain');
            editor.innerHTML = html ? cleanPastedHtml(html) : escapeHtml(text || '');
          }
          cell._editing = true;
          cell._original = '';
          setReadOnly(editor, false);
          td.classList.add('editing-expand');
          editor.dispatchEvent(new Event('input', { bubbles: true }));
          scheduleDraftSave();
        }
      };
      if (!cell.skipHostKeydown) host.addEventListener('paste', paste);
      if (editor !== host) editor.addEventListener('paste', paste);
    }
    const onInputResize = () => {
      if (!cell._editing) return;
      if (cell._applyStyle) cell._applyStyle();
      scheduleDraftSave();
    };
    if (!cell.skipHostKeydown) host.addEventListener('input', onInputResize);
    if (editor !== host) editor.addEventListener('input', onInputResize);
    const onFocus = () => {
      const tr = cell.tr;
      updateSelectionBorders();

      if (editor.classList && (editor.classList.contains('u-name') || editor.classList.contains('u-cn') || editor.classList.contains('u-update'))) {
        editor.style.setProperty('text-align', 'left', 'important');
        editor.style.setProperty('direction', 'ltr', 'important');
        editor.style.setProperty('unicode-bidi', 'plaintext', 'important');
      }

      if (!cell._editing && (editor.tagName === 'INPUT' || editor.tagName === 'TEXTAREA')) {
        try { editor.setSelectionRange(0, 0); } catch {}
        try { editor.scrollLeft = 0; } catch {}
        /* 收集浮动层，触发 #unifiedTableHost 动态撑高，避免多行浮层被裁剪 */
        requestAnimationFrame(() => {
          const _isAbs = (el) => {
            if (!el || !el.isConnected) return false;
            try { return getComputedStyle(el).position === 'absolute'; } catch { return false; }
          };
          /* 同一时刻只有一个 td 处于展开/编辑态：先把不属于当前 td 的旧浮层清掉，
   * 防止切换格子时旧浮层残留导致 padding 计算偏差。 */
          for (const el of [..._activeFloats]) {
            if (!el || !el.isConnected || !td.contains(el)) _activeFloats.delete(el);
          }
          if (cell._editing) {
            if (editor && _isAbs(editor)) _activeFloats.add(editor);
            const resEdit = td.querySelector('.u-res-edit-layer');
            if (resEdit && _isAbs(resEdit)) _activeFloats.add(resEdit);
            const bgmEdit = td.querySelector('.u-bgmid-edit-layer');
            if (bgmEdit && _isAbs(bgmEdit)) _activeFloats.add(bgmEdit);
          } else if (td.classList.contains('u-focus-expand')) {
            const dispFloat = td.querySelector('.u-disp-float');
            if (dispFloat) _activeFloats.add(dispFloat);
            if (cell.isCombined) {
              const layer = td.querySelector('.u-res-display-layer');
              if (layer && _isAbs(layer)) _activeFloats.add(layer);
            }
            if (!cell.isDisplayOnly && editor && _isAbs(editor)) _activeFloats.add(editor);
          }
          _recomputeFloatPad();
        });
      }

      const isRecord = editor.classList && editor.classList.contains('u-downloaded');
      const isDisplayName = cell.isDisplayOnly && td.classList.contains('c-disp');
      const isBgmidCombined = cell.isCombined && td.classList.contains('c-bgmid');
      const isResCombined = cell.isCombined && !td.classList.contains('c-bgmid');
      const isWideInput = editor.classList && (
        editor.classList.contains('u-name') ||
        editor.classList.contains('u-cn') ||
        editor.classList.contains('u-update')
      );

      if (cell._editing) {
        applyStyle();
      } else if (isDisplayName) {
        td.classList.add('u-focus-expand');
        let fl = td.querySelector('.u-disp-float');
        if (!fl) {
          fl = cE('div');
          fl.className = 'u-disp-float';
          fl.textContent = String(td.textContent || '').trim();
          td.appendChild(fl);
        }
        requestAnimationFrame(() => {
          const container = td.closest('#unifiedTableHost') || td.closest('#gmEditOverlay') || document.body;
          const cRect = container.getBoundingClientRect();
          const containerRight = cRect.left + container.clientWidth;
          const tdRect = td.getBoundingClientRect();
          const avail = Math.max(100, containerRight - tdRect.left - 8);
          const clone = document.createElement('span');
          clone.textContent = fl.textContent || '';
          const cs = getComputedStyle(fl);
          Object.assign(clone.style, {
            position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
            top: '-9999px', left: '0',
            width: 'max-content', padding: '0', border: '0', boxSizing: 'border-box',
            whiteSpace: 'pre-wrap', wordBreak: 'break-all',
            fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
            lineHeight: cs.lineHeight || '1.4',
          });
          document.body.appendChild(clone);
          void clone.offsetWidth;
          const measuredW = clone.getBoundingClientRect().width;
          clone.remove();
          const targetW = Math.min(avail, Math.max(tdRect.width, Math.ceil(measuredW) + 16));
          fl.style.setProperty('width', targetW + 'px', 'important');
          fl.style.setProperty('max-width', avail + 'px', 'important');
        });
      } else if (isBgmidCombined) {
        const bgmDisplayA = td.querySelector('.u-bgmid-display');
        const layer = td.querySelector('.u-res-display-layer');
        if (bgmDisplayA && layer) {
          td.classList.add('u-focus-expand');
          setBgmidMultiline(bgmDisplayA, true);
          /* 等 DOM 换行布局完再测 */
          requestAnimationFrame(() => autoResizeFloatingText(layer, bgmDisplayA));
        }
      } else if (isResCombined) {
        const layer = td.querySelector('.u-res-display-layer');
        td.classList.add('u-focus-expand');
        try { updateDerived(tr); } catch (e) {}
        requestAnimationFrame(() => {
          const resDisplay = td.querySelector('.u-res-display');
          if (resDisplay && layer) autoResizeFloatingText(layer, resDisplay);
        });
      } else if (isWideInput) {
        td.classList.add('u-focus-expand');
        requestAnimationFrame(() => autoResizeInput(editor));
      } else if (isRecord) {
        td.classList.add('u-focus-expand');
        try { applyRowBackground(tr); } catch (e) {}
        requestAnimationFrame(() => autoResizeTextarea(editor));
      }
      /* 收集浮动层，触发 #unifiedTableHost 动态撑高，避免多行浮层被裁剪 */
      requestAnimationFrame(() => {
        const _isAbs = (el) => {
          if (!el || !el.isConnected) return false;
          try { return getComputedStyle(el).position === 'absolute'; } catch { return false; }
        };
        if (cell._editing) {
          if (editor && _isAbs(editor)) _activeFloats.add(editor);
          const resEdit = td.querySelector('.u-res-edit-layer');
          if (resEdit && _isAbs(resEdit)) _activeFloats.add(resEdit);
          const bgmEdit = td.querySelector('.u-bgmid-edit-layer');
          if (bgmEdit && _isAbs(bgmEdit)) _activeFloats.add(bgmEdit);
        } else if (td.classList.contains('u-focus-expand')) {
          const dispFloat = td.querySelector('.u-disp-float');
          if (dispFloat) _activeFloats.add(dispFloat);
          if (cell.isCombined) {
            const layer = td.querySelector('.u-res-display-layer');
            if (layer && _isAbs(layer)) _activeFloats.add(layer);
          }
          if (!cell.isDisplayOnly && editor && _isAbs(editor)) _activeFloats.add(editor);
        }
        _recomputeFloatPad();
      });
    };
    if (!cell.skipHostKeydown) host.addEventListener('focus', onFocus);
    if (editor !== host) editor.addEventListener('focus', onFocus);

    if (!isDisplayOnly) {
      const onBlur = () => {
        setTimeout(() => {
          if (cell._editing) {
            if (cell.td.contains(document.activeElement)) return;
            cell._exitEdit(true);
            return;
          }
          if (cell.td.contains(document.activeElement)) return;

          if (cell.isCombined) {
            const td = cell.td;
            td.classList.remove('u-focus-expand');
            const layer = td.querySelector('.u-res-display-layer');
            if (layer) {
              layer.style.width = '';
              layer.style.maxWidth = '';
            }
            if (td.classList.contains('c-bgmid')) {
              const bgmDisplayA = td.querySelector('.u-bgmid-display');
              if (bgmDisplayA) {
                setBgmidMultiline(bgmDisplayA, false);
                bgmDisplayA.style.flex = '';
                bgmDisplayA.style.minWidth = '';
              }
            } else {
              /* 资源列：还原单行（清掉展开态追加的规则行） */
              try { updateDerived(cell.tr); } catch (e) {}
              const resDisplay = td.querySelector('.u-res-display');
              if (resDisplay) {
                resDisplay.style.flex = '';
                resDisplay.style.minWidth = '';
              }
            }
          } else {
            const editor = cell.editor;
            const isWideInput = editor && editor.classList && (
              editor.classList.contains('u-name') ||
              editor.classList.contains('u-cn') ||
              editor.classList.contains('u-update')
            );
            if (isWideInput) {
              cell.td.classList.remove('u-focus-expand');
              editor.style.width = '';
              editor.style.maxWidth = '';
            }
          }
          /* 清理当前 td 相关的浮动层，触发 padding 回落 */
          requestAnimationFrame(() => {
            /* 若焦点只是从本 cell 移到同表格的其它 cell，浮层仍应保留；
   * 只有焦点真正离开 #unifiedTableHost 时才清理。 */
            const ae = document.activeElement;
            const hostEl = document.getElementById('unifiedTableHost');
            const focusStillInTable = !!(ae && hostEl && hostEl.contains(ae));
            if (!focusStillInTable) {
              for (const el of _activeFloats) {
                if (!el || !el.isConnected || cell.td.contains(el)) _activeFloats.delete(el);
              }
            }
            _recomputeFloatPad();
            scheduleRefresh();
          });
        }, 0);
      };
      if (!cell.skipHostKeydown) host.addEventListener('focusout', onBlur);
      if (editor !== host) editor.addEventListener('focusout', onBlur);
    }

    const linkClickCapture = (e) => {
      const a = e.target.closest('a');
      if (!a) return;
      if (e.altKey) {
        e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
        if (cell._editing) cell._exitEdit(true);
        clearRowSelection();
        cell.tr.classList.add('row-selected');
        selAnchorTr = cell.tr;
        updateSelectionBorders();
        const target = cell.host;
        if (target && typeof target.focus === 'function') {
          if (target.tabIndex < 0) target.tabIndex = 0;
          try { target.focus({ preventScroll: true }); } catch {}
        }
        updateSelectionBorders();
      }
    };
    host.addEventListener('click', linkClickCapture, true);
    if (editor !== host) editor.addEventListener('click', linkClickCapture, true);

    const ctxCopy = (e) => {
      const el = e.target.closest('input, textarea, [contenteditable]');
      if (!el) return;
      let text = '', isDefault = false;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        if (el.value !== '') text = el.value;
        else if (el.placeholder) { text = el.placeholder; isDefault = true; }
      } else if (el.isContentEditable) {
        const content = (el.textContent || '').trim();
        if (content !== '') text = content;
        else if (el.placeholder) { text = el.placeholder; isDefault = true; }
      }
      if (!text) return;
      e.preventDefault();
      navigator.clipboard.writeText(text)
      .then(() => showToast((isDefault ? '已复制默认值: ' : '已复制: ') + text))
      .catch(() => showToast('复制失败'));
    };
    host.addEventListener('contextmenu', ctxCopy);
    if (editor !== host) editor.addEventListener('contextmenu', ctxCopy);

    /* 首列 display cell 失焦时移除浮层 */
    if (isDisplayOnly && cell.td.classList.contains('c-disp')) {
      host.addEventListener('focusout', () => {
        setTimeout(() => {
          if (cell.td.contains(document.activeElement)) return;
          cell.td.classList.remove('u-focus-expand');
          const fl = cell.td.querySelector('.u-disp-float');
          if (fl) fl.remove();
        }, 0);
      });
    }
  }
  function clearCellContent(cell) {
    const tr = cell.tr;
    const row = tr._row;
    if (!row) return;

    if (cell.isCombined) {
      row.资源 = '';
      row.规则 = '';
      if (cell.editor) cell.editor.value = '';
      if (cell._ruleCell && cell._ruleCell.editor) cell._ruleCell.editor.value = '';
      updateDerived(tr);
      scheduleDraftSave();
      return;
    }

    const editor = cell.editor;
    if (!editor) return;

    if (editor.classList && editor.classList.contains('u-downloaded')) {
      row.已下载 = [];
      editor.value = '';
      editor.style.height = '20px';
      adjustAdaptiveColumns();
      refreshTempEditedMark(tr);
      applyRowBackground(tr);
      scheduleDraftSave();
      return;
    }

    if (editor.tagName === 'INPUT' || editor.tagName === 'TEXTAREA') {
      editor.value = '';
    } else {
      return;
    }

    editor.dispatchEvent(new Event('input', { bubbles: true }));
    refreshTempEditedMark(tr);
    applyRowBackground(tr);
    scheduleDraftSave();
  }

  function onCellKeydown(e, cell) {
    const key = e.key;
    const editing = cell._editing;
    const tr = cell.tr;
    const isDisplayOnly = !!cell.isDisplayOnly;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (key === 'a' || key === 'A') && !editing) {
      e.preventDefault(); e.stopPropagation();
      const allTrs = getSelectableTrs();
      if (allTrs.length) {
        for (const t of allTrs) t.classList.add('row-selected');
        selAnchorTr = tr;
        updateSelectionBorders();
      }
      return;
    }
    if (e.ctrlKey && e.shiftKey && !e.altKey && !editing && ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(key)) {
      e.preventDefault(); e.stopPropagation();
      const target = ctrlArrowTarget(cell, key);
      if (target && target.tr) {
        const base = (selAnchorTr && selAnchorTr.isConnected) ? selAnchorTr : cell.tr;
        if (!selAnchorTr || !selAnchorTr.isConnected) selAnchorTr = base;
        setRangeSelection(base, target.tr);
        pendingEditMode = false;
        setTimeout(() => { try { target.host.focus({ preventScroll: true }); } catch {} }, 0);
      }
      return;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && !editing && ['ArrowUp','ArrowDown','ArrowLeft','ArrowRight'].includes(key)) {
      e.preventDefault(); e.stopPropagation();
      const target = ctrlArrowTarget(cell, key);
      if (target && target.tr) {
        selectSingle(target.tr);
        selAnchorTr = target.tr;
        pendingEditMode = false;
        setTimeout(() => { try { target.host.focus({ preventScroll: true }); } catch {} }, 0);
      }
      return;
    }

    if (isDisplayOnly) {
      if (key === 'Tab' || key === 'Enter') {
        e.preventDefault(); e.stopPropagation();
        const dir = ((key === 'Tab' && !e.shiftKey) || (key === 'Enter' && !e.shiftKey)) ? 1 : -1;
        navigateInSelection(cell, dir, pendingEditMode, key === 'Tab' ? 'tab' : 'enter');
        return;
      }
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) {
        e.preventDefault(); e.stopPropagation();
        if (e.shiftKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
          const trs = getMainTrs();
          const curIdx = trs.indexOf(tr);
          if (curIdx < 0) return;
          const base = (selAnchorTr && selAnchorTr.isConnected) ? selAnchorTr : tr;
          if (!selAnchorTr || !selAnchorTr.isConnected) selAnchorTr = base;
          const newIdx = curIdx + (key === 'ArrowUp' ? -1 : 1);
          if (newIdx < 0 || newIdx >= trs.length) return;
          setRangeSelection(base, trs[newIdx]);
          const rowCells = getRowCells(tr);
          const colIdx = rowCells.indexOf(cell);
          const targetCells = getRowCells(trs[newIdx]);
          const target = targetCells[Math.min(colIdx, targetCells.length - 1)] || targetCells[0];
          if (target) try { target.host.focus({ preventScroll: true }); } catch {}
        } else if (!e.shiftKey) {
          pendingEditMode = false;
          navigateDirection(cell, key);
        }
        return;
      }
      return;
    }

    if (key === 'F2') {
      e.preventDefault(); e.stopPropagation();
      if (editing) {
        const hostEl = cell.host;
        const tdEl = cell.td;
        if (tdEl.tabIndex < 0) tdEl.tabIndex = 0;
        cell._exitEdit(true);
        setTimeout(() => {
          if (tdEl.contains(document.activeElement)) return;
          try { hostEl.focus({ preventScroll: true }); } catch {}
          if (!tdEl.contains(document.activeElement)) {
            try { tdEl.focus({ preventScroll: true }); } catch {}
          }
        }, 0);
      } else {
        cell._enterEdit(false);
      }
      return;
    }
    if (key === 'Escape') {
      if (editing) {
        e.preventDefault(); e.stopPropagation();
        const hostEl = cell.host;
        const tdEl = cell.td;
        if (tdEl.tabIndex < 0) tdEl.tabIndex = 0;
        cell._exitEdit(false);
        const refocus = () => {
          if (tdEl.contains(document.activeElement)) return;
          try { hostEl.focus({ preventScroll: true }); } catch {}
          if (!tdEl.contains(document.activeElement)) {
            try { tdEl.focus({ preventScroll: true }); } catch {}
          }
        };
        refocus();
        setTimeout(refocus, 0);
      }
      return;
    }
    if (key === 'Tab' || key === 'Enter') {
      if (key === 'Enter' && editing && cell.editor.tagName === 'TEXTAREA' && e.altKey) {
        e.preventDefault(); e.stopPropagation();
        const ta = cell.editor;
        const start = ta.selectionStart, end = ta.selectionEnd;
        const val = ta.value;
        ta.value = val.slice(0, start) + '\n' + val.slice(end);
        ta.selectionStart = ta.selectionEnd = start + 1;
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        autoResizeTextarea(ta);
        return;
      }

      e.preventDefault(); e.stopPropagation();
      const wasEditing = cell._editing;
      const isForward = ((key === 'Tab' && !e.shiftKey) || (key === 'Enter' && !e.shiftKey));
      const dir = isForward ? 1 : -1;
      const keyType = key === 'Tab' ? 'tab' : 'enter';
      const allTrs = [...tbody.children].filter(t => t._row);

      if (wasEditing && cell.isCombined) {
        if (keyType === 'tab') {
          if (cell._ruleCell && isForward) {
            setTimeout(() => { try { cell._ruleCell.editor.focus(); } catch {} }, 0);
            return;
          }
          if (!cell._ruleCell && !isForward && cell._parent && cell._parent !== cell) {
            setTimeout(() => { try { cell._parent.editor.focus(); } catch {} }, 0);
            return;
          }
        }
        if (keyType === 'enter') {
          const rowIdx = allTrs.indexOf(cell.tr);
          const nRow = ((rowIdx + dir) % allTrs.length + allTrs.length) % allTrs.length;
          const targetTr = allTrs[nRow];
          let targetResCell = null;
          for (const td of targetTr.children) {
            const c = td._acgripCell;
            if (c && c.isCombined && !c._isRuleCell) { targetResCell = c; break; }
          }
          if (targetResCell) {
            if (!targetResCell._editing) targetResCell._enterEdit(false);
            const isRule = !!cell._isRuleCell;
            const focusCell = isRule ? targetResCell._ruleCell : targetResCell;
            cell._exitEdit(true);
            if (!targetTr.classList.contains('row-selected')) {
              clearRowSelection();
              targetTr.classList.add('row-selected');
            }
            selAnchorTr = targetTr;
            updateSelectionBorders();
            pendingEditMode = true;
            setTimeout(() => {
              if (focusCell && focusCell.editor) try { focusCell.editor.focus(); } catch {}
            }, 0);
            return;
          }
        }
      }

      const selTrs = getSelectedRows();
      const singleRow = selTrs.length <= 1;
      let target = null;

      if (singleRow && keyType === 'tab') {
        const allCells = [];
        for (const t of allTrs) for (const c of getRowCells(t)) allCells.push(c);
        const pos = allCells.indexOf(cell);
        if (pos >= 0) target = allCells[(pos + dir + allCells.length) % allCells.length];
      } else if (singleRow && keyType === 'enter') {
        const rowIdx = allTrs.indexOf(cell.tr);
        const rowCells = getRowCells(cell.tr);
        const colIdx = rowCells.indexOf(cell);
        if (colIdx >= 0) {
          const nRow = ((rowIdx + dir) % allTrs.length + allTrs.length) % allTrs.length;
          const targetCells = getRowCells(allTrs[nRow]);
          target = targetCells[Math.min(colIdx, targetCells.length - 1)];
        }
      } else {
        const trs = selTrs;
        if (keyType === 'tab') {
          const allCells = getCellList(trs);
          const pos = allCells.indexOf(cell);
          if (pos >= 0) target = allCells[(pos + dir + allCells.length) % allCells.length];
        } else {
          const colCount = Math.max(...trs.map(t => getRowCells(t).length));
          const allCells = [];
          for (let c = 0; c < colCount; c++) for (const t of trs) {
            const cells = getRowCells(t);
            if (cells[c]) allCells.push(cells[c]);
          }
          const pos = allCells.indexOf(cell);
          if (pos >= 0) target = allCells[(pos + dir + allCells.length) % allCells.length];
        }
      }

      if (wasEditing) cell._exitEdit(true);
      pendingEditMode = wasEditing;

      if (target) {
        const ttr = target.tr;
        if (!ttr.classList.contains('row-selected')) {
          clearRowSelection();
          ttr.classList.add('row-selected');
        }
        updateSelectionBorders();

        const targetCanEdit = !target.isDisplayOnly;
        if (wasEditing && targetCanEdit) {
          if (!target._editing) target._enterEdit(false);
          const focusEl = (() => {
            if (!target.isCombined) return target.editor || target.host;
            if (target.td !== cell.td && dir < 0 && target._ruleCell) return target._ruleCell.editor;
            return target.editor || target.host;
          })();
          setTimeout(() => {
            try { focusEl.focus({ preventScroll: true }); } catch {}
            if (focusEl.isContentEditable) {
              requestAnimationFrame(() => {
                if (document.activeElement !== focusEl) {
                  try { focusEl.focus({ preventScroll: true }); } catch {}
                }
              });
            }
          }, 0);
        } else {
          if (target._editing) target._exitEdit(true);
          setTimeout(() => { try { target.host.focus({ preventScroll: true }); } catch {} }, 0);
        }
      }
      return;
    }

    if (!editing && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(key)) {
      e.preventDefault(); e.stopPropagation();
      if (e.shiftKey && (key === 'ArrowUp' || key === 'ArrowDown')) {
        extendRowSelection(cell, key === 'ArrowUp' ? -1 : 1);
      } else if (!e.shiftKey) {
        pendingEditMode = false;
        navigateDirection(cell, key);
      }
      return;
    }
    if (!editing && (key === 'Backspace' || key === 'Delete')) {
      e.preventDefault(); e.stopPropagation();
      clearCellContent(cell);
      return;
    }
    if (!editing && key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      cell._enterEdit(true);
      if (cell.editor.tagName !== 'INPUT' && cell.editor.tagName !== 'TEXTAREA') {
        e.preventDefault();
        try { document.execCommand('insertText', false, key); } catch {}
      }
      return;
    }
  }
  function navigateInSelection(currentCell, delta, keepEditing, keyType) {
    const allTrs = [...tbody.children].filter(t => t._row);
    const selTrs = getSelectedRows();
    const singleRow = selTrs.length <= 1;
    let target = null;

    if (singleRow && keyType === 'tab') {
      const allCells = [];
      for (const tr of allTrs) for (const c of getRowCells(tr)) allCells.push(c);
      const pos = allCells.indexOf(currentCell);
      if (pos < 0) return;
      target = allCells[((pos + delta) % allCells.length + allCells.length) % allCells.length];
    } else if (singleRow && keyType === 'enter') {
      const rowIdx = allTrs.indexOf(currentCell.tr);
      const rowCells = getRowCells(currentCell.tr);
      const colIdx = rowCells.indexOf(currentCell);
      if (colIdx < 0) return;
      const nRow = ((rowIdx + delta) % allTrs.length + allTrs.length) % allTrs.length;
      const targetCells = getRowCells(allTrs[nRow]);
      target = targetCells[Math.min(colIdx, targetCells.length - 1)];
    } else {
      const trs = selTrs;
      if (keyType === 'tab') {
        const allCells = getCellList(trs);
        const pos = allCells.indexOf(currentCell);
        if (pos < 0) return;
        target = allCells[((pos + delta) % allCells.length + allCells.length) % allCells.length];
      } else {
        const colCount = Math.max(...trs.map(t => getRowCells(t).length));
        const allCells = [];
        for (let c = 0; c < colCount; c++) for (const tr of trs) {
          const cells = getRowCells(tr);
          if (cells[c]) allCells.push(cells[c]);
        }
        const pos = allCells.indexOf(currentCell);
        if (pos < 0) return;
        target = allCells[((pos + delta) % allCells.length + allCells.length) % allCells.length];
      }
    }
    if (!target) return;
    const tr = target.tr;
    if (!tr.classList.contains('row-selected')) {
      selectSingle(tr);
      selAnchorTr = tr;
    }

    const targetCanEdit = !target.isDisplayOnly;
    if (keepEditing && targetCanEdit) {
      if (!target._editing) target._enterEdit(false);
      const focusEl = (() => {
        if (!target.isCombined) return target.editor || target.host;
        if (target.td !== currentCell.td && delta < 0 && target._ruleCell) return target._ruleCell.editor;
        return target.editor || target.host;
      })();
      const doFocus = () => {
        try { focusEl.focus({ preventScroll: true }); } catch {}
        if (focusEl.isContentEditable) {
          requestAnimationFrame(() => {
            if (document.activeElement !== focusEl) {
              try { focusEl.focus({ preventScroll: true }); } catch {}
            }
          });
        }
      };
      setTimeout(doFocus, 0);
    } else {
      if (target._editing) target._exitEdit(true);
      setTimeout(() => { try { target.host.focus({ preventScroll: true }); } catch {} }, 0);
    }
  }
  function navigateDirection(cell, key) {
    const allTrs = [...tbody.children].filter(t => t._row);
    const rowIdx = allTrs.indexOf(cell.tr);
    const rowCells = getRowCells(cell.tr);
    const colIdx = rowCells.indexOf(cell);
    if (colIdx < 0) return;
    let target = null;
    if (key === 'ArrowUp' || key === 'ArrowDown') {
      const nRow = rowIdx + (key === 'ArrowUp' ? -1 : 1);
      if (nRow < 0 || nRow >= allTrs.length) return;
      const targetTr = allTrs[nRow];
      const targetCells = getRowCells(targetTr);
      target = targetCells[Math.min(colIdx, targetCells.length - 1)];
      if (!target) return;
      selectSingle(targetTr);
      selAnchorTr = targetTr;
    } else {
      const nCol = colIdx + (key === 'ArrowLeft' ? -1 : 1);
      if (nCol < 0 || nCol >= rowCells.length) return;
      target = rowCells[nCol];
      if (!target) return;
    }
    const focusTarget = () => {
      if (!target.host) return;
      if (target.host.tabIndex < 0) target.host.tabIndex = 0;
      try { target.host.focus({ preventScroll: true }); } catch {}
    };
    focusTarget();
    requestAnimationFrame(() => {
      if (document.activeElement === target.host ||
          (target.host && target.host.contains(document.activeElement))) return;
      focusTarget();
    });
  }

  /* ===== updateDerived ===== */
  function tdBgmidOf(tr) {
    if (!tr) return null;
    for (const td of tr.children) {
      if (td.classList && td.classList.contains('c-bgmid')) return td._acgripCell || null;
    }
    return null;
  }

  function updateDerived(tr) {
    const row = tr._row, parsed = parseBGMID(row.BGMID);
    const ph = (cls, v) => { const el = tr.querySelector('.' + cls); if (el) el.placeholder = v || ''; };
    ph('u-name', parsed.名称); ph('u-cn', parsed.中文); ph('u-year', normalizeYearDisplay(parsed.年));
    ph('u-kai', normalizeKai(parsed.开播 ?? 0) || ''); ph('u-max', parsed.最大);

    /* 手动覆盖默认值：默认值（BGMID 解析）非空且用户值与默认值不同 -> 加粗。
     * 比较走显示口径（年补两位、开播补多少位），避免 2026 与 26、10 与 1000 被误判成冲突。 */
    const overDef = (cls, defText, curText) => {
      const el = tr.querySelector('.' + cls); if (!el) return;
      const td = el.closest('td'); if (!td) return;
      const d = String(defText ?? '').trim(), c = String(curText ?? '').trim();
      td.classList.toggle('override-default', !!d && !!c && d !== c);
    };
    overDef('u-name', parsed.名称, row.名称);
    overDef('u-cn', parsed.中文, row.中文);
    overDef('u-year', normalizeYearDisplay(parsed.年), normalizeYearDisplay(row.年));
    overDef('u-kai', normalizeKai(parsed.开播 ?? 0) || '', normalizeKai(row.开播 ?? 0) || '');
    overDef('u-max', parsed.最大, row.最大);

    const nextInput = tr.querySelector('.u-next');
    if (nextInput) {
      const isEditing = nextInput._acgripCell && nextInput._acgripCell._editing;
      if (!isEditing) nextInput.value = pad2Display(row.下集);
    }
    const kaiInput = tr.querySelector('.u-kai');
    if (kaiInput) {
      const isEditing = kaiInput._acgripCell && kaiInput._acgripCell._editing;
      if (!isEditing) {
        const raw = String(row.开播 ?? '').trim();
        const num = Number(raw);
        if (raw && Number.isFinite(num) && num > 0 && num < 1000) kaiInput.value = String(normalizeKai(num));
        else kaiInput.value = raw;
        /* 默认值（BGMID 解析出的开播）也按同一口径显示与高亮：
         * 输入值优先，空值时用解析值。 */
        const effectiveRaw = raw || String(parsed.开播 ?? '').trim();
        const effectiveNum = Number(effectiveRaw);
        const effectiveShown = effectiveRaw && Number.isFinite(effectiveNum) && effectiveNum > 0 && effectiveNum < 1000
          ? Number(normalizeKai(effectiveNum))
          : Number(kaiInput.value || effectiveRaw);
        const tdKai = kaiInput.closest('td');
        if (tdKai) tdKai.classList.toggle('hl-warn', Number.isFinite(effectiveShown) && effectiveShown > 0 && effectiveShown % 100 === 0);
      }
    }

    const yearInput = tr.querySelector('.u-year');
    if (yearInput) {
      const isEditing = yearInput._acgripCell && yearInput._acgripCell._editing;
      if (!isEditing) {
        const raw = String(row.年 ?? '').trim();
        /* 只有用户自己填的年份写进 value；空值时留空，交给 placeholder 显示
         * BGMID 解析出的默认年份——否则默认值会拿到正常值的亮色（#d4d4d4），
         * 跟名称/中文/开播等默认格子的暗色不一致。 */
        yearInput.value = raw ? (normalizeYearDisplay(raw) || raw) : '';
      }
    }
    const houInput = tr.querySelector('.u-hou');
    if (houInput) {
      const isEditing = houInput._acgripCell && houInput._acgripCell._editing;
      if (!isEditing) houInput.value = normalizeHouDisplay(row.放送 ?? '');
    }

    const dlInput = tr.querySelector('.u-downloaded');
    if (dlInput) {
      const isFocused = document.activeElement === dlInput;
      const items = parseDownloadedToList(row.已下载);
      const note = recordNoteFor(row);
      dlInput.title = items.join('\n') + (note && note.lines.length
        ? `\n\n${note.header}（${note.lines.length}）：\n${note.lines.slice(0, 60).join('\n')}${note.lines.length > 60 ? '\n…' : ''}`
        : '');
      if (!isFocused) {
        dlInput.value = buildDownloadedCompact(items, note);
        dlInput.style.height = '20px';
      }
    }

    const resDisplay = tr.querySelector('.u-res-display');
    if (resDisplay) {
      resDisplay.innerHTML = '';
      const info = getResourceDisplayInfo(row);
      const tdCombinedRes = resDisplay.closest('.u-cell.u-combined');
      const isExpanded = !!(tdCombinedRes && tdCombinedRes.classList.contains('u-focus-expand'));

      const buildHighlightedNodes = (text, highlight) => {
        const frag = document.createDocumentFragment();
        const s = String(text ?? '');
        if (!s) return frag;
        if (highlight === 'last') {
          const head = s.slice(0, -1);
          const tail = s.slice(-1);
          if (head) frag.appendChild(document.createTextNode(head));
          if (tail) {
            const sp = cE('span');
            sp.className = 'hl-warn';
            sp.textContent = tail;
            frag.appendChild(sp);
          }
        } else if (highlight === 'full') {
          const sp = cE('span');
          sp.className = 'hl-warn';
          sp.textContent = s;
          frag.appendChild(sp);
        } else {
          frag.appendChild(document.createTextNode(s));
        }
        return frag;
      };

      const attachLinkClick = (a) => {
        a.addEventListener('click', (e) => {
          if (e.altKey) {
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
            clearRowSelection();
            tr.classList.add('row-selected');
            selAnchorTr = tr;
            updateSelectionBorders();
            const firstCell = getRowCells(tr)[0];
            if (firstCell && firstCell.host && firstCell.host.focus) try { firstCell.host.focus(); } catch {}
          } else e.stopPropagation();
        }, true);
      };

      const resVal = String(row.资源 ?? '').trim();
      const ruleVal = String(row.规则 ?? '').trim();
      /* 显示时间与写入格式解耦：规则是链接时资源列存的是 delta，这里换算成"播出 + delta" */
      const resTime = getResourceTimeValue(row);
      const hasTime = !!resTime.dh;

      if (isExpanded) {
        /* 展开态（悬浮多行）：
         * - 有时间值：第一行显示基础 DHHMM（不带链接首字母）
         * - 无时间值：不显示域名等，只显示规则/链接 */
        const lines = [];
        if (hasTime) {
          lines.push({ text: formatDHHMM(resTime.dh), href: '', highlight: '' });
        }
        if (ruleVal) {
          const exp = expandResourceUrl(ruleVal, row);
          lines.push({ text: ruleVal, href: isHttpUrl(exp) ? exp : '', highlight: '' });
        } else if (resVal && !hasTime) {
          const exp = expandResourceUrl(resVal, row);
          lines.push({ text: resVal, href: isHttpUrl(exp) ? exp : '', highlight: '' });
        }
        lines.forEach((item, idx) => {
          if (idx > 0) resDisplay.appendChild(document.createTextNode('\n'));
          if (item.href) {
            const a = cE('a');
            a.href = item.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
            a.textContent = item.text;
            attachLinkClick(a);
            resDisplay.appendChild(a);
          } else {
            resDisplay.appendChild(document.createTextNode(item.text));
          }
        });
      } else {
        /* 紧凑文本（时间+首字母 或 域名） */
        if (info.href) {
          const a = cE('a');
          a.href = info.href; a.target = '_blank'; a.rel = 'noopener noreferrer';
          a.appendChild(buildHighlightedNodes(info.text, info.highlight));
          attachLinkClick(a);
          resDisplay.appendChild(a);
        } else {
          resDisplay.appendChild(buildHighlightedNodes(info.text, info.highlight));
        }
      }

      const tipParts = [];
      if (hasTime) tipParts.push(formatDHHMM(resTime.dh));
      if (ruleVal) tipParts.push(ruleVal);
      else if (resVal && !hasTime) tipParts.push(resVal);
      resDisplay.title = tipParts.join('\n');
    }

    const dispCell = tr.querySelector('.u-display-name');
    if (dispCell) {
      const existingFloat = dispCell.querySelector('.u-disp-float');
      const isExpanded = dispCell.classList.contains('u-focus-expand');
      dispCell.innerHTML = '';
      const text = getDisplayName(row, parsed);
      const bgmId = getBgmIdFromBGMID(row.BGMID);
      const link = bgmId ? `https://bangumi.tv/subject/${bgmId}` : '';
      if (link && text) {
        const a = cE('a');
        a.href = link; a.target = '_blank'; a.rel = 'noopener noreferrer';
        a.textContent = text;
        a.addEventListener('click', (e) => {
          if (e.altKey) {
            e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
            clearRowSelection();
            tr.classList.add('row-selected');
            selAnchorTr = tr;
            updateSelectionBorders();
            const firstCell = getRowCells(tr)[0];
            if (firstCell && firstCell.host && firstCell.host.focus) try { firstCell.host.focus(); } catch {}
          }
        }, true);
        dispCell.appendChild(a);
      } else dispCell.textContent = text;
      const userCN = String(row.中文 ?? '').trim();
      const userNAME = String(row.名称 ?? '').trim();
      dispCell.classList.toggle('from-default', !userCN && !userNAME && !!text);
      setupContextCopy(dispCell, () => text);
      /* 保留浮层：避免展开态被重建清掉，导致高度回落、下方内容被截断 */
      if (existingFloat && isExpanded) {
        existingFloat.textContent = text;
        dispCell.appendChild(existingFloat);
        _activeFloats.add(existingFloat);
        _recomputeFloatPad();
      }
    }

    const totalCell = tr.querySelector('.u-total');
    if (totalCell) {
      totalCell.textContent = getTotalEpisodes(row) || '';
      setupContextCopy(totalCell, () => totalCell.textContent);
    }
    const airCell = tr.querySelector('.u-air');
    if (airCell) {
      airCell.innerHTML = computeAirTimeText(row, parsed, lookupDelay);
      setupContextCopy(airCell, () => airCell.textContent);
    }
    const extW = tr.querySelector('.u-extw');
    if (extW) {
      const manualW = String(row.延周 ?? '').trim();
      if (manualW) { extW.placeholder = ''; extW.title = ''; }
      else {
        const { total, matched } = lookupDelay(row, parsed);
        extW.placeholder = matched ? String(total) : '';
        extW.title = matched ? `计算值: ${total}` : '';
      }
    }
    const extD = tr.querySelector('.u-extd');
    const extDCell = extD ? extD._acgripCell : null;
    if (extD && !(extDCell && extDCell._editing)) {
      const manualD = String(row.延日 ?? '').trim();
      const isFormula = manualD !== '' && !/^-?\d+(\.\d+)?$/.test(manualD);
      extD.classList.toggle('extd-formula', isFormula);
      if (isFormula) {
        const v = evalDelayFormula(manualD, row);
        if (Number.isFinite(v)) {
          extD.value = String(v);
          extD.dataset.exprRaw = manualD;
          extD.title = `公式: ${manualD} = ${v}`;
        }
      } else if (manualD) {
        delete extD.dataset.exprRaw;
        extD.value = manualD;
      } else {
        delete extD.dataset.exprRaw;
        extD.value = '';
      }
    }
    tr.querySelectorAll('input').forEach(input => {
      if (!input.title) input.title = input.value || input.placeholder || '';
    });

    /* BGMID 显示层：整个格子就是一个超链接（或纯文本）
     * 展开态下跳过 textContent 更新（否则会把 `setBgmidMultiline` 插入的换行清掉），
     * href / title 仍更新（保证点击和提示信息正确）。 */
    const bgmDisplayA = tr.querySelector('.u-bgmid-display');
    if (bgmDisplayA) {
      const text = String(row.BGMID ?? '').trim();
      const url = String(row.BGMIDURL ?? '').trim();
      const displayText = text || url;
      /* 展开态下跳过 textContent 更新（否则会清掉 setBgmidMultiline 插入的换行）；
       * href / title 仍更新以保证点击和提示正确 */
      if (bgmDisplayA.dataset.multilineExpanded !== '1') {
        if (bgmDisplayA.textContent !== displayText) bgmDisplayA.textContent = displayText;
      }
      bgmDisplayA.title = [text, url].filter(Boolean).join('\n') || '';
      if (url) {
        if (bgmDisplayA.getAttribute('href') !== url) bgmDisplayA.setAttribute('href', url);
      } else {
        if (bgmDisplayA.hasAttribute('href')) bgmDisplayA.removeAttribute('href');
      }
    }
    /* 编辑态下同步 input（提交/回滚后 UI 立刻正确） */
    const bgmTextInputEl = tr.querySelector('.u-bgmid-text-input');
    const bgmUrlInputEl = tr.querySelector('.u-bgmid-url-input');
    const bgmCellObj = tdBgmidOf(tr);
    if (bgmTextInputEl && !(bgmCellObj && bgmCellObj._editing)) {
      if (bgmTextInputEl.value !== String(row.BGMID ?? '')) bgmTextInputEl.value = String(row.BGMID ?? '');
    }
    if (bgmUrlInputEl && !(bgmCellObj && bgmCellObj._editing)) {
      if (bgmUrlInputEl.value !== String(row.BGMIDURL ?? '')) bgmUrlInputEl.value = String(row.BGMIDURL ?? '');
    }

    tr.querySelectorAll('.u-cell.c-disp, .u-cell.c-total, .u-cell.c-air').forEach(td => {
      td.title = td.textContent || '';
    });
    applyRowHighlight(tr);
    ['.u-name', '.u-cn', '.u-update'].forEach(sel => {
      const el = tr.querySelector(sel);
      if (el) {
        el.style.setProperty('text-align', 'left', 'important');
        el.style.setProperty('direction', 'ltr', 'important');
        el.style.setProperty('unicode-bidi', 'plaintext', 'important');
      }
    });
    if (document.activeElement && document.activeElement.tagName === 'INPUT') {
      const ae = document.activeElement;
      if (ae.classList.contains('u-name') || ae.classList.contains('u-cn') || ae.classList.contains('u-update')) {
        const ac = ae._acgripCell;
        if (ac && !ac._editing) {
          try { ae.setSelectionRange(0, 0); } catch {}
          try { ae.scrollLeft = 0; } catch {}
        }
      }
    }
    refreshTempEditedMark(tr);
    applyRowBackground(tr);
  }

  function makeNumberInput(className, row, key, onInput) {
    const input = cE('input'); input.type = 'text'; input.inputMode = 'decimal'; input.autocomplete = 'off';
    input.className = className; input.value = row[key] ?? ''; input.style.textAlign = 'center';
    input.addEventListener('input', () => { row[key] = input.value; if (onInput) onInput(input, row, key); });
    return input;
  }

  function buildRow(row) {
    const tr = cE('tr'); tr._row = row;

    /* 1. 显示名列 */
    const tdDisp = cE('td'); tdDisp.className = 'u-cell c-disp u-display-name';
    makeDisplayCell(tdDisp, tr);
    initCell(tdDisp._acgripCell);

    /* 2. 资源列（两格：资源、规则） */
    const tdCombined = cE('td'); tdCombined.className = 'u-cell u-combined';
    const displayLayer = cE('div'); displayLayer.className = 'u-res-display-layer';
    const resDisplay = cE('span'); resDisplay.className = 'u-res-display';
    const editBtn = cE('button');
    editBtn.type = 'button'; editBtn.className = 'u-res-edit-btn'; editBtn.textContent = '✎'; editBtn.title = '编辑资源 / 规则';
    displayLayer.append(resDisplay, editBtn);
    const editLayer = cE('div');
    editLayer.className = 'u-res-edit-layer';
    editLayer.style.display = 'none';
    const resInput = cE('input');
    resInput.type = 'text'; resInput.autocomplete = 'off'; resInput.className = 'u-res';
    resInput.value = row.资源 ?? '';
    const ruleInput = cE('input');
    ruleInput.type = 'text'; ruleInput.autocomplete = 'off'; ruleInput.className = 'u-rule';
    ruleInput.value = row.规则 || '';
    const doneBtn = cE('button');
    doneBtn.type = 'button'; doneBtn.className = 'u-res-edit-btn'; doneBtn.textContent = '✓'; doneBtn.style.color = '#8c8';
    const plusBtn = cE('button');
    plusBtn.type = 'button'; plusBtn.className = 'u-res-edit-btn'; plusBtn.textContent = '+'; plusBtn.style.color = '#66c6ff';
    plusBtn.title = '从最近未匹配的手动下载种子添加规则';
    editLayer.append(resInput, ruleInput, doneBtn, plusBtn);
    tdCombined.append(displayLayer, editLayer);

    const enterEdit = () => {
      displayLayer.style.display = 'none';
      editLayer.style.display = 'flex';
      tdCombined.classList.add('editing');
      tdCombined.classList.remove('u-focus-expand');
      tdCombined.style.outline = 'none';
      requestAnimationFrame(() => {
        if (document.activeElement !== resInput && document.activeElement !== ruleInput) {
          try { resInput.focus(); } catch {}
        }
        autoResizeEditLayer(editLayer, ruleInput);
      });
    };
    const exitEdit = () => {
      editLayer.style.display = 'none';
      displayLayer.style.display = 'flex';
      tdCombined.classList.remove('editing');
      tdCombined.classList.remove('u-focus-expand');
      tdCombined.style.outline = '';
      updateDerived(tr);
    };

    resInput.addEventListener('input', () => { row.资源 = resInput.value; updateDerived(tr); scheduleRefresh(); });
    ruleInput.addEventListener('input', () => {
      row.规则 = ruleInput.value.trim();
      requestAnimationFrame(() => autoResizeEditLayer(editLayer, ruleInput));
      scheduleRefresh();
    });

    const combinedEdit = { _editing: false, _original: null };
    const resCell = {
      td: tdCombined, host: tdCombined, editor: resInput, isCombined: true, tr,
      _parent: null, _ruleCell: null, _applyStyle: null, _isRuleCell: false,
      get _editing() { return combinedEdit._editing; },
      set _editing(v) { combinedEdit._editing = v; },
      get _original() { return combinedEdit._original; },
      set _original(v) { combinedEdit._original = v; },
      _enterEdit(clearFirst) {
        if (combinedEdit._editing) return;
        combinedEdit._original = { 资源: String(row.资源 ?? ''), 规则: String(row.规则 ?? '') };
        combinedEdit._editing = true;
        setReadOnly(resInput, false);
        setReadOnly(ruleInput, false);
        enterEdit();
        if (clearFirst) {
          resInput.value = ''; ruleInput.value = '';
          row.资源 = ''; row.规则 = '';
          updateDerived(tr);
        }
      },
      _exitEdit(commit) {
        if (!combinedEdit._editing) return;
        if (!commit) {
          row.资源 = combinedEdit._original.资源;
          row.规则 = combinedEdit._original.规则;
          resInput.value = row.资源;
          ruleInput.value = row.规则;
          updateDerived(tr);
        }
        combinedEdit._editing = false;
        combinedEdit._original = null;
        setReadOnly(resInput, true);
        setReadOnly(ruleInput, true);
        exitEdit();
        scheduleDraftSave();
      },
    };
    const ruleCell = {
      td: tdCombined, host: tdCombined, editor: ruleInput, isCombined: true, tr,
      _parent: null, _applyStyle: null, _isRuleCell: true,
      skipHostKeydown: true,
      get _editing() { return combinedEdit._editing; },
      set _editing(v) { combinedEdit._editing = v; },
      get _original() { return combinedEdit._original; },
      set _original(v) { combinedEdit._original = v; },
      _enterEdit(clearFirst) {
        resCell._enterEdit(clearFirst);
        setTimeout(() => { try { ruleInput.focus(); } catch {} }, 0);
      },
      _exitEdit(commit) { resCell._exitEdit(commit); },
    };
    resCell._parent = resCell;
    resCell._ruleCell = ruleCell;
    ruleCell._parent = resCell;
    Object.defineProperty(resCell, '_list', {
      configurable: true, enumerable: false,
      get() { return combinedEdit._editing ? [resCell, ruleCell] : [resCell]; },
    });
    Object.defineProperty(ruleCell, '_list', {
      configurable: true, enumerable: false,
      get() { return [ruleCell]; },
    });

    tdCombined._acgripCell = resCell;
    resInput._acgripCell = resCell;
    ruleInput._acgripCell = ruleCell;
    tdCombined.tabIndex = 0;

    editBtn.addEventListener('click', (e) => { e.stopPropagation(); resCell._enterEdit(false); });
    doneBtn.addEventListener('click', () => { resCell._exitEdit(true); try { tdCombined.focus(); } catch {} });
    plusBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openUnmatchedSeedPicker(tr._row, () => {
        resInput.value = String(tr._row.资源 ?? '');
        ruleInput.value = String(tr._row.规则 ?? '');
        updateDerived(tr);
        scheduleDraftSave();
      });
    });

    initCell(resCell);
    initCell(ruleCell);

    /* 3. 下集 */
    const tdNext = cE('td'); tdNext.className = 'u-cell';
    const nextInput = makeNumberInput('u-next', row, '下集', () => { updateDerived(tr); scheduleRefresh(); });
    nextInput.addEventListener('blur', () => {
      const v = String(nextInput.value).trim(); const n = parseInt(v, 10);
      if (Number.isFinite(n) && n >= 0) { row.下集 = String(n); }
      updateDerived(tr);
    });
    tdNext.appendChild(nextInput);
    makeCell(tdNext, nextInput, tr);
    const nextCell = tdNext._acgripCell;
    const origNextEnter = nextCell._enterEdit.bind(nextCell);
    nextCell._enterEdit = function (clearFirst) {
      if (!this._editing && !clearFirst) {
        nextInput.value = String(tr._row.下集 ?? '');
        if (nextInput.setSelectionRange) {
          try { nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length); } catch {}
        }
      }
      return origNextEnter(clearFirst);
    };
    initCell(nextCell);

    /* 4. 总集 / 5. 播出（展示列） */
    const tdTotal = cE('td'); tdTotal.className = 'u-cell c-total u-total';
    makeDisplayCell(tdTotal, tr);
    initCell(tdTotal._acgripCell);
    const tdAir = cE('td'); tdAir.className = 'u-cell c-air u-air';
    makeDisplayCell(tdAir, tr);
    initCell(tdAir._acgripCell);

    /* 6. 延周 */
    const tdExtW = cE('td'); tdExtW.className = 'u-cell';
    const extWInput = cE('input');
    extWInput.type = 'text'; extWInput.autocomplete = 'off'; extWInput.className = 'u-extw';
    extWInput.value = row.延周 ?? ''; extWInput.style.textAlign = 'center';
    extWInput.addEventListener('input', () => { row.延周 = extWInput.value; updateDerived(tr); scheduleRefresh(); });
    tdExtW.appendChild(extWInput);
    makeCell(tdExtW, extWInput, tr); initCell(tdExtW._acgripCell);

    /* 7. 延日 */
    const tdExtD = cE('td'); tdExtD.className = 'u-cell';
    const extDInput = cE('input');
    extDInput.type = 'text'; extDInput.autocomplete = 'off'; extDInput.className = 'u-extd';
    extDInput.value = row.延日 ?? ''; extDInput.style.textAlign = 'center';
    extDInput.addEventListener('input', () => {
      row.延日 = extDInput.value;
      const s = String(extDInput.value).trim();
      if (s && !/^-?\d+(\.\d+)?$/.test(s)) { const v = evalDelayFormula(s, row); if (Number.isFinite(v)) extDInput.title = `= ${v}`; }
      else extDInput.title = extDInput.value;
      updateDerived(tr); scheduleRefresh();
    });
    tdExtD.appendChild(extDInput);
    makeCell(tdExtD, extDInput, tr); initCell(tdExtD._acgripCell);

    /* 8. BGMID（复合：文本 + URL，显示合并、编辑分开） */
    migrateBGMIDFields(row);
    const tdBgmid = cE('td'); tdBgmid.className = 'u-cell u-combined c-bgmid';

    const bgmDisplayLayer = cE('div'); bgmDisplayLayer.className = 'u-res-display-layer';
    const bgmDisplayA = cE('a');
    bgmDisplayA.className = 'u-res-display u-bgmid-display';
    bgmDisplayA.target = '_blank';
    bgmDisplayA.rel = 'noopener noreferrer';
    /* 不参与 Tab 顺序：Tab 直接聚焦到 td 上，触发多行展开。
     * 点击 <a> 时仍按浏览器默认打开链接（此时不需要展开）。 */
    bgmDisplayA.tabIndex = -1;
    const bgmEditBtn = cE('button');
    bgmEditBtn.type = 'button'; bgmEditBtn.className = 'u-res-edit-btn'; bgmEditBtn.textContent = '✎';
    bgmEditBtn.title = '编辑 BGMID 文本与链接';
    bgmDisplayLayer.append(bgmDisplayA, bgmEditBtn);

    const bgmEditLayer = cE('div');
    bgmEditLayer.className = 'u-bgmid-edit-layer';
    bgmEditLayer.style.display = 'none';
    const bgmTextInput = cE('input');
    bgmTextInput.type = 'text'; bgmTextInput.autocomplete = 'off'; bgmTextInput.className = 'u-bgmid-text-input';
    bgmTextInput.value = row.BGMID || ''; bgmTextInput.placeholder = '文本';
    const bgmUrlInput = cE('input');
    bgmUrlInput.type = 'text'; bgmUrlInput.autocomplete = 'off'; bgmUrlInput.className = 'u-bgmid-url-input';
    bgmUrlInput.value = row.BGMIDURL || ''; bgmUrlInput.placeholder = 'URL（可选）';
    const bgmDoneBtn = cE('button');
    bgmDoneBtn.type = 'button'; bgmDoneBtn.className = 'u-res-edit-btn'; bgmDoneBtn.textContent = '✓';
    bgmDoneBtn.style.cssText = 'color:#8c8;align-self:flex-end;';
    bgmEditLayer.append(bgmTextInput, bgmUrlInput, bgmDoneBtn);
    tdBgmid.append(bgmDisplayLayer, bgmEditLayer);

    const bgmCombinedEdit = { _editing: false, _original: null };
    const bgmCell = {
      td: tdBgmid, host: tdBgmid, editor: bgmTextInput, isCombined: true, tr,
      _parent: null, _ruleCell: null, _applyStyle: null, _isRuleCell: false,
      get _editing() { return bgmCombinedEdit._editing; },
      set _editing(v) { bgmCombinedEdit._editing = v; },
      get _original() { return bgmCombinedEdit._original; },
      set _original(v) { bgmCombinedEdit._original = v; },
      _enterEdit(clearFirst) {
        if (bgmCombinedEdit._editing) return;
        bgmCombinedEdit._original = { BGMID: String(row.BGMID ?? ''), BGMIDURL: String(row.BGMIDURL ?? '') };
        bgmCombinedEdit._editing = true;
        /* 清掉多行展开态（含浮层宽度、textEl flex） */
        tdBgmid.classList.remove('u-focus-expand');
        const layer_ = tdBgmid.querySelector('.u-res-display-layer');
        if (layer_) {
          layer_.style.width = '';
          layer_.style.maxWidth = '';
        }
        const bgmDisplayA_ = tdBgmid.querySelector('.u-bgmid-display');
        if (bgmDisplayA_) {
          setBgmidMultiline(bgmDisplayA_, false);
          bgmDisplayA_.style.flex = '';
          bgmDisplayA_.style.minWidth = '';
        }
        setReadOnly(bgmTextInput, false);
        setReadOnly(bgmUrlInput, false);
        bgmDisplayLayer.style.display = 'none';
        bgmEditLayer.style.display = 'flex';
        tdBgmid.classList.add('editing');
        tdBgmid.style.outline = 'none';
        if (clearFirst) {
          bgmTextInput.value = ''; bgmUrlInput.value = '';
          row.BGMID = ''; row.BGMIDURL = '';
        }
        requestAnimationFrame(() => { try { bgmTextInput.focus(); } catch {} });
      },
      _exitEdit(commit) {
        if (!bgmCombinedEdit._editing) return;
        if (!commit) {
          row.BGMID = bgmCombinedEdit._original.BGMID;
          row.BGMIDURL = bgmCombinedEdit._original.BGMIDURL;
        } else {
          row.BGMID = bgmTextInput.value.trim();
          row.BGMIDURL = bgmUrlInput.value.trim();
        }
        bgmCombinedEdit._editing = false;
        bgmCombinedEdit._original = null;
        setReadOnly(bgmTextInput, true);
        setReadOnly(bgmUrlInput, true);
        bgmEditLayer.style.display = 'none';
        bgmDisplayLayer.style.display = 'flex';
        tdBgmid.classList.remove('editing');
        tdBgmid.classList.remove('u-focus-expand');
        tdBgmid.style.outline = '';

        /* 先清掉 multiline / 浮层宽度，让 updateDerived 能更新 textContent 为新值 */
        const layer_ = tdBgmid.querySelector('.u-res-display-layer');
        if (layer_) {
          layer_.style.width = '';
          layer_.style.maxWidth = '';
        }
        const bgmDisplayA_ = tdBgmid.querySelector('.u-bgmid-display');
        if (bgmDisplayA_) {
          setBgmidMultiline(bgmDisplayA_, false);
          bgmDisplayA_.style.flex = '';
          bgmDisplayA_.style.minWidth = '';
        }

        updateDerived(tr);
        scheduleDraftSave();

        /* 焦点仍在本格 → 依据最新值重新展开 */
        if (tdBgmid.contains(document.activeElement) && bgmDisplayA_ && layer_) {
          tdBgmid.classList.add('u-focus-expand');
          setBgmidMultiline(bgmDisplayA_, true);
          requestAnimationFrame(() => autoResizeFloatingText(layer_, bgmDisplayA_));
        }
      },
    };
    const bgmUrlCell = {
      td: tdBgmid, host: tdBgmid, editor: bgmUrlInput, isCombined: true, tr,
      _parent: null, _applyStyle: null, _isRuleCell: true,
      skipHostKeydown: true,
      get _editing() { return bgmCombinedEdit._editing; },
      set _editing(v) { bgmCombinedEdit._editing = v; },
      get _original() { return bgmCombinedEdit._original; },
      set _original(v) { bgmCombinedEdit._original = v; },
      _enterEdit(clearFirst) {
        bgmCell._enterEdit(clearFirst);
        setTimeout(() => { try { bgmUrlInput.focus(); } catch {} }, 0);
      },
      _exitEdit(commit) { bgmCell._exitEdit(commit); },
    };
    bgmCell._parent = bgmCell;
    bgmCell._ruleCell = bgmUrlCell;
    bgmUrlCell._parent = bgmCell;
    Object.defineProperty(bgmCell, '_list', {
      configurable: true, enumerable: false,
      get() { return bgmCombinedEdit._editing ? [bgmCell, bgmUrlCell] : [bgmCell]; },
    });
    Object.defineProperty(bgmUrlCell, '_list', {
      configurable: true, enumerable: false,
      get() { return [bgmUrlCell]; },
    });

    tdBgmid._acgripCell = bgmCell;
    bgmTextInput._acgripCell = bgmCell;
    bgmUrlInput._acgripCell = bgmUrlCell;
    tdBgmid.tabIndex = 0;

    bgmEditBtn.addEventListener('click', (e) => { e.stopPropagation(); bgmCell._enterEdit(false); });
    bgmDoneBtn.addEventListener('click', () => { bgmCell._exitEdit(true); try { tdBgmid.focus(); } catch {} });

    bgmTextInput.addEventListener('input', () => {
      row.BGMID = bgmTextInput.value;
      refreshTempEditedMark(tr);
      applyRowBackground(tr);
      scheduleDraftSave();
    });
    bgmUrlInput.addEventListener('input', () => {
      row.BGMIDURL = bgmUrlInput.value;
      refreshTempEditedMark(tr);
      applyRowBackground(tr);
      scheduleDraftSave();
    });

    /* 粘贴拦截：含链接的富文本拆分到两个 input */
    bgmTextInput.addEventListener('paste', (e) => {
      if (!bgmCombinedEdit._editing) bgmCell._enterEdit(false);
      e.preventDefault();
      e.stopImmediatePropagation();
      const html = e.clipboardData.getData('text/html');
      const text = e.clipboardData.getData('text/plain');
      let t = '', url = '';
      if (html) {
        const parsed = splitBGMIDHtml(html);
        t = parsed.text; url = parsed.url;
      } else {
        t = String(text || '').replace(/\s+/g, ' ').trim();
      }
      bgmTextInput.value = t; row.BGMID = t;
      if (url && !bgmUrlInput.value.trim()) {
        bgmUrlInput.value = url; row.BGMIDURL = url;
      }
      refreshTempEditedMark(tr);
      applyRowBackground(tr);
      scheduleDraftSave();
    }, true);

    initCell(bgmCell);
    initCell(bgmUrlCell);

    /* 9. 名称 */
    const tdName = cE('td'); tdName.className = 'u-cell';
    const nameInput = cE('input');
    nameInput.type = 'text'; nameInput.autocomplete = 'off'; nameInput.className = 'u-name';
    nameInput.value = row.名称 ?? '';
    nameInput.style.setProperty('text-align', 'left', 'important');
    nameInput.addEventListener('input', () => { row.名称 = nameInput.value; updateDerived(tr); scheduleRefresh(); });
    tdName.appendChild(nameInput);
    makeCell(tdName, nameInput, tr); initCell(tdName._acgripCell);

    /* 10. 中文 */
    const tdCn = cE('td'); tdCn.className = 'u-cell';
    const cnInput = cE('input');
    cnInput.type = 'text'; cnInput.autocomplete = 'off'; cnInput.className = 'u-cn';
    cnInput.value = row.中文 ?? '';
    cnInput.style.setProperty('text-align', 'left', 'important');
    cnInput.addEventListener('input', () => { row.中文 = cnInput.value; updateDerived(tr); scheduleRefresh(); });
    tdCn.appendChild(cnInput);
    makeCell(tdCn, cnInput, tr); initCell(tdCn._acgripCell);

    /* 11. 年 */
    const tdYear = cE('td'); tdYear.className = 'u-cell';
    const yearInput = makeNumberInput('u-year', row, '年', () => { updateDerived(tr); scheduleRefresh(); });
    tdYear.appendChild(yearInput);
    makeCell(tdYear, yearInput, tr);
    const yearCell = tdYear._acgripCell;
    /* 显示层把年份缩成两位（2027 -> 27），进编辑时换回原始值，避免把 27 当成用户输入。 */
    const origYearEnter = yearCell._enterEdit.bind(yearCell);
    yearCell._enterEdit = function (clearFirst) {
      if (!this._editing && !clearFirst) {
        yearInput.value = String(tr._row.年 ?? '');
        if (yearInput.setSelectionRange) {
          try { yearInput.setSelectionRange(yearInput.value.length, yearInput.value.length); } catch {}
        }
      }
      return origYearEnter(clearFirst);
    };
    /* 取消编辑后 value 里是原始值（2027），补一次派生刷新恢复两位显示。 */
    const origYearExit = yearCell._exitEdit.bind(yearCell);
    yearCell._exitEdit = function (commit) {
      const wasEditing = this._editing;
      origYearExit(commit);
      if (wasEditing && !commit) updateDerived(tr);
    };
    initCell(yearCell);

    /* 12. 开播 */
    const tdKai = cE('td'); tdKai.className = 'u-cell';
    const kaiInput = makeNumberInput('u-kai', row, '开播', () => { updateDerived(tr); scheduleRefresh(); });
    tdKai.appendChild(kaiInput);
    makeCell(tdKai, kaiInput, tr);
    const kaiCell = tdKai._acgripCell;
    const origKaiEnter = kaiCell._enterEdit.bind(kaiCell);
    kaiCell._enterEdit = function (clearFirst) {
      if (!this._editing && !clearFirst) {
        kaiInput.value = String(tr._row.开播 ?? '');
        if (kaiInput.setSelectionRange) {
          try { kaiInput.setSelectionRange(kaiInput.value.length, kaiInput.value.length); } catch {}
        }
      }
      return origKaiEnter(clearFirst);
    };
    initCell(kaiCell);

    /* 13. 放送 */
    const tdHou = cE('td'); tdHou.className = 'u-cell';
    const houInput = makeNumberInput('u-hou', row, '放送', () => { updateDerived(tr); scheduleRefresh(); });
    tdHou.appendChild(houInput);
    makeCell(tdHou, houInput, tr); initCell(tdHou._acgripCell);

    /* 14. 最大 */
    const tdMax = cE('td'); tdMax.className = 'u-cell';
    const maxInput = makeNumberInput('u-max', row, '最大', () => { updateDerived(tr); scheduleRefresh(); });
    tdMax.appendChild(maxInput);
    makeCell(tdMax, maxInput, tr); initCell(tdMax._acgripCell);

    /* 15. 更新 */
    const tdUpd = cE('td'); tdUpd.className = 'u-cell';
    const updInput = cE('input');
    updInput.type = 'text'; updInput.autocomplete = 'off'; updInput.className = 'u-update';
    updInput.value = row.更新 ?? '';
    updInput.style.setProperty('text-align', 'left', 'important');
    updInput.addEventListener('input', () => { row.更新 = updInput.value; updateDerived(tr); scheduleRefresh(); });
    tdUpd.appendChild(updInput);
    makeCell(tdUpd, updInput, tr); initCell(tdUpd._acgripCell);

    /* 16. 初始 */
    const tdInit = cE('td'); tdInit.className = 'u-cell';
    const initInput = makeNumberInput('u-init', row, '初始', () => { updateDerived(tr); scheduleRefresh(); });
    tdInit.appendChild(initInput);
    makeCell(tdInit, initInput, tr); initCell(tdInit._acgripCell);

    /* 17. 前季 */
    const tdPrev = cE('td'); tdPrev.className = 'u-cell';
    const prevInput = makeNumberInput('u-prev', row, '前季', () => { updateDerived(tr); scheduleRefresh(); });
    tdPrev.appendChild(prevInput);
    makeCell(tdPrev, prevInput, tr); initCell(tdPrev._acgripCell);

    /* 18. 记录 */
    const tdDownloaded = cE('td'); tdDownloaded.className = 'u-cell c-downloaded';
    const dlInput = cE('textarea');
    dlInput.autocomplete = 'off';
    dlInput.className = 'u-downloaded';
    dlInput.value = '';
    dlInput.rows = 1;
    dlInput.cols = 1;
    dlInput.style.cssText = 'width:100%;height:20px;line-height:20px;padding:0 1px;box-sizing:border-box;border:none;outline:none;background:transparent;font-size:12pt;font-family:inherit;text-align:left;resize:none;overflow:hidden;white-space:pre;display:block;';
    dlInput.addEventListener('focus', () => {
      dlInput.value = buildDownloadedExpanded(row);
      requestAnimationFrame(() => autoResizeTextarea(dlInput));
    });
    dlInput.addEventListener('input', () => {
      autoResizeTextarea(dlInput);
      adjustAdaptiveColumns();
      scheduleRefresh();
    });
    dlInput.addEventListener('blur', () => {
      setTimeout(() => {
        if (dlInput._acgripCell && dlInput._acgripCell._editing) return;
        if (tdDownloaded.contains(document.activeElement)) return;
        tdDownloaded.classList.remove('u-focus-expand');
        /* 失焦后要把 textarea 背景从 #1e1e1e 换回透明（走 applyRowBackground 里的 else 分支） */
        try { applyRowBackground(tr); } catch (e) {}
        dlInput.style.height = '';
        dlInput.style.width = '';
        dlInput.style.maxWidth = '';
        const items = parseDownloadedToList(row.已下载);
        dlInput.value = buildDownloadedCompact(items, recordNoteFor(row));
        dlInput.style.height = '20px';
      }, 0);
    });
    tdDownloaded.appendChild(dlInput);
    makeCell(tdDownloaded, dlInput, tr);
    const dlCell = tdDownloaded._acgripCell;

    const originalExit = dlCell._exitEdit.bind(dlCell);
    dlCell._exitEdit = function (commit) {
      const wasEditing = this._editing;
      if (wasEditing && commit) {
        row.已下载 = parseTextToDownloaded(dlInput.value);
      }
      originalExit(commit);

      dlInput.style.height = '';
      dlInput.style.width = '';
      dlInput.style.maxWidth = '';
      dlInput.style.background = '';
      tdDownloaded.classList.remove('editing-expand');
      tdDownloaded.classList.remove('u-focus-expand');

      const stillFocused = document.activeElement === dlInput;
      if (stillFocused) {
        dlInput.value = buildDownloadedExpanded(row);
        tdDownloaded.classList.add('u-focus-expand');
        requestAnimationFrame(() => autoResizeTextarea(dlInput));
      } else {
        updateDerived(tr);
        adjustAdaptiveColumns();
      }

      setTimeout(() => {
        const nowFocused = document.activeElement === dlInput;
        const items = parseDownloadedToList(row.已下载);
        if (nowFocused) {
          if (!tdDownloaded.classList.contains('u-focus-expand')) {
            tdDownloaded.classList.add('u-focus-expand');
            dlInput.value = buildDownloadedExpanded(row);
            autoResizeTextarea(dlInput);
          }
        } else {
          tdDownloaded.classList.remove('u-focus-expand');
          dlInput.value = buildDownloadedCompact(items, recordNoteFor(row));
          dlInput.style.height = '20px';
        }
      }, 0);

      if (wasEditing && commit) {
        adjustAdaptiveColumns();
      }
    };
    initCell(dlCell);

    tdCombined._editedKeys = ['资源', '规则'];
    tdNext._editedKeys = ['下集'];
    tdExtW._editedKeys = ['延周'];
    tdExtD._editedKeys = ['延日'];
    tdBgmid._editedKeys = ['BGMID', 'BGMIDURL'];
    tdName._editedKeys = ['名称'];
    tdCn._editedKeys = ['中文'];
    tdYear._editedKeys = ['年'];
    tdKai._editedKeys = ['开播'];
    tdHou._editedKeys = ['放送'];
    tdMax._editedKeys = ['最大'];
    tdUpd._editedKeys = ['更新'];
    tdInit._editedKeys = ['初始'];
    tdPrev._editedKeys = ['前季'];
    tdDownloaded._editedKeys = ['已下载'];
    tr.append(tdDisp, tdCombined, tdNext, tdTotal, tdAir, tdExtW, tdExtD,
              tdBgmid, tdName, tdCn, tdYear, tdKai, tdHou, tdMax,
              tdUpd, tdInit, tdPrev, tdDownloaded);

    tr._updateDerived = () => updateDerived(tr);
    tr._originalValues = storedRowSnapshot(row);
    tbody.appendChild(tr);
    updateDerived(tr);
    return tr;
  }

  function snapshotRowValues(row) {
    return {
      资源: String(row.资源 ?? ''),
      规则: String(row.规则 ?? ''),
      下集: String(row.下集 ?? ''),
      延周: String(row.延周 ?? ''),
      延日: String(row.延日 ?? ''),
      BGMID: String(row.BGMID ?? '').trim(),
      BGMIDURL: String(row.BGMIDURL ?? '').trim(),
      名称: String(row.名称 ?? ''),
      中文: String(row.中文 ?? ''),
      年: String(row.年 ?? ''),
      开播: String(row.开播 ?? ''),
      放送: String(row.放送 ?? ''),
      最大: String(row.最大 ?? ''),
      更新: String(row.更新 ?? ''),
      初始: String(row.初始 ?? ''),
      前季: String(row.前季 ?? ''),
      已下载: JSON.stringify(parseDownloadedToList(row.已下载)),
    };
  }

  function computeRowFieldValue(row, key) {
    if (key === '已下载') return JSON.stringify(parseDownloadedToList(row.已下载));
    if (key === 'BGMID') return String(row.BGMID ?? '').trim();
    if (key === 'BGMIDURL') return String(row.BGMIDURL ?? '').trim();
    return String(row[key] ?? '');
  }

  function refreshTempEditedMark(tr) {
    const orig = tr._originalValues;
    const row = tr._row;
    if (!orig || !row) return;
    for (const td of tr.children) {
      const keys = td._editedKeys;
      if (!keys || !keys.length) continue;
      const edited = keys.some(k => computeRowFieldValue(row, k) !== orig[k]);
      td.classList.toggle('cell-temp-edited', edited);
    }
    /* 行的底色是按 cell-temp-edited 这个 class 用内联样式刷上去的：
     * 只改 class 不重画，类去掉后蓝底（#1a2f5a）还会留在 td 上。 */
    try { applyRowBackground(tr); } catch (e) { console.error('[panel] repaint row', e); }
  }

  /* ===== 表格骨架 ===== */
  const header = cE('thead'); const hr = cE('tr');
  for (const [label, w] of headerCols) {
    const th = cE('th'); th.textContent = label;
    if (w) { th.style.width = w; th._initialWidth = parseInt(w) || 38; }
    hr.appendChild(th);
  }
  header.appendChild(hr);
  const table = cE('table'); table.className = 'u-main-table';
  table.appendChild(header); table.appendChild(tbody); host.appendChild(table);

  for (const row of storedRows) buildRow(row);
  ensureTrailingEmpty();
  sortMainRows();
  adjustAdaptiveColumns();
  updateDelayNameHighlight();

  /* ===== 排序 / 分隔 / 高亮 ===== */
  function sortMainRows(opts = {}) {
    const mainRows = [...tbody.children].filter(tr => tr._row);
    mainRows.sort((a, b) => {
      const ra = a._row, rb = b._row;
      const pa = parseBGMID(ra.BGMID), pb = parseBGMID(rb.BGMID);
      const maxA = Number(effective(ra, '最大', pa)) || 0;
      const maxB = Number(effective(rb, '最大', pb)) || 0;
      const nextA = Number(ra.下集) || 0, nextB = Number(rb.下集) || 0;
      const endA = maxA > 1 && nextA > maxA;
      const endB = maxB > 1 && nextB > maxB;
      if (endA !== endB) return endA ? 1 : -1;
      const da = getAirDate(ra, null, lookupDelay), db = getAirDate(rb, null, lookupDelay);
      const ta = da ? da.getTime() : Infinity, tb = db ? db.getTime() : Infinity;
      if (ta !== tb) return ta - tb;
      return getDisplayName(ra, parseBGMID(ra.BGMID)).localeCompare(getDisplayName(rb, parseBGMID(rb.BGMID)), 'zh-Hans-CN');
    });
    tbody.querySelectorAll('.divider-row').forEach(el => el.remove());
    for (const tr of mainRows) tbody.appendChild(tr);
    rebuildDividerRows();
    adjustAdaptiveColumns();
    /* 隐藏的面板不要在排序时把过时数据写回草稿 */
    if (opts.saveDraft !== false) scheduleDraftSave();
  }
  function makeDividerRow(label, bgColor) {
    const tr = cE('tr'); tr.className = 'divider-row';
    const td = cE('td'); td.colSpan = headerCols.length; td.tabIndex = 0;
    td.style.cssText = `padding:0;border:1px solid #444;background:${bgColor};color:#cfcfcf;font-weight:bold;font-size:12pt;line-height:22px;`;
    const inner = cE('div');
    inner.className = 'divider-inner';
    inner.style.cssText = `color:#cfcfcf;`;
    inner.textContent = label;
    td.appendChild(inner);
    tr.appendChild(td);
    return tr;
  }

  function makeDayDivider(d) {
    const d4 = new Date(d.getTime() + 4 * _1h);
    return makeDividerRow(
      `[${pad(d4.getMonth() + 1)}${pad(d4.getDate())} ${WEEKDAY_LABEL[d4.getDay()]}]`,
      getBgByDate(d4)
    );
  }
  function makeQuarterDivider(d, year, month) {
    const season = month === 1 ? '冬' : month === 4 ? '春' : month === 7 ? '夏' : month === 10 ? '秋' : undefined;
    const key = `${year}${season}`;
    if (!season || makeQuarterDivider.prototype.seasons.includes(key)) return;
    makeQuarterDivider.prototype.seasons.push(key);
    return makeDividerRow(`[${String(year).slice(-2)}年${KANJI_MONTH[month]}月${season}]`, getBgByDate(d));
  }
  function rebuildDividerRows() {
    const selectedRows = new Set(), selectedDividers = new Set();
    for (const tr of tbody.children) {
      if (!tr.classList.contains('row-selected')) continue;
      if (tr._row) selectedRows.add(tr._row);
      else if (tr.classList.contains('divider-row')) {
        const inner = tr.querySelector('.divider-inner');
        if (inner) selectedDividers.add(inner.textContent);
      }
    }
    tbody.querySelectorAll('.divider-row').forEach(el => el.remove());
    const mainRows = [...tbody.children].filter(tr => tr._row);
    if (!mainRows.length) return;

    const rowsByDate = new Map(), noDateRows = [], endRows = [], emptyRows = [];
    for (const tr of mainRows) {
      const row = tr._row;
      const orig = tr._originalValues;
      const parsed = parseBGMID(row.BGMID);
      const maxRaw = (orig && String(orig.最大 ?? '').trim())
        ? orig.最大
        : effective(row, '最大', parsed);
      const nextRaw = (orig && String(orig.下集 ?? '').trim())
        ? orig.下集
        : row.下集;
      const max = Number(maxRaw) || 0;
      const next = Number(nextRaw) || 0;

      if (max > 1 && next > max) { endRows.push(tr); continue; }

      const adj = getAirDateAdjusted(row, lookupDelay);
      if (!adj) {
        /* 空行（ensureTrailingEmpty 产生的）单独放，不触发「未定」分隔行 */
        if (rowIsEmpty(row)) emptyRows.push(tr);
        else noDateRows.push(tr);
        continue;
      }
      const k = dateKey(adj);
      if (!rowsByDate.has(k)) rowsByDate.set(k, []);
      rowsByDate.get(k).push(tr);
    }

    const today = align4(new Date());
    const todayKey = dateKey(today);
    const endKey = dateKey(new Date(today.getTime() + _1w));
    const curM = today.getMonth() + 1;
    const curQStart = [1, 4, 7, 10][Math.floor((curM - 1) / 3)];
    let qm = curQStart, qy = today.getFullYear();
    const quarters = [];
    for (let i = 0; i < 3; i++) { qm += 3; if (qm > 12) { qm -= 12; qy++; } quarters.push({ date: new Date(qy, qm - 1, 1), year: qy, month: qm }); }
    const frag = document.createDocumentFragment();
    const pastKeys = [...rowsByDate.keys()].filter(k => k < todayKey).sort();
    if (pastKeys.length) {
      for (const k of pastKeys) { for (const tr of rowsByDate.get(k)) frag.appendChild(tr); rowsByDate.delete(k); }
    }
    const points = [];
    for (let i = 0; i <= 7; i++) points.push({ type: 'day', date: new Date(today.getTime() + i * _1d) });
    for (const q of quarters) {
      const dk = dateKey(q.date);
      if (dk >= todayKey && dk <= endKey) points.push({ type: 'quarter', date: q.date, year: q.year, month: q.month });
    }
    points.sort((a, b) => a.date - b.date);
    makeQuarterDivider.prototype.seasons = [];
    for (const pt of points) {
      if (pt.type === 'quarter') {
        const season = makeQuarterDivider(pt.date, pt.year, pt.month);
        if (season) frag.appendChild(season);
      }
      else {
        frag.appendChild(makeDayDivider(pt.date));
        const k = dateKey(pt.date), arr = rowsByDate.get(k);
        if (arr) { for (const tr of arr) frag.appendChild(tr); rowsByDate.delete(k); }
      }
    }
    const laterKeys = [...rowsByDate.keys()].sort();
    const nowQ = new Date();
    const curQStartNow = Math.floor(nowQ.getMonth() / 3) * 3 + 1;
    let lastQKey = `${nowQ.getFullYear()}-Q${curQStartNow}`;
    for (const k of laterKeys) {
      const d = parseDateKey(k);
      const qStart = Math.floor(d.getMonth() / 3) * 3 + 1;
      const qKeyStr = `${d.getFullYear()}-Q${qStart}`;
      if (qKeyStr !== lastQKey) {
        const season = makeQuarterDivider(new Date(d.getFullYear(), qStart - 1, 1), d.getFullYear(), qStart);
        if (season) frag.appendChild(season);
        lastQKey = qKeyStr;
      }
      for (const tr of rowsByDate.get(k)) frag.appendChild(tr);
    }
    if (noDateRows.length) {
      frag.appendChild(makeDividerRow('[未定]', '#7e7e7e'));
      for (const tr of noDateRows) frag.appendChild(tr);
    }
    if (endRows.length) {
      frag.appendChild(makeDividerRow('[已完结]', '#7e7e7e'));
      for (const tr of endRows) frag.appendChild(tr);
    }
    /* 空行放到最后（保持可输入） */
    for (const tr of emptyRows) frag.appendChild(tr);
    tbody.innerHTML = ''; tbody.appendChild(frag); applyRowBackgrounds();
    for (const tr of tbody.children) {
      if (tr._row && selectedRows.has(tr._row)) tr.classList.add('row-selected');
      else if (tr.classList.contains('divider-row')) {
        const inner = tr.querySelector('.divider-inner');
        if (inner && selectedDividers.has(inner.textContent)) tr.classList.add('row-selected');
      }
    }
    updateSelectionBorders();
  }
  function applyRowBackground(tr) {
    if (!tr._row) return;
    const row = tr._row, parsed = parseBGMID(row.BGMID);
    const airDate = getAirDate(row, null, lookupDelay);
    const level = getBgLevel(airDate);
    const bg = getBgByLevel(level, false);
    const bgEmpty = getBgByLevel(level - 1, true);
    const isSelected = tr.classList.contains('row-selected');
    const SELECTED_BG = '#2d3d52';
    const SELECTED_EDIT_BG = '#1a2f5a';
    const TEMP_EDIT_BG = '#1a2f5a';

    const tds = [...tr.children];
    for (const td of tds) {
      if (td.colSpan > 1) continue;
      if (!td.classList.contains('u-cell')) continue;
      const isTempEdit = td.classList.contains('cell-temp-edited');
      let bgToUse;
      if (isTempEdit) bgToUse = isSelected ? SELECTED_EDIT_BG : TEMP_EDIT_BG;
      else if (isSelected) bgToUse = SELECTED_BG;
      else bgToUse = bg;
      td.style.setProperty('background', bgToUse, 'important');
      const ta = td.querySelector('textarea.u-downloaded');
      if (ta) {
        if (td.classList.contains('editing-expand') || td.classList.contains('u-focus-expand')) {
          ta.style.setProperty('background', '#1e1e1e', 'important');
        } else {
          ta.style.setProperty('background', 'transparent', 'important');
        }
      }
    }
    if (!isSelected) {
      const checkEmpty = [
        [1, () => !String(row.资源 ?? '').trim() && !String(row.规则 ?? '').trim()],
        [9, () => !String(effective(row, '中文', parsed)).trim()],
        [10, () => !String(effective(row, '年', parsed)).trim()],
        [11, () => !String(effective(row, '开播', parsed)).trim()],
        [12, () => !String(row.放送 ?? '').trim()],
        [13, () => !String(effective(row, '最大', parsed)).trim()],
      ];
      for (const [idx, isEmpty] of checkEmpty) {
        if (!isEmpty()) continue;
        const td = tds[idx];
        if (td && !td.classList.contains('cell-temp-edited')) {
          td.style.setProperty('background', bgEmpty, 'important');
        }
      }
    }
  }
  function applyRowBackgrounds() { for (const tr of tbody.children) if (tr._row) applyRowBackground(tr); }
  function applyRowHighlight(tr) {
    const row = tr._row, parsed = parseBGMID(row.BGMID);
    const els = { next: tr.querySelector('.u-next'), kai: tr.querySelector('.u-kai'), hou: tr.querySelector('.u-hou'), air: tr.querySelector('.u-air') };
    for (const k in els) {
      if (!els[k]) continue;
      els[k].classList.remove('hl-end', 'hl-warn');
      const td = els[k].closest('td'); if (td) td.classList.remove('hl-warn');
    }
    const max = Number(effective(row, '最大', parsed)) || 0;
    const next = Number(row.下集) || 0;
    const hou = Number(effective(row, '放送', parsed)) || 0;
    const init = Number(effective(row, '初始', parsed)) || 0;
    const isEnd = max > 1 && next + 1 > max;
    if (isEnd && els.next) els.next.classList.add('hl-end');
    if (hou > 2359) { if (els.hou) els.hou.classList.add('hl-warn'); if (els.air) els.air.classList.add('hl-warn'); }
    const kaiRaw = String(row.开播 ?? '').trim() || String(effective(row, '开播', parsed) ?? '').trim();
    const kaiRawNum = Number(kaiRaw);
    const kaiNorm = Number(normalizeKai(kaiRawNum));
    /* 只有月份（1000、1200…）或 <100 的输入（归一化后同样 %100=0）都高亮。 */
    if (kaiRaw && Number.isFinite(kaiNorm) && kaiNorm > 0 && kaiNorm % 100 === 0) {
      if (els.kai) els.kai.classList.add('hl-warn');
      const kaiTd = els.kai ? els.kai.closest('td') : null;
      if (kaiTd) kaiTd.classList.add('hl-warn');
    }
    const initVal = String(row.初始 ?? '').trim() === '' ? 1 : init;
    if (max !== 1 && next === initVal && !isEnd && els.next) els.next.classList.add('hl-warn');
  }

  /* ===== 自适应 / 辅助 ===== */
  function scheduleRefresh() {
    if (refreshTimer) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      for (const tr of tbody.querySelectorAll('tr')) if (tr._row) updateDerived(tr);
      ensureTrailingEmpty();
      adjustAdaptiveColumns();
      updateDelayNameHighlight();
      const active = document.activeElement;
      const editing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
      /* 焦点在表格内任意 cell（含总集/播出这类 display cell）时都不重建 tbody，
     * 否则 display cell 被销毁 → 焦点掉到 body → 失焦 + 浮层消失 + padding 回落。 */
      const focusInTable = !!(active && tbody.contains(active));
      if (!editing && !focusInTable) rebuildDividerRows();
      _recomputeFloatPad();
      scheduleDraftSave();
    }, 150);
  }
  function adjustAdaptiveColumns() {
    const adaptiveCols = [12, 13, 14, 17, 18];
    const thead = tbody.parentElement.querySelector('thead');
    if (!thead) return;
    const headerRow = thead.querySelector('tr');
    if (!headerRow) return;
    for (const colIdx of adaptiveCols) {
      const th = headerRow.children[colIdx - 1];
      if (!th) continue;
      let maxW = 38;
      for (const tr of tbody.children) {
        if (!tr._row) continue;
        const td = tr.children[colIdx - 1];
        if (!td) continue;
        if (colIdx === 18) {
          const dlInput = td.querySelector('.u-downloaded');
          if (!dlInput) continue;
          const isFocused = document.activeElement === dlInput;
          if (isFocused) {
            for (const p of String(dlInput.value || '').split(/\n/)) {
              const w = Math.ceil(measureTextWidth(p, '16px sans-serif')) + 12;
              if (w > maxW) maxW = w;
            }
          } else {
            const label = String(dlInput.value || '');
            if (label) {
              const w = Math.ceil(measureTextWidth(label, '16px sans-serif')) + 12;
              if (w > maxW) maxW = w;
            }
          }
          continue;
        }
        const input = td.querySelector('input, textarea');
        const text = input
          ? String(input.value || '') || String(input.placeholder || '')
          : String(td.textContent || '');
        const w = Math.ceil(measureTextWidth(text, '16px sans-serif')) + 10;
        if (w > maxW) maxW = w;
      }

      const scroll = host.closest('#gmEditScroll');
      if (scroll) {
        maxW = Math.min(maxW, Math.max(60, scroll.clientWidth - 40));
      }
      th.style.setProperty('width', maxW + 'px', 'important');
      th.style.setProperty('min-width', maxW + 'px', 'important');
      th.style.setProperty('max-width', maxW + 'px', 'important');
    }

    if (_gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none') {
      if (!adjustAdaptiveColumns._layoutTimer) {
        adjustAdaptiveColumns._layoutTimer = setTimeout(() => {
          adjustAdaptiveColumns._layoutTimer = null;
          layoutOverlay();
        }, 200);
      }
    }
  }
  function setupContextCopy(el, getText) {
    el.addEventListener('contextmenu', (e) => {
      const text = getText(); if (!text) return;
      e.preventDefault();
      navigator.clipboard.writeText(text).then(() => showToast('已复制: ' + text)).catch(() => {
        const ta = cE('textarea'); ta.value = text;
        document.body.appendChild(ta); ta.select();
        document.execCommand('copy'); ta.remove();
        showToast('已复制: ' + text);
      });
    });
  }

  function computeAvailableWidth(el, useViewport) {
    const vw = document.documentElement.clientWidth || window.innerWidth || 1200;
    if (useViewport) {
      const rect = el.getBoundingClientRect();
      const left = Math.max(0, Math.min(rect.left, vw - 60));
      return Math.max(60, vw - left - 40);
    }
    const scroll = el.closest('#gmEditScroll');
    if (scroll) {
      return Math.max(60, scroll.clientWidth - 24);
    }
    const container = el.closest('#gmEditOverlay') || document.body;
    const cRect = container.getBoundingClientRect();
    const eRect = el.getBoundingClientRect();
    const rightLimit = cRect.right - 12;
    const left = Math.min(eRect.left, rightLimit - 60);
    return Math.max(60, rightLimit - left);
  }

  function autoResizeInput(input) {

    if (input.classList && input.classList.contains('u-bgmid')) {
      /* 保持原逻辑（历史遗留，可能已不触发，因为 BGMID 已改复合单元格） */
      const container = input.closest('#unifiedTableHost') || input.closest('#gmEditOverlay') || document.body;
      const cRect = container.getBoundingClientRect();
      const td = input.closest('td');
      const tdRect = td ? td.getBoundingClientRect() : input.getBoundingClientRect();
      const availRight = Math.max(60, tdRect.right - cRect.left - 12);
      const raw = String(input.textContent ?? '');
      let normalized;
      if (raw.includes('\n')) normalized = raw;
      else {
        const parts = raw.split(',');
        normalized = parts.map((p, i) => i < parts.length - 1 ? p + ',\n' : p).join('');
      }
      const clone = document.createElement('div');
      clone.textContent = normalized;
      const cs = getComputedStyle(input);
      Object.assign(clone.style, {
        position: 'absolute', visibility: 'hidden', pointerEvents: 'none',
        top: '-9999px', left: '0',
        width: 'max-content', minWidth: '0', maxWidth: availRight + 'px',
        height: 'auto', maxHeight: 'none',
        padding: '2px 4px', border: '0', boxSizing: 'border-box',
        whiteSpace: 'pre-wrap', wordBreak: 'break-all', overflow: 'visible',
        fontFamily: cs.fontFamily, fontSize: cs.fontSize, fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle, lineHeight: '1.4',
      });
      document.body.appendChild(clone);
      void clone.offsetWidth;
      const measuredW = clone.getBoundingClientRect().width;
      clone.remove();
      const targetW = Math.min(availRight, Math.max(tdRect.width, Math.ceil(measuredW) + 12));
      input.style.setProperty('width', targetW + 'px', 'important');
      input.style.setProperty('max-width', availRight + 'px', 'important');
      input.style.setProperty('box-sizing', 'border-box', 'important');
      return;
    }

    /* 普通 input / textarea：最小值跟随列宽 */
    const td = input.closest('td');
    const tdW = td ? td.getBoundingClientRect().width : 38;
    const container = td ? (td.closest('#unifiedTableHost') || td.closest('#gmEditOverlay') || document.body) : document.body;
    const cRect = container.getBoundingClientRect();
    const containerRight = cRect.left + container.clientWidth;
    const tdRect = td ? td.getBoundingClientRect() : input.getBoundingClientRect();
    const avail = Math.max(60, containerRight - tdRect.left - 8);

    const rawValue = (input.value ?? input.textContent ?? '') || '';
    const placeholder = input.placeholder || '';
    const text = rawValue || placeholder;
    const textW = measureTextWidth(text, '16px sans-serif');

    const minW = Math.max(tdW, textW + 24);
    const w = Math.min(avail, minW);
    input.style.setProperty('width', w + 'px', 'important');
    input.style.setProperty('max-width', avail + 'px', 'important');
    input.style.setProperty('box-sizing', 'border-box', 'important');
  }

  function autoResizeEditLayer(editLayer, ruleInput) {
    const textW = measureTextWidth(ruleInput.value || '', '16px monospace');
    const avail = computeAvailableWidth(editLayer);
    const w = Math.max(240, Math.min(avail, textW + 110));
    editLayer.style.setProperty('width', w + 'px', 'important');
    editLayer.style.setProperty('max-width', avail + 'px', 'important');
  }
  function autoResizeTextarea(ta) {
    const parent = ta.closest('td');
    const inExpand = parent && (parent.classList.contains('editing-expand') || parent.classList.contains('u-focus-expand'));
    if (!inExpand) return;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';

    const container = ta.closest('#unifiedTableHost') || ta.closest('#gmEditOverlay') || document.body;
    const cRect = container.getBoundingClientRect();
    const containerRight = cRect.left + container.clientWidth;
    const tdRect = parent ? parent.getBoundingClientRect() : ta.getBoundingClientRect();
    const availRight = Math.max(80, containerRight - tdRect.left - 8);

    const maxLineW = String(ta.value || '').split('\n').reduce((m, l) => Math.max(m, measureTextWidth(l, '16px sans-serif')), 0);
    const w = Math.min(availRight, Math.max(80, maxLineW + 20));
    ta.style.setProperty('width', w + 'px', 'important');
    ta.style.setProperty('max-width', availRight + 'px', 'important');
  }
  /* ===== 行选择事件 ===== */
  tbody.addEventListener('mousedown', (e) => {
    const tr = e.target.closest('tr'); if (!isSelectableTr(tr)) return;
    const isControl = e.ctrlKey || e.metaKey;
    const isShift = e.shiftKey;

    if (isShift) {
      e.preventDefault(); e.stopPropagation();
      const base = (selAnchorTr && selAnchorTr.isConnected) ? selAnchorTr : tr;
      if (!selAnchorTr || !selAnchorTr.isConnected) selAnchorTr = base;
      setRangeSelection(base, tr);
      return;
    }
    if (isControl) {
      e.preventDefault(); e.stopPropagation();
      toggleSelect(tr);
      selAnchorTr = tr;
      return;
    }

    if (e.target.closest('input, textarea, button, a, [contenteditable], .u-combined')) {
      const sel = getSelectedRows();
      if (sel.length > 1 || !tr.classList.contains('row-selected')) {
        selectSingle(tr);
        selAnchorTr = tr;
      }
      return;
    }

    e.preventDefault();
    selectSingle(tr);
    selAnchorTr = tr;
    selDragging = true;

    const td = e.target.closest('td.u-cell');
    if (td && td._acgripCell && !td._acgripCell.isCombined) {
      const hasInput = td.querySelector('input, textarea, [contenteditable]');
      if (!hasInput) {
        if (td.tabIndex < 0) td.tabIndex = 0;
        try { td.focus({ preventScroll: true }); } catch {}
      }
    }
  });
  document.addEventListener('mousemove', (e) => {
    if (!selDragging || !selAnchorTr) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const tr = el?.closest('#gmEditOverlay tr');
    if (!isSelectableTr(tr)) return;
    if (tr === selAnchorTr) { clearRowSelection(); tr.classList.add('row-selected'); }
    else selectRange(selAnchorTr, tr);
  });
  document.addEventListener('mouseup', () => { selDragging = false; });
  tbody.addEventListener('focusin', (e) => {
    const tr = e.target.closest('tr');
    if (!isSelectableTr(tr)) return;
    if (!tr.classList.contains('row-selected')) {
      clearRowSelection();
      tr.classList.add('row-selected');
      selAnchorTr = tr;
    }
    updateSelectionBorders();
  });

  /* ===== 按钮 ===== */
  dialog.querySelector('#openResourceBtn').addEventListener('click', () => {
    const rows = getSelectedRows(); if (!rows.length) { showToast('请先选择行'); return; }
    let opened = 0;
    for (const tr of rows) {
      const row = tr._row;
      const res = expandResourceUrl(String(row.资源 ?? '').trim(), row);
      const rule = expandResourceUrl(String(row.规则 ?? '').trim(), row);
      let url = ''; if (isHttpUrl(res)) url = res; else if (isHttpUrl(rule)) url = rule;
      if (url) { window.open(url, '_blank', 'noopener'); opened++; }
    }
    if (!opened) showToast('无资源链接');
  });
  dialog.querySelector('#openAiredResourceBtn').addEventListener('click', () => {
    const now = Date.now();
    let opened = 0, skipped = 0;
    const allRows = [...tbody.children].filter(tr => tr._row);
    for (const tr of allRows) {
      const row = tr._row;
      if (!row) continue;
      const airDate = getAirDate(row, null, lookupDelay);
      if (!airDate) { skipped++; continue; }
      if (airDate.getTime() >= now) { skipped++; continue; }

      const res = expandResourceUrl(String(row.资源 ?? '').trim(), row);
      const rule = expandResourceUrl(String(row.规则 ?? '').trim(), row);
      let url = '';
      if (isHttpUrl(res)) url = res;
      else if (isHttpUrl(rule)) url = rule;
      if (!url) { skipped++; continue; }

      window.open(url, '_blank', 'noopener');
      opened++;
    }
    if (!opened) showToast('无已播出条目含资源链接');
    else showToast(`已打开 ${opened} 条${skipped ? `，跳过 ${skipped} 条` : ''}`);
  });
  dialog.querySelector('#openBgmBtn').addEventListener('click', () => {
    const rows = getSelectedRows(); if (!rows.length) { showToast('请先选择行'); return; }
    let opened = 0, skipped = 0;
    for (const tr of rows) {
      const row = tr._row;
      const bgmId = getBgmIdFromBGMID(row.BGMID);
      if (!bgmId) { skipped++; continue; }
      window.open(`https://bangumi.tv/subject/${bgmId}`, '_blank', 'noopener');
      opened++;
    }
    if (!opened) showToast(skipped ? `无BGM链接（跳过 ${skipped} 行）` : '无BGM链接');
    else if (skipped) showToast(`已打开 ${opened} 条${skipped ? `，跳过 ${skipped} 条` : ''}`);
  });
  dialog.querySelector('#openBgmIdLinkBtn').addEventListener('click', () => {
    const rows = getSelectedRows(); if (!rows.length) { showToast('请先选择行'); return; }
    let opened = 0;
    for (const tr of rows) {
      const row = tr._row;
      let url = String(row.BGMIDURL ?? '').trim();
      if (!url) url = expandResourceUrl(extractFirstUrl(row.BGMID), row);
      if (url) { window.open(url, '_blank', 'noopener'); opened++; }
    }
    if (!opened) showToast('无BGMID链接');
  });
  dialog.querySelector('#deleteSelectedBtn').addEventListener('click', () => {
    const rows = getSelectedRows(); if (!rows.length) { showToast('请先选择行'); return; }
    if (!confirm(`确定删除选中的 ${rows.length} 行？`)) return;
    for (const tr of rows) tr.remove();
    ensureTrailingEmpty(); scheduleRefresh();
  });
  dialog.querySelector('#addUnifiedRow').addEventListener('click', () => {
    const last = [...tbody.children].reverse().find(tr => tr._row);
    if (last && isEmptyRow(last)) { const c = getRowCells(last)[0]; if (c) c._enterEdit(false); }
    else { const tr = buildRow({}); const c = getRowCells(tr)[0]; if (c) c._enterEdit(false); }
    ensureTrailingEmpty(); scheduleRefresh();
  });

  /* ===== 导入 ===== */
  dialog.querySelector('#importTableBtn').addEventListener('click', () => {
    const ov = cE('div'); ov.id = 'importOverlay';
    ov.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.8);z-index:10000;display:flex;justify-content:center;align-items:center;color-scheme:dark;';
    const box = cE('div');
    box.style.cssText = 'background:#1e1e1e;color:#d4d4d4;padding:16px;border-radius:8px;width:80%;max-width:800px;max-height:80vh;display:flex;flex-direction:column;gap:6px;border:1px solid #333;font-size:12pt;';
    const title = cE('h3'); title.textContent = '从表格导入'; title.style.margin = '0';
    const hint = cE('div');
    hint.style.cssText = 'color:#909090;line-height:1.4;font-size:11pt;';
    hint.innerHTML = '在 Excel 中选中数据区域（含表头）复制，粘贴到下方虚线框。<br>支持的列名：下集、中文、名称、年、开播、放送、最大、初始、前季、更新、BGMID、BGMIDURL、资源、规则、延周、延日、已下载/记录。';
    const area = cE('div'); area.contentEditable = 'true';
    area.style.cssText = 'border:2px dashed #555;border-radius:6px;padding:8px;min-height:130px;max-height:50vh;overflow:auto;background:#252525;color:#d4d4d4;font-size:12pt;';
    const btnRow = cE('div'); btnRow.style.cssText = 'display:flex;gap:6px;justify-content:flex-end;';
    const importOnlyNew = cE('button'); importOnlyNew.type = 'button'; importOnlyNew.textContent = '仅新增';
    importOnlyNew.style.cssText = 'background:#2d5d9f;color:#fff;border:none;border-radius:4px;cursor:pointer;padding:4px 14px;font-size:12pt;';
    const importUpdate = cE('button'); importUpdate.type = 'button'; importUpdate.textContent = '更新并新增';
    importUpdate.style.cssText = 'background:#2e7d5b;color:#fff;border:none;border-radius:4px;cursor:pointer;padding:4px 14px;font-size:12pt;';
    function doImport(updateExisting) {
      const importedRows = importTableHtml(area.innerHTML);
      if (!importedRows.length) { alert('未识别到表格数据'); return; }

      const metas = [];
      {
        let idx = 0;
        const allRowObjects = collectUnifiedRows();
        for (const tr of tbody.querySelectorAll('tr')) {
          if (!tr._row || rowIsEmpty(tr._row)) continue;
          const copy = allRowObjects[idx] || { ...tr._row };
          metas.push({ row: copy });
          idx++;
        }
      }

      function namesOfRow(row) {
        const p = parseBGMID(row.BGMID || '');
        return new Set([
          String(row.中文 ?? '').trim(),
          String(row.名称 ?? '').trim(),
          String(p.中文 ?? '').trim(),
          String(p.名称 ?? '').trim(),
        ].filter(Boolean));
      }
      function namesOfImport(ir) {
        const p = parseBGMID(ir['BGMID'] || '');
        return new Set([
          String(ir['中文'] ?? '').trim(),
          String(ir['名称'] ?? '').trim(),
          String(p.中文 ?? '').trim(),
          String(p.名称 ?? '').trim(),
        ].filter(Boolean));
      }

      const newRows = [];
      let updated = 0, added = 0;

      for (const ir of importedRows) {
        const importNames = namesOfImport(ir);
        if (!importNames.size) continue;

        let matchedMeta = null;
        for (const meta of metas) {
          const s = namesOfRow(meta.row);
          let hit = false;
          for (const k of importNames) if (s.has(k)) { hit = true; break; }
          if (hit) { matchedMeta = meta; break; }
        }

        if (matchedMeta && updateExisting) {
          for (const [k, v] of Object.entries(ir)) {
            if (v === '' || v == null) continue;
            matchedMeta.row[k] = v;
          }
          updated++;
        } else if (!matchedMeta) {
          const newRow = {
            下集: ir['下集'] || '', 中文: ir['中文'] || '', 名称: ir['名称'] || '', 年: ir['年'] || '',
            开播: ir['开播'] || '', 放送: ir['放送'] || '', 最大: ir['最大'] || '', 初始: ir['初始'] || '',
            前季: ir['前季'] || '', 更新: ir['更新'] || '',
            BGMID: ir['BGMID'] || '', BGMIDURL: ir['BGMIDURL'] || '',
            资源: ir['资源'] || '', 规则: ir['规则'] || '', 延周: ir['延周'] || '', 延日: ir['延日'] || '',
            已下载: ir['已下载'] || '',
          };
          newRows.push(newRow);
          added++;
        }
      }

      tbody.innerHTML = '';
      for (const meta of metas) buildRow(meta.row);
      for (const row of newRows) buildRow(row);

      ensureTrailingEmpty();
      rebuildDividerRows();
      adjustAdaptiveColumns();
      updateDelayNameHighlight();

      flushDraftSave();

      ov.remove();
      alert(`导入完成：更新 ${updated} 行，新增 ${added} 行（尚未保存，点"保存"写入实际数据）`);
    }
    importOnlyNew.addEventListener('click', () => doImport(false));
    importUpdate.addEventListener('click', () => doImport(true));
    const cancelBtn = cE('button'); cancelBtn.type = 'button'; cancelBtn.textContent = '取消';
    cancelBtn.style.cssText = 'padding:4px 14px;font-size:12pt;';
    cancelBtn.addEventListener('click', () => ov.remove());
    btnRow.append(importOnlyNew, importUpdate, cancelBtn);
    box.append(title, hint, area, btnRow);
    ov.appendChild(box); document.body.appendChild(ov);
    area.focus();
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
  });

  function collectUnifiedRows() {
    const result = [];
    for (const tr of tbody.querySelectorAll('tr')) {
      const row = tr._row; if (!row) continue;
      if (rowIsEmpty(row)) continue;
      const out = { ...row };
      if (out.下集 != null && String(out.下集).trim() !== '') {
        const n = parseInt(String(out.下集), 10);
        if (Number.isFinite(n)) out.下集 = String(n);
      }
      result.push(out);
    }
    return result;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    try {
      const newRows = collectUnifiedRows().map(r => {
        const out = { ...r };
        out.已下载 = parseDownloadedToList(out.已下载);
        out.BGMID = String(out.BGMID ?? '').trim();
        out.BGMIDURL = String(out.BGMIDURL ?? '').trim();
        if (!out.BGMIDURL) delete out.BGMIDURL;
        const parsed = parseBGMID(out.BGMID);
        for (const f of ['名称', '中文', '年', '开播', '最大']) {
          const def = String(parsed[f] ?? '').trim();
          const val = String(out[f] ?? '').trim();
          if (def && val === def) out[f] = '';
        }
        cleanRowObject(out);
        return out;
      });
      const bd = getValue('bangumiData') ?? {};
      bd.rows = newRows;
      bd.delay = collectDelayData();
      delete bd.tracking; delete bd.trackingDownloaded;
      setValue('bangumiData', bd);
      clearDraft();
      setDiscardBtnEnabled(false);
      setValue(LAST_KEY, {
        id: dialog.querySelector('#inpLast').value,
        match: dialog.querySelector('#inpLastDownload').value,
        viewed: dialog.querySelector('#inpLastViewed').value,
      });
      lastModified.viewed = false;
      lastModified.id = false;
      lastModified.match = false;
      refreshLastEditedMark();
      loadDatas();
      onHandleItems(setDisplayHighlight);
      try { window.dispatchEvent(new CustomEvent('acgrip-bangumi-saved')); } catch {}
      const newRuleKeys = new Set(Object.keys(collectTrackingFromRows(newRows)).filter(k => !oldTrackingKeys.has(k)));

      const emptyTrs = [];
      for (const tr of tbody.children) {
        if (tr._row && rowIsEmpty(tr._row)) emptyTrs.push(tr);
      }
      for (const tr of emptyTrs) tr.remove();
      ensureTrailingEmpty();

      for (const tr of tbody.querySelectorAll('tr')) {
        if (!tr._row) continue;
        tr._originalValues = snapshotRowValues(tr._row);
        refreshTempEditedMark(tr);
      }

      sortMainRows();
      showToast('已保存');

      for (const tr of tbody.querySelectorAll('tr')) {
        if (!tr._row) continue;
        tr._originalValues = snapshotRowValues(tr._row);
        refreshTempEditedMark(tr);
      }
      if (IS_ACGRIP_PAGE && newRuleKeys.size && lastViewed) {
        setTimeout(() => { downloadSince(lastViewed, newRuleKeys).catch(err => console.error(err)); }, 100);
      }
    } catch (err) { alert('数据错误，请检查：' + err.message); }
  });

  dialog.querySelector('#gmEditCancel').addEventListener('click', () => hideDialog());
  overlay.addEventListener('click', (e) => { if (e.target === overlay) hideDialog(); });
  dialog.querySelector('#discardChangesBtn').addEventListener('click', () => {
    if (!confirm('将丢弃所有未保存的更改，恢复到上次保存的状态，确定？')) return;
    clearDraft();
    setDiscardBtnEnabled(false);
    _gmEditShow = null;
    _gmEditOverlay = null;
    _gmEditHide = null;
    _gmEditRelayout = null;
    stopExcludePoll();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    try { localStorage.setItem(PANEL_OPEN_KEY, '1'); } catch {}
    showEditDialog();
  });
  /* ===== 全局 Esc / Ctrl+S ===== */
  const escKeyHandler = (e) => {
    if (overlay.style.display === 'none') return;
    if (e.key !== 'Escape') return;
    const ae = document.activeElement;
    const activeCell = ae?._acgripCell ?? ae?.closest('td')?._acgripCell;
    if (activeCell?._editing) return;
    const importOv = document.getElementById('importOverlay');
    if (importOv) { importOv.remove(); e.preventDefault(); e.stopPropagation(); return; }
    const selected = getSelectedTrs();
    if (selected.length > 1) {
      const activeTr = ae?.closest?.('tr');
      let target = (activeTr && isSelectableTr(activeTr) && selected.includes(activeTr)) ? activeTr : selAnchorTr;
      if (!target || !selected.includes(target)) target = selected[0];
      selectSingle(target);
      selAnchorTr = target;
      e.preventDefault(); e.stopPropagation();
      return;
    }
    e.preventDefault(); e.stopPropagation();
    hideDialog();
  };
  const saveKeyHandler = (e) => {
    if (overlay.style.display === 'none') return;
    if ((e.ctrlKey || e.metaKey) && (e.key === 's' || e.key === 'S')) {
      if (document.getElementById('importOverlay')) return;
      e.preventDefault(); e.stopPropagation();
      form.requestSubmit();
    }
  };
  function layoutOverlay() {
    const vw = window.innerWidth || document.documentElement.clientWidth;
    const vh = window.innerHeight || document.documentElement.clientHeight;

    const prevMaxW = dialog.style.maxWidth;
    dialog.style.maxWidth = 'none';
    void dialog.offsetWidth;
    const naturalW = dialog.getBoundingClientRect().width;
    dialog.style.maxWidth = prevMaxW;

    const splitThreshold = 1400;
    const canSplit = vw >= splitThreshold;

    const topMargin = Math.min(53, vh - 20);
    if (canSplit) {
      document.body.classList.add('acgrip-split');
      overlay.style.left = '50vw';
      overlay.style.right = '0';
      overlay.style.justifyContent = 'flex-start';
      overlay.style.alignItems = 'flex-start';
      overlay.style.background = 'transparent';
      overlay.style.pointerEvents = 'none';
      overlay.style.padding = '8px 8px 8px 0';
      dialog.style.pointerEvents = 'auto';
      dialog.style.maxWidth = 'calc(50vw - 16px)';
      dialog.style.maxHeight = `calc(${vh}px - 16px)`;
      dialog.style.marginTop = topMargin + 'px';
      dialog.style.maxHeight = `calc(${vh}px - ${topMargin}px - 20px)`;
    } else {
      document.body.classList.remove('acgrip-split');
      overlay.style.left = '0';
      overlay.style.right = '0';
      overlay.style.justifyContent = 'center';
      overlay.style.alignItems = 'flex-start';
      overlay.style.background = 'transparent';
      overlay.style.pointerEvents = 'auto';
      overlay.style.padding = '';
      dialog.style.pointerEvents = 'auto';
      dialog.style.maxWidth = `${Math.min(naturalW, vw - 40)}px`;
      dialog.style.marginTop = topMargin + 'px';
      dialog.style.maxHeight = `calc(${vh}px - ${topMargin}px - 20px)`;
    }

    void document.body.offsetWidth;
    requestAnimationFrame(() => positionDisplay());
  }
  _gmEditRelayout = layoutOverlay;
  hideDialog = () => {
    saveLastCellState();
    flushDraftSave();
    stopExcludePoll();
    stopAutoTitleTimer();
    overlay.style.display = 'none';
    try { localStorage.setItem(PANEL_OPEN_KEY, '0'); } catch {}
    document.body.classList.remove('acgrip-split');
    void document.body.offsetWidth;
    requestAnimationFrame(() => positionDisplay());
    _gmEditRelayout = null;
    document.removeEventListener('keydown', escKeyHandler, true);
    document.removeEventListener('keydown', saveKeyHandler, true);
  };
  let _layoutResizeTimer = null;
  const layoutResizeHandler = () => {
    if (_layoutResizeTimer) clearTimeout(_layoutResizeTimer);
    _layoutResizeTimer = setTimeout(() => {
      _layoutResizeTimer = null;
      const uiVisible = overlay.isConnected && overlay.style.display !== 'none';
      if (uiVisible) {
        layoutOverlay();
      } else {
        const vw = window.innerWidth || document.documentElement.clientWidth;
        const shouldSplit = vw >= 1400;
        if (document.body.classList.contains('acgrip-split') !== shouldSplit) {
          if (shouldSplit) document.body.classList.add('acgrip-split');
          else document.body.classList.remove('acgrip-split');
        }
      }
      void document.body.offsetWidth;
      requestAnimationFrame(() => positionDisplay());
    }, 150);
  };
  window.addEventListener('resize', layoutResizeHandler);
  _gmEditShow = () => {
    overlay.style.display = 'flex';
    startExcludePoll();
    startAutoTitleTimer();
    try { localStorage.setItem(PANEL_OPEN_KEY, '1'); } catch {}
    document.removeEventListener('keydown', escKeyHandler, true);
    document.addEventListener('keydown', escKeyHandler, true);
    document.removeEventListener('keydown', saveKeyHandler, true);
    document.addEventListener('keydown', saveKeyHandler, true);
    selfAdaptiveTextarea();
    setDiscardBtnEnabled(!!localStorage.getItem(DRAFT_KEY));
    requestAnimationFrame(() => {
      layoutOverlay();
      requestAnimationFrame(() => {
        layoutOverlay();
        restoreLastCellState();
      });
    });
  };
  overlay._syncRowUpdate = (rule, newNext, opts = {}) => {
    let changed = false;
    for (const tr of tbody.querySelectorAll('tr')) {
      const row = tr._row;
      if (!row) continue;
      if ((row.规则 || '').trim() !== rule) continue;

      const oldVal = String(row.下集 ?? '');
      row.下集 = String(newNext);

      const nextInput = tr.querySelector('.u-next');
      const cell = nextInput && nextInput._acgripCell;
      const isEditing = !!(cell && cell._editing);

      if (nextInput) {
        if (isEditing) {
          if (cell) cell._original = nextInput.value;
        } else {
          nextInput.value = pad2Display(newNext);
        }
      }

      if (typeof tr._updateDerived === 'function') tr._updateDerived();

      const nowVal = computeRowFieldValue(row, '下集');
      const baseline = tr._originalValues ? tr._originalValues.下集 : nowVal;
      if (oldVal !== String(newNext) || baseline !== nowVal) {
        /* 自动推进写的是 bangumiData，属于“已保存”的更新，不是用户未保存的编辑：
         * 同步基线并刷新标记，否则下集列会一直显示成待保存状态。
         * 基线也一起对齐 —— 面板停在旧草稿上时 oldVal 可能已经等于新值，
         * 只比较 oldVal 会漏掉这种“显示正确但标记还在”的情况。 */
        if (tr._originalValues) tr._originalValues.下集 = nowVal;
        refreshTempEditedMark(tr);      /* 内部会一并重画底色 */
        if (oldVal !== String(newNext)) changed = true;
      }

      /* 隐藏的面板不要整表写草稿：面板里的其它字段可能已经过时 */
      if (opts.saveDraft !== false) scheduleDraftSave();
      break;
    }
    /* 下集变化会影响排序（完结条目下沉 / 分隔行）：与是否写草稿无关，照常重排 */
    if (changed && opts.sort !== false) {
      try { sortMainRows({ saveDraft: opts.saveDraft !== false }); } catch (e) { console.error('[panel] sort', e); }
    }
    return changed;
  };
  _gmEditHide = hideDialog;
  _gmEditOverlay = overlay;
  /* 供 cleanupStalePanel() 在面板被 SPA 导航丢弃后摘监听（重建时不会重复累积） */
  overlay._acgripDetach = () => {
    try { stopExcludePoll(); } catch {}
    try { stopAutoTitleTimer(); } catch {}
    document.removeEventListener('keydown', escKeyHandler, true);
    document.removeEventListener('keydown', saveKeyHandler, true);
    window.removeEventListener('resize', layoutResizeHandler);
  };

  selfAdaptiveTextarea();
  _gmEditShow();
}

/* ============ 文本域自适应 ============ */
function selfAdaptiveTextarea() {
  const adjust = (ta) => {
    if (ta.classList && ta.classList.contains('u-downloaded')) return;
    ta.style.height = 'auto';
    ta.style.height = ta.scrollHeight + 'px';
    ta.style.maxHeight = '70vh';
  };
  document.body.querySelectorAll('textarea').forEach(adjust);
  document.addEventListener('input', (e) => { if (e.target?.nodeName === 'TEXTAREA') adjust(e.target); });
  const observer = new MutationObserver((mutations) => {
    mutations.forEach((m) => {
      m.addedNodes.forEach((node) => {
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        if (node.nodeName === 'TEXTAREA') adjust(node);
        node.querySelectorAll?.('textarea').forEach(adjust);
      });
    });
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

/* ============ 通用工具 ============ */
function pad(num, pad = '0', total = 2) { return num.toString().padStart(total, pad); }
function onHandleItems(method, doc) {
  loadDatas();
  const list = getListRows(doc);
  list.reverse();
  const rows = [];
  for (const item of list) {
    const a = getListTitleLink(item); if (!a) continue;
    const [href, title] = [a.getAttribute('href'), a.innerHTML.replace(/\s+/g, ' ')];
    const { found, key } = matchTitle(title);
    rows.push({ item, a, found, key, title, href });
  }
  /* 每轮只算一次「最旧的一条未查看」，避免每条各扫一遍 */
  const oldestUnviewedHref = findOldestUnviewedHref(rows);
  for (const row of rows) method({ ...row, oldestUnviewedHref });
}
function evalFormula(expr, vars) {
  if (expr === '' || expr == null) return NaN;
  const s = String(expr);
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  let e = s;
  for (const [k, v] of Object.entries(vars)) e = e.replace(new RegExp(k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), String(v ?? 0));
  if (!/^[\d\s+\-*/().]+$/.test(e)) return NaN;
  try { return Function('"use strict";return (' + e + ')')(); } catch { return NaN; }
}
function sleep(ms, subsecond = true) {
  if (!ms || ms <= 0) return;
  if (!subsecond || ms > _1s) return new Promise(resolve => setTimeout(resolve, ms));
  ms = Math.max(ms, 50);
  sleep.prototype.timerWorker ??= creatWorker();
  return sleep.prototype.timerWorker(ms);
  function creatWorker() {
    const code = `let timerMap={};self.onmessage=(e)=>{const{id,ms}=e.data;timerMap[id]=setTimeout(()=>{self.postMessage({id});delete timerMap[id];},ms);};`;
    const blob = new Blob([code], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const worker = new Worker(url);
    const callbacks = new Map();
    let idCounter = 0;
    worker.onmessage = (e) => { const { id } = e.data; const r = callbacks.get(id); if (!r) return; r(); callbacks.delete(id); };
    return (ms) => new Promise((resolve) => { const id = idCounter++; callbacks.set(id, resolve); worker.postMessage({ id, ms }); });
  }
}
async function until(condition, delay, subsecond = true) {
  try {
    let result;
    delay = Math.max(50, delay ?? 50);
    while (!(result = await condition())) await sleep(delay, subsecond);
    return result;
  } catch (err) { console.error(err); }
}
function $doc(h) { const doc = document.implementation.createHTMLDocument(''); doc.documentElement.innerHTML = h; return doc; }
function cE(name) { return document.createElement(name); }
function gE(ele, mode, parent) {
  if (typeof ele === 'object') return ele;
  if (mode === undefined && parent === undefined) return (isNaN(ele * 1)) ? document.querySelector(ele) : document.getElementById(ele);
  if (mode === 'all') return (parent === undefined) ? document.querySelectorAll(ele) : parent.querySelectorAll(ele);
  if (typeof mode === 'object' && parent === undefined) return mode.querySelector(ele);
}

/* ============ AJAX（1s 节流） ============ */
function initAjax() {
  const $ajax = {
    debug: false, interval: _1s, max: 4, tid: null, error: null, conn: 0, queue: [],
    insert: function (url, data, method, context = {}, headers = {}) { return $ajax.fetch(url, data, method, context, headers, true); },
    fetch: function (url, data, method, context = {}, headers = {}, isInsert = false) {
      return new Promise((resolve, reject) => { $ajax.add(method, url, data, resolve, reject, context, headers, isInsert); });
    },
    add: function (method, url, data, onload, onerror, context = {}, headers = {}, isInsert = false) {
      method = !data ? 'GET' : method ?? 'POST';
      if (method === 'POST') {
        headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
        if (data && typeof data === 'object') data = Object.entries(data).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
      }
      context.onload = onload; context.onerror = onerror;
      if (isInsert) $ajax.queue.unshift({ method, url, data, headers, context, onload: $ajax.onload, onerror: $ajax.onerror });
      else $ajax.queue.push({ method, url, data, headers, context, onload: $ajax.onload, onerror: $ajax.onerror });
      $ajax.next();
    },
    next: function () {
      if (!$ajax.queue.length || $ajax.tid) return;
      if ($ajax.conn < $ajax.max) $ajax.timer();
    },
    getLast: function () { const v = window.localStorage.getItem('acgrip_last_post'); return v === null ? undefined : JSON.parse(v); },
    setLast: function (last) { window.localStorage.setItem('acgrip_last_post', JSON.stringify(last)); },
    timer: function () {
      function ontimer() {
        $ajax.tid = null;
        $ajax.setLast(new Date().getTime());
        if (!$ajax.queue.length) return;
        if ($ajax.conn < $ajax.max) { $ajax.send(); $ajax.timer(); }
      }
      $ajax.tid = setTimeout(ontimer, $ajax.interval);
    },
    send: function () { const current = $ajax.queue.shift(); GM_xmlhttpRequest(current); $ajax.conn++; },
    onload: function (r) {
      $ajax.conn--;
      const text = r.responseText;
      if (r.status !== 200) { $ajax.error = `${r.status} ${r.statusText}: ${r.finalUrl}`; r.context.onerror?.(new Error($ajax.error)); }
      else if (text === 'state lock limiter in effect') { $ajax.error = text; r.context.onerror?.(new Error($ajax.error)); }
      else { r.context.onload?.(text); $ajax.next(); }
    },
    onerror: function (r) {
      $ajax.conn--;
      $ajax.error = `${r.status} ${r.statusText}: ${r.finalUrl}`;
      r.context.onerror?.(new Error($ajax.error));
      $ajax.next();
    },
  };
  window.addEventListener('unhandledrejection', (e) => { console.error($ajax.error, e); });
  return $ajax;
}

/* =====================================================================
 *  供 其他脚本在acg.rip调用
 * ===================================================================== */
if (/^acg\.rip$/i.test(location.hostname)) {
  unsafeWindow.acgripApi = {
    version: '1.6.1',

    getBangumiData: () => getValue('bangumiData'),

    refreshAirDates: () => {
      try { precomputeAirDatesGlobal(); } catch (e) { console.error('[acgripApi] refreshAirDates:', e); }
      return getValue('bangumiData');
    },

    getDisplayName: (row) => {
      try {
        return getDisplayName(row || {}, parseBGMID((row || {}).BGMID));
      } catch (e) {
        console.error('[acgripApi] getDisplayName:', e);
        return '';
      }
    },

    getValue,
    setValue,

    /* 诊断用：抓一次 Bangumi 首页，报告「在看」模块的解析情况（不改任何数据）。
     * 控制台执行 acgripApi.bangumiHomeProbe() 即可确认是不是模块没抓到。 */
    bangumiHomeProbe: async () => {
      try {
        const html = await $ajax.fetch('https://bangumi.tv/', null, 'GET');
        const doc = document.implementation.createHTMLDocument('');
        doc.documentElement.innerHTML = html;
        const r = bgHomeSubjectIdsFromDoc(doc);
        return {
          ok: r.ok,
          reason: r.reason,
          count: r.ids.length,
          ids: r.ids.slice(0, 30),
          htmlLength: html.length,
          hasColumn: !!doc.getElementById('cloumnSubjectInfo'),
          epGirdCount: doc.querySelectorAll('.epGird').length,
          subjectLinkCount: doc.querySelectorAll('a[href^="/subject/"]').length,
        };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    },

    /* ---- 给其它脚本用的行级写接口 ----
     * 记录列备注：{ [规则]: { compact, header, lines } }，整体替换；
     * 传空对象即清空。主脚本只负责显示，不关心数据来自哪个业务。 */
    setRecordNotes: (map) => {
      recordNotes.clear();
      recordNoteHeaders.clear();
      let n = 0;
      for (const [rule, note] of Object.entries(map || {})) {
        const key = String(rule || '').trim();
        if (!key || !note) continue;
        const lines = Array.isArray(note.lines) ? note.lines.map(x => String(x ?? '')).filter(Boolean) : [];
        if (!lines.length) continue;
        const item = {
          compact: String(note.compact || ''),
          header: String(note.header || '备注'),
          lines,
        };
        recordNotes.set(key, item);
        recordNoteHeaders.add(item.header);
        n++;
      }
      refreshRecordCells();
      return n;
    },

    /* 面板开着时刷新记录列（备注内容没变也可以调，幂等） */
    refreshRecords: () => refreshRecordCells(),

    /* 改某一行的下集：写 bangumiData（GM+localStorage）、刷新面板、同步草稿。
     * 即使 bangumiData 里已经是这个值，也要把面板/草稿同步一次——
     * 面板可能停在一份旧草稿上，否则会一直显示旧集数。 */
    updateRowNext: (rule, next) => {
      const key = String(rule || '').trim();
      const val = Number(next);
      if (!key || !Number.isFinite(val)) return false;
      const bd = getValue('bangumiData');
      if (!bd || !Array.isArray(bd.rows)) return false;
      const row = bd.rows.find(r => String((r && r.规则) || '').trim() === key);
      if (!row) return false;
      const changed = String(row.下集 ?? '') !== String(val);
      if (changed) {
        row.下集 = String(val);
        setValue('bangumiData', bd);
      }

      /* 面板存在就同步这一行（隐藏着也同步，重新打开时不会又变回旧值）。
       * 隐藏时不让面板整表写草稿：它里面的其它字段可能已经过时。 */
      const panelVisible = !!(_gmEditOverlay && _gmEditOverlay.isConnected && _gmEditOverlay.style.display !== 'none');
      let panelHit = false;
      if (_gmEditOverlay && _gmEditOverlay.isConnected
          && typeof _gmEditOverlay._syncRowUpdate === 'function') {
        try { panelHit = _gmEditOverlay._syncRowUpdate(key, val, { saveDraft: panelVisible }) === true; } catch (e) {}
      }

      /* 面板没开 / 隐藏 / 没命中这一行：改掉草稿里这一行，避免下次打开面板把它覆盖回去 */
      if (!panelHit || !panelVisible) {
        try {
          const raw = localStorage.getItem(DRAFT_KEY);
          if (raw) {
            const draft = JSON.parse(raw);
            if (draft && Array.isArray(draft.rows)) {
              let ch = false;
              for (const r of draft.rows) {
                if (String((r && r.规则) || '').trim() === key && String(r.下集 || '') !== String(val)) {
                  r.下集 = String(val);
                  ch = true;
                  break;
                }
              }
              if (ch) { draft.ts = Date.now(); localStorage.setItem(DRAFT_KEY, JSON.stringify(draft)); }
            }
          }
        } catch (e) {}
      }
      return changed || panelHit;
    },
  };
  console.log('[acgripApi] 已暴露 v1.6.1');
}

/* =====================================================================
 *  Bangumi 首页自动「看到」标记（bgm.tv / bangumi.tv 含 #cloumnSubjectInfo 的页面）
 * ===================================================================== */
const BG_LOG_TAG = '[acgrip·bgHome]';
function bgLog(...args) { console.log(BG_LOG_TAG, ...args); }
function bgWarn(...args) { console.warn(BG_LOG_TAG, ...args); }
function bgErr(...args) { console.error(BG_LOG_TAG, ...args); }

const BG_HOME_HOST_RE = /^(?:www\.)?(?:bangumi\.tv|bgm\.tv)$/i;
function isBangumiHomeHost() { return BG_HOME_HOST_RE.test(location.hostname); }

async function bgHomeWaitForEl(getter, timeout = 8 * _1s, interval = 200) {
  const start = Date.now();
  for (;;) {
    let el = null;
    try { el = getter(); } catch (e) { el = null; }
    if (el) return el;
    if (Date.now() - start >= timeout) return null;
    await sleep(interval);
  }
}

function bgHomeFindRow(subjectId) {
  const bd = getValue('bangumiData');
  if (!bd || !Array.isArray(bd.rows)) return null;
  const sid = String(subjectId);
  for (const r of bd.rows) {
    if (getBgmIdFromBGMID(r.BGMID) === sid) return r;
  }
  return null;
}

/* 从 Bangumi 章节链接文本解析数字集号：
 * 支持 1 / 01 / EP1 / Ep.1 / 第1话；以及 Ep0 / 第0话 / 先行集(按 0 处理)。 */
function parseBgEpisodeLabel(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  let m = s.match(/^(?:EP(?:ISODE)?\.?\s*)?(\d+)$/i);
  if (!m) m = s.match(/^第\s*(\d+)\s*[话話集]?$/);
  if (m) return Number(m[1]);
  if (/^(?:EP(?:ISODE)?\.?\s*0|第\s*0\s*[话話集]?)$/i.test(s) || /先行/.test(s)) return 0;
  return null;
}
/* 读取 prg_list 中的集号序列（subtitle 之后的项不算）。 */
function bgHomeEpisodeNumbers(listEl) {
  const nums = [];
  if (!listEl || typeof listEl.children === 'undefined') return nums;
  for (const li of listEl.children) {
    if (!(li instanceof Element)) continue;
    if (li.classList.contains('subtitle')) break;
    const a = li.querySelector('a');
    if (!a) continue;
    const label = (a.textContent || '').trim();
    if (!label) continue;
    const ep = parseBgEpisodeLabel(label);
    if (ep == null || !Number.isFinite(ep)) continue;
    nums.push(ep);
  }
  return nums;
}
/* 统一的 Bangumi 观看目标计算。
 *  默认：相对本季，target = 下集 - 1（支持 Ep0 => 0）。
 *  仅当页面首集 === 前季 + 1（如 13）时，认定为跨季连续编号，
 *  才使用绝对目标 target = 下集 - 1 + 前季 = 总集 - 1。
 *  下集=01 且无 Ep0 时不生成目标，避免误标整季。 */
function bgHomeWatchedCandidates(row, epNums = []) {
  const next = Number(row && row.下集) || 0;
  const prev = Number(row && row.前季) || 0;
  const nums = Array.isArray(epNums) ? epNums : [];
  /* 首集用于判断是否跨季连续编号：Ep0 是先行集，不参与这个判断。 */
  const positiveEps = nums.filter(n => Number.isFinite(n) && n > 0);
  const firstEp = positiveEps.length ? positiveEps[0] : (nums.length ? nums[0] : null);
  const hasEp0 = nums.includes(0);
  const rel = next - 1;

  let relOut = [], absOut = [], targets = [], mode = 'skip', reason = '';
  const useAbs = prev > 0 && firstEp === prev + 1;

  if (useAbs) {
    const abs = rel + prev; // === 总集 - 1
    if (abs >= firstEp) {
      absOut = [abs]; targets = [abs]; mode = 'absolute';
    } else {
      reason = 'absolute-before-page-start';
    }
  } else if (rel > 0) {
    relOut = [rel]; targets = [rel]; mode = 'relative';
  } else if (rel === 0 && hasEp0) {
    relOut = [0]; targets = [0]; mode = 'relative-ep0';
  } else {
    reason = next === 1 ? 'season-start' : 'invalid';
  }

  return {
    rel: relOut, abs: absOut, targets, mode, reason,
    prgTarget: targets.length ? targets[0] : 0,
    /* 本季相对集数：Bangumi 的 watchedeps 输入框永远按本季计数，
     * 即使 prg_list 用绝对编号（跨季连续）也不能把绝对集数写进去。 */
    relTarget: rel,
    next, prev, firstEp, hasEp0,
  };
}
function bgHomeCandInfo(c) {
  if (!c) return '';
  return `编号模式=${c.mode || 'skip'} 页面首集=${c.firstEp ?? '-'} Ep0=${c.hasEp0 ? '有' : '无'} 目标(相对)=${c.rel?.join('/') || '-'} 目标(绝对)=${c.abs?.join('/') || '-'} 提交目标=${c.targets?.length ? c.prgTarget : '-'}${c.reason ? ` 跳过原因=${c.reason}` : ''}`;
}

function bgHomeHover(el) {
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;

  const makeOpts = (bubbles) => ({
    bubbles, cancelable: true, view: window,
    clientX: cx, clientY: cy, screenX: cx, screenY: cy,
    button: 0, buttons: 0,
    pointerId: 1, pointerType: 'mouse', isPrimary: true,
  });

  const fire = (type, ctor, bubbles = true) => {
    try { el.dispatchEvent(new ctor(type, makeOpts(bubbles))); } catch (e) {}
  };

  fire('pointerover',  PointerEvent, true);
  fire('pointerenter', PointerEvent, false);
  fire('pointermove',  PointerEvent, true);
  fire('mouseover',    MouseEvent,   true);
  fire('mouseenter',   MouseEvent,   false);
  fire('mousemove',    MouseEvent,   true);

  try {
    const jq = unsafeWindow.jQuery || unsafeWindow.$;
    if (jq) {
      jq(el).trigger('mouseover').trigger('mouseenter');
    }
  } catch (e) {}
}

function bgHomeHideClueTip() {
  const tip = document.getElementById('cluetip');
  if (tip) tip.style.display = 'none';
}

function bgHomeFindEpisodeLink(listEl, targets) {
  if (!listEl || !targets || !targets.length) return null;
  const set = new Set(targets.map(Number));
  for (const li of listEl.children) {
    if (!(li instanceof Element)) continue;
    if (li.classList.contains('subtitle')) break;
    const a = li.querySelector('a');
    if (!a) continue;
    const raw = (a.textContent || '').trim();
    if (!raw) continue;
    const n = parseBgEpisodeLabel(raw);
    if (n != null && set.has(n)) return { el: a, ep: n };
  }
  return null;
}

async function bgHomeWaitListAndPrgText(listGetter, prgGetter, timeout = 5 * _1s, interval = 150, graceMs = 800) {
  const start = Date.now();
  let listEl = null, prgInput = null, firstFoundAt = 0;

  while (Date.now() - start < timeout) {
    if (!listEl) { try { listEl = listGetter(); } catch {} }
    if (!prgInput) { try { prgInput = prgGetter(); } catch {} }

    if (!firstFoundAt && (listEl || prgInput)) firstFoundAt = Date.now();

    if (listEl && prgInput) break;
    if (firstFoundAt && Date.now() - firstFoundAt >= graceMs) break;

    await sleep(interval);
  }

  if (!listEl) { try { listEl = listGetter(); } catch {} }
  if (!prgInput) { try { prgInput = prgGetter(); } catch {} }
  return { listEl, prgInput };
}
async function bgHomeHoverAndClickWatchedTill(a, subjectId = '', subjName = '') {
  const epId = (a.id || '').startsWith('prg_')
    ? a.id.slice(4)
    : ((a.getAttribute('href') || '').match(/\/ep\/(\d+)/) || [])[1];
  if (!epId) {
    bgWarn(`hover: id=${subjectId} 名称="${subjName}" → 无法从 <a> 解析 epId`, { id: a.id, href: a.getAttribute('href') });
    return { ok: false, reason: 'no-ep-id' };
  }

  const titleText = (a.getAttribute('title') || a.textContent || '').trim();

  bgHomeHideClueTip();
  bgLog(`hover: id=${subjectId} 名称="${subjName}" 集数文本=${(a.textContent || '').trim()} epid=${epId} "${titleText}" → 派发 mouseover/mouseenter`);
  bgHomeHover(a);

  let inner = await bgHomeWaitForEl(() => {
    const tip = document.getElementById('cluetip');
    if (!tip) return null;
    const cs = window.getComputedStyle ? window.getComputedStyle(tip) : null;
    if (tip.style.display === 'none' || (cs && cs.display === 'none')) return null;
    const box = tip.querySelector('#prginfo_' + epId);
    if (!box || box.style.display === 'none') return null;
    return box;
  }, 4 * _1s, 100);

  if (!inner) {
    bgWarn(`hover: id=${subjectId} 集数=${(a.textContent || '').trim()} epid=${epId} → cluetip 未出现，尝试从隐藏 prginfo 中取 WatchedTill`);
    const hidden = document.getElementById('prginfo_' + epId);
    if (hidden) {
      inner = hidden;
      bgLog(`hover: id=${subjectId} epid=${epId} → 从 #subject_prg_content 找到 prginfo_${epId}`);
    }
  }

  if (!inner) {
    bgHomeHideClueTip();
    bgWarn(`hover: id=${subjectId} 集数=${(a.textContent || '').trim()} epid=${epId} → ❌ cluetip 与隐藏 prginfo 都没找到`);
    return { ok: false, reason: 'cluetip-not-shown', epId };
  }

  const tipTitleEl = document.querySelector('#cluetip #cluetip-title');
  const tipTitleText = tipTitleEl ? (tipTitleEl.textContent || '').trim() : '';
  bgLog(`hover: id=${subjectId} 集数=${(a.textContent || '').trim()} epid=${epId} → 容器就绪，标题="${tipTitleText}"`);

  const watchedTill = inner.querySelector('#WatchedTill_' + epId);
  if (!watchedTill) {
    bgHomeHideClueTip();
    bgWarn(`hover: id=${subjectId} 集数=${(a.textContent || '').trim()} epid=${epId} → ❌ 未找到「看到」按钮 (#WatchedTill_${epId})`);
    return { ok: false, reason: 'no-watched-till-btn', epId };
  }

  const urlBefore = location.href;
  bgLog(`hover: id=${subjectId} 集数=${(a.textContent || '').trim()} epid=${epId} → 点击「看到」`);
  watchedTill.click();
  await sleep(350);
  bgHomeHideClueTip();

  if (location.href !== urlBefore) {
    bgWarn(`hover: id=${subjectId} epid=${epId} → 点击后页面发生导航，终止后续处理`);
    const err = new Error('navigated');
    err._acgripNavigated = true;
    throw err;
  }
  return { ok: true, epId };
}

/* ===== 阶段 1：集中判断（同步读取，不 hover、不点击、不 sleep） =====
 * 只回答一个问题：这一行"要不要更新"。
 * 以前判断和执行揉在每行里（每行都可能等 5s 列表 + 行间 400ms 延时），
 * 批量时大量时间耗在"早就看过、本该直接跳过"的行上。 */
function bgHomeCollectGrid(grid, idx = -1, total = -1) {
  const tag = `[grid ${idx + 1}/${total}]`;

  const subjLink =
        grid.querySelector('a[data-subject-id][href^="/subject/"]') ||
        grid.querySelector('.tinyHeader a[href^="/subject/"]') ||
        grid.querySelector('a.textTip[href^="/subject/"]');
  if (!subjLink) { bgWarn(tag, '未找到 subject 链接，跳过'); return { need: false, status: 'skip', reason: 'no-subject-link', tag }; }

  const subjectId =
        (subjLink.dataset && subjLink.dataset.subjectId) ||
        ((subjLink.getAttribute('href') || '').match(/\/subject\/(\d+)/) || [])[1];
  if (!subjectId) { bgWarn(tag, '无法解析 subjectId，跳过'); return { need: false, status: 'skip', reason: 'no-subject-id', tag }; }

  const subjName =
        (subjLink.dataset && (subjLink.dataset.subjectNameCn || subjLink.dataset.subjectName)) ||
        (subjLink.textContent || '').trim() || '';

  const row = bgHomeFindRow(subjectId);
  if (!row) { bgLog(tag, `id=${subjectId} 名称="${subjName}" → 表格中无匹配，跳过`); return { need: false, status: 'skip', reason: 'not-in-table', subjectId, subjName, tag }; }

  const nextEp = Number(row.下集) || 0;
  const prevEp = Number(row.前季) || 0;

  /* 同步读取：列表/输入框由页面渲染（调用方在收集前整页统一等过一次，不按行各等一遍） */
  const listEl = grid.querySelector('ul.prg_list');
  const prgInput =
        grid.querySelector('form[name="merge"] .prgText input[name="watchedeps"]') ||
        grid.querySelector('form[name="merge"] input[name="watchedeps"]');

  /* 必须先拿到页面集号，才能判断"相对 / 绝对 / Ep0 / 新季起点跳过" */
  const epNums = bgHomeEpisodeNumbers(listEl);
  const cand = bgHomeWatchedCandidates(row, epNums);
  const { rel, abs, targets } = cand;
  const candInfo = bgHomeCandInfo(cand);
  const wrapper = grid.closest('.infoWrapper') || grid.parentElement;
  const progressInput = wrapper
    ? (wrapper.querySelector('#watched_eps_' + subjectId) || wrapper.querySelector('.progressBar input[name="watchedeps"]'))
    : null;
  const curWatched = progressInput ? Number(progressInput.value) : NaN;

  if (!targets.length) {
    /* 续作新季起点（下集=1、前季>0、无 Ep0）本身没有要「看到」的集数。
     * 但若页面残留了旧版按绝对集数提交的标记（如 前季=11 却显示 12 集已看），
     * 本季相对值应为 0，这里纠正回 0，避免错误状态一直留着。 */
    if (cand.reason === 'season-start' && prevEp > 0 && Number.isFinite(curWatched) && curWatched > prevEp) {
      const baseInfo = `id=${subjectId} 名称="${subjName}" 下集=${nextEp} 前季=${prevEp} ${candInfo}`;
      bgLog(tag, baseInfo, `→ 新季起点但页面残留绝对集数标记 ${curWatched}（> 前季 ${prevEp}），需纠正为本季相对 0`);
      return { need: true, grid, tag, subjectId, subjName, nextEp, prevEp, rel, abs, targets,
               prgTarget: 0, relTarget: 0, resetToZero: true, listEl, prgInput: progressInput || prgInput,
               hit: null, baseInfo };
    }
    bgLog(tag, `id=${subjectId} 名称="${subjName}" 下集=${nextEp} 前季=${prevEp} → 无有效目标集数，跳过（${candInfo}）`);
    return { need: false, status: 'skip', reason: 'no-valid-target', subjectId, subjName, nextEp, prevEp, tag, candInfo };
  }
  const baseInfo = `id=${subjectId} 名称="${subjName}" 下集=${nextEp} 前季=${prevEp} ${candInfo}`;

  /* 相对模式下 targets 是相对集号、prg_list 的标签也正是相对集号；
   * 之前只按 abs 找，abs 为空就必然回退 text，导致本可 hover 的条目走了兜底。 */
  let hit = null;
  if (listEl && targets.length) {
    hit = bgHomeFindEpisodeLink(listEl, targets);
    if (hit && hit.el.classList.contains('epBtnWatched')) {
      bgLog(tag, baseInfo, `→ prg_list 中目标集数 ${hit.ep} 已是 epBtnWatched 状态，跳过`);
      return { need: false, status: 'skip', reason: 'already-watched', subjectId, subjName, ep: hit.ep, tag, baseInfo };
    }
  }
  if (!hit && Number.isFinite(curWatched) && curWatched >= cand.relTarget) {
    bgLog(tag, baseInfo, `→ prg_list 未命中，回退 prgText 判定：已为 ${curWatched}，跳过`);
    return { need: false, status: 'skip', reason: 'already-synced', subjectId, subjName, cur: curWatched, target: cand.relTarget, tag, baseInfo };
  }

  bgLog(tag, baseInfo,
        `→ 需更新：prg_list=${listEl ? `有（${listEl.querySelectorAll('li > a').length} 项）` : '无'}，prgText=${prgInput ? '有' : '无'}`);
  return { need: true, grid, tag, subjectId, subjName, nextEp, prevEp, rel, abs, targets,
           prgTarget: cand.prgTarget, relTarget: cand.relTarget, listEl, prgInput, hit, baseInfo };
}

/* ===== 阶段 2：执行更新 =====
 * 只对 need=true 的项调用；调用方负责在两次执行之间加延时。 */
async function bgHomeExecuteGrid(item) {
  const { grid, tag, subjectId, subjName, abs, targets, relTarget, resetToZero, baseInfo } = item;

  /* 收集到执行之间页面可能又渲染了一点：以执行时的 DOM 为准补一次 */
  let listEl = item.listEl || grid.querySelector('ul.prg_list');
  let prgInput = item.prgInput ||
        grid.querySelector('form[name="merge"] .prgText input[name="watchedeps"]') ||
        grid.querySelector('form[name="merge"] input[name="watchedeps"]');
  /* 两个都没读到：说明收集时该行还没渲染，这里等一次（只发生在确实要更新的项上） */
  if (!listEl && !prgInput) {
    const w = await bgHomeWaitListAndPrgText(
      () => grid.querySelector('ul.prg_list'),
      () => grid.querySelector('form[name="merge"] .prgText input[name="watchedeps"]') ||
            grid.querySelector('form[name="merge"] input[name="watchedeps"]'),
      5 * _1s, 150, 800
    );
    listEl = w.listEl;
    prgInput = w.prgInput;
  }
  /* 与阶段 1 同口径：相对/绝对目标都拿去 prg_list 找可 hover 的集数按钮 */
  const hit = item.resetToZero ? null
        : (item.hit || (listEl && targets.length ? bgHomeFindEpisodeLink(listEl, targets) : null));

  if (hit) {
    if (hit.el.classList.contains('epBtnWatched')) {
      bgLog(tag, baseInfo, `→ 目标集数 ${hit.ep} 现已是 epBtnWatched，跳过`);
      return { status: 'skip', reason: 'already-watched', subjectId };
    }
    bgLog(tag, baseInfo, `→ prg_list 命中目标集数 ${hit.ep}，尝试 hover 并点击「看到」`);
    const res = await bgHomeHoverAndClickWatchedTill(hit.el, subjectId, subjName);
    if (res.ok) {
      bgLog(tag, baseInfo, `→ ✅ 成功（方式=hover，集数=${hit.ep}，epid=${res.epId}）`);
      return { status: 'ok', method: 'hover', subjectId, ep: hit.ep, epId: res.epId };
    }
    bgWarn(tag, baseInfo, `→ ❌ hover 方式失败（集数=${hit.ep}，原因=${res.reason}），转 prgText 兜底`);
  } else if (listEl && targets.length) {
    bgLog(tag, baseInfo, `→ prg_list 中未找到目标集数（${targets.join('/')}），转 prgText 兜底`);
  } else if (listEl) {
    if (!resetToZero) bgLog(tag, baseInfo, `→ prg_list 存在但无可用目标集数，转 prgText 兜底`);
  } else if (!resetToZero) {
    bgLog(tag, baseInfo, `→ prg_list 不存在，直接使用 prgText 兜底`);
  }

  if (!resetToZero && (!targets || !targets.length)) { bgWarn(tag, baseInfo, `→ ❌ 兜底失败：无可用目标集数`); return { status: 'fail', reason: 'no-target', subjectId }; }

  if (!prgInput) {
    bgLog(tag, baseInfo, `→ prgText 尚未出现，额外等待 2s…`);
    prgInput = await bgHomeWaitForEl(() =>
                                     grid.querySelector('form[name="merge"] .prgText input[name="watchedeps"]') ||
                                     grid.querySelector('form[name="merge"] input[name="watchedeps"]') ||
                                     document.querySelector('.panelProgress .prgText input[name="watchedeps"]') ||
                                     document.querySelector('.panelProgress input[name="watchedeps"]'),
                                     2 * _1s, 150);
  }
  if (!prgInput) { bgWarn(tag, baseInfo, `→ ❌ 兜底失败：prgText 输入框始终未出现`); return { status: 'fail', reason: 'no-prgtext-input', subjectId }; }

  const submitBtn =
        grid.querySelector('form[name="merge"] input[name="submit"], form[name="merge"] button[type="submit"]') ||
        document.querySelector('.panelProgress form[name="merge"] input[name="submit"], ' +
                              '.panelProgress form[name="merge"] button[type="submit"], ' +
                              'form[name="merge"] input[name="submit"]');
  if (!submitBtn) { bgWarn(tag, baseInfo, `→ ❌ 兜底失败：未找到「更新」按钮`); return { status: 'fail', reason: 'no-submit-btn', subjectId }; }

  /* watchedeps 是「本季已看集数」，绝对模式下也必须写相对值。 */
  const target = resetToZero ? 0 : (Number.isFinite(relTarget) ? relTarget : targets[0]);
  prgInput.value = String(target);
  prgInput.dispatchEvent(new Event('input', { bubbles: true }));
  prgInput.dispatchEvent(new Event('change', { bubbles: true }));
  bgLog(tag, baseInfo, `→ 使用 prgText 提交 watchedeps=${target}（本季相对${resetToZero ? '，纠正残留绝对集数标记' : ''}）并点击「更新」`);
  submitBtn.click();
  bgLog(tag, baseInfo, `→ ✅ 成功（方式=prgText，本季相对集数=${target}）`);
  return { status: 'ok', method: 'prgText', subjectId, ep: target };
}
async function bgSubjectProcess() {
  const m = location.pathname.match(/^\/subject\/(\d+)/);
  if (!m) return;
  const subjectId = m[1];
  const tag = `[subject ${subjectId}]`;

  await bgHomeWaitForEl(() => document.querySelector('.subject_prg ul.prg_list') ||
                        document.querySelector('.panelProgress'), 8 * _1s, 200);

  const nameEl = document.querySelector('h1.nameSingle a') ||
        document.querySelector('.nameSingle a[href^="/subject/"]');
  const subjName = nameEl ? ((nameEl.getAttribute('title') || nameEl.textContent || '').trim()) : '';

  const row = bgHomeFindRow(subjectId);
  if (!row) { bgLog(tag, `名称="${subjName}" → 表格中无匹配，跳过`); return; }

  bgLog(tag, `→ 并发等待 prg_list / prgText…`);
  const { listEl, prgInput: prgInputInitial } = await bgHomeWaitListAndPrgText(
    () => document.querySelector('.subject_prg ul.prg_list'),
    () => document.querySelector('.panelProgress .prgText input[name="watchedeps"]') ||
    document.querySelector('.panelProgress input[name="watchedeps"]') ||
    document.querySelector('form[name="merge"] input[name="watchedeps"]'),
    5 * _1s, 150, 800
  );
  let prgInput = prgInputInitial;

  const nextEp = Number(row.下集) || 0;
  const prevEp = Number(row.前季) || 0;
  const epNums = bgHomeEpisodeNumbers(listEl);
  const cand = bgHomeWatchedCandidates(row, epNums);
  const { abs, targets } = cand;
  const candInfo = bgHomeCandInfo(cand);
  const progressInput =
        document.querySelector('.panelProgress .prgText input[name="watchedeps"]') ||
        document.querySelector('.panelProgress input[name="watchedeps"]') ||
        document.querySelector('form[name="merge"] input[name="watchedeps"]');
  const curWatched = progressInput ? Number(progressInput.value) : NaN;
  const baseInfo = `${tag} 名称="${subjName}" 下集=${nextEp} 前季=${prevEp} ${candInfo}`;

  if (!targets.length) {
    if (cand.reason === 'season-start' && prevEp > 0 && Number.isFinite(curWatched) && curWatched > prevEp) {
      bgLog(baseInfo, `→ 新季起点但页面残留绝对集数标记 ${curWatched}（> 前季 ${prevEp}），需纠正为本季相对 0`);
    } else {
      bgLog(tag, `名称="${subjName}" 下集=${nextEp} 前季=${prevEp} → 无有效目标集数，跳过（${candInfo}）`);
      return;
    }
  }

  let hit = null;
  if (listEl && targets.length) {
    hit = bgHomeFindEpisodeLink(listEl, targets);
    if (hit && hit.el.classList.contains('epBtnWatched')) {
      bgLog(baseInfo, `→ prg_list 中目标集数 ${hit.ep} 已是 epBtnWatched 状态，跳过`);
      return;
    }
  }
  if (!hit && targets.length && Number.isFinite(curWatched) && curWatched >= cand.relTarget) {
    bgLog(baseInfo, `→ prg_list 未命中，回退 prgText 判定：已为 ${curWatched}，跳过`);
    return;
  }
  bgLog(baseInfo,
        `→ 等待完成：prg_list=${listEl ? `有（${listEl.querySelectorAll('li > a').length} 项）` : '无'}，prgText=${prgInput ? '有' : '无'}`);

  if (hit) {
    bgLog(tag, baseInfo, `→ prg_list 命中目标集数 ${hit.ep}，尝试 hover 并点击「看到」`);
    const res = await bgHomeHoverAndClickWatchedTill(hit.el, subjectId, subjName);
    if (res.ok) {
      bgLog(tag, baseInfo, `→ ✅ 成功（方式=hover，集数=${hit.ep}，epid=${res.epId}）`);
      return { status: 'ok', method: 'hover', subjectId, ep: hit.ep, epId: res.epId };
    }
    bgWarn(tag, baseInfo, `→ ❌ hover 方式失败（集数=${hit.ep}，原因=${res.reason}），转 prgText 兜底`);
  } else if (targets.length) {
    bgLog(tag, baseInfo, `→ prg_list 中未找到目标集数（${targets.join('/')}），转 prgText 兜底`);
  }

  if (!targets.length && curWatched <= prevEp) { bgWarn(baseInfo, `→ ❌ 兜底失败：无可用目标集数`); return; }

  if (!prgInput) {
    bgLog(baseInfo, `→ prgText 尚未出现，额外等待 2s…`);
    prgInput = await bgHomeWaitForEl(() =>
                                     document.querySelector('.panelProgress .prgText input[name="watchedeps"]') ||
                                     document.querySelector('.panelProgress input[name="watchedeps"]') ||
                                     document.querySelector('form[name="merge"] input[name="watchedeps"]'),
                                     2 * _1s, 150);
  }
  if (!prgInput) { bgWarn(baseInfo, `→ ❌ 兜底失败：prgText 输入框始终未出现`); return; }

  const submitBtn = document.querySelector(
    '.panelProgress form[name="merge"] input[name="submit"], ' +
    '.panelProgress form[name="merge"] button[type="submit"], ' +
    'form[name="merge"] input[name="submit"]'
  );
  if (!submitBtn) { bgWarn(baseInfo, `→ ❌ 兜底失败：未找到「更新」按钮`); return; }

  /* watchedeps 为本季相对计数，绝对模式下也不能写绝对集数。 */
  const target = targets.length ? cand.relTarget : 0;
  prgInput.value = String(target);
  prgInput.dispatchEvent(new Event('input', { bubbles: true }));
  prgInput.dispatchEvent(new Event('change', { bubbles: true }));
  bgLog(baseInfo, `→ 使用 prgText 提交 watchedeps=${target}（本季相对）并点击「更新」`);
  submitBtn.click();
  bgLog(baseInfo, `→ ✅ 成功（方式=prgText，本季相对集数=${target}）`);
}
async function runBangumiHomeAutoMark() {
  if (!isBangumiHomeHost()) return;

  bgLog('检测到 Bangumi 首页，开始执行自动「看到」');

  const col = await bgHomeWaitForEl(
    () => document.getElementById('cloumnSubjectInfo'),
    12 * _1s, 300
  );
  if (!col) {
    bgWarn('等待 #cloumnSubjectInfo 超时（12s），放弃');
    return;
  }
  bgLog('已找到 #cloumnSubjectInfo，等侧栏渲染…');

  /* 列表是异步渲染的：整页统一等一次，之后同步收集，避免"每行各等一遍" */
  await bgHomeWaitForEl(() => col.querySelector('.epGird'), 12 * _1s, 150);

  loadDatas();
  {
    const bd = getValue('bangumiData');
    const cnt = bd && Array.isArray(bd.rows) ? bd.rows.length : 0;
    bgLog(`bangumiData 已加载，共 ${cnt} 行`);
  }

  const grids = [...col.querySelectorAll('.epGird')];
  if (!grids.length) {
    bgWarn('未找到 .epGird，结束');
    return;
  }

  bgLog(`共发现 ${grids.length} 个 .epGird`);

  /* 等一次 prg_list / prgText 就绪（整页一次；之后逐行同步读，不再按行等待） */
  await bgHomeWaitForEl(
    () => col.querySelector('.epGird ul.prg_list') ||
          col.querySelector('.epGird form[name="merge"] input[name="watchedeps"]'),
    8 * _1s, 150
  );

  /* ===== 阶段 1：集中判断（同步、不点击、不延时） ===== */
  bgLog('▶ 阶段1：集中判断是否需要更新');
  const items = grids.map((g, i) => {
    try { return bgHomeCollectGrid(g, i, grids.length); }
    catch (e) {
      bgErr(`[grid ${i + 1}/${grids.length}] 判断异常:`, e);
      return { need: false, status: 'fail', reason: 'collect-error', tag: `[grid ${i + 1}/${grids.length}]` };
    }
  });
  const todo = items.filter(x => x.need);
  const skipped = items.filter(x => !x.need);
  bgLog(`判断完成：需更新 ${todo.length}，跳过 ${skipped.length}`);
  for (const s of skipped) {
    bgLog(`  ⏭ ${s.tag || ''} id=${s.subjectId || '-'}${s.subjName ? ` "${s.subjName}"` : ''} → ${s.reason}`);
  }

  /* ===== 阶段 2：逐个执行（延时只发生在"执行 → 执行"之间） ===== */
  const stats = { total: grids.length, ok: 0, skip: skipped.length, fail: 0, hover: 0, prgText: 0 };
  if (todo.length) bgLog(`▶ 阶段2：开始执行 ${todo.length} 项更新（每项之间延时 400ms）`);

  for (let i = 0; i < todo.length; i++) {
    const it = todo[i];
    bgLog(`[执行 ${i + 1}/${todo.length}] ${it.tag} ${it.baseInfo || ''}`);
    let stop = false;
    try {
      const r = await bgHomeExecuteGrid(it);
      if (r && r.status === 'ok') {
        stats.ok++;
        if (r.method === 'hover') stats.hover++;
        else if (r.method === 'prgText') stats.prgText++;
      } else if (r && r.status === 'skip') stats.skip++;
      else stats.fail++;
    } catch (e) {
      if (e && e._acgripNavigated) {
        bgWarn(`[执行 ${i + 1}/${todo.length}] 页面已导航，停止后续处理`);
        stats.fail++;
        stop = true;
      } else {
        bgErr(`[执行 ${i + 1}/${todo.length}] 处理异常:`, e);
        stats.fail++;
      }
    }
    if (stop) break;
    if (i < todo.length - 1) await sleep(400);
  }

  bgLog('全部处理完成', {
    总数: stats.total,
    成功: stats.ok,
    失败: stats.fail,
    跳过: stats.skip,
    成功_方式hover: stats.hover,
    成功_方式prgText: stats.prgText,
  });
}

/* 启动 */
if (isBangumiHomeHost()) {
  const kickoff = () => {
    const path = location.pathname;
    if (/^\/subject\/\d+/.test(path)) {
      bgSubjectProcess().catch(e => bgErr('bgSubjectProcess:', e));
    } else {
      runBangumiHomeAutoMark().catch(e => bgErr('runBangumiHomeAutoMark:', e));
    }
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', kickoff, { once: true });
  } else {
    kickoff();
  }
}
/* 启动：必须放在所有模块级 let/const 之后。
 * 早于声明调用会落进暂时性死区（TDZ）—— 之前 onHandle() 写在文件开头，
 * 首次加载时 decorateButtons 抛 "Cannot access 'excludeRules' before initialization"，
 * 被 try/catch 吞掉，表现就是「刷新后排除样式不生效，只有按钮」。 */
onHandle();
