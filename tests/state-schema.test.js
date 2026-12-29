import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultState,
  migrateAndSanitizeState,
  absorbPagesIntoState,
  archiveTempPages,
  archiveWorkspaceAsSnapshot,
  restoreSnapshotToWorkspace,
  matchesAutoCatchDomain,
  dedupKey
} from '../src/shared/state-schema.js';
import { SCHEMA_VERSION, DEFAULT_TOOLBAR_ACTIONS } from '../src/shared/constants.js';
import { collectPanes } from '../src/shared/layout-tree.js';

test('migrateAndSanitizeState 对 null / 损坏数据优雅回退到默认状态并迁移旧版 Emoji 图标', () => {
  const s1 = migrateAndSanitizeState(null);
  assert.equal(s1.schemaVersion, SCHEMA_VERSION);
  assert.equal(s1.workspaces.length, 2);
  assert.equal(s1.workspaces[0].icon, 'layout-dashboard');

  const legacy = {
    workspaces: [
      { id: 'w1', name: '旧看板', icon: '📊', pages: [], layout: { type: 'pane', id: 'p1', pageId: null } }
    ]
  };
  const migrated = migrateAndSanitizeState(legacy);
  assert.equal(migrated.workspaces[0].icon, 'layout-dashboard');
});

test('migrateAndSanitizeState 去重 URL、过滤危险协议、保留多层血缘树并自动破环', () => {
  const dirty = {
    theme: 'dark',
    maxAlivePages: 4,
    activeWorkspaceId: 'missing_ws',
    workspaces: [
      {
        id: 'ws_1',
        name: 'BI 看板',
        pages: [
          { id: 'p1', title: '主看板', url: 'https://bi.example.com/a', parentPageId: 'p1' },
          { id: 'p2', title: '重复主看板', url: 'https://bi.example.com/a' },
          { id: 'p3', title: '子数据源', url: 'https://bi.example.com/ds1', parentPageId: 'p1', isTemp: true },
          { id: 'p4', title: '智能ETL', url: 'https://bi.example.com/etl1', parentPageId: 'p3', isTemp: true },
          { id: 'p5', title: '非法脚本', url: 'javascript:alert(1)' },
          { id: 'p6', title: '环A', url: 'https://bi.example.com/cyc-a', parentPageId: 'p7' },
          { id: 'p7', title: '环B', url: 'https://bi.example.com/cyc-b', parentPageId: 'p6' }
        ],
        activePaneId: 'non_exist_pane',
        layout: { type: 'pane', id: 'pane_real', pageId: 'p1' }
      }
    ]
  };

  const clean = migrateAndSanitizeState(dirty);
  assert.equal(clean.activeWorkspaceId, 'ws_1');
  assert.equal(clean.theme, 'dark');
  assert.equal(clean.workspaces[0].pages.length, 5);
  assert.equal(clean.workspaces[0].pages[0].parentPageId, null);
  // 真实保留 L1 主看板 -> L2 子数据源 -> L3 智能ETL 多层血缘
  assert.equal(clean.workspaces[0].pages[1].parentPageId, 'p1');
  assert.equal(clean.workspaces[0].pages[2].parentPageId, 'p3');
  // 环路引用自动破环为 null，不死循环
  assert.equal(clean.workspaces[0].pages[3].parentPageId, null);
});

