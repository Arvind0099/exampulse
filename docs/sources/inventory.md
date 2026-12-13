# Official exam source inventory (NTA, UPSC, IBPS, SBI, discovery)

> **Status: UNVERIFIED — pending human review before use in production.**
> Every source below is registered with `verified: false`. Do not mark a source verified, or drop the discovery label, until a person has compared the parser output with the issuing body's site over several days and confirmed coverage.

SSC and RRB: see ssc-rrb.md

## How the evidence was collected

- Capture date: 2026-12-12. Each page was fetched with a plain GET, `curl.exe -sS -L -A "ExamNewsWorker/0.2 (+exam notice aggregator)"`, because the Worker cannot run page JavaScript. What a browser shows after scripts run was not used as evidence for parser design.
- No browser User-Agent was spoofed, no bot challenge was bypassed, and no private or undocumented API was called.
- Fixtures in `test/fixtures/` are the captured markup trimmed to 3–6 items. Line 1 of each fixture names the URL and the capture date.
- Parse times are the warm average of 50 runs on the full captured page (Node 20.14, Windows laptop). The first call in a fresh process is listed separately because it includes JIT warm-up.

## Summary

| Source id | Type | Format | URL | Live HTTP (2026-12-12) | Items on full page | Parse ms (warm / first) |
|---|---|---|---|---|---|---|
| `nta-notices` | official | html | https://nta.ac.in/ | 200 | 50 (cap; 875 on page) | 1.6 / 6.0 |
| `ibps-crp-updates` | official | html | https://www.ibps.in/index.php/crp-updates/ | 200; 1 connect timeout and 1 TLS handshake failure in about 6 requests | 23 | 0.4 / 1.6 |
| `ibps-ongoing-recruitments` | official | html | https://www.ibps.in/ | 200 | 8 | 0.2 / 1.5 |
| `sbi-careers` | official | html | https://sbi.bank.in/web/careers/current-openings | 200 (301 from sbi.co.in) | 50 (cap; 94 openings) | 2.2 / 5.4 |
| `upsc-advertisements` | official | rss | https://www.upsc.gov.in/rss-feed/ | **403** for the Worker UA (Akamai) | 2 (diagnostic capture) | 0.04 / 1.1 |
| `ssc-google-news` | discovery | rss | Google News search RSS | 200 | 30 (cap; 100 in feed) | 2.3 / 3.1 |
| `rrb-google-news` | discovery | rss | Google News search RSS | 200 | not measured | — |
| `banking-google-news` | discovery | rss | Google News search RSS | 200 | not measured | — |

## NTA — `nta-notices`

- **URL:** https://nta.ac.in/ (home page, "Latest @ NTA" list). Format: server-rendered HTML, 735 KB decoded, about 55–85 KB gzip on the wire.
- **Why not nta.gov.in:** the plain-GET HTML of https://nta.gov.in/notices contains only 12 notices ending at 18 Sep 2026, and their titles have no links. The current notices are inserted by client-side code, so a Worker would see stale data. https://nta.gov.in/robots.txt returns the HTML app shell, not a robots file.
- **robots.txt:** https://nta.ac.in/robots.txt returns 404, so there are no stated restrictions.
- **Cadence and terms:** several notices a day on busy days. The response sends `Cache-Control: public, max-age=22–94` and `Last-Modified`. No feed terms are published. Poll every 5 minutes.
- **Parser:** `parseNtaLatest` in `src/adapters/nta.js`.
  - Anchor: `class="latestPart"`, up to `</marquee>`. Each item is a `<content>` title followed by `<a href="/Download/Notice/Notice_YYYYMMDDHHmmss.pdf">`.
  - The file-name stamp is read as **IST** with precision `datetime`. Evidence: ten stamps matched the IST dates that nta.gov.in lists. Uploads at 20:37 and 23:00 would fall on the next day if the stamp were UTC.
  - Links without a stamp (for example `NTA_Corrigendum…pdf`) get `publishedAt: null`.
