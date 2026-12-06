// Syntax-check every authored JS/MJS source with `node --check` (parse only,
// no execution). Used by `npm run build` in the offline Docker image.

import { spawnSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['src', 'scripts', 'test'];
const files = [];

function walk(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (name.endsWith('.mjs') || name.endsWith('.js')) files.push(p);
  }
}
for (const d of dirs) walk(join(root, d));

let failed = 0;
for (const f of files) {
  const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    console.error(`SYNTAX FAIL ${relative(root, f)}\n${r.stderr}`);
  }
}
if (failed) {
  console.error(`\n${failed} file(s) failed syntax check`);
  process.exit(1);
}
console.log(`syntax OK: ${files.length} files`);
