// PaneBox v2.0 后台 Service Worker：
// 1. 唯一容器窗口管理 + 扩展屏坐标持久化记忆 + 启动自动恢复
// 2. 容器内 BI/飞书衍生链接自动拦截收编（webNavigation + tabs 兜底，不跳回主屏、不退全屏）
// 3. 可选主屏域名自动传送规则 + 跨窗口标签吸入 + DNR 子帧解锁

import {
  STORAGE_KEY,
  WINDOW_BOUNDS_KEY,
  WORKSPACE_ENTRY,
  DNR_RULESET_ID,
  MSG
} from '../shared/constants.js';
import {
  migrateAndSanitizeState,
  absorbPagesIntoState,
  matchesAutoCatchDomain
} from '../shared/state-schema.js';
import { findPane } from '../shared/layout-tree.js';
import { isAbsorbableUrl, isDownloadUrl } from '../shared/url-utils.js';

// 等待 window.open('') 异步赋值真实 URL 的待拦截标签表
const pendingInterceptedTabs = new Map(); // tabId -> { createdAt }
// 正在拦截处理中的标签互斥锁，杜绝 webNavigation + tabs.onCreated 并发竞态重复吸入
const interceptingTabIds = new Set();
// 避免拦截用户主动点「外链打开」的 URL（3 秒豁免期）
const bypassExternalUrls = new Map(); // url -> expireAt
// 串行化 storage 状态写入队列，防止并发读改写互相覆盖
let stateWriteChain = Promise.resolve();

function enqueueStateTask(fn) {
  const next = stateWriteChain.then(fn, fn);
  stateWriteChain = next.catch(() => {});
  return next;
}

function getWorkspaceUrl() {
  return chrome.runtime.getURL(WORKSPACE_ENTRY);
}

async function getWorkspaceTab() {
  const wsUrl = getWorkspaceUrl();
  const tabs = await chrome.tabs.query({ url: `${wsUrl}*` });
  return tabs[0] || null;
}

async function readState() {
  const res = await chrome.storage.local.get(STORAGE_KEY);
  return migrateAndSanitizeState(res[STORAGE_KEY]);
}

async function saveWindowBoundsFromId(windowId) {
  if (!windowId) return;
  try {
    const win = await chrome.windows.get(windowId);
    if (win.type !== 'popup') return;
    const bounds = {
      left: win.left,
      top: win.top,
      width: win.width,
      height: win.height,
      state: win.state === 'fullscreen' ? 'maximized' : win.state
    };
    await chrome.storage.local.set({ [WINDOW_BOUNDS_KEY]: bounds });
  } catch {
    // 忽略窗口已关闭异常
  }
}

async function createAppWindowAtSavedBounds(activate = true) {
  const wsUrl = getWorkspaceUrl();
  const stored = await chrome.storage.local.get(WINDOW_BOUNDS_KEY);
  const saved = stored[WINDOW_BOUNDS_KEY];

  const createOpts = {
    url: wsUrl,
    type: 'popup',
    focused: activate
  };

  // 如果记忆了扩展屏或上次位置，先定位到该显示器再最大化
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
    createOpts.left = Math.round(saved.left);
    createOpts.top = Math.round(saved.top);
    if (Number.isFinite(saved.width) && saved.width >= 480) createOpts.width = Math.round(saved.width);
    if (Number.isFinite(saved.height) && saved.height >= 360) createOpts.height = Math.round(saved.height);
  }

  let win;
  try {
    win = await chrome.windows.create(createOpts);
  } catch {
    // 若外接扩展屏已拔掉导致坐标越界，安全回退到主屏创建
    win = await chrome.windows.create({ url: wsUrl, type: 'popup', focused: activate });
  }

  if (win?.id && (!saved || saved.state === 'maximized')) {
    await chrome.windows.update(win.id, { state: 'maximized', focused: activate }).catch(() => {});
  }
  return win?.tabs?.[0] || null;
}

/**
 * 打开或聚焦唯一 PaneBox 容器
 */
