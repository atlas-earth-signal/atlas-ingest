# Source coverage: routes, kinds, and public visibility

[English](source-coverage.en.md) | [日本語](source-coverage.md)

Which routes generate which of the 34 canonical event kinds, and how
the public surface (unauthenticated console view, public APIs, SSE,
flash images, bot command replies) treats each source. Terms and
the default-on / opt-in split are in
[data-sources.en.md](data-sources.en.md); this page is the coverage and
visibility matrix.

## Public visibility policy

Every source has a default visibility. Two env lists override it
(unknown ids, or an id in both lists, are startup errors):

- `ATLAS_PUBLIC_SOURCES` — publish these sources on the public
  surface even though their default is internal.
- `ATLAS_INTERNAL_SOURCES` — hide these sources from the public
  surface even though their default is public.

Defaults: opt-in sources (restricted redistribution terms) are
**internal** — enabling one in `ATLAS_SOURCES` no longer exposes it
publicly by itself; publishing is a separate explicit decision.
All other implemented sources are **public**. The `dummy` test
source is always internal and cannot be published. Authenticated
callers (viewer role and above) always see every source and event;
delivery destinations (webhook / Discord) are operator-configured
and unaffected by this policy.

EEW (`kind=eew`) is additionally gated by `ATLAS_PUBLIC_EEW`
because EEW data redistribution is restricted on some relays even
where display/notification use is allowed (see data-sources.md):

- `summary` (default) — display fields only: synthesized title
  (緊急地震速報 + region), severity, status, times, attribution.
  Body, magnitude, depth, and coordinates are withheld, in DTOs,
  SSE, and flash images alike.
- `off` — EEW does not appear on the public surface at all.
- `full` — as stored. Only for operators who hold redistribution
  permission for every enabled EEW relay; startup and ops/status
  warn while it is set.

The default is `summary` rather than `full` because a public
instance re-serving EEW as data can exceed relay terms, and rather
than `off` because display use is permitted and EEW is core
disaster information. Operators who need full EEW in the public API
must set `ATLAS_PUBLIC_EEW=full` explicitly and confirm their
permissions.

## Route × kind matrix

● = generated, — = not generated. "Default" is fetch default
(on / opt-in / credential) × public visibility default.

| Route | Default | Kinds generated |
|---|---|---|
| p2p | on · public | quake, tsunami, eew, userquake |
| wolfx-ws | on · public | eew |
| wolfx-http | on · public | eew |
| dmdss | credential · public | quake, eew, tsunami, quake-advisory by default (`telegram.earthquake` + `eew.forecast` + `eew.warning`); with the volcano/weather/scheduled classifications contracted and listed in `ATLAS_DMDSS_CLASSIFICATIONS` also volcano, warning, sediment, flood, tornado, record-rain, linear-rain, typhoon, weather-info, forecast, outlook, marine-warning, marine-forecast, heat, tide-info. Same-telegram copies from jma-xml are incident-deduped (code + office + region + report time) |
| jma | on · public | forecast (Tokyo area only) |
| jma-xml | on · public | quake, eew, tsunami, volcano, warning, sediment, flood, tornado, record-rain, linear-rain, typhoon, weather-info, forecast (nationwide, per prefecture), outlook, marine-warning, marine-forecast, quake-advisory, tide-info |
| kawabou | on · public | river (per-station snapshot), dam (per-dam snapshot) |
| wbgt | on · public | heat |
| evac-portal | opt-in · internal | evacuation (6 prefectures) |
| evac-yahoo | opt-in · internal | evacuation (remaining prefectures) |
| usgs | on · public | quake |
| emsc | on · public | quake |
| bmkg | opt-in · internal | quake |
| cwa | credential · public | quake |
| power-outage | opt-in · internal | power-outage (10 operators) |
| telecom-outage | opt-in · internal | telecom-outage (docomo / softbank / rakuten) |
| tide | on · public | tide |
| jma-nowcast | on · public | lightning |
| jma-risk | on · public | sediment, flood (tile snapshots), hazard-risk (per-prefecture active set) |
| soramame | opt-in · internal | air-quality (PM2.5 threshold stations) |
| ptwc | on · public | tsunami |
| xroad | opt-in · internal | — (observation only, generates no events) |
| fdma | on · public | fdma-report (headline/link; damage table structured when validated) |
| mlit-road | opt-in · internal | road-closure |
| gdacs | on · public | global-alert |
| nowphas | opt-in · internal | wave (significant wave height/period/direction) |
| hko | on · public | quake (Hong Kong felt-earthquake report) |
| dummy | — · internal | — (test fixture) |

