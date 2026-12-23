import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createEmptyPane,
  splitPane,
  closePane,
  updateSplitRatio,
  assignPageToPane,
  clearPageFromLayout,
  collectPanes,
  sanitizeLayout
} from '../src/shared/layout-tree.js';

test('splitPane 支持上下左右四方向分裂且原窗格 ID 保持不变', () => {
  const root = { type: 'pane', id: 'p1', pageId: 'pg1' };

  const right = splitPane(root, 'p1', 'right', 'pg2');
  assert.equal(right.layout.type, 'split');
  assert.equal(right.layout.direction, 'horizontal');
  assert.equal(right.layout.first.id, 'p1');
  assert.equal(right.layout.second.id, right.newPaneId);
  assert.equal(right.layout.second.pageId, 'pg2');

  const top = splitPane(right.layout, right.newPaneId, 'top', 'pg3');
  assert.equal(collectPanes(top.layout).length, 3);
  assert.equal(top.layout.second.direction, 'vertical');
  assert.equal(top.layout.second.first.pageId, 'pg3');
  assert.equal(top.layout.second.second.id, right.newPaneId);
});

test('closePane 自动提升兄弟节点，关闭最后一个窗格仅清空 pageId', () => {
  const root = { type: 'pane', id: 'p1', pageId: 'pg1' };
  const s1 = splitPane(root, 'p1', 'right', 'pg2');
  const s2 = splitPane(s1.layout, s1.newPaneId, 'bottom', 'pg3');

  const c1 = closePane(s2.layout, s1.newPaneId);
  assert.equal(collectPanes(c1.layout).length, 2);

  const c2 = closePane(c1.layout, 'p1');
  assert.equal(collectPanes(c2.layout).length, 1);
  assert.equal(c2.layout.type, 'pane');
  assert.equal(c2.layout.pageId, 'pg3');

  const c3 = closePane(c2.layout, c2.layout.id);
  assert.equal(c3.layout.type, 'pane');
  assert.equal(c3.layout.pageId, null);
});

test('updateSplitRatio 严格限制边界在 [0.12, 0.88]', () => {
  const root = createEmptyPane('pg1');
  const s1 = splitPane(root, root.id, 'right', 'pg2');

  assert.equal(updateSplitRatio(s1.layout, s1.layout.id, 0.01).ratio, 0.12);
  assert.equal(updateSplitRatio(s1.layout, s1.layout.id, 0.99).ratio, 0.88);
  assert.equal(updateSplitRatio(s1.layout, s1.layout.id, 0.42).ratio, 0.42);
});

test('assignPageToPane 与 clearPageFromLayout 保持不可变更新', () => {
  const root = { type: 'pane', id: 'p1', pageId: null };
  const assigned = assignPageToPane(root, 'p1', 'pg9');
  assert.notEqual(assigned, root);
  assert.equal(assigned.pageId, 'pg9');

  const cleared = clearPageFromLayout(assigned, 'pg9');
  assert.equal(cleared.pageId, null);
});

test('sanitizeLayout 自动清理非法节点与失效 pageId 引用', () => {
  const broken = {
    type: 'split',
    direction: 'diagonal',
    ratio: 5,
    first: { type: 'pane', id: 'ok1', pageId: 'valid_pg' },
    second: { type: 'pane', id: 'ok2', pageId: 'deleted_pg' }
  };
  const clean = sanitizeLayout(broken, new Set(['valid_pg']));
  assert.equal(clean.direction, 'horizontal');
  assert.equal(clean.ratio, 0.88);
  assert.equal(clean.first.pageId, 'valid_pg');
  assert.equal(clean.second.pageId, null);
});
