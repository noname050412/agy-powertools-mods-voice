import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginPaths } from '../../lib/paths.mjs';
import { createSessionStore } from '../../lib/session-store.mjs';
import { startCdpHost } from '../../lib/cdp-host.mjs';
import { serveRuntime } from '../../lib/runtime-control.mjs';
import { startSidecarWebUi } from '../../lib/sidecar-ui.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(__dirname, '..', '..');
const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
const version = pkg.version || '1.0.0';

const paths = pluginPaths();
const store = createSessionStore({
  dataDir: paths.dataDir,
  sessionsDir: paths.sessionsDir,
  settingsFile: paths.settingsFile
});

const host = startCdpHost({
  version,
  store,
  streamEnginePath: join(pluginRoot, 'lib', 'stream-engine.mjs'),
  rendererClientPath: join(pluginRoot, 'lib', 'renderer-client.js'),
  onStatus: msg => console.log(`[${new Date().toISOString()}] [voice-history] ${msg}`)
});

const closeWebUi = await startSidecarWebUi({
  version,
  getStatus: () => host.health(),
  onSetEnabled: enabled => host.setEnabled(enabled)
}).catch(() => async () => {});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await host.stop(); } catch {}
  try { await closeWebUi(); } catch {}
}

const closeRuntime = await serveRuntime({
  directory: paths.runtimeDir,
  version,
  stop: shutdown,
  health: () => host.health()
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    try {
      await shutdown();
      await closeRuntime();
    } finally {
      process.exit(0);
    }
  });
}
