// Source registry. Order matters: when several sources report the same notice, the first
// official source listed here becomes the primary one. Discovery feeds stay last.
import { sources as ssc } from './adapters/ssc.js';
import { sources as rrb } from './adapters/rrb.js';
import { sources as ibps } from './adapters/ibps.js';
import { sources as sbi } from './adapters/sbi.js';
import { sources as upsc } from './adapters/upsc.js';
import { sources as nta } from './adapters/nta.js';
import { sources as ntaPortals } from './adapters/nta-portals.js';
import { sources as teaching } from './adapters/teaching.js';
import { sources as psc } from './adapters/psc.js';
import { sources as discovery } from './adapters/discovery.js';
import { sources as aggregators } from './adapters/aggregators.js';

// Parser version per adapter module. Bump an entry whenever that adapter's parsing or source
// metadata changes: the ingester sends stored ETag/Last-Modified validators only while the
// version matches, so a 304 can never keep serving items built by the old code.
export const ADAPTER_VERSIONS = { ssc: '1', rrb: '2', ibps: '2', sbi: '2', upsc: '1', nta: '2', discovery: '1', aggregators: '1', 'nta-portals': '1', teaching: '1', psc: '1' };

const versioned = (list, family) => list.map((source) => ({ ...source, version: source.version ?? ADAPTER_VERSIONS[family] }));

export const sources = [
  ...versioned(ssc, 'ssc'),
  ...versioned(rrb, 'rrb'),
  ...versioned(ibps, 'ibps'),
  ...versioned(sbi, 'sbi'),
  ...versioned(upsc, 'upsc'),
  ...versioned(nta, 'nta'),
  ...versioned(ntaPortals, 'nta-portals'),
  ...versioned(teaching, 'teaching'),
  ...versioned(psc, 'psc'),
  ...versioned(discovery, 'discovery'),
  ...versioned(aggregators, 'aggregators'),
];

// Sources with `disabled` (a reason string) are never polled or listed. DISCOVERY_FEEDS=off drops
// the Google News discovery feeds (see docs/sources/inventory.md for
// why an owner may want that: robots.txt, item age, CPU cost). Default: on.
export function activeSources(env = {}) {
  return sources.filter((source) => !source.disabled && (env?.DISCOVERY_FEEDS !== 'off' || source.type !== 'discovery'));
}

const CATEGORIES = new Set(['ssc', 'rrb', 'banking', 'other']);
const TYPES = new Set(['official', 'discovery']);
const FORMATS = new Set(['html', 'rss', 'json']);

// Returns a list of problems; an empty list means the registry is usable.
export function validateRegistry(list = sources) {
  const problems = [];
  const ids = new Set();
  for (const source of list) {
    const label = source?.id ?? '(missing id)';
    if (!/^[a-z0-9-]+$/.test(source?.id ?? '')) problems.push(`${label}: id must be kebab-case`);
    if (ids.has(source.id)) problems.push(`${label}: duplicate id`);
    ids.add(source.id);
    if (!source.name) problems.push(`${label}: missing name`);
    if (!CATEGORIES.has(source.category)) problems.push(`${label}: invalid category`);
    if (!TYPES.has(source.type)) problems.push(`${label}: invalid type`);
    if (!FORMATS.has(source.format)) problems.push(`${label}: invalid format`);
    if (typeof source.parse !== 'function') problems.push(`${label}: parse must be a function`);
    if (source.verified !== false) problems.push(`${label}: verified must be false until human review`);
    if (typeof source.version !== 'string' || !source.version) problems.push(`${label}: version must be a non-empty string`);
    if (source.disabled !== undefined && (typeof source.disabled !== 'string' || !source.disabled)) problems.push(`${label}: disabled must be a reason string`);
    if (!Number.isInteger(source.pollMinutes) || source.pollMinutes < 5 || source.pollMinutes % 5 !== 0) {
      problems.push(`${label}: pollMinutes must be a multiple of 5`);
    }
    for (const field of ['url', 'officialSite']) {
      try {
        if (new URL(source[field]).protocol !== 'https:' && new URL(source[field]).protocol !== 'http:') throw new Error();
      } catch {
        problems.push(`${label}: invalid ${field}`);
      }
    }
  }
  return problems;
}