Kinds with no generating route yet: `traffic-anomaly` only. It
remains defined so stored data and clients can rely on the
vocabulary; see "Not covered" below.

Notes on jma-xml: classification is by telegram title across the
four public Atom feeds (eqvol / extra / regular / other), with
duplicate telegram variants suppressed (e.g. only the VPWW53
aggregate warning becomes an event; the R06 time-series VPWP50 and
aggregate VPWS50 re-statements of the same warnings are suppressed
too). Set-type kinds (warning,
forecast, outlook, marine-*, weather-info, sediment, flood) keep a
stable identity per telegram code + area, so re-issues update the
same event and an all-clear headline resolves it. The Atom feeds are
history windows, not active sets: each set-type series is collapsed
to its latest telegram before ingest, so re-polling never replays
older telegrams (which would flip resolved/active every poll), and a
re-issue with unchanged content produces no transition and does not
advance `updatedAt`. Weekly
forecasts (VPFW50) and prefecture overviews (VPFG50) are
`forecast` (category weekly/overview); `outlook` is early
warning / early weather / seasonal / two-week only — matching
the a2s category vocabulary, so the per-area latest counts agree
with compat-API clients. Detail XML is
fetched politely (per-poll cap, kind round-robin, immutable-URL
cache) for body-less kinds (forecast/outlook/marine/weather
outlook) and structured facts (warning phenomena, volcano level
and coordinate); only a structured summary is stored.

## Active-set closure （有効集合の解除・失効）

Some routes publish the **current set** of active items as a list.
For those, an item absent from a successfully read list has ended:
it moves to `resolved` (the phenomenon ended) or `expired` (a
snapshot was superseded) and the transition flows through normal
delivery judgement as `recovered` / `expired` (dry-run recorded
like any other). Which routes have this semantics is declared per
source in the catalogue (`activeSet` in
`src/sources.ts`); it is never inferred.

| Route | Kinds | Closure | Scope unit for partial reads |
|---|---|---|---|
| evac-portal | evacuation | resolved | prefecture (6) |
| evac-yahoo | evacuation | resolved | prefecture (41) |
| power-outage | power-outage | resolved | operator × prefecture |
| telecom-outage | telecom-outage | resolved | carrier (3; only carriers read close) |
| mlit-road | road-closure | resolved | MLIT region (10); NEXCO RSS items never close by absence |
| kawabou | river, dam | resolved | river system; each poll reads 1/5 (shard rotation) |
| jma-risk | hazard-risk | resolved | single nationwide frame (tile sediment/flood expire via expiresAt) |
| wbgt | heat | resolved | single validated CSV; off-season empty = no-data |
| soramame | air-quality | resolved | single nationwide CSV |
| jma | forecast | expired | single fetch (Tokyo) |

Safety rules (absence must never be misread as all-clear):

- A failed fetch or parse closes nothing; the source is recorded
  ill-health, exactly as before.
- Partial reads close only inside the scopes actually read
  (events carry `metadata.scopeKey`; the adapter reports the
  scopes it parsed). A prefecture/operator/region that failed
  never closes its items.
