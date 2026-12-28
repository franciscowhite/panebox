// PaneBox v2.2 极速瑞士极简启动首页（Start Page）
// 核心目标：打开容器 0ms 秒出高颜值工作台入口，0 个重型 BI iframe 抢占冷启动带宽；
// 内置 4 套离线高端建筑/山脊艺术壁纸 + 自定义图片壁纸 + 居中万能搜索 + 全空间看板快捷矩阵。

import { WALLPAPER_PRESETS } from '../shared/constants.js';
import { icon } from '../shared/icons.js';
import { escapeHtml, getHostname, cleanPageTitle, normalizeUrl, buildSearchUrl } from '../shared/url-utils.js';
import { queryOmniboxSuggestions, ENGINE_LABELS } from './omnibox.js';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

function getGreeting(hour) {
  if (hour < 6) return '夜深了';
  if (hour < 12) return '上午好';
  if (hour < 14) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

/**
 * 将本地上传的图片等比压缩为轻量化 DataURL（最大边 1920px，避免撑爆 chrome.storage.local）
 */
export function compressImageFileToDataUrl(file, maxDim = 1920, quality = 0.84) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('无效的图片格式'));
      img.onload = () => {
        const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        try {
          resolve(canvas.toDataURL('image/webp', quality));
        } catch {
          resolve(canvas.toDataURL('image/jpeg', quality));
        }
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });
}

export class StartPageView {
  constructor({ rootEl, store, iframeManager, actions }) {
    this.rootEl = rootEl;
    this.store = store;
    this.iframeManager = iframeManager;
    this.actions = actions;

    this.visible = false;
    this.filterWsId = 'ALL'; // 'ALL' 或具体 workspaceId
    this.wpMenuOpen = false;
    this.suggestions = [];
    this.selectedIndex = 0;
    this._querySeq = 0;
    this._debounceTimer = null;
    this._isComposing = false;
    this._clockTimer = null;

    this._buildDom();
    this._bindEvents();
  }

