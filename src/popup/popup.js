// PaneBox v2.0 瑞士极简快捷浮窗逻辑（全 Lucide 矢量图标）

import { STORAGE_KEY, MSG } from '../shared/constants.js';
import { isAbsorbableUrl } from '../shared/url-utils.js';
import { icon } from '../shared/icons.js';

const $ = (id) => document.getElementById(id);
let currentTab = null;

async function init() {
  const verEl = $('popup-version');
  if (verEl) verEl.textContent = `v${chrome.runtime.getManifest().version}`;
  $('btn-open-app').innerHTML = `${icon('monitor', 15)}<span>打开纯净容器工作台</span>`;
  $('btn-absorb-current').innerHTML = `${icon('inbox', 13)}<span>吸入当前页</span>`;
  $('btn-absorb-all').innerHTML = `${icon('layers', 13)}<span>吸入全窗口</span>`;

  const selfPrefix = chrome.runtime.getURL('');
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  const workspaces = stored[STORAGE_KEY]?.workspaces || [
    { id: '', name: 'BI 看板' }
  ];

  const select = $('workspace-select');
  select.innerHTML = '';
  for (const ws of workspaces) {
    const opt = document.createElement('option');
    opt.value = ws.id;
    opt.textContent = ws.name;
    if (ws.id === stored[STORAGE_KEY]?.activeWorkspaceId) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab;

  if (tab && isAbsorbableUrl(tab.url, selfPrefix)) {
    $('current-tab-preview').textContent = tab.title || tab.url;
  } else {
    $('current-tab-preview').textContent = '当前页不可吸入（容器页或浏览器内置页）';
    $('btn-absorb-current').disabled = true;
  }

  $('btn-open-app').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: MSG.OPEN_WORKSPACE, mode: 'app' });
    window.close();
  });

  $('btn-open-tab').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: MSG.OPEN_WORKSPACE, mode: 'tab' });
    window.close();
  });

  $('btn-absorb-current').addEventListener('click', async () => {
    if (!currentTab || !isAbsorbableUrl(currentTab.url, selfPrefix)) return;
    await chrome.runtime.sendMessage({
      type: MSG.ABSORB_TABS,
      items: [{ title: currentTab.title, url: currentTab.url, favIconUrl: currentTab.favIconUrl }],
      options: {
        workspaceId: select.value || null,
        closeTabIds: $('chk-close-origin').checked ? [currentTab.id] : [],
        autoSplit: $('chk-auto-split').checked,
        openAfter: true
      }
    });
    window.close();
  });

  $('btn-absorb-all').addEventListener('click', async () => {
    const tabs = await chrome.tabs.query({ currentWindow: true });
    const validTabs = tabs.filter((t) => isAbsorbableUrl(t.url, selfPrefix));
    if (validTabs.length === 0) {
      $('current-tab-preview').textContent = '当前窗口暂无可吸入的网页标签页';
      return;
    }
    await chrome.runtime.sendMessage({
      type: MSG.ABSORB_TABS,
      items: validTabs.map((t) => ({ title: t.title, url: t.url, favIconUrl: t.favIconUrl })),
      options: {
        workspaceId: select.value || null,
        closeTabIds: $('chk-close-origin').checked ? validTabs.map((t) => t.id) : [],
        autoSplit: false,
        openAfter: true
      }
    });
    window.close();
  });
}

init();
