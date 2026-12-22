# Security Policy

## Supported Versions

Only the latest release line receives security updates:

| Version | Supported |
| ------- | --------- |
| `1.x`   | Yes       |
| `< 1.0` | No        |

## Reporting a Vulnerability

Please do **not** report security vulnerabilities through public GitHub issues, discussions, or pull requests.

Instead, report them privately via **GitHub Security Advisories** in this repository (`Security` → `Report a vulnerability`).

Include, when possible:
- A clear description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof of concept.
- Affected version/commit and relevant environment details (Node.js version, deployment mode).

## Response Timeline (Best Effort)

- **Acknowledgement**: within 72 hours.
- **Triage & initial assessment**: within 7 days.
- **Fix / mitigation plan**: coordinated privately before public disclosure.

## Built-in Security Controls

- **Fail-closed authentication in production**: API key enforcement is required when `NODE_ENV=production`.
- **Constant-time key comparison**: secrets are compared using `crypto.timingSafeEqual`.
- **Anti-SSRF protections**: outbound webhook and media URL fetching validates targets against private/internal network ranges.
- **Rate limiting & HTTP hardening**: configured via `express-rate-limit` and `helmet`.
- **3-layer validation**: input sanitization, route-level validation, and contract tests.
- **No committed credentials**: `.env`, SQLite databases (`*.db*`), `webhooks.json`, `session_settings.json`, and `uploads/*` are excluded from version control.
