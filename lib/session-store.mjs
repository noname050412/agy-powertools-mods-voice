import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeCaptionText } from './stream-engine.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  fontSize: 'md',
  opacity: 96,
  autoExpandOnVoice: true,
  collapsed: true,
  pillPosition: null,
  panelPosition: null,
  size: null
});

const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ENTRIES_PER_SESSION = 500;
const MAX_TEXT_LENGTH = 20000;

export function sanitizeConversationId(raw) {
  if (typeof raw !== 'string') return 'default';
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_CONVERSATION_ID_RE.test(trimmed)) return 'default';
  return trimmed;
}

function atomicWriteJson(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function sanitizeSettingsPatch(patch, base = DEFAULT_SETTINGS) {
  const next = { ...base };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (patch.fontSize === 'sm' || patch.fontSize === 'md' || patch.fontSize === 'lg') {
    next.fontSize = patch.fontSize;
  }
  if (Number.isFinite(Number(patch.opacity))) {
    next.opacity = Math.max(60, Math.min(100, Math.round(Number(patch.opacity))));
  }
  if (typeof patch.autoExpandOnVoice === 'boolean') {
    next.autoExpandOnVoice = patch.autoExpandOnVoice;
  }
  if (typeof patch.collapsed === 'boolean') {
    next.collapsed = patch.collapsed;
  }
  for (const posKey of ['pillPosition', 'panelPosition']) {
    if (patch[posKey] === null) {
      next[posKey] = null;
    } else if (patch[posKey] && typeof patch[posKey] === 'object') {
      const left = Number(patch[posKey].left);
      const top = Number(patch[posKey].top);
      if (Number.isFinite(left) && Number.isFinite(top)) {
        next[posKey] = { left: Math.round(left), top: Math.round(top) };
      }
    }
  }
  if (patch.size === null) {
    next.size = null;
  } else if (patch.size && typeof patch.size === 'object') {
    const width = Number(patch.size.width);
    const height = Number(patch.size.height);
    if (Number.isFinite(width) && Number.isFinite(height)) {
      next.size = {
        width: Math.max(260, Math.min(960, Math.round(width))),
        height: Math.max(220, Math.min(960, Math.round(height)))
      };
    }
  }
  return next;
}

export function sanitizeEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter(item => item && typeof item === 'object' && typeof item.text === 'string')
    .map((item, index) => {
      const text = normalizeCaptionText(item.text).slice(0, MAX_TEXT_LENGTH);
      if (!text) return null;
      return {
        id: typeof item.id === 'string' && item.id.slice(0, 80) ? item.id.slice(0, 80) : `vh_${Date.now()}_${index}`,
        role: item.role === 'user' || item.role === 'ai' ? item.role : 'unknown',
        text,
        createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : Date.now(),
        finalized: Boolean(item.finalized),
        source: typeof item.source === 'string' ? item.source.slice(0, 32) : 'testid',
        ...(item.interrupted ? { interrupted: true } : {})
      };
    })
    .filter(Boolean)
    .slice(-MAX_ENTRIES_PER_SESSION);
}

export function createSessionStore({ dataDir, sessionsDir, settingsFile }) {
  const resolvedSessionsDir = sessionsDir || join(dataDir, 'sessions');
  const resolvedSettingsFile = settingsFile || join(dataDir, 'settings.json');
  let cachedSettings = null;

  function getSettings() {
    if (cachedSettings) return { ...cachedSettings };
    try {
      if (existsSync(resolvedSettingsFile)) {
        const raw = JSON.parse(readFileSync(resolvedSettingsFile, 'utf8'));
        cachedSettings = sanitizeSettingsPatch(raw, DEFAULT_SETTINGS);
        return { ...cachedSettings };
      }
    } catch {}
    cachedSettings = { ...DEFAULT_SETTINGS };
    return { ...cachedSettings };
  }

  function setSettings(patch) {
    const next = sanitizeSettingsPatch(patch, getSettings());
    cachedSettings = next;
    atomicWriteJson(resolvedSettingsFile, next);
    return { ...next };
  }

  function sessionFilePath(conversationId) {
    const safeId = sanitizeConversationId(conversationId);
    return join(resolvedSessionsDir, `${safeId}.json`);
  }

  function loadSession(conversationId) {
    const file = sessionFilePath(conversationId);
    try {
      if (!existsSync(file)) return { conversationId: sanitizeConversationId(conversationId), entries: [], updatedAt: null };
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      return {
        conversationId: sanitizeConversationId(conversationId),
        entries: sanitizeEntries(raw?.entries),
        updatedAt: Number.isFinite(Number(raw?.updatedAt)) ? Number(raw.updatedAt) : null
      };
    } catch {
      return { conversationId: sanitizeConversationId(conversationId), entries: [], updatedAt: null };
    }
  }

  function saveSession(conversationId, entries) {
    const safeId = sanitizeConversationId(conversationId);
    const cleaned = sanitizeEntries(entries);
    const file = sessionFilePath(safeId);
    const payload = {
      schemaVersion: 1,
      conversationId: safeId,
      updatedAt: Date.now(),
      entries: cleaned
    };
    atomicWriteJson(file, payload);
    return payload;
  }

  function clearSession(conversationId) {
    const file = sessionFilePath(conversationId);
    try {
      if (existsSync(file)) unlinkSync(file);
    } catch {}
    return { conversationId: sanitizeConversationId(conversationId), entries: [], updatedAt: Date.now() };
  }

  function listSessionStats() {
    try {
      if (!existsSync(resolvedSessionsDir)) return { sessionCount: 0, totalEntries: 0 };
      const files = readdirSync(resolvedSessionsDir).filter(f => f.endsWith('.json'));
      let totalEntries = 0;
      for (const f of files) {
        try {
          const parsed = JSON.parse(readFileSync(join(resolvedSessionsDir, f), 'utf8'));
          if (Array.isArray(parsed?.entries)) totalEntries += parsed.entries.length;
        } catch {}
      }
      return { sessionCount: files.length, totalEntries };
    } catch {
      return { sessionCount: 0, totalEntries: 0 };
    }
  }

  return {
    getSettings,
    setSettings,
    loadSession,
    saveSession,
    clearSession,
    listSessionStats
  };
}
