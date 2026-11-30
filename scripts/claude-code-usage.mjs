import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';

const fields = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'];
const priceSource = 'https://platform.claude.com/docs/en/about-claude/pricing';
// USD / million tokens, verified 2026-11-30. Unknown models remain unpriced.
const rates = {
  'claude-fable-5-2': [8, 40, 10, 16, 0.2],
  'claude-opus-5-5': [4, 20, 5, 8, 0.2],
  'claude-sonnet-5-5': [2, 10, 2.5, 4, 0.1],
  'claude-haiku-5-5': [0.1, 0.5, 0.125, 0.2, 0.01]
};
const integer = (value) => Number.isSafeInteger(value) && value >= 0;

export function normalizeClaudeRecord(row) {
  const message = row.message;
  if (row.type !== 'assistant' || !message?.usage || message.model === '<synthetic>') return null;
  if (!row.requestId || !message.id || typeof message.model !== 'string') throw new Error('Claude usage is missing a stable request identity.');
  const usage = message.usage;
  const tokens = fields.map((key) => usage[key] ?? 0);
  if (!tokens.every(integer)) throw new Error('Claude usage contains invalid token counts.');
  const timestamp = new Date(row.timestamp);
  if (!Number.isFinite(timestamp.getTime())) throw new Error('Claude usage has an invalid timestamp.');
  const cache = usage.cache_creation;
  const writes1h = cache?.ephemeral_1h_input_tokens ?? 0;
  const writes5m = cache?.ephemeral_5m_input_tokens ?? (cache ? 0 : tokens[2]);
  if (![writes1h, writes5m].every(integer) || writes1h + writes5m !== tokens[2]) {
    throw new Error('Claude cache-write breakdown does not match its total.');
  }
  return {
    key: createHash('sha256').update(JSON.stringify([row.requestId, message.id])).digest('hex'),
    date: timestamp.toISOString().slice(0, 10),
    model: message.model, tokens, writes1h, writes5m,
    speed: usage.speed || 'standard', tier: usage.service_tier || 'standard',
    geo: usage.inference_geo || 'global'
  };
}

export function estimateClaudeCost(record) {
  let price = rates[record.model];
  if (!price || !['standard', 'fast'].includes(record.speed) ||
      record.tier !== 'standard' || !['global', 'us'].includes(record.geo)) return null;
  const [input, output, writes, reads] = record.tokens;
  if (record.model === 'claude-haiku-5-5' && input + writes + reads > 100000) price = [0.5, 2.5, 0.625, 1, 0.05];
  if (record.speed === 'fast' && !['claude-fable-5-2', 'claude-opus-5-5'].includes(record.model)) return null;
  const multiplier = (record.speed === 'fast' ? 2 : 1) * (record.geo === 'us' ? 1.1 : 1);
  return (input * price[0] + output * price[1] + record.writes5m * price[2] +
    record.writes1h * price[3] + reads * price[4]) / 1e6 * multiplier;
}

export async function readClaudeUsage({
  roots = process.env.CLAUDE_USAGE_ROOTS ? JSON.parse(process.env.CLAUDE_USAGE_ROOTS) : [path.join(os.homedir(), '.claude')],
  ledgerPath = process.env.CLAUDE_USAGE_LEDGER || path.join(os.homedir(), '.local/share/token-usage/claude-ledger.json'),
  generatedAt = new Date().toISOString()
} = {}) {
  if (!Array.isArray(roots) || !roots.length || roots.some((root) => !path.isAbsolute(root))) throw new Error('Claude roots must be absolute paths.');
  let saved = { version: 1, records: {} };
  try { saved = JSON.parse(await readFile(ledgerPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (saved.version !== 1 || !saved.records || typeof saved.records !== 'object') throw new Error('Invalid private Claude ledger.');
  const records = new Map(Object.entries(saved.records));
  let filesRead = 0;
  let duplicateRecords = 0;
  for (const root of roots) {
    for await (const file of jsonlFiles(root)) {
      filesRead++;
      const input = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
      for await (const line of input) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); }
        catch { throw new Error('An incomplete Claude log was found; retry after the writer finishes. Previous public data is unchanged.'); }
        const record = normalizeClaudeRecord(row);
        if (!record) continue;
        const { key, ...value } = record;
        const previous = records.get(key);
        if (previous) {
          duplicateRecords++;
          // Multiple content blocks and copied sessions repeat the same request.
          // A conflict is an error, never an excuse to add the request again.
          const { date: oldDate, ...oldUsage } = previous;
          const { date: newDate, ...newUsage } = value;
          if (JSON.stringify(oldUsage) !== JSON.stringify(newUsage)) throw new Error('Conflicting Claude usage for the same request; public data was not replaced.');
          value.date = oldDate < newDate ? oldDate : newDate;
        }
        records.set(key, value);
      }
    }
  }
  if (!filesRead || !records.size) throw new Error('No saved Claude usage found. Refusing to replace it with zero.');
  const dailyMap = new Map();
  const modelMap = new Map();
  const totals = emptyTotals();
  for (const [key, record] of records) {
    if (!/^[a-f0-9]{64}$/.test(key) || !/^\d{4}-\d{2}-\d{2}$/.test(record.date) ||
        record.tokens?.length !== 4 || !record.tokens.every(integer) ||
        ![record.writes1h, record.writes5m].every(integer) || record.writes1h + record.writes5m !== record.tokens[2]) {
      throw new Error('Invalid record in the private Claude ledger.');
    }
    const cost = estimateClaudeCost(record);
    const day = dailyMap.get(record.date) || { date: record.date, ...emptyTotals() };
    const model = modelMap.get(record.model) || { model: record.model, ...emptyTotals() };
    for (const target of [totals, day, model]) {
      const sum = record.tokens.reduce((a, b) => a + b, 0);
      target.totalTokens += sum;
      fields.forEach((field, i) => { target[field] += record.tokens[i]; });
      target.requests++;
      if (cost == null) target.unpricedTokens += sum;
      else target.knownCost += cost;
    }
    dailyMap.set(record.date, day);
    modelMap.set(record.model, model);
  }
  const finish = (value) => ({ ...value, totalCost: value.unpricedTokens ? null : value.knownCost });
  const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date)).map(finish);
  const payload = {
    source: 'Claude Code saved records', scope: 'recorded-this-mac', generatedAt,
    coverage: 'Available Claude Code records from this Mac, including subagents; duplicate requests counted once.',
    pricing: { checkedAt: '2026-11-30', url: priceSource, kind: 'API token equivalent; excludes subscription and tool fees', rates },
    totals: finish(totals), models: [...modelMap.values()].map(finish), daily,
    range: { startDate: daily[0]?.date || null, endDate: daily.at(-1)?.date || null }
  };
  await mkdir(path.dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const temporary = `${ledgerPath}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify({ version: 1, records: Object.fromEntries(records) }), { mode: 0o600 });
  await rename(temporary, ledgerPath);
  console.log(`Claude: ${filesRead} log files, ${records.size} unique saved requests (${duplicateRecords} repeated records ignored).`);
  return payload;
}

function emptyTotals() {
  return { totalTokens: 0, knownCost: 0, unpricedTokens: 0, requests: 0, ...Object.fromEntries(fields.map((key) => [key, 0])) };
}

async function* jsonlFiles(root) {
  // Do not follow symlinks or scan unrelated application data.
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) yield* jsonlFiles(file);
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) yield file;
  }
}
