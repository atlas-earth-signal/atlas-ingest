# earth-signal-ingest

[日本語](README.md) | [English](README.en.md)

A collection of ingestion adapters for disaster and infrastructure
information. It fetches events from official and public sources — JMA
XML, dmdata.jp, P2P earthquake information, USGS, EMSC, PTWC, GDACS,
and more — and normalizes them into a common event type.

## Usage

```sh
npm install @atlas-earth-signal/earth-signal-ingest
```

27 routes are implemented. Eight routes whose redistribution terms are
restricted (evac-portal, evac-yahoo, bmkg, power-outage,
telecom-outage, soramame, mlit-road, nowphas) and the observation-only
xroad, which generates no events, are disabled by default (opt-in),
and even when enabled do not appear on the public surface by default.
cwa / dmdss, which require credentials, wait without fetching while no
API key is configured. That leaves 18 routes enabled by default
(including the two key-required routes).

Per-source enablement and credentials are set via environment variables
(`ATLAS_SOURCES`, `ATLAS_PUBLIC_SOURCES`, `ATLAS_INTERNAL_SOURCES`,
`ATLAS_CWA_API_KEY`, `ATLAS_DMDSS_API_KEY`,
`ATLAS_DMDSS_CLASSIFICATIONS`). See
[docs/data-sources.md](docs/data-sources.en.md) and
[docs/source-coverage.md](docs/source-coverage.en.md) for details.

## Development

```sh
npm ci
npm run verify
```

Node.js 22 or later is required.

Dependency updates and rollback: see [docs/dependencies.md](docs/dependencies.en.md).

## License

MIT License (see `LICENSE`).
