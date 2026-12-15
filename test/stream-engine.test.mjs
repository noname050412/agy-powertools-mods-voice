import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createStreamEngine,
  formatEntriesAsMarkdown,
  isPlaceholderNoise,
  normalizeCaptionText
} from '../lib/stream-engine.mjs';
import { createSessionStore, sanitizeConversationId } from '../lib/session-store.mjs';
import { buildInjectedBundle } from '../lib/cdp-host.mjs';

const projectRoot = fileURLToPath(new URL('..', import.meta.url));

test('streaming updates on the same DOM node merge in-place without fragmentation', () => {
  const engine = createStreamEngine();
  engine.observe({ role: 'user', text: '你好', nodeToken: 1, now: 1000 });
  engine.observe({ role: 'user', text: '你好，请帮我解释', nodeToken: 1, now: 1120 });
  engine.observe({ role: 'user', text: '你好，请帮我解释伊心模型', nodeToken: 1, now: 1280 });
  // ASR mid-sentence typo correction
  engine.observe({ role: 'user', text: '你好，请帮我解释伊辛模型', nodeToken: 1, now: 1450 });
  // Leaving fade-out with final text
  engine.observe({ role: 'user', text: '你好，请帮我解释伊辛模型', nodeToken: 1, leaving: true, now: 1800 });

  const entries = engine.getEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].role, 'user');
  assert.equal(entries[0].text, '你好，请帮我解释伊辛模型');
  assert.equal(entries[0].finalized, true);
});

test('fade-out truncation guard preserves full text when leaving', () => {
  const engine = createStreamEngine();
  engine.observe({ role: 'user', text: '帮我对比 QUBO 和 Ising 映射', nodeToken: 10, now: 1000 });
  engine.observe({ role: 'user', text: '帮我对比 QUBO', nodeToken: 10, leaving: true, now: 1300 });

  const entries = engine.getEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, '帮我对比 QUBO 和 Ising 映射');
  assert.equal(entries[0].finalized, true);
});

test('multi-turn conversation preserves all 6 turns in chronological order without overwriting', () => {
  const engine = createStreamEngine();
  const turns = [
    { role: 'user', text: '第一轮：你好，今天聊什么？', nodeToken: 1, now: 1000 },
    { role: 'ai', text: '你好！我们可以聊聊数字存内计算和伊辛退火处理器。', nodeToken: 2, now: 2000 },
    { role: 'user', text: '第二轮：局部有效场怎么计算？', nodeToken: 3, now: 5000 },
    { role: 'ai', text: '局部有效场 h_i 等于所有相连自旋权重与自旋态乘积之和加上偏置项。', nodeToken: 4, now: 6500 },
    { role: 'user', text: '第三轮：如果用 8-bit 量化会怎样？', nodeToken: 5, now: 10000 },
    { role: 'ai', text: '8-bit 定点量化在多数 Max-Cut 与 SAT 问题上可兼顾精度与 SRAM 面积开销。', nodeToken: 6, now: 11500 }
  ];
  for (const t of turns) {
    engine.observe({ ...t, leaving: false });
    engine.observe({ ...t, leaving: true, now: t.now + 300 });
  }
  const entries = engine.getEntries();
  assert.equal(entries.length, 6);
  assert.deepEqual(entries.map(e => e.role), ['user', 'ai', 'user', 'ai', 'user', 'ai']);
  assert.equal(entries[0].text, turns[0].text);
  assert.equal(entries[5].text, turns[5].text);
});

test('barge-in preserves partial AI reply and marks it interrupted', () => {
  const engine = createStreamEngine();
  engine.observe({ role: 'user', text: '介绍一下模拟退火', nodeToken: 1, now: 1000 });
  engine.observe({ role: 'ai', text: '模拟退火是一种受金属退火启发的随机优化算法，它在高温阶段', nodeToken: 2, now: 2000 });
  // User interrupts 400ms later while AI is still streaming
  engine.observe({ role: 'user', text: '等等，直接讲温度调度曲线', nodeToken: 3, now: 2400 });

  const entries = engine.getEntries();
  assert.equal(entries.length, 3);
  assert.equal(entries[1].role, 'ai');
  assert.equal(entries[1].finalized, true);
  assert.equal(entries[1].interrupted, true);
  assert.equal(entries[1].text, '模拟退火是一种受金属退火启发的随机优化算法，它在高温阶段');
  assert.equal(entries[2].role, 'user');
  assert.equal(entries[2].text, '等等，直接讲温度调度曲线');
});

test('duplicate remount within short window is deduplicated, while distinct consecutive user turn splits', () => {
  const engine = createStreamEngine();
  engine.observe({ role: 'user', text: '测试第一句语音', nodeToken: 1, leaving: true, now: 1000 });
  // Remount with identical text 1s later -> should NOT duplicate
  const dup = engine.observe({ role: 'user', text: '测试第一句语音', nodeToken: 2, leaving: false, now: 2000 });
  assert.equal(dup.action, 'deduped');
  assert.equal(engine.getEntries().length, 1);

  // Distinct second user utterance after pause -> should split into a second turn
  engine.observe({ role: 'user', text: '接下来帮我看一下这个 Verilog 模块', nodeToken: 3, leaving: false, now: 3600 });
  const entries = engine.getEntries();
  assert.equal(entries.length, 2);
  assert.equal(entries[0].text, '测试第一句语音');
  assert.equal(entries[1].text, '接下来帮我看一下这个 Verilog 模块');
});