test('absorbPagesIntoState 支持父子衍生挂载、跨空间 URL 去重与自动右分裂', () => {
  const initial = createDefaultState();
  const r1 = absorbPagesIntoState(initial, [
    { title: '主看板', url: 'https://bi.example.com/dash/1/' }
  ]);
  const mainPageId = r1.firstPageId;

  // 重复吸入带/不带尾斜杠的同一 URL 应自动去重
  const rDup = absorbPagesIntoState(r1.state, [
    { title: '主看板副本', url: 'https://bi.example.com/dash/1' }
  ]);
  assert.equal(rDup.deduplicated, true);
  assert.equal(rDup.state.workspaces[0].pages.length, 1);
  assert.equal(dedupKey('https://bi.example.com/dash/1/'), dedupKey('https://bi.example.com/dash/1'));

  // 拦截衍生数据源并挂到主看板名下 + 自动右侧分屏
  const rChild = absorbPagesIntoState(rDup.state, [
    { title: 'ETL 数据集', url: 'https://bi.example.com/etl/99' }
  ], { parentPageId: mainPageId, isTemp: true, autoSplit: true });

  assert.equal(rChild.state.workspaces[0].pages.length, 2);
  const child = rChild.state.workspaces[0].pages[1];
  assert.equal(child.parentPageId, mainPageId);
  assert.equal(child.isTemp, true);
  assert.equal(collectPanes(rChild.state.workspaces[0].layout).length, 2);

  // 从 L2 数据集继续钻取 L3 智能 ETL，保持 L1 -> L2 -> L3 真实层级
  const rGrand = absorbPagesIntoState(rChild.state, [
    { title: '下游 ETL 流程', url: 'https://bi.example.com/flow/888' }
  ], { parentPageId: child.id, isTemp: true });
  assert.equal(rGrand.state.workspaces[0].pages.length, 3);
  assert.equal(rGrand.state.workspaces[0].pages[2].parentPageId, child.id);
});

test('archiveTempPages 隔夜自动归档过期临时页且保护常驻钉住页', () => {
  const now = 1_700_000_000_000;
  const oldTs = now - 30 * 3600 * 1000; // 30 小时前

  const base = createDefaultState();
  base.workspaces[0].pages = [
    { id: 'main', title: '核心看板', url: 'https://bi.example.com/core', pinned: true, isTemp: false, parentPageId: null, createdAt: oldTs, lastVisitedAt: oldTs },
    { id: 'tmp_old', title: '旧临时数据源', url: 'https://bi.example.com/ds-old', pinned: false, isTemp: true, parentPageId: 'main', createdAt: oldTs, lastVisitedAt: oldTs },
    { id: 'tmp_new', title: '刚开的数据源', url: 'https://bi.example.com/ds-new', pinned: false, isTemp: true, parentPageId: 'main', createdAt: now, lastVisitedAt: now },
    { id: 'tmp_pin', title: '已钉住数据源', url: 'https://bi.example.com/ds-pin', pinned: true, isTemp: true, parentPageId: 'main', createdAt: oldTs, lastVisitedAt: oldTs }
  ];

  const { state: next, archivedCount } = archiveTempPages(base, { maxAgeMs: 24 * 3600 * 1000, now });
  assert.equal(archivedCount, 1);
  assert.equal(next.workspaces[0].pages.length, 3);
  assert.equal(next.archivedPages.length, 1);
  assert.equal(next.archivedPages[0].title, '旧临时数据源');

  // 处于未保存编辑保护中的临时页（传入 excludePageIds）即使手动全量清理也绝不被误删
  const { state: keptUnsaved, archivedCount: cnt2 } = archiveTempPages(base, {
    maxAgeMs: 0,
    excludePageIds: new Set(['tmp_old']),
    now
  });
  assert.equal(cnt2, 1);
  assert.equal(keptUnsaved.workspaces[0].pages.some((p) => p.id === 'tmp_old'), true);
});

test('archiveWorkspaceAsSnapshot 与 restoreSnapshotToWorkspace 完整封存并复活专题', () => {
  const base = createDefaultState();
  const r1 = absorbPagesIntoState(base, [
    { title: '经营监控', url: 'https://bi.example.com/ops' }
  ]);
  const r2 = absorbPagesIntoState(r1.state, [
    { title: '关联数据集', url: 'https://bi.example.com/ds' }
  ], { parentPageId: r1.firstPageId, isTemp: true });

  const wsId = r2.state.workspaces[0].id;
  const { state: afterSnap, snapshot } = archiveWorkspaceAsSnapshot(r2.state, wsId, '12月专题复盘', true);
  assert.ok(snapshot);
  assert.equal(afterSnap.workspaces[0].pages.length, 0);
  assert.equal(afterSnap.savedSnapshots.length, 1);

  const { state: restored, workspace } = restoreSnapshotToWorkspace(afterSnap, snapshot.id);
  assert.ok(workspace);
  assert.equal(workspace.pages.length, 2);
  // 复活后父子关系应重映射完整保留
  assert.equal(workspace.pages[1].parentPageId, workspace.pages[0].id);
  assert.equal(restored.activeWorkspaceId, workspace.id);
});

