// PaneBox 后台 Service Worker：统一管理纯净独立窗口、主浏览器双向切换、跨窗口吸入与 DNR 规则

import { STORAGE_KEY, WORKSPACE_ENTRY, DNR_RULESET_ID, MSG } from '../shared/constants.js';
import { absorbPagesIntoState } from '../shared/state-schema.js';
import { isAbsorbableUrl } from '../shared/url-utils.js';

function getWorkspaceUrl() {
  return chrome.runtime.getURL(WORKSPACE_ENTRY);
}

/**
 * 打开或聚焦唯一 PaneBox 容器
 * mode='app'：最大化独立纯净窗口（彻底隐藏地址栏、书签栏、扩展栏，完整保留 Windows 底部任务栏）
 * mode='tab'：普通标签页模式
 */
async function openOrFocusWorkspace(activate = true, mode = 'app') {
  const wsUrl = getWorkspaceUrl();
  const existingTabs = await chrome.tabs.query({ url: `${wsUrl}*` });

  if (existingTabs.length > 0) {
    const target = existingTabs[0];
    if (mode === 'app') {
      try {
        const win = await chrome.windows.get(target.windowId);
        if (win.type !== 'popup') {
          return await detachToAppWindow(target.id);
        }
      } catch {
        // 忽略窗口查询失败，走常规聚焦
      }
    }
    if (activate) {
      await chrome.tabs.update(target.id, { active: true });
      await chrome.windows.update(target.windowId, { focused: true });
    }
    return target;
  }

  if (mode === 'app') {
    const win = await chrome.windows.create({
      url: wsUrl,
      type: 'popup',
      focused: activate
    });
    if (win?.id) {
      await chrome.windows.update(win.id, { state: 'maximized', focused: activate }).catch(() => {});
    }
    return win.tabs?.[0] || null;
  }

  return await chrome.tabs.create({ url: wsUrl, active: activate });
}

/**
 * 将处于普通标签页中的 PaneBox 无缝升级为无地址栏/书签栏的纯净独立窗口
 */
async function detachToAppWindow(sourceTabId = null) {
  const wsUrl = getWorkspaceUrl();
  const win = await chrome.windows.create({
    url: wsUrl,
    type: 'popup',
    focused: true
  });
  if (win?.id) {
    await chrome.windows.update(win.id, { state: 'maximized', focused: true }).catch(() => {});
  }

  if (sourceTabId) {
    try {
      await chrome.tabs.remove(sourceTabId);
    } catch {
      // 忽略已关闭标签
    }
  }
  return win.tabs?.[0] || null;
}

/**
 * 一键切回普通主浏览器窗口（方便在纯净容器与普通浏览器标签之间双向秒切）
 */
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

/**
 * 统一吸入逻辑：复用 shared/state-schema 纯函数，避免多份实现漂移
 */
async function handleAbsorbTabs(items, options = {}) {
  const { workspaceId = null, closeTabIds = [], openAfter = true, autoSplit = false } = options;
  const selfPrefix = chrome.runtime.getURL('');
  const validItems = (items || []).filter((item) => isAbsorbableUrl(item?.url, selfPrefix));

  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const { state, addedCount, workspaceId: targetWsId } = absorbPagesIntoState(
    stored[STORAGE_KEY],
    validItems,
    { workspaceId, autoSplit }
  );

  if (addedCount > 0) {
    await chrome.storage.local.set({ [STORAGE_KEY]: state });
  }

  let wsTab = null;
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

  return { addedCount, workspaceId: targetWsId };
}

// 右键菜单注册
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'panebox-absorb-page',
      title: '吸入当前页面到 PaneBox 纯净容器',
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
      { openAfter: true, autoSplit: true }
    );
  }
});

// 全局快捷键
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

// 消息路由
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
        default:
          sendResponse({ ok: false, error: 'Unknown message type' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || String(err) });
    }
  })();
  return true;
});