async function openOrFocusWorkspace(activate = true, mode = 'app') {
  const existing = await getWorkspaceTab();

  if (existing) {
    if (mode === 'app') {
      try {
        const win = await chrome.windows.get(existing.windowId);
        if (win.type !== 'popup') {
          return await detachToAppWindow(existing.id);
        }
      } catch {
        // 忽略窗口查询失败
      }
    }
    if (activate) {
      await chrome.tabs.update(existing.id, { active: true });
      await chrome.windows.update(existing.windowId, { focused: true });
    }
    return existing;
  }

  if (mode === 'app') {
    return await createAppWindowAtSavedBounds(activate);
  }

  return await chrome.tabs.create({ url: getWorkspaceUrl(), active: activate });
}

async function detachToAppWindow(sourceTabId = null) {
  const tab = await createAppWindowAtSavedBounds(true);
  if (sourceTabId) {
    try {
      await chrome.tabs.remove(sourceTabId);
    } catch {
      // 忽略
    }
  }
  return tab;
}

async function focusMainBrowserWindow() {
  const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
  if (windows.length > 0) {
    const target = windows.find((w) => w.state !== 'minimized') || windows[0];
    await chrome.windows.update(target.id, { focused: true });
    return { ok: true, windowId: target.id };
  }
  const created = await chrome.windows.create({ type: 'normal', focused: true });
  return { ok: true, windowId: created.id };
}

function isBypassedUrl(url) {
  const now = Date.now();
  for (const [k, exp] of bypassExternalUrls.entries()) {
    if (exp < now) bypassExternalUrls.delete(k);
  }
  return bypassExternalUrls.has(url);
}

/**
 * 统一吸入逻辑：支持父子衍生归拢、URL 自动去重、关闭原标签并保持容器焦点
 */
async function handleAbsorbTabs(items, options = {}) {
  return enqueueStateTask(async () => {
    const {
      workspaceId = null,
      closeTabIds = [],
      openAfter = true,
      autoSplit = false,
      parentPageId = null,
      isTemp = false
    } = options;

    const selfPrefix = chrome.runtime.getURL('');
    const validItems = (items || []).filter((item) => isAbsorbableUrl(item?.url, selfPrefix));

    const currentState = await readState();
    const result = absorbPagesIntoState(currentState, validItems, {
      workspaceId,
      autoSplit,
      parentPageId,
      isTemp
    });

    if (result.addedCount > 0) {
      await chrome.storage.local.set({ [STORAGE_KEY]: result.state });
    }

    let wsTab = await getWorkspaceTab();
    if (openAfter) {
      wsTab = await openOrFocusWorkspace(true, 'app');
    }

    if (closeTabIds.length > 0) {
      const safeClose = closeTabIds.filter((id) => !wsTab || id !== wsTab.id);
      if (safeClose.length > 0) {
        try {
          await chrome.tabs.remove(safeClose);
        } catch {
          // 忽略已关闭标签
        }
      }
    }

    return {
      addedCount: result.addedCount,
      deduplicated: result.deduplicated,
      workspaceId: result.workspaceId
    };
  });
}

/**
 * 拦截并收编从容器内 BI/飞书点出的衍生链接（带 tabId 幂等互斥锁，挂到当前激活页下）
 */
async function interceptChildTab(tabId, url, title = '', favIconUrl = '') {
  const selfPrefix = chrome.runtime.getURL('');
  if (!isAbsorbableUrl(url, selfPrefix) || isBypassedUrl(url) || isDownloadUrl(url)) return;
  if (interceptingTabIds.has(tabId)) return;
  interceptingTabIds.add(tabId);

  try {
    const state = await readState();
    if (!state.interceptChildLinks) return;

    const activeWs = state.workspaces.find((w) => w.id === state.activeWorkspaceId) || state.workspaces[0];
    const activePane = activeWs ? (findPane(activeWs.layout, activeWs.activePaneId) || findPane(activeWs.layout, null)) : null;
    const parentPageId = activePane?.pageId || null;

    await handleAbsorbTabs(
      [{ title: title || url, url, favIconUrl }],
      {
        workspaceId: activeWs?.id || null,
        closeTabIds: [tabId],
        openAfter: true,
        autoSplit: state.childOpenMode === 'split',
        parentPageId,
        isTemp: true
      }
    );
  } finally {
    setTimeout(() => interceptingTabIds.delete(tabId), 2000);
  }
}

