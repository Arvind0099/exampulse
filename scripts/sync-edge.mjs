// Copies the ingestion code (src/sources.js, src/adapters/, src/ingest/) into
// supabase/functions/_shared/exam-news/, which is what the `ingest` Edge Function imports. The
// Supabase CLI bundles only files under supabase/functions, so the function cannot import src/
// directly. Run `npm run edge:sync` after changing that code and before
// `supabase functions deploy`; test/edge-sync.test.js fails while the copy is out of date.
//
//   node scripts/sync-edge.mjs           write the copy
//   node scripts/sync-edge.mjs --check   only report differences (exit 1 if any)
import { readdirSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(root, 'src');
const DEST = join(root, 'supabase', 'functions', '_shared', 'exam-news');

function listJs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return listJs(path);
    return entry.name.endsWith('.js') ? [path] : [];
  });
}

const sourceFiles = () => [join(SRC, 'sources.js'), ...listJs(join(SRC, 'adapters')), ...listJs(join(SRC, 'ingest'))];

// Returns human-readable problems; empty when the copy matches src/ exactly.
export function edgeSyncProblems() {
  const problems = [];
  const expected = new Set();
  for (const file of sourceFiles()) {
    const rel = relative(SRC, file);
    expected.add(rel);
    const copy = join(DEST, rel);
    if (!existsSync(copy)) problems.push(`missing ${rel}`);
    else if (readFileSync(copy, 'utf8') !== readFileSync(file, 'utf8')) problems.push(`outdated ${rel}`);
  }
  for (const file of listJs(DEST)) {
    const rel = relative(DEST, file);
    if (!expected.has(rel)) problems.push(`extra ${rel}`);
  }
  return problems;
}

export function syncEdge() {
  rmSync(DEST, { recursive: true, force: true });
  for (const file of sourceFiles()) {
    const copy = join(DEST, relative(SRC, file));
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(copy, readFileSync(file, 'utf8'));
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes('--check')) {
    const problems = edgeSyncProblems();
    console.log(problems.length ? problems.join('\n') : 'Edge Function copy is up to date.');
    process.exit(problems.length ? 1 : 0);
  }
  syncEdge();
  console.log(`Copied ${sourceFiles().length} files to ${relative(root, DEST)}.`);
}
