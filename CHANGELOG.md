# Changelog

## [Unreleased]

- ドキュメントを日本語正本へ統一した: `docs/dependencies.md`・`docs/data-sources.md`・`docs/source-coverage.md` は日本語版を正本ファイル名、英語版を `.en.md` とし、言語切替・参照リンクを更新した（旧 `.ja.md` は廃止）。英語のみだった `docs/data-sources.md`・`docs/source-coverage.md` は日本語訳を新規作成した

### Changed

- 📌 READMEを日本語正本に統一した（日本語を `README.md`、英語を `README.en.md` とし、相互リンクと参照を更新）。

- Pin dependencies with `package-lock.json`, switch CI/publish to
  `npm ci`, add Dependabot (weekly, minor/patch grouped) and a CI
  dependency audit guarded by a lockfile-size check, plus dependency
  update/rollback docs. Override `tmp` to `^0.2.7` so the audit
  passes at the high severity level.
- Expose structured road-closure metadata (`roadName` / `roadSection`
  / `roadSectionStart` / `roadSectionEnd` / `roadCause` /
  `roadDirection` / `roadRestrictionType` / `roadCategory` /
  `roadSectionLengthKm` / `restrictionStartedAt` /
  `restrictionScheduledEndAt`, plus the legacy `section` / `cause`
  mirrors) from the MLIT restriction list and, where the title states
  them explicitly, the NEXCO East RSS. Congestion length and speed
  are absent upstream (JARTIC xROAD carries traffic volume only and
  generates no events), so no such keys are emitted.
- Expose volcano level / long-period class and typhoon parameters
  (name, number, central pressure, max wind/gust) plus river station
  names and threshold levels in event metadata, in both the display
  keys and the compat keys (`name`/`number`, `thresholds`).
- Apply the JMA detail extraction to dmdss weather/volcano/scheduled
  telegrams, so the same telegram carries the same metadata keys on
  either route.
- Keep a failed first sync marked as initial-sync on retry, so
  backlog is not re-delivered as normal transitions.
- Make xroad internal-only by default like the other opt-in routes,
  and document the default-off set (8 redistribution-restricted
  routes plus observation-only xroad; 18 routes on by default).

## 0.1.0

- Initial release.