test('noise placeholders are ignored and silence timeout auto-finalizes open turn', () => {
  assert.equal(isPlaceholderNoise('Listening. Ask anything.'), true);
  assert.equal(isPlaceholderNoise('Thinking...'), true);
  assert.equal(isPlaceholderNoise('   '), true);
  assert.equal(isPlaceholderNoise('Hello world'), false);

  const engine = createStreamEngine({ silenceFinalizeMs: 3000 });
  engine.observe({ role: 'ai', text: 'Paragraph 1\n  Paragraph 2  ', nodeToken: 5, now: 1000 });
  assert.equal(engine.getEntries()[0].text, normalizeCaptionText('Paragraph 1\n  Paragraph 2  '));
  assert.equal(engine.getEntries()[0].finalized, false);

  const tickRes = engine.tick(4500);
  assert.equal(tickRes.changed, true);
  assert.equal(engine.getEntries()[0].finalized, true);
});

test('Markdown export includes roles, timestamps, interrupted tag, and text', () => {
  const md = formatEntriesAsMarkdown([
    { role: 'user', text: 'Hi Gemini', createdAt: Date.UTC(2026, 11, 14, 8, 30, 0) },
    { role: 'ai', text: 'Hello! How can I help?', createdAt: Date.UTC(2026, 11, 14, 8, 30, 5), interrupted: true }
  ], { conversationId: 'conv-123', exportedAt: Date.UTC(2026, 11, 14, 8, 31, 0) });

  assert.match(md, /# Antigravity 实时语音历史字幕/);
  assert.match(md, /conv-123/);
  assert.match(md, /用户 \(You\)/);
  assert.match(md, /AI \(Antigravity\)/);
  assert.match(md, /\[已打断\]/);
  assert.match(md, /Hello! How can I help\?/);
});

test('session store persists per conversation and rejects path traversal ids', () => {
  assert.equal(sanitizeConversationId('../etc/passwd'), 'default');
  assert.equal(sanitizeConversationId('a35aaf04-c102-4198-bc23-73cd7a68118d'), 'a35aaf04-c102-4198-bc23-73cd7a68118d');

  const dir = mkdtempSync(join(tmpdir(), 'ptmod-vh-test-'));
  try {
    const store = createSessionStore({ dataDir: dir });
    store.saveSession('conv-alpha', [
      { id: '1', role: 'user', text: '测试持久化', createdAt: 1000, updatedAt: 1000, finalized: true }
    ]);
    const loaded = store.loadSession('conv-alpha');
    assert.equal(loaded.entries.length, 1);
    assert.equal(loaded.entries[0].text, '测试持久化');

    const stats = store.listSessionStats();
    assert.equal(stats.sessionCount, 1);
    assert.equal(stats.totalEntries, 1);

    const updatedSettings = store.setSettings({
      fontSize: 'lg',
      opacity: 85,
      pillPosition: { left: 1200, top: 80 },
      panelPosition: { left: 600, top: 140 },
      size: { width: 480, height: 540 }
    });
    assert.equal(updatedSettings.fontSize, 'lg');
    assert.equal(updatedSettings.opacity, 85);
    assert.deepEqual(updatedSettings.pillPosition, { left: 1200, top: 80 });
    assert.deepEqual(updatedSettings.panelPosition, { left: 600, top: 140 });
    assert.deepEqual(updatedSettings.size, { width: 480, height: 540 });

    store.clearSession('conv-alpha');
    assert.equal(store.loadSession('conv-alpha').entries.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('security audit: frontend & bundle scripts never use innerHTML, outerHTML, insertAdjacentHTML, or eval', () => {
  const files = [
    'lib/renderer-client.js',
    'lib/sidecar-ui.mjs',
    'lib/stream-engine.mjs'
  ];
  const forbidden = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval)\b/;
  for (const rel of files) {
    const src = readFileSync(join(projectRoot, rel), 'utf8');
    // Strip single-line comment headers before testing so explanatory comments don't false-positive
    const withoutHeader = src.replace(/^\/\*[\s\S]*?\*\//, '');
    assert.equal(forbidden.test(withoutHeader), false, `Forbidden unsafe DOM/eval API found in ${rel}`);
  }

  // Also ensure the compiled injected bundle parses as valid JavaScript (syntax check via Function constructor in test only)
  const { source, bundleHash } = buildInjectedBundle({
    version: '1.0.0',
    streamEngineSource: readFileSync(join(projectRoot, 'lib/stream-engine.mjs'), 'utf8'),
    rendererClientSource: readFileSync(join(projectRoot, 'lib/renderer-client.js'), 'utf8'),
    initialSettings: {}
  });
  assert.equal(bundleHash.length, 16);
  assert.doesNotThrow(() => new Function(source));
});
