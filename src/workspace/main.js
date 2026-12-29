// PaneBox v2.1 工作台主协调器
// 工程特性：
// - 首帧 0 IPC 阻塞启动（先渲染首帧，后台异步拉取窗口形态与归档巡检）
// - 布局拓扑签名缓存（切页不重建分屏 DOM 树，切页 < 1ms）
// - 5 通道全自动源头拦截（含跨资源普通 <a href> 零刷新拆分 + beforeunload 整页跳转兜底）
// - Omnibox 万能地址搜索栏（网址 + 书签 + 历史 + 搜索引擎）
// - 高容量瑞士极简顶栏（左区下拉空间 + 82%+ 标签宽敞区 + 右区 4 高频图标与收纳菜单）

import {
  MSG,
  REFRESH_PRESETS,
  WORKSPACE_ICONS,
  TOOLBAR_ACTION_DEFS,
  DEFAULT_TOOLBAR_ACTIONS,
  MAX_ARCHIVED_PAGES
} from '../shared/constants.js';
import { icon } from '../shared/icons.js';
import {
  normalizeUrl,
  isAbsorbableUrl,
  getHostname,
  formatRefreshLabel,
  escapeHtml,
  extractResourceIdentity,
  extractStrongUniqueId,
  isAuthUrl,
  isDownloadUrl,
  isGenericPageTitle,
  cleanPageTitle,
  buildSearchUrl
} from '../shared/url-utils.js';
import {
  uid,
  findPane,
  collectPanes,
  splitPane,
  closePane,
  updateSplitRatio,
  assignPageToPane,
  clearPageFromLayout
} from '../shared/layout-tree.js';
import {
  createWorkspace,
  dedupKey,
  absorbPagesIntoState,
  archiveTempPages,
  archiveWorkspaceAsSnapshot,
  restoreSnapshotToWorkspace
} from '../shared/state-schema.js';
import { WorkspaceStore } from './store.js';
import { IframeManager } from './iframe-manager.js';
import { attachPaneDropZone } from './drop-zone.js';
import { CommandPalette } from './command-palette.js';
import { SmartOmnibox } from './omnibox.js';
import { StartPageView } from './start-page.js';

const $ = (id) => document.getElementById(id);

const appEl = $('app');
const wsDropdownBtnEl = $('btn-ws-dropdown');
const wsDropdownEl = $('ws-dropdown');
const pageStripEl = $('page-strip');
const layoutRootEl = $('layout-root');
const stageHostEl = $('stage-host');
const iframeStageEl = $('iframe-stage');
const ctxMenuEl = $('ctx-menu');
const moreDropdownEl = $('more-dropdown');
const childrenPopoverEl = $('children-popover');
const toolbarCustomEl = $('toolbar-custom-actions');
const startPageEl = $('start-page');

const store = new WorkspaceStore();
const iframeManager = new IframeManager({
  stageHostEl,
  layoutRootEl,
  iframeStageEl,
  getState: () => store.getState(),
  onLifecycleChange: () => {
    renderPageStrip();
    renderRightToolbar();
    renderMoreButtonBadge();
    refreshSettingsMetrics();
    startPage?.render();
  }
});

let maximizedPaneId = null;
let editingWorkspaceId = null;
let currentWindowType = 'normal';
let activeArchiveTab = 'snapshots';
let lastLayoutSignature = '';
let toastTimer = null;
let cachedBrowserTabs = [];
let palette = null;
let omnibox = null;
let startPage = null;
let isStartPageVisible = false;
let prewarmTimer = null;
let activeChildrenPopoverRootId = null;

function hasOpenFloatingMenu() {
  return !ctxMenuEl.classList.contains('hidden')
    || !moreDropdownEl.classList.contains('hidden')
    || !wsDropdownEl.classList.contains('hidden')
    || !childrenPopoverEl.classList.contains('hidden')
    || Boolean(omnibox?.isOpen);
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

function closeFloatingMenus() {
  ctxMenuEl.classList.add('hidden');
  moreDropdownEl.classList.add('hidden');
  wsDropdownEl.classList.add('hidden');
  childrenPopoverEl.classList.add('hidden');
  activeChildrenPopoverRootId = null;
  omnibox?.close();
  appEl.classList.remove('bar-pinned-open');
}

function formatSleepBackgroundToast({ slept, protectedCount }) {
  if (slept > 0 && protectedCount > 0) {
    return `已休眠 ${slept} 个后台页（自动保护 ${protectedCount} 个未保存编辑页）`;
  }
  if (slept > 0) return `已休眠 ${slept} 个后台页面并释放内存`;
  if (protectedCount > 0) return `已跳过 ${protectedCount} 个未保存编辑页，暂无其他可休眠页面`;
  return '暂无可休眠的后台页面';
}

function formatShortTime(ts) {
  const d = new Date(ts || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function hydrateStaticIcons() {
  $('btn-omnibox').innerHTML = icon('plus', 15);
  $('btn-nav-home').innerHTML = icon('refresh-cw', 14);
  $('omnibox-search-icon').innerHTML = icon('search', 15);
  $('palette-search-icon').innerHTML = icon('search', 16);

  document.querySelectorAll('.modal-close.icon-tool-btn').forEach((btn) => {
    btn.innerHTML = icon('x', 15);
  });
}

function enterStartPage() {
  isStartPageVisible = true;
  clearTimeout(prewarmTimer);
  iframeManager.hideAllForStartPage();
  startPage?.show();
  renderRightToolbar();
  renderPageStrip();
  refreshNavDriftUI();
}

function leaveStartPage() {
  if (!isStartPageVisible) return;
  isStartPageVisible = false;
  clearTimeout(prewarmTimer);
  startPage?.hide();
  lastLayoutSignature = '';
  renderAll('full');
}

function scheduleStartPagePrewarm() {
  clearTimeout(prewarmTimer);
  const state = store.getState();
  if (!isStartPageVisible || !state?.startPagePrewarm) return;

  prewarmTimer = setTimeout(() => {
    if (!isStartPageVisible) return;
    const ws = store.getActiveWorkspace();
    if (!ws) return;
    const activePane = findPane(ws.layout, ws.activePaneId) || collectPanes(ws.layout)[0];
    const targetPage = activePane?.pageId ? ws.pages.find((p) => p.id === activePane.pageId) : ws.pages[0];
    if (targetPage) iframeManager.prewarmPage(targetPage);
  }, 1500);
}

/**
 * 声明式工具栏动作解析（顶栏右侧自定义按钮 + 右侧更多收纳菜单共用，零重复）
 */
function getToolbarActionDescriptor(actionId) {
  const state = store.getState();
  const ws = store.getActiveWorkspace();
  const tempCnt = ws ? ws.pages.filter((p) => p.isTemp && !p.pinned).length : 0;
  const isFs = Boolean(document.fullscreenElement);

  switch (actionId) {
    case 'home':
      return {
        id: 'home',
        iconName: 'house',
        label: isStartPageVisible ? '返回工作台页面' : '起始首页（零负载中枢）',
        title: isStartPageVisible ? '返回当前工作台画面' : '切换至 PaneBox 起始首页（Alt+0）',
        active: isStartPageVisible,
        onClick: () => (isStartPageVisible ? leaveStartPage() : enterStartPage())
      };
    case 'copy-url':
      return {
        id: 'copy-url',
        iconName: 'copy',
        label: '复制当前页面链接',
        title: '复制当前正在浏览页面的实时链接',
        onClick: () => {
          const activePane = ws ? (findPane(ws.layout, ws.activePaneId) || findPane(ws.layout, null)) : null;
          const page = activePane?.pageId ? ws.pages.find((p) => p.id === activePane.pageId) : null;
          if (!page || isStartPageVisible) {
            showToast('当前未打开网页');
            return;
          }
          copyPageLink(page);
        }
      };
    case 'palette':
      return {
        id: 'palette',
        iconName: 'search',
        label: '极速命令面板 (Alt+K)',
        title: '极速命令面板：搜页面、档案与外部标签（Alt+K）',
        onClick: () => palette.open()
      };
    case 'split-h':
      return {
        id: 'split-h',
        iconName: 'columns-2',
        label: '向右分裂当前窗格（左右并排）',
        title: '向右分裂当前窗格',
        onClick: () => { leaveStartPage(); splitActiveWithPage('right', null); }
      };
    case 'split-v':
      return {
        id: 'split-v',
        iconName: 'rows-2',
        label: '向下分裂当前窗格（上下并排）',
        title: '向下分裂当前窗格',
        onClick: () => { leaveStartPage(); splitActiveWithPage('bottom', null); }
      };
    case 'absorb':
      return {
        id: 'absorb',
        iconName: 'inbox',
        label: '跨窗口吸入浏览器标签页',
        title: '跨窗口吸入浏览器标签页',
        onClick: () => openAbsorbModal()
      };
    case 'clean-temp':
      return {
        id: 'clean-temp',
        iconName: 'eraser',
        label: '清理当前空间临时衍生页',
        title: tempCnt > 0 ? `清理当前空间 ${tempCnt} 个临时衍生页` : '清理当前空间临时衍生页',
        badge: tempCnt > 0 ? String(tempCnt) : '',
        dot: tempCnt > 0,
        onClick: () => cleanTemporaryPages(ws?.id)
      };
    case 'sleep-bg':
      return {
        id: 'sleep-bg',
        iconName: 'power',
        label: '休眠全部后台页面（立省内存）',
        title: '休眠全部后台页面以释放内存',
        onClick: () => showToast(formatSleepBackgroundToast(iframeManager.sleepAllBackground(store.getState())))
      };
    case 'archive':
      return {
        id: 'archive',
        iconName: 'archive',
        label: '专题封存与历史归档',
        title: '专题封存与历史归档',
        onClick: () => openArchiveModal('snapshots')
      };
    case 'auto-hide':
      return {
        id: 'auto-hide',
        iconName: state.autoHideBar ? 'panel-top-open' : 'panel-top-close',
        label: state.autoHideBar ? '固定显示顶栏 (Alt+H)' : '自动隐藏顶栏 (Alt+H)',
        title: state.autoHideBar ? '固定显示顶栏' : '自动隐藏顶栏（Alt+H）',
        active: Boolean(state.autoHideBar),
        onClick: () => toggleAutoHideBar()
      };
    case 'theme':
      return {
        id: 'theme',
        iconName: state.theme === 'dark' ? 'sun' : 'moon',
        label: state.theme === 'dark' ? '切换为瑞士浅色主题' : '切换为暗炭深色主题',
        title: state.theme === 'dark' ? '切换为浅色主题' : '切换为暗炭深色主题',
        onClick: () => store.update((d) => { d.theme = d.theme === 'dark' ? 'light' : 'dark'; }, { reason: 'tabs-only' })
      };
    case 'fullscreen':
      return {
        id: 'fullscreen',
        iconName: isFs ? 'minimize-2' : 'monitor',
        label: isFs ? '退出扩展屏全屏' : '扩展屏全屏模式',
        title: isFs ? '退出全屏' : '扩展屏全屏模式（隐藏所有浏览器栏）',
        active: isFs,
        onClick: () => toggleFullscreen()
      };
    case 'settings':
      return {
        id: 'settings',
        iconName: 'sliders-horizontal',
        label: '工作台设置与性能治理',
        title: '工作台设置、顶栏自定义与性能治理',
        onClick: () => openSettingsModal()
      };
    default:
      return null;
  }
}

function renderRightToolbar() {
  const state = store.getState();
  if (!state || !toolbarCustomEl) return;
  const pinnedIds = Array.isArray(state.toolbarActions) ? state.toolbarActions : DEFAULT_TOOLBAR_ACTIONS;

  toolbarCustomEl.innerHTML = '';
  for (const id of pinnedIds) {
    const desc = getToolbarActionDescriptor(id);
    if (!desc) continue;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `icon-tool-btn more-btn-wrap ${desc.active ? 'active' : ''}`;
    btn.title = desc.title;
    btn.setAttribute('aria-label', desc.title);
    btn.innerHTML = `${icon(desc.iconName, 15)}${desc.dot ? '<span class="more-dot"></span>' : ''}`;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      desc.onClick();
    });
    toolbarCustomEl.appendChild(btn);
  }
}

function refreshSettingsMetrics() {
  const state = store.getState();
  if (!state) return;
  const stats = iframeManager.getStats(state);
  const aliveEl = $('stat-alive');
  if (aliveEl) {
    aliveEl.textContent = String(stats.aliveCount);
    $('stat-sleep').textContent = String(stats.sleepingCount);
    $('stat-heap').textContent = stats.shellHeapMb ? `${stats.shellHeapMb} MB` : '极低';
    $('stat-temp-inline').textContent = String(stats.tempPages);
  }
}

function renderMoreButtonBadge() {
  const state = store.getState();
  const ws = store.getActiveWorkspace();
  const pinned = new Set(state?.toolbarActions || DEFAULT_TOOLBAR_ACTIONS);
  const tempCnt = ws ? ws.pages.filter((p) => p.isTemp && !p.pinned).length : 0;
  const showDot = tempCnt > 0 && !pinned.has('clean-temp');
  $('btn-more-menu').innerHTML = `${icon('more-horizontal', 15)}${showDot ? '<span class="more-dot" title="有可清理的临时衍生页"></span>' : ''}`;
}

function renderShellFlags() {
  const state = store.getState();
  document.body.dataset.theme = state.theme || 'light';
  appEl.classList.toggle('auto-hide-bar', Boolean(state.autoHideBar));

  renderRightToolbar();
  renderMoreButtonBadge();
  refreshNavDriftUI();
  refreshSettingsMetrics();
}

function refreshNavDriftUI() {
  const homeBtn = $('btn-nav-home');
  const ws = store.getActiveWorkspace();
  if (!ws || isStartPageVisible) {
    homeBtn.classList.add('hidden');
    return;
  }
  const activePane = findPane(ws.layout, ws.activePaneId) || findPane(ws.layout, null);
  const page = activePane?.pageId ? ws.pages.find((p) => p.id === activePane.pageId) : null;
  if (!page) {
    homeBtn.classList.add('hidden');
    return;
  }
  const live = iframeManager.getLiveNav(page.id);
  const drifted = live?.url && extractResourceIdentity(live.url) !== extractResourceIdentity(page.url);
  homeBtn.classList.toggle('hidden', !drifted);
}

/**
 * 渲染左上角极简下拉空间切换胶囊（仅占 ~115px，无论建多少空间绝不挤占标签区）
 */
function renderWorkspaceTrigger() {
  const activeWs = store.getActiveWorkspace();
  if (!activeWs) return;
  wsDropdownBtnEl.innerHTML = `
    ${icon(activeWs.icon || 'layout-dashboard', 13, 'ws-switcher-ico')}
    <span class="ws-switcher-name">${escapeHtml(activeWs.name)}</span>
    ${icon('chevron-down', 12, 'ws-switcher-caret')}
  `;
}

function openWorkspaceDropdown() {
  const wasOpen = !wsDropdownEl.classList.contains('hidden');
  closeFloatingMenus();
  if (wasOpen) return;

  const state = store.getState();
  const activeWs = store.getActiveWorkspace();

  wsDropdownEl.innerHTML = `
    <div class="ws-drop-head">
      <span>工作空间 (${state.workspaces.length})</span>
      <span>${state.savedSnapshots?.length || 0} 封存专题</span>
    </div>
    <div class="ws-drop-list"></div>
    <div class="ws-drop-foot">
      <button type="button" class="js-ws-new">${icon('plus', 13)} 新建空间</button>
      <button type="button" class="js-ws-archive">${icon('archive', 13)} 封存专题</button>
    </div>
  `;

  const listEl = wsDropdownEl.querySelector('.ws-drop-list');
  for (const ws of state.workspaces) {
    const row = document.createElement('div');
    row.className = `ws-drop-row ${ws.id === activeWs?.id ? 'active' : ''}`;
    row.innerHTML = `
      ${icon(ws.icon || 'layout-dashboard', 14)}
      <span class="ws-drop-name">${escapeHtml(ws.name)}</span>
      <span class="ws-drop-cnt">${ws.pages.length}</span>
      <div class="ws-drop-actions">
        <button type="button" class="pane-btn js-ws-edit" title="编辑">${icon('pencil', 12)}</button>
        ${state.workspaces.length > 1 ? `<button type="button" class="pane-btn danger js-ws-del" title="删除">${icon('trash-2', 12)}</button>` : ''}
      </div>
    `;

    row.addEventListener('click', (e) => {
      if (e.target.closest('.js-ws-edit')) {
        e.stopPropagation();
        closeFloatingMenus();
        openWorkspaceModal(ws);
        return;
      }
      if (e.target.closest('.js-ws-del')) {
        e.stopPropagation();
        closeFloatingMenus();
        deleteWorkspace(ws.id);
        return;
      }
      closeFloatingMenus();
      if (state.activeWorkspaceId !== ws.id) {
        maximizedPaneId = null;
        lastLayoutSignature = '';
        store.update((draft) => { draft.activeWorkspaceId = ws.id; });
      }
    });
    listEl.appendChild(row);
  }

  wsDropdownEl.querySelector('.js-ws-new').addEventListener('click', () => {
    closeFloatingMenus();
    openWorkspaceModal(null);
  });
  wsDropdownEl.querySelector('.js-ws-archive').addEventListener('click', () => {
    closeFloatingMenus();
    openArchiveModal('snapshots');
  });

  wsDropdownEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');
}

/**
 * 右上角精工收纳菜单（自动收纳未固定到顶栏的快捷操作，附一键自定义顶栏入口）
 */
function openMoreMenu() {
  const wasOpen = !moreDropdownEl.classList.contains('hidden');
  closeFloatingMenus();
  if (wasOpen) return;

  const state = store.getState();
  const pinnedSet = new Set(state.toolbarActions || DEFAULT_TOOLBAR_ACTIONS);
  const items = [];

  const groups = [
    ['home', 'copy-url', 'palette', 'absorb', 'split-h', 'split-v'],
    ['clean-temp', 'sleep-bg', 'archive'],
    ['auto-hide', 'theme', 'fullscreen']
  ];

  for (const group of groups) {
    let addedInGroup = 0;
    for (const id of group) {
      if (pinnedSet.has(id)) continue;
      const desc = getToolbarActionDescriptor(id);
      if (desc) {
        items.push(desc);
        addedInGroup += 1;
      }
    }
    if (addedInGroup > 0) items.push({ divider: true });
  }

  items.push({
    iconName: currentWindowType === 'popup' ? 'globe' : 'app-window',
    label: currentWindowType === 'popup' ? '切回普通主浏览器窗口' : '弹出无地址栏纯净窗口',
    onClick: async () => {
      if (currentWindowType === 'popup') {
        await chrome.runtime.sendMessage({ type: MSG.FOCUS_MAIN_BROWSER });
      } else {
        await store.flush();
        await chrome.runtime.sendMessage({ type: MSG.DETACH_TO_APP_WINDOW });
      }
    }
  });

  items.push({
    iconName: 'settings-2',
    label: '自定义顶栏右侧按钮...',
    onClick: () => openSettingsModal('toolbar')
  });

  if (!pinnedSet.has('settings')) {
    items.push(getToolbarActionDescriptor('settings'));
  }

  moreDropdownEl.innerHTML = '';
  for (const item of items) {
    if (!item) continue;
    if (item.divider) {
      const div = document.createElement('div');
      div.className = 'menu-divider';
      moreDropdownEl.appendChild(div);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = 'menu-item';
    btn.innerHTML = `${icon(item.iconName, 14)}<span>${escapeHtml(item.label)}</span>${item.badge ? `<span class="menu-badge">${escapeHtml(item.badge)}</span>` : ''}`;
    btn.addEventListener('click', () => {
      closeFloatingMenus();
      item.onClick();
    });
    moreDropdownEl.appendChild(btn);
  }

  moreDropdownEl.style.right = '8px';
  moreDropdownEl.style.top = '42px';
  moreDropdownEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');
}

/**
 * 构建工作空间内的多层血缘树索引（支持 L1 看板 -> L2 数据源 -> L3 上游数据集/ETL -> L4）
 */
function buildLineageTree(pages) {
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const childrenMap = new Map();
  const topLevelPages = [];

  for (const p of pages) {
    if (p.parentPageId && pageById.has(p.parentPageId) && p.parentPageId !== p.id) {
      if (!childrenMap.has(p.parentPageId)) childrenMap.set(p.parentPageId, []);
      childrenMap.get(p.parentPageId).push(p);
    } else {
      topLevelPages.push(p);
    }
  }

  function getDescendants(rootId) {
    const out = [];
    const visited = new Set([rootId]);
    const walk = (pid, depth) => {
      for (const child of childrenMap.get(pid) || []) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        out.push({ page: child, depth });
        walk(child.id, depth + 1);
      }
    };
    walk(rootId, 1);
    return out;
  }

  function getBreadcrumbFromRoot(targetId, rootId) {
    const chain = [];
    const visited = new Set();
    let cur = pageById.get(targetId);
    while (cur && cur.id !== rootId && !visited.has(cur.id)) {
      visited.add(cur.id);
      chain.unshift(cur);
      cur = cur.parentPageId ? pageById.get(cur.parentPageId) : null;
    }
    return chain;
  }

  function getRootId(pageId) {
    const visited = new Set();
    let cur = pageById.get(pageId);
    let lastId = pageId;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      lastId = cur.id;
      cur = cur.parentPageId && pageById.has(cur.parentPageId) ? pageById.get(cur.parentPageId) : null;
    }
    return lastId;
  }

  return { pageById, childrenMap, topLevelPages, getDescendants, getBreadcrumbFromRoot, getRootId };
}

