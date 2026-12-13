# Official source evidence: SSC and Railway Recruitment Boards

> **Status: UNVERIFIED — pending human review before use in production.**
> Every source below is registered with `verified: false`. Do not mark a source verified until a person has compared the parser output with the issuing body's site over several days and confirmed coverage.

## How the evidence was collected

- Capture date: 2026-12-12. Each page was fetched with a plain GET: `curl.exe -sS -L -A "ExamNewsWorker/0.2 (+exam notice aggregator)"`. The Worker cannot run page JavaScript, so what a browser shows after scripts run was not used to design parsers. A browser was used only to read SSC's regional office list, which is rendered by script.
- No browser User-Agent was spoofed, no bot challenge or WAF was bypassed, and no keyed or private API was called. The `ssc.gov.in/api/...` endpoints were not called because they need a key embedded in the site's JavaScript.
- Fixtures in `test/fixtures/` are captured markup trimmed to 5–9 entries, with the list containers kept. Line 1 of each fixture names the URL and the capture date.
- Parse times were measured on the full captured pages (Node 20.14, Windows laptop). "Warm" is the average of 20 runs. "First" is a single call in a fresh process, which includes JIT warm-up.

## Summary

| Source id | Type | Format | URL | Live HTTP (2026-12-12) | Items (full page) | Parse ms (warm / first) |
|---|---|---|---|---|---|---|
| `ssc-wr` | official | html | https://www.sscwr.net/ | 200 (about 2.9 s, behind Cloudflare) | 50 (cap; 66 on page) | 1.4 / 4.8 |
| `ssc-mpr` | official | html | https://www.sscmpr.gov.in/newlook/site/index.html | 200 | 50 (cap; 152 on page) | 2.5 / 4.5 |
| `rrb-prayagraj` | official | html | https://rrb.indianrailways.gov.in/prayagraj | 200 | 50 (cap; 200 entries) | 2.1 / 6.7 |
| `rrb-patna` | official | html | https://rrb.indianrailways.gov.in/patna | 200 | 50 (cap) | 2.0 / 3.2 |
| `rrb-mumbai` | official | html | https://rrb.indianrailways.gov.in/mumbai | 200 | 50 (cap) | 2.0 / 3.3 |
| `rrb-kolkata` | official | html | https://rrb.indianrailways.gov.in/kolkata | 200 | 50 (cap) | 2.0 / 3.3 |
| `rrb-chennai` | official | html | https://rrb.indianrailways.gov.in/chennai | 200 | 50 (cap) | 2.1 / 3.8 |

The SSC and RRB Google News discovery feeds are documented in `inventory.md`.

## SSC headquarters, https://ssc.gov.in/: not usable

- A plain GET returns 200 and 80 KB, an Angular app shell (`<app-root>`) with no notice text. Notices are loaded by script from `ssc.gov.in/api/...` with a key embedded in the JavaScript. This project must not use that key.
- robots.txt: 404.
- The "SSC Old Website" link is `href="https://ssc.gov.in/#"`, handled by script. A plain GET of https://ssc.nic.in/ timed out after 20 s.
- `sources` includes no headquarters entry. SSC national notices still appear when a regional board reposts them (see below).

## SSC regional offices

The regional URLs come from SSC's own page, https://ssc.gov.in/about-us/regional-network, which renders them by script. Each one was checked with one plain GET and the Worker User-Agent.

| Region (HQ) | Site listed by SSC | Result | Used |
|---|---|---|---|
| Northern (New Delhi) | www.sscnr.nic.in | DNS name does not resolve | no |
| Central (Prayagraj) | www.ssc-cr.org | 403 Cloudflare "Attention Required" challenge; not bypassed | no |
| Eastern (Kolkata) | www.sscer.org | connection timed out (20 s) | no |
| Western (Mumbai) | www.sscwr.net | 200, server-rendered list | **`ssc-wr`** |
| Southern (Chennai) | www.sscsr.gov.in | 200, but every link is `indexes/pdf_view?file=<ciphertext>&token=…`, and the ciphertext differed between two GETs seconds apart, so URLs cannot identify items | no |
| North West (Chandigarh) | www.sscnwr.org | 200, but robots.txt has `User-agent: *` / `Disallow: /` | no |
| Karnataka Kerala (Bengaluru) | www.ssckkr.kar.nic.in | 302 to ssckkr.gov.in, which timed out | no |
| North East (Guwahati) | www.sscner.org.in | TLS certificate expired | no |
| MPR (Raipur) | www.sscmpr.gov.in | 200, server-rendered list | **`ssc-mpr`** |

