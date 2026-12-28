// 状态模型创建、版本迁移、父子衍生收编、自动去重、临时页归档与专题封存（纯函数核心层）

import {
  DEFAULT_SETTINGS,
  DEFAULT_TOOLBAR_ACTIONS,
  TOOLBAR_ACTION_DEFS,
  WALLPAPER_PRESETS,
  SCHEMA_VERSION,
  WORKSPACE_ICONS,
  LEGACY_EMOJI_TO_ICON,
  MAX_ARCHIVED_PAGES,
  MAX_SNAPSHOTS
} from './constants.js';
import {
  uid,
  createEmptyPane,
  collectPanes,
  sanitizeLayout,
  findPane,
  findEmptyPane,
  assignPageToPane,
  splitPane,
  clearPageFromLayout
} from './layout-tree.js';
import {
  normalizeUrl,
  getHostname,
  extractResourceIdentity,
  extractStrongUniqueId,
  hasPathResourceId,
  cleanPageTitle,
  isGenericPageTitle
} from './url-utils.js';

export function normalizeWorkspaceIcon(rawIcon) {
  if (!rawIcon || typeof rawIcon !== 'string') return 'layout-dashboard';
  if (WORKSPACE_ICONS.includes(rawIcon)) return rawIcon;
  return LEGACY_EMOJI_TO_ICON[rawIcon] || 'layout-dashboard';
}

export function createWorkspace(name, icon = 'layout-dashboard') {
  const pane = createEmptyPane(null);
  return {
    id: uid('ws'),
    name: String(name || '未命名空间').trim().slice(0, 24),
    icon: normalizeWorkspaceIcon(icon),
    pages: [],
    activePaneId: pane.id,
    layout: pane
  };
}

export function createDefaultState() {
  const wsBi = createWorkspace('BI 看板', 'layout-dashboard');
  const wsDoc = createWorkspace('飞书文档', 'file-text');

  return {
    schemaVersion: SCHEMA_VERSION,
    ...DEFAULT_SETTINGS,
    toolbarActions: [...DEFAULT_TOOLBAR_ACTIONS],
    autoCatchDomains: [...DEFAULT_SETTINGS.autoCatchDomains],
    activeWorkspaceId: wsBi.id,
    workspaces: [wsBi, wsDoc],
    archivedPages: [],
    savedSnapshots: []
  };
}

/**
 * 清洗并无损迁移 v1/v2/v3 状态，自动清理孤立 parentPageId 与非法 URL
 */