/**
 * 渲染防裂变页面标签条（顶栏主角，82%+ 宽敞视野；支持 L1 主看板 + L2/L3 多层面包屑链路）
 */
function renderPageStrip() {
  const ws = store.getActiveWorkspace();
  pageStripEl.innerHTML = '';
  if (!ws) return;

  if (ws.pages.length === 0) {
    pageStripEl.innerHTML = '<span class="page-strip-empty">点击 + 输入网址 / 搜书签，或按 Alt+K 极速检索</span>';
    return;
  }

  const visiblePageIds = isStartPageVisible
    ? new Set()
    : new Set(collectPanes(ws.layout).map((p) => p.pageId).filter(Boolean));
  const { topLevelPages, getDescendants, getBreadcrumbFromRoot } = buildLineageTree(ws.pages);

  topLevelPages.forEach((page, index) => {
    const descendants = getDescendants(page.id);
    const activeDesc = descendants.find((d) => visiblePageIds.has(d.page.id))?.page || null;
    const isSleeping = iframeManager.isSleeping(page.id);
    const isLoading = iframeManager.isLoading(page.id) || descendants.some((d) => iframeManager.isLoading(d.page.id));
    const isLive = iframeManager.isAlive(page.id);
    const hasUnsaved = iframeManager.hasUnsavedEdit(page.id);
    const hasChildUnsaved = descendants.some((d) => iframeManager.hasUnsavedEdit(d.page.id));
    const inView = visiblePageIds.has(page.id);
    const cleanTitle = cleanPageTitle(page.title, getHostname(page.url));

    const tab = document.createElement('div');
    tab.className = [
      'page-tab',
      inView ? 'in-view' : '',
      !inView && activeDesc ? 'child-in-view' : '',
      isSleeping && !activeDesc ? 'sleeping' : '',
      page.isTemp && !page.pinned ? 'is-temp' : ''
    ].filter(Boolean).join(' ');
    tab.draggable = true;
    tab.dataset.pageId = page.id;
    tab.title = `${cleanTitle}\n${page.url}${hasUnsaved ? '\n含未保存编辑（已自动锁定防休眠）' : ''}${descendants.length ? `\n含 ${descendants.length} 个衍生子页` : ''}`;

    const firstChar = (cleanTitle || 'W').slice(0, 1).toUpperCase();
    let leadingHtml = '';
    if (isLoading) {
      leadingHtml = '<span class="page-spinner"></span>';
    } else if (page.favIconUrl) {
      leadingHtml = `<img class="page-favicon" src="${escapeHtml(page.favIconUrl)}" alt="" />`;
    } else {
      leadingHtml = `<span class="page-favicon-fallback">${escapeHtml(firstChar)}</span>`;
    }

    let statusDotHtml = '';
    if (!isLoading) {
      if (hasUnsaved) {
        statusDotHtml = '<span class="page-unsaved-dot" title="含未保存编辑，已自动锁定防休眠"></span>';
      } else if (isLive) {
        statusDotHtml = '<span class="page-live-dot" title="后台保活中"></span>';
      }
    }

    tab.innerHTML = `
      ${leadingHtml}
      ${page.pinned ? icon('pin', 11, 'page-pin-icon') : ''}
      <span class="page-tab-title">${escapeHtml(cleanTitle)}</span>
      ${descendants.length > 0 ? `<button type="button" class="child-count-btn ${hasChildUnsaved ? 'has-unsaved' : ''}" title="${hasChildUnsaved ? '含未保存编辑子页（已锁定防休眠），点击展开/收起' : `点击展开/收起 ${descendants.length} 个衍生子页`}">${icon('git-branch', 10)}<span>${descendants.length}</span></button>` : ''}
      ${statusDotHtml}
      <button type="button" class="page-tab-close" title="移除页面">${icon('x', 11)}</button>
    `;

    const img = tab.querySelector('img.page-favicon');
    if (img) {
      img.addEventListener('error', () => {
        const fb = document.createElement('span');
        fb.className = 'page-favicon-fallback';
        fb.textContent = firstChar;
        img.replaceWith(fb);
      });
    }

    const childBtn = tab.querySelector('.child-count-btn');
    if (childBtn) {
      childBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        openChildrenPopover(childBtn, ws, page, descendants, visiblePageIds);
      });
    }

    tab.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-panebox-page', page.id);
      e.dataTransfer.setData('application/x-panebox-tab-index', String(index));
      e.dataTransfer.effectAllowed = 'copyMove';
      document.body.classList.add('dragging-page');
    });
    tab.addEventListener('dragend', () => {
      document.body.classList.remove('dragging-page');
      pageStripEl.querySelectorAll('.tab-drop-target').forEach((el) => el.classList.remove('tab-drop-target'));
    });
    tab.addEventListener('dragover', (e) => {
      if (!Array.from(e.dataTransfer?.types || []).includes('application/x-panebox-tab-index')) return;
      e.preventDefault();
      tab.classList.add('tab-drop-target');
    });
    tab.addEventListener('dragleave', () => tab.classList.remove('tab-drop-target'));
    tab.addEventListener('drop', (e) => {
      tab.classList.remove('tab-drop-target');
      const fromId = e.dataTransfer.getData('application/x-panebox-page');
      if (!fromId || fromId === page.id) return;
      e.preventDefault();
      store.update((draft) => {
        const targetWs = draft.workspaces.find((w) => w.id === ws.id);
        if (!targetWs) return;
        const fromIdx = targetWs.pages.findIndex((p) => p.id === fromId);
        const toIdx = targetWs.pages.findIndex((p) => p.id === page.id);
        if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
          const [moved] = targetWs.pages.splice(fromIdx, 1);
          targetWs.pages.splice(toIdx, 0, moved);
        }
      }, { reason: 'tabs-only' });
    });

    tab.addEventListener('click', (e) => {
      if (e.target.closest('.page-tab-close')) {
        e.stopPropagation();
        deletePage(page.id);
        return;
      }
      if (e.target.closest('.child-count-btn')) return;
      // 单击顶栏标签永远保持零刷新平滑切换，不强行重置当前浏览位置
      openPageInWorkspace(ws.id, page.id);
    });

    tab.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      promptRenamePage(ws.id, page);
    });

    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        togglePageSleep(page);
      }
    });

    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openPageContextMenu(e.clientX, e.clientY, ws, page);
    });

    pageStripEl.appendChild(tab);

    // 正在查看 L2/L3 衍生子页时，在主看板右侧紧贴展示面包屑链路（点击任意中间层秒回该层，点 × 退回上一层）
    if (activeDesc) {
      const chain = getBreadcrumbFromRoot(activeDesc.id, page.id);
      chain.forEach((crumb, crumbIdx) => {
        const isCurrent = crumbIdx === chain.length - 1;
        const crumbTitle = cleanPageTitle(crumb.title, getHostname(crumb.url));
        const fallbackParentId = crumb.parentPageId || page.id;

        const childTab = document.createElement('div');
        const crumbUnsaved = iframeManager.hasUnsavedEdit(crumb.id);
        childTab.className = `active-child-tab ${isCurrent ? 'current' : 'ancestor'}`;
        childTab.draggable = true;
        childTab.title = isCurrent
          ? `L${crumbIdx + 2} 当前子页：${crumbTitle}${crumbUnsaved ? '（含未保存编辑，已防休眠）' : ''}\n${crumb.url}\n点击展开/收起血缘列表，拖到右边缘可分屏`
          : `L${crumbIdx + 2} 上一级：${crumbTitle}${crumbUnsaved ? '（含未保存编辑，已防休眠）' : ''}\n点击返回此层`;
        childTab.innerHTML = `
          ${icon(crumbIdx === 0 ? 'corner-down-right' : 'chevron-right', 12)}
          <span class="page-tab-title">${escapeHtml(crumbTitle)}</span>
          ${crumbUnsaved ? '<span class="page-unsaved-dot" title="含未保存编辑，已自动锁定防休眠"></span>' : ''}
          ${isCurrent ? `<button type="button" class="active-child-close" title="关闭并返回上一层">${icon('x', 11)}</button>` : ''}
        `;

        childTab.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('application/x-panebox-page', crumb.id);
          e.dataTransfer.effectAllowed = 'copyMove';
          document.body.classList.add('dragging-page');
        });
        childTab.addEventListener('dragend', () => document.body.classList.remove('dragging-page'));

        childTab.addEventListener('click', (e) => {
          if (e.target.closest('.active-child-close')) {
            e.stopPropagation();
            deletePage(crumb.id, fallbackParentId);
            return;
          }
          if (isCurrent) {
            e.stopPropagation();
            openChildrenPopover(childTab, ws, page, descendants, visiblePageIds);
          } else {
            openPageInWorkspace(ws.id, crumb.id);
          }
        });

        childTab.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          openPageContextMenu(e.clientX, e.clientY, ws, crumb);
        });

        pageStripEl.appendChild(childTab);
      });
    }
  });
}