### SSC Western Region — `ssc-wr`

- **URL:** https://www.sscwr.net/ ("Candidates Alert" box). Format: server-rendered HTML, 185 KB. Served as `text/html; charset=UTF-8` with `Cache-Control: no-store`, so every poll downloads the full page.
- **robots.txt:** `/robots.txt` returns the home page (HTTP 200, soft 404), so there are no stated rules.
- **Cadence:** about one notice per working day (08 Dec; 04 Dec ×2; 03 Dec; 02 Dec ×2; 30, 28 and 27 Nov). Poll every 15 minutes.
- **Terms and attribution:** no terms for automated access were found on the page. Items link to the official file or page; no PDF is copied.
- **Parser:** `parseSscWr` in `src/adapters/ssc.js`.
  - Anchor: `<div id="lyr1">`, then its first `<ul>`. HTML comments are removed first, because retired notices are left commented out.
  - Each `<a class="my-link">` is one notice. The nesting is irregular (some links sit outside `<li>`), so each link owns the text up to the next link. The date is the `Posted Date : 19, Nov-2026` label after the link, stored as 00:00 IST with precision `date`.
  - The list is sorted newest first before the cap of 50, because the top five entries are pinned notices from 2024–2026.
  - `exam` is the Selection Posts phase when the title names one, for example `Selection Posts Phase-XIII/2025`. Otherwise it is null. `noticeType` is null.
- **Fixture:** `ssc-wr.html`: five visible notices and one commented-out notice.
- **Sample:** 08 Dec 2026, "Annual Departmental Typing Test (English/Hindi) and Stenographer Skill Test … Examination 2026 …", `https://www.sscwr.net/noticeboard/Annual%20DepartmentalExam-2026.pdf`.
- **Status:** works with a plain GET.
- **Risks:**
  - The site is behind Cloudflare and answered in about 2.9 s, so a challenge could appear without notice. A failure shows up as `http_403` in source status.
  - The page header says "Last Update on : 21 - September - 2023", which does not match the list. Do not use it.
  - Links include relative `.php` pages as well as PDFs.

### SSC MPR — `ssc-mpr`

- **URL:** https://www.sscmpr.gov.in/newlook/site/index.html. The root URL redirects here, so the source uses the final URL. Format: server-rendered HTML, 153 KB, UTF-8 with Hindi text. Sends `ETag` and `Last-Modified` (Fri, 04 Dec 2026 13:18:41 GMT, which matches the newest item), so conditional requests can return 304.
- **robots.txt:** 404, so there are no stated rules.
- **Cadence:** a few notices a week (04 Dec ×2, 03 Dec, 02 Dec, 01 Dec, 27 Nov, 17 Nov). Poll every 30 minutes.
- **Terms and attribution:** as for WR.
- **Parser:** `parseSscMpr`.
  - Anchor: `class="ssc-left-uls"`. Each `<li>` holds a link with a Hindi title and an English title in `div.addnew-class > span`, followed by `div.ssc-posted` ("Posted Date : 04, Dec - 2026").
  - The English title is used. If that span is empty, the whole link text is used instead.
  - Links are relative (`../downloads/noticeboard/…`) or absolute (ssc.gov.in, www.sscmpr.org).
- **Fixture:** `ssc-mpr.html`, 5 entries.
- **Sample:** 04 Dec 2026, "TENTATIVE LIST OF INELIGIBLE CANDIDATES/… Assistant Curator (Arabic Manuscript), POST CATEGORY MP13225, SELECTION POSTS/PHASE-XIII/2025 -reg", `https://www.sscmpr.gov.in/newlook/downloads/noticeboard/MP13225_Tentative_Rejection_04122026.pdf`.
- **Status:** works with a plain GET.
- **Risks:**
  - The list holds 152 entries back to Jan 2025, with no pagination.
  - Most entries are regional (Selection Posts eligibility lists). National notices appear only when the office reposts them.

### What SSC regional sources do not cover

They are not a substitute for SSC headquarters. National notices (CGL, CHSL, GD and others) reach these lists late or not at all, so SSC national coverage still depends on the `ssc-google-news` discovery feed. National notices linked to `ssc.gov.in` share their URL across WR and MPR, so the ingest merges them.

## Railway Recruitment Boards — `rrb-*`