export function migrateAndSanitizeState(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.workspaces) || raw.workspaces.length === 0) {
    return createDefaultState();
  }

  const now = Date.now();
  const workspaces = [];

  for (const wsRaw of raw.workspaces) {
    if (!wsRaw || typeof wsRaw !== 'object') continue;
    const wsId = typeof wsRaw.id === 'string' && wsRaw.id ? wsRaw.id : uid('ws');
    const name = String(wsRaw.name || '未命名空间').trim().slice(0, 24) || '未命名空间';
    const icon = normalizeWorkspaceIcon(wsRaw.icon);

    const rawPages = [];
    const validPageIds = new Set();

    if (Array.isArray(wsRaw.pages)) {
      for (const pRaw of wsRaw.pages) {
        if (!pRaw || typeof pRaw !== 'object') continue;
        const url = normalizeUrl(pRaw.url);
        if (!url) continue;
        const rawId = typeof pRaw.id === 'string' && pRaw.id ? pRaw.id : uid('pg');
        const cleanedTitle = cleanPageTitle(pRaw.title, getHostname(url));
        const parentId = typeof pRaw.parentPageId === 'string' && pRaw.parentPageId ? pRaw.parentPageId : null;

        rawPages.push({
          id: rawId,
          title: cleanedTitle,
          url,
          favIconUrl: typeof pRaw.favIconUrl === 'string' ? pRaw.favIconUrl : '',
          refreshSec: Math.max(0, Number(pRaw.refreshSec) || 0),
          pinned: Boolean(pRaw.pinned),
          isTemp: Boolean(pRaw.isTemp),
          parentPageId: parentId,
          createdAt: Number(pRaw.createdAt) || now,
          lastVisitedAt: Number(pRaw.lastVisitedAt) || Number(pRaw.createdAt) || now
        });
      }
    }

    // 先做防环与有效父级归一，算出每个节点所属的 L1 根看板，再按「顶级主标签之间 / 同根看板子树内」精准去重
    // 这样：同一看板树内永不重复；不同看板钻取到同一公共数据源时，各自保留独立子集不被互相吞并！
    const rawById = new Map(rawPages.map((p) => [p.id, p]));
    for (const p of rawPages) {
      if (!p.parentPageId || p.parentPageId === p.id || !rawById.has(p.parentPageId)) {
        p.parentPageId = null;
        continue;
      }
      const seen = new Set([p.id]);
      let ancestor = rawById.get(p.parentPageId);
      let depth = 1;
      let broken = false;
      while (ancestor) {
        if (seen.has(ancestor.id)) {
          broken = true;
          break;
        }
        seen.add(ancestor.id);
        if (!ancestor.parentPageId || !rawById.has(ancestor.parentPageId)) break;
        ancestor = rawById.get(ancestor.parentPageId);
        depth += 1;
        if (depth >= 4) {
          p.parentPageId = ancestor.id;
          break;
        }
      }
      if (broken) p.parentPageId = null;
    }

    const getRawRootId = (pageId) => {
      const visited = new Set([pageId]);
      let cur = rawById.get(pageId);
      let rootId = pageId;
      while (cur?.parentPageId && rawById.has(cur.parentPageId) && !visited.has(cur.parentPageId)) {
        visited.add(cur.parentPageId);
        rootId = cur.parentPageId;
        cur = rawById.get(cur.parentPageId);
      }
      return rootId;
    };

    const pages = [];
    const seenKeys = new Map(); // scopeKey -> kept pageId
    const seenSemanticKeys = new Map(); // rootId|host|title -> { pageId, strongId }
    const idRedirect = new Map(); // removed dup pageId -> kept pageId

    for (const p of rawPages) {
      const rootId = p.parentPageId ? getRawRootId(p.id) : null;
      const scope = rootId ? `tree:${rootId}` : 'top';
      const urlScopeKey = `${scope}|${dedupKey(p.url)}`;
      const myStrongId = extractStrongUniqueId(p.url);
      const semKey = (rootId && !isGenericPageTitle(p.title) && p.title !== getHostname(p.url))
        ? `${rootId}|${getHostname(p.url).toLowerCase()}|${p.title.toLowerCase()}`
        : '';

      if (seenKeys.has(urlScopeKey)) {
        idRedirect.set(p.id, seenKeys.get(urlScopeKey));
        continue;
      }
      // 只有当至少一方不含高熵唯一 ID 时才允许按标题语义去重；两方均有明确不同 ID（如两张不同卡片编辑页）绝不误合并！
      if (semKey && seenSemanticKeys.has(semKey)) {
        const prev = seenSemanticKeys.get(semKey);
        if (!myStrongId || !prev.strongId || myStrongId === prev.strongId) {
          idRedirect.set(p.id, prev.pageId);
          continue;
        }
      }

      seenKeys.set(urlScopeKey, p.id);
      if (semKey && !seenSemanticKeys.has(semKey)) {
        seenSemanticKeys.set(semKey, { pageId: p.id, strongId: myStrongId });
      }
      validPageIds.add(p.id);
      pages.push(p);
    }

    // 重映射被去重合并的 parentPageId 与 layout 节点，防止出现空窗格或孤儿引用
    const remapId = (id) => (id && idRedirect.has(id) ? idRedirect.get(id) : id);
    const remapLayout = (node) => {
      if (!node || typeof node !== 'object') return node;
      if (node.type === 'pane') return { ...node, pageId: remapId(node.pageId) };
      if (node.type === 'split') return { ...node, first: remapLayout(node.first), second: remapLayout(node.second) };
      return node;
    };

    const pageById = new Map(pages.map((p) => [p.id, p]));
    for (const p of pages) {
      p.parentPageId = remapId(p.parentPageId);
      if (!p.parentPageId || p.parentPageId === p.id || !pageById.has(p.parentPageId)) {
        p.parentPageId = null;
      }
    }

    const layout = sanitizeLayout(remapLayout(wsRaw.layout), validPageIds);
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

  const archivedPages = Array.isArray(raw.archivedPages)
    ? raw.archivedPages
        .filter((a) => a && typeof a === 'object' && normalizeUrl(a.url))
        .slice(0, MAX_ARCHIVED_PAGES)
        .map((a) => ({
          id: typeof a.id === 'string' && a.id ? a.id : uid('arc'),
          title: String(a.title || getHostname(a.url)).trim().slice(0, 80),
          url: normalizeUrl(a.url),
          favIconUrl: typeof a.favIconUrl === 'string' ? a.favIconUrl : '',
          workspaceName: String(a.workspaceName || ''),
          archivedAt: Number(a.archivedAt) || now
        }))
    : [];

  const savedSnapshots = Array.isArray(raw.savedSnapshots)
    ? raw.savedSnapshots
        .filter((s) => s && typeof s === 'object' && Array.isArray(s.pages) && s.pages.length > 0)
        .slice(0, MAX_SNAPSHOTS)
        .map((s) => ({
          id: typeof s.id === 'string' && s.id ? s.id : uid('snap'),
          name: String(s.name || '未命名专题').trim().slice(0, 32),
          icon: normalizeWorkspaceIcon(s.icon),
          createdAt: Number(s.createdAt) || now,
          pages: s.pages
            .filter((p) => p && normalizeUrl(p.url))
            .map((p) => ({
              id: p.id || uid('pg'),
              title: String(p.title || getHostname(p.url)).trim().slice(0, 80),
              url: normalizeUrl(p.url),
              favIconUrl: p.favIconUrl || '',
              pinned: Boolean(p.pinned),
              isTemp: Boolean(p.isTemp),
              parentPageId: p.parentPageId || null,
              refreshSec: Math.max(0, Number(p.refreshSec) || 0)
            }))
        }))
    : [];

  const maxAliveRaw = Number(raw.maxAlivePages);
  const idleRaw = Number(raw.idleSleepMinutes);
  const tempHoursRaw = Number(raw.autoArchiveTempHours);

  const autoCatchDomains = Array.isArray(raw.autoCatchDomains)
    ? Array.from(new Set(raw.autoCatchDomains.map((d) => String(d || '').trim().toLowerCase()).filter(Boolean)))
    : [];

  const validActionIds = new Set(TOOLBAR_ACTION_DEFS.map((a) => a.id));
  const toolbarActions = Array.isArray(raw.toolbarActions)
    ? Array.from(new Set(raw.toolbarActions.filter((id) => validActionIds.has(id))))
    : [...DEFAULT_TOOLBAR_ACTIONS];

  const validWallpapers = new Set(WALLPAPER_PRESETS.map((w) => w.id));
  const startPageWallpaper = validWallpapers.has(raw.startPageWallpaper)
    ? raw.startPageWallpaper
    : DEFAULT_SETTINGS.startPageWallpaper;

  const rawCustomBg = typeof raw.startPageCustomBg === 'string' ? raw.startPageCustomBg.trim() : '';
  const startPageCustomBg = (/^https?:\/\//i.test(rawCustomBg) || /^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,/i.test(rawCustomBg))
    ? rawCustomBg
    : '';

  return {
    schemaVersion: SCHEMA_VERSION,
    theme: raw.theme === 'dark' ? 'dark' : 'light',
    autoHideBar: Boolean(raw.autoHideBar),
    searchEngine: ['bing', 'google', 'baidu'].includes(raw.searchEngine) ? raw.searchEngine : DEFAULT_SETTINGS.searchEngine,
    toolbarActions,
    startPageEnabled: raw.startPageEnabled === undefined ? DEFAULT_SETTINGS.startPageEnabled : Boolean(raw.startPageEnabled),
    startPageWallpaper,
    startPageCustomBg,
    startPagePrewarm: Boolean(raw.startPagePrewarm),
    maxAlivePages: Number.isFinite(maxAliveRaw) && maxAliveRaw >= 0 ? maxAliveRaw : DEFAULT_SETTINGS.maxAlivePages,
    idleSleepMinutes: Number.isFinite(idleRaw) && idleRaw >= 0 ? idleRaw : DEFAULT_SETTINGS.idleSleepMinutes,
    interceptChildLinks: raw.interceptChildLinks === undefined ? DEFAULT_SETTINGS.interceptChildLinks : Boolean(raw.interceptChildLinks),
    autoSplitSpaNav: raw.autoSplitSpaNav === undefined ? DEFAULT_SETTINGS.autoSplitSpaNav : Boolean(raw.autoSplitSpaNav),
    childOpenMode: raw.childOpenMode === 'split' ? 'split' : 'switch',
    autoArchiveTempHours: Number.isFinite(tempHoursRaw) && tempHoursRaw >= 0 ? tempHoursRaw : DEFAULT_SETTINGS.autoArchiveTempHours,
    autoLaunchOnStartup: Boolean(raw.autoLaunchOnStartup),
    autoCatchDomains,
    activeWorkspaceId,
    workspaces,
    archivedPages,
    savedSnapshots
  };
}

// 搜索关键词参数（始终决定页面身份）
const ALWAYS_IDENTITY_QUERY_KEYS = new Set(['q', 'wd', 'query', 'keyword', 'search', 's', 'v', 'file', 'path']);
// 仅当 URL 路径本身不含唯一资源 ID 时，才把以下 ID 参数视作页面身份（避免 /data-source/ds1?cardId=99 的来源参数破坏去重！）
const FALLBACK_ID_QUERY_KEYS = new Set([
  'id', 'dsid', 'datasetid', 'pageid', 'cardid', 'etlid', 'flowid', 'reportid', 'dashboardid', 'docid', 'sheet'
]);

/**
 * 规范化 URL 用于跨空间资源级去重比较：
 * - 统一提取核心资源路径（遇唯一 ID 自动截断后续子 Tab；无 ID 时剥离常见子 Tab 尾段）
 * - 路径已含唯一资源 ID 时忽略 cardId/pageId 等来源参数；无路径 ID 时保留核心 ID 参数
 * - 始终保留搜索引擎关键词参数，自动剥离 from、ref、t、ts、utm 与临时筛选等噪音参数
 */
export function dedupKey(url) {
  try {
    const u = new URL(url);
    const identity = extractResourceIdentity(url);
    const pathHasId = hasPathResourceId(url);
    const keptParams = [];

    const collectParams = (searchParams, prefix = '') => {
      for (const [rawK, v] of searchParams.entries()) {
        if (!v) continue;
        const k = rawK.toLowerCase();
        const keep = ALWAYS_IDENTITY_QUERY_KEYS.has(k) || (!pathHasId && FALLBACK_ID_QUERY_KEYS.has(k));
        if (keep) keptParams.push([`${prefix}${k}`, v]);
      }
    };

    collectParams(u.searchParams);

    const hashQueryIdx = u.hash.indexOf('?');
    if (hashQueryIdx >= 0) {
      collectParams(new URLSearchParams(u.hash.slice(hashQueryIdx + 1)), 'h:');
    }

    if (keptParams.length === 0) return identity;
    keptParams.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const qs = keptParams.map(([k, v]) => `${k}=${v}`).join('&');
    return `${identity}?${qs}`;
  } catch {
    return String(url || '').trim();
  }
}

/**
 * 判断 URL 是否命中用户的「主屏自动传送域名规则」
 */
export function matchesAutoCatchDomain(url, domains) {
  if (!Array.isArray(domains) || domains.length === 0) return false;
  try {
    const host = new URL(url).hostname.toLowerCase();
    return domains.some((rule) => {
      const clean = String(rule || '').trim().toLowerCase().replace(/^\*\./, '');
      if (!clean) return false;
      return host === clean || host.endsWith(`.${clean}`);
    });
  } catch {
    return false;
  }
}

/**
 * 纯函数：把一批网页收编到容器，支持：
 * - 全局/容器内 URL 自动去重（命中已有页面直接切过去，不重复多开！）
 * - 父子衍生挂载（parentPageId + isTemp）
 * - 支持同窗格切换或自动右侧分屏对照
 */
export function absorbPagesIntoState(currentState, items, options = {}) {
  const {
    workspaceId = null,
    autoSplit = false,
    parentPageId = null,
    isTemp = false,
    dedupAcrossWorkspaces = true
  } = options;

  const state = migrateAndSanitizeState(currentState);
  const now = Date.now();

  let targetWs = state.workspaces.find((w) => w.id === workspaceId)
    || state.workspaces.find((w) => w.id === state.activeWorkspaceId)
    || state.workspaces[0];

  // 保留真实直接父节点，支持 L1 看板 -> L2 数据源 -> L3 上游数据集 / ETL 多层钻取树（上限 4 层）
  let resolvedParentId = null;
  let rootAncestorId = null;
  if (parentPageId) {
    const pageById = new Map(targetWs.pages.map((p) => [p.id, p]));
    if (pageById.has(parentPageId)) {
      const chain = [];
      const visited = new Set();
      let cur = pageById.get(parentPageId);
      while (cur && !visited.has(cur.id)) {
        visited.add(cur.id);
        chain.push(cur);
        cur = cur.parentPageId ? pageById.get(cur.parentPageId) : null;
      }
      // chain[0] 是直接父节点，chain[chain.length - 1] 是 L1 根看板；最多保留 3 层祖先（子页为 L4）
      resolvedParentId = chain.length >= 4 ? chain[chain.length - 3].id : chain[0].id;
      rootAncestorId = chain[chain.length - 1].id;
    }
  }

  const getRootOf = (pagesList, startId) => {
    const map = new Map(pagesList.map((p) => [p.id, p]));
    const visited = new Set();
    let cur = map.get(startId);
    let lastId = startId;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      lastId = cur.id;
      cur = cur.parentPageId ? map.get(cur.parentPageId) : null;
    }
    return lastId;
  };

  const matchedOrAdded = [];
  let deduplicated = false;
  let finalWs = targetWs;

  for (const item of items || []) {
    const url = normalizeUrl(item?.url);
    if (!url) continue;
    const key = dedupKey(url);

    const cleanIncomingTitle = cleanPageTitle(item.title, getHostname(url));
    const hostLower = getHostname(url).toLowerCase();

    let existing = null;

    if (resolvedParentId && rootAncestorId) {
      // 钻取拆分子页模式：严格限定在「同一根看板子树内」去重（含根看板自身）
      // 避免 A 看板点公共数据源时，被旁边已存在的独立主标签吞并跳走而无法在 A 看板下拆分子集！
      existing = targetWs.pages.find((p) => (
        getRootOf(targetWs.pages, p.id) === rootAncestorId
        && dedupKey(p.url) === key
      ));

      // 同根看板子树下 + 同源 + 同真实非通用标题语义去重（仅当至少一方不含高熵唯一 ID 时启用；两张不同卡片/不同唯一 ID 绝不误合并！）
      if (!existing && !isGenericPageTitle(cleanIncomingTitle) && cleanIncomingTitle !== getHostname(url)) {
        const targetTitleLower = cleanIncomingTitle.toLowerCase();
        const incomingStrongId = extractStrongUniqueId(url);
        existing = targetWs.pages.find((p) => {
          if (!p.parentPageId || getRootOf(targetWs.pages, p.id) !== rootAncestorId) return false;
          if (getHostname(p.url).toLowerCase() !== hostLower) return false;
          if (cleanPageTitle(p.title, '').toLowerCase() !== targetTitleLower) return false;
          const existingStrongId = extractStrongUniqueId(p.url);
          return !incomingStrongId || !existingStrongId || incomingStrongId === existingStrongId;
        });
      }
    } else {
      // 独立主标签模式（手动输入 / 吸入外部标签）：跨容器全局去重
      existing = targetWs.pages.find((p) => !p.parentPageId && dedupKey(p.url) === key)
        || targetWs.pages.find((p) => dedupKey(p.url) === key);

      if (!existing && dedupAcrossWorkspaces) {
        for (const ws of state.workspaces) {
          const hit = ws.pages.find((p) => dedupKey(p.url) === key);
          if (hit) {
            existing = hit;
            finalWs = ws;
            break;
          }
        }
      }
    }

    if (existing) {
      existing.lastVisitedAt = now;
      if (
        !isGenericPageTitle(cleanIncomingTitle)
        && cleanIncomingTitle !== getHostname(url)
        && (isGenericPageTitle(existing.title) || existing.title === getHostname(existing.url))
      ) {
        existing.title = cleanIncomingTitle;
      }
      deduplicated = true;
      matchedOrAdded.push(existing);
      continue;
    }

    const page = {
      id: uid('pg'),
      title: cleanIncomingTitle,
      url,
      favIconUrl: typeof item.favIconUrl === 'string' ? item.favIconUrl : '',
      refreshSec: 0,
      pinned: false,
      isTemp: Boolean(isTemp),
      parentPageId: resolvedParentId,
      createdAt: now,
      lastVisitedAt: now
    };
    targetWs.pages.push(page);
    matchedOrAdded.push(page);
  }

  if (matchedOrAdded.length > 0) {
    state.activeWorkspaceId = finalWs.id;
    const firstPage = matchedOrAdded[0];

    // 如果该页面已经在某个可见窗格中展示，直接激活那个窗格即可（避免重复展示）
    const existingVisiblePane = collectPanes(finalWs.layout).find((p) => p.pageId === firstPage.id);
    if (existingVisiblePane) {
      finalWs.activePaneId = existingVisiblePane.id;
    } else {
      const emptyPane = findEmptyPane(finalWs.layout);
      const activePane = findPane(finalWs.layout, finalWs.activePaneId) || findPane(finalWs.layout, null);

      if (emptyPane) {
        finalWs.layout = assignPageToPane(finalWs.layout, emptyPane.id, firstPage.id);
        finalWs.activePaneId = emptyPane.id;
      } else if (autoSplit && activePane && activePane.pageId) {
        const res = splitPane(finalWs.layout, activePane.id, 'right', firstPage.id);
        finalWs.layout = res.layout;
        finalWs.activePaneId = res.newPaneId || activePane.id;
      } else if (activePane) {
        finalWs.layout = assignPageToPane(finalWs.layout, activePane.id, firstPage.id);
        finalWs.activePaneId = activePane.id;
      }
    }
  }

  return {
    state,
    addedCount: matchedOrAdded.length,
    deduplicated,
    workspaceId: finalWs.id,
    firstPageId: matchedOrAdded[0]?.id || null
  };
}

