// Live smoke check: fetches every registered source once with the Worker's user agent,
// runs the real pipeline, and prints what each parser produced. Needs network access.
// Usage: npm run smoke            (all sources)
//        npm run smoke -- nta-notices upsc-recruitment-rss
import { sources } from '../src/sources.js';
import { runIngestion } from '../src/ingest/index.js';

const only = process.argv.slice(2);
const timings = new Map();
const instrumented = sources.map((source) => ({
  ...source,
  parse(body, ctx) {
    const started = performance.now();
    try {
      return source.parse(body, ctx);
    } finally {
      timings.set(source.id, { parseMs: performance.now() - started, bytes: body.length });
    }
  },
}));

const unknown = only.filter((id) => !sources.some((source) => source.id === id));
if (unknown.length) {
  console.error(`Unknown source id(s): ${unknown.join(', ')}`);
  process.exit(2);
}

const snapshot = await runIngestion({
  sources: instrumented,
  onlySourceIds: only.length ? only : null,
  timeoutMs: 15000,
  log: () => {},
});

const rows = sources
  .filter((source) => !only.length || only.includes(source.id))
  .map((source) => {
    const state = snapshot.sources[source.id] ?? {};
    const timing = timings.get(source.id);
    const newest = (state.items ?? [])[0];
    return {
      id: source.id,
      type: source.type,
      ok: state.ok === true,
      http: state.httpStatus ?? '-',
      error: state.error ?? '',
      items: state.itemCount ?? 0,
      kb: timing ? (timing.bytes / 1024).toFixed(0) : '-',
      parseMs: timing ? timing.parseMs.toFixed(2) : '-',
      fetchMs: state.durationMs ?? '-',
      newest: newest ? `${newest.publishedAt?.slice(0, 10) ?? 'no date'} ${newest.title.slice(0, 60)}` : '',
    };
  });

console.table(rows);
const official = snapshot.items.filter((item) => item.sourceType === 'official').length;
console.log(`Merged items: ${snapshot.items.length} (${official} official, ${snapshot.items.length - official} discovery).`);
console.log(`Items reported by more than one source: ${snapshot.items.filter((item) => item.provenance.length > 1).length}.`);
process.exit(rows.some((row) => !row.ok) ? 1 : 0);