- A truncated read (adapter hit a list cap) closes nothing.
- Sudden shrinkage — under half of the previous poll's item count
  when that count was ≥20 — holds closure for one poll. A genuine
  mass recovery closes on the next consistent poll; a format
  change gets a poll to recover.
- Mass closure (>20 in one poll) delivers as one digest, never as
  a burst of immediate recovery notices.
- `ATLAS_ACTIVE_SET_CLOSURE=off` disables closure entirely.

Identity is stable per item for these routes (city, municipality,
station, area, road section): volatile values such as household
counts, alert levels, and observation times are content, not
identity, so changes arrive as `updated`, not as a new event plus
a stranded old one. On the first poll after upgrading to stable
identities, pre-upgrade rows absent from the list close as
recovered/expired (aggregated when mass); that is the intended
backlog cleanup.

Routes deliberately **not** active-set: history/capped lists
(p2p, usgs, emsc, bmkg, cwa, ptwc, gdacs, fdma — absence is window
rotation), telegram streams (jma-xml, dmdss, wolfx — set kinds
resolve on an explicit all-clear headline), tile snapshots
(jma-nowcast and the jma-risk sediment/flood tiles — frames
already expire via `expiresAt`), and observations (tide, wave,
xroad). As a safety net, jma-xml
short-lived telegram kinds expire when not re-issued for a bounded
period (tornado/record-rain/linear-rain 6h;
warning/marine-warning/sediment/flood 72h) — labelled `expired`,
never `resolved`, because feed absence is not an all-clear.

## Cross-route incident dedup （経路横断の統合・重複抑制）

The same phenomenon reported by several routes — a quake via p2p,
jma-xml, dmdss, usgs, emsc, bmkg, cwa; an EEW via wolfx-ws,
wolfx-http, p2p, dmdss; a tsunami via p2p, jma-xml, ptwc — is one
**incident**: member reports keep their own rows (provenance,
per-route values, public-visibility policy), but delivery and
display treat the incident as one event with aggregated `sources`.

Matching is conservative by design: a duplicate left standing is
recoverable, a distinct earthquake merged away is not.

- Kinds never cross (EEW vs the later quake report both deliver),
  except a GDACS earthquake alert (`global-alert`, eventType EQ)
  merging with the quake report of the same earthquake, and
  same-route reports never merge.
- Weather/volcano/scheduled telegram kinds (warning, volcano,
  forecast, outlook, marine-*, weather-info, sediment, flood,
  tornado, record-rain, linear-rain, typhoon, heat, tide-info,
  quake-advisory) match by telegram identity instead: same kind,
  same telegram code + issuing office, non-contradicting region,
  announced within 15 minutes (3 minutes when a region is unknown).
  This is what stops jma-xml and dmdss copies of one JMA telegram
  from delivering twice; quake/eew/tsunami telegrams use the same
  identity rule with a 3-minute window. Missing code/office/time
  means no match.
- A shared upstream event id (JMA EEW EventID across wolfx-ws /
  wolfx-http / dmdata) matches outright, with a time sanity bound.
  This is the EEW fast path: the first relay delivers immediately,
  later relays of the same EEW are suppressed.
- Otherwise origin/issue time, epicentre distance, and magnitude
  must all agree: quake 60s / 100km / ΔM0.5, EEW 30s / 100km /
  ΔM1.0, tsunami 600s / 200km / ΔM0.7 (bulletin issue times differ
  by route). Missing coordinates or time means no approximate
  match; a missing magnitude halves the time/distance bounds.

Delivery: the first-arriving member is primary and delivers;
other members' transitions are recorded as
`duplicate-suppressed` decisions and send nothing — unless they
are material: severity escalation beyond the primary, reviewed/
final values where the primary is preliminary, intensity points or
a max scale the primary lacks, or an EEW final/cancel the primary
has not reported. Display: public
lists/archive/SSE show one representative per incident (route
priority: domestic official relays first; default-internal routes
rank below public ones so an incident cannot vanish from the
public surface), with `sources` aggregating the public member
routes (display name + attribution; internal members never leak).
Authenticated operators see every member plus
`incidentId` / `incidentPrimary` / `incidentRepresentative` /
`incidentSources`. `ATLAS_INCIDENT_DEDUP=off` stops new grouping
(existing groups stay grouped; operators can still inspect
members).

