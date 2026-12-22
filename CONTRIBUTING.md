# Contributing to baileys-api

Thank you for your interest in contributing to this MIT-licensed project!

## Getting Started

1. Fork the repository.
2. Clone your fork: `git clone https://github.com/your-username/baileys-api.git`
3. Create a branch: `git checkout -b feat/your-feature-name`
4. Install dependencies: `npm ci`
5. Make your changes following the guidelines below.
6. Run the full verification suite:
   ```bash
   npm run ci
   npm run audit
   ```
7. Push your branch and open a Pull Request.

## Code & Architecture Guidelines

- Keep files under `src/` at **350 lines or fewer** (see [AGENTS.md](AGENTS.md)).
- Zero circular dependencies between modules (`npm run check:cycles`).
- Preserve Express route registration order and contract snapshots (`tests/snapshots/contracts.json`).
- Keep `docs/ai/SYSTEM_MAP.md` updated when adding or moving modules.
- Run `npm run lint` before committing.

## Testing

- Full CI suite: `npm run ci`
- Contract tests: `npm run test:contract`
- Unit & integration tests: `npm test`
- Circular dependency check: `npm run check:cycles`

## Commit Messages

Follow [Conventional Commits](https://www.conventionalcommits.org/):
- `feat:` new feature
- `fix:` bug fix
- `chore:` maintenance
- `docs:` documentation
- `refactor:` code restructuring

## Security & Privacy

Never commit:
- `.env` or any secrets/API keys
- `*.db`, `*.db-wal`, `*.db-shm`
- `webhooks.json` or `session_settings.json`
- `uploads/*` or any personally identifiable information (PII)

## License

By contributing, you agree that your contributions will be licensed under the [MIT License](LICENSE).
