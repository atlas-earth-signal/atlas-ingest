# Data sources: redistribution terms and load etiquette

[English](data-sources.en.md) | [日本語](data-sources.md)

The MIT licence covers this code only. External data stays under each
provider's terms, and running a public ATLAS instance redistributes
whatever it serves (unauthenticated console, public APIs, SSE, flash
images, notifications). This document records the per-source review
behind the default-on / opt-in split. It is a good-faith summary of
the providers' published terms as checked on **2026-12-12**, not
legal advice; re-check before relying on it, and when in doubt ask
the provider.

Classification: **redistributable** / **attribution-required** /
**restricted** (no redistribution licence, prior permission, or
reuse limits) / **unconfirmed** (could not verify; never treated as
allowed). Restricted and unconfirmed sources are **opt-in**: they are
not fetched until named explicitly in `ATLAS_SOURCES`, and even
then they stay off the public surface (internal) until also named
in `ATLAS_PUBLIC_SOURCES` — see
[source-coverage.en.md](source-coverage.en.md). Enabling or publishing a
source does not grant any rights in its data.

## Source table

| Source | Default | Classification | Basis (checked 2026-12-12) |
|---|---|---|---|
| p2p | on | attribution-required | P2P地震情報 permits commercial/non-commercial secondary use incl. EEW (warning) via its JSON API; keep JMA attribution. https://www.p2pquake.net/secondary_use/ |
| wolfx-ws / wolfx-http | on | restricted for EEW data redistribution | Wolfx terms allow display/notification use, but redistributing `jma_eew` as a data source for third parties needs the operator's prior explicit permission. Public instances that re-serve EEW as data must obtain it; display/notification-only use does not. https://wolfx.jp/en/legal/terms |
| jma | on | attribution-required | JMA website content is PDL 1.0 unless otherwise marked: credit + note edits. https://www.jma.go.jp/jma/kishou/info/coment.html |
| jma-xml | on | attribution-required (feed + detail XML) | Public Atom feeds and the detail XML documents they link to, as website content (PDL 1.0). Detail fetches are capped per poll, concurrency-limited, and cached by immutable telegram URL (see Load etiquette). Telegram distribution via the Meteorological Service Support Center / resellers follows that contract instead; EEW telegrams are not covered by PDL 1.0 alone. |
| kawabou | on | attribution-required; collection etiquette | MLIT 川の防災情報 content may be copied/redistributed commercially with credit (government standard terms 2.0 / CC BY 4.0-compatible). Periodic automated collection is discouraged in favour of the official data distribution; keep the shipped interval/sharding and consider the official feed for serious use. Dam snapshots ride in the same river-system files — no extra requests. https://www.river.go.jp/kawabou/kwb_apend/html/caution.html |
| wbgt | on | attribution-required | Environment Ministry site is PDL 1.0, but the WBGT electronic information service is excluded from PDL 1.0; its terms require stating that the information comes from the ministry site, including when transcribed. ATLAS carries that attribution. https://www.wbgt.env.go.jp/tos.php |
| evac-portal | **opt-in** | restricted / unconfirmed | Prefecture websites generally forbid unlicensed copying/reuse (Saitama: approval system; Kanagawa: prior inquiry for secondary use). Open-data catalogues are CC BY 4.0 / PDL 1.0, but whether the real-time evacuation portal data is published as open data could not be confirmed, and no portal-specific terms were found. Do not assume the open-data licence covers portal scraping. |
| evac-yahoo | **opt-in** | restricted | Yahoo!天気・災害 grants no redistribution licence. |
| dmdss | on, credential-gated (waits without key) | restricted (contract) | dmdata.jp is a paid service; secondary use of JMA telegrams is allowed **except EEW**. Your API key is yours — never commit or share it. https://dmdata.jp/ |
| usgs | on | redistributable | USGS-authored data is U.S. public domain; credit requested (`Credit: U.S. Geological Survey`, carried in the catalogue). https://www.usgs.gov/information-policies-and-instructions/copyrights-and-credits |
| emsc | on | attribution-required | EMSC SeismicPortal datasets are CC BY 4.0 with credit (carried in the catalogue). Mirroring the database as a whole needs prior written permission. https://www.seismicportal.eu/terms.html |
| bmkg | **opt-in** | restricted | BMKG's general terms limit use to personal/non-commercial and require official written permission for republishing, third-party app integration, and commercial use; the open-data page's attribution-only reading conflicts and could not be reconciled. https://ppid.bmkg.go.id/ketentuan-penggunaan |
| cwa | on, credential-gated (waits without key) | attribution-required | Taiwan CWA open data is under the Open Government Data License (OGDL): redistribution and relicensing allowed with the required attribution statement (carried in the catalogue); omitting it voids the licence. https://opendata.cwa.gov.tw/about/rules |
| power-outage | **opt-in** | restricted | All 10 transmission/distribution operators' terms prohibit use beyond private use without prior consent (some app terms ban all secondary use; Kyushu also bans mechanical scraping). No open-data licence was found for any operator. |
| telecom-outage | **opt-in** | restricted | None of NTT Docomo, SoftBank, or Rakuten Mobile grants a redistribution licence for outage notices; site terms reserve copyright and restrict copying/public transmission and data collection. Events carry status facts + links only. |
| tide | on | attribution-required | JMA website content, PDL 1.0 (numeric data is not copyrightable; keep credit anyway). |
| jma-nowcast | on | attribution-required | JMA website content, PDL 1.0. The same data via distribution services follows that contract. |
| jma-risk | on | attribution-required | JMA website content, PDL 1.0. Same caveat as jma-nowcast. |
| soramame | **opt-in** | restricted | Environment Ministry そらまめくん data rights: no redistribution licence confirmed. |
| ptwc | on | redistributable | NWS/PTWC products are public domain unless marked otherwise; do not claim endorsement or present modified material as official. https://www.tsunami.gov/ |
| xroad | **opt-in** (observation only) | restricted / unconfirmed for redistribution | JARTIC xROAD traffic API requires source attribution and non-endorsement wording; whether third-party redistribution is allowed is unclear between the API terms and the JARTIC site terms. ATLAS generates **no events** from xroad (fetch/format validation only), so nothing is redistributed; keep it that way until clarified. It is the ninth default-off route: the eight redistribution-restricted routes above/below plus xroad, which stays off because it produces no events and its terms are unconfirmed. Like the other opt-in routes it is internal-only by default. |
| fdma | on | attribution-required | FDMA website content is PDL 1.0 unless otherwise marked. Report PDFs are fetched politely (recent reports only, per-poll cap, in-process cache). https://www.fdma.go.jp/about/others/post3.html |
| mlit-road | **opt-in** | restricted / unconfirmed | NEXCO East ドラぷら terms forbid copying to other sites and commercial use (its RSS is notices, not a data licence). The MLIT road-information system's own redistribution terms could not be confirmed (the ministry's PDL 1.0 site policy was not shown to cover this system/third-party data). https://www.driveplaza.com/site_info/usage.html |
| gdacs | on | attribution-required | GDACS API documentation states the data are free and asks users to acknowledge the source as "Global Disaster Alert and Coordination System, GDACS" (carried in the catalogue); the RSS channel likewise marks the feed public domain. The terms of use add that alerts are automatic, unreviewed estimates, are provided "as is", and must not substitute official alerts — ATLAS carries that disclaimer in the event body and coverage note. https://www.gdacs.org/documents/2025/GDACS_Terms_of_use_Mar_25.pdf |
| nowphas | **opt-in** | attribution-required; collection etiquette | MLIT Ports and Harbours Bureau NOWPHAS terms allow copying, public transmission, translation/adaptation, and commercial use with source credit (government standard terms 2.0 / CC BY 4.0-compatible; note edits). The same page asks users to refrain from periodic automated collection because the site assumes browser viewing, and warns of access control for heavy access — so despite the licence, enabling it is an operator decision: opt-in, internal by default, 20-minute interval, two files per poll. https://nowphas.mlit.go.jp/sp/info/ |
| hko | on | attribution-required | Hong Kong Observatory open data via DATA.GOV.HK: reproduction/distribution (commercial or not) is allowed provided the source is identified and the intellectual property rights of the Government and related organisations are acknowledged (carried in the catalogue). https://data.weather.gov.hk/weatherAPI/doc/HKO_Open_Data_API_Documentation.pdf |
| dummy | internal only | — | Test fixture; hidden from public DTOs. |

