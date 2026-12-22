# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-22

### Added
- Public open-source release under the MIT License
- **78 native REST routes** powered by Baileys (`@whiskeysockets/baileys`)
- **46 Evolution API v2-compatible routes**
- **42 exported functions** in `whatsapp`
- **98 modular files** in `src/` with zero circular dependencies
- **371 automated tests** (syntax check, cycle check, lint, contract snapshots, unit & integration tests)
- SQLite persistence in WAL mode
- Webhook delivery queue with outbox and dead-letter queue (DLQ)
- Global schedule isolated per session
- Security hardening (fail-closed auth in production, `timingSafeEqual`, anti-SSRF, rate limiting, Helmet)
- Docker support with non-root user
- GitHub Actions CI workflow
