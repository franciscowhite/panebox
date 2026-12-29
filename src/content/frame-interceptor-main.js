// PaneBox v2.1 容器内 iframe 全路径源头拦截与 SPA 路由追踪桥（MAIN world）
// 严格隔离：仅在顶级祖先为 chrome-extension:// 时激活，普通网页首行秒退，零性能开销。
// 覆盖 5 种跳转路径：
//   1. <a target="_blank"> / Ctrl+点击 / 中键点击
//   2. 跨核心资源的普通 <a href> 同页点击（如 BI 卡片信息弹窗点「在线服务总结_v2」，零刷新保留原看板！）
//   3. 离屏创建的 HTMLAnchorElement.prototype.click()
//   4. JS window.open() 与两段式 window.open('') + location 赋值
//   5. SPA history.pushState + 整页 location.href 跳转（beforeunload 点击兜底）

(() => {
  if (window.top === window.self) return;

  const ancestors = window.location.ancestorOrigins;
  const topOrigin = ancestors && ancestors.length > 0 ? ancestors[ancestors.length - 1] : '';
  if (!topOrigin.startsWith('chrome-extension://')) return;

  if (window.__PANEBOX_FRAME_BRIDGE__) return;
  window.__PANEBOX_FRAME_BRIDGE__ = true;

  // 严格区分：直接挂载在 PaneBox 舞台上的第一层 iframe vs 网页内部嵌入的二级/三级小部件子 iframe（如客服挂件/埋点/内嵌组件）
  // 只有第一层 pane iframe 才参与 SPA 路由追踪、标题同步与整页跳转拆分；嵌套子 iframe 仅拦截用户主动点出的新窗口链接
  const isDirectPaneFrame = (window.parent === window.top);

  const BRIDGE_TAG = 'PANEBOX_FRAME_BRIDGE_V2';
  const AUTH_POPUP_RE = /(oauth|sso|login|signin|sign-in|passport|authorize|wechat\.com|alipay\.com|account\.|auth\.)/i;
  const DOWNLOAD_EXT_RE = /\.(csv|xlsx|xls|xlsm|zip|tar|gz|tgz|rar|7z|pdf|docx|doc|pptx|ppt|txt|sql|parquet|orc|avro|dmg|exe|msi|apk|deb|rpm|png|jpg|jpeg|webp|gif|svg|mp4|mp3|wav)$/i;
  const DOWNLOAD_HOST_RE = /(\.oss-[a-z0-9-]+\.aliyuncs\.com|\.s3[.-][a-z0-9-]*\.amazonaws\.com|\.cos\.[a-z0-9-]+\.myqcloud\.com|\.obs\.[a-z0-9-]+\.myhuaweicloud\.com|\.tos-[a-z0-9-]+\.volces\.com|upload-and-download)/i;
  const DOWNLOAD_PATH_RE = /(\/download(?:\/|$)|\/export(?:\/|$)|\/file\/download|\/attachment(?:\/|$)|\/export[_-]?file|\/download[_-]?file)/i;
  const DOWNLOAD_QUERY_RE = /(response-content-disposition=attachment|content-disposition=attachment|ossaccesskeyid=|x-amz-signature=|q-signature=|(&|\?)download=(1|true)|(&|\?)export=(1|true)|(&|\?)attachment=)/i;
  const DOWNLOAD_LABEL_RE = /^(点击下载|下载|立即下载|下载文件|下载结果|下载数据|导出|导出数据|导出excel|导出csv|download|export)$/i;

  function isDownloadLink(url, label = '') {
    if (!url || typeof url !== 'string') return false;
    try {
      const u = new URL(url);
      if (DOWNLOAD_QUERY_RE.test(u.href)) return true;
      if (DOWNLOAD_HOST_RE.test(u.hostname)) return true;
      if (DOWNLOAD_EXT_RE.test(u.pathname)) return true;
      if (DOWNLOAD_PATH_RE.test(u.pathname)) return true;
      const compact = String(label || '').replace(/\s+/g, '');
      if (compact && DOWNLOAD_LABEL_RE.test(compact) && (u.origin !== window.location.origin || u.search.length > 0)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  const SUB_TAB_SEGMENTS = new Set([
    'overview', 'details', 'detail', 'schema', 'model', 'structure', 'data-structure', 'struct',
    'fields', 'field', 'columns', 'column', 'sample', 'samples', 'rows', 'table',
    'cards', 'card', 'charts', 'chart', 'security', 'permission', 'permissions', 'auth', 'acl',
    'update', 'updates', 'schedule', 'history', 'lineage', 'blood', 'relation', 'relations',
    'create', 'advanced', 'check', 'metadata-check', 'quality', 'rule', 'rules', 'monitor',
    'preview', 'data', 'settings', 'setting', 'config', 'edit', 'view', 'basic', 'summary',
    'info', 'meta', 'metadata', 'log', 'logs', 'runs', 'run', 'tab', 'etl', 'index', 'default'
  ]);

  let autoSplitCrossResource = true;
  let lastClickedLabel = '';
  let lastUserActionAt = 0;
  let lastInteractReportAt = 0;
  let reportedUnsavedEdit = false;
  let reportedEditorMode = false;

  function extractClickedLabel(target) {
    if (!target || typeof target.closest !== 'function') return '';
    const item = target.closest('a, button, [role="treeitem"], [role="menuitem"], [role="link"], li, [class*="node"], [class*="item"], [class*="link"], [class*="dataset"], [class*="title"]');
    const label = cleanLabel(item?.getAttribute?.('title') || item?.innerText || target.innerText || '');
    return label && label.length <= 48 ? label : '';
  }

  const SAVE_ACTION_RE = /^(保存|保存并退出|保存并关闭|保存并返回|保存草稿|发布|保存并发布|提交|确认保存|完成编辑|更新|save|save&exit|publish|submit)$/i;
  const SEARCH_INPUT_HINT_RE = /(搜索|查找|过滤|筛选|跳至|search|filter|find|keyword|pagination)/i;
  const CODE_EDITOR_SELECTOR = '.CodeMirror, .cm-editor, .monaco-editor, .ace_editor, .ace_text-input, [class*="codemirror" i], [class*="monaco" i], [class*="sql-editor" i], [class*="code-editor" i]';
  const EDIT_URL_HINT_RE = /(\/edit(?:\/|$)|\/create(?:\/|$)|\/new(?:\/|$)|\/etl(?:\/|$)|\/model(?:\/|$)|\/structure(?:\/|$)|\/sql(?:\/|$))/i;

  function isSaveActionTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    const btn = target.closest('button, a, [role="button"], [role="menuitem"]');
    if (!btn) return false;
    const txt = cleanLabel(btn.innerText || btn.textContent || btn.getAttribute('aria-label') || '');
    // 兼容 Ant Design 两字中文按钮自动插入空格（如 "保 存"、"发 布"）
    const compact = txt.replace(/\s+/g, '');
    return Boolean(compact && compact.length <= 12 && SAVE_ACTION_RE.test(compact));
  }

  function isInsideCodeEditor(target) {
    if (!target || typeof target.closest !== 'function') return false;
    return Boolean(target.closest(CODE_EDITOR_SELECTOR));
  }

  function isMeaningfulEditorTarget(target) {
    if (!target || typeof target.closest !== 'function') return false;
    // 1. SQL / 代码编辑器（CodeMirror / Monaco / Ace 等）最高优先级直接命中，绝不被其他启发式误杀
    if (isInsideCodeEditor(target)) return true;

    const role = (target.getAttribute?.('role') || '').toLowerCase();
    const type = (target.getAttribute?.('type') || '').toLowerCase();
    if (role === 'searchbox' || type === 'search' || type === 'checkbox' || type === 'radio') return false;

    const hint = `${target.getAttribute?.('placeholder') || ''} ${target.getAttribute?.('aria-label') || ''}`;
    if (SEARCH_INPUT_HINT_RE.test(hint)) return false;

    // 2. 多行文本框或富文本编辑区（常见于 SQL 框、备注框、表单长文本）
    const tag = (target.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || target.isContentEditable) return true;

    // 3. 编辑/建模/新建路由中的文本表单项
    if (tag === 'INPUT' && (!type || type === 'text' || type === 'number') && EDIT_URL_HINT_RE.test(window.location.href)) {
      return true;
    }
    return false;
  }

  function detectActiveEditorInDom() {
    if (EDIT_URL_HINT_RE.test(window.location.href)) return true;
    if (document.querySelector(CODE_EDITOR_SELECTOR)) return true;
    const textareas = document.querySelectorAll('textarea');
    for (const ta of textareas) {
      const rect = ta.getBoundingClientRect();
      if (rect.width >= 200 && rect.height >= 80) return true;
    }
    return false;
  }

  function syncEditorModeIfNeeded() {
    const active = detectActiveEditorInDom();
    if (active !== reportedEditorMode) {
      reportedEditorMode = active;
      postToContainer('PAGE_EDITOR_MODE', { isEditor: active, url: window.location.href });
    }
  }

  function markUnsavedIfNeeded(e) {
    if (reportedUnsavedEdit) return;
    if (e && e.isTrusted === false) return;
    if (!isMeaningfulEditorTarget(e?.target)) return;
    reportedUnsavedEdit = true;
    postToContainer('PAGE_UNSAVED_EDIT', { hasUnsaved: true, url: window.location.href });
  }

  function recordUserAction(e) {
    // 严格要求真实用户物理手势，绝不响应脚本合成事件
    if (e && e.isTrusted === false) return;
    const now = Date.now();
    lastUserActionAt = now;
    const label = extractClickedLabel(e?.target);
    if (label) lastClickedLabel = label;

    // 捕获保存/发布按钮点击（仅在 click 时上报，避免 pointerdown 误触取消）
    if (e?.type === 'click' && isSaveActionTarget(e.target)) {
      reportedUnsavedEdit = false;
      postToContainer('PAGE_SAVED', { label: lastClickedLabel, url: window.location.href });
    }

    // 每次点进 SQL/模型结构 Tab 后延迟轻量检测 DOM 是否已渲染出编辑器，自动加编辑页防 LRU 保护
    if (e?.type === 'click') {
      setTimeout(syncEditorModeIfNeeded, 500);
    }

    // 无论点击发生在顶层面板 iframe 还是内嵌子 iframe（如中国式报表 Pro 弹窗），均向容器上报真实交互凭证
    if (now - lastInteractReportAt > 100) {
      lastInteractReportAt = now;
      postToContainer('USER_INTERACTED', {
        clickedTitle: lastClickedLabel,
        fromUrl: window.location.href
      });
    }
  }

  document.addEventListener('pointerdown', recordUserAction, true);
  document.addEventListener('click', recordUserAction, true);
  document.addEventListener('input', markUnsavedIfNeeded, true);
  document.addEventListener('paste', markUnsavedIfNeeded, true);
  document.addEventListener('cut', markUnsavedIfNeeded, true);
  document.addEventListener('focusin', (e) => {
    if (isInsideCodeEditor(e.target)) syncEditorModeIfNeeded();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') recordUserAction(e);
    if (e.isTrusted !== false && e.key === 'Escape') {
      postToContainer('CLOSE_MENUS', {});
    }
    // 捕获编辑器常用的 Ctrl+S / Cmd+S 保存快捷键
    if (e.isTrusted !== false && (e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's') {
      reportedUnsavedEdit = false;
      postToContainer('PAGE_SAVED', { label: 'Ctrl+S', url: window.location.href });
      return;
    }
    // 捕获编辑器内 Ctrl+V / Ctrl+X / Ctrl+Z / 正常按键修改（不再漏掉粘贴/撤销！）
    const keyLower = String(e.key || '').toLowerCase();
    const isEditShortcut = (e.ctrlKey || e.metaKey) && (keyLower === 'v' || keyLower === 'x' || keyLower === 'z' || keyLower === 'y');
    const isTypingKey = !e.ctrlKey && !e.metaKey && !e.altKey
      && (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete' || e.key === 'Enter' || e.key === 'Tab');
    if (!reportedUnsavedEdit && e.isTrusted !== false && (isEditShortcut || isTypingKey)) {
      markUnsavedIfNeeded(e);
    }
  }, true);

  function isResourceIdSeg(seg) {
    const s = String(seg || '').trim();
    if (!s) return false;
    if (/^\d{5,}$/.test(s)) return true;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
    if (s.length >= 12 && /\d/.test(s) && /^[a-z0-9_-]+$/i.test(s)) return true;
    if (/^[a-z]{1,6}[_-][a-z0-9_-]{4,}$/i.test(s) && /\d/.test(s)) return true;
    return false;
  }

  function normalizeResourcePath(pathStr) {
    const segs = String(pathStr || '').split('/').map((s) => s.trim()).filter(Boolean);
    if (segs.length === 0) return '/';
    let lastIdIdx = -1;
    for (let i = 0; i < segs.length; i += 1) {
      if (isResourceIdSeg(segs[i])) lastIdIdx = i;
    }
    if (lastIdIdx >= 0) return `/${segs.slice(0, lastIdIdx + 1).join('/')}`;
    while (segs.length > 2 && SUB_TAB_SEGMENTS.has(segs[segs.length - 1].toLowerCase())) {
      segs.pop();
    }
    return `/${segs.join('/')}`;
  }

  function isStrongUniqueIdSeg(seg) {
    const s = String(seg || '').trim();
    if (!s) return false;
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
    if (s.length >= 16 && /\d/.test(s) && /[a-z]/i.test(s) && /^[a-z0-9_-]+$/i.test(s)) return true;
    return false;
  }

  function resourceId(url) {
    try {
      const u = new URL(url);
      const origin = u.origin.toLowerCase();
      const hashPath = (u.hash && u.hash.startsWith('#/')) ? u.hash.slice(1).split('?')[0] : '';
      const allSegs = [
        ...u.pathname.split('/'),
        ...(hashPath ? hashPath.split('/') : [])
      ].map((s) => s.trim()).filter(Boolean);

      let lastStrongId = '';
      for (const seg of allSegs) {
        if (isStrongUniqueIdSeg(seg)) lastStrongId = seg.toLowerCase();
      }
      if (lastStrongId) return `${origin}#id:${lastStrongId}`;

      const cleanPath = u.pathname === '/' ? '' : normalizeResourcePath(u.pathname);
      if (hashPath) {
        return `${origin}${cleanPath}#${normalizeResourcePath(hashPath)}`;
      }
      return `${origin}${normalizeResourcePath(u.pathname)}`;
    } catch {
      return String(url || '');
    }
  }

  function toAbsHttpUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed === 'about:blank' || trimmed.startsWith('javascript:')) {
      return '';
    }
    // 纯页内锚点（# 或 #section）不拦截；但 #/xxx 属于 SPA Hash 路由，必须解析为完整 URL
    if (trimmed.startsWith('#') && !trimmed.startsWith('#/')) {
      return '';
    }
    try {
      const parsed = new URL(trimmed, window.location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      return parsed.href;
    } catch {
      return '';
    }
  }

  function postToContainer(type, payload = {}) {
    try {
      window.top.postMessage({ __panebox: BRIDGE_TAG, type, ...payload }, '*');
    } catch {
      // 忽略
    }
  }

  function isLikelyAuthPopup(url, features) {
    if (url && AUTH_POPUP_RE.test(url)) return true;
    if (typeof features === 'string' && /(width=|height=)/i.test(features)) return true;
    return false;
  }

  function cleanLabel(raw) {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      .replace(/\s+\d[\d,.]*\s*行(?:\s+\d[\d,.]*\s*列)?.*$/i, '')
      .replace(/\s*最近更新[:：].*$/i, '')
      .trim()
      .slice(0, 60);
  }

  function extractLinkTitle(anchor) {
    if (!anchor) return '';
    return cleanLabel(anchor.getAttribute('title') || anchor.innerText || anchor.textContent || '');
  }

  // 1 & 2. 拦截 <a target="_blank">、Ctrl/中键、以及「跨核心资源的普通 <a href>」（解决卡片弹窗点数据集覆盖看板！）
  function handleAnchorOpen(e, forceIntercept = false) {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    const anchor = target.closest('a[href]');
    if (!anchor) return;

    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (rawHref.startsWith('javascript:')) return;
    if (rawHref.startsWith('#') && !rawHref.startsWith('#/')) return;
    if (anchor.hasAttribute('download')) return;

    const absUrl = toAbsHttpUrl(anchor.href || rawHref);
    const linkTitle = extractLinkTitle(anchor);
    if (!absUrl || AUTH_POPUP_RE.test(absUrl) || isDownloadLink(absUrl, linkTitle)) return;

    const targetAttr = (anchor.getAttribute('target') || '').toLowerCase();
    const wantsNewTab = forceIntercept
      || targetAttr === '_blank'
      || targetAttr === 'blank'
      || e.ctrlKey
      || e.metaKey;

    // 仅直接面板 iframe 才拦截同页跨资源 <a href>；嵌套子 iframe（如客服挂件）只拦截明确的新窗口跳转
    const isCrossResourceLink = isDirectPaneFrame
      && autoSplitCrossResource
      && targetAttr !== '_parent'
      && targetAttr !== '_top'
      && resourceId(absUrl) !== resourceId(window.location.href);

    if (!wantsNewTab && !isCrossResourceLink) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();

    postToContainer('OPEN_CHILD', {
      url: absUrl,
      title: linkTitle
    });
  }

  document.addEventListener('click', (e) => {
    if (e.button !== 0) return;
    handleAnchorOpen(e, false);
  }, true);

  document.addEventListener('auxclick', (e) => {
    if (e.button === 1) handleAnchorOpen(e, true);
  }, true);

  // 3. 拦截离屏创建的 a.click()
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function paneboxAnchorClick(...args) {
    try {
      const targetAttr = (this.getAttribute('target') || '').toLowerCase();
      if (!this.hasAttribute('download')) {
        const absUrl = toAbsHttpUrl(this.href || this.getAttribute('href') || '');
        const linkTitle = extractLinkTitle(this);
        if (absUrl && !AUTH_POPUP_RE.test(absUrl) && !isDownloadLink(absUrl, linkTitle)) {
          const isBlank = targetAttr === '_blank' || targetAttr === 'blank';
          const isCross = isDirectPaneFrame && autoSplitCrossResource && resourceId(absUrl) !== resourceId(window.location.href);
          if (isBlank || isCross) {
            postToContainer('OPEN_CHILD', {
              url: absUrl,
              title: linkTitle
            });
            return;
          }
        }
      }
    } catch {
      // 回退原生
    }
    return origAnchorClick.apply(this, args);
  };

  // 4. 拦截 JS window.open（含 _self 跨资源跳转与两段式空窗跳转）
  const nativeOpen = window.open.bind(window);
  window.open = function paneboxInterceptedOpen(url, target, features) {
    const targetStr = String(target || '_blank').toLowerCase();
    const absUrl = toAbsHttpUrl(url);

    if (targetStr === '_self') {
      if (
        isDirectPaneFrame
        && absUrl
        && autoSplitCrossResource
        && !isLikelyAuthPopup(absUrl, features)
        && !isDownloadLink(absUrl, lastClickedLabel)
        && resourceId(absUrl) !== resourceId(window.location.href)
      ) {
        postToContainer('OPEN_CHILD', { url: absUrl, title: lastClickedLabel || '' });
        return null;
      }
      return nativeOpen(url, target, features);
    }

    if (targetStr === '_parent' || targetStr === '_top') {
      return nativeOpen(url, target, features);
    }

    if (absUrl) {
      if (isLikelyAuthPopup(absUrl, features) || isDownloadLink(absUrl, lastClickedLabel)) {
        return nativeOpen(url, target, features);
      }
      postToContainer('OPEN_CHILD', { url: absUrl, title: lastClickedLabel || '' });
      return null;
    }

    if (!url || url === 'about:blank') {
      if (typeof features === 'string' && /(width=|height=)/i.test(features)) {
        return nativeOpen(url, target, features);
      }
      const dispatchDeferred = (nextUrl) => {
        const resolved = toAbsHttpUrl(nextUrl);
        if (!resolved) return;
        if (isDownloadLink(resolved, lastClickedLabel)) {
          nativeOpen(resolved, '_blank');
          return;
        }
        postToContainer('OPEN_CHILD', { url: resolved, title: lastClickedLabel || '' });
      };
      const fakeLocation = {
        get href() { return ''; },
        set href(v) { dispatchDeferred(v); },
        assign(v) { dispatchDeferred(v); },
        replace(v) { dispatchDeferred(v); }
      };
      return {
        closed: false,
        focus() {},
        close() { this.closed = true; },
        get location() { return fakeLocation; },
        set location(v) { dispatchDeferred(v); }
      };
    }

    return nativeOpen(url, target, features);
  };

  // 以下路由追踪、标题同步与整页跳转兜底，严格仅对直接挂载在 PaneBox 下的第一层面板 iframe 生效
  // 彻底避免页面内部嵌套的第三方挂件/客服机器人（如 robot.guandata.com）等子 iframe 误触发自动拆分！
  if (!isDirectPaneFrame) return;

  // 5. SPA 路由追踪 + 整页跳转（location.href）兜底上报
  const bootTime = Date.now();
  let lastReportedUrl = window.location.href;
  let ignorePopstateUntil = 0;

  // 若页面因 JS location.href 触发整页跳转，提前上报给父容器以便新页面 NAV_READY 时自动拆分并复位原页
  window.addEventListener('beforeunload', () => {
    const now = Date.now();
    if (now - bootTime > 600 && now - lastUserActionAt < 8000 && now >= ignorePopstateUntil) {
      postToContainer('BEFORE_UNLOAD_CLICK', {
        clickedTitle: lastClickedLabel,
        fromUrl: window.location.href
      });
    }
  });

  function extractBestTitle() {
    const docTitle = cleanLabel(document.title || '');
    const genericRe = /^(数据集|智能ETL|数据分析|数据准备|数据应用|云市场|首页|工作台|飞书云文档|水滴|观远|观远BI|孔明BI|Guandata|加载中|loading|编辑|查看|详情|新建|打开|预览|设置|更多|另存为|点击前往|前往|edit|view|detail|details)$/i;
    if (docTitle && !genericRe.test(docTitle)) return docTitle;

    // 优先尝试卡片编辑页标题输入框（如观远卡片编辑态顶部名称）
    const titleInput = document.querySelector('input[class*="card-title"], input[class*="chart-title"], input[placeholder*="卡片名称"], input[placeholder*="标题"]');
    const inputVal = cleanLabel(titleInput?.value || '');
    if (inputVal && inputVal.length >= 2 && inputVal.length <= 48 && !genericRe.test(inputVal)) {
      return inputVal;
    }

    const selectors = [
      '[class*="breadcrumb"] > *:last-child',
      '.ant-breadcrumb > span:last-child .ant-breadcrumb-link',
      '.ant-breadcrumb > span:last-child',
      '[class*="card-title"], [class*="dataset-name"], [class*="page-title"], [class*="header-title"]',
      'h1',
      'h2'
    ];
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      const candidate = cleanLabel(el?.innerText || '');
      if (candidate && candidate.length >= 2 && candidate.length <= 48 && !genericRe.test(candidate)) {
        return candidate;
      }
    }
    return docTitle;
  }

  function reportNavChange(fromPopstate = false, method = 'push') {
    const cur = window.location.href;
    if (cur === lastReportedUrl) return;
    lastReportedUrl = cur;

    if (fromPopstate && Date.now() < ignorePopstateUntil) {
      postToContainer('NAV_REVERTED', { url: cur, title: extractBestTitle() });
      return;
    }

    const now = Date.now();
    // replaceState 通常是 SPA 加载初始化或规范化 URL，不视为用户主动切页
    const userInitiated = method !== 'replace'
      && (now - bootTime > 800)
      && (now - lastUserActionAt < 8000);
    postToContainer('NAV_CHANGED', {
      url: cur,
      title: extractBestTitle(),
      clickedTitle: lastClickedLabel,
      method,
      userInitiated
    });
  }

  const origPushState = History.prototype.pushState;
  History.prototype.pushState = function (...args) {
    const ret = origPushState.apply(this, args);
    setTimeout(() => reportNavChange(false, 'push'), 30);
    return ret;
  };

  const origReplaceState = History.prototype.replaceState;
  History.prototype.replaceState = function (...args) {
    const ret = origReplaceState.apply(this, args);
    setTimeout(() => reportNavChange(false, 'replace'), 30);
    return ret;
  };

  window.addEventListener('popstate', () => setTimeout(() => reportNavChange(true, 'pop'), 30));
  window.addEventListener('hashchange', () => setTimeout(() => reportNavChange(false, 'hash'), 30));

  // 极轻量 URL 变化兜底轮询（后台隐藏态跳过，仅比对字符串，零 CPU 负担）
  setInterval(() => {
    if (document.hidden) return;
    if (window.location.href !== lastReportedUrl) {
      reportNavChange(false, 'poll');
    }
  }, 350);

  let titleReportTimer = null;
  const titleObserver = new MutationObserver(() => {
    clearTimeout(titleReportTimer);
    titleReportTimer = setTimeout(() => {
      postToContainer('TITLE_UPDATED', {
        url: window.location.href,
        title: extractBestTitle()
      });
    }, 350);
  });

  function attachTitleObserver() {
    const titleEl = document.querySelector('title');
    if (titleEl) {
      titleObserver.observe(titleEl, { childList: true, subtree: true, characterData: true });
    }
    const initialTitle = extractBestTitle();
    postToContainer('NAV_READY', {
      url: window.location.href,
      title: initialTitle
    });

    // 针对 document.title 固定为站点名（如「水滴」）、真实标题异步渲染在面包屑的 SPA，补探两次真实标题
    const probeTitle = () => {
      const next = extractBestTitle();
      if (next) {
        postToContainer('TITLE_UPDATED', { url: window.location.href, title: next });
      }
      syncEditorModeIfNeeded();
    };
    setTimeout(probeTitle, 1000);
    setTimeout(probeTitle, 2600);
    syncEditorModeIfNeeded();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', attachTitleObserver, { once: true });
  } else {
    attachTitleObserver();
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window.top) return;
    const data = e.data;
    if (!data || data.__panebox !== BRIDGE_TAG) return;
    if (data.type === 'HISTORY_BACK') {
      ignorePopstateUntil = Date.now() + 1400;
      history.back();
    } else if (data.type === 'GO_HOME' && data.url) {
      ignorePopstateUntil = Date.now() + 1800;
      window.location.href = data.url;
    } else if (data.type === 'SYNC_CONFIG') {
      autoSplitCrossResource = Boolean(data.autoSplitSpaNav);
    } else if (data.type === 'RESET_UNSAVED_FLAG') {
      reportedUnsavedEdit = false;
    }
  });
})();