  _buildDom() {
    this.rootEl.innerHTML = `
      <div class="sp-backdrop" id="sp-backdrop"></div>
      <div class="sp-scrim"></div>
      <div class="sp-content">
        <div class="sp-hero">
          <div class="sp-clock-row">
            <div class="sp-clock" id="sp-clock">--:--</div>
            <div class="sp-date-block">
              <div class="sp-greeting" id="sp-greeting">PaneBox 工作台</div>
              <div class="sp-status-pill" id="sp-status-pill"></div>
            </div>
          </div>

          <div class="sp-search-wrap">
            <div class="sp-search-box">
              <span class="sp-search-ico">${icon('search', 16)}</span>
              <input id="sp-search-input" type="text" placeholder="输入网址、搜浏览器书签/历史，或直接输入关键词搜索..." autocomplete="off" />
              <select id="sp-engine-select" class="sp-engine-select" title="默认搜索引擎">
                <option value="bing">Bing</option>
                <option value="google">Google</option>
                <option value="baidu">百度</option>
              </select>
              <button type="button" id="sp-search-go" class="sp-search-go" title="前往或搜索">${icon('arrow-right', 15)}</button>
            </div>
            <div id="sp-suggest-panel" class="sp-suggest-panel hidden">
              <div id="sp-suggest-list" class="sp-suggest-list"></div>
              <div id="sp-suggest-foot" class="sp-suggest-foot">↑↓ 切换 · Enter 直达 · 自动联想浏览器书签与历史</div>
            </div>
          </div>
        </div>

        <section class="sp-board">
          <div class="sp-board-head">
            <div id="sp-ws-tabs" class="sp-ws-tabs"></div>
            <div class="sp-board-actions">
              <button type="button" id="sp-btn-resume" class="sp-glass-btn">${icon('arrow-right', 13)} 进入当前工作台</button>
              <button type="button" id="sp-btn-absorb" class="sp-glass-btn">${icon('inbox', 13)} 吸入标签</button>
            </div>
          </div>
          <div id="sp-cards-grid" class="sp-cards-grid"></div>
        </section>
      </div>

      <div class="sp-corner-tools">
        <button type="button" id="sp-btn-wallpaper" class="sp-glass-btn">${icon('image', 13)} 切换壁纸</button>
      </div>

      <div id="sp-wp-popover" class="sp-wp-popover hidden">
        <div class="sp-wp-title">起始首页背景壁纸</div>
        <div id="sp-wp-grid" class="sp-wp-grid"></div>
        <div class="sp-wp-custom">
          <input id="sp-wp-url-input" type="text" placeholder="粘贴图片 URL（https://...）" />
          <button type="button" id="sp-wp-url-apply" class="btn-outline btn-sm">应用</button>
        </div>
        <div class="sp-wp-foot">
          <button type="button" id="sp-wp-upload-btn" class="btn-outline btn-sm">${icon('upload', 13)} 上传本地图片</button>
          <button type="button" id="sp-wp-settings-btn" class="text-link-btn">更多启动设置</button>
          <input id="sp-wp-file-input" type="file" accept="image/png,image/jpeg,image/webp" hidden />
        </div>
      </div>
    `;

    this.backdropEl = this.rootEl.querySelector('#sp-backdrop');
    this.clockEl = this.rootEl.querySelector('#sp-clock');
    this.greetingEl = this.rootEl.querySelector('#sp-greeting');
    this.statusPillEl = this.rootEl.querySelector('#sp-status-pill');
    this.searchInputEl = this.rootEl.querySelector('#sp-search-input');
    this.engineSelectEl = this.rootEl.querySelector('#sp-engine-select');
    this.suggestPanelEl = this.rootEl.querySelector('#sp-suggest-panel');
    this.suggestListEl = this.rootEl.querySelector('#sp-suggest-list');
    this.suggestFootEl = this.rootEl.querySelector('#sp-suggest-foot');
    this.wsTabsEl = this.rootEl.querySelector('#sp-ws-tabs');
    this.cardsGridEl = this.rootEl.querySelector('#sp-cards-grid');
    this.wpPopoverEl = this.rootEl.querySelector('#sp-wp-popover');
    this.wpGridEl = this.rootEl.querySelector('#sp-wp-grid');
    this.wpUrlInputEl = this.rootEl.querySelector('#sp-wp-url-input');
    this.wpFileInputEl = this.rootEl.querySelector('#sp-wp-file-input');
  }

