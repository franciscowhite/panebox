// 高性能零刷新 iframe 投影与内存治理引擎
// 核心特性：
// 1. 固定舞台投影：iframe 永不因分屏/切换容器而移动 DOM 节点，100% 保留 BI 筛选器与滚动位置
// 2. rAF 读写分离批处理：杜绝拖动分割线时的强制同步重排（Zero Layout Thrashing），60fps 丝滑
// 3. LRU 自动内存回收：超出 maxAlivePages 上限时自动休眠最久未用且未钉住的后台看板，防止内存爆炸
// 4. Page Visibility 感知定时刷新：窗口切后台暂停刷新，切回前台自动补刷

import { collectPanes, findPane } from '../shared/layout-tree.js';

export class IframeManager {
  constructor({ stageHostEl, layoutRootEl, iframeStageEl, onLifecycleChange }) {
    this.stageHostEl = stageHostEl;
    this.layoutRootEl = layoutRootEl;
    this.iframeStageEl = iframeStageEl;
    this.onLifecycleChange = onLifecycleChange || (() => {});

    // poolKey -> { wrap, iframe, pageId, url, lastActiveAt, lastRect, loading }
    this.pool = new Map();
    this.sleepingIds = new Set();
    this.loadingIds = new Set();
    this.activeKeys = new Map(); // poolKey -> { paneId, page }

    // 定时刷新：pageId -> { sec, timerId, lastRefreshAt, missedWhileHidden }
    this.refreshTimers = new Map();

    // rAF 几何同步合并器
    this._rafId = null;

    this._bindObservers();
  }

