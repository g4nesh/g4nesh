import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeClaudeRecord, readClaudeUsage, estimateClaudeCost } from './claude-code-usage.mjs';
import { buildCombinedPayload, validateCombinedPayload } from './combined-token-usage.mjs';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'claude-usage-test-'));
const root = path.join(tmp, 'logs');
const ledgerPath = path.join(tmp, 'private', 'ledger.json');
const record = (id = 'request-a', extra = {}) => ({ type: 'assistant', requestId: id,
  timestamp: '2026-11-29T12:00:00Z', message: { id: `message-${id}`, model: 'claude-opus-5-5',
    content: [{ type: 'text', text: 'PRIVATE TEST CONTENT' }],
    usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40,
      cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 },
      output_tokens_details: { thinking_tokens: 15 }, ...extra } } });
try {
  await mkdir(path.join(root, 'subagents'), { recursive: true });
  await writeFile(path.join(root, 'session.jsonl'), [record(), record()].map(JSON.stringify).join('\n'));
  await writeFile(path.join(root, 'subagents', 'worker.jsonl'), JSON.stringify(record('request-b')));
  const a = await readClaudeUsage({ roots: [root], ledgerPath });
  assert.equal(a.totals.totalTokens, 200, 'Count all four token categories once, excluding nested thinking and cache breakdowns.');
  assert.equal(a.totals.requests, 2);
  assert.equal(a.totals.output_tokens, 40);
  assert(Math.abs(a.totals.totalCost - 0.001256) < 1e-12);
  const b = await readClaudeUsage({ roots: [root], ledgerPath });
  assert.deepEqual(b.totals, a.totals, 'Repeating a refresh must not increase usage.');
  await rm(path.join(root, 'session.jsonl'));
  const c = await readClaudeUsage({ roots: [root], ledgerPath });
  assert.deepEqual(c.totals, a.totals, 'Retain prior validated usage after log cleanup.');
  const privateState = await readFile(ledgerPath, 'utf8');
  assert(!privateState.includes('PRIVATE TEST CONTENT') && !privateState.includes('request-a'));
  const unknown = record('request-c'); unknown.message.model = 'unpriced-model';
  await writeFile(path.join(root, 'new.jsonl'), JSON.stringify(unknown));
  const d = await readClaudeUsage({ roots: [root], ledgerPath });
  assert.equal(d.totals.totalTokens, 300);
  assert.equal(d.totals.totalCost, null, 'Unknown models count toward tokens without invented prices.');
  const codex = { scope: 'account-lifetime', totals: { totalTokens: 1000, totalCost: 0.001 },
    pricing: { usdPerMillionTokens: 1 }, daily: [{ date: '2026-11-28', totalTokens: 100, totalCost: 0.0001 }] };
  const combined = buildCombinedPayload(codex, a);
  assert.equal(combined.totals.totalTokens, 1200);
  assert.equal(combined.dailyCoverage.totalTokens, 300, 'Account lifetime and returned daily history stay distinct.');
  assert.equal(combined.daily.length, 2);
  assert.equal(combined.daily[1].sources.codex, undefined, 'Absent source days remain unknown.');
  assert.throws(() => validateCombinedPayload({ ...combined, totals: { ...combined.totals, totalTokens: 1 } }));
  assert.equal(buildCombinedPayload(codex, d).totals.totalCost, null);
  const before = await readFile(ledgerPath, 'utf8');
  await writeFile(path.join(root, 'conflict.jsonl'), JSON.stringify(record('request-b', { output_tokens: 99 })));
  await assert.rejects(readClaudeUsage({ roots: [root], ledgerPath }), /Conflicting/);
  assert.equal(await readFile(ledgerPath, 'utf8'), before, 'Failed scans must not change saved accounting.');
  await rm(path.join(root, 'conflict.jsonl'));
  await writeFile(path.join(root, 'partial.jsonl'), '{"type":');
  await assert.rejects(readClaudeUsage({ roots: [root], ledgerPath }), /incomplete/);
  assert.equal(await readFile(ledgerPath, 'utf8'), before);
  await assert.rejects(readClaudeUsage({ roots: [path.join(tmp, 'missing')], ledgerPath }));
  assert.throws(() => normalizeClaudeRecord(record('bad', { input_tokens: -1 })), /invalid/);
  assert.equal(estimateClaudeCost({ ...normalizeClaudeRecord(record()), model: 'unknown' }), null);
  const haiku = { ...normalizeClaudeRecord(record()), model: 'claude-haiku-5-5', tokens: [1, 10, 30, 100000] };
  assert(Math.abs(estimateClaudeCost(haiku) - (0.5 + 25 + 12.5 + 10 + 5000) / 1e6) < 1e-12);
  console.log('Verified combined accounting, deduplication, subagents, cache tokens, private retention, source gaps, pricing and failure preservation.');
} finally { await rm(tmp, { recursive: true, force: true }); }
