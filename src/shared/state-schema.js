// 状态模型创建、版本迁移与严格清洗（防止脏数据或旧版配置导致异常）

import { DEFAULT_SETTINGS, SCHEMA_VERSION } from './constants.js';
import {
  uid,
  createEmptyPane,
  collectPanes,
  sanitizeLayout,
  findPane,
  findEmptyPane,
  assignPageToPane,
  splitPane
} from './layout-tree.js';
import { normalizeUrl, getHostname } from './url-utils.js';

export function createWorkspace(name, icon = '📊') {
  const pane = createEmptyPane(null);
  return {
    id: uid('ws'),
    name: String(name || '未命名容器').trim().slice(0, 24),
    icon: icon || '📊',
    pages: [],
    activePaneId: pane.id,
    layout: pane
  };
}

export function createDefaultState() {
  const wsBi = createWorkspace('BI 看板', '📊');
  const wsDoc = createWorkspace('飞书文档', '📝');

  return {
    schemaVersion: SCHEMA_VERSION,
    ...DEFAULT_SETTINGS,
    activeWorkspaceId: wsBi.id,
    workspaces: [wsBi, wsDoc]
  };
}

/**
 * 清洗并迁移任意持久化或用户导入的状态对象
 */
export function migrateAndSanitizeState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.workspaces) || raw.workspaces.length === 0) {
    return createDefaultState();
  }

  const workspaces = [];
  for (const wsRaw of raw.workspaces) {
    if (!wsRaw || typeof wsRaw !== 'object') continue;
    const wsId = typeof wsRaw.id === 'string' && wsRaw.id ? wsRaw.id : uid('ws');
    const name = String(wsRaw.name || '未命名容器').trim().slice(0, 24) || '未命名容器';
    const icon = typeof wsRaw.icon === 'string' && wsRaw.icon ? wsRaw.icon : '📊';

    const pages = [];
    const seenUrls = new Set();
    const validPageIds = new Set();

    if (Array.isArray(wsRaw.pages)) {
      for (const pRaw of wsRaw.pages) {
        if (!pRaw || typeof pRaw !== 'object') continue;
        const url = normalizeUrl(pRaw.url);
        if (!url || seenUrls.has(url)) continue;
        seenUrls.add(url);

        const id = typeof pRaw.id === 'string' && pRaw.id ? pRaw.id : uid('pg');
        validPageIds.add(id);
        pages.push({
          id,
          title: String(pRaw.title || getHostname(url)).trim().slice(0, 80) || getHostname(url),
          url,
          favIconUrl: typeof pRaw.favIconUrl === 'string' ? pRaw.favIconUrl : '',
          refreshSec: Math.max(0, Number(pRaw.refreshSec) || 0),
          pinned: Boolean(pRaw.pinned),
          createdAt: Number(pRaw.createdAt) || Date.now()
        });
      }
    }

    const layout = sanitizeLayout(wsRaw.layout, validPageIds);
    const panes = collectPanes(layout);
    const activePaneId = panes.some((p) => p.id === wsRaw.activePaneId)
      ? wsRaw.activePaneId
      : panes[0].id;

    workspaces.push({ id: wsId, name, icon, pages, activePaneId, layout });
  }

  if (workspaces.length === 0) {
    return createDefaultState();
  }

  const activeWorkspaceId = workspaces.some((w) => w.id === raw.activeWorkspaceId)
    ? raw.activeWorkspaceId
    : workspaces[0].id;

  const maxAliveRaw = Number(raw.maxAlivePages);
  const maxAlivePages = Number.isFinite(maxAliveRaw) && maxAliveRaw >= 0
    ? maxAliveRaw
    : DEFAULT_SETTINGS.maxAlivePages;

  return {
    schemaVersion: SCHEMA_VERSION,
    theme: raw.theme === 'dark' ? 'dark' : 'light',
    autoHideBar: Boolean(raw.autoHideBar),
    maxAlivePages,
    idleSleepMinutes: Math.max(0, Number(raw.idleSleepMinutes) || 0),
    activeWorkspaceId,
    workspaces
  };
}

/**
 * 纯函数：把一批外部网页吸入到状态中的指定容器（Background 与 Workspace 共用同一套逻辑！）
 */
export function absorbPagesIntoState(currentState, items, options = {}) {
  const { workspaceId = null, autoSplit = false } = options;
  const state = migrateAndSanitizeState(currentState);

  const targetWs = state.workspaces.find((w) => w.id === workspaceId)
    || state.workspaces.find((w) => w.id === state.activeWorkspaceId)
    || state.workspaces[0];

  const addedOrMatched = [];
  for (const item of items || []) {
    const url = normalizeUrl(item?.url);
    if (!url) continue;

    let page = targetWs.pages.find((p) => p.url === url);
    if (!page) {
      page = {
        id: uid('pg'),
        title: String(item.title || getHostname(url)).trim().slice(0, 80) || getHostname(url),
        url,
        favIconUrl: typeof item.favIconUrl === 'string' ? item.favIconUrl : '',
        refreshSec: 0,
        pinned: false,
        createdAt: Date.now()
      };
      targetWs.pages.push(page);
    }
    addedOrMatched.push(page);
  }

  if (addedOrMatched.length > 0) {
    state.activeWorkspaceId = targetWs.id;
    const firstPage = addedOrMatched[0];
    const emptyPane = findEmptyPane(targetWs.layout);
    const activePane = findPane(targetWs.layout, targetWs.activePaneId) || findPane(targetWs.layout, null);

    if (emptyPane) {
      targetWs.layout = assignPageToPane(targetWs.layout, emptyPane.id, firstPage.id);
      targetWs.activePaneId = emptyPane.id;
    } else if (autoSplit && activePane && activePane.pageId) {
      const res = splitPane(targetWs.layout, activePane.id, 'right', firstPage.id);
      targetWs.layout = res.layout;
      targetWs.activePaneId = res.newPaneId || activePane.id;
    } else if (activePane) {
      targetWs.layout = assignPageToPane(targetWs.layout, activePane.id, firstPage.id);
      targetWs.activePaneId = activePane.id;
    }
  }

  return {
    state,
    addedCount: addedOrMatched.length,
    workspaceId: targetWs.id,
    firstPageId: addedOrMatched[0]?.id || null
  };
}
