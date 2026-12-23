import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  isAbsorbableUrl,
  getHostname,
  formatRefreshLabel,
  escapeHtml
} from '../src/shared/url-utils.js';
import { computeDropZone } from '../src/workspace/drop-zone.js';

test('normalizeUrl 自动补全 https 并拦截危险或内置协议', () => {
  assert.equal(normalizeUrl('bi.example.com/dash'), 'https://bi.example.com/dash');
  assert.equal(normalizeUrl('http://localhost:3000/test'), 'http://localhost:3000/test');
  assert.equal(normalizeUrl('javascript:alert(1)'), '');
  assert.equal(normalizeUrl('chrome://extensions'), '');
  assert.equal(normalizeUrl('file:///C:/secret.txt'), '');
  assert.equal(normalizeUrl('not a url'), '');
});

test('isAbsorbableUrl 过滤自身扩展页与非 http(s) 页面', () => {
  const ext = 'chrome-extension://abcdef/';
  assert.equal(isAbsorbableUrl('https://bi.example.com/dashboard/a', ext), true);
  assert.equal(isAbsorbableUrl('chrome-extension://abcdef/src/workspace/workspace.html', ext), false);
  assert.equal(isAbsorbableUrl('edge://settings', ext), false);
});

test('getHostname / formatRefreshLabel / escapeHtml', () => {
  assert.equal(getHostname('https://bi.example.com/etl/1'), 'bi.example.com');
  assert.equal(formatRefreshLabel(0), '关');
  assert.equal(formatRefreshLabel(30), '30秒');
  assert.equal(formatRefreshLabel(300), '5分');
  assert.equal(escapeHtml('<script>"a&b"</script>'), '&lt;script&gt;&quot;a&amp;b&quot;&lt;/script&gt;');
});

test('computeDropZone 精准判定五区拖拽热区', () => {
  const rect = { left: 0, top: 0, width: 1000, height: 800 };
  assert.equal(computeDropZone(500, 400, rect), 'center');
  assert.equal(computeDropZone(50, 400, rect), 'left');
  assert.equal(computeDropZone(950, 400, rect), 'right');
  assert.equal(computeDropZone(500, 40, rect), 'top');
  assert.equal(computeDropZone(500, 760, rect), 'bottom');
});
