export const DEFAULT_ENGINE_OPTIONS = Object.freeze({
  maxEntries: 500,
  duplicateWindowMs: 4000,
  sameRoleMergeWindowMs: 2500,
  silenceFinalizeMs: 4000,
  bargeInWindowMs: 1200,
  similarityThreshold: 0.62
});

const PLACEHOLDER_RE = /^(?:listening\.?\s*ask anything\.?|thinking(?:\.{0,3}|\s*…)?|connecting(?:\.{0,3}|\s*…)?|reconnecting(?:\.{0,3}|\s*…)?|nothing said yet|正在聆听[。.\s…]*|思考中[。.\s…]*|连接中[。.\s…]*|重连中[。.\s…]*|[.·…\s]+)$/i;

export function normalizeCaptionText(raw) {
  if (typeof raw !== 'string') return '';
  const lines = raw
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[\t\u00a0]+/g, ' ').replace(/ {2,}/g, ' ').trim())
    .filter(Boolean);
  return lines.join('\n').trim();
}

export function isPlaceholderNoise(text) {
  const cleaned = normalizeCaptionText(text);
  if (!cleaned) return true;
  return PLACEHOLDER_RE.test(cleaned);
}

function compactCompareText(text) {
  return normalizeCaptionText(text)
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

export function computeTextSimilarity(a, b) {
  const ca = compactCompareText(a);
  const cb = compactCompareText(b);
  if (!ca || !cb) return 0;
  if (ca === cb) return 1;
  if (ca.startsWith(cb) || cb.startsWith(ca)) {
    return Math.min(ca.length, cb.length) / Math.max(ca.length, cb.length);
  }
  const shorter = ca.length <= cb.length ? ca : cb;
  const longer = ca.length <= cb.length ? cb : ca;
  let prefixLen = 0;
  while (prefixLen < shorter.length && shorter[prefixLen] === longer[prefixLen]) {
    prefixLen++;
  }
  if (prefixLen >= 4 && prefixLen / shorter.length >= 0.7) {
    return prefixLen / shorter.length;
  }
  // Character bigram Dice coefficient works reliably for both Chinese and English mixed text.
  if (shorter.length < 2) {
    return longer.includes(shorter) ? 1 / longer.length : 0;
  }
  const bigrams = new Map();
  for (let i = 0; i < ca.length - 1; i++) {
    const g = ca.slice(i, i + 2);
    bigrams.set(g, (bigrams.get(g) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < cb.length - 1; i++) {
    const g = cb.slice(i, i + 2);
    const count = bigrams.get(g) || 0;
    if (count > 0) {
      overlap++;
      bigrams.set(g, count - 1);
    }
  }
  return (2 * overlap) / ((ca.length - 1) + (cb.length - 1));
}

export function formatTimeStamp(ts) {
  const d = new Date(Number.isFinite(ts) ? ts : Date.now());
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatEntriesAsMarkdown(entries, { conversationId = '', exportedAt = Date.now() } = {}) {
  const list = Array.isArray(entries) ? entries : [];
  const headerDate = new Date(exportedAt).toISOString().replace('T', ' ').slice(0, 19);
  const lines = [
    '# Antigravity 实时语音历史字幕',
    '',
    `- 导出时间：${headerDate}`,
    ...(conversationId ? [`- 会话 ID：\`${conversationId}\``] : []),
    `- 总轮次：${list.length}`,
    '',
    '---',
    ''
  ];
  for (const item of list) {
    const roleLabel = item.role === 'user' ? '用户 (You)' : item.role === 'ai' ? 'AI (Antigravity)' : '未知角色';
    const timeLabel = formatTimeStamp(item.createdAt);
    const suffix = item.interrupted ? ' `[已打断]`' : '';
    lines.push(`### [${timeLabel}] ${roleLabel}${suffix}`);
    lines.push('');
    lines.push(item.text || '');
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

export function createStreamEngine(options = {}) {
  const cfg = { ...DEFAULT_ENGINE_OPTIONS, ...options };
  let entries = [];
  let seq = 0;

  function clonePublicEntry(entry) {
    return {
      id: entry.id,
      role: entry.role,
      text: entry.text,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
      finalized: entry.finalized,
      source: entry.source,
      ...(entry.interrupted ? { interrupted: true } : {})
    };
  }

  function trimToCap() {
    if (entries.length > cfg.maxEntries) {
      entries = entries.slice(entries.length - cfg.maxEntries);
    }
  }

  function lastEntry() {
    return entries.length > 0 ? entries[entries.length - 1] : null;
  }

  function activeEntry() {
    const last = lastEntry();
    return last && !last.finalized ? last : null;
  }

  function createEntry({ role, text, now, nodeToken, source, leaving }) {
    seq += 1;
    const entry = {
      id: `vh_${now}_${seq}`,
      role: role === 'user' || role === 'ai' ? role : 'unknown',
      text,
      createdAt: now,
      updatedAt: now,
      finalized: Boolean(leaving),
      source: source || 'testid',
      nodeToken: nodeToken ?? null,
      interrupted: false
    };
    entries.push(entry);
    trimToCap();
    return entry;
  }

  function observe({ role = 'unknown', text = '', leaving = false, nodeToken = null, source = 'testid', now = Date.now() } = {}) {
    const normalized = normalizeCaptionText(text);
    if (!normalized || isPlaceholderNoise(normalized)) {
      return { changed: false, action: 'ignored', entry: activeEntry() ? clonePublicEntry(activeEntry()) : null };
    }

    const normRole = role === 'user' || role === 'ai' ? role : 'unknown';
    const last = lastEntry();

    // Case 1: Active turn on the exact same DOM node & role -> update in-place.
    if (last && !last.finalized && last.role === normRole && nodeToken != null && last.nodeToken === nodeToken) {
      const prevText = last.text;
      const prevFinalized = last.finalized;
      const cPrev = compactCompareText(prevText);
      const cNext = compactCompareText(normalized);
      // During fade-out/leaving, do not allow transient truncation to erase captured text.
      const keepPrev = Boolean(leaving) && normalized.length < prevText.length && cPrev.startsWith(cNext);
      const nextText = keepPrev ? prevText : normalized;
      const textChanged = nextText !== prevText;
      if (textChanged) {
        last.text = nextText;
        last.updatedAt = now;
      }
      if (leaving) {
        last.finalized = true;
      }
      if (source) last.source = source;
      return {
        changed: textChanged || prevFinalized !== last.finalized,
        action: leaving ? 'finalized' : 'updated',
        entry: clonePublicEntry(last)
      };
    }

    // Case 2: Role switched while a turn is open -> finalize previous turn (detect barge-in) & start new turn.
    if (last && last.role !== normRole) {
      if (!last.finalized) {
        if (last.role === 'ai' && normRole === 'user' && (now - last.updatedAt) <= cfg.bargeInWindowMs) {
          last.interrupted = true;
        }
        last.finalized = true;
      }
      const created = createEntry({ role: normRole, text: normalized, now, nodeToken, source, leaving });
      return { changed: true, action: 'created', entry: clonePublicEntry(created) };
    }

    // Case 3: Same role, different DOM node (or previous turn already finalized).
    if (last && last.role === normRole) {
      const elapsed = now - last.updatedAt;
      const cPrev = compactCompareText(last.text);
      const cNext = compactCompareText(normalized);

      // 3a. Exact duplicate suppression (e.g. React remount after collapse/expand or brief flicker).
      if (cPrev === cNext && elapsed <= cfg.duplicateWindowMs) {
        last.nodeToken = nodeToken ?? last.nodeToken;
        if (leaving && !last.finalized) {
          last.finalized = true;
          return { changed: true, action: 'finalized', entry: clonePublicEntry(last) };
        }
        return { changed: false, action: 'deduped', entry: clonePublicEntry(last) };
      }

      // 3b. Prefix-extension / ASR refinement within short window when previous turn is still open,
      //     OR remounted with strictly longer prefix of the just-captured text.
      const isPrefixExtension = cNext.startsWith(cPrev) && cPrev.length >= 2;
      const isSubPrefixShrink = cPrev.startsWith(cNext) && cNext.length >= 2;
      const similarity = computeTextSimilarity(last.text, normalized);

      if (!last.finalized && elapsed <= cfg.sameRoleMergeWindowMs && (isPrefixExtension || similarity >= cfg.similarityThreshold)) {
        last.nodeToken = nodeToken ?? last.nodeToken;
        const keepPrev = Boolean(leaving) && isSubPrefixShrink;
        if (!keepPrev) {
          last.text = normalized;
          last.updatedAt = now;
        }
        if (leaving) last.finalized = true;
        return { changed: true, action: leaving ? 'finalized' : 'merged', entry: clonePublicEntry(last) };
      }

      // 3c. If previous turn was just finalized (< 1.5s) and new text is a strict prefix-extension
      //     (e.g. brief flicker caused premature finalize before ASR finished the same utterance), merge cleanly.
      if (last.finalized && elapsed <= 1500 && isPrefixExtension && !leaving) {
        last.nodeToken = nodeToken ?? last.nodeToken;
        last.text = normalized;
        last.updatedAt = now;
        last.finalized = false;
        return { changed: true, action: 'resumed', entry: clonePublicEntry(last) };
      }

      // 3d. Ignore regressive prefix flicker right after finalize.
      if (elapsed <= 1500 && isSubPrefixShrink) {
        return { changed: false, action: 'deduped', entry: clonePublicEntry(last) };
      }

      // 3e. Genuine new turn by the same speaker -> finalize previous if open and append new entry.
      if (!last.finalized) {
        last.finalized = true;
      }
    }

    const created = createEntry({ role: normRole, text: normalized, now, nodeToken, source, leaving });
    return { changed: true, action: 'created', entry: clonePublicEntry(created) };
  }

  function finalizeActive(now = Date.now(), { reason = 'manual' } = {}) {
    const active = activeEntry();
    if (!active) return { changed: false, reason, entry: null };
    active.finalized = true;
    active.updatedAt = Math.max(active.updatedAt, now);
    return { changed: true, reason, entry: clonePublicEntry(active) };
  }

  function tick(now = Date.now()) {
    const active = activeEntry();
    if (!active) return { changed: false, entry: null };
    if (now - active.updatedAt >= cfg.silenceFinalizeMs) {
      active.finalized = true;
      return { changed: true, reason: 'silence-timeout', entry: clonePublicEntry(active) };
    }
    return { changed: false, entry: null };
  }

  function loadEntries(savedEntries) {
    if (!Array.isArray(savedEntries)) {
      entries = [];
      return getEntries();
    }
    entries = savedEntries
      .filter(item => item && typeof item === 'object' && typeof item.text === 'string' && normalizeCaptionText(item.text))
      .slice(-cfg.maxEntries)
      .map((item, idx) => ({
        id: typeof item.id === 'string' && item.id ? item.id : `vh_loaded_${idx}_${Date.now()}`,
        role: item.role === 'user' || item.role === 'ai' ? item.role : 'unknown',
        text: normalizeCaptionText(item.text),
        createdAt: Number.isFinite(Number(item.createdAt)) ? Number(item.createdAt) : Date.now(),
        updatedAt: Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : Date.now(),
        finalized: true,
        source: typeof item.source === 'string' ? item.source : 'cached',
        nodeToken: null,
        interrupted: Boolean(item.interrupted)
      }));
    return getEntries();
  }

  function clear() {
    entries = [];
    return [];
  }

  function getEntries() {
    return entries.map(clonePublicEntry);
  }

  return {
    observe,
    finalizeActive,
    tick,
    loadEntries,
    clear,
    getEntries
  };
}