function openChildrenPopover(anchorEl, ws, parentPage, descendants, visiblePageIds) {
  // 再次点击同一看板的触发按钮或当前子页胶囊时直接收起（Toggle 交互）
  const wasSameOpen = !childrenPopoverEl.classList.contains('hidden') && activeChildrenPopoverRootId === parentPage.id;
  closeFloatingMenus();
  if (wasSameOpen) return;
  activeChildrenPopoverRootId = parentPage.id;
  const rect = anchorEl.getBoundingClientRect();
  childrenPopoverEl.style.left = `${Math.max(10, Math.min(rect.left - 80, window.innerWidth - 352))}px`;

  const parentTitle = cleanPageTitle(parentPage.title, getHostname(parentPage.url));
  const parentActive = visiblePageIds.has(parentPage.id);
  const parentLive = iframeManager.isAlive(parentPage.id);

  childrenPopoverEl.innerHTML = `
    <div class="children-pop-head">
      <span>${escapeHtml(parentTitle)} 血缘链路 (${descendants.length})</span>
      <button type="button" class="text-link-btn js-open-parent">回到主看板</button>
    </div>
    <div class="children-pop-list"></div>
    <div class="children-pop-foot">
      <span class="hint-text">L1 主看板 → L2 数据源 → L3 上游/ETL</span>
      <button type="button" class="text-link-btn js-clean-children">${icon('eraser', 12)} 清理临时页</button>
    </div>
  `;

  childrenPopoverEl.querySelector('.js-open-parent').addEventListener('click', () => {
    closeFloatingMenus();
    openPageInWorkspace(ws.id, parentPage.id, null, { restoreIfDrifted: true });
  });

  childrenPopoverEl.querySelector('.js-clean-children').addEventListener('click', () => {
    closeFloatingMenus();
    const descIds = new Set(descendants.map((d) => d.page.id));
    const unsavedSet = iframeManager.getUnsavedEditIds();
    let cleaned = 0;
    let skippedUnsaved = 0;
    store.update((draft) => {
      const targetWs = draft.workspaces.find((w) => w.id === ws.id);
      if (!targetWs) return;
      const keep = [];
      for (const p of targetWs.pages) {
        if (descIds.has(p.id) && !p.pinned) {
          if (unsavedSet.has(p.id)) {
            skippedUnsaved += 1;
            keep.push(p);
            continue;
          }
          iframeManager.disposePage(p.id);
          targetWs.layout = clearPageFromLayout(targetWs.layout, p.id);
          const arcKey = dedupKey(p.url);
          draft.archivedPages = draft.archivedPages.filter((a) => dedupKey(a.url) !== arcKey);
          draft.archivedPages.unshift({
            id: uid('arc'),
            title: cleanPageTitle(p.title, getHostname(p.url)),
            url: p.url,
            favIconUrl: p.favIconUrl || '',
            workspaceName: targetWs.name,
            archivedAt: Date.now()
          });
          cleaned += 1;
        } else {
          keep.push(p);
        }
      }
      draft.archivedPages = draft.archivedPages.slice(0, MAX_ARCHIVED_PAGES);
      targetWs.pages = keep;
      const activePane = findPane(targetWs.layout, targetWs.activePaneId);
      if (activePane && !activePane.pageId) {
        iframeManager.wakePage(parentPage.id);
        targetWs.layout = assignPageToPane(targetWs.layout, activePane.id, parentPage.id);
      }
    });
    if (cleaned > 0 && skippedUnsaved > 0) {
      showToast(`已清理 ${cleaned} 个子页（跳过 ${skippedUnsaved} 个未保存编辑页）`);
    } else if (cleaned > 0) {
      showToast(`已归档清理 ${cleaned} 个衍生子页`);
    } else if (skippedUnsaved > 0) {
      showToast(`已保护 ${skippedUnsaved} 个未保存编辑页，未执行清理`);
    } else {
      showToast('没有可清理的未钉住子页');
    }
  });

  const listEl = childrenPopoverEl.querySelector('.children-pop-list');

  // 置顶 L1 主看板行，确保随时一键清晰返回原始看板
  const rootRow = document.createElement('div');
  rootRow.className = `child-row child-row-root ${parentActive ? 'active' : ''}`;
  rootRow.innerHTML = `
    ${icon('layout-dashboard', 13)}
    <div class="child-row-info">
      <div class="child-row-title" title="${escapeHtml(parentTitle)}"><span class="level-tag">主看板</span>${escapeHtml(parentTitle)}</div>
      <div class="child-row-host">${escapeHtml(getHostname(parentPage.url))}${parentLive ? ' · 运行中' : ' · 休眠'}</div>
    </div>
    <div class="child-row-actions">
      <button type="button" class="pane-btn js-root-reset" title="刷新并复位回原看板">${icon('refresh-cw', 12)}</button>
    </div>
  `;
  rootRow.addEventListener('click', (e) => {
    if (e.target.closest('button')) return;
    closeFloatingMenus();
    openPageInWorkspace(ws.id, parentPage.id);
  });
  rootRow.querySelector('.js-root-reset').addEventListener('click', (e) => {
    e.stopPropagation();
    closeFloatingMenus();
    openPageInWorkspace(ws.id, parentPage.id, null, { forceReload: true });
    showToast(`已复位主看板「${parentTitle}」`);
  });
  listEl.appendChild(rootRow);

  for (const { page: child, depth } of descendants) {
    const isActive = visiblePageIds.has(child.id);
    const isLive = iframeManager.isAlive(child.id);
    const isUnsaved = iframeManager.hasUnsavedEdit(child.id);
    const isEditor = iframeManager.isEditorPage(child.id);
    const cTitle = cleanPageTitle(child.title, getHostname(child.url));
    const indentPx = Math.min(depth - 1, 3) * 14;
    const statusText = isUnsaved
      ? ' · 编辑中（防休眠）'
      : (isEditor && isLive ? ' · 编辑器保活中' : (isLive ? ' · 运行中' : ' · 休眠'));
    const row = document.createElement('div');
    row.className = `child-row ${isActive ? 'active' : ''}`;
    row.style.paddingLeft = `${8 + indentPx}px`;
    row.innerHTML = `
      ${icon('corner-down-right', 13)}
      <div class="child-row-info">
        <div class="child-row-title" title="${escapeHtml(cTitle)}"><span class="level-tag subtle">L${depth + 1}</span>${escapeHtml(cTitle)}</div>
        <div class="child-row-host ${isUnsaved ? 'is-unsaved' : ''}">${escapeHtml(getHostname(child.url))}${statusText}</div>
      </div>
      <div class="child-row-actions">
        <button type="button" class="pane-btn js-child-split" title="在右侧分屏对照打开">${icon('columns-2', 13)}</button>
        <button type="button" class="pane-btn js-child-promote" title="提升为独立主标签">${icon('pin', 13)}</button>
        <button type="button" class="pane-btn danger js-child-del" title="移除此子页">${icon('x', 13)}</button>
      </div>
    `;

    row.addEventListener('click', (e) => {
      if (e.target.closest('button')) return;
      closeFloatingMenus();
      openPageInWorkspace(ws.id, child.id);
    });
    row.querySelector('.js-child-split').addEventListener('click', (e) => {
      e.stopPropagation();
      closeFloatingMenus();
      splitActiveWithPage('right', child.id);
    });
    row.querySelector('.js-child-promote').addEventListener('click', (e) => {
      e.stopPropagation();
      closeFloatingMenus();
      promoteChildToIndependentTab(ws.id, child.id);
    });
    row.querySelector('.js-child-del').addEventListener('click', (e) => {
      e.stopPropagation();
      closeFloatingMenus();
      deletePage(child.id, child.parentPageId || parentPage.id);
    });

    listEl.appendChild(row);
  }

  childrenPopoverEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');
}

async function copyPageLink(page) {
  if (!page) return;
  const live = iframeManager.getLiveNav(page.id);
  const url = live?.url || page.url;
  try {
    await navigator.clipboard.writeText(url);
    showToast('已复制当前页面链接');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = url;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      showToast('已复制当前页面链接');
    } catch {
      prompt('请按 Ctrl+C 复制页面链接：', url);
    } finally {
      ta.remove();
    }
  }
}

/**
 * 将当前 iframe 正在浏览的实时页面设为该标签的新主页（零刷新同步 URL 与标题）
 */
function promoteLivePageToHome(wsId, pageId) {
  const found = store.findPageById(pageId);
  if (!found) return;
  const live = iframeManager.getLiveNav(pageId);
  const nextUrl = normalizeUrl(live?.url || '');
  if (!nextUrl) {
    showToast('当前页面已在主页，无需更新');
    return;
  }

  const nextTitle = cleanPageTitle(live?.title || '', '');
  iframeManager.syncEntryCanonicalUrl(pageId, nextUrl);
  iframeManager.markLandedOnOwnUrl(pageId);

  store.update((draft) => {
    const target = draft.workspaces.find((w) => w.id === wsId)?.pages.find((p) => p.id === pageId);
    if (!target) return;
    target.url = nextUrl;
    if (nextTitle && !isGenericPageTitle(nextTitle)) {
      target.title = nextTitle;
    }
  }, { reason: 'tabs-only', immediate: true });

  refreshNavDriftUI();
  showToast(`已将「${nextTitle || getHostname(nextUrl)}」设为本标签新主页`);
}

/**
 * 将衍生子页直接替换其 L1 根主看板（零刷新保留当前画面，原主看板位置无缝切换为新版看板，其余子页自动继承）
 */
function replaceRootWithChild(wsId, childPageId) {
  const ws = store.getState()?.workspaces.find((w) => w.id === wsId);
  if (!ws) return;
  const child = ws.pages.find((p) => p.id === childPageId);
  if (!child || !child.parentPageId) return;

  const { getRootId } = buildLineageTree(ws.pages);
  const rootId = getRootId(childPageId);
  if (!rootId || rootId === childPageId) return;

  const rootTitle = cleanPageTitle(ws.pages.find((p) => p.id === rootId)?.title || '');
  const childTitle = cleanPageTitle(child.title, getHostname(child.url));

  // 释放旧根主看板 iframe，保留当前子页活着的 iframe 零刷新续用！
  iframeManager.disposePage(rootId);

  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === wsId);
    if (!dws) return;
    const rootIdx = dws.pages.findIndex((p) => p.id === rootId);
    const childIdx = dws.pages.findIndex((p) => p.id === childPageId);
    if (rootIdx < 0 || childIdx < 0) return;

    const rootPage = dws.pages[rootIdx];
    const promoted = dws.pages[childIdx];

    // 继承原主看板的钉住状态与位置，升格为 L1 独立主看板
    promoted.parentPageId = null;
    promoted.isTemp = false;
    promoted.pinned = Boolean(promoted.pinned || rootPage.pinned);

    // 原本挂在旧根看板下的其他子页全部平滑改挂到新主看板名下
    for (const p of dws.pages) {
      if (p.id !== childPageId && p.parentPageId === rootId) {
        p.parentPageId = childPageId;
      }
    }

    // 所有展示旧根看板的窗格切到新主看板
    for (const pane of collectPanes(dws.layout)) {
      if (pane.pageId === rootId) {
        dws.layout = assignPageToPane(dws.layout, pane.id, childPageId);
      }
    }

    // 把新主看板放到原根看板的顶栏原位，并移除旧根看板
    dws.pages.splice(childIdx, 1);
    const nextRootIdx = dws.pages.findIndex((p) => p.id === rootId);
    if (nextRootIdx >= 0) {
      dws.pages.splice(nextRootIdx, 1, promoted);
    } else {
      dws.pages.push(promoted);
    }
  }, { immediate: true });

  showToast(`已将「${childTitle}」设为新主看板（已替换「${rootTitle}」）`);
}

function promoteChildToIndependentTab(wsId, childPageId) {
  const ws = store.getState()?.workspaces.find((w) => w.id === wsId);
  const child = ws?.pages.find((p) => p.id === childPageId);
  if (!child) return;
  const cTitle = cleanPageTitle(child.title, getHostname(child.url));

  store.update((draft) => {
    const target = draft.workspaces.find((w) => w.id === wsId)?.pages.find((p) => p.id === childPageId);
    if (target) {
      target.parentPageId = null;
      target.isTemp = false;
    }
  }, { immediate: true });

  showToast(`已将「${cTitle}」提升为独立主标签`);
}

function openPageContextMenu(x, y, ws, page) {
  const isSleeping = iframeManager.isSleeping(page.id);
  const isUnsaved = iframeManager.hasUnsavedEdit(page.id);
  const live = iframeManager.getLiveNav(page.id);
  const isDrifted = Boolean(live?.url && extractResourceIdentity(live.url) !== extractResourceIdentity(page.url));

  const items = [
    { iconName: 'copy', label: '复制当前页面链接', onClick: () => copyPageLink(page) }
  ];

  if (isUnsaved) {
    items.push({
      iconName: 'check',
      label: '解除未保存编辑锁定（允许休眠）',
      onClick: () => {
        iframeManager.markUnsavedEdit(page.id, false);
        showToast('已解除该页的防休眠编辑锁');
      }
    });
  }

  // 右键点击衍生子页胶囊时，支持一键替换原主看板或提升为独立主标签
  if (page.parentPageId) {
    items.push({
      iconName: 'check',
      label: '设为新主看板（替换原主标签）',
      onClick: () => replaceRootWithChild(ws.id, page.id)
    });
    items.push({
      iconName: 'pin',
      label: '提升为独立主标签（保留原主看板）',
      onClick: () => promoteChildToIndependentTab(ws.id, page.id)
    });
  }

  if (isDrifted) {
    items.push({
      iconName: 'check',
      label: '将当前浏览页设为本标签主页',
      onClick: () => promoteLivePageToHome(ws.id, page.id)
    });
    items.push({
      iconName: 'git-branch',
      label: '将当前浏览页拆为子页并保留原页',
      onClick: () => autoSplitFromSourcePage(page, ws, live.url, live.title || getHostname(live.url), false)
    });
    items.push({
      iconName: 'refresh-cw',
      label: `回到原主页「${cleanPageTitle(page.title).slice(0, 14)}」`,
      onClick: () => openPageInWorkspace(ws.id, page.id, null, { forceReload: true })
    });
  }

  items.push(
    { divider: true },
    { iconName: 'columns-2', label: '向右分屏对照', onClick: () => splitActiveWithPage('right', page.id) },
    { iconName: 'rows-2', label: '向下分屏对照', onClick: () => splitActiveWithPage('bottom', page.id) },
    { divider: true },
    {
      iconName: 'refresh-cw',
      label: '立即刷新',
      onClick: () => {
        iframeManager.wakePage(page.id);
        iframeManager.reloadPage(page.id);
        renderAll();
      }
    },
    {
      iconName: 'clock',
      label: `定时刷新（当前：${formatRefreshLabel(page.refreshSec)}）`,
      onClick: () => cyclePageRefresh(ws.id, page.id)
    },
    {
      iconName: page.pinned ? 'pin-off' : 'pin',
      label: page.pinned ? '取消常驻钉住' : '钉住为核心常驻（不自动休眠/清理）',
      onClick: () => {
        store.update((draft) => {
          const target = draft.workspaces.find((w) => w.id === ws.id)?.pages.find((p) => p.id === page.id);
          if (target) {
            target.pinned = !target.pinned;
            if (target.pinned) target.isTemp = false;
          }
        }, { reason: 'tabs-only' });
        showToast(page.pinned ? '已取消常驻钉住' : '已设为常驻核心页');
      }
    },
    { iconName: 'pencil', label: '自定义简短别名', onClick: () => promptRenamePage(ws.id, page) },
    {
      iconName: isSleeping ? 'zap' : 'power',
      label: isSleeping ? '唤醒此页面' : '休眠释放内存',
      onClick: () => togglePageSleep(page)
    },
    {
      iconName: 'external-link',
      label: '在普通浏览器标签页打开',
      onClick: () => chrome.runtime.sendMessage({ type: 'OPEN_EXTERNAL_BYPASS', url: live?.url || page.url })
    },
    { divider: true },
    { iconName: 'trash-2', label: '移除此页面', danger: true, onClick: () => deletePage(page.id) }
  );

  openContextMenu(x, y, items);
}