Notes:

- **EEW is special.** The public surface therefore defaults to
  `ATLAS_PUBLIC_EEW=summary` (display fields only, no magnitude /
  coordinates / body); `full` re-serves EEW as data and needs the
  relevant relay permissions, `off` hides it. See
  [source-coverage.en.md](source-coverage.en.md). JMA early-warning telegrams reach ATLAS via
  relays (P2P, Wolfx, dmdata), each with different redistribution
  conditions (table above). Also, Japan's Meteorological Service Act
  (arts. 17/23) restricts who may issue forecasts/warnings: ATLAS
  must always present EEW as JMA-issued estimates, never as its own
  warning. The flash-image EEW note and attribution exist for this.
- **Attribution is implemented, not optional.** Catalogue attribution
  flows into the console, notifications, digests, bot embeds, and
  flash images. Do not strip it; for CC BY / PDL / OGDL sources it is
  a licence condition.
- **Unconfirmed means opt-in or no redistribution**, never "probably
  fine". If a provider clarifies terms, update this table and the
  `OPT_IN_SOURCE_IDS` list together.

## Runtime master datasets (compat API)

The a2s-compatible surface (server package docs) fetches two master
datasets at runtime instead of shipping data in the repository.
Terms as checked on **2026-12-12**:

| Dataset | Source | Classification | Basis |
|---|---|---|---|
| amedas | JMA AMeDAS station table (`amedastable.json`) | attribution-required | JMA website content under PDL 1.0 unless otherwise marked; numeric data / simple tables are not copyrightable, credit kept anyway. Fetched at most daily, last good copy kept on failure. https://www.jma.go.jp/jma/kishou/info/coment.html |
| forecast-compare (JMA column) | JMA prefectural forecasts (`bosai/forecast`) | attribution-required | Same PDL 1.0 basis as the `jma` source. 47 office files per refresh, concurrency-capped, 30-minute cycle. |
| forecast-compare (model columns) | Open-Meteo forecast API (ECMWF IFS / GFS / JMA MSM-GSM via Open-Meteo) | attribution-required; non-commercial free tier | Open-Meteo data is CC BY 4.0 with attribution to Open-Meteo and the model providers; the free API tier is for non-commercial use with fair-use limits (about 10,000 calls/day). ATLAS chunks locations (12 per request, sequential with pauses, one model per request) and caches 30 minutes, so a refresh is 12 requests. Commercial deployments must use a paid Open-Meteo plan or self-host. https://open-meteo.com/en/terms |