Known limits: jma-xml quake/tsunami telegrams often lack
coordinates/magnitude in the feed entry, so they merge via telegram
identity, a shared id, or not at all (duplicate remains, by
design); non-earthquake GDACS alerts never merge with quake
reports; incidents are never merged with each other after the
fact; a non-primary member's recovery is suppressed like its
other transitions, so an incident closes for delivery when the
primary route reports recovery (or a material final report
arrives via any member).

## Snapshot and downstream routes (dam / wave / hazard-risk / telecom / fdma / hko)

Design decisions worth recording:

- **river** is a per-station snapshot of every listed kawabou
  station (normal/missing stations are severity `info`, below the
  default delivery threshold, so they never enter digests;
 exceedance raises severity). Normal-state
  title/body/occurredAt are stable across polls — value changes
  land in metadata only and an unchanged re-poll does not advance
  `updatedAt`. Station/river/system names and the threshold levels
  (standby / flood-caution / evacuation-judgment / flood-danger /
  flood-occurrence, as `*LevelM` keys plus the compat
  `thresholds` object) come from the kawabou station master,
  fetched gradually (exceedance rivers first, cached); stations
  whose master has not been fetched yet keep null names/levels —
  never fabricated. Each poll reads 1/5 of river systems, so the full
  snapshot assembles in about 50 minutes (same as dam). The
  fetched bundle is projected to the fields parse uses, keeping
  raw-payload storage bounded.
- **dam** comes from the same kawabou river-system files already
  fetched for river levels (`tmDam` rows) — no extra upstream
  requests. Every listed dam is a snapshot event (not only
  discharging ones), severity `info`, active-set closure per
  river system like river. Quantities are trusted only when
  their quality code is 0; missing values are null, never the
  placeholder 0. Dam/river/system names come from the same station
  master as river (null until fetched); the region is the
  prefecture.
- **hazard-risk** coexists with the sediment/flood tile events:
  tiles keep positional granularity and expire via `expiresAt`;
  hazard-risk is the stable per-prefecture active set (max level
  across land/inund/flood_mesh, from coloured pixel positions
  sampled ~1 km against simplified prefecture boundaries), also
  carrying a 10-minute `expiresAt` backstop. A failed frame
  closes nothing.
- **wave** (nowphas) is a snapshot observation like tide: one
  event per station with a current significant wave height,
  `expiresAt` backstop, no active-set closure (a missing value
  is 欠測， not an all-clear). Opt-in/internal because the site
  asks users to refrain from periodic automated collection even
  though redistribution with attribution is allowed.
- **telecom-outage** covers the three carriers downstream clients validate
  (`carrier` enum docomo/softbank/rakuten). Docomo is the status
  table; SoftBank/Rakuten are notice lists where recovery
 changes the title to carry 【復旧】, dropping the notice from the
  active set. Carriers fetch and parse independently: a carrier
  that cannot be read is recorded as unknown (partial failure in
  source state / ops status) and excluded from closure scope,
  while the other carriers still flow; the poll fails only when
  no carrier is readable. SoftBank's list page is JS-rendered
  (static HTML carries no detail links), so the adapter reads
  the official JSON the page itself calls
 (`/scsystem/api/CreateJson/?category=mobile&sub_category=important&language=ja-JP`;
  verified live on 2026-12-12, all notices recovered at the time). Rakuten keys on the verified
  detail-link shape and treats "no links" as unknown.
