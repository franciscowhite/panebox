// URL 规范化、安全过滤与文本转义纯函数工具

const BLOCKED_PROTOCOLS = ['javascript:', 'data:', 'vbscript:', 'file:', 'chrome:', 'edge:', 'about:', 'chrome-extension:'];

/**
 * 规范化用户输入或拖入的网址，拒绝不安全协议
 */
export function normalizeUrl(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';

  const lower = text.toLowerCase();
  for (const proto of BLOCKED_PROTOCOLS) {
    if (lower.startsWith(proto)) return '';
  }

  let candidate = text;
  if (!/^https?:\/\//i.test(candidate)) {
    if (/^(localhost|(\d{1,3}\.){3}\d{1,3}|[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)+)(:\d+)?(\/.*)?$/i.test(candidate)) {
      candidate = `https://${candidate}`;
    } else {
      return '';
    }
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

/**
 * 判断标签页 URL 是否为可吸入的普通网页
 */
export function isAbsorbableUrl(url, extensionOriginPrefix = '') {
  if (!url || typeof url !== 'string') return false;
  if (extensionOriginPrefix && url.startsWith(extensionOriginPrefix)) return false;
  return /^https?:\/\//i.test(url);
}

/**
 * 提取域名展示文案
 */
export function getHostname(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return String(url || '');
  }
}

/**
 * 格式化定时刷新间隔
 */
export function formatRefreshLabel(sec) {
  if (!sec || sec <= 0) return '关';
  if (sec < 60) return `${sec}秒`;
  return `${Math.round(sec / 60)}分`;
}

/**
 * HTML 安全转义（防 XSS）
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// 同一资源内部常见子 Tab 路径尾段（切换这些段属于同页看不同 Tab，不应触发自动拆分子页）
const SUB_TAB_SEGMENTS = new Set([
  'overview', 'details', 'detail', 'schema', 'model', 'structure', 'data-structure', 'struct',
  'fields', 'field', 'columns', 'column', 'sample', 'samples', 'rows', 'table',
  'cards', 'card', 'charts', 'chart', 'security', 'permission', 'permissions', 'auth', 'acl',
  'update', 'updates', 'schedule', 'history', 'lineage', 'blood', 'relation', 'relations',
  'create', 'advanced', 'check', 'metadata-check', 'quality', 'rule', 'rules', 'monitor',
  'preview', 'data', 'settings', 'setting', 'config', 'edit', 'view', 'basic', 'summary',
  'info', 'meta', 'metadata', 'log', 'logs', 'runs', 'run', 'tab', 'etl', 'index', 'default'
]);

// 通用占位标题与按钮动作词（不应锁死为页面名称，也绝不参与同名去重）
export const GENERIC_PAGE_TITLES = new Set([
  '水滴', '观远', '观远bi', '孔明bi', 'guandata',
  '数据集', '智能etl', '数据分析', '数据准备', '数据应用', '云市场',
  '首页', '工作台', '飞书云文档', '加载中', 'loading',
  '编辑', '查看', '详情', '新建', '打开', '预览', '设置', '更多', '另存为', '点击前往', '前往',
  'edit', 'view', 'detail', 'details', 'preview', 'new', 'create'
]);

export function isGenericPageTitle(title) {
  const s = String(title || '').trim().toLowerCase();
  if (!s) return true;
  return GENERIC_PAGE_TITLES.has(s);
}

/**
 * 判断路径段是否为唯一资源 ID（如观远 24 位 hex/字母数字 ID、UUID、雪花数字 ID、长编码 ID）
 * 一旦路径命中唯一资源 ID，其后追加的任意子 Tab 段（无论英文或自定义命名）均属于同一核心资源！
 */
export function isResourceIdSegment(seg) {
  const s = String(seg || '').trim();
  if (!s) return false;
  // 纯数字长 ID（>= 5 位，如 /page/123456）
  if (/^\d{5,}$/.test(s)) return true;
  // 标准 UUID（含或不含连字符）
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  // 长十六进制或混合字母数字 ID（>= 12 位且包含数字，如 f517cbc8745574101a26e2d6、a_af5fd7-3f68...）
  if (s.length >= 12 && /\d/.test(s) && /^[a-z0-9_-]+$/i.test(s)) return true;
  // 带前缀的典型资源 ID（如 ds_12345、p_9f8a7b、card-88219 等，长度 >= 6 且含数字）
  if (/^[a-z]{1,6}[_-][a-z0-9_-]{4,}$/i.test(s) && /\d/.test(s)) return true;
  return false;
}

function normalizeResourcePath(pathStr) {
  const segs = String(pathStr || '')
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);

  if (segs.length === 0) return '/';

  // 策略 1（结构级截断）：若路径中包含唯一资源 ID，则截断到最后一个资源 ID 为止，后续所有子 Tab 段一律剥离！
  // 例：/data-center/data-source/f517cbc8745574101a26e2d6/overview/data-structure -> /data-center/data-source/f517cbc8745574101a26e2d6
  let lastIdIdx = -1;
  for (let i = 0; i < segs.length; i += 1) {
    if (isResourceIdSegment(segs[i])) lastIdIdx = i;
  }
  if (lastIdIdx >= 0) {
    return `/${segs.slice(0, lastIdIdx + 1).join('/')}`;
  }

  // 策略 2（无 ID 路径兜底）：从末尾剥离常见子 Tab 尾段（至少保留前 2 段）
  while (segs.length > 2 && SUB_TAB_SEGMENTS.has(segs[segs.length - 1].toLowerCase())) {
    segs.pop();
  }
  return `/${segs.join('/')}`;
}