/**
 * 归档并清理临时衍生页（支持一键手动清理或隔夜超时自动清理）
 * 规则：已钉住 (pinned) 或当前正在屏幕上展示的页面（可选）永不误删；归档后进入 archivedPages 随时可复活
 */
export function archiveTempPages(currentState, options = {}) {
  const { workspaceId = null, maxAgeMs = 0, excludePageIds = new Set(), now = Date.now() } = options;
  const state = migrateAndSanitizeState(currentState);
  let archivedCount = 0;

  for (const ws of state.workspaces) {
    if (workspaceId && ws.id !== workspaceId) continue;

    const toArchive = [];
    const kept = [];

    for (const p of ws.pages) {
      const expired = maxAgeMs <= 0 || (now - (p.lastVisitedAt || p.createdAt) >= maxAgeMs);
      const removable = p.isTemp && !p.pinned && !excludePageIds.has(p.id) && expired;
      if (removable) {
        toArchive.push(p);
      } else {
        kept.push(p);
      }
    }

    if (toArchive.length === 0) continue;

    const archivedIds = new Set(toArchive.map((p) => p.id));
    ws.pages = kept.map((p) => (
      p.parentPageId && archivedIds.has(p.parentPageId)
        ? { ...p, parentPageId: null }
        : p
    ));

    for (const p of toArchive) {
      ws.layout = clearPageFromLayout(ws.layout, p.id);
      // 写入可搜索历史档案（同 URL 去重更新最新时间）
      const key = dedupKey(p.url);
      state.archivedPages = state.archivedPages.filter((a) => dedupKey(a.url) !== key);
      state.archivedPages.unshift({
        id: uid('arc'),
        title: p.title,
        url: p.url,
        favIconUrl: p.favIconUrl || '',
        workspaceName: ws.name,
        archivedAt: now
      });
      archivedCount += 1;
    }
  }

  state.archivedPages = state.archivedPages.slice(0, MAX_ARCHIVED_PAGES);
  return { state, archivedCount };
}

