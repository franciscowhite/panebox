// 一键构建可直接发布至 GitHub Releases / Chrome Web Store 的精简扩展压缩包
// 仅打包运行时所需文件，自动排除开发期 icons/lucide 源 SVG（运行时已编译内联至 src/shared/icons.js）

import { readFileSync, mkdirSync, existsSync, rmSync, cpSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const rootDir = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));
const distDir = join(rootDir, 'dist');
const stageDir = join(distDir, 'stage');
const outZip = join(distDir, `panebox-v${manifest.version}.zip`);

mkdirSync(distDir, { recursive: true });
if (existsSync(stageDir)) rmSync(stageDir, { recursive: true, force: true });
if (existsSync(outZip)) rmSync(outZip);
mkdirSync(join(stageDir, 'icons'), { recursive: true });

for (const file of ['manifest.json', 'rules.json', 'LICENSE', 'README.md']) {
  cpSync(join(rootDir, file), join(stageDir, file));
}
for (const iconFile of ['icon.svg', 'icon16.png', 'icon48.png', 'icon128.png']) {
  cpSync(join(rootDir, 'icons', iconFile), join(stageDir, 'icons', iconFile));
}
cpSync(join(rootDir, 'src'), join(stageDir, 'src'), { recursive: true });

try {
  if (process.platform === 'win32') {
    const psCmd = `Compress-Archive -Path '${stageDir}\\*' -DestinationPath '${outZip}' -Force`;
    const res = spawnSync('powershell', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status || 1);
  } else {
    const res = spawnSync('zip', ['-r', outZip, '.'], { cwd: stageDir, stdio: 'inherit' });
    if (res.status !== 0) process.exit(res.status || 1);
  }
} finally {
  rmSync(stageDir, { recursive: true, force: true });
}

console.log(`Release bundle created: ${outZip}`);
