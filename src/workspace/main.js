// PaneBox 工作台主协调器：连接 Store、IframeManager、DropZone、CommandPalette 与精简顶栏 UI

import {
  MSG,
  REFRESH_PRESETS,
  ALIVE_LIMIT_PRESETS,
  WORKSPACE_ICONS
} from '../shared/constants.js';
import {
  normalizeUrl,
  isAbsorbableUrl,
  getHostname,
  formatRefreshLabel,
  escapeHtml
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
import { createWorkspace } from '../shared/state-schema.js';
import { WorkspaceStore } from './store.js';
import { IframeManager } from './iframe-manager.js';
import { attachPaneDropZone } from './drop-zone.js';
import { CommandPalette } from './command-palette.js';

const $ = (id) => document.getElementById(id);

const appEl = $('app');
const workspaceStripEl = $('workspace-strip');
const pageStripEl = $('page-strip');
const layoutRootEl = $('layout-root');
const stageHostEl = $('stage-host');
const iframeStageEl = $('iframe-stage');
const ctxMenuEl = $('ctx-menu');
const moreMenuEl = $('more-menu');
const quickAddPopoverEl = $('quick-add-popover');

const store = new WorkspaceStore();
const iframeManager = new IframeManager({
  stageHostEl,
  layoutRootEl,
  iframeStageEl,
  onLifecycleChange: () => {
    // 加载完成 / LRU 自动休眠时仅轻量更新顶栏状态与内存统计，绝不重绘布局树
    renderPageStrip();
    updateMemoryStatsUI();
  }
});

let maximizedPaneId = null;
let editingWorkspaceId = null;
let currentWindowType = 'normal';
let toastTimer = null;
let cachedBrowserTabs = [];
let palette = null;

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
}

function closeFloatingMenus() {
  ctxMenuEl.classList.add('hidden');
  moreMenuEl.classList.add('hidden');
  quickAddPopoverEl.classList.add('hidden');
  appEl.classList.remove('bar-pinned-open');
}

function updateMemoryStatsUI() {
  const state = store.getState();
  if (!state) return;
  const stats = iframeManager.getStats(state);
  $('memory-stats-row').textContent = `保活运行 ${stats.aliveCount} 页 · 休眠 ${stats.sleepingCount} 页 · 总计 ${stats.totalPages} 页`;
  const limitLabel = state.maxAlivePages > 0 ? `${state.maxAlivePages} 页` : '不限制';
  $('menu-alive-limit').textContent = `🧠 内存自动休眠上限：${limitLabel}`;
}

function renderShellFlags() {
  const state = store.getState();
  document.body.dataset.theme = state.theme || 'light';
  appEl.classList.toggle('auto-hide-bar', Boolean(state.autoHideBar));
  $('btn-auto-hide').classList.toggle('active', Boolean(state.autoHideBar));
  $('btn-auto-hide').textContent = state.autoHideBar ? '⌄' : '⌃';
  updateMemoryStatsUI();
}

function renderWindowSwitchButton() {
  const btn = $('btn-window-switch');
  if (currentWindowType === 'popup') {
    btn.classList.add('is-app-mode');
    btn.textContent = '🌐 主浏览器';
    btn.title = '一键切回带其他标签页的主浏览器窗口（保留底部任务栏）';
  } else {
    btn.classList.remove('is-app-mode');
    btn.textContent = '🪟 隐藏地址栏';
    btn.title = '切换为无地址栏、无书签栏的纯净独立最大化窗口（完整保留底部 Windows 任务栏）';
  }
}

/**
 * 渲染顶部容器胶囊条
 */
