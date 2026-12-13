'use strict';
const $ = (selector) => document.querySelector(selector);
const list = $('#news-list');
const updates = $('#updates');
const filters = [...document.querySelectorAll('.filter')];
const kindFilters = [...document.querySelectorAll('.kind-filter')];
const KIND_LABELS = { recruitment: 'Recruitment', 'admit-card': 'Admit card', result: 'Result', 'answer-key': 'Answer key', 'exam-date': 'Exam date', syllabus: 'Syllabus' };
const search = $('#search');
const officialOnly = $('#official-only');
const more = $('#load-more');
const refreshButton = $('#refresh');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const PAGE = 12;
const API_PAGE = 100;
const MAX_LOADED = 1000;
const POLL_MS = 5 * 60000;
// Used when the API does not send meta.staleAfterSeconds: twice its default 600 s cache TTL.
const DEFAULT_STALE_AFTER_MS = 20 * 60000;
const NEW_FOR_MS = 86400000;
const state = {
  items: [], itemsIngestedAt: null, meta: null, sources: null, sourcesMeta: null, total: 0,
  official: { items: [], total: 0 },
  category: '', kind: '', query: '', officialOnly: false, visible: PAGE, loadedOnce: false, failure: null,
  receivedAt: 0, lastPollAt: 0,
};

const IST = 'Asia/Kolkata';
const dateFormat = new Intl.DateTimeFormat('en-GB', { timeZone: IST, day: 'numeric', month: 'short', year: 'numeric' });
const timeFormat = new Intl.DateTimeFormat('en-GB', { timeZone: IST, hour: 'numeric', minute: '2-digit', hour12: true });
const dayKeyFormat = new Intl.DateTimeFormat('en-CA', { timeZone: IST, year: 'numeric', month: '2-digit', day: '2-digit' });
const CATEGORY_LABELS = { ssc: 'SSC', rrb: 'Railway', banking: 'Banking', other: 'Other exams' };
const STATE_LABELS = { loading: 'Checking', live: 'Live', partial: 'Partial', stale: 'Stale', unavailable: 'Unavailable' };
const UNAVAILABLE_TEXT = {
  upstream: 'Sources are unavailable: none responded and no saved results exist yet. Please try again in a few minutes.',
  storage: 'Saved results are temporarily unavailable. Please try again shortly.',
  server: 'The ExamPulse service returned an error. Please try again shortly.',
  network: 'The ExamPulse service could not be reached. Check your connection and try again.',
};

const validDate = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value));
const safeHref = (value) => { try { const url = new URL(value, location.href); return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null; } catch { return null; } };
const hostOf = (value) => { try { return new URL(value).hostname.replace(/^www\./, ''); } catch { return ''; } };
const dayNumber = (date) => Date.parse(`${dayKeyFormat.format(date)}T00:00:00Z`) / 86400000;
const itemKey = (item) => item.id || item.url;
const newsUrl = (offset = 0, official = false) => `/api/v1/news?limit=${API_PAGE}${official ? '&sourceType=official' : ''}${offset ? `&offset=${offset}` : ''}`;
const lastSuccessOf = (meta) => meta && (meta.lastSuccessfulIngestAt || meta.ingestedAt);
const staleAfterMs = (meta) => (Number.isInteger(meta?.staleAfterSeconds) && meta.staleAfterSeconds > 0 ? meta.staleAfterSeconds * 1000 : DEFAULT_STALE_AFTER_MS);
const isNew = (iso) => validDate(iso) && Date.now() - Date.parse(iso) < NEW_FOR_MS;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function externalLink(href, text, className) {
  const link = el('a', className, text);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.append(el('span', 'visually-hidden', ' (opens in new tab)'));
  return link;
}

function formatClock(iso) {
  const date = new Date(iso);
  const sameDay = dayNumber(date) === dayNumber(new Date());
  return `${sameDay ? '' : `${dateFormat.format(date)}, `}${timeFormat.format(date)} IST`;
}