- **fdma-report** damage tables are structured only when the
  PDF table geometry is unambiguous and every arithmetic
  identity holds (column totals, subtotals); otherwise the
  event is headline-only. Blank cells are null, distinct from
  0. The 災害対策本部 (hq) layout interleaves columns and is not
  reconstructed (`hq: []`). One live report validated end to
  end; another's row label could not be placed safely and fell
  back to headline-only, by design.
- **hko** is the Hong Kong Observatory locally-felt report via
  its open-data API (latest report only; `{}` = none, zero
  events). Region names are localized; the English details stay
  in metadata.

## Not covered (deliberate, for now)

- **traffic-anomaly** (xroad anomaly detection) — not
  implemented. Detecting anomalies needs a normal-traffic
  baseline and a false-alarm evaluation; without them, accidents,
  restrictions, weather, and holidays would be misreported as
  anomalies. xroad redistribution terms are also unconfirmed
  (observation-only today), and derived events would redistribute
  that data. Revisit only after baseline construction,
 false-alarm evaluation, and terms clarification. The xROAD
  payload itself carries only direction/vehicle-class traffic
  volume (vehicles per 5 minutes) with quality flags — no speed,
  congestion length, road name, section, or cause — so no
  `congestionLengthKm` / `averageSpeedKmh`-style keys exist to
  emit. The traffic events that do exist, `road-closure`
  (mlit-road), carry structured `roadName` / `roadSection` /
  `roadSectionStart` / `roadSectionEnd` / `roadCause` /
  `roadDirection` / `roadRestrictionType` / `roadCategory` /
  `roadSectionLengthKm` (the restriction length in km, not a
  congestion length) / `restrictionStartedAt` /
  `restrictionScheduledEndAt` metadata, with explicit nulls where
  a source does not state a field (MLIT list: no direction;
  NEXCO RSS: title-only, so no category, length, or schedule).
- **Multi-model forecast comparison** (e.g. JMA vs overseas
  models) — not an event kind; would be a snapshot API, not an
  adapter. The nationwide per-prefecture `forecast`/`outlook`
  events above are the event-model coverage.
- **Strong-motion monitor / SeedLink-style streams** — evaluation
  only elsewhere; not integrated.

## Public API surface

- `GET /api/v1/events`, `GET /api/v1/archive` — filters: `kind` /
  `kinds` (comma list), `severity` / `minSeverity`, `status`,
  `source`, `from`/`to` (occurred period), `since` (last-seen diff
  fetch), `q` (archive keyword), `limit`/`offset` and `cursor`
  paging (`nextCursor` in the response; cursor pages are stable
  under head insertions, offset is kept for compatibility).
- `GET /api/v1/sources` — public sources only for anonymous
  callers, with `visibility` per source.
- `GET /api/v1/stream` — SSE with per-message `id:`; reconnect
  with `Last-Event-ID` (header or `?lastEventId=`) to replay
  missed messages from the ring buffer (`ATLAS_SSE_REPLAY_BUFFER`,
  default 500). A gap older than the buffer yields an
  `event: resync` message: refetch the list APIs.
- Public GETs carry `ETag` + `Cache-Control: public, max-age=…`
  (`ATLAS_PUBLIC_CACHE_MAX_AGE_SEC`, default 15) and honour
  `If-None-Match` with 304. Authenticated responses are `no-store`.
- CORS is off unless `ATLAS_CORS_ORIGINS` lists explicit origins
  (comma-separated, no `*`); only those origins are reflected,
  including preflight.
- The public surface is rate-limited per client IP
  (`ATLAS_PUBLIC_RATE_LIMIT_COUNT` per
  `ATLAS_PUBLIC_RATE_LIMIT_WINDOW_SEC`, default 600/60s; 0 =
  unlimited). Excess returns 429 with `Retry-After`. Authenticated
  callers and `/healthz` are exempt. Behind a reverse proxy, set
  `ATLAS_TRUST_PROXY=on` only if the proxy overwrites
  `X-Forwarded-For`, otherwise all clients share one bucket.
