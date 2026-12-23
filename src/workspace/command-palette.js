// Alt+K 极速命令面板：全局模糊搜索容器页面 + 跨窗口实时搜并吸入外部标签 + 快捷指令

import { isAbsorbableUrl, getHostname, escapeHtml } from '../shared/url-utils.js';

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

    // 1. 所有容器内已收编页面
    for (const ws of state.workspaces) {
      for (const page of ws.pages) {
        list.push({
          group: '容器页面',
          icon: ws.icon || '📊',
          title: page.title,
          subtitle: `${ws.name} · ${getHostname(page.url)}`,
          searchText: `${page.title} ${ws.name} ${page.url}`.toLowerCase(),
          badge: ws.id === state.activeWorkspaceId ? '当前容器' : ws.name,
          run: () => this.actions.openPage(ws.id, page.id)
        });
      }
    }

    // 2. 跨窗口浏览器外部打开的标签页（可直接搜索并一键吸入！）
    try {
      const selfPrefix = chrome.runtime.getURL('');
      const allTabs = await chrome.tabs.query({});
      for (const tab of allTabs) {
        if (!isAbsorbableUrl(tab.url, selfPrefix)) continue;
        list.push({
          group: '浏览器打开中的标签（回车一键吸入）',
          icon: '⬇',
          title: tab.title || getHostname(tab.url),
          subtitle: tab.url,
          searchText: `${tab.title || ''} ${tab.url}`.toLowerCase(),
          badge: '吸入并关闭原页',
          run: () => this.actions.absorbSingleTab(tab)
        });
      }
    } catch {
      // 忽略权限异常
    }

    // 3. 高频快捷指令
    const commands = [
      { title: '向右分裂当前窗格（左右分屏）', subtitle: 'Split Right', icon: '◫', run: () => this.actions.split('right') },
      { title: '向下分裂当前窗格（上下分屏）', subtitle: 'Split Bottom', icon: '⬓', run: () => this.actions.split('bottom') },
      { title: '一键休眠所有后台未钉住页面（释放内存）', subtitle: 'Sleep Background Pages', icon: '💤', run: () => this.actions.sleepAllBackground() },
      { title: '切换回主浏览器窗口', subtitle: 'Focus Main Browser', icon: '🌐', run: () => this.actions.focusMainBrowser() },
      { title: '切换顶栏自动隐藏模式', subtitle: 'Toggle Auto-Hide Bar (Alt+H)', icon: '⌃', run: () => this.actions.toggleAutoHide() },
      { title: '切换浅色 / 深色主题', subtitle: 'Toggle Theme', icon: '🌗', run: () => this.actions.toggleTheme() }
    ];

    for (const cmd of commands) {
      list.push({
        group: '快捷指令',
        icon: cmd.icon,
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
    if (tokens.length === 0) {
      this.filtered = this.items.slice(0, 30);
    } else {
      this.filtered = this.items
        .filter((item) => tokens.every((tok) => item.searchText.includes(tok)))
        .slice(0, 30);
    }
    this._renderList();
  }

  _renderList() {
    this.listEl.innerHTML = '';
    if (this.filtered.length === 0) {
      this.listEl.innerHTML = '<div class="palette-empty">没有匹配结果，试试输入关键词或直接粘贴网址</div>';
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
        <span class="palette-icon">${escapeHtml(item.icon)}</span>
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

    const selectedEl = this.listEl.querySelector('.palette-item.selected');
    selectedEl?.scrollIntoView({ block: 'nearest' });
  }

  _highlightSelected() {
    const rows = this.listEl.querySelectorAll('.palette-item');
    rows.forEach((r, i) => r.classList.toggle('selected', i === this.selectedIndex));
  }

  _execute(item) {
    this.close();
    item.run();
  }
}