export const AUTH_URL_RE = /(oauth|sso|login|signin|sign-in|passport|authorize|wechat\.com|alipay\.com|account\.|auth\.)/i;

const DOWNLOAD_EXT_RE = /\.(csv|xlsx|xls|xlsm|zip|tar|gz|tgz|rar|7z|pdf|docx|doc|pptx|ppt|txt|sql|parquet|orc|avro|dmg|exe|msi|apk|deb|rpm|png|jpg|jpeg|webp|gif|svg|mp4|mp3|wav)$/i;
const DOWNLOAD_HOST_RE = /(\.oss-[a-z0-9-]+\.aliyuncs\.com|\.s3[.-][a-z0-9-]*\.amazonaws\.com|\.cos\.[a-z0-9-]+\.myqcloud\.com|\.obs\.[a-z0-9-]+\.myhuaweicloud\.com|\.tos-[a-z0-9-]+\.volces\.com|upload-and-download)/i;
const DOWNLOAD_PATH_RE = /(\/download(?:\/|$)|\/export(?:\/|$)|\/file\/download|\/attachment(?:\/|$)|\/export[_-]?file|\/download[_-]?file)/i;
const DOWNLOAD_QUERY_RE = /(response-content-disposition=attachment|content-disposition=attachment|ossaccesskeyid=|x-amz-signature=|q-signature=|(&|\?)download=(1|true)|(&|\?)export=(1|true)|(&|\?)attachment=)/i;

/**
 * 判断 URL 是否为文件下载 / 报表导出 / 对象存储签名直链（如阿里云 DataWorks OSS 导出、CSV/Excel/ZIP 下载）
 * 这类链接必须直接放行给浏览器原生下载，绝不能拦截收编为容器子页！
 */
