// PaneBox v2.2 万能地址与全局搜索引擎（Omnibox）：
// 支持：1) 直接网址访问  2) 容器已有页 + 历史归档  3) Chrome 全量书签中文子串精准检索
//      4) Chrome 全历史双路召回（SQLite + 近期 400 条前端子串兜底）  5) Bing / Google / 百度直搜
// 完整兼容中文输入法 IME（防拼音选词误触回车）与权限缺失友好提示

import { normalizeUrl, getHostname, escapeHtml, buildSearchUrl, cleanPageTitle } from '../shared/url-utils.js';
import { icon } from '../shared/icons.js';

export const ENGINE_LABELS = {
  bing: 'Bing',
  google: 'Google',
  baidu: '百度'
};

// 轻量内存缓存，避免每次击键都全量遍历书签树与近期历史（TTL 45s）
let cachedBookmarks = null;
let cachedBookmarksAt = 0;
let cachedRecentHistory = null;
let cachedRecentHistoryAt = 0;

function matchesTokens(haystack, tokens) {
  if (tokens.length === 0) return true;
  const lower = String(haystack || '').toLowerCase();
  return tokens.every((tok) => lower.includes(tok));
}

function callChromeApi(fn, ...args) {
  return new Promise((resolve) => {
    try {
      let settled = false;
      const done = (res) => {
        if (settled) return;
        settled = true;
        resolve(res);
      };
      const maybePromise = fn(...args, (res) => {
        if (chrome.runtime?.lastError) {
          done([]);
        } else {
          done(res || []);
        }
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((r) => done(r || []), () => done([]));
      }
    } catch {
      resolve([]);
    }
  });
}

async function loadAllBookmarks() {
  const now = Date.now();
  if (cachedBookmarks && now - cachedBookmarksAt < 45000) {
    return { available: true, list: cachedBookmarks };
  }

  if (typeof chrome !== 'undefined' && chrome.bookmarks?.getTree) {
    const tree = await callChromeApi(chrome.bookmarks.getTree.bind(chrome.bookmarks));
    const flat = [];
    const walk = (nodes) => {
      for (const n of nodes || []) {
        if (n.url && /^https?:\/\//i.test(n.url)) {
          flat.push({ title: n.title || '', url: n.url, dateAdded: n.dateAdded || 0 });
        }
        if (n.children) walk(n.children);
      }
    };
    walk(tree);
    flat.sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0));
    cachedBookmarks = flat;
    cachedBookmarksAt = now;
    return { available: true, list: flat };
  }

  // 兜底走 Service Worker 代理
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SEARCH_BROWSER_DATA', query: '' });
    if (res?.ok && res.hasBookmarks) {
      const flat = (res.bookmarks || []).filter((b) => /^https?:\/\//i.test(b.url));
      cachedBookmarks = flat;
      cachedBookmarksAt = now;
      return { available: true, list: flat };
    }
  } catch {
    // 忽略
  }

  return { available: false, list: [] };
}