- **Pages:** the root https://rrb.indianrailways.gov.in/ (200, 80 KB) has no notice list. It links all 21 boards as subpaths. All 21 were fetched once each, about 1 s apart, and every one returned 200 with 155–174 KB and 200 entries: ahmedabad, ajmer, bengaluru, bhopal, bhubaneswar, bilaspur, chandigarh, chennai, gorakhpur, guwahati, jammu, kolkata, malda, mumbai, muzaffarpur, patna, prayagraj, ranchi, secunderabad, siliguri, thiruvananthapuram.
- **Format:** server-rendered HTML, UTF-8, no `ETag`, `Last-Modified` or caching headers, so every poll downloads about 160 KB. Inside `section.announcement_sec` there are three tab lists: `ul#notificationsCollectData` (Pre-Examination), `ul#tenderCollectData` (Examination) and `ul#recuitmentCollectData` (Post-Examination; the id is misspelt on the site). Each entry is `<li><a href="/getdata?loc=<board>&cenum=06/2026&category=Notification"><Strong>(06/2026) &nbsp;&nbsp; </Strong>Notification <span class="pub_date">(12-12-2026)</span></a></li>`. All 63 lists were already sorted newest first. "What's New" (`ul#whatsNewCollectData`) is filled by script and is empty in the raw HTML.
- **Categories seen:**
  - Notification
  - Application (Special Notice)
  - Indicative Notice
  - Mock Test Link
  - City Intimation (Exam)
  - Exam Schedule
  - Special Notice on Examination
  - E-Call Letters
  - Document Verification
  - Objection Tracker
  - Selection List
  - Medical Examination
  - Exam Results
- **CEN numbers:** `NN/YYYY` and `RPF NN/2024`.
- **robots.txt:** **unknown.** `/robots.txt` returns the WAF's 246-byte "Request Rejected" page to a plain GET. So do `/getdata?…` (the link targets) and `/whatsnew/…`. In a browser, the `/getdata` page shows a filterable table of individual notices, loaded by script.
- **Cadence:** daily. Each board showed several entries dated 11-12-2026 and 12-12-2026. Poll every 15 minutes.
- **Terms and attribution:** none found for automated access. Items link to the board's own `/getdata` page.
- **Parser:** `parseRrbBoard` in `src/adapters/rrb.js`, shared by all boards. The factory `rrbBoardSource(slug)` builds the SourceDef for any of the 21 boards in `RRB_BOARDS`.
  - Title: `CEN 06/2026: Notification`.
  - `exam`: `CEN 06/2026`.
  - `noticeType`: the category label.
  - Date: day-month-year, stored as 00:00 IST with precision `date`.
  - The three lists are merged and sorted newest first; one item is kept per href, with its newest date; the cap is 50.
  - Spaces and parentheses in hrefs are percent-encoded by URL resolution.
- **Registered boards:** prayagraj, patna, mumbai, kolkata and chennai (`ENABLED_RRB_BOARDS`). This was a judgment call to spread coverage across the network, not a ranking by verified vacancy data.
- **Fixture:** `rrb-chandigarh.html`: three entries per list, including a same-href repeat at an older date and an exact duplicate.
- **Sample:** "CEN 06/2026: Notification", 12 Dec 2026, `https://rrb.indianrailways.gov.in/getdata?loc=prayagraj&cenum=06/2026&category=Notification`.
- **Status:** works with a plain GET.

### RRB risks (need a coordinator decision)

1. **Identity is per page, not per notice.** An href names a (board, CEN, category) page. The same href appears for different dates (06/2026 Notification on 07-10, 15-10 and 12-12-2026) and several times on one date. One item per href means:
   - a later notice under an existing href updates that item's `publishedAt` instead of creating a new item;
   - `firstSeenAt` stays at the first sighting, so measured delay is wrong for those updates;
   - RSS readers see no new `guid`.

   Fix: an optional adapter-supplied identity key in RawItem (for example `rrb|06/2026|Notification|2026-12-12`), used for the id hash.
2. **Cross-board duplication.** Of the 686 distinct (CEN, category, date) entries across the 21 boards, 101 appear on every board and 134 on at least 15. Each board also has 8–50 entries of its own. Because `loc=` differs, national notices from the five registered boards do not merge by URL, and the dashboard would show up to five copies. Options:
   - merge across `rrb-*` sources on (exam, noticeType, publishedAt date);
   - enable one board only.
3. **robots.txt cannot be read** (WAF), so the site's crawl policy is unknown. The WAF could also start rejecting the board pages. A failure shows up as an HTTP error in source status.
4. Link targets (`/getdata`) are rejected for plain GETs, so the notice behind each link has not been checked here.
