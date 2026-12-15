/* Antigravity Live Voice History - Renderer Client (Safe DOM APIs Only) */
function createVoiceHistoryRenderer(ENGINE, BOOT) {
  'use strict';

  const ROOT_ID = 'ptmod-voice-history-root';
  const STYLE_ID = 'ptmod-voice-history-style';
  const REBIND_OUTLINE_CLASS = 'ptmod-voice-history-rebind-hover';
  const STORAGE_PREFIX = 'ptmod-voice-history:v1:';
  const VERSION = String(BOOT?.version || '1.0.0');
  const BUNDLE_HASH = String(BOOT?.bundleHash || '');

  // Avoid duplicate mount if exact same bundle is already healthy in DOM.
  if (
    globalThis.__ptmodVoiceHistory &&
    globalThis.__ptmodVoiceHistory.bundleHash === BUNDLE_HASH &&
    document.getElementById(ROOT_ID)
  ) {
    return globalThis.__ptmodVoiceHistory;
  }
  if (globalThis.__ptmodVoiceHistory && typeof globalThis.__ptmodVoiceHistory.dispose === 'function') {
    try { globalThis.__ptmodVoiceHistory.dispose(); } catch {}
  }

  const {
    createStreamEngine,
    normalizeCaptionText,
    isPlaceholderNoise,
    formatTimeStamp,
    formatEntriesAsMarkdown
  } = ENGINE;

  // ---------- Safe DOM Builders (createElement + textContent only) ----------
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val === undefined || val === null || val === false) continue;
        if (key === 'className') node.className = String(val);
        else if (key === 'text') node.textContent = String(val);
        else if (key === 'style' && typeof val === 'object') {
          for (const [sk, sv] of Object.entries(val)) node.style[sk] = sv;
        } else if (key.startsWith('on') && typeof val === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), val);
        } else if (val === true) {
          node.setAttribute(key, '');
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    if (children) {
      const arr = Array.isArray(children) ? children : [children];
      for (const child of arr) {
        if (child === null || child === undefined || child === false) continue;
        node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function svgIcon(paths, size = 14, viewBox = '0 0 24 24') {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const list = Array.isArray(paths) ? paths : [paths];
    for (const item of list) {
      if (typeof item === 'string') {
        const p = document.createElementNS(ns, 'path');
        p.setAttribute('d', item);
        svg.appendChild(p);
      } else if (item && item.tag) {
        const shape = document.createElementNS(ns, item.tag);
        for (const [k, v] of Object.entries(item.attrs || {})) shape.setAttribute(k, String(v));
        svg.appendChild(shape);
      }
    }
    return svg;
  }

  // ---------- Host Bridge (Isolated CDP Binding + LocalStorage Fallback) ----------
  const pendingRpc = new Map();
  let rpcSeq = 0;

  globalThis.__ptmodVoiceHistoryReceive = (id, reply) => {
    const pending = pendingRpc.get(id);
    if (!pending) return;
    pendingRpc.delete(id);
    clearTimeout(pending.timer);
    if (reply && reply.error) pending.reject(new Error(String(reply.error)));
    else pending.resolve(reply?.result);
  };

  function callHost(method, params = {}) {
    if (typeof globalThis.__ptmodVoiceHistoryHost !== 'function') {
      return Promise.reject(new Error('host-unavailable'));
    }
    return new Promise((resolve, reject) => {
      const id = `vh_rpc_${++rpcSeq}`;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error('host-timeout'));
      }, 4000);
      pendingRpc.set(id, { resolve, reject, timer });
      try {
        globalThis.__ptmodVoiceHistoryHost(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function lsGet(key, fallback) {
    try {
      const raw = window.localStorage.getItem(STORAGE_PREFIX + key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function lsSet(key, value) {
    try {
      window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(value));
    } catch {}
  }

  // ---------- Settings & State ----------
  const defaultSettings = {
    enabled: true,
    fontSize: 'md',
    opacity: 96,
    autoExpandOnVoice: true,
    collapsed: true,
    pillPosition: null,
    panelPosition: null,
    size: null
  };
  let settings = {
    ...defaultSettings,
    ...lsGet('settings', {}),
    ...(BOOT?.initialSettings || {}),
    // Always start anchored at the top-right corner on every launch / reload.
    pillPosition: null,
    panelPosition: null
  };
  let disposed = false;
  let conversationId = extractConversationId();
  let statusKind = 'idle'; // idle | listening | paused | collapsed-native | docked-other | selector-error
  let statusDetail = '待机（未进入语音模式）';
  let activeSourceTier = 'none';
  let searchOpen = false;
  let searchQuery = '';
  let settingsOpen = false;
  let clearConfirmTimer = 0;
  let clearConfirmArmed = false;
  let autoScrollLocked = true;
  let userManuallyCollapsedInVoice = false;
  let selectorMissingSince = 0;

  // Rebind picker state
  let rebindActive = false;
  let rebindHighlightedEl = null;
  let customContainerEl = null;

  // DOM Observer state
  let attachedContainer = null;
  let attachedDocked = null;
  let captionObserver = null;
  let observeThrottleTimer = 0;
  let saveDebounceTimer = 0;
  let silenceTickInterval = 0;
  let pollInterval = 0;
  let lastSnapshot = null;

  // WeakMap assigning monotonic integer identity to each DOM turn node
  const nodeTokens = new WeakMap();
  let nextNodeToken = 1;
  function tokenForNode(node) {
    if (!node || typeof node !== 'object') return null;
    let tok = nodeTokens.get(node);
    if (!tok) {
      tok = nextNodeToken++;
      nodeTokens.set(node, tok);
    }
    return tok;
  }

  const engine = createStreamEngine({
    maxEntries: 500,
    duplicateWindowMs: 4000,
    sameRoleMergeWindowMs: 2500,
    silenceFinalizeMs: 4000,
    bargeInWindowMs: 1200
  });

  function extractConversationId() {
    const match = String(window.location.pathname || '').match(/\/c\/([^/?#]+)/);
    return match && match[1] ? match[1] : 'default';
  }

  // ---------- Stylesheet (Scoped .ptmod-voice-history-* using Antigravity/Powertools CSS Vars) ----------
  const CSS_TEXT = `
#${ROOT_ID} {
  position: fixed;
  top: 48px;
  right: 16px;
  z-index: 45;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  color: var(--foreground, #0a0a0c);
  pointer-events: auto;
  user-select: none;
}
#${ROOT_ID} * {
  box-sizing: border-box;
}
.ptmod-voice-history-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--card-border, var(--border, rgba(127, 127, 127, 0.24)));
  background: color-mix(in srgb, var(--card, #ffffff) 92%, transparent);
  backdrop-filter: blur(18px) saturate(1.3);
  -webkit-backdrop-filter: blur(18px) saturate(1.3);
  color: var(--foreground, #0a0a0c);
  font-size: 12px;
  font-weight: var(--agy-fw-medium, 500);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12);
  cursor: grab;
  touch-action: none;
  transition: transform 140ms ease, border-color 140ms ease, background-color 140ms ease;
}
.ptmod-voice-history-pill:hover {
  border-color: var(--primary, #2f75c3);
  transform: translateY(-1px);
}
.ptmod-voice-history-pill[data-dragging="true"] {
  cursor: grabbing;
  transform: none;
  transition: none;
}
.ptmod-voice-history-panel {
  width: 360px;
  min-width: 260px;
  max-width: min(960px, calc(100vw - 16px));
  height: min(460px, 62vh);
  min-height: 220px;
  max-height: calc(100vh - 16px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--card-border, var(--border, rgba(127, 127, 127, 0.24)));
  background: var(--card, #ffffff);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.06);
  overflow: hidden;
  position: relative;
  backdrop-filter: blur(20px) saturate(1.25);
  -webkit-backdrop-filter: blur(20px) saturate(1.25);
}
.ptmod-voice-history-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 10px 9px 12px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.16));
  background: var(--sidebar, var(--card, #fafafa));
  cursor: grab;
  flex-shrink: 0;
}
.ptmod-voice-history-header:active {
  cursor: grabbing;
}
.ptmod-voice-history-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ptmod-voice-history-title {
  font-size: 12.5px;
  font-weight: var(--agy-fw-semibold, 600);
  white-space: nowrap;
  color: var(--foreground, #0a0a0c);
}
.ptmod-voice-history-count {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--secondary, rgba(127, 127, 127, 0.12));
  color: var(--muted-foreground, #71717a);
  font-variant-numeric: tabular-nums;
}
.ptmod-voice-history-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--muted-foreground, #71717a);
}
.ptmod-voice-history-dot[data-status="listening"] {
  background: var(--success, #22c55e);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--success, #22c55e) 22%, transparent);
}
.ptmod-voice-history-dot[data-status="collapsed-native"],
.ptmod-voice-history-dot[data-status="docked-other"],
.ptmod-voice-history-dot[data-status="paused"] {
  background: var(--warning, #eab308);
}
.ptmod-voice-history-dot[data-status="selector-error"] {
  background: var(--error, #ef4444);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--error, #ef4444) 24%, transparent);
}
.ptmod-voice-history-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.ptmod-voice-history-icon-btn {
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: 7px;
  background: transparent;
  color: var(--muted-foreground, #71717a);
  cursor: pointer;
  padding: 0;
  transition: background-color 120ms ease, color 120ms ease;
}
.ptmod-voice-history-icon-btn:hover {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  color: var(--foreground, #0a0a0c);
}
.ptmod-voice-history-icon-btn[data-active="true"] {
  background: color-mix(in srgb, var(--primary, #2f75c3) 14%, transparent);
  color: var(--primary, #2f75c3);
}
.ptmod-voice-history-icon-btn[data-danger="true"] {
  background: color-mix(in srgb, var(--error, #ef4444) 16%, transparent);
  color: var(--error, #ef4444);
}
.ptmod-voice-history-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 5px 12px;
  font-size: 11px;
  color: var(--muted-foreground, #71717a);
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.12));
  background: color-mix(in srgb, var(--sidebar, var(--card, #fafafa)) 70%, transparent);
  flex-shrink: 0;
}
.ptmod-voice-history-statusbar[data-status="selector-error"] {
  color: var(--error, #ef4444);
  background: color-mix(in srgb, var(--error, #ef4444) 8%, var(--card, #ffffff));
}
.ptmod-voice-history-status-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ptmod-voice-history-status-btn {
  border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  background: var(--card, #ffffff);
  color: var(--foreground, #0a0a0c);
  border-radius: 6px;
  padding: 2px 7px;
  font-size: 11px;
  cursor: pointer;
  flex-shrink: 0;
}
.ptmod-voice-history-status-btn:hover {
  border-color: var(--primary, #2f75c3);
  color: var(--primary, #2f75c3);
}
.ptmod-voice-history-searchbar {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.14));
  background: var(--background, #ffffff);
  flex-shrink: 0;
}
.ptmod-voice-history-search-input {
  flex: 1;
  min-width: 0;
  height: 26px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  border-radius: 7px;
  padding: 0 8px;
  background: var(--card, #ffffff);
  color: var(--foreground, #0a0a0c);
  font-size: 12px;
  outline: none;
  user-select: text;
}
.ptmod-voice-history-search-input:focus {
  border-color: var(--primary, #2f75c3);
}
.ptmod-voice-history-settings {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.14));
  background: var(--sidebar, var(--card, #fafafa));
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 11.5px;
  flex-shrink: 0;
}
.ptmod-voice-history-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ptmod-voice-history-seg {
  display: inline-flex;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  border-radius: 7px;
  overflow: hidden;
}
.ptmod-voice-history-seg button {
  border: none;
  background: transparent;
  color: var(--muted-foreground, #71717a);
  font-size: 11px;
  padding: 2px 8px;
  cursor: pointer;
}
.ptmod-voice-history-seg button[data-active="true"] {
  background: var(--primary, #2f75c3);
  color: #ffffff;
}
.ptmod-voice-history-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  user-select: text;
  overscroll-behavior: contain;
}
.ptmod-voice-history-list[data-size="sm"] { font-size: 12px; line-height: 1.5; }
.ptmod-voice-history-list[data-size="md"] { font-size: 13px; line-height: 1.55; }
.ptmod-voice-history-list[data-size="lg"] { font-size: 14.5px; line-height: 1.6; }
.ptmod-voice-history-empty {
  margin: auto;
  padding: 24px 12px;
  text-align: center;
  color: var(--muted-foreground, #71717a);
  font-size: 12px;
  line-height: 1.6;
}
.ptmod-voice-history-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ptmod-voice-history-item[data-role="user"] {
  align-items: flex-end;
}
.ptmod-voice-history-item[data-role="ai"],
.ptmod-voice-history-item[data-role="unknown"] {
  align-items: flex-start;
}
.ptmod-voice-history-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: var(--muted-foreground, #71717a);
  padding: 0 2px;
}
.ptmod-voice-history-role-badge {
  font-weight: var(--agy-fw-semibold, 600);
}
.ptmod-voice-history-item[data-role="user"] .ptmod-voice-history-role-badge {
  color: var(--primary, #2f75c3);
}
.ptmod-voice-history-tag {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--warning, #eab308) 18%, transparent);
  color: var(--warning, #b45309);
}
.ptmod-voice-history-live-tag {
  font-size: 10px;
  padding: 0 5px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--success, #22c55e) 16%, transparent);
  color: var(--success, #15803d);
}
.ptmod-voice-history-bubble {
  max-width: 92%;
  padding: 8px 11px;
  border-radius: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--foreground, #0a0a0c);
}
.ptmod-voice-history-item[data-role="user"] .ptmod-voice-history-bubble {
  background: var(--secondary, rgba(127, 127, 127, 0.1));
  border-top-right-radius: 4px;
}
.ptmod-voice-history-item[data-role="ai"] .ptmod-voice-history-bubble {
  background: var(--background, #ffffff);
  border: 1px solid var(--border, rgba(127, 127, 127, 0.18));
  border-left: 2.5px solid var(--primary, #2f75c3);
  border-top-left-radius: 4px;
}
.ptmod-voice-history-item[data-role="unknown"] .ptmod-voice-history-bubble {
  background: var(--sidebar, rgba(127, 127, 127, 0.08));
  border: 1px dashed var(--border, rgba(127, 127, 127, 0.25));
}
.ptmod-voice-history-scroll-btn {
  position: absolute;
  right: 14px;
  bottom: 44px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  background: var(--primary, #2f75c3);
  color: #ffffff;
  font-size: 11px;
  font-weight: var(--agy-fw-medium, 500);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.18);
  cursor: pointer;
}
.ptmod-voice-history-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 20px 6px 10px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.14));
  background: var(--sidebar, var(--card, #fafafa));
  flex-shrink: 0;
}
.ptmod-voice-history-footer-group {
  display: flex;
  align-items: center;
  gap: 5px;
}
.ptmod-voice-history-btn {
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: var(--card, #ffffff);
  color: var(--foreground, #0a0a0c);
  font-size: 11px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.ptmod-voice-history-btn:hover {
  border-color: var(--primary, #2f75c3);
  color: var(--primary, #2f75c3);
}
.ptmod-voice-history-btn[data-danger="true"] {
  border-color: var(--error, #ef4444);
  color: var(--error, #ef4444);
}
.ptmod-voice-history-toast {
  position: absolute;
  left: 50%;
  bottom: 42px;
  transform: translateX(-50%);
  padding: 4px 10px;
  border-radius: 8px;
  background: var(--foreground, #111111);
  color: var(--background, #ffffff);
  font-size: 11px;
  pointer-events: none;
  opacity: 0;
  transition: opacity 160ms ease;
}
.ptmod-voice-history-toast[data-visible="true"] {
  opacity: 0.94;
}
.ptmod-voice-history-resize {
  position: absolute;
  z-index: 6;
  touch-action: none;
}
.ptmod-voice-history-resize-w {
  left: 0;
  top: 10px;
  bottom: 14px;
  width: 6px;
  cursor: ew-resize;
}
.ptmod-voice-history-resize-e {
  right: 0;
  top: 10px;
  bottom: 14px;
  width: 6px;
  cursor: ew-resize;
}
.ptmod-voice-history-resize-s {
  left: 14px;
  right: 16px;
  bottom: 0;
  height: 6px;
  cursor: ns-resize;
}
.ptmod-voice-history-resize-sw {
  left: 0;
  bottom: 0;
  width: 14px;
  height: 14px;
  cursor: nesw-resize;
}
.ptmod-voice-history-resize-se {
  right: 0;
  bottom: 0;
  width: 16px;
  height: 16px;
  cursor: nwse-resize;
  opacity: 0.65;
  transition: opacity 120ms ease;
}
.ptmod-voice-history-resize-se:hover {
  opacity: 1;
}
.ptmod-voice-history-resize-se::before,
.ptmod-voice-history-resize-se::after {
  content: "";
  position: absolute;
  border-right: 1.8px solid var(--muted-foreground, #71717a);
  border-bottom: 1.8px solid var(--muted-foreground, #71717a);
  border-bottom-right-radius: 1px;
}
.ptmod-voice-history-resize-se::before {
  right: 3px;
  bottom: 3px;
  width: 8px;
  height: 8px;
}
.ptmod-voice-history-resize-se::after {
  right: 3px;
  bottom: 3px;
  width: 4px;
  height: 4px;
}
.${REBIND_OUTLINE_CLASS} {
  outline: 2px solid #2f75c3 !important;
  outline-offset: 2px !important;
  cursor: crosshair !important;
}
`;

  const styleEl = document.createElement('style');
  styleEl.id = STYLE_ID;
  styleEl.textContent = CSS_TEXT;
  document.head.appendChild(styleEl);

  // ---------- Build Root UI ----------
  const root = el('div', {
    id: ROOT_ID,
    'data-ptmod-id': 'agy-powertools-mods-voice-history',
    'data-version': VERSION
  });

  // Collapsed pill
  let suppressPillClick = false;
  const pillDot = el('span', { className: 'ptmod-voice-history-dot', 'data-status': statusKind });
  const pillLabel = el('span', { text: '语音历史' });
  const pillCount = el('span', { className: 'ptmod-voice-history-count', text: '0' });
  const pillBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-pill',
    title: '点击展开，按住拖动位置',
    'aria-label': '展开或拖动实时语音历史字幕面板',
    onClick: ev => {
      if (suppressPillClick) {
        suppressPillClick = false;
        ev.preventDefault();
        ev.stopPropagation();
        return;
      }
      userManuallyCollapsedInVoice = false;
      setCollapsed(false);
    }
  }, [pillDot, pillLabel, pillCount]);

  // Expanded panel
  const headerDot = el('span', { className: 'ptmod-voice-history-dot', 'data-status': statusKind });
  const headerCount = el('span', { className: 'ptmod-voice-history-count', text: '0' });
  const pauseBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-icon-btn',
    title: '暂停 / 恢复字幕捕获',
    'aria-label': '暂停或恢复字幕捕获',
    onClick: () => {
      settings.enabled = !settings.enabled;
      persistSettings({ enabled: settings.enabled });
      if (!settings.enabled) {
        disconnectCaptionObserver();
        engine.finalizeActive(Date.now(), { reason: 'paused' });
      }
      refreshStatusAndAttach();
      renderAll();
    }
  });
  const searchBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-icon-btn',
    title: '搜索历史字幕',
    'aria-label': '搜索历史字幕',
    onClick: () => {
      searchOpen = !searchOpen;
      if (!searchOpen) searchQuery = '';
      renderToolbarAndExtras();
      renderList();
      if (searchOpen) searchInput.focus();
    }
  }, svgIcon([{ tag: 'circle', attrs: { cx: 11, cy: 11, r: 7 } }, 'M21 21l-4.35-4.35']));

  const settingsBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-icon-btn',
    title: '外观与重绑定设置',
    'aria-label': '外观与重绑定设置',
    onClick: () => {
      settingsOpen = !settingsOpen;
      renderToolbarAndExtras();
    }
  }, svgIcon([
    { tag: 'circle', attrs: { cx: 12, cy: 12, r: 3 } },
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z'
  ]));

  const collapseBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-icon-btn',
    title: '折叠为悬浮胶囊',
    'aria-label': '折叠实时语音历史面板',
    onClick: () => {
      if (statusKind === 'listening' || statusKind === 'collapsed-native') {
        userManuallyCollapsedInVoice = true;
      }
      setCollapsed(true);
    }
  }, svgIcon('M18 6L6 18M6 6l12 12'));

  const headerBar = el('div', { className: 'ptmod-voice-history-header' }, [
    el('div', { className: 'ptmod-voice-history-title-wrap' }, [
      headerDot,
      el('span', { className: 'ptmod-voice-history-title', text: '语音历史字幕' }),
      headerCount
    ]),
    el('div', { className: 'ptmod-voice-history-actions' }, [pauseBtn, searchBtn, settingsBtn, collapseBtn])
  ]);

  // Status bar
  const statusTextEl = el('span', { className: 'ptmod-voice-history-status-text', text: statusDetail });
  const rebindQuickBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-status-btn',
    text: '重绑容器',
    onClick: () => toggleRebindMode()
  });
  const statusBar = el('div', { className: 'ptmod-voice-history-statusbar', 'data-status': statusKind }, [
    statusTextEl,
    rebindQuickBtn
  ]);

  // Search bar
  const searchInput = el('input', {
    type: 'search',
    className: 'ptmod-voice-history-search-input',
    placeholder: '搜索历史字幕关键词…',
    'aria-label': '搜索历史字幕关键词',
    onInput: ev => {
      searchQuery = String(ev.target.value || '').trim();
      renderList();
    }
  });
  const searchCountEl = el('span', { className: 'ptmod-voice-history-count', text: '' });
  const searchBar = el('div', { className: 'ptmod-voice-history-searchbar', hidden: true }, [
    searchInput,
    searchCountEl
  ]);

  // Settings drawer
  const sizeButtons = {};
  const sizeSeg = el('div', { className: 'ptmod-voice-history-seg' }, ['sm', 'md', 'lg'].map(sz => {
    const btn = el('button', {
      type: 'button',
      text: sz === 'sm' ? '小' : sz === 'md' ? '中' : '大',
      onClick: () => {
        settings.fontSize = sz;
        persistSettings({ fontSize: sz });
        applyVisualSettings();
        renderToolbarAndExtras();
      }
    });
    sizeButtons[sz] = btn;
    return btn;
  }));

  const opacityValueLabel = el('span', { text: `${settings.opacity}%` });
  const opacityRange = el('input', {
    type: 'range',
    min: '60',
    max: '100',
    value: String(settings.opacity),
    'aria-label': '面板不透明度',
    onInput: ev => {
      const val = Math.max(60, Math.min(100, Number(ev.target.value) || 96));
      settings.opacity = val;
      opacityValueLabel.textContent = `${val}%`;
      applyVisualSettings();
    },
    onChange: () => persistSettings({ opacity: settings.opacity })
  });

  const autoExpandCheckbox = el('input', {
    type: 'checkbox',
    checked: Boolean(settings.autoExpandOnVoice),
    onChange: ev => {
      settings.autoExpandOnVoice = Boolean(ev.target.checked);
      persistSettings({ autoExpandOnVoice: settings.autoExpandOnVoice });
    }
  });

  const rebindSettingsBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-btn',
    text: '手动点选字幕容器',
    onClick: () => toggleRebindMode()
  });

  const resetPosBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-btn',
    text: '重置位置与大小',
    onClick: () => {
      settings.pillPosition = null;
      settings.panelPosition = null;
      settings.size = null;
      activePanelPos = null;
      persistSettings({ pillPosition: null, panelPosition: null, size: null });
      applyVisualSettings();
      applyPosition();
      showToast('已重置到默认位置与大小');
    }
  });

  const settingsPane = el('div', { className: 'ptmod-voice-history-settings', hidden: true }, [
    el('div', { className: 'ptmod-voice-history-setting-row' }, [
      el('span', { text: '字体大小' }),
      sizeSeg
    ]),
    el('div', { className: 'ptmod-voice-history-setting-row' }, [
      el('span', { text: '面板不透明度' }),
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px' } }, [opacityRange, opacityValueLabel])
    ]),
    el('label', { className: 'ptmod-voice-history-setting-row', style: { cursor: 'pointer' } }, [
      el('span', { text: '进入语音模式自动展开' }),
      autoExpandCheckbox
    ]),
    el('div', { className: 'ptmod-voice-history-setting-row' }, [rebindSettingsBtn, resetPosBtn])
  ]);

  // Message List
  const listEl = el('div', {
    className: 'ptmod-voice-history-list',
    role: 'log',
    'aria-live': 'off',
    'data-size': settings.fontSize || 'md'
  });

  const scrollBottomBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-scroll-btn',
    text: '回到底部 ↓',
    hidden: true,
    onClick: () => {
      autoScrollLocked = true;
      scrollListToBottom();
      scrollBottomBtn.hidden = true;
    }
  });

  listEl.addEventListener('scroll', () => {
    const gap = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight;
    if (gap > 36) {
      autoScrollLocked = false;
      scrollBottomBtn.hidden = false;
    } else {
      autoScrollLocked = true;
      scrollBottomBtn.hidden = true;
    }
  }, { passive: true });

  // Footer Actions
  const copyBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-btn',
    title: '复制全部历史字幕为 Markdown',
    onClick: () => copyMarkdown()
  }, [svgIcon(['M8 4H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2', 'M16 4h2a2 2 0 0 1 2 2v4', 'M8 2h8v4H8z'], 12), el('span', { text: '复制 MD' })]);

  const exportBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-btn',
    title: '导出为 Markdown 文件 (.md)',
    onClick: () => downloadMarkdown()
  }, [svgIcon(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'], 12), el('span', { text: '导出' })]);

  const clearBtnLabel = el('span', { text: '清空' });
  const clearBtn = el('button', {
    type: 'button',
    className: 'ptmod-voice-history-btn',
    title: '清空当前会话的历史字幕',
    onClick: () => handleClearClick()
  }, [svgIcon(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'], 12), clearBtnLabel]);

  const footerBar = el('div', { className: 'ptmod-voice-history-footer' }, [
    el('div', { className: 'ptmod-voice-history-footer-group' }, [copyBtn, exportBtn]),
    el('div', { className: 'ptmod-voice-history-footer-group' }, [clearBtn])
  ]);

  const toastEl = el('div', { className: 'ptmod-voice-history-toast', 'data-visible': 'false' });
  let toastTimer = 0;
  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.setAttribute('data-visible', 'true');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.setAttribute('data-visible', 'false'), 1800);
  }

  const resizeHandles = [
    { dir: 'w', title: '拖拽左边缘调整宽度' },
    { dir: 'e', title: '拖拽右边缘调整宽度' },
    { dir: 's', title: '拖拽底边缘调整高度' },
    { dir: 'sw', title: '拖拽左下角调整大小' },
    { dir: 'se', title: '拖拽右下角调整大小' }
  ].map(({ dir, title }) => el('div', {
    className: `ptmod-voice-history-resize ptmod-voice-history-resize-${dir}`,
    'data-resize-dir': dir,
    title
  }));

  const panelEl = el('section', {
    className: 'ptmod-voice-history-panel',
    'aria-label': 'Antigravity 实时语音历史字幕面板'
  }, [
    headerBar,
    statusBar,
    searchBar,
    settingsPane,
    listEl,
    scrollBottomBtn,
    toastEl,
    footerBar,
    ...resizeHandles
  ]);

  root.appendChild(pillBtn);
  root.appendChild(panelEl);
  document.body.appendChild(root);

  // ---------- Drag & Resize Handling (Viewport-Clamped) ----------
  let lastPillWidth = 116;
  let activePanelPos = null;

  function clampPositionForSize(left, top, w, h) {
    const maxLeft = Math.max(8, window.innerWidth - w - 8);
    const maxTop = Math.max(8, window.innerHeight - h - 8);
    return {
      left: Math.round(Math.min(Math.max(8, left), maxLeft)),
      top: Math.round(Math.min(Math.max(8, top), maxTop))
    };
  }

  function clampPosition(left, top) {
    const rect = root.getBoundingClientRect();
    const w = Math.max(80, rect.width || (settings.collapsed ? lastPillWidth : 360));
    const h = Math.max(32, rect.height || (settings.collapsed ? 32 : 420));
    return clampPositionForSize(left, top, w, h);
  }

  function computePanelPosFromPill() {
    const panelRect = panelEl.getBoundingClientRect();
    const panelW = Math.max(260, panelRect.width || settings.size?.width || 360);
    const panelH = Math.max(220, panelRect.height || settings.size?.height || 460);
    if (!settings.pillPosition || !Number.isFinite(settings.pillPosition.left) || !Number.isFinite(settings.pillPosition.top)) {
      return null; // Default top-right anchor (right: 20px, top: 56px)
    }
    const pillClamped = clampPositionForSize(settings.pillPosition.left, settings.pillPosition.top, lastPillWidth, 32);
    const pillCenterX = pillClamped.left + lastPillWidth / 2;
    const desiredLeft = pillCenterX > window.innerWidth / 2
      ? (pillClamped.left + lastPillWidth) - panelW
      : pillClamped.left;
    return clampPositionForSize(desiredLeft, pillClamped.top, panelW, panelH);
  }

  function applyPosition() {
    if (settings.collapsed) {
      if (settings.pillPosition && Number.isFinite(settings.pillPosition.left) && Number.isFinite(settings.pillPosition.top)) {
        const clamped = clampPosition(settings.pillPosition.left, settings.pillPosition.top);
        root.style.left = `${clamped.left}px`;
        root.style.top = `${clamped.top}px`;
        root.style.right = 'auto';
      } else {
        root.style.left = 'auto';
        root.style.right = '16px';
        root.style.top = '48px';
      }
      return;
    }

    const panelPos = activePanelPos || computePanelPosFromPill();
    if (panelPos && Number.isFinite(panelPos.left) && Number.isFinite(panelPos.top)) {
      const clamped = clampPosition(panelPos.left, panelPos.top);
      root.style.left = `${clamped.left}px`;
      root.style.top = `${clamped.top}px`;
      root.style.right = 'auto';
    } else {
      root.style.left = 'auto';
      root.style.right = '16px';
      root.style.top = '48px';
    }
  }

  function attachDrag(handleEl, { ignoreInteractive = true, isPill = false, onDragged } = {}) {
    handleEl.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      if (ignoreInteractive && ev.target && ev.target.closest('button, input, label')) return;
      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const rect = root.getBoundingClientRect();
      if (isPill && rect.width > 40) lastPillWidth = Math.round(rect.width);
      const origLeft = rect.left;
      const origTop = rect.top;
      let moved = false;

      const onMove = me => {
        if (me.pointerId !== pointerId) return;
        const dx = me.clientX - startX;
        const dy = me.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < 4) return;
          moved = true;
          handleEl.setAttribute('data-dragging', 'true');
          try { handleEl.setPointerCapture?.(pointerId); } catch {}
        }
        me.preventDefault();
        const next = clampPosition(origLeft + dx, origTop + dy);
        root.style.left = `${next.left}px`;
        root.style.top = `${next.top}px`;
        root.style.right = 'auto';
        if (isPill) {
          settings.pillPosition = next;
          activePanelPos = null;
        } else {
          activePanelPos = next;
        }
      };
      const onFinish = fe => {
        if (fe && fe.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onFinish);
        window.removeEventListener('pointercancel', onFinish);
        handleEl.removeAttribute('data-dragging');
        try {
          if (handleEl.hasPointerCapture?.(pointerId)) {
            handleEl.releasePointerCapture(pointerId);
          }
        } catch {}
        if (moved) {
          onDragged?.();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onFinish);
      window.addEventListener('pointercancel', onFinish);
    });
  }
  attachDrag(headerBar, { ignoreInteractive: true, isPill: false });
  attachDrag(pillBtn, {
    ignoreInteractive: false,
    isPill: true,
    onDragged: () => {
      suppressPillClick = true;
      setTimeout(() => { suppressPillClick = false; }, 120);
    }
  });

  function clampSize(width, height) {
    const maxW = Math.max(260, Math.min(960, window.innerWidth - 16));
    const maxH = Math.max(220, Math.min(960, window.innerHeight - 16));
    return {
      width: Math.round(Math.max(260, Math.min(maxW, width))),
      height: Math.round(Math.max(220, Math.min(maxH, height)))
    };
  }

  for (const handle of resizeHandles) {
    const dir = handle.getAttribute('data-resize-dir') || 'se';
    handle.addEventListener('pointerdown', ev => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      const pointerId = ev.pointerId;
      const startX = ev.clientX;
      const startY = ev.clientY;
      const rootRect = root.getBoundingClientRect();
      const panelRect = panelEl.getBoundingClientRect();
      const startLeft = rootRect.left;
      const startTop = rootRect.top;
      const startRight = rootRect.left + panelRect.width;
      const startW = panelRect.width;
      const startH = panelRect.height;
      let resized = false;
      try { handle.setPointerCapture?.(pointerId); } catch {}

      const onMove = me => {
        if (me.pointerId !== pointerId) return;
        me.preventDefault();
        const dx = me.clientX - startX;
        const dy = me.clientY - startY;
        let nextW = startW;
        let nextH = startH;
        let nextLeft = startLeft;

        if (dir.includes('e')) {
          const maxEastW = Math.max(260, Math.min(960, window.innerWidth - startLeft - 8));
          nextW = Math.max(260, Math.min(maxEastW, startW + dx));
        }
        if (dir.includes('w')) {
          const maxWestW = Math.max(260, Math.min(960, startRight - 8));
          nextW = Math.max(260, Math.min(maxWestW, startW - dx));
          nextLeft = Math.max(8, startRight - nextW);
        }
        if (dir.includes('s')) {
          const maxSouthH = Math.max(220, Math.min(960, window.innerHeight - startTop - 8));
          nextH = Math.max(220, Math.min(maxSouthH, startH + dy));
        }

        const clampedSize = clampSize(nextW, nextH);
        panelEl.style.width = `${clampedSize.width}px`;
        panelEl.style.height = `${clampedSize.height}px`;
        settings.size = clampedSize;
        if (dir.includes('w')) {
          const clampedPos = { left: Math.round(nextLeft), top: Math.round(startTop) };
          root.style.left = `${clampedPos.left}px`;
          root.style.top = `${clampedPos.top}px`;
          root.style.right = 'auto';
          activePanelPos = clampedPos;
        }
        resized = true;
      };

      const onFinish = fe => {
        if (fe && fe.pointerId !== pointerId) return;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onFinish);
        window.removeEventListener('pointercancel', onFinish);
        try {
          if (handle.hasPointerCapture?.(pointerId)) {
            handle.releasePointerCapture(pointerId);
          }
        } catch {}
        if (resized) {
          persistSettings({ size: settings.size });
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onFinish);
      window.addEventListener('pointercancel', onFinish);
    });
  }

  const onWindowResize = () => {
    applyVisualSettings();
    applyPosition();
  };
  window.addEventListener('resize', onWindowResize);

  // ---------- Visual & Toolbar Rendering ----------
  function applyVisualSettings() {
    listEl.setAttribute('data-size', settings.fontSize || 'md');
    const alpha = Math.max(60, Math.min(100, Number(settings.opacity) || 96));
    panelEl.style.opacity = String(alpha / 100);
    if (settings.size && Number.isFinite(settings.size.width) && Number.isFinite(settings.size.height)) {
      const clamped = clampSize(settings.size.width, settings.size.height);
      panelEl.style.width = `${clamped.width}px`;
      panelEl.style.height = `${clamped.height}px`;
    } else {
      panelEl.style.width = '';
      panelEl.style.height = '';
    }
    pillBtn.hidden = !settings.collapsed;
    panelEl.hidden = Boolean(settings.collapsed);
  }

  function setCollapsed(nextCollapsed) {
    if (!nextCollapsed && !pillBtn.hidden) {
      const pillRect = pillBtn.getBoundingClientRect();
      if (pillRect.width > 40) lastPillWidth = Math.round(pillRect.width);
    }
    // Always re-anchor panel to pill on expand, and restore exact pill position on collapse.
    activePanelPos = null;
    settings.collapsed = Boolean(nextCollapsed);
    applyVisualSettings();
    applyPosition();
    persistSettings({ collapsed: settings.collapsed });
    if (!settings.collapsed && autoScrollLocked) {
      requestAnimationFrame(scrollListToBottom);
    }
  }

  function renderToolbarAndExtras() {
    clearNode(pauseBtn);
    if (settings.enabled) {
      pauseBtn.appendChild(svgIcon(['M6 4h4v16H6z', 'M14 4h4v16h-4z']));
      pauseBtn.title = '暂停字幕捕获';
      pauseBtn.setAttribute('data-active', 'false');
    } else {
      pauseBtn.appendChild(svgIcon('M5 3l14 9-14 9V3z'));
      pauseBtn.title = '恢复字幕捕获';
      pauseBtn.setAttribute('data-active', 'true');
    }
    searchBtn.setAttribute('data-active', searchOpen ? 'true' : 'false');
    settingsBtn.setAttribute('data-active', settingsOpen ? 'true' : 'false');
    searchBar.hidden = !searchOpen;
    settingsPane.hidden = !settingsOpen;

    for (const [sz, btn] of Object.entries(sizeButtons)) {
      btn.setAttribute('data-active', settings.fontSize === sz ? 'true' : 'false');
    }
    opacityRange.value = String(settings.opacity);
    opacityValueLabel.textContent = `${settings.opacity}%`;
    autoExpandCheckbox.checked = Boolean(settings.autoExpandOnVoice);
    rebindSettingsBtn.textContent = rebindActive ? '取消点选 (Esc)' : (customContainerEl ? '已绑定自定义容器（重选）' : '手动点选字幕容器');
  }

  function renderStatus() {
    pillDot.setAttribute('data-status', statusKind);
    headerDot.setAttribute('data-status', statusKind);
    statusBar.setAttribute('data-status', statusKind);
    statusTextEl.textContent = statusDetail;
    rebindQuickBtn.hidden = !(statusKind === 'selector-error' || rebindActive || customContainerEl);
    rebindQuickBtn.textContent = rebindActive ? '取消点选' : (customContainerEl ? '清除自定义' : '重绑容器');
  }

  function scrollListToBottom() {
    listEl.scrollTop = listEl.scrollHeight;
  }

  function renderList() {
    const entries = engine.getEntries();
    const totalCount = entries.length;
    pillCount.textContent = String(totalCount);
    headerCount.textContent = String(totalCount);

    const q = searchQuery.toLowerCase();
    const filtered = q
      ? entries.filter(item => item.text.toLowerCase().includes(q))
      : entries;

    if (searchOpen) {
      searchCountEl.textContent = q ? `${filtered.length}/${totalCount}` : `${totalCount}`;
    }

    clearNode(listEl);

    if (filtered.length === 0) {
      const msg = q
        ? `未找到包含「${searchQuery}」的历史字幕`
        : '进入实时语音模式后，用户语音转写与 AI 回复将实时保存在此处，不会随新轮次覆盖消失。';
      listEl.appendChild(el('div', { className: 'ptmod-voice-history-empty', text: msg }));
      scrollBottomBtn.hidden = true;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      const roleText = item.role === 'user' ? '用户 (You)' : item.role === 'ai' ? 'AI (Antigravity)' : '未知角色';
      const metaChildren = [
        el('span', { className: 'ptmod-voice-history-role-badge', text: roleText }),
        el('span', { text: formatTimeStamp(item.createdAt) })
      ];
      if (!item.finalized) {
        metaChildren.push(el('span', { className: 'ptmod-voice-history-live-tag', text: '实时中' }));
      }
      if (item.interrupted) {
        metaChildren.push(el('span', { className: 'ptmod-voice-history-tag', text: '已打断' }));
      }
      const row = el('article', {
        className: 'ptmod-voice-history-item',
        'data-role': item.role,
        'data-entry-id': item.id
      }, [
        el('div', { className: 'ptmod-voice-history-meta' }, metaChildren),
        el('div', { className: 'ptmod-voice-history-bubble', text: item.text })
      ]);
      frag.appendChild(row);
    }
    listEl.appendChild(frag);

    if (autoScrollLocked) {
      scrollListToBottom();
      scrollBottomBtn.hidden = true;
    }
  }

  function renderAll() {
    applyVisualSettings();
    renderToolbarAndExtras();
    renderStatus();
    renderList();
  }

  // ---------- Actions: Copy / Export / Clear ----------
  async function copyMarkdown() {
    const entries = engine.getEntries();
    if (entries.length === 0) {
      showToast('当前暂无可复制的字幕');
      return;
    }
    const md = formatEntriesAsMarkdown(entries, { conversationId });
    try {
      await navigator.clipboard.writeText(md);
      showToast(`已复制 ${entries.length} 条字幕 (Markdown)`);
    } catch {
      const ta = el('textarea', {
        style: { position: 'fixed', left: '-9999px', top: '0' }
      });
      ta.value = md;
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(`已复制 ${entries.length} 条字幕 (Markdown)`);
      } catch {
        showToast('复制失败，请尝试导出文件');
      } finally {
        ta.remove();
      }
    }
  }

  function downloadMarkdown() {
    const entries = engine.getEntries();
    if (entries.length === 0) {
      showToast('当前暂无可导出的字幕');
      return;
    }
    const md = formatEntriesAsMarkdown(entries, { conversationId });
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const a = el('a', {
      href: url,
      download: `antigravity-voice-history-${stamp}.md`
    });
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已导出 Markdown 文件');
  }

  function handleClearClick() {
    if (!clearConfirmArmed) {
      clearConfirmArmed = true;
      clearBtnLabel.textContent = '确认清空?';
      clearBtn.setAttribute('data-danger', 'true');
      clearTimeout(clearConfirmTimer);
      clearConfirmTimer = setTimeout(() => {
        clearConfirmArmed = false;
        clearBtnLabel.textContent = '清空';
        clearBtn.setAttribute('data-danger', 'false');
      }, 3000);
      return;
    }
    clearTimeout(clearConfirmTimer);
    clearConfirmArmed = false;
    clearBtnLabel.textContent = '清空';
    clearBtn.setAttribute('data-danger', 'false');
    engine.clear();
    lastSnapshot = null;
    renderList();
    lsSet(`session:${conversationId}`, []);
    callHost('clearSession', { conversationId }).catch(() => {});
    showToast('已清空当前会话语音历史');
  }

  // ---------- Persistence ----------
  function persistSettings(patch) {
    const { pillPosition: _ignorePill, panelPosition: _ignorePanel, ...persistedSettings } = settings;
    lsSet('settings', persistedSettings);
    const safePatch = patch && typeof patch === 'object' ? { ...patch } : {};
    delete safePatch.pillPosition;
    delete safePatch.panelPosition;
    if (Object.keys(safePatch).length > 0) {
      callHost('saveSettings', { patch: safePatch }).catch(() => {});
    }
  }

  function scheduleSaveSession(immediate = false) {
    const entries = engine.getEntries();
    const doSave = () => {
      saveDebounceTimer = 0;
      lsSet(`session:${conversationId}`, entries);
      callHost('saveSession', { conversationId, entries }).catch(() => {});
    };
    if (immediate) {
      clearTimeout(saveDebounceTimer);
      doSave();
      return;
    }
    clearTimeout(saveDebounceTimer);
    saveDebounceTimer = setTimeout(doSave, 600);
  }

  async function loadSessionForConversation(nextConvId) {
    conversationId = nextConvId;
    lastSnapshot = null;
    try {
      const data = await callHost('loadSession', { conversationId });
      if (data && Array.isArray(data.entries)) {
        engine.loadEntries(data.entries);
        lsSet(`session:${conversationId}`, data.entries);
        renderList();
        return;
      }
    } catch {}
    const localEntries = lsGet(`session:${conversationId}`, []);
    engine.loadEntries(Array.isArray(localEntries) ? localEntries : []);
    renderList();
  }

  // ---------- Rebind Picker Mode (Tier 3 Fallback) ----------
  function clearRebindHighlight() {
    if (rebindHighlightedEl) {
      rebindHighlightedEl.classList.remove(REBIND_OUTLINE_CLASS);
      rebindHighlightedEl = null;
    }
  }

  function onRebindMouseMove(ev) {
    if (!rebindActive) return;
    const target = ev.target;
    if (!target || !(target instanceof Element) || root.contains(target)) {
      clearRebindHighlight();
      return;
    }
    if (rebindHighlightedEl !== target) {
      clearRebindHighlight();
      rebindHighlightedEl = target;
      rebindHighlightedEl.classList.add(REBIND_OUTLINE_CLASS);
    }
  }

  function onRebindClick(ev) {
    if (!rebindActive) return;
    const target = ev.target;
    if (!target || !(target instanceof Element) || root.contains(target)) return;
    ev.preventDefault();
    ev.stopPropagation();
    customContainerEl = target;
    stopRebindMode();
    disconnectCaptionObserver();
    refreshStatusAndAttach();
    showToast('已绑定自定义字幕容器');
  }

  function onRebindKeyDown(ev) {
    if (rebindActive && ev.key === 'Escape') {
      ev.preventDefault();
      stopRebindMode();
      showToast('已取消点选');
    }
  }

  function stopRebindMode() {
    if (!rebindActive) return;
    rebindActive = false;
    clearRebindHighlight();
    document.removeEventListener('mousemove', onRebindMouseMove, true);
    document.removeEventListener('click', onRebindClick, true);
    document.removeEventListener('keydown', onRebindKeyDown, true);
    renderToolbarAndExtras();
    renderStatus();
  }

  function toggleRebindMode() {
    if (rebindActive) {
      stopRebindMode();
      return;
    }
    if (customContainerEl && statusKind !== 'selector-error' && !settingsOpen) {
      customContainerEl = null;
      disconnectCaptionObserver();
      refreshStatusAndAttach();
      showToast('已恢复默认选择器');
      return;
    }
    rebindActive = true;
    document.addEventListener('mousemove', onRebindMouseMove, true);
    document.addEventListener('click', onRebindClick, true);
    document.addEventListener('keydown', onRebindKeyDown, true);
    renderToolbarAndExtras();
    renderStatus();
    showToast('请点击页面中的实时字幕区域（Esc 取消）');
  }

  // ---------- 3-Tier Live Voice DOM Detection & Scoped MutationObserver ----------
  function extractStructuredText(elNode) {
    if (!elNode) return '';
    const paragraphs = elNode.querySelectorAll('p');
    if (paragraphs.length > 0) {
      const parts = [];
      for (const p of paragraphs) {
        const t = normalizeCaptionText(p.textContent || '');
        if (t) parts.push(t);
      }
      return parts.join('\n').trim();
    }
    return normalizeCaptionText(elNode.textContent || '');
  }

  function inferFallbackRole(container, docked) {
    const speakerNode =
      (docked && docked.querySelector('[data-testid="live-turn-speaker"], [data-speaker]')) ||
      document.querySelector('[data-testid="live-turn-speaker"], [data-speaker]');
    const speaker = speakerNode?.getAttribute('data-speaker');
    if (speaker === 'you') return 'user';
    if (speaker === 'agent') return 'ai';
    const label = String(speakerNode?.textContent || '').trim().toLowerCase();
    if (label === 'you' || label === '我') return 'user';
    if (label === 'antigravity' || label === 'jetski' || label === 'ai') return 'ai';
    return 'unknown';
  }

  function locateVoiceDom() {
    // Tier 3: Custom manually bound container
    if (customContainerEl && document.contains(customContainerEl)) {
      const docked = customContainerEl.closest('[data-testid="live-docked"], section[aria-label="Live"], section[aria-label="Voice mode"]');
      return { mode: 'active', docked, container: customContainerEl, source: 'custom' };
    }
    if (customContainerEl && !document.contains(customContainerEl)) {
      customContainerEl = null;
    }

    // Tier 1: Primary semantic data-testid selectors (verified on Antigravity 2.40.0)
    const docked = document.querySelector('[data-testid="live-docked"]');
    if (docked) {
      const scroll = docked.querySelector('[data-testid="live-docked-scroll"]') || document.querySelector('[data-testid="live-docked-scroll"]');
      if (scroll) {
        return { mode: 'active', docked, container: scroll, source: 'testid' };
      }
      if (docked.getAttribute('data-collapsed') === 'true') {
        return { mode: 'collapsed-native', docked, container: null, source: 'testid' };
      }
      return { mode: 'missing-container', docked, container: null, source: 'testid' };
    }

    const directScroll = document.querySelector('[data-testid="live-docked-scroll"]');
    if (directScroll) {
      return { mode: 'active', docked: directScroll.parentElement, container: directScroll, source: 'testid' };
    }

    // Tier 2: ARIA / structural fallback
    const ariaSection = document.querySelector('section[aria-label="Live"], section[aria-label="Voice mode"]');
    if (ariaSection) {
      if (ariaSection.getAttribute('data-collapsed') === 'true') {
        return { mode: 'collapsed-native', docked: ariaSection, container: null, source: 'aria' };
      }
      const ariaLive = ariaSection.querySelector('[aria-live="polite"], [aria-live="off"]');
      if (ariaLive) {
        return { mode: 'active', docked: ariaSection, container: ariaLive, source: 'aria' };
      }
      return { mode: 'missing-container', docked: ariaSection, container: null, source: 'aria' };
    }

    // Background voice dock when user switched to another conversation
    if (document.querySelector('[data-testid="voice-dock"]')) {
      return { mode: 'docked-other', docked: null, container: null, source: 'none' };
    }

    // Selector failure detection: voice call controls / teleprompter slot mounted without caption container
    const callControls = document.querySelector('[data-testid="voice-call-controls"], [data-testid="voice-teleprompter-slot"]');
    if (callControls && callControls.getAttribute('data-leaving') !== 'true') {
      return { mode: 'missing-container', docked: callControls, container: null, source: 'none' };
    }

    return { mode: 'idle', docked: null, container: null, source: 'none' };
  }

  function readCaptionSnapshot(container, docked, source) {
    if (!container || !document.contains(container)) return { empty: true };

    // Always prefer explicit turn containers if present (even under aria/custom containers)
    const userTurn = container.querySelector('[data-testid="live-user-turn"]');
    if (userTurn) {
      const text = extractStructuredText(userTurn);
      if (!text || isPlaceholderNoise(text)) return { empty: true };
      return {
        empty: false,
        role: 'user',
        text,
        leaving: userTurn.getAttribute('data-leaving') === 'true',
        nodeToken: tokenForNode(userTurn),
        turnEl: userTurn,
        source: source === 'custom' ? 'custom' : 'testid'
      };
    }

    const agentTurn = container.querySelector('[data-testid="live-agent-turn"]');
    if (agentTurn) {
      const text = extractStructuredText(agentTurn);
      if (!text || isPlaceholderNoise(text)) return { empty: true };
      return {
        empty: false,
        role: 'ai',
        text,
        leaving: agentTurn.getAttribute('data-leaving') === 'true',
        nodeToken: tokenForNode(agentTurn),
        turnEl: agentTurn,
        source: source === 'custom' ? 'custom' : 'testid'
      };
    }

    // Tier 2 / Tier 3 fallback extraction
    if (source === 'aria' || source === 'custom') {
      const text = extractStructuredText(container);
      if (!text || isPlaceholderNoise(text)) return { empty: true };
      const firstChild = container.firstElementChild || container;
      return {
        empty: false,
        role: inferFallbackRole(container, docked),
        text,
        leaving: firstChild.getAttribute?.('data-leaving') === 'true',
        nodeToken: tokenForNode(firstChild),
        turnEl: firstChild,
        source
      };
    }

    // Under Tier 1 (live-docked-scroll), absence of live-user-turn & live-agent-turn means Thinking / Listening placeholder.
    return { empty: true };
  }

  function processSnapshot(snap) {
    if (!settings.enabled) return;
    const now = Date.now();
    if (!snap || snap.empty) {
      const res = engine.finalizeActive(now, { reason: 'placeholder-or-empty' });
      lastSnapshot = null;
      if (res.changed) {
        renderList();
        scheduleSaveSession(true);
      }
      return;
    }

    lastSnapshot = snap;
    const res = engine.observe({
      role: snap.role,
      text: snap.text,
      leaving: snap.leaving,
      nodeToken: snap.nodeToken,
      source: snap.source,
      now
    });
    if (res.changed) {
      renderList();
      scheduleSaveSession(Boolean(snap.leaving || res.action === 'created' || res.action === 'finalized'));
    }
  }

  function captureNow() {
    if (!attachedContainer || !settings.enabled) return;
    const snap = readCaptionSnapshot(attachedContainer, attachedDocked, activeSourceTier);
    processSnapshot(snap);
  }

  function scheduleCapture(urgent = false) {
    if (urgent) {
      clearTimeout(observeThrottleTimer);
      observeThrottleTimer = 0;
      captureNow();
      return;
    }
    if (observeThrottleTimer) return;
    observeThrottleTimer = setTimeout(() => {
      observeThrottleTimer = 0;
      captureNow();
    }, 80);
  }

  function disconnectCaptionObserver() {
    clearTimeout(observeThrottleTimer);
    observeThrottleTimer = 0;
    if (captionObserver) {
      captionObserver.disconnect();
      captionObserver = null;
    }
    attachedContainer = null;
    attachedDocked = null;
  }

  function attachCaptionObserver(container, docked, source) {
    if (attachedContainer === container && captionObserver) return;
    disconnectCaptionObserver();
    attachedContainer = container;
    attachedDocked = docked;
    activeSourceTier = source;

    captionObserver = new MutationObserver(records => {
      if (disposed || !settings.enabled) return;
      let turnElementRemoved = false;
      let hasLeavingAttr = false;
      for (const rec of records) {
        if (rec.type === 'attributes' && rec.attributeName === 'data-leaving') {
          hasLeavingAttr = true;
        }
        if (rec.removedNodes && rec.removedNodes.length > 0) {
          for (const node of rec.removedNodes) {
            if (node.nodeType === 1) {
              if (!lastSnapshot?.turnEl || node === lastSnapshot.turnEl || node.contains(lastSnapshot.turnEl)) {
                turnElementRemoved = true;
                break;
              }
            }
          }
        }
      }
      if (!turnElementRemoved && lastSnapshot?.turnEl && !document.contains(lastSnapshot.turnEl)) {
        turnElementRemoved = true;
      }
      if (turnElementRemoved && lastSnapshot && !lastSnapshot.empty) {
        // Flush any throttled text from the departing turn WITHOUT premature finalize,
        // so the immediate captureNow() can detect role switches / barge-in or finalize cleanly.
        engine.observe({
          role: lastSnapshot.role,
          text: lastSnapshot.text,
          leaving: false,
          nodeToken: lastSnapshot.nodeToken,
          source: lastSnapshot.source,
          now: Date.now()
        });
      }
      scheduleCapture(turnElementRemoved || hasLeavingAttr);
    });

    // Scoped strictly to the live caption container (never document.body)
    captionObserver.observe(container, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-leaving', 'data-testid']
    });

    // Immediate initial read in case a turn is already rendered
    captureNow();
  }

  function refreshStatusAndAttach() {
    if (disposed) return;

    // Detect conversation switches cleanly
    const currentConv = extractConversationId();
    if (currentConv !== conversationId) {
      engine.finalizeActive(Date.now(), { reason: 'conversation-switch' });
      scheduleSaveSession(true);
      userManuallyCollapsedInVoice = false;
      void loadSessionForConversation(currentConv);
    }

    if (!settings.enabled) {
      disconnectCaptionObserver();
      statusKind = 'paused';
      statusDetail = '已暂停捕获（点击上方按钮恢复）';
      renderStatus();
      return;
    }

    const loc = locateVoiceDom();

    if (loc.mode === 'active' && loc.container) {
      selectorMissingSince = 0;
      const wasListening = statusKind === 'listening';
      attachCaptionObserver(loc.container, loc.docked, loc.source);
      statusKind = 'listening';
      const tierTag = loc.source === 'testid' ? '原生锚点' : loc.source === 'aria' ? 'ARIA 回退' : '自定义容器';
      statusDetail = `监听中 · ${tierTag}`;
      if (!wasListening && settings.autoExpandOnVoice && settings.collapsed && !userManuallyCollapsedInVoice) {
        setCollapsed(false);
      }
      renderStatus();
      return;
    }

    disconnectCaptionObserver();

    if (loc.mode === 'collapsed-native') {
      selectorMissingSince = 0;
      statusKind = 'collapsed-native';
      statusDetail = '原生字幕已折叠，展开原生卡片后恢复捕获';
      renderStatus();
      return;
    }

    if (loc.mode === 'docked-other') {
      selectorMissingSince = 0;
      statusKind = 'docked-other';
      statusDetail = '其他会话语音通话中（返回通话会话以捕获字幕）';
      renderStatus();
      return;
    }

    if (loc.mode === 'missing-container') {
      if (!selectorMissingSince) selectorMissingSince = Date.now();
      if (Date.now() - selectorMissingSince >= 3000) {
        statusKind = 'selector-error';
        statusDetail = '选择器失效告警：检测到语音通话但未找到字幕容器';
      } else {
        statusKind = 'idle';
        statusDetail = '正在等待实时语音字幕容器挂载…';
      }
      renderStatus();
      return;
    }

    // Idle: finalize any dangling open turn
    selectorMissingSince = 0;
    userManuallyCollapsedInVoice = false;
    const fin = engine.finalizeActive(Date.now(), { reason: 'voice-ended' });
    if (fin.changed) {
      renderList();
      scheduleSaveSession(true);
    }
    statusKind = 'idle';
    statusDetail = '待机（未检测到实时语音模式）';
    renderStatus();
  }

  // ---------- Lifecycle Timers & Cleanup ----------
  pollInterval = setInterval(refreshStatusAndAttach, 1000);
  silenceTickInterval = setInterval(() => {
    if (disposed || statusKind !== 'listening') return;
    const res = engine.tick(Date.now());
    if (res.changed) {
      renderList();
      scheduleSaveSession(true);
    }
  }, 1500);

  const onPageHide = () => {
    engine.finalizeActive(Date.now(), { reason: 'pagehide' });
    scheduleSaveSession(true);
  };
  window.addEventListener('pagehide', onPageHide);

  function dispose() {
    if (disposed) return;
    disposed = true;
    stopRebindMode();
    disconnectCaptionObserver();
    clearInterval(pollInterval);
    clearInterval(silenceTickInterval);
    clearTimeout(saveDebounceTimer);
    clearTimeout(toastTimer);
    clearTimeout(clearConfirmTimer);
    window.removeEventListener('resize', onWindowResize);
    window.removeEventListener('pagehide', onPageHide);
    for (const p of pendingRpc.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('disposed'));
    }
    pendingRpc.clear();
    if (root.parentNode) root.parentNode.removeChild(root);
    if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
    if (globalThis.__ptmodVoiceHistory === api) {
      delete globalThis.__ptmodVoiceHistory;
    }
  }

  const api = {
    id: 'agy-powertools-mods-voice-history',
    version: VERSION,
    bundleHash: BUNDLE_HASH,
    getStatus: () => ({
      healthy: !disposed && document.contains(root),
      statusKind,
      statusDetail,
      sourceTier: activeSourceTier,
      conversationId,
      entryCount: engine.getEntries().length,
      enabled: settings.enabled,
      collapsed: settings.collapsed
    }),
    getEntries: () => engine.getEntries(),
    setEnabled: next => {
      settings.enabled = Boolean(next);
      persistSettings({ enabled: settings.enabled });
      refreshStatusAndAttach();
      renderAll();
    },
    dispose
  };

  globalThis.__ptmodVoiceHistory = api;

  // Boot UI & load persisted session
  applyPosition();
  renderAll();
  void loadSessionForConversation(conversationId).then(() => {
    refreshStatusAndAttach();
  });

  return api;
}
