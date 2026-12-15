import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID, pluginPaths } from '../lib/paths.mjs';
import { stopRuntimes } from '../lib/runtime-control.mjs';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  console.error(`需要 Node.js 22.13 或更高版本，当前为 ${process.versions.node}`);
  process.exit(1);
}

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const homeIdx = args.indexOf('--home');
const customHome = homeIdx >= 0 ? args[homeIdx + 1] : undefined;
const paths = pluginPaths(customHome);

const FILES_TO_INSTALL = [
  'plugin.json',
  'package.json',
  'LICENSE',
  'assets/logo.svg',
  'sidecars/voice-history/sidecar.json',
  'sidecars/voice-history/main.mjs',
  'lib/paths.mjs',
  'lib/stream-engine.mjs',
  'lib/session-store.mjs',
  'lib/runtime-control.mjs',
  'lib/cdp-host.mjs',
  'lib/sidecar-ui.mjs',
  'lib/renderer-client.js'
];
const OPTIONAL_FILES = ['README.md', 'DESIGN.md'];
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function retryFs(fn, attempts = 10, delayMs = 120) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      if (i >= attempts || !RETRYABLE.has(err?.code)) throw err;
      await sleep(delayMs);
    }
  }
}

function pruneExtraFiles(rootDir, keepSet, relPrefix = '') {
  if (!existsSync(rootDir)) return;
  for (const name of readdirSync(rootDir)) {
    const abs = join(rootDir, name);
    const rel = relPrefix ? `${relPrefix}/${name}` : name;
    const st = lstatSync(abs);
    if (st.isDirectory()) {
      pruneExtraFiles(abs, keepSet, rel);
      try {
        if (readdirSync(abs).length === 0) rmdirSync(abs);
      } catch {}
    } else if (!keepSet.has(rel)) {
      try { unlinkSync(abs); } catch {}
    }
  }
}

async function main() {
  if (resolve(sourceRoot).toLowerCase() === resolve(paths.installedDir).toLowerCase()) {
    throw new Error('不能在已安装插件目录内部重复安装');
  }

  if (existsSync(paths.installedDir)) {
    if (lstatSync(paths.installedDir).isSymbolicLink()) {
      throw new Error(`目标路径为符号链接，拒绝覆写：${paths.installedDir}`);
    }
    const existingManifest = join(paths.installedDir, 'plugin.json');
    if (existsSync(existingManifest)) {
      const parsed = JSON.parse(readFileSync(existingManifest, 'utf8'));
      if (parsed.name !== PLUGIN_ID) {
        throw new Error(`目标目录包含其他插件（${parsed.name}），已中止安装`);
      }
    }
  }

  mkdirSync(paths.installedDir, { recursive: true });

  // Copy in-place with retry so Windows CWD handles held by an active sidecar never cause EPERM.
  const installedFiles = [];
  for (const rel of FILES_TO_INSTALL) {
    const src = join(sourceRoot, rel);
    if (!existsSync(src)) throw new Error(`缺少必需源文件：${rel}`);
    const dest = join(paths.installedDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    await retryFs(() => copyFileSync(src, dest));
    installedFiles.push(rel);
  }
  for (const rel of OPTIONAL_FILES) {
    const src = join(sourceRoot, rel);
    if (!existsSync(src)) continue;
    const dest = join(paths.installedDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    await retryFs(() => copyFileSync(src, dest));
    installedFiles.push(rel);
  }

  // On Windows, pin absolute node.exe path in installed sidecar.json so non-interactive sidecar spawn always succeeds.
  if (process.platform === 'win32' && existsSync(process.execPath)) {
    const sidecarJsonPath = join(paths.installedDir, 'sidecars', 'voice-history', 'sidecar.json');
    const sidecarCfg = JSON.parse(readFileSync(sidecarJsonPath, 'utf8'));
    sidecarCfg.command = process.execPath;
    await retryFs(() => writeFileSync(sidecarJsonPath, JSON.stringify(sidecarCfg, null, 2) + '\n', 'utf8'));
  }

  const pkg = JSON.parse(readFileSync(join(sourceRoot, 'package.json'), 'utf8'));
  await retryFs(() => writeFileSync(
    join(paths.installedDir, '.ptmod-install.json'),
    JSON.stringify({
      id: PLUGIN_ID,
      version: pkg.version,
      installedAt: new Date().toISOString(),
      nodeExecPath: process.execPath,
      files: installedFiles
    }, null, 2) + '\n',
    'utf8'
  ));

  const keepSet = new Set([...installedFiles, '.ptmod-install.json']);
  pruneExtraFiles(paths.installedDir, keepSet);

  // Gracefully stop previous sidecar AFTER updating files so Antigravity's restart_policy immediately boots the new code.
  const { stopped } = await stopRuntimes(paths.runtimeDir);
  if (stopped > 0) {
    console.log(`已触发热重载（停止旧 Sidecar 实例 ${stopped} 个，等待 Antigravity 自动拉起新版）。`);
  }

  console.log(`已安装 ${PLUGIN_ID} v${pkg.version}`);
  console.log(`安装目录：${paths.installedDir}`);
  console.log(`数据目录：${paths.dataDir}`);
  console.log('提示：如 Antigravity 未立即自动加载新 Sidecar，可重启 Antigravity 或在插件页启用，随后即可在右上角看到「语音历史」面板。');
}

main().catch(err => {
  console.error('安装失败：', err?.message || err);
  process.exitCode = 1;
});