  _bindObservers() {
    this._ro = new ResizeObserver(() => this.scheduleSyncRects());
    this._ro.observe(this.stageHostEl);
    window.addEventListener('resize', () => this.scheduleSyncRects());

    // 页面可见性感知：隐藏时暂停刷 BI，回到前台补刷到期页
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

  isSleeping(pageId) {
    return this.sleepingIds.has(pageId);
  }

  isLoading(pageId) {
    return this.loadingIds.has(pageId);
  }

  isAlive(pageId) {
    if (this.sleepingIds.has(pageId)) return false;
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) return true;
    }
    return false;
  }

  getStats(state) {
    const aliveUnique = new Set();
    for (const entry of this.pool.values()) {
      aliveUnique.add(entry.pageId);
    }
    let totalPages = 0;
    for (const ws of state?.workspaces || []) {
      totalPages += ws.pages.length;
    }
    return {
      aliveCount: aliveUnique.size,
      sleepingCount: this.sleepingIds.size,
      totalPages
    };
  }

  wakePage(pageId) {
    this.sleepingIds.delete(pageId);
  }

  sleepPage(pageId) {
    this.sleepingIds.add(pageId);
    this.loadingIds.delete(pageId);
    for (const [key, entry] of this.pool.entries()) {
      if (entry.pageId === pageId) {
        entry.wrap.remove();
        this.pool.delete(key);
      }
    }
  }

  /**
   * 一键休眠所有当前不可见（后台）的未钉住页面，瞬间释放数 GB 内存
   */
  sleepAllBackground(state) {
    const visiblePageIds = new Set();
    for (const info of this.activeKeys.values()) {
      visiblePageIds.add(info.page.id);
    }

    let slept = 0;
    for (const [key, entry] of Array.from(this.pool.entries())) {
      if (visiblePageIds.has(entry.pageId)) continue;
      const pageMeta = this._findPage(state, entry.pageId);
      if (pageMeta?.pinned) continue;
      entry.wrap.remove();
      this.pool.delete(key);
      this.sleepingIds.add(entry.pageId);
      this.loadingIds.delete(entry.pageId);
      slept += 1;
    }
    this.syncRefreshTimers(state);
    this.onLifecycleChange();
    return slept;
  }

  reloadPage(pageId) {
    let hit = false;
    for (const entry of this.pool.values()) {
      if (entry.pageId === pageId) {
        hit = true;
        entry.loading = true;
        this.loadingIds.add(pageId);
        entry.iframe.src = entry.url;
      }
    }
    if (hit) this.onLifecycleChange();
  }

  /**
   * 同步舞台与当前激活工作区的可见窗格，并执行 LRU 内存回收
   */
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

    // 创建或更新可见 iframe
    for (const { poolKey, page } of visibleSlots) {
      const existing = this.pool.get(poolKey);
      if (!existing) {
        const wrap = document.createElement('div');
        wrap.className = 'pane-iframe-wrap';
        wrap.dataset.poolKey = poolKey;

        const iframe = document.createElement('iframe');
        iframe.setAttribute('allow', 'clipboard-read; clipboard-write; fullscreen; autoplay; camera; microphone');
        iframe.setAttribute('referrerpolicy', 'no-referrer-when-downgrade');

        const entry = {
          wrap,
          iframe,
          pageId: page.id,
          url: page.url,
          lastActiveAt: now,
          lastRect: null,
          loading: true
        };

        this.loadingIds.add(page.id);
        iframe.addEventListener('load', () => {
          entry.loading = false;
          // 仅当同一 pageId 无其他仍在加载的副本时移除加载态
          const stillLoading = Array.from(this.pool.values()).some((e) => e.pageId === page.id && e.loading);
          if (!stillLoading) {
            this.loadingIds.delete(page.id);
            this.onLifecycleChange();
          }
        });

        iframe.src = page.url;
        wrap.appendChild(iframe);
        this.iframeStageEl.appendChild(wrap);
        this.pool.set(poolKey, entry);
      } else {
        existing.lastActiveAt = now;
        if (existing.url !== page.url) {
          existing.url = page.url;
          existing.loading = true;
          this.loadingIds.add(page.id);
          existing.iframe.src = page.url;
        }
      }
    }

    // 清理已删除或休眠的 iframe，更新可见性类
    for (const [poolKey, entry] of Array.from(this.pool.entries())) {
      const pageMeta = this._findPage(state, entry.pageId);
      const isReplica = poolKey.includes('::');

      if (!pageMeta || this.sleepingIds.has(entry.pageId) || (isReplica && !nextActiveKeys.has(poolKey))) {
        entry.wrap.remove();
        this.pool.delete(poolKey);
        this.loadingIds.delete(entry.pageId);
        continue;
      }

      const visible = nextActiveKeys.has(poolKey);
      entry.wrap.classList.toggle('hidden-keepalive', !visible);
      if (!visible) {
        entry.lastRect = null;
      }
    }

    this.activeKeys = nextActiveKeys;

    // 执行 LRU 内存上限保护
    this._enforceMemoryLimit(state);
    this.syncRefreshTimers(state);
    this.scheduleSyncRects();
  }

  /**
   * LRU 自动休眠：保证后台重型 BI 看板不超过 maxAlivePages 上限
   */
  _enforceMemoryLimit(state) {
    const limit = Number(state.maxAlivePages) || 0;
    if (limit <= 0) return;

    const aliveEntries = Array.from(this.pool.entries());
    if (aliveEntries.length <= limit) return;

    // 筛选可安全回收的候选：当前不在屏 + 非副本 + 未钉住 + 未开启定时刷新
    const candidates = aliveEntries
      .filter(([poolKey, entry]) => {
        if (this.activeKeys.has(poolKey)) return false;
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
      entry.wrap.remove();
      this.pool.delete(poolKey);
      this.sleepingIds.add(entry.pageId);
      this.loadingIds.delete(entry.pageId);
      excess -= 1;
      evicted += 1;
    }

    if (evicted > 0) {
      this.onLifecycleChange();
    }
  }

  /**
   * rAF 合并调度几何同步（避免一帧内多次测量）
   */
  scheduleSyncRects() {
    if (this._rafId !== null) return;
    this._rafId = requestAnimationFrame(() => {
      this._rafId = null;
      this._flushSyncRects();
    });
  }

  /**
   * 读写分离批处理：先批量读，再统一写，彻底消除强制同步回流
   */
  _flushSyncRects() {
    if (this.activeKeys.size === 0) return;

    // Phase 1: 纯读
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

    // Phase 2: 纯写（GPU 合成层位移，丝滑无抖动）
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
