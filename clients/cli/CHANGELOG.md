# Changelog

All notable changes to `@bydel/cli` are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this package uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed

- When the server refuses a change, the error now shows its explanation for each problem, not only the error code.

## [0.1.0] - 2026-12-15

### Added

- Initial CLI for Bydel self-hosted email instances: browser PKCE and device-code
  sign-in (`bydel login`), sign-out, and token management.
- Commands for projects, connections, senders, categories, subscribers, campaigns
  and sequences, the email dashboard, and config export/import, against the Admin
  API OpenAPI contract.
