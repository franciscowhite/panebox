// 从开源免费图标库 Lucide Icons (ISC/MIT License) 同步 SVG 图标到本地并编译零依赖图标模块
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const rootDir = resolve(import.meta.dirname, '..');
const outDir = join(rootDir, 'icons', 'lucide');
const registryFile = join(rootDir, 'src', 'shared', 'icons.js');

const ICON_NAMES = [
  // 容器与页面语义图标
  'layout-dashboard', 'file-text', 'bar-chart-3', 'database',
  'folder-kanban', 'layers', 'workflow', 'globe',
  // 操作与工具栏图标
  'plus', 'search', 'inbox', 'columns-2', 'rows-2',
  'maximize-2', 'minimize-2', 'monitor', 'app-window',
  'chevron-up', 'chevron-down', 'chevron-right', 'more-horizontal',
  'pin', 'pin-off', 'moon', 'sun', 'refresh-cw', 'external-link',
  'x', 'trash-2', 'archive', 'archive-restore', 'eraser', 'clock',
  'download', 'upload', 'shield-check', 'shield-off', 'keyboard',
  'settings-2', 'git-branch', 'corner-down-right', 'zap', 'activity',
  'panel-top-close', 'panel-top-open', 'pencil', 'power', 'sliders-horizontal',
  'check', 'sparkles', 'house', 'image', 'arrow-right', 'bookmark', 'copy', 'link'
];

const CDN_BASES = [
  'https://cdn.jsdelivr.net/npm/lucide-static@latest/icons',
  'https://unpkg.com/lucide-static@latest/icons'
];

async function fetchSvg(name) {
  for (const base of CDN_BASES) {
    try {
      const res = await fetch(`${base}/${name}.svg`, { signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const text = await res.text();
        if (text.includes('<svg')) return text;
      }
    } catch {
      // 自动回退下一个镜像源
    }
  }
  throw new Error(`无法下载图标: ${name}`);
}

mkdirSync(outDir, { recursive: true });

const iconPaths = {};
const failed = [];

await Promise.all(
  ICON_NAMES.map(async (name) => {
    try {
      const raw = await fetchSvg(name);
      writeFileSync(join(outDir, `${name}.svg`), raw, 'utf8');
      const inner = raw
        .replace(/^[\s\S]*?<svg[^>]*>/i, '')
        .replace(/<\/svg>[\s\S]*$/i, '')
        .replace(/\r?\n/g, ' ')
        .replace(/\s{2,}/g, ' ')
        .trim();
      iconPaths[name] = inner;
    } catch {
      failed.push(name);
    }
  })
);

if (failed.length > 0) {
  console.warn('部分图标下载失败:', failed);
}

const sortedKeys = Object.keys(iconPaths).sort();
const ordered = {};
for (const k of sortedKeys) ordered[k] = iconPaths[k];

const lines = [
  '// 开源免费矢量图标库：Lucide Icons (ISC License, https://lucide.dev)',
  '// 由 scripts/sync-icons.mjs 下载至 icons/lucide/*.svg 并编译为本地零延迟模块',
  '',
  `export const ICON_PATHS = ${JSON.stringify(ordered, null, 2)};`,
  '',
  '/**',
  ' * 渲染统一 1.75px 描边宽度的 Lucide 矢量图标',
  ' */',
  'export function icon(name, size = 14, extraClass = \'\') {',
  '  const inner = ICON_PATHS[name] || ICON_PATHS.globe || \'\';',
  '  const cls = extraClass ? `pb-icon ${extraClass}` : \'pb-icon\';',
  '  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;',
  '}',
  ''
];

writeFileSync(registryFile, lines.join('\n'), 'utf8');
console.log(`Synced ${sortedKeys.length}/${ICON_NAMES.length} Lucide icons -> src/shared/icons.js`);
