import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { devToolsPortFile } from './paths.mjs';

const HUB_URL_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i;
const BINDING_NAME = '__ptmodVoiceHistoryHost';

function isHubTarget(target) {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  return HUB_URL_RE.test(String(target.url || ''));
}

export function buildInjectedBundle({ version, streamEngineSource, rendererClientSource, initialSettings }) {
  // Strip ESM `export ` keywords so stream-engine.mjs runs cleanly inside the browser IIFE.
  const inlinedEngine = String(streamEngineSource).replace(/^export\s+(?=(?:const|function|let|var|class)\b)/gm, '');
  const bundleHash = createHash('sha256')
    .update(version)
    .update('\0')
    .update(inlinedEngine)
    .update('\0')
    .update(rendererClientSource)
    .digest('hex')
    .slice(0, 16);

  const bootPayload = JSON.stringify({
    version,
    bundleHash,
    initialSettings: initialSettings || {}
  });

  const source = `(() => {
  try {
    if (document.readyState === 'loading') {
      if (globalThis.__ptmodVoiceHistoryDomBoot) return;
      globalThis.__ptmodVoiceHistoryDomBoot = true;
      document.addEventListener('DOMContentLoaded', () => {
        delete globalThis.__ptmodVoiceHistoryDomBoot;
        globalThis.__ptmodVoiceHistoryBootFn?.();
      }, { once: true });
    }
    const bootFn = () => {
      if (!document.body || !document.head) return;
      ${inlinedEngine}
      ${rendererClientSource}
      const engineApi = {
        createStreamEngine,
        normalizeCaptionText,
        isPlaceholderNoise,
        formatTimeStamp,
        formatEntriesAsMarkdown
      };
      createVoiceHistoryRenderer(engineApi, ${bootPayload});
    };
    globalThis.__ptmodVoiceHistoryBootFn = bootFn;
    if (document.readyState !== 'loading') {
      bootFn();
    }
  } catch (err) {
    console.error('[ptmod-voice-history] boot error:', err);
  }
})();`;

  return { source, bundleHash };
}

function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const pending = new Map();
    const listeners = new Set();
    let seq = 0;

    const timeout = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP 连接超时'));
    }, 4000);

    const failAll = () => {
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP 连接已断开'));
      }
      pending.clear();
    };

    socket.addEventListener('error', () => {
      clearTimeout(timeout);
      reject(new Error('CDP 调试接口不可用'));
    });
    socket.addEventListener('close', failAll);
    socket.addEventListener('message', event => {
      let msg;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP 调用失败'));
        else p.resolve(msg.result);
      } else {
        for (const fn of listeners) {
          try { fn(msg); } catch {}
        }
      }
    });
    socket.addEventListener('open', () => {
      clearTimeout(timeout);
      resolve({
        socket,
        onEvent(fn) {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP 连接已断开'));
          }
          return new Promise((res, rej) => {
            const id = ++seq;
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`${method} 超时`));
            }, 10000);
            pending.set(id, { resolve: res, reject: rej, timer });
            socket.send(JSON.stringify({ id, method, params }));
          });
        }
      });
    });
  });
}