function togglePageSleep(page) {
  if (iframeManager.isSleeping(page.id)) {
    iframeManager.wakePage(page.id);
    lastLayoutSignature = '';
    renderAll();
  } else {
    iframeManager.sleepPage(page.id);
    lastLayoutSignature = '';
    renderAll();
    showToast(`「${cleanPageTitle(page.title)}」已彻底休眠释放内存`);
  }
}

function promptRenamePage(wsId, page) {
  const nextName = prompt('设置页面简短别名：', cleanPageTitle(page.title));
  if (nextName && nextName.trim()) {
    store.update((draft) => {
      const target = draft.workspaces.find((w) => w.id === wsId)?.pages.find((p) => p.id === page.id);
      if (target) target.title = nextName.trim().slice(0, 64);
    });
  }
}

function cyclePageRefresh(wsId, pageId) {
  let nextSec = 0;
  store.update((draft) => {
    const target = draft.workspaces.find((w) => w.id === wsId)?.pages.find((p) => p.id === pageId);
    if (!target) return;
    const idx = REFRESH_PRESETS.indexOf(target.refreshSec || 0);
    target.refreshSec = REFRESH_PRESETS[(idx + 1) % REFRESH_PRESETS.length];
    nextSec = target.refreshSec;
  });
  showToast(nextSec ? `已设为每 ${formatRefreshLabel(nextSec)} 自动刷新（后台暂停）` : '已关闭定时刷新');
}

function openPageInWorkspace(wsId, pageId, targetPaneId = null, options = {}) {
  const { restoreIfDrifted = false, forceReload = false } = options;
  if (isStartPageVisible) {
    isStartPageVisible = false;
    clearTimeout(prewarmTimer);
    startPage?.hide();
    lastLayoutSignature = '';
  }

  // 双保险：若用户切回主看板/父级页，但该 iframe 内部曾因 SPA 跳转发生偏离，立刻自动复位回原始页面！
  let shouldAutoReset = forceReload;
  if (!shouldAutoReset && restoreIfDrifted) {
    const found = store.findPageById(pageId);
    const live = iframeManager.getLiveNav(pageId);
    if (found && live?.url && extractResourceIdentity(live.url) !== extractResourceIdentity(found.page.url)) {
      shouldAutoReset = true;
    }
  }

  iframeManager.wakePage(pageId);
  store.update((draft) => {
    draft.activeWorkspaceId = wsId;
    const ws = draft.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    const targetPage = ws.pages.find((p) => p.id === pageId);
    if (targetPage) targetPage.lastVisitedAt = Date.now();

    const existingVisible = collectPanes(ws.layout).find((p) => p.pageId === pageId);
    if (existingVisible && !targetPaneId) {
      ws.activePaneId = existingVisible.id;
      return;
    }

    const paneId = targetPaneId || ws.activePaneId || collectPanes(ws.layout)[0]?.id;
    if (paneId) {
      ws.layout = assignPageToPane(ws.layout, paneId, pageId);
      ws.activePaneId = paneId;
    }
  });

  // 若该页面存在子页保存触发的脏标记，切回时自动刷新一次以立刻看到最新保存效果（平时无保存则 0 刷新秒切）
  const wasDirty = iframeManager.consumePageDirty(pageId);
  const foundTarget = wasDirty ? store.findPageById(pageId) : null;

  if (shouldAutoReset || wasDirty) {
    iframeManager.markSplitCooldown(pageId, 2600);
    iframeManager.reloadPage(pageId);
    refreshNavDriftUI();
    if (wasDirty && foundTarget) {
      showToast(`检测到子页已保存，已自动刷新「${cleanPageTitle(foundTarget.page.title)}」`);
    }
  }
}

function addPageToActiveWorkspace(rawUrl, title = '', targetPaneId = null, zone = 'center', favIconUrl = '') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  if (isStartPageVisible) {
    isStartPageVisible = false;
    clearTimeout(prewarmTimer);
    startPage?.hide();
    lastLayoutSignature = '';
  }

  const normalized = normalizeUrl(trimmed);
  const url = normalized || buildSearchUrl(trimmed, store.getState()?.searchEngine || 'bing');
  const resolvedTitle = title || (normalized ? getHostname(url) : `搜索: ${trimmed}`);
  const key = dedupKey(url);

  let resultPage = null;
  let dedupHit = false;

  store.update((draft) => {
    for (const ws of draft.workspaces) {
      const hit = ws.pages.find((p) => dedupKey(p.url) === key);
      if (hit) {
        resultPage = hit;
        dedupHit = true;
        hit.lastVisitedAt = Date.now();
        draft.activeWorkspaceId = ws.id;
        iframeManager.wakePage(hit.id);

        const paneId = targetPaneId || ws.activePaneId || collectPanes(ws.layout)[0]?.id;
        if (paneId) {
          if (zone && zone !== 'center') {
            maximizedPaneId = null;
            const res = splitPane(ws.layout, paneId, zone, hit.id);
            ws.layout = res.layout;
            if (res.newPaneId) ws.activePaneId = res.newPaneId;
          } else {
            ws.layout = assignPageToPane(ws.layout, paneId, hit.id);
            ws.activePaneId = paneId;
          }
        }
        return;
      }
    }

    const ws = draft.workspaces.find((w) => w.id === draft.activeWorkspaceId) || draft.workspaces[0];
    if (!ws) return;

    const now = Date.now();
    const page = {
      id: uid('pg'),
      title: cleanPageTitle(resolvedTitle, getHostname(url)),
      url,
      favIconUrl,
      refreshSec: 0,
      pinned: false,
      isTemp: false,
      parentPageId: null,
      createdAt: now,
      lastVisitedAt: now
    };
    ws.pages.push(page);
    resultPage = page;
    iframeManager.wakePage(page.id);

    const paneId = targetPaneId || ws.activePaneId || collectPanes(ws.layout)[0]?.id;
    if (!paneId) return;

    if (zone && zone !== 'center') {
      maximizedPaneId = null;
      const res = splitPane(ws.layout, paneId, zone, page.id);
      ws.layout = res.layout;
      if (res.newPaneId) ws.activePaneId = res.newPaneId;
    } else {
      ws.layout = assignPageToPane(ws.layout, paneId, page.id);
      ws.activePaneId = paneId;
    }
  });

  if (dedupHit) showToast('该页面已存在，已自动去重并跳转');
  return resultPage;
}

function splitActiveWithPage(position = 'right', pageId = null) {
  const ws = store.getActiveWorkspace();
  if (!ws) return;
  if (pageId) iframeManager.wakePage(pageId);
  const targetPane = ws.activePaneId || collectPanes(ws.layout)[0]?.id;
  if (!targetPane) return;

  maximizedPaneId = null;
  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === ws.id);
    if (!dws) return;
    const res = splitPane(dws.layout, targetPane, position, pageId);
    dws.layout = res.layout;
    if (res.newPaneId) dws.activePaneId = res.newPaneId;
  });
}

function handlePaneDrop({ type, pageId, url, paneId, zone }) {
  const ws = store.getActiveWorkspace();
  if (!ws) return;

  if (type === 'url') {
    addPageToActiveWorkspace(url, '', paneId, zone);
    return;
  }

  if (type === 'page' && pageId) {
    iframeManager.wakePage(pageId);
    store.update((draft) => {
      const dws = draft.workspaces.find((w) => w.id === ws.id);
      if (!dws) return;
      if (zone && zone !== 'center') {
        maximizedPaneId = null;
        const res = splitPane(dws.layout, paneId, zone, pageId);
        dws.layout = res.layout;
        if (res.newPaneId) dws.activePaneId = res.newPaneId;
      } else {
        dws.layout = assignPageToPane(dws.layout, paneId, pageId);
        dws.activePaneId = paneId;
      }
    });
  }
}

/**
 * 布局拓扑签名：当分屏结构与空/休眠态未变化时，跳过整树 DOM 销毁重建，切页 < 1ms！
 */
function computeLayoutSignature(ws) {
  if (!ws) return '';
  if (maximizedPaneId) {
    const p = findPane(ws.layout, maximizedPaneId);
    const kind = !p?.pageId ? 'empty' : (iframeManager.isSleeping(p.pageId) ? `sleep:${p.pageId}` : 'live');
    return `max:${maximizedPaneId}:${kind}`;
  }
  function walk(node) {
    if (!node) return '';
    if (node.type === 'pane') {
      const kind = !node.pageId ? 'empty' : (iframeManager.isSleeping(node.pageId) ? `sleep:${node.pageId}` : 'live');
      return `P(${node.id}:${kind})`;
    }
    return `S(${node.id}:${node.direction}:${walk(node.first)},${walk(node.second)})`;
  }
  return `${ws.id}|${walk(ws.layout)}`;
}

/**
 * 拓扑不变时的极速原地更新（仅更新下拉选项与激活态 + 同步 iframe 舞台）
 */
function patchPaneHeadersInPlace(ws) {
  const panes = maximizedPaneId
    ? [findPane(ws.layout, maximizedPaneId)].filter(Boolean)
    : collectPanes(ws.layout);

  for (const pane of panes) {
    const paneEl = layoutRootEl.querySelector(`.pane-box[data-pane-id="${pane.id}"]`);
    if (!paneEl) continue;
    paneEl.classList.toggle('active', ws.activePaneId === pane.id);
    const sel = paneEl.querySelector('.pane-page-select');
    if (sel) {
      const optionsSig = ws.pages.map((p) => `${p.id}:${p.parentPageId ? '1' : '0'}:${cleanPageTitle(p.title, getHostname(p.url))}`).join('|');
      if (sel.dataset.optionsSig !== optionsSig || sel.value !== (pane.pageId || '')) {
        sel.dataset.optionsSig = optionsSig;
        sel.innerHTML = '';
        const emptyOpt = document.createElement('option');
        emptyOpt.value = '';
        emptyOpt.textContent = ws.pages.length ? '选择页面...' : '空窗格';
        sel.appendChild(emptyOpt);
        for (const p of ws.pages) {
          const opt = document.createElement('option');
          opt.value = p.id;
          const label = cleanPageTitle(p.title, getHostname(p.url));
          opt.textContent = p.parentPageId ? `↳ ${label}` : label;
          if (pane.pageId === p.id) opt.selected = true;
          sel.appendChild(opt);
        }
      }
    }
  }
}

function renderLayout() {
  if (isStartPageVisible) {
    iframeManager.hideAllForStartPage();
    startPage?.render();
    return;
  }

  const ws = store.getActiveWorkspace();
  if (!ws) return;

  const sig = computeLayoutSignature(ws);
  if (sig && sig === lastLayoutSignature) {
    patchPaneHeadersInPlace(ws);
    iframeManager.syncStage(store.getState(), ws, maximizedPaneId);
    return;
  }

  lastLayoutSignature = sig;
  layoutRootEl.innerHTML = '';

  const allPanes = collectPanes(ws.layout);
  const isSingle = allPanes.length <= 1 || Boolean(maximizedPaneId);

  layoutRootEl.classList.toggle('single-pane', isSingle);
  layoutRootEl.classList.toggle('multi-pane', !isSingle);

  if (maximizedPaneId) {
    const target = findPane(ws.layout, maximizedPaneId);
    if (target) {
      layoutRootEl.appendChild(buildPaneElement(ws, target, true));
      iframeManager.syncStage(store.getState(), ws, maximizedPaneId);
      return;
    }
    maximizedPaneId = null;
  }

  layoutRootEl.appendChild(buildLayoutNode(ws, ws.layout));
  iframeManager.syncStage(store.getState(), ws, null);
}

function buildLayoutNode(ws, node) {
  if (node.type === 'pane') return buildPaneElement(ws, node, false);

  const container = document.createElement('div');
  container.className = `split-node ${node.direction}`;
  container.dataset.splitId = node.id;

  const firstWrap = document.createElement('div');
  firstWrap.className = 'split-child';
  firstWrap.style.flex = `${node.ratio} 1 0%`;
  firstWrap.appendChild(buildLayoutNode(ws, node.first));

  const divider = document.createElement('div');
  divider.className = 'split-divider';

  const secondWrap = document.createElement('div');
  secondWrap.className = 'split-child';
  secondWrap.style.flex = `${1 - node.ratio} 1 0%`;
  secondWrap.appendChild(buildLayoutNode(ws, node.second));

  divider.addEventListener('mousedown', (e) => {
    e.preventDefault();
    divider.classList.add('dragging');
    document.body.classList.add('dragging-resizer');
    const rect = container.getBoundingClientRect();
    let latestRatio = node.ratio;

    const onMove = (moveEvt) => {
      const raw = node.direction === 'horizontal'
        ? (moveEvt.clientX - rect.left) / rect.width
        : (moveEvt.clientY - rect.top) / rect.height;
      latestRatio = Math.min(0.88, Math.max(0.12, raw));
      firstWrap.style.flex = `${latestRatio} 1 0%`;
      secondWrap.style.flex = `${1 - latestRatio} 1 0%`;
      iframeManager.scheduleSyncRects();
    };

    const onUp = () => {
      divider.classList.remove('dragging');
      document.body.classList.remove('dragging-resizer');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);

      store.update((draft) => {
        const dws = draft.workspaces.find((w) => w.id === ws.id);
        if (dws) dws.layout = updateSplitRatio(dws.layout, node.id, latestRatio);
      }, { reason: 'ratio-only' });
      iframeManager.scheduleSyncRects();
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });

  container.append(firstWrap, divider, secondWrap);
  return container;
}