function renderWorkspaces() {
  const state = store.getState();
  const activeWs = store.getActiveWorkspace();
  workspaceStripEl.innerHTML = '';

  for (const ws of state.workspaces) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `ws-chip ${ws.id === activeWs?.id ? 'active' : ''}`;
    chip.title = `${ws.name}（右键编辑或删除）`;
    chip.innerHTML = `
      <span>${escapeHtml(ws.icon || '📊')}</span>
      <span>${escapeHtml(ws.name)}</span>
      <span class="ws-chip-count">${ws.pages.length}</span>
    `;

    chip.addEventListener('click', () => {
      if (state.activeWorkspaceId !== ws.id) {
        maximizedPaneId = null;
        store.update((draft) => {
          draft.activeWorkspaceId = ws.id;
        });
      }
    });

    chip.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, [
        { label: '✎ 重命名 / 换图标', onClick: () => openWorkspaceModal(ws) },
        ...(state.workspaces.length > 1
          ? [{ label: '✕ 删除此容器', danger: true, onClick: () => deleteWorkspace(ws.id) }]
          : [])
      ]);
    });

    workspaceStripEl.appendChild(chip);
  }
}

/**
 * 渲染顶部页面标签条（支持拖拽排序、拖入窗格分裂、双击改名、中键休眠、右键全菜单）
 */
