import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { PLUGIN_ID } from './paths.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

function hasValidBearer(header, token) {
  if (typeof header !== 'string' || !token) return false;
  const expected = `Bearer ${token}`;
  const a = Buffer.from(header, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

export function pruneStaleRuntimeRecords(directory, currentPid = process.pid) {
  if (!existsSync(directory)) return [];
  const removed = [];
  for (const name of readdirSync(directory)) {
    const match = name.match(/^(\d+)-[\da-f-]+\.json$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0 || pid === currentPid) continue;
    if (!isPidAlive(pid)) {
      const target = join(directory, name);
      try { unlinkSync(target); removed.push(target); } catch {}
    }
  }
  return removed;
}

export async function serveRuntime({ directory, version, stop, health, exit = () => process.exit(0) }) {
  const token = randomBytes(24).toString('hex');
  const file = join(directory, `${process.pid}-${randomUUID()}.json`);
  const server = createServer(async (req, res) => {
    if (!hasValidBearer(req.headers.authorization, token)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === 'GET' && req.url === '/health') {
      try {
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ id: PLUGIN_ID, version, ...(await health()) }));
      } catch {
        res.writeHead(503).end();
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/stop') {
      try {
        await Promise.race([Promise.resolve().then(() => stop()), pause(3500)]);
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end('{}');
      } catch {
        res.writeHead(500).end('{}');
      } finally {
        try { unlinkSync(file); } catch {}
        server.close();
        setTimeout(exit, 100).unref();
      }
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  mkdirSync(directory, { recursive: true });
  pruneStaleRuntimeRecords(directory);
  writeFileSync(file, JSON.stringify({
    id: PLUGIN_ID,
    pid: process.pid,
    version,
    port: server.address().port,
    token
  }), { mode: 0o600 });

  return async () => {
    try { unlinkSync(file); } catch {}
    await new Promise(resolve => server.close(resolve));
  };
}

export async function stopRuntimes(directory) {
  if (!existsSync(directory)) return { stopped: 0 };
  pruneStaleRuntimeRecords(directory, -1);
  let stopped = 0;
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    const file = join(directory, name);
    let record;
    try {
      record = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (record?.id !== PLUGIN_ID || !Number.isInteger(record.port) || !record.token) continue;
    try {
      await fetch(`http://127.0.0.1:${record.port}/stop`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${record.token}` },
        signal: AbortSignal.timeout(4000)
      });
      stopped += 1;
    } catch {
      // Fallback: terminate PID if still alive and clean up stale record.
      if (Number.isInteger(record.pid) && record.pid > 0 && isPidAlive(record.pid)) {
        try { process.kill(record.pid); stopped += 1; } catch {}
      }
    }
    try { unlinkSync(file); } catch {}
  }
  return { stopped };
}
