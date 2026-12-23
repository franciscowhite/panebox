// 一键构建可直接发布至 GitHub Releases / Chrome Web Store 的精简扩展压缩包

import { readFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const rootDir = resolve(import.meta.dirname, '..');
const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));
const distDir = join(rootDir, 'dist');
const outZip = join(distDir, `panebox-v${manifest.version}.zip`);

mkdirSync(distDir, { recursive: true });
if (existsSync(outZip)) rmSync(outZip);

const includeList = ['manifest.json', 'rules.json', 'icons', 'src', 'LICENSE', 'README.md'];

if (process.platform === 'win32') {
  const pathsArg = includeList.map((p) => `'${join(rootDir, p)}'`).join(', ');
  const psCmd = `Compress-Archive -Path ${pathsArg} -DestinationPath '${outZip}' -Force`;
  const res = spawnSync('powershell', ['-NoProfile', '-Command', psCmd], { stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status || 1);
} else {
  const res = spawnSync('zip', ['-r', outZip, ...includeList], { cwd: rootDir, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status || 1);
}

console.log(`Release bundle created: ${outZip}`);
