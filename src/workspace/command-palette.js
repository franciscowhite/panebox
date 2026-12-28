// Alt+K 极速命令面板（v2.0）：全矢量图标、支持检索活跃页面、历史归档复活、专题快照恢复、外部标签一键吸入与指令

import { isAbsorbableUrl, getHostname, escapeHtml } from '../shared/url-utils.js';
import { icon } from '../shared/icons.js';

export class CommandPalette {
  constructor({ modalEl, inputEl, listEl, store, actions }) {
    this.modalEl = modalEl;
    this.inputEl = inputEl;
    this.listEl = listEl;
    this.store = store;
    this.actions = actions;

    this.items = [];
    this.filtered = [];
    this.selectedIndex = 0;
    this.isOpen = false;

    this._bindEvents();
  }

  _bindEvents() {
    this.inputEl.addEventListener('input', () => {
      this.selectedIndex = 0;
      this._filterAndRender(this.inputEl.value);
    });

    this.inputEl.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this.filtered.length > 0) {
          this.selectedIndex = (this.selectedIndex + 1) % this.filtered.length;
          this._renderList();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.filtered.length > 0) {
          this.selectedIndex = (this.selectedIndex - 1 + this.filtered.length) % this.filtered.length;
          this._renderList();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = this.filtered[this.selectedIndex];
        if (chosen) this._execute(chosen);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        this.close();
      }
    });

    this.modalEl.addEventListener('click', (e) => {
      if (e.target === this.modalEl) this.close();
    });
  }

  async open() {
    this.isOpen = true;
    this.selectedIndex = 0;
    this.inputEl.value = '';
    this.modalEl.classList.remove('hidden');

    await this._buildIndex();
    this._filterAndRender('');
    setTimeout(() => this.inputEl.focus(), 20);
  }

  close() {
    this.isOpen = false;
    this.modalEl.classList.add('hidden');
  }

  async _buildIndex() {
    const state = this.store.getState();
    const list = [];

    // 1. 活跃容器页面（包含衍生子页）
    for (const ws of state.workspaces) {
      const parentMap = new Map(ws.pages.map((p) => [p.id, p]));
      for (const page of ws.pages) {
        const parent = page.parentPageId ? parentMap.get(page.parentPageId) : null;
        const sub = parent
          ? `${ws.name} / ${parent.title} · ${getHostname(page.url)}`
          : `${ws.name} · ${getHostname(page.url)}`;
        list.push({
          group: '工作台页面',
          iconName: page.parentPageId ? 'corner-down-right' : (ws.icon || 'layout-dashboard'),
          title: page.title,
          subtitle: sub,
          searchText: `${page.title} ${ws.name} ${parent?.title || ''} ${page.url}`.toLowerCase(),
          badge: page.isTemp ? '临时子页' : (ws.id === state.activeWorkspaceId ? '当前空间' : ws.name),
          run: () => this.actions.openPage(ws.id, page.id)
        });
      }
    }

    // 2. 封存专题快照（0 内存，一键复活）
    for (const snap of state.savedSnapshots || []) {
      list.push({
        group: '已封存专题（回车一键复活）',
        iconName: 'archive-restore',
        title: snap.name,
        subtitle: `包含 ${snap.pages.length} 个页面`,
        searchText: `${snap.name} 专题 快照 恢复 ${snap.pages.map((p) => p.title).join(' ')}`.toLowerCase(),
        badge: '复活专题',
        run: () => this.actions.restoreSnapshot(snap.id)
      });
    }

    // 3. 历史归档页面（曾被自动清理的临时数据源，随时搜出复活）
    for (const arc of (state.archivedPages || []).slice(0, 50)) {
      list.push({
        group: '历史归档（回车重新打开）',
        iconName: 'clock',
        title: arc.title,
        subtitle: `${arc.workspaceName || '历史记录'} · ${getHostname(arc.url)}`,
        searchText: `${arc.title} ${arc.url} 历史 归档`.toLowerCase(),
        badge: '恢复',
        run: () => this.actions.reviveArchivedPage(arc)
      });
    }

    // 4. 外部浏览器正在打开的标签页（直接吸入）
    try {
      const selfPrefix = chrome.runtime.getURL('');
      const allTabs = await chrome.tabs.query({});
      for (const tab of allTabs) {
        if (!isAbsorbableUrl(tab.url, selfPrefix)) continue;
        list.push({
          group: '外部浏览器标签（回车吸入容器）',
          iconName: 'inbox',
          title: tab.title || getHostname(tab.url),
          subtitle: tab.url,
          searchText: `${tab.title || ''} ${tab.url}`.toLowerCase(),
          badge: '吸入并关闭',
          run: () => this.actions.absorbSingleTab(tab)
        });
      }
    } catch {
      // 忽略权限异常
    }

    // 5. 高频指令
    const commands = [
      { title: '切换极速起始首页（Alt+0）', subtitle: 'Toggle Start Page', iconName: 'house', run: () => this.actions.toggleStartPage?.() },
      { title: '自定义顶栏右侧快捷按钮', subtitle: 'Customize Right Toolbar', iconName: 'settings-2', run: () => this.actions.openSettings('toolbar') },
      { title: '清理所有临时衍生数据源（归档释放）', subtitle: 'Archive Temporary Pages', iconName: 'eraser', run: () => this.actions.cleanTempPages() },
      { title: '封存当前空间为 0 内存专题快照', subtitle: 'Archive Workspace Snapshot', iconName: 'archive', run: () => this.actions.openSnapshotModal() },
      { title: '休眠全部后台未钉住页面（立省内存）', subtitle: 'Sleep Background Pages', iconName: 'power', run: () => this.actions.sleepAllBackground() },
      { title: '向右分裂当前窗格（左右并排）', subtitle: 'Split Right', iconName: 'columns-2', run: () => this.actions.split('right') },
      { title: '向下分裂当前窗格（上下并排）', subtitle: 'Split Bottom', iconName: 'rows-2', run: () => this.actions.split('bottom') },
      { title: '切换扩展屏全屏模式', subtitle: 'Toggle Fullscreen', iconName: 'monitor', run: () => this.actions.toggleFullscreen() },
      { title: '切换顶栏自动隐藏（Alt+H）', subtitle: 'Toggle Auto-Hide Bar', iconName: 'panel-top-close', run: () => this.actions.toggleAutoHide() },
      { title: '打开偏好设置与防裂变规则', subtitle: 'Workspace Settings', iconName: 'sliders-horizontal', run: () => this.actions.openSettings() }
    ];

    for (const cmd of commands) {
      list.push({
        group: '快捷指令',
        iconName: cmd.iconName,
        title: cmd.title,
        subtitle: cmd.subtitle,
        searchText: `${cmd.title} ${cmd.subtitle}`.toLowerCase(),
        badge: '指令',
        run: cmd.run
      });
    }

    this.items = list;
  }

  _filterAndRender(rawQuery) {
    const tokens = rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    this.filtered = (tokens.length === 0
      ? this.items
      : this.items.filter((item) => tokens.every((tok) => item.searchText.includes(tok)))
    ).slice(0, 32);
    this._renderList();
  }

  _renderList() {
    this.listEl.innerHTML = '';
    if (this.filtered.length === 0) {
      this.listEl.innerHTML = '<div class="palette-empty">无匹配项，可尝试其他关键词或按 Alt+N 直接粘贴网址</div>';
      return;
    }

    let lastGroup = '';
    this.filtered.forEach((item, idx) => {
      if (item.group !== lastGroup) {
        lastGroup = item.group;
        const g = document.createElement('div');
        g.className = 'palette-group';
        g.textContent = item.group;
        this.listEl.appendChild(g);
      }

      const row = document.createElement('div');
      row.className = `palette-item ${idx === this.selectedIndex ? 'selected' : ''}`;
      row.innerHTML = `
        <span class="palette-icon">${icon(item.iconName, 15)}</span>
        <div class="palette-text">
          <div class="palette-title">${escapeHtml(item.title)}</div>
          <div class="palette-sub">${escapeHtml(item.subtitle)}</div>
        </div>
        <span class="palette-badge">${escapeHtml(item.badge)}</span>
      `;

      row.addEventListener('mouseenter', () => {
        this.selectedIndex = idx;
        this._highlightSelected();
      });
      row.addEventListener('click', () => this._execute(item));
      this.listEl.appendChild(row);
    });

    this.listEl.querySelector('.palette-item.selected')?.scrollIntoView({ block: 'nearest' });
  }

  _highlightSelected() {
    this.listEl.querySelectorAll('.palette-item').forEach((r, i) => {
      r.classList.toggle('selected', i === this.selectedIndex);
    });
  }

  _execute(item) {
    this.close();
    item.run();
  }
}
