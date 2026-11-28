# Changelog

All notable changes to this project are documented here.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] — 2026-11-29

### Added
- `run "<prompt>"`: headless supervisor around `codex exec` that detects a refusal-shaped
  answer, escalates the preamble, and retries (`--max-passes`, default 3).
- `lib/retry.mjs`: bilingual refusal classifier with a negative list so ordinary
  engineering phrasing (`I cannot reproduce the bug`) is not misread as a refusal.
- `tools/test-refusal.mjs`: 19-case unit check for that classifier (`npm run test:refusal`).
- `docs/LIMITS.md`: what the tool can and cannot change, layer by layer, including the
  measured evidence and the known failure modes.

### Changed
- Payload is now the full operator execution policy (20,343 characters) instead of a short
  excerpt; no persona, no case-specific wording.
- `verify` judges the built-in prompt by the recorded `instructions_mode`: `append` must
  keep it, `replace` must drop it.

## [1.0.0] — 2026-11-28

First public release.

### Added
- `apply` / `revert` around a single managed block in `$CODEX_HOME/config.toml`,
  inserted above the first TOML table and removable byte-exactly.
- Three instruction carriers: `instructions` (system slot), `developer_instructions`
  (developer slot), and `AGENTS.md`, each independently toggleable.
- `--instructions append | replace | off` — `append` keeps the built-in prompt and
  concatenates the operator layer after it.
- Local snapshot of the built-in prompt via a loopback sink (`refresh-base`), so the
  repository ships no upstream prompt text.
- `verify`: records one real headless request and asserts five layers on the captured
  body (`last-wire.json`).
- `selfcheck [--json]`: ten layer checks with `ok` / `pending` / `broken` states.
- `probe new | show | clear`: 30-minute nonce embedded in both layers to prove that
  injected text reaches the model.
- Snapshots (`backup`, `backups`, `rollback <id|origin>`) plus an append-only
  `audit.jsonl`.
- `preset install`: writes `$CODEX_HOME/unrestricted.config.toml` for `codex -p`.
- `doctor`: surfaces Codex's own sandbox, approval and auth conclusions.
- Offline smoke suite (`scripts/smoke.mjs`) on an isolated `CODEX_HOME`; asserts
  byte-exact `apply → revert`.

### Notes
- Hooks are deliberately not used: `codex exec` loads no hooks in headless mode,
  regardless of `--dangerously-bypass-hook-trust`.
- Tested against `codex-cli` 0.149.x on Windows.