test('matchesAutoCatchDomain 准确匹配主屏域名自动传送规则', () => {
  const rules = ['feishu.cn', '*.bi-corp.com'];
  assert.equal(matchesAutoCatchDomain('https://company.feishu.cn/docx/123', rules), true);
  assert.equal(matchesAutoCatchDomain('https://feishu.cn/drive', rules), true);
  assert.equal(matchesAutoCatchDomain('https://dash.bi-corp.com/report', rules), true);
  assert.equal(matchesAutoCatchDomain('https://notfeishu.cn/a', rules), false);
});

test('migrateAndSanitizeState 校验顶栏自定义按钮与启动首页配置', () => {
  const dirty = {
    toolbarActions: ['home', 'split-h', 'unknown-btn', 'home'],
    startPageEnabled: true,
    startPageWallpaper: 'not-exist',
    startPageCustomBg: 'javascript:alert(1)',
    startPagePrewarm: true,
    workspaces: [
      { id: 'w1', name: '看板', icon: 'layout-dashboard', pages: [], layout: { type: 'pane', id: 'p1', pageId: null } }
    ]
  };
  const clean = migrateAndSanitizeState(dirty);
  assert.deepEqual(clean.toolbarActions, ['home', 'split-h']);
  assert.equal(clean.startPageEnabled, true);
  assert.equal(clean.startPageWallpaper, 'alpine-mist');
  assert.equal(clean.startPageCustomBg, '');
  assert.equal(clean.startPagePrewarm, true);

  // 未设置 toolbarActions 时回退默认值，允许合法自定义壁纸 URL
  const withValidBg = migrateAndSanitizeState({
    startPageWallpaper: 'custom',
    startPageCustomBg: 'https://cdn.example.com/bg.jpg',
    workspaces: dirty.workspaces
  });
  assert.deepEqual(withValidBg.toolbarActions, [...DEFAULT_TOOLBAR_ACTIONS]);
  assert.equal(withValidBg.startPageWallpaper, 'custom');
  assert.equal(withValidBg.startPageCustomBg, 'https://cdn.example.com/bg.jpg');
});