// 1. 监听容器内部 iframe 触发的 target="_blank" / window.open
chrome.webNavigation.onCreatedNavigationTarget.addListener(async (details) => {
  const wsTab = await getWorkspaceTab();
  if (!wsTab || details.sourceTabId !== wsTab.id) return;

  const selfPrefix = chrome.runtime.getURL('');
  if (isAbsorbableUrl(details.url, selfPrefix)) {
    await interceptChildTab(details.tabId, details.url);
  } else {
    // 针对 window.open('') 先建空白页再跳转的 BI 系统，登记待捕获
    pendingInterceptedTabs.set(details.tabId, { createdAt: Date.now() });
  }
});

// 2. tabs.onCreated 兜底捕获 openerTabId === wsTab.id
chrome.tabs.onCreated.addListener(async (tab) => {
  const wsTab = await getWorkspaceTab();
  if (!wsTab || tab.id === wsTab.id) return;
  if (tab.openerTabId === wsTab.id) {
    const candidateUrl = tab.pendingUrl || tab.url || '';
    const selfPrefix = chrome.runtime.getURL('');
    if (isAbsorbableUrl(candidateUrl, selfPrefix)) {
      await interceptChildTab(tab.id, candidateUrl, tab.title, tab.favIconUrl);
    } else {
      pendingInterceptedTabs.set(tab.id, { createdAt: Date.now() });
    }
  }
});

// 3. tabs.onUpdated：完成延迟 URL 拦截 + 主屏域名自动传送规则
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;
  if (!url) return;
  const selfPrefix = chrome.runtime.getURL('');
  if (!isAbsorbableUrl(url, selfPrefix)) return;

  // 清理过期登记
  const now = Date.now();
  for (const [id, meta] of pendingInterceptedTabs.entries()) {
    if (now - meta.createdAt > 12000) pendingInterceptedTabs.delete(id);
  }

  // 情况 A：命中容器内衍生子页延迟跳转
  if (pendingInterceptedTabs.has(tabId)) {
    pendingInterceptedTabs.delete(tabId);
    await interceptChildTab(tabId, url, tab.title, tab.favIconUrl);
    return;
  }

  // 情况 B：命中主屏「域名自动传送」规则（仅在容器已开启时生效，避免意外弹窗打扰）
  if (changeInfo.url && !isBypassedUrl(url)) {
    const wsTab = await getWorkspaceTab();
    if (!wsTab || tabId === wsTab.id) return;
    const state = await readState();
    if (matchesAutoCatchDomain(url, state.autoCatchDomains)) {
      await handleAbsorbTabs(
        [{ title: tab.title || url, url, favIconUrl: tab.favIconUrl }],
        { closeTabIds: [tabId], openAfter: true, autoSplit: false, isTemp: false }
      );
    }
  }
});

// 4. 记忆容器窗口位置（包括外接扩展屏坐标）
chrome.windows.onBoundsChanged?.addListener(async (win) => {
  const wsTab = await getWorkspaceTab();
  if (wsTab && wsTab.windowId === win.id) {
    await saveWindowBoundsFromId(win.id);
  }
});

// 5. Chrome 启动时按用户配置自动恢复容器
chrome.runtime.onStartup.addListener(async () => {
  const state = await readState();
  if (state.autoLaunchOnStartup) {
    await openOrFocusWorkspace(false, 'app');
  }
});

