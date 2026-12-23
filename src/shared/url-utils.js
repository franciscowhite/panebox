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
