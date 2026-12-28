import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeUrl,
  isAbsorbableUrl,
  getHostname,
  formatRefreshLabel,
  escapeHtml,
  extractResourceIdentity,
  isAuthUrl,
  isDownloadUrl,
  isGenericPageTitle,
  isResourceIdSegment,
  cleanPageTitle,
  buildSearchUrl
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

test('extractResourceIdentity 区分同页切 Tab 与跨数据集/跨模块跳转', () => {
  // 同一个数据集内切 概览 / 模型结构 / 血缘关系，或改筛选参数 -> 身份相同，绝不误拆
  assert.equal(
    extractResourceIdentity('https://bi.example.com/data-source/ds123/details/overview'),
    extractResourceIdentity('https://bi.example.com/data-source/ds123/details/schema')
  );
  assert.equal(
    extractResourceIdentity('https://bi.example.com/dashboard/p1?range=7d'),
    extractResourceIdentity('https://bi.example.com/dashboard/p1?range=30d')
  );

  // 切换不同数据集 ID 或从看板切到数据准备 -> 身份不同，自动拆分为衍生子页
  assert.notEqual(
    extractResourceIdentity('https://bi.example.com/data-source/ds123/details/overview'),
    extractResourceIdentity('https://bi.example.com/data-source/ds999/details/overview')
  );
  assert.notEqual(
    extractResourceIdentity('https://bi.example.com/dashboard/p1'),
    extractResourceIdentity('https://bi.example.com/data-source/ds123/etl/details/overview')
  );

  // 兼容 Hash 路由 SPA（含带路径前缀如 /bi/#/ 与 /index.html#/）
  assert.equal(
    extractResourceIdentity('https://bi.example.com/#/data-source/abc/overview'),
    extractResourceIdentity('https://bi.example.com/#/data-source/abc/cards')
  );
  assert.notEqual(
    extractResourceIdentity('https://bi.example.com/#/data-source/abc/overview'),
    extractResourceIdentity('https://bi.example.com/#/data-source/xyz/overview')
  );
  assert.equal(
    extractResourceIdentity('https://bi.example.com/bi/#/data-source/abc/overview'),
    extractResourceIdentity('https://bi.example.com/bi/#/data-source/abc/schema')
  );
  assert.notEqual(
    extractResourceIdentity('https://bi.example.com/bi/#/page/p1'),
    extractResourceIdentity('https://bi.example.com/bi/#/data-source/ds2/overview')
  );

  // 唯一资源 ID 结构级截断：任意未知子 Tab 尾段（如 /data-structure、/metadata-check、/custom-tab）一律归为同一资源
  assert.equal(isResourceIdSegment('f517cbc8745574101a26e2d6'), true);
  assert.equal(isResourceIdSegment('overview'), false);
  assert.equal(
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/overview/data-structure'),
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/custom-unknown-tab')
  );
  assert.equal(
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6'),
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/f517cbc8745574101a26e2d6/metadata-check')
  );
  // 抗路径前缀重写：/data-source/<24hex> 与 /data-center/data-source/<24hex>/etl/overview 指向同一高熵资源 ID
  assert.equal(
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/fe4f496bcf2c144189880c87/details/overview'),
    extractResourceIdentity('https://kongming.shuiditech.com/data-center/data-source/fe4f496bcf2c144189880c87/overview/structure')
  );
  assert.notEqual(
    extractResourceIdentity('https://kongming.shuiditech.com/page/b8841713cbde4aa8a81016fc'),
    extractResourceIdentity('https://kongming.shuiditech.com/data-source/fe4f496bcf2c144189880c87/details/overview')
  );
  assert.equal(isGenericPageTitle('水滴'), true);
  assert.equal(isGenericPageTitle('在线服务总结_v2'), false);
});

test('isAuthUrl 与 isDownloadUrl 准确放行登录与文件导出下载直链', () => {
  assert.equal(isAuthUrl('https://sso.shuiditech.com/next/login?appId=1'), true);
  assert.equal(isAuthUrl('https://accounts.example.com/oauth/authorize'), true);
  assert.equal(isAuthUrl('https://kongming.shuiditech.com/data-source/abc/overview'), false);

  // 阿里云 DataWorks / OSS 签名下载、S3 导出、文件后缀与下载接口应 100% 放行原生下载
  assert.equal(isDownloadUrl('https://dataworks-upload-and-download-cn-beijing.oss-cn-beijing.aliyuncs.com/result.csv?Expires=1766914911&OSSAccessKeyId=abc&Signature=xyz'), true);
  assert.equal(isDownloadUrl('https://bucket.s3.ap-east-1.amazonaws.com/export?X-Amz-Signature=123'), true);
  assert.equal(isDownloadUrl('https://bi.example.com/api/v1/report/download?id=99'), true);
  assert.equal(isDownloadUrl('https://cdn.example.com/files/report-2026.xlsx'), true);
  // 正常 BI 看板、数据集、ETL 页面绝不误判为下载链接
  assert.equal(isDownloadUrl('https://kongming.shuiditech.com/page/b8841713cbde4aa8a81016fc'), false);
  assert.equal(isDownloadUrl('https://kongming.shuiditech.com/data-source/fe4f496bcf2c144189880c87/details/overview'), false);
  assert.equal(isDownloadUrl('https://kongming.shuiditech.com/card/s8ab829e318574905b1609c0/edit?pgId=123'), false);
});

test('cleanPageTitle 与 buildSearchUrl 清洗冗长统计尾巴并正确构建搜索链接', () => {
  assert.equal(cleanPageTitle('案例信息 2772127行 7列 最近更新：2026-12-28'), '案例信息');
  assert.equal(cleanPageTitle('在线会话测试验证 4065203行 45列'), '在线会话测试验证');
  assert.equal(cleanPageTitle('  ', 'fallback'), 'fallback');

  assert.equal(buildSearchUrl('ClickHouse 窗口函数', 'bing'), 'https://www.bing.com/search?q=ClickHouse%20%E7%AA%97%E5%8F%A3%E5%87%BD%E6%95%B0');
  assert.equal(buildSearchUrl('panebox', 'google'), 'https://www.google.com/search?q=panebox');
  assert.equal(buildSearchUrl('飞书文档', 'baidu'), 'https://www.baidu.com/s?wd=%E9%A3%9E%E4%B9%A6%E6%96%87%E6%A1%A3');
});
