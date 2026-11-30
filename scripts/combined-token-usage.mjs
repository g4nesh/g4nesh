import { readFile } from 'node:fs/promises';
import { buildAccountPayload, readAccountUsage } from './codex-account-usage.mjs';
import { readClaudeUsage } from './claude-code-usage.mjs';

export function buildCombinedPayload(codex, claudeCode, generatedAt = new Date().toISOString()) {
  if (codex.scope !== 'account-lifetime' || claudeCode.scope !== 'recorded-this-mac') throw new Error('Unsupported token usage source.');
  const dailyMap = new Map();
  for (const [key, source] of Object.entries({ codex, claudeCode })) {
    for (const day of source.daily) {
      const combined = dailyMap.get(day.date) || { date: day.date, totalTokens: 0, totalCost: 0, sources: {} };
      combined.totalTokens += day.totalTokens;
      combined.totalCost = combined.totalCost == null || day.totalCost == null ? null : combined.totalCost + day.totalCost;
      combined.sources[key] = day.totalTokens;
      dailyMap.set(day.date, combined);
    }
  }
  const daily = [...dailyMap.values()].sort((a, b) => a.date.localeCompare(b.date));
  const totalTokens = codex.totals.totalTokens + claudeCode.totals.totalTokens;
  const dailyTokens = daily.reduce((sum, day) => sum + day.totalTokens, 0);
  const payload = {
    schemaVersion: 2, source: 'Codex account + Claude Code records', scope: 'recorded-usage', generatedAt,
    totals: { totalTokens, totalCost: claudeCode.totals.totalCost == null ? null : codex.totals.totalCost + claudeCode.totals.totalCost },
    sources: { codex, claudeCode },
    dailyCoverage: { totalTokens: dailyTokens, available: daily.length > 0, lifetimeMinusDailyTokens: totalTokens - dailyTokens },
    range: { startDate: daily[0]?.date || null, endDate: daily.at(-1)?.date || null }, daily
  };
  validateCombinedPayload(payload);
  return payload;
}

export function validateCombinedPayload(payload) {
  const sources = payload?.sources;
  if (payload.scope !== 'recorded-usage' || !sources?.codex || !sources.claudeCode ||
      !Number.isSafeInteger(payload.totals?.totalTokens) || payload.totals.totalTokens < 0) throw new Error('Invalid combined token usage.');
  if (!Number.isFinite(Date.parse(payload.generatedAt)) || sources.codex.scope !== 'account-lifetime' ||
      sources.claudeCode.scope !== 'recorded-this-mac') throw new Error('Invalid usage timestamp or source coverage.');
  for (const source of Object.values(sources)) {
    if (!Number.isSafeInteger(source.totals.totalTokens) || source.totals.totalTokens < 0 ||
        (source.totals.totalCost != null && (!Number.isFinite(source.totals.totalCost) || source.totals.totalCost < 0))) throw new Error('Invalid source totals.');
  }
  const expected = sources.codex.totals.totalTokens + sources.claudeCode.totals.totalTokens;
  if (payload.totals.totalTokens !== expected) throw new Error('Source token counts do not match the combined total.');
  const expectedCost = sources.claudeCode.totals.totalCost == null ? null : sources.codex.totals.totalCost + sources.claudeCode.totals.totalCost;
  if (payload.totals.totalCost !== expectedCost) throw new Error('Source costs do not match the combined estimate.');
  if (sources.codex.totals.totalCost !== sources.codex.totals.totalTokens / 1e6 * sources.codex.pricing.usdPerMillionTokens) throw new Error('Invalid Codex cost estimate.');
  const expectedDays = new Map();
  for (const source of Object.values(sources)) {
    const seen = new Set();
    for (const day of source.daily) {
      if (seen.has(day.date) || !Number.isSafeInteger(day.totalTokens) || day.totalTokens < 0) throw new Error('Invalid source daily usage.');
      seen.add(day.date);
      expectedDays.set(day.date, (expectedDays.get(day.date) || 0) + day.totalTokens);
    }
  }
  if (payload.daily.length !== expectedDays.size || payload.daily.some((day, index) =>
    day.totalTokens !== expectedDays.get(day.date) || (index && payload.daily[index - 1].date >= day.date))) throw new Error('Combined daily usage does not match its sources.');
  if (payload.daily.reduce((sum, day) => sum + day.totalTokens, 0) !== payload.dailyCoverage.totalTokens) throw new Error('Incorrect daily coverage.');
  return payload;
}

export async function readCombinedUsage(pricing) {
  // A single private snapshot can feed both repositories during one publication.
  if (process.env.TOKEN_USAGE_SNAPSHOT) {
    const snapshot = validateCombinedPayload(JSON.parse(await readFile(process.env.TOKEN_USAGE_SNAPSHOT, 'utf8')));
    if (Math.abs(Date.now() - Date.parse(snapshot.generatedAt)) > 3600000) throw new Error('Combined usage snapshot is over an hour old; refresh it first.');
    return snapshot;
  }
  const codex = buildAccountPayload(await readAccountUsage(), pricing);
  const claudeCode = await readClaudeUsage();
  return buildCombinedPayload(codex, claudeCode);
}