function renderPageStrip() {
  const ws = store.getActiveWorkspace();
  pageStripEl.innerHTML = '';
  if (!ws) return;

  if (ws.pages.length === 0) {
    pageStripEl.innerHTML = '<span class="page-strip-empty">点击 + 粘贴网址，或点 ⬇ 吸入已打开的 BI / 飞书标签页</span>';
    return;
  }

  const visiblePageIds = new Set(collectPanes(ws.layout).map((p) => p.pageId).filter(Boolean));

  ws.pages.forEach((page, index) => {
    const isSleeping = iframeManager.isSleeping(page.id);
    const isLoading = iframeManager.isLoading(page.id);
    const isLive = iframeManager.isAlive(page.id);
    const inView = visiblePageIds.has(page.id);

    const tab = document.createElement('div');
    tab.className = `page-tab ${inView ? 'in-view' : ''} ${isSleeping ? 'sleeping' : ''}`;
    tab.draggable = true;
    tab.dataset.pageId = page.id;
    tab.title = `${page.title}\n${page.url}\n单击切换 · 双击改名 · 中键休眠 · 拖到窗格边缘自动分裂`;

    const firstChar = (page.title || getHostname(page.url) || 'W').slice(0, 1).toUpperCase();
    let leadingHtml = '';
    if (isLoading) {
      leadingHtml = '<span class="page-spinner" title="正在加载..."></span>';
    } else if (page.favIconUrl) {
      leadingHtml = `<img class="page-favicon" src="${escapeHtml(page.favIconUrl)}" alt="" />`;
    } else {
      leadingHtml = `<span class="page-favicon-fallback">${escapeHtml(firstChar)}</span>`;
    }

    tab.innerHTML = `
      ${leadingHtml}
      ${page.pinned ? '<span class="page-pin-mark" title="已钉住，不参与自动休眠">📌</span>' : ''}
      <span class="page-tab-title">${escapeHtml(page.title)}</span>
      ${isLive && !isLoading ? '<span class="page-live-dot" title="后台保活中"></span>' : ''}
      <button class="page-tab-close" title="移除页面">✕</button>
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

    // 拖拽：既可用于顶栏排序，也可直接拖入下方窗格触发五区自动分裂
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
      const fromIdxRaw = e.dataTransfer.getData('application/x-panebox-tab-index');
      if (fromIdxRaw === '') return;
      e.preventDefault();
      const fromIdx = Number(fromIdxRaw);
      if (Number.isInteger(fromIdx) && fromIdx !== index && fromIdx >= 0 && fromIdx < ws.pages.length) {
        store.update((draft) => {
          const targetWs = draft.workspaces.find((w) => w.id === ws.id);
          if (!targetWs) return;
          const [moved] = targetWs.pages.splice(fromIdx, 1);
          targetWs.pages.splice(index, 0, moved);
        }, { reason: 'tabs-only' });
      }
    });

    // 单击切换 / 关闭按钮
    tab.addEventListener('click', (e) => {
      if (e.target.closest('.page-tab-close')) {
        e.stopPropagation();
        deletePage(page.id);
        return;
      }
      openPageInWorkspace(ws.id, page.id);
    });

    // 双击原地改名
    tab.addEventListener('dblclick', (e) => {
      if (e.target.closest('.page-tab-close')) return;
      promptRenamePage(ws.id, page);
    });

    // 鼠标中键快速休眠 / 唤醒
    tab.addEventListener('auxclick', (e) => {
      if (e.button === 1) {
        e.preventDefault();
        if (isSleeping) {
          iframeManager.wakePage(page.id);
          renderAll();
        } else {
          iframeManager.sleepPage(page.id);
          renderAll();
          showToast(`「${page.title}」已休眠释放内存`);
        }
      }
    });

    // 右键菜单
    tab.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      openContextMenu(e.clientX, e.clientY, [
        { label: '◫ 向右分屏打开', onClick: () => splitActiveWithPage('right', page.id) },
        { label: '⬓ 向下分屏打开', onClick: () => splitActiveWithPage('bottom', page.id) },
        { divider: true },
        {
          label: '↻ 立即刷新',
          onClick: () => {
            iframeManager.wakePage(page.id);
            iframeManager.reloadPage(page.id);
            renderAll();
          }
        },
        {
          label: `⏱ 定时刷新（当前：${formatRefreshLabel(page.refreshSec)}）`,
          onClick: () => cyclePageRefresh(ws.id, page.id)
        },
        {
          label: page.pinned ? '📌 取消钉住（允许自动休眠）' : '📌 钉住保活（不自动休眠）',
          onClick: () => {
            store.update((draft) => {
              const target = draft.workspaces.find((w) => w.id === ws.id)?.pages.find((p) => p.id === page.id);
              if (target) target.pinned = !target.pinned;
            }, { reason: 'tabs-only' });
            showToast(page.pinned ? '已取消钉住' : '已钉住，该看板不会被自动休眠');
          }
        },
        { label: '✎ 自定义简短别名', onClick: () => promptRenamePage(ws.id, page) },
        {
          label: isSleeping ? '⚡ 唤醒页面' : '💤 休眠释放内存',
          onClick: () => {
            if (isSleeping) {
              iframeManager.wakePage(page.id);
            } else {
              iframeManager.sleepPage(page.id);
              showToast(`「${page.title}」已休眠`);
            }
            renderAll();
          }
        },
        {
          label: '↗ 在独立标签页打开',
          onClick: () => chrome.tabs.create({ url: page.url, active: true })
        },
        { divider: true },
        { label: '✕ 移除此页面', danger: true, onClick: () => deletePage(page.id) }
      ]);
    });

    pageStripEl.appendChild(tab);
  });
}

function promptRenamePage(wsId, page) {
  const nextName = prompt('为该页面设置简短别名：', page.title);
  if (nextName && nextName.trim()) {
    store.update((draft) => {
      const target = draft.workspaces.find((w) => w.id === wsId)?.pages.find((p) => p.id === page.id);
      if (target) target.title = nextName.trim().slice(0, 80);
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
  showToast(nextSec ? `已设为每 ${formatRefreshLabel(nextSec)} 自动刷新（仅可见时刷新）` : '已关闭定时刷新');
}

function openPageInWorkspace(wsId, pageId, targetPaneId = null) {
  iframeManager.wakePage(pageId);
  store.update((draft) => {
    draft.activeWorkspaceId = wsId;
    const ws = draft.workspaces.find((w) => w.id === wsId);
    if (!ws) return;
    const paneId = targetPaneId || ws.activePaneId || collectPanes(ws.layout)[0]?.id;
    if (paneId) {
      ws.layout = assignPageToPane(ws.layout, paneId, pageId);
      ws.activePaneId = paneId;
    }
  });
}

function addPageToActiveWorkspace(rawUrl, title = '', targetPaneId = null, zone = 'center', favIconUrl = '') {
  const url = normalizeUrl(rawUrl);
  if (!url) {
    showToast('请输入有效的 http(s) 网址');
    return null;
  }

  let resultPage = null;
  store.update((draft) => {
    const ws = draft.workspaces.find((w) => w.id === draft.activeWorkspaceId) || draft.workspaces[0];
    if (!ws) return;

    let page = ws.pages.find((p) => p.url === url);
    if (!page) {
      page = {
        id: uid('pg'),
        title: String(title || getHostname(url)).trim().slice(0, 80),
        url,
        favIconUrl,
        refreshSec: 0,
        pinned: false,
        createdAt: Date.now()
      };
      ws.pages.push(page);
    }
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
 * 渲染主舞台分屏布局树
 */
function renderLayout() {
  const ws = store.getActiveWorkspace();
  layoutRootEl.innerHTML = '';
  if (!ws) return;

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
  if (node.type === 'pane') {
    return buildPaneElement(ws, node, false);
  }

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

  // 高性能 rAF 合并拖拽分割线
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

  // 挂载 VS Code 级五区拖拽分屏热区
  attachPaneDropZone(paneEl, pane.id, handlePaneDrop);

  // 多窗格超薄 26px 控制条（单窗格由 CSS 自动隐藏，占 0px）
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
    opt.textContent = p.title;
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
    badge.textContent = `⏱ ${formatRefreshLabel(page.refreshSec)}`;
    titleWrap.appendChild(badge);
  }

  const controls = document.createElement('div');
  controls.className = 'pane-controls';

  if (page) {
    controls.appendChild(makePaneBtn('↻', '刷新当前页面', () => {
      iframeManager.wakePage(page.id);
      iframeManager.reloadPage(page.id);
    }));
    controls.appendChild(makePaneBtn('↗', '在独立浏览器标签页打开', () => {
      chrome.tabs.create({ url: page.url, active: true });
    }));
  }

  controls.appendChild(makePaneBtn('◫', '向右分裂', () => {
    maximizedPaneId = null;
    store.update((draft) => {
      const dws = draft.workspaces.find((w) => w.id === ws.id);
      if (!dws) return;
      const res = splitPane(dws.layout, pane.id, 'right', null);
      dws.layout = res.layout;
      if (res.newPaneId) dws.activePaneId = res.newPaneId;
    });
  }));

  controls.appendChild(makePaneBtn('⬓', '向下分裂', () => {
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
    controls.appendChild(makePaneBtn(isMaximized ? '❐' : '⛶', isMaximized ? '还原分屏' : '临时最大化此窗格', () => {
      maximizedPaneId = isMaximized ? null : pane.id;
      renderLayout();
    }));
  }

  if (totalPanes > 1 || page) {
    controls.appendChild(makePaneBtn('✕', totalPanes > 1 ? '关闭此窗格' : '清空窗格', () => {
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
        <div class="empty-pane-icon">◫</div>
        <h4>把 BI 看板或飞书文档放进这里</h4>
        <p>粘贴网址回车、将顶部标签拖到边缘自动分裂，或按 <strong>Alt+K</strong> 直接搜索并吸入浏览器打开中的标签页。</p>
        <form class="empty-pane-form">
          <input type="text" placeholder="输入或粘贴网址，例如 https://..." autocomplete="off" />
          <button type="submit" class="btn-primary">打开</button>
        </form>
        <button type="button" class="btn-secondary js-absorb-here">⬇ 跨窗口批量吸入浏览器标签页</button>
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
  } else if (isSleeping) {
    viewport.innerHTML = `
      <div class="empty-pane">
        <div class="empty-pane-icon">💤</div>
        <h4>${escapeHtml(page.title)} 已休眠省内存</h4>
        <p>休眠状态零内存占用，点击下方按钮立即唤醒并恢复加载。</p>
        <button type="button" class="btn-primary js-wake-btn">⚡ 立即唤醒页面</button>
      </div>
    `;
    viewport.querySelector('.js-wake-btn').addEventListener('click', () => {
      iframeManager.wakePage(page.id);
      renderAll();
    });
  }

  paneEl.appendChild(viewport);
  return paneEl;
}

function makePaneBtn(text, title, onClick, extraClass = '') {
  const btn = document.createElement('button');
  btn.className = `pane-btn ${extraClass}`;
  btn.textContent = text;
  btn.title = title;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
  return btn;
}

function deletePage(pageId) {
  const ws = store.getActiveWorkspace();
  if (!ws) return;
  iframeManager.sleepPage(pageId);
  iframeManager.wakePage(pageId); // 仅移除 sleepingIds 记录
  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === ws.id);
    if (!dws) return;
    dws.pages = dws.pages.filter((p) => p.id !== pageId);
    dws.layout = clearPageFromLayout(dws.layout, pageId);
  });
}

function deleteWorkspace(wsId) {
  const state = store.getState();
  if (state.workspaces.length <= 1) return;
  const target = state.workspaces.find((w) => w.id === wsId);
  if (!target) return;
  if (!confirm(`确定删除容器「${target.name}」及其内部 ${target.pages.length} 个页面吗？`)) return;

  maximizedPaneId = null;
  store.update((draft) => {
    draft.workspaces = draft.workspaces.filter((w) => w.id !== wsId);
    if (draft.activeWorkspaceId === wsId) {
      draft.activeWorkspaceId = draft.workspaces[0].id;
    }
  });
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
    btn.textContent = item.label;
    btn.addEventListener('click', () => {
      closeFloatingMenus();
      item.onClick();
    });
    ctxMenuEl.appendChild(btn);
  }

  ctxMenuEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');

  const menuRect = ctxMenuEl.getBoundingClientRect();
  const left = Math.min(x, window.innerWidth - menuRect.width - 8);
  const top = Math.min(y, window.innerHeight - menuRect.height - 8);
  ctxMenuEl.style.left = `${Math.max(8, left)}px`;
  ctxMenuEl.style.top = `${Math.max(8, top)}px`;
}

function openWorkspaceModal(ws = null) {
  editingWorkspaceId = ws ? ws.id : null;
  $('ws-modal-title').textContent = ws ? '编辑容器空间' : '新建容器空间';
  $('ws-name-input').value = ws ? ws.name : '';

  const picker = $('ws-icon-picker');
  picker.innerHTML = '';
  const activeIcon = ws?.icon || WORKSPACE_ICONS[0];
  for (const ic of WORKSPACE_ICONS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `emoji-opt ${ic === activeIcon ? 'active' : ''}`;
    btn.dataset.icon = ic;
    btn.textContent = ic;
    picker.appendChild(btn);
  }

  $('workspace-modal').classList.remove('hidden');
  setTimeout(() => $('ws-name-input').focus(), 25);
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
  setTimeout(() => $('absorb-search').focus(), 25);
}

function renderAbsorbList(keyword) {
  const listEl = $('absorb-tab-list');
  const kw = keyword.trim().toLowerCase();
  const filtered = cachedBrowserTabs.filter((t) =>
    !kw || (t.title || '').toLowerCase().includes(kw) || (t.url || '').toLowerCase().includes(kw)
  );

  if (filtered.length === 0) {
    listEl.innerHTML = '<div style="text-align:center;padding:24px;color:var(--text-muted)">浏览器里暂无其他可吸入的网页标签页</div>';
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

  let firstPageId = null;
  store.update((draft) => {
    const dws = draft.workspaces.find((w) => w.id === ws.id);
    if (!dws) return;

    for (const t of tabs) {
      const url = normalizeUrl(t.url);
      if (!url) continue;
      let page = dws.pages.find((p) => p.url === url);
      if (!page) {
        page = {
          id: uid('pg'),
          title: String(t.title || getHostname(url)).trim().slice(0, 80),
          url,
          favIconUrl: t.favIconUrl || '',
          refreshSec: 0,
          pinned: false,
          createdAt: Date.now()
        };
        dws.pages.push(page);
      }
      if (!firstPageId) firstPageId = page.id;
    }

    if (firstPageId) {
      iframeManager.wakePage(firstPageId);
      const targetPane = dws.activePaneId || collectPanes(dws.layout)[0]?.id;
      if (targetPane) {
        dws.layout = assignPageToPane(dws.layout, targetPane, firstPageId);
        dws.activePaneId = targetPane;
      }
    }
  }, { immediate: true });

  if (closeOrigin) {
    try {
      await chrome.tabs.remove(tabs.map((t) => t.id));
    } catch {
      // 忽略已关闭标签
    }
  }
  showToast(`已吸入 ${tabs.length} 个页面到「${ws.name}」`);
}

async function syncUnblockStatusUI() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_UNBLOCK_STATUS }).catch(() => null);
  const enabled = res?.ok ? res.enabled : true;
  $('unblock-dot').classList.toggle('active', enabled);
  $('unblock-label').textContent = enabled ? 'iframe 嵌入解锁：已开启' : 'iframe 嵌入解锁：已关闭';
  $('menu-unblock').dataset.enabled = enabled ? '1' : '0';
}

function openQuickAddPopover() {
  closeFloatingMenus();
  const rect = $('btn-quick-add').getBoundingClientRect();
  quickAddPopoverEl.style.left = `${Math.max(12, Math.min(rect.left - 160, window.innerWidth - 402))}px`;
  quickAddPopoverEl.classList.remove('hidden');
  appEl.classList.add('bar-pinned-open');
  setTimeout(() => $('quick-url-input').focus(), 20);
}

function toggleAutoHideBar() {
  store.update((draft) => {
    draft.autoHideBar = !draft.autoHideBar;
  });
  iframeManager.scheduleSyncRects();
  showToast(store.getState().autoHideBar ? '已开启顶栏自动隐藏（鼠标碰屏幕顶边滑出）' : '已固定显示顶栏');
}

function renderAll(reason = 'full') {
  renderShellFlags();
  if (reason === 'ratio-only' || reason === 'focus-only') {
    iframeManager.scheduleSyncRects();
    return;
  }
  renderWorkspaces();
  renderPageStrip();
  if (reason === 'tabs-only') {
    iframeManager.syncRefreshTimers(store.getState());
    return;
  }
  renderLayout();
}

function bindEvents() {
  // 滚轮横向滑动页面标签条
  pageStripEl.addEventListener('wheel', (e) => {
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      pageStripEl.scrollLeft += e.deltaY;
      e.preventDefault();
    }
  }, { passive: false });

  // 顶栏按钮
  $('btn-new-workspace').addEventListener('click', () => openWorkspaceModal(null));
  $('btn-quick-add').addEventListener('click', (e) => {
    e.stopPropagation();
    openQuickAddPopover();
  });
  $('btn-open-absorb').addEventListener('click', openAbsorbModal);
  $('btn-open-palette').addEventListener('click', () => palette.open());
  $('btn-split-h').addEventListener('click', () => splitActiveWithPage('right', null));
  $('btn-split-v').addEventListener('click', () => splitActiveWithPage('bottom', null));
  $('btn-auto-hide').addEventListener('click', toggleAutoHideBar);

  // 智能窗口切换：普通标签页 -> 无地址栏纯净独立窗口（保留底部任务栏）；纯净窗口 -> 切回主浏览器
  $('btn-window-switch').addEventListener('click', async () => {
    if (currentWindowType === 'popup') {
      await chrome.runtime.sendMessage({ type: MSG.FOCUS_MAIN_BROWSER });
    } else {
      await store.flush();
      await chrome.runtime.sendMessage({ type: MSG.DETACH_TO_APP_WINDOW });
    }
  });

  // 更多菜单
  $('btn-more-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = moreMenuEl.classList.contains('hidden');
    closeFloatingMenus();
    if (isHidden) {
      updateMemoryStatsUI();
      moreMenuEl.style.right = '8px';
      moreMenuEl.style.top = '42px';
      moreMenuEl.classList.remove('hidden');
      appEl.classList.add('bar-pinned-open');
    }
  });

  $('menu-sleep-bg').addEventListener('click', () => {
    closeFloatingMenus();
    const count = iframeManager.sleepAllBackground(store.getState());
    showToast(count > 0 ? `已休眠 ${count} 个后台页面，释放内存` : '当前没有可休眠的后台页面');
  });

  $('menu-alive-limit').addEventListener('click', () => {
    let nextLimit = 6;
    store.update((draft) => {
      const idx = ALIVE_LIMIT_PRESETS.indexOf(draft.maxAlivePages);
      draft.maxAlivePages = ALIVE_LIMIT_PRESETS[(idx + 1) % ALIVE_LIMIT_PRESETS.length];
      nextLimit = draft.maxAlivePages;
    }, { reason: 'tabs-only' });
    iframeManager.syncStage(store.getState(), store.getActiveWorkspace(), maximizedPaneId);
    updateMemoryStatsUI();
    showToast(nextLimit > 0 ? `自动休眠上限已设为最多同时保活 ${nextLimit} 页` : '已设为不限制后台保活数量');
  });

  $('menu-theme').addEventListener('click', () => {
    closeFloatingMenus();
    store.update((draft) => {
      draft.theme = draft.theme === 'dark' ? 'light' : 'dark';
    }, { reason: 'tabs-only' });
  });

  $('menu-unblock').addEventListener('click', async () => {
    const current = $('menu-unblock').dataset.enabled === '1';
    await chrome.runtime.sendMessage({ type: MSG.TOGGLE_UNBLOCK_RULES, enabled: !current });
    await syncUnblockStatusUI();
    closeFloatingMenus();
    showToast(!current ? '已开启 iframe 嵌入解锁规则' : '已关闭 iframe 嵌入解锁规则');
  });

  $('menu-fullscreen').addEventListener('click', () => {
    closeFloatingMenus();
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen?.().catch(() => showToast('可按 F11 进入全屏'));
    } else {
      document.exitFullscreen?.();
    }
  });

  $('menu-export').addEventListener('click', () => {
    closeFloatingMenus();
    const blob = new Blob([JSON.stringify(store.getState(), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `panebox-workspaces-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('容器布局配置已导出');
  });

  $('menu-import').addEventListener('click', () => {
    closeFloatingMenus();
    $('import-file-input').click();
  });

  $('import-file-input').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed.workspaces) || parsed.workspaces.length === 0) {
        throw new Error('无效的容器配置文件');
      }
      maximizedPaneId = null;
      store.replaceState(parsed);
      showToast('配置导入并清洗成功');
    } catch (err) {
      showToast(`导入失败：${err.message}`);
    } finally {
      e.target.value = '';
    }
  });

  $('menu-help').addEventListener('click', () => {
    closeFloatingMenus();
    $('help-modal').classList.remove('hidden');
  });

  // 快速添加网址表单
  $('quick-add-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('quick-url-input');
    if (addPageToActiveWorkspace(input.value)) {
      input.value = '';
      closeFloatingMenus();
    }
  });

  // 容器弹窗
  $('ws-icon-picker').addEventListener('click', (e) => {
    const btn = e.target.closest('.emoji-opt');
    if (!btn) return;
    document.querySelectorAll('#ws-icon-picker .emoji-opt').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });

  $('workspace-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('ws-name-input').value.trim();
    if (!name) return;
    const icon = document.querySelector('#ws-icon-picker .emoji-opt.active')?.dataset.icon || '📊';

    store.update((draft) => {
      if (editingWorkspaceId) {
        const target = draft.workspaces.find((w) => w.id === editingWorkspaceId);
        if (target) {
          target.name = name.slice(0, 24);
          target.icon = icon;
        }
      } else {
        const newWs = createWorkspace(name, icon);
        draft.workspaces.push(newWs);
        draft.activeWorkspaceId = newWs.id;
        maximizedPaneId = null;
      }
    });

    $('workspace-modal').classList.add('hidden');
  });

  // 吸入弹窗
  $('absorb-search').addEventListener('input', (e) => renderAbsorbList(e.target.value));
  $('absorb-select-all').addEventListener('change', (e) => {
    document.querySelectorAll('.js-absorb-check').forEach((chk) => {
      chk.checked = e.target.checked;
    });
  });
  $('btn-confirm-absorb').addEventListener('click', async () => {
    const checks = Array.from(document.querySelectorAll('.js-absorb-check:checked'));
    if (checks.length === 0) {
      showToast('请先勾选至少一个标签页');
      return;
    }
    const selectedIds = new Set(checks.map((c) => Number(c.value)));
    const picked = cachedBrowserTabs.filter((t) => selectedIds.has(t.id));
    await absorbBrowserTabs(picked, $('absorb-close-origin').checked);
    $('absorb-modal').classList.add('hidden');
  });

  // 点击空白关闭浮层
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.context-menu') && !e.target.closest('.popover') && !e.target.closest('#btn-more-menu') && !e.target.closest('#btn-quick-add')) {
      closeFloatingMenus();
    }
  });

  document.querySelectorAll('.modal-close').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.dataset.close || btn.closest('.modal-backdrop')?.id;
      if (targetId) $(targetId).classList.add('hidden');
    });
  });

  // 全局键盘快捷键
  window.addEventListener('keydown', (e) => {
    if (e.altKey && e.code === 'KeyK') {
      e.preventDefault();
      palette.isOpen ? palette.close() : palette.open();
    } else if (e.altKey && e.code === 'KeyH') {
      e.preventDefault();
      toggleAutoHideBar();
    } else if (e.altKey && e.code === 'KeyN') {
      e.preventDefault();
      openQuickAddPopover();
    } else if (e.key === 'Escape') {
      closeFloatingMenus();
      if (palette.isOpen) palette.close();
      document.querySelectorAll('.modal-backdrop').forEach((m) => m.classList.add('hidden'));
    }
  });

  document.addEventListener('fullscreenchange', () => setTimeout(() => iframeManager.scheduleSyncRects(), 80));
}