test('dedupKey 与 migrateAndSanitizeState 支持同数据集不同子 Tab、来源参数与同父语义去重', () => {
  // 同一个数据集：带唯一 ID 路径 + 不同子 Tab + cardId/from 来源参数 -> 精准去重
  assert.equal(
    dedupKey('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/overview?cardId=88&from=card&t=1'),
    dedupKey('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/details/data-structure?tab=model')
  );
  // 搜索引擎不同关键词绝不误合并
  assert.notEqual(
    dedupKey('https://www.google.com/search?q=班次'),
    dedupKey('https://www.google.com/search?q=排班')
  );
  // 路径无 ID、Query 区分 dsId 时绝不误合并
  assert.notEqual(
    dedupKey('https://bi.example.com/dataset?dsId=a1'),
    dedupKey('https://bi.example.com/dataset?dsId=b2')
  );

  // 清洗历史已存在的重复数据集：
  // - 同唯一 ID 不同子 Tab（p_ds1 / p_ds2）合并去重
  // - 无 ID 中转入口但同名（p_ds_redirect）合并去重
  // - 拥有不同高熵唯一 ID 的 ETL 页面（p_etl）绝不因同名被误合并
  const dupState = {
    workspaces: [
      {
        id: 'w1',
        name: 'BI 看板',
        pages: [
          { id: 'p_main', title: '测试', url: 'https://kongming.shuiditech.com/page/p_10001' },
          { id: 'p_ds1', title: '在线服务总结_v2', url: 'https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/overview?cardId=12', parentPageId: 'p_main' },
          { id: 'p_ds2', title: '在线服务总结_v2', url: 'https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/details/data-structure', parentPageId: 'p_main' },
          { id: 'p_ds_redirect', title: '在线服务总结_v2', url: 'https://kongming.shuiditech.com/data-center/entry', parentPageId: 'p_main' },
          { id: 'p_etl', title: '在线服务总结_v2', url: 'https://kongming.shuiditech.com/data-center/etl/e99887766554433221100', parentPageId: 'p_main' }
        ],
        activePaneId: 'pane1',
        layout: { type: 'pane', id: 'pane1', pageId: 'p_ds_redirect' }
      }
    ]
  };
  const cleaned = migrateAndSanitizeState(dupState);
  assert.equal(cleaned.workspaces[0].pages.length, 3);
  assert.equal(cleaned.workspaces[0].layout.pageId, 'p_ds1');

  // absorbPagesIntoState：无 ID 中转入口命中同名语义去重；不同高熵唯一 ID 绝不误合并
  const absorbedRedirect = absorbPagesIntoState(cleaned, [
    { title: '在线服务总结_v2', url: 'https://kongming.shuiditech.com/data-center/other-entry' }
  ], { workspaceId: 'w1', parentPageId: 'p_main', isTemp: true });
  assert.equal(absorbedRedirect.deduplicated, true);
  assert.equal(absorbedRedirect.state.workspaces[0].pages.length, 3);

  // 不同主看板钻取到已被其他独立主标签打开的公共数据源时，仍在当前看板下独立拆分子集，不被其他主标签吞并！
  const withTwoBoards = {
    workspaces: [
      {
        id: 'w1',
        name: 'BI 看板',
        pages: [
          { id: 'top_ds', title: '审核通过率看板数据源', url: 'https://kongming.shuiditech.com/data-source/ds_shared_001/overview' },
          { id: 'board_b', title: '材审专题看板_业务正式版', url: 'https://kongming.shuiditech.com/page/page_caish_001' }
        ],
        activePaneId: 'pane1',
        layout: { type: 'pane', id: 'pane1', pageId: 'board_b' }
      }
    ]
  };
  const drillShared = absorbPagesIntoState(withTwoBoards, [
    { title: '审核通过率看板数据源', url: 'https://kongming.shuiditech.com/data-source/ds_shared_001/overview' }
  ], { workspaceId: 'w1', parentPageId: 'board_b', isTemp: true });
  assert.equal(drillShared.deduplicated, false);
  assert.equal(drillShared.state.workspaces[0].pages.length, 3);
  assert.equal(drillShared.state.workspaces[0].pages[2].parentPageId, 'board_b');
  // 清洗也应完整保留不同看板树下的独立子集，不与顶栏独立主标签误合并
  const afterSanitize = migrateAndSanitizeState(drillShared.state);
  assert.equal(afterSanitize.workspaces[0].pages.length, 3);

  // 同一看板下不同卡片的编辑页（按钮文案都叫「编辑」，但各自拥有不同的卡片唯一 ID）绝不能误去重！
  const editCard1 = absorbPagesIntoState(withTwoBoards, [
    { title: '编辑', url: 'https://kongming.shuiditech.com/card/s8ab829e318574905b1609c0/edit?pgId=vb8e65cf796a13401655abd9_draft&from=page' }
  ], { workspaceId: 'w1', parentPageId: 'board_b', isTemp: true });
  const editCard2 = absorbPagesIntoState(editCard1.state, [
    { title: '编辑', url: 'https://kongming.shuiditech.com/card/k9cd112e998574905b9900a1/edit?pgId=vb8e65cf796a13401655abd9_draft&from=page' }
  ], { workspaceId: 'w1', parentPageId: 'board_b', isTemp: true });
  assert.equal(editCard2.deduplicated, false);
  assert.equal(editCard2.state.workspaces[0].pages.length, 4);

  // 再次点同一张卡片 1 的「编辑」-> 命中相同唯一 ID -> 精准去重！
  const editCard1Again = absorbPagesIntoState(editCard2.state, [
    { title: '编辑', url: 'https://kongming.shuiditech.com/card/s8ab829e318574905b1609c0/edit?pgId=vb8e65cf796a13401655abd9_draft&from=other' }
  ], { workspaceId: 'w1', parentPageId: 'board_b', isTemp: true });
  assert.equal(editCard1Again.deduplicated, true);
  assert.equal(editCard1Again.state.workspaces[0].pages.length, 4);
});
