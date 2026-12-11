#!/usr/bin/env node
/**
 * Claude Code hook (stub): add the usage of the turn that just finished to .git/ai-usage.json,
 * which prepare-commit-msg turns into commit trailers.
 *
 * Register it as a Stop hook in the coding repo's .claude/settings.json:
 *   { "hooks": { "Stop": [ { "hooks": [ { "type": "command", "command": "node /path/to/record-usage.js" } ] } ] } }
 *
 * Claude Code passes the hook a JSON object on stdin that includes `transcript_path`.
 *
 * TODO (before the demo):
 *  1. Check the current Claude Code hooks docs for the Stop hook's stdin fields and the
 *     transcript format, then sum input/output tokens and count assistant turns since the
 *     last run (store the last processed line number in .git/ai-usage.json).
 *  2. Turn tokens into cost with a per-model price table, or read cost directly if the
 *     transcript or OpenTelemetry export provides it.
 *  For a seeded demo, you can write .git/ai-usage.json by hand instead.
 */
const fs = require('node:fs');
const path = require('node:path');
const { execSync } = require('node:child_process');

const readStdin = () => fs.readFileSync(0, 'utf8');

const main = () => {
  const input = JSON.parse(readStdin() || '{}');
  const gitDir = execSync('git rev-parse --git-dir', { cwd: input.cwd || process.cwd() }).toString().trim();
  const usageFile = path.resolve(input.cwd || process.cwd(), gitDir, 'ai-usage.json');

  const current = fs.existsSync(usageFile)
    ? JSON.parse(fs.readFileSync(usageFile, 'utf8'))
    : { model: null, tokens: 0, cost: 0, turns: 0 };

  // TODO: replace with real numbers parsed from input.transcript_path (see above).
  const turn = { model: null, tokens: 0, cost: 0, turns: 1 };

  fs.writeFileSync(
    usageFile,
    JSON.stringify({
      model: turn.model || current.model,
      tokens: current.tokens + turn.tokens,
      cost: current.cost + turn.cost,
      turns: current.turns + turn.turns,
    })
  );
};

try {
  main();
} catch (error) {
  // Never block the coding session because usage tracking failed.
  console.error(`record-usage: ${error.message}`);
}
