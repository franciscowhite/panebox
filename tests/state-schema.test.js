import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultState,
  migrateAndSanitizeState,
  absorbPagesIntoState
} from '../src/shared/state-schema.js';
import { SCHEMA_VERSION } from '../src/shared/constants.js';
import { collectPanes } from '../src/shared/layout-tree.js';

test('migrateAndSanitizeState 对 null / 损坏数据优雅回退到默认状态', () => {
  const s1 = migrateAndSanitizeState(null);
  assert.equal(s1.schemaVersion, SCHEMA_VERSION);
  assert.equal(s1.workspaces.length, 2);

  const s2 = migrateAndSanitizeState({ workspaces: [] });
  assert.equal(s2.workspaces.length, 2);
});

test('migrateAndSanitizeState 去重 URL、过滤危险协议并修正丢失的 activePaneId', () => {
  const dirty = {
    theme: 'dark',
    maxAlivePages: 8,
    activeWorkspaceId: 'missing_ws',
    workspaces: [
      {
        id: 'ws_1',
        name: 'BI 看板',
        pages: [
          { id: 'p1', title: '大盘', url: 'https://bi.example.com/a' },
          { id: 'p2', title: '重复大盘', url: 'https://bi.example.com/a' },
          { id: 'p3', title: '非法脚本', url: 'javascript:alert(1)' }
        ],
        activePaneId: 'non_exist_pane',
        layout: { type: 'pane', id: 'pane_real', pageId: 'p1' }
      }
    ]
  };

  const clean = migrateAndSanitizeState(dirty);
  assert.equal(clean.activeWorkspaceId, 'ws_1');
  assert.equal(clean.theme, 'dark');
  assert.equal(clean.maxAlivePages, 8);
  assert.equal(clean.workspaces[0].pages.length, 1);
  assert.equal(clean.workspaces[0].activePaneId, 'pane_real');
});

test('absorbPagesIntoState 正确吸入空窗格并在 autoSplit=true 时自动右分裂', () => {
  const initial = createDefaultState();
  const r1 = absorbPagesIntoState(initial, [
    { title: '看板1', url: 'https://bi.example.com/1' }
  ]);
  assert.equal(r1.addedCount, 1);
  assert.equal(collectPanes(r1.state.workspaces[0].layout)[0].pageId, r1.firstPageId);

  const r2 = absorbPagesIntoState(r1.state, [
    { title: '飞书文档', url: 'https://feishu.cn/docx/abc' }
  ], { autoSplit: true });
  assert.equal(r2.addedCount, 1);
  assert.equal(collectPanes(r2.state.workspaces[0].layout).length, 2);
});