- **Fixture:** `nta-ac-home.html`. Sample: "Release of Admit Card for Joint CSIR-UGC NET December 2026 Examination", `Notice_20261211184016.pdf`, 2026-12-11T13:10:16Z.
- **Status and risks:** works with a plain GET.
  - nta.ac.in is the older site. NTA may stop updating it in favour of nta.gov.in, so watch for the newest item ageing.
  - Titles carry no exam code, so `exam` is null.
  - The page is large: 735 KB decoded.

## IBPS — `ibps-crp-updates`

- **URL:** https://www.ibps.in/index.php/crp-updates/ (keep the trailing slash). WordPress/Elementor, server-rendered, 112 KB.
- **robots.txt:** https://www.ibps.in/robots.txt returns 404 (an HTML page), so there are no stated restrictions.
- **Cadence:** about one to three updates a week; the 23 listed items run from 04 Nov 2024 to 12 Dec 2026. Poll every 10 minutes.
- **Parser:** `parseIbpsCrpUpdates`.
  - Each item is `<a href><div class="detail-section">…detail-first-heading (date)…detail-second-heading (title)`. The header row `detail-section-header` is skipped.
  - Dates such as "12 Dec 26" use a two-digit year and are handled by the local `parseIbpsDate` → 00:00 IST, precision `date`.
  - `exam` is taken from codes such as `CRP-SPL-XVI`.
- **Fixture:** `ibps-crp-updates.html`. Sample: 12 Dec 26, "Interview Call Letter for CRP-SPL-XVI" → ibpsreg.ibps.in login page.
- **Risks:**
  - Many links go to candidate login portals (`ibpsreg.ibps.in/...login.php?appid=…`), not stable PDFs.
  - The TLS and connect failures noted above.
  - Date-only precision.

## IBPS — `ibps-ongoing-recruitments`

- **URL:** https://www.ibps.in/ — the "Other Ongoing Recruitments" carousel, `div#appl_list`, 8 cards. These are IBPS-run portals for RBI, SBI, IPPB, RCF, DPA and others.
- **Cadence:** changes when a portal opens. Poll every 30 minutes.
- **Parser:** `parseIbpsOngoing`.
  - Title is "ORG: post". `exam` is the organisation and `noticeType` is "Ongoing recruitment".
  - `publishedAt` is the "Registration From" date (00:00 IST, precision `date`), used only when it is not after the fetch time. **This date is a proxy, not a publication time.**
- **Fixture:** `ibps-home-ongoing.html`. Sample: "RCF: Recruitment of Various Posts", registration from 05-Dec-2026.
- **Risks:**
  - Carousel cards are not notices.
  - The home page's "Recent updates" list duplicates CRP updates and is not parsed.

## SBI — `sbi-careers`

- **URL:** https://sbi.bank.in/web/careers/current-openings (https://sbi.co.in/web/careers/current-openings answers 301 to it). Liferay, server-rendered, gzip (58 KB on the wire, 371 KB decoded).
- **robots.txt:** https://sbi.bank.in/robots.txt disallows only `/*com_liferay_portal_search_web`, so careers pages are allowed. It lists a sitemap.
- **Cadence and terms:** several advertisements a month. The response sends `Cache-Control: max-age=3600`, so poll every 30 minutes.
- **Parser:** `parseSbiOpenings`.
  - Each opening is an accordion with `data-articleid="CRPD/SCO/2026-27/33"`, used as `exam`, and a `<p>` headline.
  - URL: the English "DOWNLOAD ADVERTISEMENT" PDF. If the block holds a document uploaded more than a day after the advertisement (interview schedule, result), the URL is that newest document instead, with its link text appended to the title.
  - `publishedAt` comes from Liferay's `?t=<epoch ms>` on that document link (upload or modification time, precision `datetime`).
  - `t` is removed from the stored URL so that a re-upload is not treated as a new notice. The bare URL served the same PDF (HTTP 206) on 2026-12-12.
  - HTML comments are removed first, because the page holds commented-out links.