export function startCdpHost({
  version,
  store,
  streamEnginePath,
  rendererClientPath,
  portFile,
  onStatus = () => {}
}) {
  const activePortFile = devToolsPortFile({ portFile });
  const streamEngineSource = readFileSync(streamEnginePath, 'utf8');
  const rendererClientSource = readFileSync(rendererClientPath, 'utf8');

  const clients = new Map();
  let stopped = false;
  let polling = false;
  let lastError = '';
  let debugPort = null;
  let lastAttachedCount = 0;

  function makeBundle() {
    return buildInjectedBundle({
      version,
      streamEngineSource,
      rendererClientSource,
      initialSettings: store.getSettings()
    });
  }

  async function handleRpc(method, params) {
    if (method === 'loadSession') {
      return store.loadSession(params?.conversationId);
    }
    if (method === 'saveSession') {
      return store.saveSession(params?.conversationId, params?.entries);
    }
    if (method === 'clearSession') {
      return store.clearSession(params?.conversationId);
    }
    if (method === 'saveSettings') {
      return store.setSettings(params?.patch);
    }
    throw new Error(`未知方法: ${method}`);
  }

  async function attachTarget(target) {
    const client = await connectCdp(target.webSocketDebuggerUrl);
    client.targetId = target.id;
    client.endpoint = target.webSocketDebuggerUrl;
    client.origin = new URL(target.url).origin;

    client.onEvent(async event => {
      if (event.method !== 'Runtime.bindingCalled' || event.params?.name !== BINDING_NAME) return;
      let req;
      try { req = JSON.parse(event.params.payload || '{}'); } catch { return; }
      let reply;
      try {
        const result = await handleRpc(req.method, req.params);
        reply = { result };
      } catch (err) {
        reply = { error: err?.message || String(err) };
      }
      try {
        await client.send('Runtime.evaluate', {
          expression: `globalThis.__ptmodVoiceHistoryReceive?.(${JSON.stringify(req.id)}, ${JSON.stringify(reply)})`,
          contextId: event.params.executionContextId
        });
      } catch {}
    });

    client.socket.addEventListener('close', () => {
      if (clients.get(target.id) === client) {
        clients.delete(target.id);
      }
    });

    await client.send('Runtime.enable');
    await client.send('Page.enable');
    await client.send('Runtime.addBinding', { name: BINDING_NAME });

    const { source, bundleHash } = makeBundle();
    client.bundleHash = bundleHash;
    const installed = await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    client.scriptId = installed?.identifier || null;

    const evalRes = await client.send('Runtime.evaluate', { expression: source });
    if (evalRes?.exceptionDetails) {
      throw new Error(evalRes.exceptionDetails.text || '前端脚本注入失败');
    }

    clients.set(target.id, client);
    onStatus(`已附着 Antigravity 窗口 (${target.title || target.id})`);
  }

  async function pollOnce() {
    if (stopped || polling) return;
    polling = true;
    try {
      if (!existsSync(activePortFile)) {
        debugPort = null;
        lastError = '未检测到 DevToolsActivePort（请确保 Antigravity 已带远程调试端口启动）';
        return;
      }
      const rawPort = Number(readFileSync(activePortFile, 'utf8').split(/\r?\n/)[0]?.trim());
      if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
        debugPort = null;
        lastError = 'DevToolsActivePort 端口无效';
        return;
      }
      debugPort = rawPort;
      const res = await fetch(`http://127.0.0.1:${rawPort}/json/list`, {
        signal: AbortSignal.timeout(4000)
      });
      if (!res.ok) throw new Error(`CDP /json/list 状态异常 (${res.status})`);
      const targets = await res.json();
      if (!Array.isArray(targets)) throw new Error('CDP 目标列表格式异常');

      const hubs = targets.filter(isHubTarget);
      const liveIds = new Set(hubs.map(t => t.id));

      for (const [id, client] of clients) {
        if (!liveIds.has(id)) {
          try { client.socket.close(); } catch {}
          clients.delete(id);
        }
      }

      const { bundleHash } = makeBundle();
      for (const target of hubs) {
        let client = clients.get(target.id);
        try {
          if (client && (client.endpoint !== target.webSocketDebuggerUrl || client.origin !== new URL(target.url).origin)) {
            try { client.socket.close(); } catch {}
            clients.delete(target.id);
            client = null;
          }
          if (!client) {
            await attachTarget(target);
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `Boolean(globalThis.__ptmodVoiceHistory && globalThis.__ptmodVoiceHistory.bundleHash === ${JSON.stringify(bundleHash)} && globalThis.__ptmodVoiceHistory.getStatus?.().healthy)`,
              returnByValue: true
            });
            if (!check?.result?.value) {
              const { source } = makeBundle();
              await client.send('Runtime.evaluate', { expression: source });
              onStatus(`已恢复前端字幕面板 (${target.title || target.id})`);
            }
          }
        } catch (err) {
          const existing = clients.get(target.id);
          if (existing) {
            try { existing.socket.close(); } catch {}
            clients.delete(target.id);
          }
          lastError = err?.message || String(err);
        }
      }

      if (clients.size > 0) lastError = '';
      lastAttachedCount = clients.size;
    } catch (err) {
      lastError = err?.message || String(err);
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(() => { void pollOnce(); }, 2500);
  timer.unref?.();
  void pollOnce();

  async function health() {
    const stats = store.listSessionStats();
    return {
      healthy: clients.size > 0,
      connected: clients.size > 0,
      attachedWindows: clients.size,
      debugPort,
      portFile: activePortFile,
      lastError,
      settings: store.getSettings(),
      ...stats
    };
  }

  async function setEnabled(enabled) {
    const saved = store.setSettings({ enabled: Boolean(enabled) });
    for (const client of clients.values()) {
      void client.send('Runtime.evaluate', {
        expression: `globalThis.__ptmodVoiceHistory?.setEnabled?.(${JSON.stringify(saved.enabled)})`
      }).catch(() => {});
    }
    return saved;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const client of clients.values()) {
      try {
        if (client.scriptId) {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: client.scriptId }).catch(() => {});
        }
        await client.send('Runtime.evaluate', {
          expression: 'try { globalThis.__ptmodVoiceHistory?.dispose?.(); } catch {}'
        }).catch(() => {});
      } catch {}
      try { client.socket.close(); } catch {}
    }
    clients.clear();
  }

  return { health, setEnabled, stop };
}
