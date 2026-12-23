// 共享常量与唯一配置定义（Background、Workspace、Popup 共用）

export const STORAGE_KEY = 'panebox_state_v1';
export const SCHEMA_VERSION = 2;
export const WORKSPACE_ENTRY = 'src/workspace/workspace.html';
export const DNR_RULESET_ID = 'unblock_frames';

export const REFRESH_PRESETS = Object.freeze([0, 30, 60, 300, 900]); // 关 / 30s / 1m / 5m / 15m
export const ALIVE_LIMIT_PRESETS = Object.freeze([4, 6, 8, 12, 0]); // 0 表示不限制

export const DEFAULT_SETTINGS = Object.freeze({
  theme: 'light',
  autoHideBar: false,
  maxAlivePages: 6, // LRU 默认同时保活 6 个重型看板页，超出自动休眠最久未用页
  idleSleepMinutes: 0 // 0 表示仅按 LRU 数量上限触发，可设 15 / 30 分钟
});

export const WORKSPACE_ICONS = Object.freeze([
  '📊', '📝', '📈', '🗂️', '⚡', '🔍', '🧩', '🚀'
]);

export const MSG = Object.freeze({
  OPEN_WORKSPACE: 'OPEN_WORKSPACE',
  DETACH_TO_APP_WINDOW: 'DETACH_TO_APP_WINDOW',
  FOCUS_MAIN_BROWSER: 'FOCUS_MAIN_BROWSER',
  ABSORB_TABS: 'ABSORB_TABS',
  TOGGLE_UNBLOCK_RULES: 'TOGGLE_UNBLOCK_RULES',
  GET_UNBLOCK_STATUS: 'GET_UNBLOCK_STATUS',
  GET_WINDOW_INFO: 'GET_WINDOW_INFO'
});
