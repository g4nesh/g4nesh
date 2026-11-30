# Token usage operator notes

This profile displays “my token usage, across all of my devices.” It combines
Codex account totals across devices with available Claude Code records from this
Mac. The portfolio handbook is the full source of truth for publication policy:
https://github.com/g4nesh/portfolio/blob/main/README.md#token-usage-automation

Keep `claude-code-usage.mjs`, `combined-token-usage.mjs`, and
`verify-combined-usage.mjs` identical to the portfolio copies. Preserve the
account-wide Codex adapter; never add local Codex logs. Claude reads saved JSONL
records, including subagents, and deduplicates request/message pairs. Count input,
output, cache writes and reads once; nested thinking/cache breakdowns are subsets.

Use one private ledger for both publishers via `CLAUDE_USAGE_LEDGER`. On the
current operator Mac it lives under the portfolio source mirror's ignored
`.agent/claude-usage-ledger.json`. Never commit that ledger or raw logs. Invalid
logs or conflicting requests must abort publication, retaining the public data.

Generate one combined snapshot, then pass `TOKEN_USAGE_SNAPSHOT` to both
updaters with `--no-commit`. Snapshots older than an hour are rejected. Only
aggregates are published. Preserve existing JSON/SVG paths and README markers.
Update the README generator, not just its generated output.

The cost is an API token equivalent, not subscription spend. Codex uses the
historical blended rate; Claude uses dated official model/cache prices. Unknown
pricing leaves the estimate unavailable without discarding its tokens. Retain
short coverage notes and do not imply Claude records cover unconnected devices.

Run `node scripts/verify-combined-usage.mjs`, existing counter checks, and the
Docker build before release. The daily publisher remains at 18:00 Phoenix,
refreshing both counters each day and using explicitly automated extra checkpoints.
