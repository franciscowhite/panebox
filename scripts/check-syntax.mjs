// 工程级全量校验脚本：检查 manifest/rules JSON、引用文件存在性及所有 JS 模块语法

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const rootDir = resolve(import.meta.dirname, '..');

function walkJsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkJsFiles(full, out);
    } else if (name.endsWith('.js') || name.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const manifest = JSON.parse(readFileSync(join(rootDir, 'manifest.json'), 'utf8'));
const rules = JSON.parse(readFileSync(join(rootDir, 'rules.json'), 'utf8'));

if (!Array.isArray(rules) || rules.length === 0) {
  throw new Error('rules.json 不能为空');
}

const requiredPaths = [
  ...Object.values(manifest.icons || {}),
  manifest.action?.default_popup,
  manifest.background?.service_worker,
  ...(manifest.declarative_net_request?.rule_resources || []).map((r) => r.path),
  'src/workspace/workspace.html',
  'src/workspace/styles/workspace.css',
  'src/workspace/main.js',
  'src/workspace/omnibox.js',
  'src/workspace/start-page.js',
  'src/content/frame-interceptor-main.js'
].filter(Boolean);

for (const rel of requiredPaths) {
  const full = join(rootDir, rel);
  if (!existsSync(full)) {
    throw new Error(`Manifest 或入口引用的文件缺失: ${rel}`);
  }
}

const jsFiles = walkJsFiles(rootDir);
for (const file of jsFiles) {
  const res = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (res.status !== 0) {
    console.error(res.stderr);
    throw new Error(`语法校验失败: ${file}`);
  }
}

console.log(`Check PASSED: manifest + rules + ${requiredPaths.length} required assets + ${jsFiles.length} JS/MJS modules`);