function buildPaneElement(ws, pane, isMaximized) {
  const paneEl = document.createElement('div');
  const isActive = ws.activePaneId === pane.id;
  const page = pane.pageId ? ws.pages.find((p) => p.id === pane.pageId) : null;
  const isSleeping = page && iframeManager.isSleeping(page.id);
  const totalPanes = collectPanes(ws.layout).length;

  paneEl.className = `pane-box ${isActive ? 'active' : ''}`;
  paneEl.dataset.paneId = pane.id;

  paneEl.addEventListener('mousedown', () => {
    if (ws.activePaneId !== pane.id) {
      store.update((draft) => {
        const dws = draft.workspaces.find((w) => w.id === ws.id);
        if (dws) dws.activePaneId = pane.id;
      }, { reason: 'focus-only' });
      layoutRootEl.querySelectorAll('.pane-box.active').forEach((el) => el.classList.remove('active'));
      paneEl.classList.add('active');
    }
  });

  attachPaneDropZone(paneEl, pane.id, handlePaneDrop);

  const header = document.createElement('div');
  header.className = 'pane-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'pane-title-wrap';

  const select = document.createElement('select');
  select.className = 'pane-page-select';
  const emptyOpt = document.createElement('option');
  emptyOpt.value = '';
  emptyOpt.textContent = ws.pages.length ? '选择页面...' : '空窗格';
  select.appendChild(emptyOpt);

  for (const p of ws.pages) {
    const opt = document.createElement('option');
    opt.value = p.id;
    const label = cleanPageTitle(p.title, getHostname(p.url));
    opt.textContent = p.parentPageId ? `↳ ${label}` : label;
    if (page && p.id === page.id) opt.selected = true;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => {
    const nextId = select.value || null;
    if (nextId) iframeManager.wakePage(nextId);
    store.update((draft) => {
      const dws = draft.workspaces.find((w) => w.id === ws.id);
      if (!dws) return;
      dws.layout = assignPageToPane(dws.layout, pane.id, nextId);
      dws.activePaneId = pane.id;
    });
  });
  titleWrap.appendChild(select);

  if (page?.refreshSec) {
    const badge = document.createElement('span');
    badge.className = 'pane-refresh-badge';
    badge.innerHTML = `${icon('clock', 10)}<span>${formatRefreshLabel(page.refreshSec)}</span>`;
    titleWrap.appendChild(badge);
  }

  const controls = document.createElement('div');
  controls.className = 'pane-controls';

  if (page) {
    controls.appendChild(makePaneIconBtn('copy', '复制当前页面链接', () => copyPageLink(page)));
    controls.appendChild(makePaneIconBtn('refresh-cw', '刷新此页面', () => {
      iframeManager.wakePage(page.id);
      iframeManager.reloadPage(page.id);
    }));
    controls.appendChild(makePaneIconBtn('external-link', '在普通浏览器标签页打开', () => {
      const live = iframeManager.getLiveNav(page.id);
      chrome.runtime.sendMessage({ type: 'OPEN_EXTERNAL_BYPASS', url: live?.url || page.url });
    }));
  }

  controls.appendChild(makePaneIconBtn('columns-2', '向右分裂', () => {
    maximizedPaneId = null;
    store.update((draft) => {
      const dws = draft.workspaces.find((w) => w.id === ws.id);
      if (!dws) return;
      const res = splitPane(dws.layout, pane.id, 'right', null);
      dws.layout = res.layout;
      if (res.newPaneId) dws.activePaneId = res.newPaneId;
    });
  }));

  controls.appendChild(makePaneIconBtn('rows-2', '向下分裂', () => {
    maximizedPaneId = null;
    store.update((draft) => {
      const dws = draft.workspaces.find((w) => w.id === ws.id);
      if (!dws) return;
      const res = splitPane(dws.layout, pane.id, 'bottom', null);
      dws.layout = res.layout;
      if (res.newPaneId) dws.activePaneId = res.newPaneId;
    });
  }));

  if (totalPanes > 1 || isMaximized) {
    controls.appendChild(makePaneIconBtn(isMaximized ? 'minimize-2' : 'maximize-2', isMaximized ? '还原分屏' : '临时最大化', () => {
      maximizedPaneId = isMaximized ? null : pane.id;
      lastLayoutSignature = '';
      renderLayout();
    }));
  }

  if (totalPanes > 1 || page) {
    controls.appendChild(makePaneIconBtn('x', totalPanes > 1 ? '关闭此窗格' : '清空窗格', () => {
      maximizedPaneId = null;
      store.update((draft) => {
        const dws = draft.workspaces.find((w) => w.id === ws.id);
        if (!dws) return;
        const res = closePane(dws.layout, pane.id);
        dws.layout = res.layout;
        dws.activePaneId = res.fallbackPaneId;
      });
    }, 'danger'));
  }

  header.append(titleWrap, controls);
  paneEl.appendChild(header);

  const viewport = document.createElement('div');
  viewport.className = 'pane-viewport';
  viewport.dataset.paneId = pane.id;

  if (!page) {
    viewport.innerHTML = `
      <div class="empty-pane">
        <div class="empty-pane-card">
          <div class="empty-pane-mark">${icon('layout-dashboard', 20)}</div>
          <h4>将 BI 看板或云文档加入当前工作台</h4>
          <p>支持直接输入网址或关键词搜索（如搜书签、历史或网页）；看板内点开的数据源会自动拆为子页、重复自动去重。</p>
          <form class="empty-pane-form">
            <input type="text" placeholder="输入网址或搜索关键词回车..." autocomplete="off" />
            <button type="submit" class="btn-solid">前往</button>
          </form>
          <div class="empty-quick-row">
            <button type="button" class="btn-outline btn-sm js-absorb-here">${icon('inbox', 13)} 吸入浏览器标签</button>
            <button type="button" class="btn-outline btn-sm js-open-archive-here">${icon('archive', 13)} 专题与历史档案</button>
          </div>
        </div>
      </div>
    `;
    const form = viewport.querySelector('.empty-pane-form');
    const input = form.querySelector('input');
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      addPageToActiveWorkspace(input.value, '', pane.id, 'center');
    });
    viewport.querySelector('.js-absorb-here').addEventListener('click', () => {
      store.update((draft) => {
        const dws = draft.workspaces.find((w) => w.id === ws.id);
        if (dws) dws.activePaneId = pane.id;
      }, { reason: 'focus-only' });
      openAbsorbModal();
    });
    viewport.querySelector('.js-open-archive-here').addEventListener('click', () => openArchiveModal('snapshots'));
  } else if (isSleeping) {
    viewport.innerHTML = `
      <div class="empty-pane">
        <div class="empty-pane-card">
          <div class="empty-pane-mark">${icon('power', 20)}</div>
          <h4>${escapeHtml(cleanPageTitle(page.title))} 已休眠</h4>
          <p>已强制卸载渲染进程释放内存，点击下方按钮立即恢复。</p>
          <button type="button" class="btn-accent js-wake-btn">${icon('zap', 14)} 立即唤醒页面</button>
        </div>
      </div>
    `;
    viewport.querySelector('.js-wake-btn').addEventListener('click', () => {
      iframeManager.wakePage(page.id);
      lastLayoutSignature = '';
      renderAll();
    });
  }

  paneEl.appendChild(viewport);
  return paneEl;
}

function makePaneIconBtn(iconName, title, onClick, extraClass = '') {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `pane-btn ${extraClass}`;
  btn.title = title;
  btn.innerHTML = icon(iconName, 13);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function deletePage(pageId, fallbackPageId = null, options = {}) {
  const { force = false } = options;
  const ws = store.getActiveWorkspace();
  if (!ws) return;
  if (!force && iframeManager.hasUnsavedEdit(pageId)) {
    const target = ws.pages.find((p) => p.id === pageId);
    const title = cleanPageTitle(target?.title || '此页面');
    if (!confirm(`「${title}」包含未保存的编辑内容，确定关闭并放弃修改吗？`)) return;
  }
  iframeManager.disposePage(pageId);
  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === ws.id);
    if (!dws) return;
    const targetPage = dws.pages.find((p) => p.id === pageId);
    const parentOfDeleted = targetPage?.parentPageId || null;
    const panesUsingDeleted = collectPanes(dws.layout).filter((p) => p.pageId === pageId);

    // 若删除的是中间层（如 L2），其下挂的 L3 平滑上挂到原父节点（如 L1），保持血缘不散落
    dws.pages = dws.pages
      .filter((p) => p.id !== pageId)
      .map((p) => (p.parentPageId === pageId ? { ...p, parentPageId: parentOfDeleted } : p));
    dws.layout = clearPageFromLayout(dws.layout, pageId);

    const resolvedFallback = fallbackPageId || parentOfDeleted;
    if (resolvedFallback && dws.pages.some((p) => p.id === resolvedFallback) && panesUsingDeleted.length > 0) {
      iframeManager.wakePage(resolvedFallback);
      dws.layout = assignPageToPane(dws.layout, panesUsingDeleted[0].id, resolvedFallback);
      dws.activePaneId = panesUsingDeleted[0].id;
    }
  });

  // 若关闭子页后自动回到父看板，且父看板已被子页保存标脏，立刻自动刷新一次父看板！
  const afterWs = store.getActiveWorkspace();
  const activePane = afterWs ? findPane(afterWs.layout, afterWs.activePaneId) : null;
  if (activePane?.pageId && iframeManager.consumePageDirty(activePane.pageId)) {
    const parentPage = afterWs.pages.find((p) => p.id === activePane.pageId);
    iframeManager.markSplitCooldown(activePane.pageId, 2600);
    iframeManager.reloadPage(activePane.pageId);
    if (parentPage) {
      showToast(`检测到子页已保存，已自动刷新「${cleanPageTitle(parentPage.title)}」`);
    }
  }
}

function deleteWorkspace(wsId) {
  const state = store.getState();
  if (state.workspaces.length <= 1) return;
  const target = state.workspaces.find((w) => w.id === wsId);
  if (!target) return;
  if (!confirm(`确定删除空间「${target.name}」及其 ${target.pages.length} 个页面吗？`)) return;

  for (const p of target.pages) iframeManager.disposePage(p.id);
  maximizedPaneId = null;
  lastLayoutSignature = '';
  store.update((draft) => {
    draft.workspaces = draft.workspaces.filter((w) => w.id !== wsId);
    if (draft.activeWorkspaceId === wsId) {
      draft.activeWorkspaceId = draft.workspaces[0].id;
    }
  });
}

function cleanTemporaryPages(scopeWorkspaceId = null) {
  const unsavedIds = iframeManager.getUnsavedEditIds();
  const { state: nextState, archivedCount } = archiveTempPages(store.getState(), {
    workspaceId: scopeWorkspaceId,
    maxAgeMs: 0,
    excludePageIds: unsavedIds
  });

  if (archivedCount === 0) {
    showToast(unsavedIds.size > 0
      ? `已跳过 ${unsavedIds.size} 个未保存编辑页，暂无其他可清理临时页`
      : '当前没有可清理的临时衍生页');
    return;
  }

  const oldIds = new Set();
  for (const ws of store.getState().workspaces) for (const p of ws.pages) oldIds.add(p.id);
  const newIds = new Set();
  for (const ws of nextState.workspaces) for (const p of ws.pages) newIds.add(p.id);
  for (const id of oldIds) if (!newIds.has(id)) iframeManager.disposePage(id);

  lastLayoutSignature = '';
  store.replaceState(nextState);
  showToast(unsavedIds.size > 0
    ? `已清理 ${archivedCount} 个临时页（自动保留未保存编辑页）`
    : `已归档清理 ${archivedCount} 个临时衍生页`);
}

function runAutoArchiveExpiredTempPages() {
  const state = store.getState();
  const hours = Number(state?.autoArchiveTempHours) || 0;
  if (hours <= 0) return;

  const protectedIds = new Set([
    ...iframeManager.getVisiblePageIds(),
    ...iframeManager.getUnsavedEditIds()
  ]);

  const { state: nextState, archivedCount } = archiveTempPages(state, {
    maxAgeMs: hours * 3600 * 1000,
    excludePageIds: protectedIds
  });

  if (archivedCount > 0) {
    lastLayoutSignature = '';
    store.replaceState(nextState);
    showToast(`已自动归档 ${archivedCount} 个超期临时衍生页`);
  }
}

/**
 * 统一执行「自动拆分子页并无损恢复原页面」流程：
 * - 保留真实直接父级（支持 L1 主看板 -> L2 数据源 -> L3 上游数据集 / ETL 多层钻取）
 * - 原页面优先 history.back 无刷新回退，绝不伪造 liveUrl；若 450ms 内未真正回到原资源身份，立刻自动 reloadPage 复位！
 */
function autoSplitFromSourcePage(sourcePage, sourceWs, targetUrl, preferredTitle, useHistoryBack = true) {
  const state = store.getState();
  const cleanTitle = cleanPageTitle(preferredTitle, getHostname(targetUrl));
  const sourceIdentity = extractResourceIdentity(sourcePage.url);
  const targetKey = dedupKey(targetUrl);

  // 场景优化：若当前是临时衍生子页（如卡片编辑页），用户点击「退出 / 保存并退出」跳回了它的某个祖先父看板：
  // 1) 直接关闭该已退出的临时编辑子页并切回祖先父看板（不留僵尸编辑页）
  // 2) 若子页刚刚执行过保存（dirty），立刻自动刷新父看板展示保存后的最新内容！
  if (sourcePage.parentPageId) {
    const pageById = new Map(sourceWs.pages.map((p) => [p.id, p]));
    const visited = new Set([sourcePage.id]);
    let cur = pageById.get(sourcePage.parentPageId);
    let matchedAncestor = null;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (dedupKey(cur.url) === targetKey) {
        matchedAncestor = cur;
        break;
      }
      cur = cur.parentPageId ? pageById.get(cur.parentPageId) : null;
    }

    if (matchedAncestor) {
      iframeManager.clearInteraction(sourcePage.id);
      const shouldCloseTempEditor = sourcePage.isTemp && !sourcePage.pinned;
      if (shouldCloseTempEditor) {
        deletePage(sourcePage.id, matchedAncestor.id, { force: true });
      } else {
        openPageInWorkspace(sourceWs.id, matchedAncestor.id);
      }
      // 若 deletePage / openPageInWorkspace 尚未消费（例如未触发切窗格），兜底刷新一次脏父看板
      if (iframeManager.consumePageDirty(matchedAncestor.id)) {
        iframeManager.markSplitCooldown(matchedAncestor.id, 2600);
        iframeManager.reloadPage(matchedAncestor.id);
        showToast(`已返回「${cleanPageTitle(matchedAncestor.title)}」并刷新最新内容`);
      } else if (shouldCloseTempEditor) {
        showToast(`已退出编辑并返回「${cleanPageTitle(matchedAncestor.title)}」`);
      }
      return;
    }
  }

  const directParentId = sourcePage.id;

  // 清除交互凭证并设置冷却期，防止恢复原页面时的回退/重载再次触发拆分
  iframeManager.clearInteraction(sourcePage.id);
  iframeManager.markSplitCooldown(sourcePage.id, 3200);

  // 1. 恢复原页面（先尝试无刷新 history.back，450ms 后真实校验 liveUrl，未回到原页面立即强制重载复位！）
  if (useHistoryBack) {
    iframeManager.sendFrameCommand(sourcePage.id, { type: 'HISTORY_BACK' });
    setTimeout(() => {
      const checkLive = iframeManager.getLiveNav(sourcePage.id);
      if (!checkLive?.url || extractResourceIdentity(checkLive.url) !== sourceIdentity) {
        iframeManager.markSplitCooldown(sourcePage.id, 2600);
        iframeManager.reloadPage(sourcePage.id);
      }
    }, 450);
  } else {
    iframeManager.reloadPage(sourcePage.id);
  }

  // 2. 自动把新资源收编为当前页的直接子页（支持 L1 -> L2 -> L3 多层血缘 + 自动去重）
  const res = absorbPagesIntoState(state, [
    {
      title: cleanTitle,
      url: targetUrl,
      favIconUrl: sourcePage.favIconUrl || ''
    }
  ], {
    workspaceId: sourceWs.id,
    parentPageId: directParentId,
    isTemp: true,
    autoSplit: state.childOpenMode === 'split'
  });

  if (res.firstPageId) iframeManager.wakePage(res.firstPageId);
  if (isStartPageVisible) {
    isStartPageVisible = false;
    startPage?.hide();
    lastLayoutSignature = '';
  }
  store.replaceState(res.state);
  showToast(res.deduplicated
    ? `已自动去重并切到「${cleanTitle.slice(0, 18)}」`
    : `已拆分子页「${cleanTitle.slice(0, 18)}」，原页面已保留`);
}