export function isDownloadUrl(url) {
  if (!url || typeof url !== 'string') return false;
  try {
    const u = new URL(url);
    const full = u.href;
    if (DOWNLOAD_QUERY_RE.test(full)) return true;
    if (DOWNLOAD_HOST_RE.test(u.hostname)) return true;
    if (DOWNLOAD_EXT_RE.test(u.pathname)) return true;
    if (DOWNLOAD_PATH_RE.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * 判断 URL 是否为登录/鉴权/SSO 跳转（鉴权页绝不拆分为子页）
 */
export function isAuthUrl(url) {
  return Boolean(url && AUTH_URL_RE.test(String(url)));
}

/**
 * 判断 URL 路径（含 Hash 路径）是否已包含唯一资源 ID 段
 */
export function hasPathResourceId(url) {
  try {
    const u = new URL(url);
    const parts = [
      ...u.pathname.split('/'),
      ...(u.hash.startsWith('#/') ? u.hash.slice(1).split('?')[0].split('/') : [])
    ];
    return parts.some((seg) => isResourceIdSegment(seg));
  } catch {
    return false;
  }
}

/**
 * 判断路径段是否为高熵全局唯一 ID（如 16+ 位十六进制/混合串、标准 UUID）
 * 这类 ID 在同域名下全局唯一，即便站点重定向改变前缀（如 /data-source/<id> -> /data-center/data-source/<id>/overview）仍指向同一资源！
 */
export function isStrongUniqueIdSegment(seg) {
  const s = String(seg || '').trim();
  if (!s) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return true;
  if (s.length >= 16 && /\d/.test(s) && /[a-z]/i.test(s) && /^[a-z0-9_-]+$/i.test(s)) return true;
  return false;
}

/**
 * 提取 URL 路径或 Hash 中最后一个高熵唯一资源 ID（若不存在则返回空串）
 */
export function extractStrongUniqueId(url) {
  try {
    const u = new URL(url);
    const hashPath = (u.hash && u.hash.startsWith('#/')) ? u.hash.slice(1).split('?')[0] : '';
    const allSegs = [
      ...u.pathname.split('/'),
      ...(hashPath ? hashPath.split('/') : [])
    ].map((s) => s.trim()).filter(Boolean);

    let lastStrongId = '';
    for (const seg of allSegs) {
      if (isStrongUniqueIdSegment(seg)) lastStrongId = seg.toLowerCase();
    }
    return lastStrongId;
  } catch {
    return '';
  }
}

/**
 * 提取网页核心资源身份（用于判断 SPA 跳转是「同页面切 Tab/改筛选器/前缀重定向」还是「真正切到了另一个看板/数据源」）
 * 1) 若同域路径或 Hash 中含高熵唯一资源 ID（如观远 24 位 ID / UUID），直接以 `${origin}#id:${id}` 归一，抗任意前后缀重写！
 * 2) 否则兼容 Path 路由以及任意路径前缀下的 Hash 路由（如 /#/data-source/id、/bi/#/page/id）。
 */
export function extractResourceIdentity(url) {
  try {
    const u = new URL(url);
    const origin = u.origin.toLowerCase();
    const lastStrongId = extractStrongUniqueId(url);
    if (lastStrongId) {
      return `${origin}#id:${lastStrongId}`;
    }

    const hashPath = (u.hash && u.hash.startsWith('#/')) ? u.hash.slice(1).split('?')[0] : '';
    const cleanPath = u.pathname === '/' ? '' : normalizeResourcePath(u.pathname);
    if (hashPath) {
      return `${origin}${cleanPath}#${normalizeResourcePath(hashPath)}`;
    }

    return `${origin}${normalizeResourcePath(u.pathname)}`;
  } catch {
    return String(url || '').trim();
  }
}

/**
 * 清洗 BI 卡片链接附带的冗余统计尾巴（如 "案例信息 2772127行 7列" -> "案例信息"）
 */
export function cleanPageTitle(raw, fallback = '') {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .replace(/\s+\d[\d,.]*\s*行(?:\s+\d[\d,.]*\s*列)?.*$/i, '')
    .replace(/\s*最近更新[:：].*$/i, '')
    .trim();
  return (s || fallback).slice(0, 64);
}

/**
 * 构建搜索引擎查询 URL
 */
export function buildSearchUrl(query, engine = 'bing') {
  const q = encodeURIComponent(String(query || '').trim());
  if (engine === 'google') return `https://www.google.com/search?q=${q}`;
  if (engine === 'baidu') return `https://www.baidu.com/s?wd=${q}`;
  return `https://www.bing.com/search?q=${q}`;
}