- **Fixture:** `sbi-current-openings.html` (openings 1, 2 and 8). Sample: CRPD/SCO/2026-27/33, 2026-12-10T09:48:10Z.
- **Risks:**
  - `t` is a document modification time, so a corrected re-upload moves `publishedAt` later. For example, Hindi copies re-uploaded on 2 Dec sit alongside English copies from 20 Nov.
  - The list is ordered by SBI, not by date.
  - The cap of 50 drops the oldest of the 94 openings.

## UPSC — `upsc-advertisements`

- **URL:** https://www.upsc.gov.in/rss-feed/ (RSS 2.0, recruitment advertisements only).
- **Live status: blocked.** With the Worker User-Agent, Akamai returned **HTTP 403 "Access Denied"** for the feed, the home page and robots.txt. A single diagnostic GET with curl's own default User-Agent returned 200, and that copy is the fixture. No other variations were tried, and the Worker does not work around the block.
- **robots.txt:** could not be read (403).
- **Feed quirks handled by `parseUpscRss`:**
  - Every `<title>` is "Union Public Service Commission"; the notice name comes from `<guid>` or `<description>`.
  - Each real item is followed by a ghost item with no link and a 1970 date; these are dropped.
  - `pubDate` is labelled `+0000`, but its wall-clock time is unconfirmed, so only the written date is kept (00:00 IST, precision `date`).
- **Fixture:** `upsc-rss.xml`. Sample: "Advertisement No. 15 - 2026", `AdvtNo-15-2026-Engl-111226.pdf`, 11 Dec 2026.
- **Risks:**
  - The source will report `http_403` until UPSC allows the Worker's User-Agent or IP.
  - The feed covers only advertisements, not exam notices or results. The "What's New" page was not checked because of the block.

## Google News discovery — `ssc-google-news`, `rrb-google-news`, `banking-google-news`

- **URLs:** `https://news.google.com/rss/search?q=<query>&hl=en-IN&gl=IN&ceid=IN:en` with these queries:
  - `site:ssc.gov.in notice recruitment exam`
  - `site:rrb.indianrailways.gov.in OR site:rrbcdg.gov.in recruitment exam notice`
  - `site:ibps.in OR site:sbi.co.in careers recruitment exam`
- **robots.txt — policy risk:** https://news.google.com/robots.txt has `User-agent: *` / `Disallow: /`, and its `Allow` lines (`/$`, `/home`, `/topics/`, `/publications/`, `/stories/` and others) do not include `/rss/`. **Fetching these feeds is disallowed by robots.txt for a generic crawler.** An owner must decide whether to keep them.
- **Quality:** results are ordered by relevance. In the SSC sample the newest of 100 items was 3 days old and the median about a year old. Links are news.google.com redirect URLs, and the titles are page titles, for example "Page 1 of 39 - SSC". `parseRss` sorts newest first before capping at 30.
- **Parser:** the generic `parseRss` in `src/adapters/rss.js`.
  - Handles RSS 2.0, RSS 1.0 and Atom.
  - A date that names a zone is a `datetime`; a date without one keeps only its calendar date as 00:00 IST.
  - Dates before 2000 become null.
- **Fixture:** `google-news-ssc.xml`, 3 of 100 items.
- **Status:** unverified discovery only. Keep the labels; the coordinator decides on pruning.

## Open questions for owners

1. UPSC: ask UPSC to allow the Worker, or accept that the source stays at `http_403`. Bypassing Akamai is not an option.
2. Google News: robots.txt disallows `/rss/`. Should discovery stay, and on what terms?
3. NTA: calling the nta.gov.in client-side notices endpoint would need explicit approval. It was not called.
4. Should SBI's `t` stamp, IBPS's registration date and NTA's file-name stamp count as publication time for delay measurement? The proxies are documented above.