/**
 * 封存当前容器为一个 0 内存专题快照（可选清空当前容器页面）
 */
export function archiveWorkspaceAsSnapshot(currentState, workspaceId, snapshotName, clearAfter = true) {
  const state = migrateAndSanitizeState(currentState);
  const ws = state.workspaces.find((w) => w.id === workspaceId);
  if (!ws || ws.pages.length === 0) return { state, snapshot: null };

  const snapshot = {
    id: uid('snap'),
    name: String(snapshotName || ws.name).trim().slice(0, 32) || ws.name,
    icon: ws.icon,
    createdAt: Date.now(),
    pages: ws.pages.map((p) => ({
      id: p.id,
      title: p.title,
      url: p.url,
      favIconUrl: p.favIconUrl || '',
      pinned: p.pinned,
      isTemp: p.isTemp,
      parentPageId: p.parentPageId || null,
      refreshSec: p.refreshSec || 0
    }))
  };

  state.savedSnapshots = [snapshot, ...state.savedSnapshots].slice(0, MAX_SNAPSHOTS);

  if (clearAfter) {
    const emptyPane = createEmptyPane(null);
    ws.pages = [];
    ws.layout = emptyPane;
    ws.activePaneId = emptyPane.id;
  }

  return { state, snapshot };
}

/**
 * 将封存的专题快照一键复活为独立容器空间
 */
export function restoreSnapshotToWorkspace(currentState, snapshotId) {
  const state = migrateAndSanitizeState(currentState);
  const snap = state.savedSnapshots.find((s) => s.id === snapshotId);
  if (!snap) return { state, workspace: null };

  const idMap = new Map();
  const now = Date.now();
  const pages = snap.pages.map((p) => {
    const newId = uid('pg');
    idMap.set(p.id, newId);
    return {
      ...p,
      id: newId,
      createdAt: now,
      lastVisitedAt: now
    };
  });

  // 重映射父子关系 ID
  for (const p of pages) {
    p.parentPageId = p.parentPageId && idMap.has(p.parentPageId) ? idMap.get(p.parentPageId) : null;
  }

  const pane = createEmptyPane(pages[0]?.id || null);
  const ws = {
    id: uid('ws'),
    name: snap.name.slice(0, 24),
    icon: normalizeWorkspaceIcon(snap.icon),
    pages,
    activePaneId: pane.id,
    layout: pane
  };

  state.workspaces.push(ws);
  state.activeWorkspaceId = ws.id;
  return { state, workspace: ws };
}