function openContextMenu(x, y, items) {
  closeFloatingMenus();
  ctxMenuEl.innerHTML = '';

  for (const item of items) {
    if (item.divider) {
      const div = document.createElement('div');
      div.className = 'menu-divider';
      ctxMenuEl.appendChild(div);
      continue;
    }
    const btn = document.createElement('button');
    btn.className = `menu-item ${item.danger ? 'danger' : ''}`;
    btn.innerHTML = `${item.iconName ? icon(item.iconName, 14) : ''}<span>${escapeHtml(item.label)}</span>`;
    btn.addEventListener('click', () => {
      closeFloatingMenus();
      item.onClick();
    });
    ctxMenuEl.appendChild(btn);
  }

  ctxMenuEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');

  const menuRect = ctxMenuEl.getBoundingClientRect();
  ctxMenuEl.style.left = `${Math.max(8, Math.min(x, window.innerWidth - menuRect.width - 8))}px`;
  ctxMenuEl.style.top = `${Math.max(8, Math.min(y, window.innerHeight - menuRect.height - 8))}px`;
}

function openWorkspaceModal(ws = null) {
  editingWorkspaceId = ws ? ws.id : null;
  $('ws-modal-title').textContent = ws ? '编辑工作空间' : '新建工作空间';
  $('ws-name-input').value = ws ? ws.name : '';

  const picker = $('ws-icon-picker');
  picker.innerHTML = '';
  const activeIcon = ws?.icon || WORKSPACE_ICONS[0];
  for (const ic of WORKSPACE_ICONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `vec-opt ${ic === activeIcon ? 'active' : ''}`;
    btn.dataset.icon = ic;
    btn.innerHTML = icon(ic, 17);
    picker.appendChild(btn);
  }

  $('workspace-modal').classList.remove('hidden');
  setTimeout(() => $('ws-name-input').focus(), 20);
}

function openArchiveModal(tab = 'snapshots') {
  closeFloatingMenus();
  activeArchiveTab = tab;
  const ws = store.getActiveWorkspace();
  $('snapshot-name-input').value = ws ? `${ws.name} ${new Date().toISOString().slice(5, 10)}` : '';
  renderArchiveModalContent();
  $('archive-modal').classList.remove('hidden');
}

function renderArchiveModalContent() {
  const state = store.getState();
  const snapshots = state.savedSnapshots || [];
  const archived = state.archivedPages || [];

  $('snap-count').textContent = String(snapshots.length);
  $('hist-count').textContent = String(archived.length);

  document.querySelectorAll('#archive-tabs .seg-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === activeArchiveTab);
  });

  const box = $('archive-content');
  box.innerHTML = '';

  if (activeArchiveTab === 'snapshots') {
    if (snapshots.length === 0) {
      box.innerHTML = '<div class="archive-empty">暂无封存专题。做完一个分析项目后，点击上方「封存当前空间」即可 0 内存归档。</div>';
      return;
    }
    for (const snap of snapshots) {
      const row = document.createElement('div');
      row.className = 'archive-row';
      row.innerHTML = `
        <div class="archive-row-icon">${icon(snap.icon || 'archive', 16)}</div>
        <div class="archive-row-main">
          <div class="archive-row-title">${escapeHtml(snap.name)}</div>
          <div class="archive-row-sub">${snap.pages.length} 个页面 · 封存于 ${formatShortTime(snap.createdAt)}</div>
        </div>
        <button type="button" class="btn-outline btn-sm js-restore-snap">${icon('archive-restore', 13)} 复活</button>
        <button type="button" class="icon-tool-btn js-del-snap" title="删除快照">${icon('trash-2', 14)}</button>
      `;
      row.querySelector('.js-restore-snap').addEventListener('click', () => {
        const res = restoreSnapshotToWorkspace(store.getState(), snap.id);
        if (res.workspace) {
          maximizedPaneId = null;
          lastLayoutSignature = '';
          store.replaceState(res.state);
          $('archive-modal').classList.add('hidden');
          showToast(`已复活专题「${snap.name}」（共 ${snap.pages.length} 页）`);
        }
      });
      row.querySelector('.js-del-snap').addEventListener('click', () => {
        store.update((draft) => {
          draft.savedSnapshots = draft.savedSnapshots.filter((s) => s.id !== snap.id);
        }, { reason: 'tabs-only' });
        renderArchiveModalContent();
      });
      box.appendChild(row);
    }
  } else {
    if (archived.length === 0) {
      box.innerHTML = '<div class="archive-empty">暂无历史归档记录。</div>';
      return;
    }
    for (const item of archived) {
      const row = document.createElement('div');
      row.className = 'archive-row';
      row.innerHTML = `
        <div class="archive-row-icon">${icon('clock', 15)}</div>
        <div class="archive-row-main">
          <div class="archive-row-title">${escapeHtml(item.title)}</div>
          <div class="archive-row-sub">${escapeHtml(getHostname(item.url))} · ${escapeHtml(item.workspaceName || '历史')} · ${formatShortTime(item.archivedAt)}</div>
        </div>
        <button type="button" class="btn-outline btn-sm js-revive-arc">打开</button>
        <button type="button" class="icon-tool-btn js-del-arc" title="删除">${icon('x', 14)}</button>
      `;
      row.querySelector('.js-revive-arc').addEventListener('click', () => {
        $('archive-modal').classList.add('hidden');
        addPageToActiveWorkspace(item.url, item.title, null, 'center', item.favIconUrl);
      });
      row.querySelector('.js-del-arc').addEventListener('click', () => {
        store.update((draft) => {
          draft.archivedPages = draft.archivedPages.filter((a) => a.id !== item.id);
        }, { reason: 'tabs-only' });
        renderArchiveModalContent();
      });
      box.appendChild(row);
    }
  }
}

function renderToolbarCustomizer() {
  const grid = $('toolbar-custom-grid');
  if (!grid) return;
  const state = store.getState();
  const activeSet = new Set(state.toolbarActions || DEFAULT_TOOLBAR_ACTIONS);

  grid.innerHTML = '';
  for (const def of TOOLBAR_ACTION_DEFS) {
    const checked = activeSet.has(def.id);
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `toolbar-chip ${checked ? 'checked' : ''}`;
    chip.title = def.desc;
    chip.innerHTML = `
      ${icon(def.icon, 14)}
      <span class="toolbar-chip-label">${escapeHtml(def.label)}</span>
      <span class="toolbar-chip-check">${checked ? icon('check', 12) : ''}</span>
    `;
    chip.addEventListener('click', () => {
      store.update((draft) => {
        const current = Array.isArray(draft.toolbarActions) ? [...draft.toolbarActions] : [...DEFAULT_TOOLBAR_ACTIONS];
        const idx = current.indexOf(def.id);
        if (idx >= 0) {
          current.splice(idx, 1);
        } else {
          // 保持定义顺序，排版始终整齐一致
          const nextSet = new Set([...current, def.id]);
          draft.toolbarActions = TOOLBAR_ACTION_DEFS.map((d) => d.id).filter((id) => nextSet.has(id));
          return;
        }
        draft.toolbarActions = current;
      }, { reason: 'tabs-only' });
      renderToolbarCustomizer();
    });
    grid.appendChild(chip);
  }
}

async function openSettingsModal(focusSection = '') {
  closeFloatingMenus();
  const state = store.getState();
  refreshSettingsMetrics();
  renderToolbarCustomizer();

  $('set-start-page').checked = state.startPageEnabled !== false;
  $('set-start-wallpaper').value = state.startPageWallpaper || 'alpine-mist';
  $('set-start-prewarm').checked = Boolean(state.startPagePrewarm);
  $('set-intercept').checked = Boolean(state.interceptChildLinks);
  $('set-auto-split-spa').checked = Boolean(state.autoSplitSpaNav);
  $('set-child-mode').value = state.childOpenMode || 'switch';
  $('set-temp-hours').value = String(state.autoArchiveTempHours ?? 24);
  $('set-catch-domains').value = (state.autoCatchDomains || []).join(', ');
  $('set-alive-limit').value = String(state.maxAlivePages ?? 4);
  $('set-idle-sleep').value = String(state.idleSleepMinutes ?? 10);
  $('set-search-engine').value = state.searchEngine || 'bing';
  $('set-auto-launch').checked = Boolean(state.autoLaunchOnStartup);

  const dnrRes = await chrome.runtime.sendMessage({ type: MSG.GET_UNBLOCK_STATUS }).catch(() => null);
  $('set-unblock-rules').checked = dnrRes?.ok ? dnrRes.enabled : true;

  $('settings-modal').classList.remove('hidden');
  if (focusSection === 'toolbar') {
    $('setting-group-toolbar')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function openAbsorbModal() {
  closeFloatingMenus();
  const selfPrefix = chrome.runtime.getURL('');
  const allTabs = await chrome.tabs.query({});
  cachedBrowserTabs = allTabs.filter((t) => isAbsorbableUrl(t.url, selfPrefix));

  $('absorb-search').value = '';
  $('absorb-select-all').checked = false;
  renderAbsorbList('');
  $('absorb-modal').classList.remove('hidden');
  setTimeout(() => $('absorb-search').focus(), 20);
}

function renderAbsorbList(keyword) {
  const listEl = $('absorb-tab-list');
  const kw = keyword.trim().toLowerCase();
  const filtered = cachedBrowserTabs.filter((t) =>
    !kw || (t.title || '').toLowerCase().includes(kw) || (t.url || '').toLowerCase().includes(kw)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = '<div class="archive-empty">其他浏览器窗口中暂无可吸入的网页标签页</div>';
    return;
  }

  listEl.innerHTML = '';
  for (const tab of filtered) {
    const row = document.createElement('label');
    row.className = 'absorb-tab-row';
    row.innerHTML = `
      <input type="checkbox" class="js-absorb-check" value="${tab.id}" />
      ${tab.favIconUrl ? `<img class="page-favicon" src="${escapeHtml(tab.favIconUrl)}" alt="" />` : '<span class="page-favicon-fallback">W</span>'}
      <div class="absorb-tab-info">
        <div class="absorb-tab-title">${escapeHtml(tab.title || tab.url)}</div>
        <div class="absorb-tab-url">${escapeHtml(tab.url)}</div>
      </div>
    `;
    listEl.appendChild(row);
  }
}

async function absorbBrowserTabs(tabs, closeOrigin = true) {
  if (!tabs.length) return;
  const ws = store.getActiveWorkspace();
  if (!ws) return;

  if (isStartPageVisible) {
    isStartPageVisible = false;
    clearTimeout(prewarmTimer);
    startPage?.hide();
    lastLayoutSignature = '';
  }

  const res = absorbPagesIntoState(
    store.getState(),
    tabs.map((t) => ({ title: t.title, url: t.url, favIconUrl: t.favIconUrl })),
    { workspaceId: ws.id, autoSplit: false, isTemp: false, dedupAcrossWorkspaces: true }
  );

  if (res.firstPageId) iframeManager.wakePage(res.firstPageId);
  store.replaceState(res.state);

  if (closeOrigin) {
    try { await chrome.tabs.remove(tabs.map((t) => t.id)); } catch { /* ignore */ }
  }
  showToast(res.deduplicated ? `已收编 ${tabs.length} 页（命中重复自动去重）` : `已吸入 ${tabs.length} 个页面`);
}

function toggleAutoHideBar() {
  store.update((draft) => { draft.autoHideBar = !draft.autoHideBar; });
  iframeManager.scheduleSyncRects();
  showToast(store.getState().autoHideBar ? '已开启顶栏自动隐藏（鼠标碰屏幕顶边滑出）' : '已固定显示顶栏');
}

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => showToast('可按 F11 进入扩展屏全屏'));
  } else {
    document.exitFullscreen?.();
  }
}

function renderAll(reason = 'full') {
  renderShellFlags();
  if (reason === 'ratio-only' || reason === 'focus-only') {
    iframeManager.scheduleSyncRects();
    return;
  }
  renderWorkspaceTrigger();
  renderPageStrip();
  if (reason === 'tabs-only') {
    iframeManager.syncRefreshTimers(store.getState());
    return;
  }
  renderLayout();
}

