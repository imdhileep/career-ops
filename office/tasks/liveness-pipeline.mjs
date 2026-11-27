#!/usr/bin/env node
/**
 * liveness-pipeline.mjs — feeds the pending URLs in data/pipeline.md
 * to check-liveness.mjs. Used by the AI Office "Link Checker" agent.
 */
import { readFileSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PIPELINE = path.join(ROOT, 'data', 'pipeline.md');

if (!existsSync(PIPELINE)) {
  console.log('NEEDS_YOU: data/pipeline.md not found — run a scan first');
  process.exit(1);
}

const urls = [...new Set(
  readFileSync(PIPELINE, 'utf8')
    .split('\n')
    .filter(l => /^\s*-\s*\[ \]/.test(l))
    .map(l => (l.match(/https?:\/\/[^\s|)]+/) || [])[0])
    .filter(Boolean),
)];

if (urls.length === 0) {
  console.log('SUMMARY: No pending links to check');
  process.exit(0);
}

const dir = mkdtempSync(path.join(tmpdir(), 'office-liveness-'));
const file = path.join(dir, 'urls.txt');
writeFileSync(file, urls.join('\n') + '\n');
const res = spawnSync(process.execPath, [path.join(ROOT, 'check-liveness.mjs'), '--file', file], {
  cwd: ROOT,
  stdio: 'inherit',
});
rmSync(dir, { recursive: true, force: true });
process.exit(res.status ?? 1);
