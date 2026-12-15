import { existsSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PLUGIN_ID, pluginPaths } from '../lib/paths.mjs';
import { stopRuntimes } from '../lib/runtime-control.mjs';

const args = process.argv.slice(2);
const homeIdx = args.indexOf('--home');
const customHome = homeIdx >= 0 ? args[homeIdx + 1] : undefined;
const keepData = args.includes('--keep-data');
const paths = pluginPaths(customHome);
const LOCK_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

function pruneBestEffort(target) {
  let st;
  try { st = lstatSync(target); } catch (err) { if (err?.code === 'ENOENT') return true; throw err; }
  if (st.isSymbolicLink()) throw new Error(`清理目录中包含符号链接：${target}`);
  if (!st.isDirectory()) {
    try { unlinkSync(target); return true; }
    catch (err) { if (LOCK_CODES.has(err?.code)) return false; throw err; }
  }
  let allRemoved = true;
  for (const name of readdirSync(target)) {
    if (!pruneBestEffort(join(target, name))) allRemoved = false;
  }
  try { rmdirSync(target); return allRemoved; }
  catch (err) { if (LOCK_CODES.has(err?.code)) return false; throw err; }
}

async function main() {
  try { process.chdir(tmpdir()); } catch {}

  const { stopped } = await stopRuntimes(paths.runtimeDir);
  if (stopped > 0) {
    console.log(`已停止 ${stopped} 个运行中的语音历史 Sidecar 实例并清理前端注入。`);
  }

  const lockedPaths = [];
  if (existsSync(paths.installedDir)) {
    if (lstatSync(paths.installedDir).isSymbolicLink()) {
      throw new Error(`目标目录为符号链接，拒绝删除：${paths.installedDir}`);
    }
    const manifestPath = join(paths.installedDir, 'plugin.json');
    if (existsSync(manifestPath)) {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (parsed.name !== PLUGIN_ID) {
        throw new Error(`目标目录归属不匹配（${parsed.name}），已取消删除`);
      }
    }
    const ok = pruneBestEffort(paths.installedDir);
    if (ok && !existsSync(paths.installedDir)) {
      console.log(`已删除插件目录：${paths.installedDir}`);
    } else if (existsSync(paths.installedDir)) {
      lockedPaths.push(paths.installedDir);
    }
  } else {
    console.log('插件目录不存在，无需删除。');
  }

  if (!keepData) {
    if (existsSync(paths.dataDir)) {
      const ok = pruneBestEffort(paths.dataDir);
      if (ok && !existsSync(paths.dataDir)) {
        console.log(`已清理私有数据目录：${paths.dataDir}`);
      } else if (existsSync(paths.dataDir)) {
        lockedPaths.push(paths.dataDir);
      }
    }
  } else {
    console.log(`已按 --keep-data 保留私有历史记录目录：${paths.dataDir}`);
  }

  if (lockedPaths.length > 0) {
    console.log('插件已停用并清理大部分文件，但以下目录仍被 Windows 进程句柄占用（请完全退出 Antigravity 后重新运行卸载脚本或手动删除）：');
    for (const p of lockedPaths) console.log(`- ${p}`);
  } else {
    console.log('卸载完成，未修改 agy-powertools 或 Antigravity 本体文件。');
  }
}

main().catch(err => {
  console.error('卸载失败：', err?.message || err);
  process.exitCode = 1;
});
