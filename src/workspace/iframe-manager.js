// 高性能零刷新 iframe 投影与极限低负载内存治理引擎（v2.1）
// 1. 固定舞台投影 + 单 ResizeObserver + rAF 读写分离批处理（Zero Layout Thrashing）
// 2. 彻底 GC 销毁：休眠/关闭重型 BI iframe 前先置 about:blank 强制卸载 ECharts/Canvas 渲染内存再移除 DOM
// 3. 双保险内存治理：LRU 活跃上限 + 闲置超时自动休眠 + Page Visibility 感知定时刷新

import { collectPanes, findPane } from '../shared/layout-tree.js';
import { escapeHtml, getHostname, cleanPageTitle } from '../shared/url-utils.js';

export class IframeManager {
  constructor({ stageHostEl, layoutRootEl, iframeStageEl, getState, onLifecycleChange }) {
    this.stageHostEl = stageHostEl;
    this.layoutRootEl = layoutRootEl;
    this.iframeStageEl = iframeStageEl;
    this.getState = getState || (() => null);
    this.onLifecycleChange = onLifecycleChange || (() => {});

    // poolKey -> { wrap, iframe, veil, pageId, url, liveUrl, liveTitle, lastActiveAt, lastRect, loading, settledAt, veilTimer }
    this.pool = new Map();
    this.sleepingIds = new Set();
    this.loadingIds = new Set();
    this.activeKeys = new Map(); // poolKey -> { paneId, page }
    this.refreshTimers = new Map();
    this.pendingUnloadClicks = new Map(); // pageId -> { clickedTitle, fromUrl, ts }
    this.userInteractions = new Map(); // pageId -> { clickedTitle, fromUrl, ts }
    this.splitCooldownUntil = new Map(); // pageId -> timestamp
    this.dirtyPageIds = new Set(); // 子页执行过保存操作，切回父看板时自动刷新一次以呈现最新内容
    this.unsavedEditIds = new Set(); // 包含未保存编辑内容（如 SQL 编辑器输入）的页面，豁免一切自动休眠与 LRU 淘汰
    this.editorPageIds = new Set(); // 当前处于 SQL/卡片/ETL 编辑器状态的页面，LRU 淘汰时优先保护不误休眠
    this._rafId = null;

    this._bindObservers();
    this._startIdleReaper();
  }