async function queryBrowserHistory(query) {
  const now = Date.now();
  const hasDirectApi = typeof chrome !== 'undefined' && Boolean(chrome.history?.search);

  if (hasDirectApi) {
    const tasks = [];
    // 路径 1：Chrome 原生全历史检索（startTime: 0 不限 30 天）
    tasks.push(callChromeApi(chrome.history.search.bind(chrome.history), {
      text: query,
      maxResults: query ? 30 : 12,
      startTime: 0
    }));

    // 路径 2：近期 400 条历史缓存用于前端精准中文子串兜底（弥补 SQLite 对无空格中文词漏匹配）
    if (!cachedRecentHistory || now - cachedRecentHistoryAt > 45000) {
      tasks.push(callChromeApi(chrome.history.search.bind(chrome.history), {
        text: '',
        maxResults: 400,
        startTime: 0
      }));
    } else {
      tasks.push(Promise.resolve(null));
    }

    const [directHits, recentPool] = await Promise.all(tasks);
    if (Array.isArray(recentPool)) {
      cachedRecentHistory = recentPool.filter((h) => h?.url && /^https?:\/\//i.test(h.url));
      cachedRecentHistoryAt = now;
    }

    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    const merged = [];
    const seen = new Set();

    for (const h of directHits || []) {
      if (!h?.url || !/^https?:\/\//i.test(h.url) || seen.has(h.url)) continue;
      seen.add(h.url);
      merged.push(h);
    }

    if (tokens.length > 0 && Array.isArray(cachedRecentHistory)) {
      for (const h of cachedRecentHistory) {
        if (seen.has(h.url)) continue;
        if (matchesTokens(`${h.title || ''} ${h.url}`, tokens)) {
          seen.add(h.url);
          merged.push(h);
        }
      }
    }

    return { available: true, list: merged };
  }

  // 兜底走 Service Worker 代理
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SEARCH_BROWSER_DATA', query });
    if (res?.ok && res.hasHistory) {
      return {
        available: true,
        list: (res.histories || []).filter((h) => h?.url && /^https?:\/\//i.test(h.url))
      };
    }
  } catch {
    // 忽略
  }

  return { available: false, list: [] };
}

/**
 * 可复用的统一联想检索引擎（供顶栏 Omnibox 与起始首页搜索框共用）
 */
export async function queryOmniboxSuggestions(rawInput, state, callbacks = {}) {
  const { onOpenUrl = () => {}, onJumpPage = () => {} } = callbacks;
  const query = String(rawInput || '').trim();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const engine = state?.searchEngine || 'bing';
  const engineName = ENGINE_LABELS[engine] || 'Bing';

  const results = [];
  const seenUrls = new Set();

  // 1. 识别直接网址或搜索引擎首项
  if (query) {
    const directUrl = normalizeUrl(query);
    if (directUrl) {
      seenUrls.add(directUrl);
      results.push({
        iconName: 'globe',
        title: `访问 ${getHostname(directUrl)}`,
        subtitle: directUrl,
        badge: '打开网址',
        run: () => onOpenUrl(directUrl, '')
      });
    } else {
      const searchUrl = buildSearchUrl(query, engine);
      results.push({
        iconName: 'search',
        title: `使用 ${engineName} 搜索 “${query}”`,
        subtitle: searchUrl,
        badge: '网页搜索',
        run: () => onOpenUrl(searchUrl, `${engineName}: ${query}`)
      });
    }
  }

  // 2. 容器内已有页面（空输入时最多占 4 个席位，给书签与浏览器历史留足首屏空间）
  let inContainerCount = 0;
  const containerCap = query ? 6 : 4;
  for (const ws of state?.workspaces || []) {
    for (const p of ws.pages) {
      if (tokens.length > 0 && !matchesTokens(`${p.title} ${p.url} ${ws.name}`, tokens)) continue;
      if (seenUrls.has(p.url)) continue;
      seenUrls.add(p.url);
      results.push({
        iconName: ws.icon || 'layout-dashboard',
        title: cleanPageTitle(p.title, getHostname(p.url)),
        subtitle: `${ws.name} · ${getHostname(p.url)}`,
        badge: '已在容器',
        run: () => onJumpPage(ws.id, p.id)
      });
      inContainerCount += 1;
      if (inContainerCount >= containerCap) break;
    }
    if (inContainerCount >= containerCap) break;
  }

  // 3. 容器历史归档（有关键词时纳入检索）
  if (tokens.length > 0) {
    let arcCount = 0;
    for (const arc of state?.archivedPages || []) {
      if (!arc?.url || seenUrls.has(arc.url)) continue;
      if (!matchesTokens(`${arc.title} ${arc.url} ${arc.workspaceName || ''}`, tokens)) continue;
      seenUrls.add(arc.url);
      const title = cleanPageTitle(arc.title, getHostname(arc.url));
      results.push({
        iconName: 'archive-restore',
        title,
        subtitle: `${arc.workspaceName || '历史归档'} · ${getHostname(arc.url)}`,
        badge: '容器归档',
        run: () => onOpenUrl(arc.url, title)
      });
      arcCount += 1;
      if (arcCount >= 3) break;
    }
  }

  // 4. 并行查询 Chrome 书签全量索引 + Chrome 浏览器历史双路召回
  const [bmRes, hiRes] = await Promise.all([
    loadAllBookmarks(),
    queryBrowserHistory(query)
  ]);

  const bmMatches = tokens.length > 0
    ? bmRes.list.filter((bm) => matchesTokens(`${bm.title} ${bm.url}`, tokens))
    : bmRes.list;

  let bmAdded = 0;
  const bmCap = query ? 6 : 4;
  for (const bm of bmMatches) {
    if (seenUrls.has(bm.url)) continue;
    seenUrls.add(bm.url);
    const title = cleanPageTitle(bm.title, getHostname(bm.url));
    results.push({
      iconName: 'bookmark',
      title,
      subtitle: bm.url,
      badge: '浏览器书签',
      run: () => onOpenUrl(bm.url, title)
    });
    bmAdded += 1;
    if (bmAdded >= bmCap) break;
  }

  let hiAdded = 0;
  const hiCap = query ? 8 : 5;
  for (const hi of hiRes.list) {
    if (seenUrls.has(hi.url)) continue;
    seenUrls.add(hi.url);
    const title = cleanPageTitle(hi.title, getHostname(hi.url));
    results.push({
      iconName: 'clock',
      title,
      subtitle: hi.url,
      badge: '浏览器历史',
      run: () => onOpenUrl(hi.url, title)
    });
    hiAdded += 1;
    if (hiAdded >= hiCap) break;
  }

  return {
    items: results.slice(0, 16),
    missingPermissions: !bmRes.available && !hiRes.available
  };
}

export class SmartOmnibox {
  constructor({ popoverEl, inputEl, listEl, engineSelectEl, footHintEl, store, onOpenUrl, onJumpPage, onEngineChange, onClose }) {
    this.popoverEl = popoverEl;
    this.inputEl = inputEl;
    this.listEl = listEl;
    this.engineSelectEl = engineSelectEl;
    this.footHintEl = footHintEl || null;
    this.store = store;
    this.onOpenUrl = onOpenUrl;
    this.onJumpPage = onJumpPage;
    this.onEngineChange = onEngineChange;
    this.onClose = onClose || (() => {});

    this.items = [];
    this.selectedIndex = 0;
    this.isOpen = false;
    this._querySeq = 0;
    this._debounceTimer = null;
    this._isComposing = false;

    this._bindEvents();
  }

  _bindEvents() {
    this.inputEl.addEventListener('compositionstart', () => {
      this._isComposing = true;
    });

    this.inputEl.addEventListener('compositionend', () => {
      this._isComposing = false;
      clearTimeout(this._debounceTimer);
      this._refreshSuggestions(this.inputEl.value);
    });

    this.inputEl.addEventListener('input', () => {
      if (this._isComposing) return;
      clearTimeout(this._debounceTimer);
      this._debounceTimer = setTimeout(() => this._refreshSuggestions(this.inputEl.value), 60);
    });

    this.inputEl.addEventListener('keydown', (e) => {
      // 中文/日文输入法组字期间绝不拦截回车或方向键
      if (e.isComposing || this._isComposing || e.keyCode === 229) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this.items.length > 0) {
          this.selectedIndex = (this.selectedIndex + 1) % this.items.length;
          this._highlightSelected();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.items.length > 0) {
          this.selectedIndex = (this.selectedIndex - 1 + this.items.length) % this.items.length;
          this._highlightSelected();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = this.items[this.selectedIndex];
        if (chosen) {
          this._execute(chosen);
        } else {
          this._submitRawText(this.inputEl.value);
        }
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    this.engineSelectEl.addEventListener('change', () => {
      this.onEngineChange(this.engineSelectEl.value);
      this._refreshSuggestions(this.inputEl.value);
    });
  }

  open(anchorEl = null) {
    this.isOpen = true;
    this.selectedIndex = 0;
    this.inputEl.value = '';
    this.engineSelectEl.value = this.store.getState()?.searchEngine || 'bing';

    if (anchorEl) {
      const rect = anchorEl.getBoundingClientRect();
      const left = Math.max(12, Math.min(rect.left - 180, window.innerWidth - 472));
      this.popoverEl.style.left = `${left}px`;
    } else {
      this.popoverEl.style.left = `${Math.max(12, Math.round((window.innerWidth - 460) / 2))}px`;
    }

    this.popoverEl.classList.remove('hidden');
    this._refreshSuggestions('');
    setTimeout(() => this.inputEl.focus(), 15);
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.popoverEl.classList.add('hidden');
    this.onClose();
  }

  _submitRawText(raw) {
    const text = String(raw || '').trim();
    if (!text) return;
    const direct = normalizeUrl(text);
    if (direct) {
      this.close();
      this.onOpenUrl(direct, '');
    } else {
      const engine = this.store.getState()?.searchEngine || 'bing';
      this.close();
      this.onOpenUrl(buildSearchUrl(text, engine), `${ENGINE_LABELS[engine] || '搜索'}: ${text}`);
    }
  }

  async _refreshSuggestions(rawInput) {
    const seq = ++this._querySeq;
    const { items, missingPermissions } = await queryOmniboxSuggestions(rawInput, this.store.getState(), {
      onOpenUrl: (url, title) => this.onOpenUrl(url, title),
      onJumpPage: (wsId, pageId) => this.onJumpPage(wsId, pageId)
    });

    if (seq !== this._querySeq) return;

    this.items = items;
    this.selectedIndex = 0;
    if (this.footHintEl) {
      this.footHintEl.textContent = missingPermissions
        ? '提示：请在扩展管理页重新加载以启用浏览器书签/历史权限'
        : '实时联想容器页面、Chrome 书签与浏览历史';
    }
    this._renderList();
  }

  _renderList() {
    this.listEl.innerHTML = '';
    if (this.items.length === 0) {
      this.listEl.innerHTML = '<div class="omnibox-empty">输入网址或任意关键词（自动联想浏览器书签、历史与搜索引擎）</div>';
      return;
    }

    this.items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = `omnibox-item ${idx === this.selectedIndex ? 'selected' : ''}`;
      row.innerHTML = `
        <span class="omnibox-icon">${icon(item.iconName, 14)}</span>
        <div class="omnibox-text">
          <div class="omnibox-title">${escapeHtml(item.title)}</div>
          <div class="omnibox-sub">${escapeHtml(item.subtitle)}</div>
        </div>
        <span class="omnibox-badge">${escapeHtml(item.badge)}</span>
      `;
      row.addEventListener('mouseenter', () => {
        this.selectedIndex = idx;
        this._highlightSelected();
      });
      row.addEventListener('click', () => this._execute(item));
      this.listEl.appendChild(row);
    });
  }

  _highlightSelected() {
    const rows = this.listEl.querySelectorAll('.omnibox-item');
    rows.forEach((r, i) => r.classList.toggle('selected', i === this.selectedIndex));
    rows[this.selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }

  _execute(item) {
    this.close();
    item.run();
  }
}
