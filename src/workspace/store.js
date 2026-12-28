// 单一事实来源状态管理器：防抖持久化 + 跨入口 storage.onChanged 实时同步（防回环）

import { STORAGE_KEY } from '../shared/constants.js';
import { migrateAndSanitizeState } from '../shared/state-schema.js';

export class WorkspaceStore {
  constructor() {
    this.state = null;
    this.listeners = new Set();
    this._saveTimer = null;
    this._isLocalWriting = false;
    this._pendingFlush = false;
  }

  async init() {
    const stored = await chrome.storage.local.get(STORAGE_KEY);
    const raw = stored[STORAGE_KEY];
    this.state = migrateAndSanitizeState(raw);

    // 若初始化清洗合并了历史重复页面或补齐了新字段，立刻回写干净状态到存储层
    const rawPageCnt = Array.isArray(raw?.workspaces)
      ? raw.workspaces.reduce((acc, w) => acc + (Array.isArray(w?.pages) ? w.pages.length : 0), 0)
      : 0;
    const cleanPageCnt = this.state.workspaces.reduce((acc, w) => acc + w.pages.length, 0);
    if (!raw || raw.schemaVersion !== this.state.schemaVersion || rawPageCnt !== cleanPageCnt) {
      this._scheduleSave();
    }

    // 监听来自 Popup / 快捷键 / 右键菜单的外部状态变更
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORAGE_KEY]) return;
      if (this._isLocalWriting) return;
      this.state = migrateAndSanitizeState(changes[STORAGE_KEY].newValue);
      this._emit('external');
    });

    // 页面卸载前强制落盘防抖中的变更
    window.addEventListener('pagehide', () => this.flush());
    return this.state;
  }

  getState() {
    return this.state;
  }

  getActiveWorkspace() {
    if (!this.state?.workspaces?.length) return null;
    return this.state.workspaces.find((w) => w.id === this.state.activeWorkspaceId)
      || this.state.workspaces[0];
  }

  findPageById(pageId) {
    for (const ws of this.state.workspaces) {
      const p = ws.pages.find((item) => item.id === pageId);
      if (p) return { page: p, workspace: ws };
    }
    return null;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * 变更状态并安排防抖落盘
   * @param {(draft: object) => void} mutator
   * @param {{ immediate?: boolean, reason?: string }} options
   */
  update(mutator, options = {}) {
    mutator(this.state);
    this._emit(options.reason || 'local');
    if (options.immediate) {
      this.flush();
    } else {
      this._scheduleSave();
    }
  }

  /**
   * 用导入的外部配置整体替换并校验清洗
   */
  replaceState(rawState) {
    this.state = migrateAndSanitizeState(rawState);
    this._emit('import');
    this.flush();
  }

  _scheduleSave() {
    this._pendingFlush = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), 160);
  }

  async flush() {
    clearTimeout(this._saveTimer);
    this._saveTimer = null;
    if (!this.state) return;
    this._pendingFlush = false;
    this._isLocalWriting = true;
    try {
      await chrome.storage.local.set({ [STORAGE_KEY]: this.state });
    } finally {
      // 延迟一微任务释放锁，防止同 tick 的 storage.onChanged 触发回环
      setTimeout(() => {
        this._isLocalWriting = false;
      }, 30);
    }
  }

  _emit(reason) {
    for (const fn of this.listeners) {
      fn(this.state, reason);
    }
  }
}