function ageText(ms) {
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} hr ago`;
  return `${Math.floor(hours / 24)} days ago`;
}
const relativeAge = (iso) => ageText(Date.now() - Date.parse(iso));

function relativeDay(iso) {
  const days = dayNumber(new Date()) - dayNumber(new Date(iso));
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days > 1 && days < 7) return `${days} days ago`;
  return '';
}
const dayLabel = (iso) => { const relative = relativeDay(iso); return relative ? ` · ${relative}` : ''; };

// Time-dependent text (ages, day labels, 'New' chips) is updated in place by the minute tick, so nothing has to be
// rebuilt just because time passed, even while the ingest and therefore the list stay unchanged.
function ageNode(iso) {
  const node = el('span', 'age', relativeAge(iso));
  node.dataset.iso = iso;
  return node;
}

function updateAges() {
  const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
  document.querySelectorAll('.age[data-iso]').forEach((node) => setText(node, relativeAge(node.dataset.iso)));
  document.querySelectorAll('.day-label[data-iso]').forEach((node) => setText(node, dayLabel(node.dataset.iso)));
  document.querySelectorAll('.chip-new[data-seen]').forEach((chip) => { if (!isNew(chip.dataset.seen)) chip.remove(); });
}

function publishedNode(item) {
  if (!validDate(item.publishedAt)) return el('time', '', 'Date not shown by source');
  const date = new Date(item.publishedAt);
  const absolute = item.publishedPrecision === 'date' ? dateFormat.format(date) : `${dateFormat.format(date)}, ${timeFormat.format(date)} IST`;
  const time = el('time', '', absolute);
  time.dateTime = item.publishedAt;
  const day = el('span', 'day-label', dayLabel(item.publishedAt));
  day.dataset.iso = item.publishedAt;
  time.append(day);
  return time;
}

function errorText(code) {
  if (!code) return 'is not responding';
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `returned HTTP ${http[1]}`;
  return {
    timeout: 'timed out', network: 'could not be reached', too_large: 'returned a page that was too large',
    layout_changed: 'changed its page layout, so the parser needs an update', parse_error: 'returned content that could not be read',
    not_attempted: 'has not been checked yet',
  }[code] || `reported an error (${code})`;
}

function sourceStatusList() {
  if (state.sources) return state.sources.map((source) => ({ ...source, ...(source.status || statusFromMeta(source.id) || {}), name: source.name || source.id, id: source.id, type: source.type || source.status?.type }));
  return (state.meta?.sourceStatus || []).map((status) => ({ ...status, name: status.name || status.id }));
}
const statusFromMeta = (id) => (state.meta?.sourceStatus || []).find((status) => status.id === id);

// Age of the newest successful ingest right now. servedAt plus local elapsed time avoids trusting the client clock.
function dataAgeMs(meta) {
  const lastSuccess = lastSuccessOf(meta);
  if (!validDate(lastSuccess)) return null;
  if (validDate(meta.servedAt) && state.receivedAt) return Date.parse(meta.servedAt) - Date.parse(lastSuccess) + (Date.now() - state.receivedAt);
  return Date.now() - Date.parse(lastSuccess);
}

function overallState() {
  if (state.failure && !state.items.length) return 'unavailable';
  const meta = state.meta;
  if (!meta) return state.failure ? 'unavailable' : 'loading';
  // meta.stale is the server's verdict when it answered; the data keeps ageing while this page stays open or asleep.
  const age = dataAgeMs(meta);
  if (meta.stale === true || (age !== null && age > staleAfterMs(meta)) || state.failure) return 'stale';
  const partial = typeof meta.partial === 'boolean' ? meta.partial : (meta.sourceStatus || []).some((status) => !status.ok);
  return partial ? 'partial' : 'live';
}

function renderFreshness() {
  const status = overallState();
  const lastSuccess = lastSuccessOf(state.meta);
  // The same age the status is based on, so a wrong client clock cannot make the two disagree.
  const updated = validDate(lastSuccess) ? `${formatClock(lastSuccess)} · ${ageText(dataAgeMs(state.meta))}`
    : status === 'loading' ? 'Checking…' : status === 'unavailable' ? 'No successful update yet' : 'Not reported';
  $('#header-status').dataset.state = status;
  $('#stats-freshness').dataset.state = status;
  $('#status-label').textContent = STATE_LABELS[status];
  $('#header-updated').textContent = validDate(lastSuccess) ? `Updated ${updated}` : updated;
  $('#last-update').textContent = updated;
}

// #notice is a live region: it uses absolute times only, so its text changes (and is announced) only when the status does.
function renderNotice() {
  const notice = $('#notice');
  const status = overallState();
  const statuses = sourceStatusList();
  const failing = statuses.filter((source) => source.ok === false);
  const healthy = statuses.some((source) => source.ok === true);
  const lastSuccess = lastSuccessOf(state.meta);
  const since = validDate(lastSuccess) ? ` from ${formatClock(lastSuccess)}` : '';
  const describe = (source) => {
    const saved = source.stale && validDate(source.lastSuccessAt) ? ` (showing its items from ${formatClock(source.lastSuccessAt)})` : ' (no items shown)';
    return `${source.name} ${errorText(source.error)}${saved}`;
  };
  let tone = 'info';
  let text = 'Provisional results. Official items link to the issuing body; discovery items are unverified. Confirm dates and eligibility before you act.';
  if (status === 'unavailable') {
    tone = 'error';
    text = UNAVAILABLE_TEXT[state.failure] || UNAVAILABLE_TEXT.network;
  } else if (status === 'stale') {
    tone = 'warning';
    const reason = state.failure ? 'The latest refresh failed.'
      : state.meta.stale === true ? 'Sources are not refreshing.' : 'No newer update has been received yet.';
    text = `Stale data: showing saved results${since}. ${reason} Confirm notices on official sites.`;
  } else if (status === 'partial') {
    tone = 'warning';
    if (failing.length && !healthy) text = `No source responded at the last check: ${failing.map(describe).join('; ')}. Showing saved items${since}. Confirm notices on official sites.`;
    else if (failing.length) text = `Partial results: ${failing.map(describe).join('; ')}. Other sources are current. Confirm notices on official sites.`;
    else text = 'Partial results: some sources did not respond. Confirm notices on official sites.';
  }
  notice.dataset.tone = tone;
  if (notice.textContent !== text) notice.textContent = text;
}

function renderStats() {
  const statuses = sourceStatusList();
  const count = (type) => {
    const group = statuses.filter((source) => (source.type || 'discovery') === type);
    return group.length ? `${group.filter((source) => source.ok).length}/${group.length}` : '—';
  };
  $('#total-count').textContent = state.loadedOnce ? String(state.total) : '—';
  $('#official-count').textContent = statuses.length ? count('official') : '—';
  $('#discovery-count').textContent = statuses.length ? count('discovery') : '—';
}

const filtersActive = () => Boolean(state.category || state.kind || state.query || state.officialOnly);

// 'pdf' is a pseudo-kind: items whose link is a PDF file.
const kindMatches = (item) => !state.kind || (state.kind === 'pdf' ? item.linkType === 'pdf' : item.kind === state.kind);

// "Official sources only" reads its own list, fetched with sourceType=official: the busy aggregator
// feeds can fill every loaded page of the combined list, which would hide official notices.
const pool = () => (state.officialOnly ? state.official : state);

function matchingItems() {
  const query = state.query.toLowerCase();
  return pool().items.filter((item) => (!state.category || item.category === state.category)
    && (!state.officialOnly || item.sourceType === 'official')
    && kindMatches(item)
    && (!query || `${item.title} ${item.exam || ''} ${item.source || ''}`.toLowerCase().includes(query)));
}

function newsCard(item) {
  const card = el('article', 'news-card');
  card.dataset.id = itemKey(item);
  const official = item.sourceType === 'official';
  const href = safeHref(item.url);
  card.append(el('span', 'news-category', CATEGORY_LABELS[item.category] || item.category || 'Other'));

  const main = el('div', 'news-main');
  const heading = el('h3');
  heading.append(href ? externalLink(href, item.title) : el('span', '', item.title));
  const meta = el('div', 'news-meta');
  const host = hostOf(item.officialSite);
  meta.append(el('span', `badge ${official ? 'badge-official' : 'badge-discovery'}`, official ? `Official · ${host || 'issuing body'}` : 'Discovery · unverified'));
  if (KIND_LABELS[item.kind]) meta.append(el('span', `chip chip-kind kind-${item.kind}`, KIND_LABELS[item.kind]));
  if (item.exam) meta.append(el('span', 'chip', item.exam));
  if (isNew(item.firstSeenAt)) {
    const chip = el('span', 'chip chip-new', 'New · seen ');
    chip.dataset.seen = item.firstSeenAt;
    chip.append(ageNode(item.firstSeenAt));
    meta.append(chip);
  }
  meta.append(publishedNode(item));
  if (item.source) meta.append(el('span', 'news-source', item.source));
  const others = Array.isArray(item.provenance) ? new Set(item.provenance.map((entry) => entry.sourceId)).size - 1 : 0;
  if (others > 0) meta.append(el('span', '', `+${others} other source${others > 1 ? 's' : ''}`));
  if (href && item.linkType === 'pdf') {
    const pdf = externalLink(href, official ? 'Official PDF' : 'PDF', 'pdf-link');
    pdf.setAttribute('aria-label', `${official ? 'Official PDF' : 'PDF, unverified'}: ${item.title}`);
    meta.append(pdf);
  }
  main.append(heading, meta);
  card.append(main);

  if (href) {
    const arrow = el('a', 'news-link', '↗');
    arrow.href = href;
    arrow.target = '_blank';
    arrow.rel = 'noopener noreferrer';
    arrow.tabIndex = -1;
    arrow.setAttribute('aria-hidden', 'true');
    card.append(arrow);
  }
  return card;
}

function animateCards(cards) {
  if (!cards.length || !window.gsap || reducedMotion.matches) return;
  window.gsap.from(cards, { opacity: 0, y: 12, duration: 0.35, stagger: 0.025, clearProps: 'opacity,transform' });
}

// Filters and search run over the loaded pages only, so a filtered count must not read as a total.
function countText(shown, matching, unloaded) {
  const plural = matching === 1 ? '' : 's';
  const noun = filtersActive() ? `matching${unloaded ? ' loaded' : ''} update${plural}` : `update${plural}`;
  return `Showing ${shown} of ${matching} ${noun}${unloaded ? ` (${unloaded} older not loaded yet)` : ''}`;
}

function emptyText(unloaded) {
  if (!state.items.length) return state.failure ? 'Updates could not load. Please try again shortly.' : 'No updates are available yet.';
  // Older pages may hold matches, so an empty filtered list only speaks for what is loaded.
  if (unloaded > 0 && pool().items.length < MAX_LOADED) return 'No loaded updates match these filters. Load more to check older updates.';
  if (unloaded > 0) return 'No loaded updates match these filters.';
  return 'No updates match these filters.';
}

function renderList({ animateFrom = null, keepFocus = false } = {}) {
  const focusedId = keepFocus ? document.activeElement?.closest?.('.news-card')?.dataset.id : null;
  const matching = matchingItems();
  const unloaded = Math.max(0, (pool().total || 0) - pool().items.length);
  const fragment = document.createDocumentFragment();
  if (!matching.length) fragment.append(el('p', 'empty', emptyText(unloaded)));
  const cards = matching.slice(0, state.visible).map(newsCard);
  fragment.append(...cards);
  list.replaceChildren(fragment);
  list.removeAttribute('aria-busy');

  const shown = Math.min(state.visible, matching.length);
  $('#result-count').textContent = matching.length || state.items.length ? countText(shown, matching.length, unloaded) : '';
  more.hidden = !(matching.length > state.visible || (unloaded > 0 && pool().items.length < MAX_LOADED));

  if (animateFrom !== null) animateCards(cards.slice(animateFrom));
  if (focusedId) {
    // If the focused notice left the list, keep focus in the updates section instead of dropping it to <body>.
    const target = list.querySelector(`.news-card[data-id="${CSS.escape(focusedId)}"] h3 a`) || updates;
    target.focus({ preventScroll: true });
  }
}

function delayText(lag) {
  if (!lag || !lag.precision) return '—';
  const n = lag.sampleSize || 0;
  if (n < 5) return `collecting data (n=${n})`;
  const days = (value) => value <= 0 ? 'same day' : `${value} day${value === 1 ? '' : 's'}`;
  const minutes = (value) => {
    const total = Math.round(value);
    if (total < 60) return `${total} min`;
    if (total >= 1440) return days(Math.round(total / 1440));
    const rest = total % 60;
    return `${Math.floor(total / 60)} hr${rest ? ` ${rest} min` : ''}`;
  };
  if (lag.precision === 'datetime') return `median ${minutes(lag.p50Minutes)} · p95 ${minutes(lag.p95Minutes)} (n=${n})`;
  if (lag.precision === 'date') return `median ${days(lag.p50Days)} · p95 ${days(lag.p95Days)} (n=${n})`;
  return '—';
}

function cell(label, content, className) {
  const td = el('td', className);
  td.setAttribute('role', 'cell');
  const labelNode = el('span', 'cell-label', label);
  labelNode.setAttribute('aria-hidden', 'true');
  td.append(labelNode);
  if (content instanceof Node) td.append(content); else td.append(document.createTextNode(content));
  return td;
}

function sourceRow(source) {
  const row = el('tr');
  row.setAttribute('role', 'row');
  row.dataset.sourceId = source.id;
  const site = safeHref(source.officialSite);
  const name = el('span', 'source-name');
  name.append(site ? externalLink(site, source.name) : el('span', '', source.name));
  if (source.category) name.append(el('span', 'source-category', CATEGORY_LABELS[source.category] || source.category));
  const checked = (source.ok !== undefined || source.error) && source.error !== 'not_attempted';
  const statusClass = !checked ? 'unknown' : source.ok ? 'ok' : source.stale ? 'stale' : 'failing';
  const statusText = !checked ? 'Not checked yet' : source.ok ? 'OK' : `${source.stale ? 'Stale' : 'Failing'}: ${errorText(source.error)}`;
  const statusNode = el('span', `status-pill status-${statusClass}`);
  statusNode.append(el('span', 'status-dot', ''), document.createTextNode(statusText));
  statusNode.firstChild.setAttribute('aria-hidden', 'true');
  let lastSuccess = '—';
  if (validDate(source.lastSuccessAt)) {
    lastSuccess = el('span', '', `${formatClock(source.lastSuccessAt)} (`);
    lastSuccess.append(ageNode(source.lastSuccessAt), ')');
  }
  const type = source.type === 'official' ? 'Official' : source.type === 'discovery' ? 'Discovery (unverified)' : '—';
  row.append(
    cell('Source', name, 'cell-source'),
    cell('Type', type),
    cell('Status', statusNode),
    cell('Last success', lastSuccess),
    cell('Items', Number.isFinite(source.itemCount) ? String(source.itemCount) : '—'),
    cell('Typical delay', delayText(source.lag)),
  );
  return row;
}

function renderLagNote() {
  const text = typeof state.sourcesMeta?.lagNote === 'string' ? state.sourcesMeta.lagNote : '';
  const body = $('#lag-note-text');
  if (body.textContent !== text) body.textContent = text;
  $('#lag-note').hidden = !text;
}

let sourceRowsKey = null;
function renderSources() {
  renderLagNote();
  const rows = $('#source-rows');
  const statuses = sourceStatusList();
  const key = JSON.stringify([dayNumber(new Date()), Boolean(state.failure || state.meta),
    statuses.map((s) => [s.id, s.name, s.category, s.type, s.officialSite, s.ok, s.stale, s.error, s.itemCount, s.lastSuccessAt, s.lag])]);
  // Rebuilding the rows moves keyboard focus and the screen-reader cursor, so it happens only when the data changes.
  if (key === sourceRowsKey) return;
  sourceRowsKey = key;
  const focusedRow = document.activeElement?.closest?.('tr');
  const focusedId = focusedRow && rows.contains(focusedRow) ? focusedRow.dataset.sourceId : null;
  if (!statuses.length) {
    const row = el('tr');
    row.setAttribute('role', 'row');
    const td = el('td', '', state.failure || state.meta ? 'Source status is not available right now.' : 'Loading source status…');
    td.setAttribute('role', 'cell');
    td.colSpan = 6;
    row.append(td);
    rows.replaceChildren(row);
    return;
  }
  rows.replaceChildren(...statuses.map(sourceRow));
  if (focusedId) rows.querySelector(`tr[data-source-id="${CSS.escape(focusedId)}"] a`)?.focus({ preventScroll: true });
}

function renderAll({ listChanged = true, ...listOptions } = {}) {
  renderFreshness();
  renderNotice();
  renderStats();
  if (listChanged) renderList(listOptions);
  renderSources();
}

async function getJson(url, { fresh = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(url, { cache: fresh ? 'no-cache' : 'default', signal: controller.signal });
    const body = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

function failureKind(result) {
  if (result.status !== 'fulfilled') return 'network';
  const code = result.value.body?.error;
  if (code === 'upstream_unavailable') return 'upstream';
  if (code === 'storage_unavailable') return 'storage';
  return 'server';
}

// Re-fetches the pages after the first one so a silent refresh keeps what "Load more" loaded.
// Returns null unless every page loads and comes from the same ingest as the first page.
async function reloadPages(firstPage, meta) {
  if (firstPage.length < API_PAGE) return firstPage;
  const target = Math.min(state.items.length, Number(meta.total) || Infinity, MAX_LOADED);
  const offsets = [];
  for (let offset = API_PAGE; offset < target; offset += API_PAGE) offsets.push(offset);
  const pages = await Promise.all(offsets.map((offset) => getJson(newsUrl(offset), { fresh: true }).catch(() => null)));
  const items = [...firstPage];
  const seen = new Set(items.map(itemKey));
  for (const page of pages) {
    if (!page?.ok || !Array.isArray(page.body?.data) || page.body.meta?.ingestedAt !== meta.ingestedAt) return null;
    for (const item of page.body.data) {
      if (seen.has(itemKey(item))) continue;
      seen.add(itemKey(item));
      items.push(item);
    }
  }
  return items;
}

async function doRefresh({ fresh = false, silent = false }) {
  state.lastPollAt = Date.now();
  refreshButton.disabled = true;
  if (!silent) list.setAttribute('aria-busy', 'true');
  try {
    const [news, sources, official] = await Promise.allSettled([
      getJson(newsUrl(), { fresh }), getJson('/api/v1/sources', { fresh }), getJson(newsUrl(0, true), { fresh }),
    ]);
    if (official.status === 'fulfilled' && official.value.ok && Array.isArray(official.value.body?.data)) {
      const { data } = official.value.body;
      const known = new Set(data.map(itemKey));
      const kept = state.official.items.filter((item) => !known.has(itemKey(item)));
      state.official = { items: [...data, ...kept].slice(0, Math.max(data.length, state.official.items.length)), total: Number(official.value.body.meta?.total) || data.length };
    }
    const firstLoad = !state.loadedOnce;
    let listChanged = !silent;
    if (news.status === 'fulfilled' && news.value.ok && Array.isArray(news.value.body?.data)) {
      const { data } = news.value.body;
      const meta = news.value.body.meta || {};
      // A 304 revalidation hands back the cached body, so only a new servedAt restarts the local age clock.
      if (!state.receivedAt || meta.servedAt !== state.meta?.servedAt) state.receivedAt = Date.now();
      const unchanged = silent && state.loadedOnce && meta.ingestedAt != null && meta.ingestedAt === state.itemsIngestedAt;
      state.meta = meta;
      state.failure = null;
      if (!unchanged) {
        const items = silent && state.items.length > data.length ? await reloadPages(data, meta) : data;
        if (items) {
          state.items = items;
          state.itemsIngestedAt = meta.ingestedAt ?? null;
          listChanged = true;
        } else {
          // A later page failed or came from another ingest. Show the new first page over the loaded list anyway,
          // and keep itemsIngestedAt so the next poll retries the full reload.
          const fresh = new Set(data.map(itemKey));
          const merged = [...data, ...state.items.filter((item) => !fresh.has(itemKey(item)))].slice(0, state.items.length);
          if (JSON.stringify(merged) !== JSON.stringify(state.items)) {
            state.items = merged;
            listChanged = true;
          }
        }
        state.total = Number(meta.total) || state.items.length;
      }
      state.loadedOnce = true;
      if (!silent) state.visible = PAGE;
    } else {
      const body = news.status === 'fulfilled' ? news.value.body : null;
      state.failure = failureKind(news);
      if (!state.items.length && Array.isArray(body?.sources)) state.meta = { sourceStatus: body.sources };
    }
    if (sources.status === 'fulfilled' && sources.value.ok && Array.isArray(sources.value.body?.sources)) {
      state.sources = sources.value.body.sources;
      state.sourcesMeta = sources.value.body.meta || null;
    }
    renderAll({ listChanged: listChanged || !state.items.length, animateFrom: firstLoad && state.loadedOnce ? 0 : null, keepFocus: silent });
  } finally {
    refreshButton.disabled = false;
  }
}

// Refreshes and "Load more" both replace or extend state.items, so they run one at a time.
let queue = Promise.resolve();
let pendingRefreshes = 0;
function serial(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

function refresh(options = {}) {
  if (options.silent && pendingRefreshes) return queue;
  pendingRefreshes += 1;
  return serial(() => doRefresh(options)).finally(() => { pendingRefreshes -= 1; });
}

async function loadMore() {
  const matchingCount = matchingItems().length;
  const target = pool();
  if (matchingCount <= state.visible && target.items.length < target.total && target.items.length < MAX_LOADED) {
    more.disabled = true;
    const page = await getJson(newsUrl(target.items.length, state.officialOnly)).catch(() => null);
    more.disabled = false;
    if (!page?.ok || !Array.isArray(page.body?.data)) {
      $('#result-count').textContent = 'Could not load more updates. Try again.';
      return;
    }
    const known = new Set(target.items.map(itemKey));
    target.items.push(...page.body.data.filter((item) => !known.has(itemKey(item))));
    if (!page.body.data.length) target.total = target.items.length;
  }
  const previous = state.visible;
  state.visible += PAGE;
  renderList({ animateFrom: previous });
  const cards = list.querySelectorAll('.news-card');
  const next = cards[previous]?.querySelector('h3 a');
  if (next) next.focus();
  // No new card and no button left to press again: move focus somewhere visible instead of leaving it on a hidden button.
  else if (more.hidden) (cards[cards.length - 1]?.querySelector('h3 a') || updates).focus();
}

let searchTimer;
search.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { state.query = search.value.trim(); state.visible = PAGE; renderList(); }, 120);
});
officialOnly.addEventListener('change', () => { state.officialOnly = officialOnly.checked; state.visible = PAGE; renderList(); });
filters.forEach((button) => button.addEventListener('click', () => {
  state.category = button.dataset.category;
  state.visible = PAGE;
  filters.forEach((filter) => { const active = filter === button; filter.classList.toggle('active', active); filter.setAttribute('aria-pressed', String(active)); });
  renderList();
}));
kindFilters.forEach((button) => button.addEventListener('click', () => {
  state.kind = button.dataset.kind;
  state.visible = PAGE;
  kindFilters.forEach((filter) => { const active = filter === button; filter.classList.toggle('active', active); filter.setAttribute('aria-pressed', String(active)); });
  renderList();
}));
more.addEventListener('click', () => serial(loadMore));
refreshButton.addEventListener('click', () => refresh({ fresh: true }));

function tick() {
  if (!state.meta) return;
  renderFreshness();
  renderNotice();
  renderSources();
  updateAges();
}
setInterval(tick, 60000);
setInterval(() => { if (document.visibilityState === 'visible') refresh({ silent: true }); }, POLL_MS);
// Hidden tabs and sleeping devices skip or delay timers, so catch up as soon as the page is visible again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  tick();
  if (Date.now() - state.lastPollAt > 60000) refresh({ silent: true });
});

function decorativeMotion() {
  if (!window.gsap || reducedMotion.matches) return;
  // Finite and under five seconds, so the decoration needs no pause control (WCAG 2.2.2).
  const tweens = [
    window.gsap.to('.ring-two', { rotation: 45, duration: 4, ease: 'power1.out' }),
    window.gsap.to('.orbit-label', { y: -6, duration: 1.2, yoyo: true, repeat: 1, ease: 'sine.inOut', stagger: 0.5 }),
  ];
  const stop = (event) => {
    if (!event.matches) return;
    tweens.forEach((tween) => tween.kill());
    window.gsap.set('.ring-two, .orbit-label', { clearProps: 'transform' });
    reducedMotion.removeEventListener?.('change', stop);
  };
  reducedMotion.addEventListener?.('change', stop);
}
const gsapScript = document.querySelector('script[src*="gsap"]');
if (window.gsap) decorativeMotion(); else gsapScript?.addEventListener('load', decorativeMotion, { once: true });

refresh();