async function bootstrap() {
  await store.init();

  // 初始化 Alt+K 极速命令面板
  palette = new CommandPalette({
    modalEl: $('palette-modal'),
    inputEl: $('palette-input'),
    listEl: $('palette-list'),
    store,
    actions: {
      openPage: (wsId, pageId) => openPageInWorkspace(wsId, pageId),
      absorbSingleTab: (tab) => absorbBrowserTabs([tab], true),
      split: (dir) => splitActiveWithPage(dir, null),
      sleepAllBackground: () => {
        const count = iframeManager.sleepAllBackground(store.getState());
        showToast(count > 0 ? `已休眠 ${count} 个后台页面` : '暂无可休眠的后台页面');
      },
      focusMainBrowser: () => chrome.runtime.sendMessage({ type: MSG.FOCUS_MAIN_BROWSER }),
      toggleAutoHide: () => toggleAutoHideBar(),
      toggleTheme: () => store.update((d) => { d.theme = d.theme === 'dark' ? 'light' : 'dark'; }, { reason: 'tabs-only' })
    }
  });

  store.subscribe((_state, reason) => renderAll(reason));
  bindEvents();

  // 查询当前窗口形态（popup 纯净窗口 vs normal 普通标签页）
  const winInfo = await chrome.runtime.sendMessage({ type: MSG.GET_WINDOW_INFO }).catch(() => null);
  currentWindowType = winInfo?.windowType || 'normal';
  renderWindowSwitchButton();

  await syncUnblockStatusUI();
  renderAll('full');
}

bootstrap();
