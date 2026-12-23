# Changelog

## Unreleased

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