// 6. 右键菜单与快捷键
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'panebox-absorb-page',
      title: '吸入当前页面到 PaneBox 容器',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: 'panebox-absorb-link',
      title: '在 PaneBox 容器中分屏打开此链接',
      contexts: ['link']
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'panebox-absorb-page' && tab) {
    await handleAbsorbTabs(
      [{ title: tab.title, url: tab.url, favIconUrl: tab.favIconUrl }],
      { closeTabIds: [tab.id], openAfter: true, autoSplit: false }
    );
  } else if (info.menuItemId === 'panebox-absorb-link' && info.linkUrl) {
    await handleAbsorbTabs(
      [{ title: info.selectionText || info.linkUrl, url: info.linkUrl }],
      { openAfter: true, autoSplit: true, isTemp: true }
    );
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'open-workspace') {
    await openOrFocusWorkspace(true, 'app');
  } else if (command === 'absorb-current-tab') {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const selfPrefix = chrome.runtime.getURL('');
    if (activeTab && isAbsorbableUrl(activeTab.url, selfPrefix)) {
      await handleAbsorbTabs(
        [{ title: activeTab.title, url: activeTab.url, favIconUrl: activeTab.favIconUrl }],
        { closeTabIds: [activeTab.id], openAfter: true }
      );
    } else {
      await openOrFocusWorkspace(true, 'app');
    }
  }
});

// 7. 消息总线
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  (async () => {
    try {
      switch (message?.type) {
        case MSG.OPEN_WORKSPACE: {
          const tab = await openOrFocusWorkspace(true, message.mode || 'app');
          sendResponse({ ok: true, tabId: tab?.id || null });
          break;
        }
        case MSG.DETACH_TO_APP_WINDOW: {
          const tab = await detachToAppWindow(sender?.tab?.id || null);
          sendResponse({ ok: true, tabId: tab?.id || null });
          break;
        }
        case MSG.FOCUS_MAIN_BROWSER: {
          const res = await focusMainBrowserWindow();
          sendResponse(res);
          break;
        }
        case MSG.SAVE_WINDOW_BOUNDS: {
          await saveWindowBoundsFromId(sender?.tab?.windowId);
          sendResponse({ ok: true });
          break;
        }
        case MSG.GET_WINDOW_INFO: {
          const winId = sender?.tab?.windowId;
          if (!winId) {
            sendResponse({ ok: true, windowType: 'unknown' });
            break;
          }
          const win = await chrome.windows.get(winId);
          sendResponse({ ok: true, windowType: win.type, state: win.state });
          break;
        }
        case MSG.ABSORB_TABS: {
          const result = await handleAbsorbTabs(message.items || [], message.options || {});
          sendResponse({ ok: true, ...result });
          break;
        }
        case 'OPEN_EXTERNAL_BYPASS': {
          if (message.url) {
            bypassExternalUrls.set(message.url, Date.now() + 4000);
            await chrome.tabs.create({ url: message.url, active: true });
          }
          sendResponse({ ok: true });
          break;
        }
        case MSG.TOGGLE_UNBLOCK_RULES: {
          const enable = Boolean(message.enabled);
          await chrome.declarativeNetRequest.updateEnabledRulesets(
            enable ? { enableRulesetIds: [DNR_RULESET_ID] } : { disableRulesetIds: [DNR_RULESET_ID] }
          );
          sendResponse({ ok: true, enabled: enable });
          break;
        }
        case MSG.GET_UNBLOCK_STATUS: {
          const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
          sendResponse({ ok: true, enabled: enabled.includes(DNR_RULESET_ID) });
          break;
        }
        case 'SEARCH_BROWSER_DATA': {
          const q = String(message.query || '').trim();
          const hasBookmarks = Boolean(chrome.bookmarks);
          const hasHistory = Boolean(chrome.history);
          const bookmarks = [];
          const histories = [];

          if (hasBookmarks) {
            try {
              const tree = await new Promise((resolve) => chrome.bookmarks.getTree((r) => resolve(r || [])));
              const walk = (nodes) => {
                for (const n of nodes || []) {
                  if (n.url) bookmarks.push({ title: n.title || '', url: n.url });
                  if (n.children) walk(n.children);
                }
              };
              walk(tree);
            } catch {
              // 忽略
            }
          }

          if (hasHistory) {
            try {
              const found = await new Promise((resolve) => chrome.history.search({
                text: q,
                maxResults: q ? 30 : 20,
                startTime: 0
              }, (r) => resolve(r || [])));
              for (const h of found) {
                if (h.url) histories.push({ title: h.title || '', url: h.url, lastVisitTime: h.lastVisitTime || 0 });
              }
            } catch {
              // 忽略
            }
          }

          sendResponse({ ok: true, hasBookmarks, hasHistory, bookmarks, histories });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