function bindEvents() {
  pageStripEl.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      pageStripEl.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  wsDropdownBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    openWorkspaceDropdown();
  });

  $('btn-omnibox').addEventListener('click', (e) => {
    e.stopPropagation();
    if (omnibox.isOpen) {
      omnibox.close();
    } else {
      closeFloatingMenus();
      appEl.classList.add('bar-pinned-open');
      omnibox.open($('btn-omnibox'));
    }
  });

  $('btn-nav-home').addEventListener('click', (e) => {
    e.stopPropagation();
    const ws = store.getActiveWorkspace();
    const activePane = ws ? (findPane(ws.layout, ws.activePaneId) || findPane(ws.layout, null)) : null;
    const page = activePane?.pageId ? ws.pages.find((p) => p.id === activePane.pageId) : null;
    if (!page) return;

    const live = iframeManager.getLiveNav(page.id);
    const liveTitle = cleanPageTitle(live?.title || '', getHostname(live?.url || page.url));
    const rect = $('btn-nav-home').getBoundingClientRect();

    openContextMenu(rect.right - 220, rect.bottom + 6, [
      {
        iconName: 'check',
        label: `设为新主页「${liveTitle.slice(0, 14)}」`,
        onClick: () => promoteLivePageToHome(ws.id, page.id)
      },
      {
        iconName: 'git-branch',
        label: '拆为子页并恢复原看板',
        onClick: () => {
          if (live?.url) autoSplitFromSourcePage(page, ws, live.url, liveTitle, false);
        }
      },
      {
        iconName: 'copy',
        label: '复制当前实时链接',
        onClick: () => copyPageLink(page)
      },
      { divider: true },
      {
        iconName: 'refresh-cw',
        label: `回到原主页「${cleanPageTitle(page.title).slice(0, 14)}」`,
        onClick: () => {
          iframeManager.markSplitCooldown(page.id, 2600);
          iframeManager.reloadPage(page.id);
          refreshNavDriftUI();
          showToast(`已返回原主页「${cleanPageTitle(page.title)}」`);
        }
      }
    ]);
  });

  $('btn-more-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    openMoreMenu();
  });

  // 接收来自容器内部 iframe 的源头拦截、交互凭证、SPA 跳转与整页跳转兜底消息
  window.addEventListener('message', (e) => {
    const data = e.data;
    if (!data || data.__panebox !== 'PANEBOX_FRAME_BRIDGE_V2') return;

    if (data.type === 'CLOSE_MENUS') {
      if (hasOpenFloatingMenu()) closeFloatingMenus();
      return;
    }

    // 用户主动新开外链、点击手势、保存/编辑事件允许从嵌套子 iframe 向上归属父看板；
    // 所有路由变更/加载完成/标题更新事件仍严格限定为顶层面板 iframe，彻底杜绝客服机器人等内嵌挂件误拆！
    const allowNested = data.type === 'OPEN_CHILD'
      || data.type === 'USER_INTERACTED'
      || data.type === 'PAGE_SAVED'
      || data.type === 'PAGE_UNSAVED_EDIT'
      || data.type === 'PAGE_EDITOR_MODE';
    const src = iframeManager.findSourceByWindow(e.source, { allowNested });
    const state = store.getState();

    if (data.type === 'PAGE_EDITOR_MODE' && src?.pageId) {
      iframeManager.markEditorMode(src.pageId, Boolean(data.isEditor));
      return;
    }

    if (data.type === 'PAGE_UNSAVED_EDIT' && src?.pageId) {
      iframeManager.markUnsavedEdit(src.pageId, Boolean(data.hasUnsaved));
      return;
    }

    if (data.type === 'PAGE_SAVED' && src?.pageId) {
      iframeManager.markUnsavedEdit(src.pageId, false);
      const found = store.findPageById(src.pageId);
      if (found) {
        // 沿血缘链向上标记所有祖先父页面为「待刷新」，切回任一父看板时自动刷新一次展示最新保存结果！
        const pageById = new Map(found.workspace.pages.map((p) => [p.id, p]));
        const visited = new Set([found.page.id]);
        let ancestorId = found.page.parentPageId;
        while (ancestorId && pageById.has(ancestorId) && !visited.has(ancestorId)) {
          visited.add(ancestorId);
          iframeManager.markPageDirty(ancestorId);
          ancestorId = pageById.get(ancestorId).parentPageId;
        }
      }
      return;
    }

    if (data.type === 'USER_INTERACTED') {
      // 无遮罩零拦截关闭浮层：用户点击下方 iframe 空白或按钮时，点击直接穿透生效，同时瞬间收起顶栏浮层
      if (hasOpenFloatingMenu()) closeFloatingMenus();
      if (src?.pageId) {
        iframeManager.recordUserInteraction(src.pageId, {
          clickedTitle: data.clickedTitle || '',
          fromUrl: data.fromUrl || ''
        });
      }
      return;
    }

    if (data.type === 'OPEN_CHILD' && data.url) {
      // 文件下载 / OSS 签名导出直链一律交给浏览器原生下载，绝不拦截成子页！
      if (!state.interceptChildLinks || isDownloadUrl(data.url)) {
        chrome.runtime.sendMessage({ type: 'OPEN_EXTERNAL_BYPASS', url: data.url });
        return;
      }

      const activeWs = store.getActiveWorkspace();
      let sourceWs = activeWs;
      let parentPageId = src?.pageId || null;

      if (parentPageId) {
        const found = store.findPageById(parentPageId);
        if (found) sourceWs = found.workspace;
      }

      const parentObj = sourceWs?.pages.find((p) => p.id === parentPageId);
      const cleanTitle = cleanPageTitle(data.title, getHostname(data.url));
      const res = absorbPagesIntoState(state, [
        {
          title: cleanTitle,
          url: data.url,
          favIconUrl: parentObj?.favIconUrl || ''
        }
      ], {
        workspaceId: sourceWs?.id || null,
        parentPageId,
        isTemp: true,
        autoSplit: state.childOpenMode === 'split'
      });

      if (res.firstPageId) iframeManager.wakePage(res.firstPageId);
      if (isStartPageVisible) {
        isStartPageVisible = false;
        startPage?.hide();
        lastLayoutSignature = '';
      }
      store.replaceState(res.state);
      showToast(res.deduplicated
        ? `已去重切到「${cleanTitle.slice(0, 18)}」`
        : `已拆分子页「${cleanTitle.slice(0, 18)}」，原看板保留`);
      return;
    }

    if (data.type === 'BEFORE_UNLOAD_CLICK' && src?.pageId) {
      iframeManager.recordUnloadClick(src.pageId, {
        clickedTitle: data.clickedTitle || '',
        fromUrl: data.fromUrl || ''
      });
      return;
    }

    if (data.type === 'NAV_REVERTED' && src?.pageId && data.url) {
      iframeManager.updateLiveNav(src.pageId, data.url, data.title || '');
      refreshNavDriftUI();
      return;
    }

    if (data.type === 'NAV_CHANGED' && src?.pageId && data.url) {
      iframeManager.updateLiveNav(src.pageId, data.url, data.title || '');
      const found = store.findPageById(src.pageId);
      if (found && extractResourceIdentity(data.url) === extractResourceIdentity(found.page.url)) {
        iframeManager.markLandedOnOwnUrl(src.pageId);
        refreshNavDriftUI();
        return;
      }

      const recentInteract = iframeManager.getRecentInteraction(src.pageId, 12000);
      const isReplace = data.method === 'replace';
      const hasRecentReplaceClick = isReplace && Boolean(iframeManager.getRecentInteraction(src.pageId, 4000));
      const hasUserTrigger = (!isReplace && Boolean(data.userInitiated || recentInteract)) || hasRecentReplaceClick;
      const isActiveVisible = iframeManager.getVisiblePageIds().has(src.pageId);
      // 双通道稳健判定：有明确交互手势，或当前可见页已稳稳落地在自身原始 URL 后发生跨资源跳转（100% 兼容复杂报表/Canvas/子 iframe 弹窗，同时绝不触发中转页自激裂变）
      const canAutoSplit = hasUserTrigger || (isActiveVisible && iframeManager.hasLandedOnOwnUrl(src.pageId, 800));

      if (
        found
        && state.autoSplitSpaNav
        && canAutoSplit
        && !isAuthUrl(data.url)
        && !isDownloadUrl(data.url)
        && !iframeManager.isInSplitCooldown(src.pageId)
        && extractResourceIdentity(data.url) !== extractResourceIdentity(found.page.url)
      ) {
        const preferredTitle = data.clickedTitle || recentInteract?.clickedTitle || data.title;
        autoSplitFromSourcePage(found.page, found.workspace, data.url, preferredTitle, true);
        return;
      }

      // 无用户交互且尚未落地在自身原 URL 的规范化跳转（如中转链自动重定向）：静默归一化并与同根看板内已有重复页自动合并
      if (found && !canAutoSplit && !isAuthUrl(data.url)) {
        reconcileLandedPage(src.pageId, data.url, data.title || '');
      }
      refreshNavDriftUI();
      return;
    }

    if (data.type === 'NAV_READY' && src?.pageId && data.url) {
      iframeManager.markFrameReady(src.pageId);
      iframeManager.markUnsavedEdit(src.pageId, false);
      iframeManager.updateLiveNav(src.pageId, data.url, data.title || '');
      const found = store.findPageById(src.pageId);

      if (found && extractResourceIdentity(data.url) === extractResourceIdentity(found.page.url)) {
        iframeManager.markLandedOnOwnUrl(src.pageId);
        upgradeGenericTitleIfNeeded(src.pageId, data.title);
        refreshNavDriftUI();
        return;
      }

      // 兜底处理整页 location.href 跳转（支持交互凭证或已落地自身原 URL 的可见页跨资源跳转）
      const pendingUnload = iframeManager.consumeRecentUnloadClick(src.pageId);
      const recentInteract = iframeManager.getRecentInteraction(src.pageId, 12000);
      const isActiveVisible = iframeManager.getVisiblePageIds().has(src.pageId);
      const canAutoSplit = Boolean(pendingUnload || recentInteract || (isActiveVisible && iframeManager.hasLandedOnOwnUrl(src.pageId, 800)));
      if (
        found
        && state.autoSplitSpaNav
        && canAutoSplit
        && !isAuthUrl(data.url)
        && !isDownloadUrl(data.url)
        && !iframeManager.isInSplitCooldown(src.pageId)
        && extractResourceIdentity(data.url) !== extractResourceIdentity(found.page.url)
      ) {
        const preferredTitle = pendingUnload?.clickedTitle || recentInteract?.clickedTitle || data.title;
        autoSplitFromSourcePage(found.page, found.workspace, data.url, preferredTitle, false);
        return;
      }

      if (found && !isAuthUrl(data.url)) {
        reconcileLandedPage(src.pageId, data.url, data.title || '');
      }
      upgradeGenericTitleIfNeeded(src.pageId, data.title);
      refreshNavDriftUI();
      return;
    }

    if (data.type === 'TITLE_UPDATED' && src?.pageId && data.title) {
      iframeManager.updateLiveNav(src.pageId, data.url || '', data.title);
      if (data.url) {
        const found = store.findPageById(src.pageId);
        if (found && extractResourceIdentity(data.url) === extractResourceIdentity(found.page.url)) {
          iframeManager.markLandedOnOwnUrl(src.pageId);
        }
      }
      upgradeGenericTitleIfNeeded(src.pageId, data.title);
    }
  });

  // 专题封存弹窗
  $('archive-tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-tab');
    if (!btn) return;
    activeArchiveTab = btn.dataset.tab;
    renderArchiveModalContent();
  });

  $('snapshot-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const ws = store.getActiveWorkspace();
    if (!ws || ws.pages.length === 0) {
      showToast('当前空间暂无页面可封存');
      return;
    }
    const name = $('snapshot-name-input').value.trim() || ws.name;
    for (const p of ws.pages) iframeManager.disposePage(p.id);
    const { state: nextState, snapshot } = archiveWorkspaceAsSnapshot(store.getState(), ws.id, name, true);
    if (snapshot) {
      maximizedPaneId = null;
      lastLayoutSignature = '';
      store.replaceState(nextState);
      renderArchiveModalContent();
      showToast(`已封存专题「${snapshot.name}」并释放全部内存`);
    }
  });

  // 设置中心
  $('btn-reset-toolbar').addEventListener('click', () => {
    store.update((d) => { d.toolbarActions = [...DEFAULT_TOOLBAR_ACTIONS]; }, { reason: 'tabs-only' });
    renderToolbarCustomizer();
    showToast('已恢复默认顶栏快捷按钮');
  });

  $('set-start-page').addEventListener('change', (e) => {
    store.update((d) => { d.startPageEnabled = e.target.checked; }, { reason: 'tabs-only' });
  });

  $('set-start-wallpaper').addEventListener('change', (e) => {
    const val = e.target.value;
    store.update((d) => { d.startPageWallpaper = val; }, { reason: 'tabs-only' });
    startPage?.render();
    if (val === 'custom' && !store.getState()?.startPageCustomBg) {
      showToast('请在起始首页右下角「切换壁纸」上传本地图片或粘贴链接');
    }
  });

  $('set-start-prewarm').addEventListener('change', (e) => {
    store.update((d) => { d.startPagePrewarm = e.target.checked; }, { reason: 'tabs-only' });
    if (e.target.checked && isStartPageVisible) scheduleStartPagePrewarm();
  });

  $('btn-sleep-bg-now').addEventListener('click', () => {
    const res = iframeManager.sleepAllBackground(store.getState());
    refreshSettingsMetrics();
    showToast(formatSleepBackgroundToast(res));
  });

  $('btn-clean-temp-now').addEventListener('click', () => {
    cleanTemporaryPages(null);
    refreshSettingsMetrics();
  });

  $('set-intercept').addEventListener('change', (e) => {
    store.update((d) => { d.interceptChildLinks = e.target.checked; }, { reason: 'tabs-only' });
  });
  $('set-auto-split-spa').addEventListener('change', (e) => {
    store.update((d) => { d.autoSplitSpaNav = e.target.checked; }, { reason: 'tabs-only' });
    iframeManager.broadcastConfig(e.target.checked);
  });
  $('set-child-mode').addEventListener('change', (e) => {
    store.update((d) => { d.childOpenMode = e.target.value; }, { reason: 'tabs-only' });
  });
  $('set-temp-hours').addEventListener('change', (e) => {
    store.update((d) => { d.autoArchiveTempHours = Number(e.target.value) || 0; }, { reason: 'tabs-only' });
  });
  $('btn-save-domains').addEventListener('click', () => {
    const domains = $('set-catch-domains').value
      .split(/[,，\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    store.update((d) => { d.autoCatchDomains = Array.from(new Set(domains)); }, { reason: 'tabs-only', immediate: true });
    showToast(domains.length > 0 ? `已保存 ${domains.length} 条自动传送域名` : '已清空自动传送域名');
  });
  $('set-alive-limit').addEventListener('change', (e) => {
    const val = Number(e.target.value) || 0;
    store.update((d) => { d.maxAlivePages = val; }, { reason: 'tabs-only' });
    iframeManager.syncStage(store.getState(), store.getActiveWorkspace(), maximizedPaneId);
    refreshSettingsMetrics();
  });
  $('set-idle-sleep').addEventListener('change', (e) => {
    store.update((d) => { d.idleSleepMinutes = Number(e.target.value) || 0; }, { reason: 'tabs-only' });
  });
  $('set-search-engine').addEventListener('change', (e) => {
    store.update((d) => { d.searchEngine = e.target.value; }, { reason: 'tabs-only' });
  });
  $('set-auto-launch').addEventListener('change', (e) => {
    store.update((d) => { d.autoLaunchOnStartup = e.target.checked; }, { reason: 'tabs-only' });
    chrome.runtime.sendMessage({ type: MSG.SAVE_WINDOW_BOUNDS }).catch(() => {});
  });
  $('set-unblock-rules').addEventListener('change', async (e) => {
    await chrome.runtime.sendMessage({ type: MSG.TOGGLE_UNBLOCK_RULES, enabled: e.target.checked });
    showToast(e.target.checked ? '已开启 iframe 嵌入解锁规则' : '已关闭 iframe 嵌入解锁规则');
  });
  $('btn-toggle-theme').addEventListener('click', () => {
    store.update((d) => { d.theme = d.theme === 'dark' ? 'light' : 'dark'; }, { reason: 'tabs-only' });
  });
  $('btn-export-json').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(store.getState(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `panebox-v2-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('配置已导出');
  });
  $('btn-import-json').addEventListener('click', () => $('import-file-input').click());
  $('import-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed.workspaces) || parsed.workspaces.length === 0) {
        throw new Error('无效的配置文件');
      }
      maximizedPaneId = null;
      lastLayoutSignature = '';
      store.replaceState(parsed);
      $('settings-modal').classList.add('hidden');
      showToast('配置导入并清洗成功');
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  // 空间表单
  $('ws-icon-picker').addEventListener('click', (e) => {
    const btn = e.target.closest('.vec-opt');
    if (!btn) return;
    document.querySelectorAll('#ws-icon-picker .vec-opt').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });

  $('workspace-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('ws-name-input').value.trim();
    if (!name) return;
    const ic = document.querySelector('#ws-icon-picker .vec-opt.active')?.dataset.icon || 'layout-dashboard';

    store.update((draft) => {
      if (editingWorkspaceId) {
        const target = draft.workspaces.find((w) => w.id === editingWorkspaceId);
        if (target) {
          target.name = name.slice(0, 24);
          target.icon = ic;
        }
      } else {
        const newWs = createWorkspace(name, ic);
        draft.workspaces.push(newWs);
        draft.activeWorkspaceId = newWs.id;
        maximizedPaneId = null;
        lastLayoutSignature = '';
      }
    });
    $('workspace-modal').classList.add('hidden');
  });

  // 吸入弹窗
  $('absorb-search').addEventListener('input', (e) => renderAbsorbList(e.target.value));
  $('absorb-select-all').addEventListener('change', (e) => {
    document.querySelectorAll('.js-absorb-check').forEach((chk) => { chk.checked = e.target.checked; });
  });
  $('btn-confirm-absorb').addEventListener('click', async () => {
    const checks = Array.from(document.querySelectorAll('.js-absorb-check:checked'));
    if (checks.length === 0) {
      showToast('请先勾选至少一个标签页');
      return;
    }
    const selectedIds = new Set(checks.map((c) => Number(c.value)));
    await absorbBrowserTabs(cachedBrowserTabs.filter((t) => selectedIds.has(t.id)), $('absorb-close-origin').checked);
    $('absorb-modal').classList.add('hidden');
  });

  // 点击空白关闭浮层
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.context-menu')
      && !e.target.closest('.dropdown-panel')
      && !e.target.closest('.omnibox-popover')
      && !e.target.closest('.children-popover')
      && !e.target.closest('#btn-omnibox')
      && !e.target.closest('#btn-ws-dropdown')
      && !e.target.closest('#btn-nav-home')
      && !e.target.closest('#btn-more-menu')
      && !e.target.closest('.active-child-tab.current')
      && !e.target.closest('.child-count-btn')) {
      closeFloatingMenus();
    }
  });

  // 无遮罩兜底：当焦点从顶栏浮层切进任意跨域 iframe（含未注入脚本的页面）或其他窗口时自动收起浮层
  // 排除原生 <select>（如切换 Omnibox 搜索引擎下拉框）避免误关
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (hasOpenFloatingMenu() && document.activeElement?.tagName !== 'SELECT') {
        closeFloatingMenus();
      }
    }, 0);
  });

  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.close || btn.closest('.modal-backdrop')?.id;
      if (targetId) $(targetId).classList.add('hidden');
    });
  });

  // 快捷键（Ctrl+L 万能搜索，Alt+K 命令面板，Alt+0 切换起始首页）
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.code === 'KeyK') {
      e.preventDefault();
      palette.isOpen ? palette.close() : palette.open();
    } else if (e.altKey && e.code === 'Digit0') {
      e.preventDefault();
      isStartPageVisible ? leaveStartPage() : enterStartPage();
    } else if ((e.altKey && e.code === 'KeyN') || ((e.ctrlKey || e.metaKey) && e.code === 'KeyL')) {
      e.preventDefault();
      closeFloatingMenus();
      appEl.classList.add('bar-pinned-open');
      omnibox.open($('btn-omnibox'));
    } else if (e.altKey && e.code === 'KeyH') {
      e.preventDefault();
      toggleAutoHideBar();
    } else if (e.key === 'Escape') {
      closeFloatingMenus();
      if (palette.isOpen) palette.close();
      document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
    }
  });

  document.addEventListener('fullscreenchange', () => {
    renderShellFlags();
    setTimeout(() => iframeManager.scheduleSyncRects(), 80);
  });

  window.addEventListener('beforeunload', () => {
    chrome.runtime.sendMessage({ type: MSG.SAVE_WINDOW_BOUNDS }).catch(() => {});
  });
}

/**
 * 将重复的子页无缝合并至已存在的规范页（重映射所有窗格引用并释放冗余 iframe）
 */
function mergeDuplicatePageInto(dupPageId, keepPageId, wsId, betterTitle = '') {
  if (!dupPageId || !keepPageId || dupPageId === keepPageId) return;
  // 若待销毁的重复页正有未保存编辑，反转为保留编辑页，绝不丢稿！
  if (iframeManager.hasUnsavedEdit(dupPageId) && !iframeManager.hasUnsavedEdit(keepPageId)) {
    return mergeDuplicatePageInto(keepPageId, dupPageId, wsId, betterTitle);
  }
  if (iframeManager.hasUnsavedEdit(dupPageId)) return;
  iframeManager.disposePage(dupPageId);
  iframeManager.wakePage(keepPageId);

  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === wsId);
    if (!dws) return;
    const keepPage = dws.pages.find((p) => p.id === keepPageId);
    if (!keepPage) return;

    if (betterTitle && !isGenericPageTitle(betterTitle) && (isGenericPageTitle(keepPage.title) || keepPage.title === getHostname(keepPage.url))) {
      keepPage.title = betterTitle;
    }
    keepPage.lastVisitedAt = Date.now();

    // 把原本显示 dupPageId 的所有窗格无缝切到 keepPageId
    for (const pane of collectPanes(dws.layout)) {
      if (pane.pageId === dupPageId) {
        dws.layout = assignPageToPane(dws.layout, pane.id, keepPageId);
      }
    }

    dws.pages = dws.pages
      .filter((p) => p.id !== dupPageId)
      .map((p) => (p.parentPageId === dupPageId ? { ...p, parentPageId: keepPageId } : p));
  });
}

/**
 * 页面无交互落地规范化：
 * 1) 若临时子页落地后的规范 URL 命中了已有页面（如「水滴」中转页实际落地为「在线服务总结_v2」），自动合并去重！
 * 2) 否则若临时子页 URL 从旧中转链落地到了规范链，静默同步其规范 URL 以保证后续精准去重。
 */
function reconcileLandedPage(pageId, landedUrl, landedTitle = '') {
  const normalized = normalizeUrl(landedUrl);
  if (!normalized || isAuthUrl(normalized)) return;

  const found = store.findPageById(pageId);
  if (!found) return;
  const { page, workspace } = found;
  if (!page.isTemp && !page.parentPageId) return;

  const nextKey = dedupKey(normalized);
  const cleanTitle = cleanPageTitle(landedTitle);
  const { getRootId } = buildLineageTree(workspace.pages);
  const myRootId = getRootId(pageId);

  // 仅在同一根看板子树内检查是否命中已存在的重复页（不误合并其他独立主标签或别的看板的子页）
  const dupTarget = workspace.pages.find((p) => (
    p.id !== pageId
    && getRootId(p.id) === myRootId
    && dedupKey(p.url) === nextKey
  ));
  if (dupTarget) {
    mergeDuplicatePageInto(pageId, dupTarget.id, workspace.id, cleanTitle);
    showToast(`已自动合并重复页面「${cleanPageTitle(dupTarget.title)}」`);
    return;
  }

  // 若是临时子页且落地 URL 更规范，静默同步（同步更新 iframeManager.entry.url 防止重载）
  if (dedupKey(page.url) !== nextKey) {
    iframeManager.syncEntryCanonicalUrl(pageId, normalized);
    store.update((draft) => {
      const target = draft.workspaces.find((w) => w.id === workspace.id)?.pages.find((p) => p.id === pageId);
      if (target) target.url = normalized;
    }, { reason: 'tabs-only' });
  }
}

function upgradeGenericTitleIfNeeded(pageId, rawTitle) {
  const cleaned = cleanPageTitle(rawTitle);
  if (!cleaned || isGenericPageTitle(cleaned)) return;

  const found = store.findPageById(pageId);
  if (!found) return;
  const { page, workspace } = found;

  const host = getHostname(page.url);
  const shouldUpgrade = !page.title
    || page.title === host
    || page.title.startsWith(`${host}/`)
    || isGenericPageTitle(page.title);

  if (shouldUpgrade) {
    // 若升级为真实标题后，发现同一根看板子树内已有同源同名子页（如「水滴」真实标题就是「在线服务总结_v2」），立刻合并去重！
    if (page.parentPageId) {
      const { getRootId } = buildLineageTree(workspace.pages);
      const myRootId = getRootId(pageId);
      const hostLower = getHostname(page.url).toLowerCase();
      const titleLower = cleaned.toLowerCase();
      const myStrongId = extractStrongUniqueId(page.url);
      const sameTitleDup = workspace.pages.find((p) => {
        if (p.id === pageId || !p.parentPageId || getRootId(p.id) !== myRootId) return false;
        if (getHostname(p.url).toLowerCase() !== hostLower) return false;
        if (cleanPageTitle(p.title, '').toLowerCase() !== titleLower) return false;
        const otherStrongId = extractStrongUniqueId(p.url);
        return !myStrongId || !otherStrongId || myStrongId === otherStrongId;
      });
      if (sameTitleDup) {
        mergeDuplicatePageInto(pageId, sameTitleDup.id, workspace.id, cleaned);
        showToast(`已自动合并重复页面「${cleaned}」`);
        return;
      }
    }

    store.update((draft) => {
      const p = draft.workspaces.find((w) => w.id === workspace.id)?.pages.find((x) => x.id === pageId);
      if (p) p.title = cleaned;
    }, { reason: 'tabs-only' });
  }
}

async function bootstrap() {
  hydrateStaticIcons();
  await store.init();

  omnibox = new SmartOmnibox({
    popoverEl: $('omnibox-popover'),
    inputEl: $('omnibox-input'),
    listEl: $('omnibox-list'),
    engineSelectEl: $('omnibox-engine'),
    footHintEl: $('omnibox-foot-hint'),
    store,
    onOpenUrl: (url, title) => addPageToActiveWorkspace(url, title, null, 'center'),
    onJumpPage: (wsId, pageId) => openPageInWorkspace(wsId, pageId),
    onEngineChange: (engine) => store.update((d) => { d.searchEngine = engine; }, { reason: 'tabs-only' }),
    onClose: () => appEl.classList.remove('bar-pinned-open')
  });

  startPage = new StartPageView({
    rootEl: startPageEl,
    store,
    iframeManager,
    actions: {
      onOpenPage: (wsId, pageId) => openPageInWorkspace(wsId, pageId),
      onOpenUrl: (url, title) => addPageToActiveWorkspace(url, title, null, 'center'),
      onEnterWorkspace: () => leaveStartPage(),
      onOpenAbsorb: () => openAbsorbModal(),
      onOpenSettings: () => openSettingsModal(),
      onEngineChange: (engine) => store.update((d) => { d.searchEngine = engine; }, { reason: 'tabs-only' }),
      onChangeWallpaper: (wpId, customBg) => {
        store.update((d) => {
          d.startPageWallpaper = wpId;
          if (typeof customBg === 'string') d.startPageCustomBg = customBg;
        }, { reason: 'tabs-only', immediate: true });
        startPage.render();
      },
      onToast: (msg) => showToast(msg)
    }
  });

  palette = new CommandPalette({
    modalEl: $('palette-modal'),
    inputEl: $('palette-input'),
    listEl: $('palette-list'),
    store,
    actions: {
      openPage: (wsId, pageId) => openPageInWorkspace(wsId, pageId),
      absorbSingleTab: (tab) => absorbBrowserTabs([tab], true),
      split: (dir) => { leaveStartPage(); splitActiveWithPage(dir, null); },
      cleanTempPages: () => cleanTemporaryPages(store.getActiveWorkspace()?.id),
      openSnapshotModal: () => openArchiveModal('snapshots'),
      restoreSnapshot: (snapId) => {
        const res = restoreSnapshotToWorkspace(store.getState(), snapId);
        if (res.workspace) {
          isStartPageVisible = false;
          startPage?.hide();
          maximizedPaneId = null;
          lastLayoutSignature = '';
          store.replaceState(res.state);
          showToast(`已复活专题「${res.workspace.name}」`);
        }
      },
      reviveArchivedPage: (arc) => addPageToActiveWorkspace(arc.url, arc.title, null, 'center', arc.favIconUrl),
      sleepAllBackground: () => {
        showToast(formatSleepBackgroundToast(iframeManager.sleepAllBackground(store.getState())));
      },
      toggleStartPage: () => (isStartPageVisible ? leaveStartPage() : enterStartPage()),
      toggleFullscreen: () => toggleFullscreen(),
      toggleAutoHide: () => toggleAutoHideBar(),
      openSettings: (section = '') => openSettingsModal(section)
    }
  });

  store.subscribe((_state, reason) => {
    // 外部入口（如 Popup 一键吸入 / 右键菜单 / 后台域名传送）注入页面时，若当前停留在起始首页则自动切入展示
    if (reason === 'external' && isStartPageVisible) {
      const ws = store.getActiveWorkspace();
      const hasVisible = ws && collectPanes(ws.layout).some((p) => Boolean(p.pageId));
      if (hasVisible) {
        isStartPageVisible = false;
        clearTimeout(prewarmTimer);
        startPage?.hide();
        lastLayoutSignature = '';
      }
    }
    renderAll(reason);
    if (isStartPageVisible) startPage?.render();
  });
  bindEvents();

  // 零 IPC 阻塞首帧渲染：开启起始首页时 0ms 秒开首页且 0 重型 iframe 挂载，彻底告别启动白屏！
  if (store.getState()?.startPageEnabled !== false) {
    isStartPageVisible = true;
    renderAll('full');
    startPage.show();
    scheduleStartPagePrewarm();
  } else {
    renderAll('full');
  }

  const scheduleIdle = window.requestIdleCallback || ((fn) => setTimeout(fn, 120));
  scheduleIdle(() => {
    chrome.runtime.sendMessage({ type: MSG.GET_WINDOW_INFO })
      .then((info) => { currentWindowType = info?.windowType || 'normal'; })
      .catch(() => {});
    runAutoArchiveExpiredTempPages();
  });

  setInterval(runAutoArchiveExpiredTempPages, 30 * 60 * 1000);
}

bootstrap();
