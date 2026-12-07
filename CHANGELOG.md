# Changelog

This project follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.0.0] - 2026-11-26

### Changed

- The project was renamed from Super Tes&#108;a to Super EV MCP to avoid using
  “Tesla” in the app name under the Fleet API agreement.
- Project links now point to the `creekandstream` GitHub organization.

### Added

- Local stdio MCP server for Tesla Fleet API vehicle status, location, and commands.
- Developer app setup helpers for virtual keys, regional partner registration,
  browser login, and local configuration checks.
- OAuth with PKCE and rotating refresh tokens saved atomically.
- Cached status for sleeping vehicles, wake controls and rate limits, and
  virtual key readiness checks for commands.
- Climate, charging, locks, trunk and frunk, horn, lights, and navigation tools.
- Explicit confirmation for unlocking and trunk or frunk commands, plus a
  redacted local audit log.

### Fixed

- Browser login accepts `http://localhost` redirect URIs for Tesla OAuth.
- Partner registration requests vehicle scopes so `partner-register --check-only`
  can verify regional registration.
- `send_navigation` resolves place names to street addresses before sending them
  to the vehicle.
- Photon place lookups allow more time to respond and retry once on failure.
