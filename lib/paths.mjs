import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';

export const PLUGIN_ID = 'agy-powertools-mods-voice-history';

export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir()
} = {}) {
  if (env.ANTIGRAVITY_USER_DATA_DIR) {
    return env.ANTIGRAVITY_USER_DATA_DIR;
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || win32.join(home, 'AppData', 'Roaming');
    return win32.join(appData, 'Antigravity');
  }
  if (platform === 'darwin') {
    return posix.join(home, 'Library', 'Application Support', 'Antigravity');
  }
  return posix.join(env.XDG_CONFIG_HOME || posix.join(home, '.config'), 'Antigravity');
}

export function devToolsPortFile(options = {}) {
  const env = options.env || process.env;
  if (options.portFile) return options.portFile;
  if (env.ANTIGRAVITY_CDP_PORT_FILE) return env.ANTIGRAVITY_CDP_PORT_FILE;
  if (env.AGY_BROWSER_ACTIVE_PORT_FILE) return env.AGY_BROWSER_ACTIVE_PORT_FILE;
  const platform = options.platform || process.platform;
  const pathImpl = platform === 'win32' ? win32 : posix;
  return pathImpl.join(antigravityUserDataDir({ ...options, platform, env }), 'DevToolsActivePort');
}

export function pluginPaths(home = homedir()) {
  const resolvedHome = resolve(home);
  const geminiRoot = join(resolvedHome, '.gemini');
  return {
    home: resolvedHome,
    geminiRoot,
    pluginsDir: join(geminiRoot, 'config', 'plugins'),
    installedDir: join(geminiRoot, 'config', 'plugins', PLUGIN_ID),
    dataDir: join(geminiRoot, 'antigravity', 'plugin_data', PLUGIN_ID),
    sessionsDir: join(geminiRoot, 'antigravity', 'plugin_data', PLUGIN_ID, 'sessions'),
    runtimeDir: join(geminiRoot, 'antigravity', 'plugin_data', PLUGIN_ID, 'runtime'),
    settingsFile: join(geminiRoot, 'antigravity', 'plugin_data', PLUGIN_ID, 'settings.json')
  };
}