  _bindEvents() {
    this.searchInputEl.addEventListener('compositionstart', () => { this._isComposing = true; });
    this.searchInputEl.addEventListener('compositionend', () => {
      this._isComposing = false;
      clearTimeout(this._debounceTimer);
      this._refreshSuggestions(this.searchInputEl.value);
    });

    this.searchInputEl.addEventListener('focus', () => {
      this._refreshSuggestions(this.searchInputEl.value);
    });

    this.searchInputEl.addEventListener('input', () => {
      if (this._isComposing) return;
      clearTimeout(this._debounceTimer);
      this._debounceTimer = setTimeout(() => this._refreshSuggestions(this.searchInputEl.value), 60);
    });

    this.searchInputEl.addEventListener('keydown', (e) => {
      if (e.isComposing || this._isComposing || e.keyCode === 229) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (this.suggestions.length > 0) {
          this.selectedIndex = (this.selectedIndex + 1) % this.suggestions.length;
          this._highlightSuggestion();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (this.suggestions.length > 0) {
          this.selectedIndex = (this.selectedIndex - 1 + this.suggestions.length) % this.suggestions.length;
          this._highlightSuggestion();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = this.suggestions[this.selectedIndex];
        if (chosen && !this.suggestPanelEl.classList.contains('hidden')) {
          this._runSuggestion(chosen);
        } else {
          this._submitRawSearch();
        }
      } else if (e.key === 'Escape') {
        this.suggestPanelEl.classList.add('hidden');
      }
    });

    this.rootEl.querySelector('#sp-search-go').addEventListener('click', () => this._submitRawSearch());

    this.engineSelectEl.addEventListener('change', () => {
      this.actions.onEngineChange(this.engineSelectEl.value);
      if (!this.suggestPanelEl.classList.contains('hidden')) {
        this._refreshSuggestions(this.searchInputEl.value);
      }
    });

    this.rootEl.querySelector('#sp-btn-resume').addEventListener('click', () => this.actions.onEnterWorkspace());
    this.rootEl.querySelector('#sp-btn-absorb').addEventListener('click', () => this.actions.onOpenAbsorb());

    this.rootEl.querySelector('#sp-btn-wallpaper').addEventListener('click', (e) => {
      e.stopPropagation();
      this.wpMenuOpen = !this.wpMenuOpen;
      this.wpPopoverEl.classList.toggle('hidden', !this.wpMenuOpen);
      if (this.wpMenuOpen) this._renderWallpaperMenu();
    });

    this.rootEl.querySelector('#sp-wp-url-apply').addEventListener('click', () => {
      const raw = this.wpUrlInputEl.value.trim();
      if (!/^https?:\/\//i.test(raw)) {
        this.actions.onToast('请输入有效的 http(s) 图片链接');
        return;
      }
      this.actions.onChangeWallpaper('custom', raw);
      this._renderWallpaperMenu();
    });

    this.rootEl.querySelector('#sp-wp-upload-btn').addEventListener('click', () => this.wpFileInputEl.click());
    this.wpFileInputEl.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const dataUrl = await compressImageFileToDataUrl(file);
        this.actions.onChangeWallpaper('custom', dataUrl);
        this._renderWallpaperMenu();
        this.actions.onToast('已设为自定义起始页壁纸');
      } catch (err) {
        this.actions.onToast(`设置失败：${err.message}`);
      } finally {
        e.target.value = '';
      }
    });

    this.rootEl.querySelector('#sp-wp-settings-btn').addEventListener('click', () => {
      this.wpMenuOpen = false;
      this.wpPopoverEl.classList.add('hidden');
      this.actions.onOpenSettings();
    });

    this.rootEl.addEventListener('click', (e) => {
      if (!e.target.closest('.sp-search-wrap')) {
        this.suggestPanelEl.classList.add('hidden');
      }
      if (!e.target.closest('#sp-wp-popover') && !e.target.closest('#sp-btn-wallpaper')) {
        this.wpMenuOpen = false;
        this.wpPopoverEl.classList.add('hidden');
      }
    });
  }

  show() {
    this.visible = true;
    this.rootEl.classList.remove('hidden');
    this.render();
    this._startClock();
  }

  hide() {
    this.visible = false;
    this.rootEl.classList.add('hidden');
    this.suggestPanelEl.classList.add('hidden');
    this.wpMenuOpen = false;
    this.wpPopoverEl.classList.add('hidden');
    this._stopClock();
  }

  _startClock() {
    this._updateClock();
    this._stopClock();
    this._clockTimer = setInterval(() => this._updateClock(), 15000);
  }

  _stopClock() {
    if (this._clockTimer) {
      clearInterval(this._clockTimer);
      this._clockTimer = null;
    }
  }

  _updateClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    this.clockEl.textContent = `${hh}:${mm}`;
    this.greetingEl.textContent = `${getGreeting(now.getHours())} · ${now.getMonth() + 1}月${now.getDate()}日 ${WEEKDAYS[now.getDay()]}`;
  }

  _submitRawSearch() {
    const text = this.searchInputEl.value.trim();
    if (!text) return;
    const direct = normalizeUrl(text);
    this.searchInputEl.value = '';
    this.suggestPanelEl.classList.add('hidden');
    if (direct) {
      this.actions.onOpenUrl(direct, '');
    } else {
      const engine = this.store.getState()?.searchEngine || 'bing';
      this.actions.onOpenUrl(buildSearchUrl(text, engine), `${ENGINE_LABELS[engine] || '搜索'}: ${text}`);
    }
  }

  async _refreshSuggestions(rawInput) {
    const seq = ++this._querySeq;
    const { items, missingPermissions } = await queryOmniboxSuggestions(rawInput, this.store.getState(), {
      onOpenUrl: (url, title) => this.actions.onOpenUrl(url, title),
      onJumpPage: (wsId, pageId) => this.actions.onOpenPage(wsId, pageId)
    });

    if (seq !== this._querySeq) return;
    this.suggestions = items;
    this.selectedIndex = 0;

    if (items.length === 0) {
      this.suggestPanelEl.classList.add('hidden');
      return;
    }

    this.suggestListEl.innerHTML = '';
    items.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = `omnibox-item ${idx === this.selectedIndex ? 'selected' : ''}`;
      row.innerHTML = `
        <span class="omnibox-icon">${icon(item.iconName, 14)}</span>
        <div class="omnibox-text">
          <div class="omnibox-title">${escapeHtml(item.title)}</div>
          <div class="omnibox-sub">${escapeHtml(item.subtitle)}</div>
        </div>
        <span class="omnibox-badge">${escapeHtml(item.badge)}</span>
      `;
      row.addEventListener('mouseenter', () => {
        this.selectedIndex = idx;
        this._highlightSuggestion();
      });
      row.addEventListener('click', () => this._runSuggestion(item));
      this.suggestListEl.appendChild(row);
    });

    this.suggestFootEl.textContent = missingPermissions
      ? '提示：请在扩展管理页重新加载扩展以启用 Chrome 书签与历史联想'
      : '↑↓ 切换 · Enter 直达 · 实时联想容器页、Chrome 书签与浏览历史';
    this.suggestPanelEl.classList.remove('hidden');
  }

  _highlightSuggestion() {
    const rows = this.suggestListEl.querySelectorAll('.omnibox-item');
    rows.forEach((r, i) => r.classList.toggle('selected', i === this.selectedIndex));
    rows[this.selectedIndex]?.scrollIntoView({ block: 'nearest' });
  }

  _runSuggestion(item) {
    this.searchInputEl.value = '';
    this.suggestPanelEl.classList.add('hidden');
    item.run();
  }

  _applyWallpaper(state) {
    const wpId = state.startPageWallpaper || 'alpine-mist';
    const customBg = state.startPageCustomBg || '';
    const preset = WALLPAPER_PRESETS.find((w) => w.id === wpId) || WALLPAPER_PRESETS[0];

    this.rootEl.dataset.wallpaper = wpId;
    this.rootEl.dataset.spTone = (wpId === 'custom' && customBg) ? 'dark' : preset.tone;

    if (wpId === 'custom' && customBg) {
      this.backdropEl.style.backgroundImage = `url("${customBg.replace(/"/g, '\\"')}")`;
    } else {
      this.backdropEl.style.backgroundImage = '';
    }
  }

  _renderWallpaperMenu() {
    const state = this.store.getState();
    const cur = state.startPageWallpaper || 'alpine-mist';
    this.wpGridEl.innerHTML = '';

    for (const wp of WALLPAPER_PRESETS) {
      if (wp.id === 'custom' && !state.startPageCustomBg) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.className = `sp-wp-swatch wp-preview-${wp.id} ${cur === wp.id ? 'active' : ''}`;
      if (wp.id === 'custom' && state.startPageCustomBg) {
        item.style.backgroundImage = `url("${state.startPageCustomBg.replace(/"/g, '\\"')}")`;
      }
      item.innerHTML = `<span>${escapeHtml(wp.label)}</span>`;
      item.addEventListener('click', () => {
        this.actions.onChangeWallpaper(wp.id, wp.id === 'custom' ? state.startPageCustomBg : null);
        this._renderWallpaperMenu();
      });
      this.wpGridEl.appendChild(item);
    }

    if (state.startPageCustomBg && /^https?:\/\//i.test(state.startPageCustomBg)) {
      this.wpUrlInputEl.value = state.startPageCustomBg;
    }
  }

  render() {
    if (!this.visible) return;
    const state = this.store.getState();
    if (!state) return;

    // 若之前选中的筛选空间已被删除，自动安全回退到「全部空间」
    if (this.filterWsId !== 'ALL' && !state.workspaces.some((w) => w.id === this.filterWsId)) {
      this.filterWsId = 'ALL';
    }

    this._applyWallpaper(state);
    this._updateClock();
    this.engineSelectEl.value = state.searchEngine || 'bing';

    const stats = this.iframeManager.getStats(state);
    this.statusPillEl.innerHTML = `${icon('zap', 12)}<span>${stats.aliveCount === 0 ? '零负载瞬开 · 按需唤醒看板' : `${stats.aliveCount} 页保活 · ${stats.sleepingCount} 页待命`}</span>`;

    // 空间筛选胶囊
    this.wsTabsEl.innerHTML = '';
    const allBtn = document.createElement('button');
    allBtn.type = 'button';
    allBtn.className = `sp-ws-pill ${this.filterWsId === 'ALL' ? 'active' : ''}`;
    allBtn.innerHTML = `${icon('layers', 12)}<span>全部空间</span><span class="sp-ws-num">${stats.totalPages}</span>`;
    allBtn.addEventListener('click', () => {
      this.filterWsId = 'ALL';
      this.render();
    });
    this.wsTabsEl.appendChild(allBtn);

    for (const ws of state.workspaces) {
      const topCnt = ws.pages.filter((p) => !p.parentPageId).length;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `sp-ws-pill ${this.filterWsId === ws.id ? 'active' : ''}`;
      btn.innerHTML = `${icon(ws.icon || 'layout-dashboard', 12)}<span>${escapeHtml(ws.name)}</span><span class="sp-ws-num">${topCnt}</span>`;
      btn.addEventListener('click', () => {
        this.filterWsId = ws.id;
        this.render();
      });
      this.wsTabsEl.appendChild(btn);
    }

    // 收集展示的主页面卡片（衍生子页以角标汇总在主看板卡片上，干净清爽）
    const targetWorkspaces = this.filterWsId === 'ALL'
      ? state.workspaces
      : state.workspaces.filter((w) => w.id === this.filterWsId);

    const cards = [];
    for (const ws of targetWorkspaces) {
      const childCountMap = new Map();
      for (const p of ws.pages) {
        if (p.parentPageId) {
          childCountMap.set(p.parentPageId, (childCountMap.get(p.parentPageId) || 0) + 1);
        }
      }
      for (const p of ws.pages) {
        if (p.parentPageId && ws.pages.some((cand) => cand.id === p.parentPageId)) continue;
        cards.push({ ws, page: p, childCount: childCountMap.get(p.id) || 0 });
      }
    }

    this.cardsGridEl.innerHTML = '';
    if (cards.length === 0) {
      this.cardsGridEl.innerHTML = `
        <div class="sp-empty-card">
          <div class="sp-empty-ico">${icon('layout-dashboard', 22)}</div>
          <div class="sp-empty-title">当前空间暂无常驻看板</div>
          <div class="sp-empty-sub">在上方输入网址或关键词搜索，或一键吸入其他浏览器窗口的 BI 与文档标签页。</div>
        </div>
      `;
      return;
    }

    for (const { ws, page, childCount } of cards) {
      const title = cleanPageTitle(page.title, getHostname(page.url));
      const host = getHostname(page.url);
      const isLive = this.iframeManager.isAlive(page.id);
      const firstChar = (title || 'W').slice(0, 1).toUpperCase();

      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'sp-card';
      card.title = `${title}\n${page.url}`;

      const iconHtml = page.favIconUrl
        ? `<img class="sp-card-fav" src="${escapeHtml(page.favIconUrl)}" alt="" />`
        : `<span class="sp-card-fav-fb">${escapeHtml(firstChar)}</span>`;

      card.innerHTML = `
        <div class="sp-card-top">
          ${iconHtml}
          <span class="sp-card-ws">${escapeHtml(ws.name)}</span>
          ${childCount > 0 ? `<span class="sp-card-branch">${icon('git-branch', 10)}${childCount}</span>` : ''}
          ${isLive ? '<span class="sp-card-live" title="后台保活中"></span>' : ''}
        </div>
        <div class="sp-card-title">${escapeHtml(title)}</div>
        <div class="sp-card-host">${escapeHtml(host)}</div>
      `;

      const img = card.querySelector('img.sp-card-fav');
      if (img) {
        img.addEventListener('error', () => {
          const fb = document.createElement('span');
          fb.className = 'sp-card-fav-fb';
          fb.textContent = firstChar;
          img.replaceWith(fb);
        });
      }

      card.addEventListener('click', () => this.actions.onOpenPage(ws.id, page.id));
      this.cardsGridEl.appendChild(card);
    }
  }
}
