import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// /openapi.yaml is served from public/; docs/openapi.yaml is the copy everyone edits.
test('public/openapi.yaml is an exact copy of docs/openapi.yaml', () => {
  const source = readFileSync(new URL('../docs/openapi.yaml', import.meta.url), 'utf8');
  const served = readFileSync(new URL('../public/openapi.yaml', import.meta.url), 'utf8');
  assert.equal(served, source, 'run: copy docs/openapi.yaml public/openapi.yaml');
});

test('the API docs page links the spec and documents every public route and parameter', () => {
  const page = readFileSync(new URL('../public/docs/index.html', import.meta.url), 'utf8');
  for (const route of ['/api/v1/news', '/rss.xml', '/feed.json', '/api/v1/sources', '/health', '/openapi.yaml']) {
    assert.ok(page.includes(`<code>${route}</code>`), `docs page lists ${route}`);
  }
  for (const word of ['category', 'sourceType', 'limit', 'offset', 'kind', 'linkType', 'If-None-Match', 'storage_unavailable']) {
    assert.ok(page.includes(word), `docs page mentions ${word}`);
  }
  assert.ok(!/<script|style="/i.test(page), 'no inline script or style (CSP)');
});
