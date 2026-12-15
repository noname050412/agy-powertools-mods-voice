import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function findPreloadJs(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    join(homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js')
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      try { return readFileSync(p, 'utf8'); } catch {}
    }
  }
  return '';
}

function readJsonBody(req, maxBytes = 4096) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw.trim()) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error('请求格式无效')); }
    });
    req.on('error', reject);
  });
}

function renderStatusHtml(version) {
  const safeVersion = String(version || '1.0.0').replace(/[^0-9A-Za-z._-]/g, '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Live Voice History</title>
  <script src="/preload.js"></script>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 16px;
      background: var(--background, #fafafa);
      color: var(--foreground, #111827);
      font: 13px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    }
    .card {
      border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
      background: var(--card, rgba(127, 127, 127, 0.05));
      border-radius: 12px;
      padding: 14px 16px;
      margin-bottom: 12px;
    }
    h1 { margin: 0 0 4px; font-size: 15px; }
    .muted { color: var(--muted-foreground, #6b7280); font-size: 12px; }
    .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-top: 8px; }
    .badge { padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 600; }
    .ok { background: rgba(34, 197, 94, 0.16); color: #16a34a; }
    .warn { background: rgba(234, 179, 8, 0.18); color: #b45309; }
    button {
      margin-top: 10px;
      height: 30px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
      background: var(--card, #ffffff);
      color: var(--foreground, #111827);
      cursor: pointer;
      font-size: 12px;
    }
    button:hover { border-color: var(--primary, #2f75c3); color: var(--primary, #2f75c3); }
    pre {
      margin: 8px 0 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--secondary, rgba(127, 127, 127, 0.1));
      font-size: 11px;
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>Live Voice History v${safeVersion}</h1>
    <div class="muted">Antigravity 实时语音模式历史字幕伴生插件（独立 CDP 附着，与 Powertools 零冲突共存）</div>
    <div class="row">
      <span>运行状态</span>
      <span id="status-badge" class="badge warn">检查中…</span>
    </div>
    <div class="row">
      <span>已附着窗口数</span>
      <strong id="window-count">0</strong>
    </div>
    <div class="row">
      <span>本地已缓存会话 / 字幕条数</span>
      <strong id="cache-stats">0 / 0</strong>
    </div>
    <div class="row">
      <span>字幕捕获开关</span>
      <button id="toggle-btn" type="button">切换状态</button>
    </div>
  </div>
  <div id="diag-card" class="card" hidden>
    <strong>诊断提示</strong>
    <div id="diag-msg" class="muted" style="margin-top:4px;"></div>
    <pre id="diag-cmd">Antigravity.exe --remote-debugging-port=9222</pre>
  </div>
  <script>
    (function () {
      const token = new URLSearchParams(window.location.search).get('token') || '';
      const headers = token ? { 'x-sidecar-token': token } : {};
      const badge = document.getElementById('status-badge');
      const winCount = document.getElementById('window-count');
      const cacheStats = document.getElementById('cache-stats');
      const toggleBtn = document.getElementById('toggle-btn');
      const diagCard = document.getElementById('diag-card');
      const diagMsg = document.getElementById('diag-msg');
      let currentEnabled = true;

      async function refresh() {
        try {
          const url = token ? '/api/status?token=' + encodeURIComponent(token) : '/api/status';
          const res = await fetch(url, { headers });
          if (!res.ok) return;
          const data = await res.json();
          currentEnabled = data.settings?.enabled !== false;
          badge.textContent = data.connected ? (currentEnabled ? '已附着 · 正常' : '已附着 · 已暂停') : '未连接调试端口';
          badge.className = 'badge ' + (data.connected ? 'ok' : 'warn');
          winCount.textContent = String(data.attachedWindows || 0);
          cacheStats.textContent = String(data.sessionCount || 0) + ' / ' + String(data.totalEntries || 0);
          toggleBtn.textContent = currentEnabled ? '暂停字幕捕获' : '恢复字幕捕获';
          if (!data.connected && data.lastError) {
            diagCard.hidden = false;
            diagMsg.textContent = data.lastError;
          } else {
            diagCard.hidden = true;
          }
        } catch {}
      }

      toggleBtn.addEventListener('click', async () => {
        try {
          const url = token ? '/api/enabled?token=' + encodeURIComponent(token) : '/api/enabled';
          await fetch(url, {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ enabled: !currentEnabled })
          });
          await refresh();
        } catch {}
      });

      refresh();
      setInterval(refresh, 3000);
    })();
  </script>
</body>
</html>`;
}

export function startSidecarWebUi({
  port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
  token = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  version = '1.0.0',
  getStatus,
  onSetEnabled,
  env = process.env
} = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(async () => {});
  }
  const preloadJs = findPreloadJs(env);
  const cleanToken = typeof token === 'string' ? token.trim() : '';

  function authorized(req, url) {
    if (url.pathname === '/preload.js') return true;
    if (!cleanToken) return true;
    const rawHeader = req.headers['x-sidecar-token'];
    const provided = String((Array.isArray(rawHeader) ? rawHeader[0] : rawHeader) || url.searchParams.get('token') || '');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(cleanToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (req.method === 'GET' && url.pathname === '/preload.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(preloadJs);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(renderStatusHtml(version));
      return;
    }
    if (!authorized(req, url)) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/status') {
      const status = (await getStatus?.()) || {};
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ version, ...status }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/enabled') {
      try {
        const body = await readJsonBody(req);
        const saved = await onSetEnabled?.(Boolean(body?.enabled));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, settings: saved }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err?.message || String(err) }));
      }
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve(() => new Promise(done => server.close(() => done())));
    });
  });
}