Static master datasets are operator-supplied files; their licences
are the operator's responsibility and nothing is bundled.

## Load etiquette (polling)

Defaults are deliberately conservative; many public instances must not
hammer a provider into blocking everyone.

- Per-source poll intervals as shipped: 30s (p2p, wolfx-http),
  60s (usgs, emsc, bmkg, cwa), 120s (jma-xml, four feeds per poll
  plus at most 80 new detail XML documents, concurrency 4, cached
  by telegram URL so steady state fetches only changed telegrams),
  300s (evac-portal,
  evac-yahoo, tide tiles jma-nowcast/jma-risk, ptwc), 600s (jma,
  kawabou sharded 1/5 per poll, wbgt, power-outage, tide, xroad,
  mlit-road, telecom-outage (three carriers), gdacs, hko), 1200s
  (nowphas, two files), 3600s (soramame, fdma index plus at most
  24 recent (90-day) report PDFs, cached per version). WS sources
  (wolfx-ws, dmdss) hold one connection with backoff.
- The scheduler adds jitter, exponential backoff on failure, and a
  circuit breaker (5 consecutive failures → 15 min open). Requests
  carry an identifying `User-Agent`.
- Do not shorten intervals, remove jitter/backoff, or run many
  instances against the same provider from one network. Respect
  provider rate limits (e.g. P2P's) and HTTP 429/`Retry-After`
  behaviour; a 403/429 from a provider is a stop signal for that
  source, not something to route around.
- Map tiles are fetched by the browser directly from the provider
  for the visible area only — never bulk-download, prefetch, or
  proxy them (see the server package's self-hosted-tiles doc for
  offline use with licensed data).