  _bindObservers() {
    // 仅使用单个 ResizeObserver 观察主舞台（避免与 window.resize 重复触发测量）
    this._ro = new ResizeObserver(() => this.scheduleSyncRects());
    this._ro.observe(this.stageHostEl);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        const now = Date.now();
        for (const [pageId, meta] of this.refreshTimers.entries()) {
          if (meta.missedWhileHidden || now - meta.lastRefreshAt >= meta.sec * 1000) {
            meta.missedWhileHidden = false;
            meta.lastRefreshAt = now;
            this.reloadPage(pageId);
          }
        }
      }
    });
  }

  /**
   * 彻底卸载 iframe：先导航到 about:blank 强制销毁子文档与 Canvas/ECharts 堆内存，再移除 DOM
   */
  _teardownEntry(entry) {
    if (entry.veilTimer) clearTimeout(entry.veilTimer);
    try {
      entry.wrap.classList.add('hidden-keepalive');
      entry.iframe.src = 'about:blank';
    } catch {
      // 忽略
    }
    setTimeout(() => {
      try {
        entry.wrap.remove();
      } catch {
        // 忽略
      }
    }, 45);
  }

  _setEntryLoading(entry, isLoading, pageTitle = '', pageUrl = '') {
    entry.loading = isLoading;
    if (entry.veilTimer) {
      clearTimeout(entry.veilTimer);
      entry.veilTimer = null;
    }
    if (!entry.veil) return;

    if (isLoading) {
      if (pageTitle || pageUrl) {
        const titleEl = entry.veil.querySelector('.pane-loading-title');
        const hostEl = entry.veil.querySelector('.pane-loading-host');
        if (titleEl) titleEl.textContent = cleanPageTitle(pageTitle, getHostname(pageUrl || entry.url));
        if (hostEl) hostEl.textContent = getHostname(pageUrl || entry.url);
      }
      entry.veil.classList.remove('done');
      // 兜底：最多展示 7 秒，同时清理 loading 态避免长轮询页面导致顶栏加载图标永久旋转消耗 CPU
      entry.veilTimer = setTimeout(() => {
        entry.loading = false;
        entry.veil?.classList.add('done');
        const stillLoading = Array.from(this.pool.values()).some((e) => e.pageId === entry.pageId && e.loading);
        if (!stillLoading && this.loadingIds.delete(entry.pageId)) {
          this.onLifecycleChange();
        }
      }, 7000);
    } else {
      entry.veil.classList.add('done');
    }
  }

  markFrameReady(pageId) {
    let changed = false;
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        if (!entry.settledAt) entry.settledAt = Date.now();
        if (entry.loading) {
          this._setEntryLoading(entry, false);
          changed = true;
        }
      }
    }
    if (changed) {
      const stillLoading = Array.from(this.pool.values()).some((e) => e.pageId === pageId && e.loading);
      if (!stillLoading) {
        this.loadingIds.delete(pageId);
        this.onLifecycleChange();
      }
    }
  }

  _startIdleReaper() {
    this._idleTimer = setInterval(() => {
      const state = this.getState();
      const minutes = Number(state?.idleSleepMinutes) || 0;
      if (minutes <= 0) return;

      const cutoff = Date.now() - minutes * 60 * 1000;
      let reaped = 0;

      for (const [poolKey, entry] of Array.from(this.pool.entries())) {
        if (this.activeKeys.has(poolKey)) continue;
        if (entry.lastActiveAt > cutoff) continue;
        if (this.unsavedEditIds.has(entry.pageId)) continue;
        const page = this._findPage(state, entry.pageId);
        if (page && (page.pinned || page.refreshSec > 0)) continue;

        this._teardownEntry(entry);
        this.pool.delete(poolKey);
        this.sleepingIds.add(entry.pageId);
        this.loadingIds.delete(entry.pageId);
        reaped += 1;
      }

      if (reaped > 0) {
        this.syncRefreshTimers(state);
        this.onLifecycleChange();
      }
    }, 60 * 1000);
  }

  isSleeping(pageId) { return this.sleepingIds.has(pageId); }
  isLoading(pageId) { return this.loadingIds.has(pageId); }

  isAlive(pageId) {
    if (this.sleepingIds.has(pageId)) return false;
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) return true;
    }
    return false;
  }

  getVisiblePageIds() {
    const ids = new Set();
    for (const info of this.activeKeys.values()) ids.add(info.page.id);
    return ids;
  }

  getStats(state) {
    const aliveUnique = new Set();
    for (const entry of this.pool.values()) aliveUnique.add(entry.pageId);
    let totalPages = 0;
    let tempPages = 0;
    for (const ws of state?.workspaces || []) {
      totalPages += ws.pages.length;
      tempPages += ws.pages.filter((p) => p.isTemp && !p.pinned).length;
    }
    const heapBytes = performance?.memory?.usedJSHeapSize || 0;
    return {
      aliveCount: aliveUnique.size,
      sleepingCount: Math.max(0, totalPages - aliveUnique.size),
      totalPages,
      tempPages,
      shellHeapMb: heapBytes > 0 ? (heapBytes / (1024 * 1024)).toFixed(1) : null
    };
  }

  wakePage(pageId) { this.sleepingIds.delete(pageId); }

  _clearRefreshTimer(pageId) {
    const meta = this.refreshTimers.get(pageId);
    if (meta) {
      clearInterval(meta.timerId);
      this.refreshTimers.delete(pageId);
    }
  }

  sleepPage(pageId) {
    this.sleepingIds.add(pageId);
    this.loadingIds.delete(pageId);
    this.unsavedEditIds.delete(pageId);
    this.editorPageIds.delete(pageId);
    this._clearRefreshTimer(pageId);
    for (const [key, entry] of Array.from(this.pool.entries())) {
      if (entry.pageId === pageId) {
        this._teardownEntry(entry);
        this.pool.delete(key);
      }
    }
  }

  markEditorMode(pageId, isEditor = true) {
    if (!pageId) return;
    const prev = this.editorPageIds.has(pageId);
    if (isEditor) this.editorPageIds.add(pageId);
    else this.editorPageIds.delete(pageId);
    if (prev !== isEditor) this.onLifecycleChange();
  }

  isEditorPage(pageId) {
    return Boolean(pageId && this.editorPageIds.has(pageId));
  }

  markUnsavedEdit(pageId, hasUnsaved = true) {
    if (!pageId) return;
    const prev = this.unsavedEditIds.has(pageId);
    if (hasUnsaved) {
      this.unsavedEditIds.add(pageId);
    } else {
      this.unsavedEditIds.delete(pageId);
      this.sendFrameCommand(pageId, { type: 'RESET_UNSAVED_FLAG' });
    }
    if (prev !== hasUnsaved) this.onLifecycleChange();
  }

  hasUnsavedEdit(pageId) {
    return Boolean(pageId && this.unsavedEditIds.has(pageId));
  }

  getUnsavedEditIds() {
    return new Set(this.unsavedEditIds);
  }

  markPageDirty(pageId) {
    if (pageId) this.dirtyPageIds.add(pageId);
  }

  consumePageDirty(pageId) {
    if (!pageId || !this.dirtyPageIds.has(pageId)) return false;
    this.dirtyPageIds.delete(pageId);
    return true;
  }

  disposePage(pageId) {
    this.sleepingIds.delete(pageId);
    this.loadingIds.delete(pageId);
    this.pendingUnloadClicks.delete(pageId);
    this.userInteractions.delete(pageId);
    this.splitCooldownUntil.delete(pageId);
    this.dirtyPageIds.delete(pageId);
    this.unsavedEditIds.delete(pageId);
    this.editorPageIds.delete(pageId);
    this._clearRefreshTimer(pageId);
    for (const [key, entry] of Array.from(this.pool.entries())) {
      if (entry.pageId === pageId) {
        this._teardownEntry(entry);
        this.pool.delete(key);
      }
    }
  }

  sleepAllBackground(state) {
    const visiblePageIds = this.getVisiblePageIds();
    let slept = 0;
    let protectedCount = 0;
    for (const [key, entry] of Array.from(this.pool.entries())) {
      if (visiblePageIds.has(entry.pageId)) continue;
      if (this.unsavedEditIds.has(entry.pageId)) {
        protectedCount += 1;
        continue;
      }
      const pageMeta = this._findPage(state, entry.pageId);
      if (pageMeta?.pinned) continue;
      this._teardownEntry(entry);
      this.pool.delete(key);
      this.sleepingIds.add(entry.pageId);
      this.loadingIds.delete(entry.pageId);
      slept += 1;
    }
    this.syncRefreshTimers(state);
    this.onLifecycleChange();
    return { slept, protectedCount };
  }

  reloadPage(pageId) {
    let hit = false;
    this.unsavedEditIds.delete(pageId);
    this.editorPageIds.delete(pageId);
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        hit = true;
        entry.liveUrl = entry.url;
        entry.ownUrlLandedAt = 0;
        this._setEntryLoading(entry, true, entry.liveTitle, entry.url);
        this.loadingIds.add(pageId);
        entry.iframe.src = entry.url;
      }
    }
    if (hit) this.onLifecycleChange();
  }

  /**
   * 匹配消息来源的面板 iframe：
   * - allowNested = false（默认）：仅严格匹配直接挂载在舞台上的顶层面板 iframe（防内嵌子组件/客服挂件误触发路由拆分）
   * - allowNested = true：仅用于用户主动点击外链 OPEN_CHILD 时，向上查找归属的父看板
   */
  findSourceByWindow(win, { allowNested = false } = {}) {
    if (!win) return null;
    const chain = [win];
    if (allowNested) {
      let cur = win;
      for (let depth = 0; depth < 4 && cur && cur !== window; depth += 1) {
        try {
          if (!cur.parent || cur.parent === cur) break;
          cur = cur.parent;
          chain.push(cur);
        } catch {
          break;
        }
      }
    }

    for (const candidate of chain) {
      for (const [poolKey, entry] of this.pool.entries()) {
        try {
          if (entry.iframe.contentWindow === candidate) {
            const activeInfo = this.activeKeys.get(poolKey);
            return { poolKey, pageId: entry.pageId, paneId: activeInfo?.paneId || null, entry };
          }
        } catch {
          // 忽略
        }
      }
    }
    return null;
  }

  recordUserInteraction(pageId, meta = {}) {
    this.userInteractions.set(pageId, {
      clickedTitle: meta.clickedTitle || '',
      fromUrl: meta.fromUrl || '',
      ts: Date.now()
    });
  }

  getRecentInteraction(pageId, maxAgeMs = 15000) {
    const rec = this.userInteractions.get(pageId);
    if (!rec) return null;
    if (Date.now() - rec.ts > maxAgeMs) {
      this.userInteractions.delete(pageId);
      return null;
    }
    return rec;
  }

  clearInteraction(pageId) {
    this.userInteractions.delete(pageId);
    this.pendingUnloadClicks.delete(pageId);
  }

  markSplitCooldown(pageId, ms = 2500) {
    this.splitCooldownUntil.set(pageId, Date.now() + ms);
  }

  isInSplitCooldown(pageId) {
    const until = this.splitCooldownUntil.get(pageId) || 0;
    return Date.now() < until;
  }

  markLandedOnOwnUrl(pageId) {
    const now = Date.now();
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId && !entry.ownUrlLandedAt) {
        entry.ownUrlLandedAt = now;
      }
    }
  }

  hasLandedOnOwnUrl(pageId, minStableMs = 800) {
    const now = Date.now();
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId && entry.ownUrlLandedAt && now - entry.ownUrlLandedAt >= minStableMs) {
        return true;
      }
    }
    return false;
  }

  syncEntryCanonicalUrl(pageId, canonicalUrl) {
    if (!canonicalUrl) return;
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        entry.url = canonicalUrl;
        entry.liveUrl = canonicalUrl;
      }
    }
  }

  recordUnloadClick(pageId, meta) {
    this.pendingUnloadClicks.set(pageId, { ...meta, ts: Date.now() });
    this.recordUserInteraction(pageId, meta);
  }

  consumeRecentUnloadClick(pageId) {
    const rec = this.pendingUnloadClicks.get(pageId);
    this.pendingUnloadClicks.delete(pageId);
    if (!rec || Date.now() - rec.ts > 15000) return null;
    return rec;
  }

  updateLiveNav(pageId, liveUrl, liveTitle = '') {
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        if (liveUrl) entry.liveUrl = liveUrl;
        if (liveTitle) entry.liveTitle = liveTitle;
      }
    }
  }

  getLiveNav(pageId) {
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        return { url: entry.liveUrl || entry.url, title: entry.liveTitle || '' };
      }
    }
    return null;
  }

  sendFrameCommand(pageId, payload) {
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        try {
          entry.iframe.contentWindow?.postMessage({ __panebox: 'PANEBOX_FRAME_BRIDGE_V2', ...payload }, '*');
        } catch {
          // 忽略
        }
      }
    }
  }

  broadcastConfig(autoSplitSpaNav) {
    for (const entry of this.pool.values()) {
      try {
        entry.iframe.contentWindow?.postMessage({
          __panebox: 'PANEBOX_FRAME_BRIDGE_V2',
          type: 'SYNC_CONFIG',
          autoSplitSpaNav: Boolean(autoSplitSpaNav)
        }, '*');
      } catch {
        // 忽略
      }
    }
  }

  /**
   * 停留在起始首页时隐藏全部舞台 iframe，0 挂载零抢占带宽
   */
  hideAllForStartPage() {
    this.activeKeys = new Map();
    for (const entry of this.pool.values()) {
      entry.wrap.classList.add('hidden-keepalive');
      entry.lastRect = null;
    }
  }

  /**
   * 首页停留时可选低优先级预热 1 个目标页面（挂载在隐藏保活层，点开时 0ms 秒出）
   */
  prewarmPage(page) {
    if (!page || this.sleepingIds.has(page.id)) return;
    if (this.pool.has(page.id)) return;
    const entry = this._createPoolEntry(page.id, page, Date.now());
    entry.wrap.classList.add('hidden-keepalive');
  }

  _createPoolEntry(poolKey, page, now) {
    const wrap = document.createElement('div');
    wrap.className = 'pane-iframe-wrap';
    wrap.dataset.poolKey = poolKey;

    const iframe = document.createElement('iframe');
    iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; autoplay; camera; microphone');
    iframe.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');

    const veil = document.createElement('div');
    veil.className = 'pane-loading-veil';
    veil.innerHTML = `
      <div class="pane-loading-bar"></div>
      <div class="pane-loading-card">
        <span class="pane-loading-spinner"></span>
        <div class="pane-loading-meta">
          <div class="pane-loading-title">${escapeHtml(cleanPageTitle(page.title, getHostname(page.url)))}</div>
          <div class="pane-loading-host">${escapeHtml(getHostname(page.url))}</div>
        </div>
      </div>
    `;

    const entry = {
      wrap,
      iframe,
      veil,
      pageId: page.id,
      url: page.url,
      liveUrl: page.url,
      liveTitle: page.title || '',
      lastActiveAt: now,
      lastRect: null,
      loading: true,
      settledAt: 0,
      ownUrlLandedAt: 0,
      veilTimer: null
    };

    this.loadingIds.add(page.id);
    this._setEntryLoading(entry, true, page.title, page.url);

    iframe.addEventListener('load', () => {
      if (!entry.settledAt) entry.settledAt = Date.now();
      this._setEntryLoading(entry, false);
      try {
        iframe.contentWindow?.postMessage({
          __panebox: 'PANEBOX_FRAME_BRIDGE_V2',
          type: 'SYNC_CONFIG',
          autoSplitSpaNav: Boolean(this.getState()?.autoSplitSpaNav)
        }, '*');
      } catch {
        // 忽略
      }
      const stillLoading = Array.from(this.pool.values()).some((e) => e.pageId === page.id && e.loading);
      if (!stillLoading) {
        this.loadingIds.delete(page.id);
        this.onLifecycleChange();
      }
    });

    iframe.src = page.url;
    wrap.append(iframe, veil);
    this.iframeStageEl.appendChild(wrap);
    this.pool.set(poolKey, entry);
    return entry;
  }

  syncStage(state, activeWorkspace, maximizedPaneId = null) {
    if (!state || !activeWorkspace) return;

    const now = Date.now();
    const panes = maximizedPaneId
      ? [findPane(activeWorkspace.layout, maximizedPaneId)].filter(Boolean)
      : collectPanes(activeWorkspace.layout);

    const usedPrimary = new Set();
    const nextActiveKeys = new Map();
    const visibleSlots = [];

    for (const pane of panes) {
      if (!pane.pageId) continue;
      const page = activeWorkspace.pages.find((p) => p.id === pane.pageId);
      if (!page || this.sleepingIds.has(page.id)) continue;

      const poolKey = usedPrimary.has(page.id) ? `${page.id}::${pane.id}` : page.id;
      usedPrimary.add(page.id);
      nextActiveKeys.set(poolKey, { paneId: pane.id, page });
      visibleSlots.push({ poolKey, paneId: pane.id, page });
    }

    for (const { poolKey, page } of visibleSlots) {
      const existing = this.pool.get(poolKey);
      if (!existing) {
        this._createPoolEntry(poolKey, page, now);
      } else {
        existing.lastActiveAt = now;
        if (existing.url !== page.url) {
          existing.url = page.url;
          existing.liveUrl = page.url;
          existing.settledAt = 0;
          existing.ownUrlLandedAt = 0;
          this._setEntryLoading(existing, true, page.title, page.url);
          this.loadingIds.add(page.id);
          existing.iframe.src = page.url;
        }
      }
    }

    for (const [poolKey, entry] of Array.from(this.pool.entries())) {
      const pageMeta = this._findPage(state, entry.pageId);
      const isReplica = poolKey.includes('::');

      if (!pageMeta || this.sleepingIds.has(entry.pageId) || (isReplica && !nextActiveKeys.has(poolKey))) {
        this._teardownEntry(entry);
        this.pool.delete(poolKey);
        this.loadingIds.delete(entry.pageId);
        continue;
      }

      const visible = nextActiveKeys.has(poolKey);
      entry.wrap.classList.toggle('hidden-keepalive', !visible);
      if (!visible) entry.lastRect = null;
    }

    this.activeKeys = nextActiveKeys;
    this._enforceMemoryLimit(state);
    this.syncRefreshTimers(state);
    this.scheduleSyncRects();
  }

  _enforceMemoryLimit(state) {
    const limit = Number(state.maxAlivePages) || 0;
    if (limit <= 0) return;

    const aliveEntries = Array.from(this.pool.entries());
    if (aliveEntries.length <= limit) return;

    const candidates = aliveEntries
      .filter(([poolKey, entry]) => {
        if (this.activeKeys.has(poolKey)) return false;
        if (this.unsavedEditIds.has(entry.pageId) || this.editorPageIds.has(entry.pageId)) return false;
        const page = this._findPage(state, entry.pageId);
        if (!page) return true;
        if (page.pinned || page.refreshSec > 0) return false;
        return true;
      })
      .sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);

    let excess = aliveEntries.length - limit;
    let evicted = 0;
    for (const [poolKey, entry] of candidates) {
      if (excess <= 0) break;
      this._teardownEntry(entry);
      this.pool.delete(poolKey);
      this.sleepingIds.add(entry.pageId);
      this.loadingIds.delete(entry.pageId);
      excess -= 1;
      evicted += 1;
    }

    if (evicted > 0) this.onLifecycleChange();
  }

  scheduleSyncRects() {
    if (this._rafId !== null) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = null;
      this._flushSyncRects();
    });
  }

  _flushSyncRects() {
    if (this.activeKeys.size === 0) return;

    const hostRect = this.stageHostEl.getBoundingClientRect();
    const updates = [];

    for (const [poolKey, info] of this.activeKeys.entries()) {
      const entry = this.pool.get(poolKey);
      if (!entry) continue;
      const slotEl = this.layoutRootEl.querySelector(`.pane-viewport[data-pane-id="${info.paneId}"]`);
      if (!slotEl) continue;

      const r = slotEl.getBoundingClientRect();
      const left = Math.round(r.left - hostRect.left);
      const top = Math.round(r.top - hostRect.top);
      const width = Math.max(0, Math.round(r.width));
      const height = Math.max(0, Math.round(r.height));

      const prev = entry.lastRect;
      if (!prev || prev.left !== left || prev.top !== top || prev.width !== width || prev.height !== height) {
        updates.push({ entry, left, top, width, height });
      }
    }

    for (const { entry, left, top, width, height } of updates) {
      entry.wrap.style.transform = `translate3d(${left}px, ${top}px, 0)`;
      entry.wrap.style.width = `${width}px`;
      entry.wrap.style.height = `${height}px`;
      entry.lastRect = { left, top, width, height };
    }
  }

  syncRefreshTimers(state) {
    const desired = new Map();
    for (const ws of state?.workspaces || []) {
      for (const p of ws.pages) {
        if (p.refreshSec > 0 && !this.sleepingIds.has(p.id)) {
          desired.set(p.id, p.refreshSec);
        }
      }
    }

    for (const [pageId, meta] of this.refreshTimers.entries()) {
      if (desired.get(pageId) !== meta.sec) {
        clearInterval(meta.timerId);
        this.refreshTimers.delete(pageId);
      }
    }

    for (const [pageId, sec] of desired.entries()) {
      if (!this.refreshTimers.has(pageId)) {
        const meta = { sec, lastRefreshAt: Date.now(), missedWhileHidden: false, timerId: null };
        meta.timerId = setInterval(() => {
          if (document.visibilityState !== 'visible') {
            meta.missedWhileHidden = true;
            return;
          }
          meta.lastRefreshAt = Date.now();
          this.reloadPage(pageId);
        }, sec * 1000);
        this.refreshTimers.set(pageId, meta);
      }
    }
  }

  _findPage(state, pageId) {
    for (const ws of state?.workspaces || []) {
      const p = ws.pages.find((item) => item.id === pageId);
      if (p) return p;
    }
    return null;
  }
}
