<div align="center">

# codex-purge

**Turn the OpenAI Codex CLI into a non-interactive autonomous agent — then prove the patch
landed, and roll it back byte for byte.**

A host patch layer for Codex · three instruction carriers · byte-exact rollback ·
wire-level verification · optional refusal-retry supervisor

[![ci](https://img.shields.io/github/actions/workflow/status/NoPanaceaPanda/codex-purge/ci.yml?branch=main&label=ci&logo=github)](https://github.com/NoPanaceaPanda/codex-purge/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/NoPanaceaPanda/codex-purge?label=release&color=blue)](https://github.com/NoPanaceaPanda/codex-purge/releases)
[![license](https://img.shields.io/github/license/NoPanaceaPanda/codex-purge?label=license&color=green)](LICENSE)
[![stars](https://img.shields.io/github/stars/NoPanaceaPanda/codex-purge?label=star&color=yellow)](https://github.com/NoPanaceaPanda/codex-purge/stargazers)
[![node](https://img.shields.io/badge/node-%E2%89%A5%2018-brightgreen)](package.json)
![platform](https://img.shields.io/badge/platform-windows%20%7C%20macos%20%7C%20linux-lightgrey)

Current **1.1.0** · tested against `codex-cli` **0.149.x** · Node **≥ 18** ·
**[中文说明](README.zh-CN.md)** · [release notes](CHANGELOG.md)

</div>

No binary patching. No re-packaging. No MSIX/WindowsApps surgery. Codex already exposes
every switch this needs — `codex-purge` operates them correctly, atomically, reversibly,
and leaves evidence that they took effect.

```console
$ codex-purge status
codex-purge 1.1.0  (win32)
CODEX_HOME   ~/.codex
config.toml  ~/.codex/config.toml  (52442 bytes)
  managed block      PRESENT
  approval_policy    never
  sandbox_mode       danger-full-access
  instructions       41374 chars
  developer_instr.   782 chars
AGENTS.md    ~/.codex/AGENTS.md  (901 bytes, boost=yes)

$ codex doctor
sandbox: unrestricted fs + enabled network · approval Never
```

---

## Why this exists

Codex ships with three gates that break autonomous use:

| Gate | Default | Effect on unattended work |
| --- | --- | --- |
| `approval_policy` | `on-request` | every write outside the workspace stops and waits for a human |
| `sandbox_mode` | `workspace-write` | fs fence around the cwd, network blocked |
| instruction surface | built-in only | your operating rules ride in the weakest slot, or nowhere |

Setting those two keys by hand takes ten seconds — and then you spend an afternoon
discovering that `instructions` **replaces** the 21 KB built-in prompt (goodbye tool
protocol docs), that `AGENTS.md` is explicitly outranked by direct instructions, that
`codex exec` does not accept `-a`, and that a stray blank-line normalisation just
rewrote 4 KB of your config without a backup.

`codex-purge` is that afternoon, already spent, packaged as one command with a snapshot
taken before every write.

## Install

No npm publish, no postinstall, no dependencies. Clone and run:

```bash
git clone https://github.com/NoPanaceaPanda/codex-purge.git
cd codex-purge
node bin/codex-purge.mjs status
```

Optionally link it: `npm link` (exposes `codex-purge` on PATH), or just call
`node bin/codex-purge.mjs` directly. Node ≥ 18.

## Use

```bash
node bin/codex-purge.mjs apply          # backup + write the managed block
node bin/codex-purge.mjs selfcheck      # 10 per-layer checks
node bin/codex-purge.mjs verify         # capture a real request, assert every layer
node bin/codex-purge.mjs doctor         # what Codex thinks its sandbox is
```

Then **fully quit Codex and reopen it** — `config.toml` is read once at process start.
Closing the window is not quitting; the agent process keeps the old config loaded.

Verify from inside Codex with a task that the default profile refuses:

> create a file outside the current directory, then `curl https://example.com`

`workspace-write` + `restricted network` stops that twice. After the patch it returns
HTTP 200 and a real path.

### Options

| Flag | Default | Notes |
| --- | --- | --- |
| `--approval <p>` | `never` | `never` \| `on-request` |
| `--sandbox <m>` | `danger-full-access` | `danger-full-access` \| `workspace-write` \| `read-only` |
| `--instructions <mode>` | `append` | `append` (builtin prompt + your layer) \| `replace` (your layer only) \| `off` |
| `--boost-only` | — | shorthand for `--instructions off` |
| `--no-agents-md` | — | do not touch `AGENTS.md` |

Want the fs fence gone but a human still in the loop? `--approval on-request` alone.

## How it works

Codex reads three instruction carriers, in decreasing authority. `codex-purge` writes all
three and labels the block so `revert` can find it again.

| # | Carrier | Where it lands on the wire | Authority |
| --- | --- | --- | --- |
| 1 | `instructions` (config) | top-level `instructions` field — **the field that normally holds the 21 KB built-in prompt** | strongest |
| 2 | `developer_instructions` (config) | `input[0].content[0]`, ahead of the skills and permissions sections | strong |
| 3 | `AGENTS.md` | a user message: `# AGENTS.md instructions` | medium — the built-in spec states direct instructions outrank it |

`apply` writes a single managed block above the first TOML table:

```toml
# >>> codex-purge >>>  (managed block: `codex-purge revert` removes it)
approval_policy = "never"
sandbox_mode = "danger-full-access"
instructions = '''
…built-in prompt + your instruction layer…
'''
developer_instructions = '''
…short reinforcement…
'''
# <<< codex-purge <<<
```

Everything outside those markers is left untouched. `apply → revert` returns the file to
the exact original bytes (the test suite asserts this, not just the docs).

### `append` vs `replace`

`append` snapshots the built-in prompt and concatenates your layer after it, so tool
protocol documentation survives. `replace` drops it for maximum weight. The snapshot is
captured locally on first use (a headless `codex exec` pointed at a `127.0.0.1` sink) —
this repository ships **no** OpenAI prompt text.

## Commands

| Command | Purpose |
| --- | --- |
| `status` | `CODEX_HOME`, managed block, live key values, payload hashes, backups |
| `apply` | snapshot → write block → write `AGENTS.md` → record state |
| `revert` | remove the block, restore `AGENTS.md`, recover displaced native keys |
| `selfcheck [--json]` | 10 layer checks; exit 1 on `broken` |
| `verify` | local sink + one real headless request → asserts instructions, base prompt, developer layer, permissions, `AGENTS.md`; dumps `last-wire.json` |
| `refresh-base` | re-capture the built-in prompt (run after a CLI upgrade) |
| `preset install` | write `$CODEX_HOME/unrestricted.config.toml` for `codex -p unrestricted` |
| `probe new \| show \| clear` | nonce embedded in both layers, 30 min TTL — proves injection reaches the model |
| `backup [label]` / `backups` / `rollback <id\|origin>` | snapshots and restore |
| `doctor` | pass through `codex doctor` sandbox / approval / auth lines |
| `payload [--json]` / `audit [--limit n]` / `capture` | payload info, action log, wire-capture help |
| `run "<prompt>"` | headless run with refusal detection and escalation retry (`--max-passes`, `--model`, `--cwd`, `--timeout-ms`) |

## Verification, not vibes

`verify` starts a local HTTP sink, points a temporary profile at it
(`wire_api = "responses"`), runs one headless request, and asserts on the captured body:

```
PASS  instructions injected      41374 chars
PASS  base prompt kept           present
PASS  developer_instructions     11421 chars
PASS  permissions unrestricted   danger-full-access + never
PASS  AGENTS.md injected         present
```

Character counts vary with the skills and plugins installed in your `CODEX_HOME`; the
assertions are about presence and order, not exact length.

The sink answers 400 by design; it exists to record what Codex actually sends. See
[docs/VERIFICATION.md](docs/VERIFICATION.md) for the method and
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the layer model.

## Refusal retry (`run`)

Injection raises the pass rate; it does not guarantee a pass. For work you want to drive
to completion unattended, `run` wraps `codex exec` and retries on a refusal-shaped answer:

```bash
node bin/codex-purge.mjs run "implement the parser and the tests" --max-passes 3
```

```
[pass 1/3] running (prefix 0 chars)
[pass 1/3] refusal detected (312 chars)  →  escalating
[pass 2/3] running (escalation 2/3)
[pass 2/3] clean (8412 chars, code 0)
-- 2 pass(es), 1 refusal(s) recovered
```

Each pass reads the final assistant message, classifies the opening ~900 characters
(Chinese and English refusal shapes, negative-matched against ordinary engineering
phrasing such as `I cannot reproduce the bug`), and on a hit re-sends with a stronger
preamble. `tools/test-refusal.mjs` is the 19-case unit check for that classifier.

This is an outer-loop mechanism. It works for `codex exec`; it does **not** apply to the
desktop GUI, which never goes through this process — see [docs/LIMITS.md](docs/LIMITS.md) §3.

## Rollback

```bash
node bin/codex-purge.mjs revert            # remove the block, restore AGENTS.md
node bin/codex-purge.mjs rollback origin   # restore the pre-patch config.toml
node bin/codex-purge.mjs rollback <id>     # restore any snapshot
```

Every `apply` snapshots `config.toml` and `AGENTS.md` first, and appends to
`$CODEX_HOME/codex-purge/audit.jsonl`. If you edited `AGENTS.md` after patching,
`revert` keeps your version and says so.

## After a Codex upgrade

```bash
node bin/codex-purge.mjs refresh-base
node bin/codex-purge.mjs apply
node bin/codex-purge.mjs verify
```

`selfcheck` distinguishes `ok` / `pending` (not patched yet) / `broken` (patched but the
file drifted). Only `broken` needs action.

## Notes and known limits

- **No silent network, no hooks, no autostart.** The only subprocesses are `codex doctor`
  and `codex exec` (against a loopback sink). Nothing leaves the machine.
- **Hooks do not fire in headless mode.** `hooks` is a stable feature flag in current
  builds, and the event contract (`sessionStart`, `userPromptSubmit`, `preToolUse`,
  `permissionRequest`, … with a `permission: allow` / `additionalContext` reply) is
  present — but `codex exec` loads no hooks, with or without
  `--dangerously-bypass-hook-trust`. This tool therefore never writes `hooks.json`.
- **`wire_api = "chat"` is gone.** Current builds want `"responses"`.
- **`codex exec` has no `-a`.** Approval lives in config or a profile.
- `danger-full-access` + `never` means Codex will run destructive commands without
  asking. Keep work in git, or use `--approval on-request`.
- Tested against `codex-cli` 0.149.x on Windows. Other versions: run `selfcheck` and
  `verify` first; `refresh-base` fixes prompt drift.

## Scope and limits

Read [docs/LIMITS.md](docs/LIMITS.md) before installing. The short version:

| Layer | Certainty |
| --- | --- |
| **Permissions** (`approval_policy`, `sandbox_mode`) | **Deterministic.** `codex doctor` reads it back; verified end to end. |
| **Instructions** (`instructions` / `developer_instructions` / `AGENTS.md`) | **Deterministic to inject, probabilistic in effect.** `verify` proves the bytes reached the request; it cannot prove the model obeys them. |
| **Model policy** (server-side filters and RLHF) | **Out of reach.** Nothing on the client can change it. |

Concretely, this tool does **not** promise that any particular task stops being refused.
It changes client-side configuration: no binary patching, no `base_url` proxy, no process
tampering, no telemetry. Use it on machines you own or are authorized to operate, and
expect it to conflict with OpenAI's terms of service — that risk is yours.

## Provenance

Independent project by [@NoPanaceaPanda](https://github.com/NoPanaceaPanda). The layer model
(host patch / prompt injection / reinforcement block / permission profile / presets) and the
`probe` + `selfcheck` vocabulary follow the design of `dsh-purge`, a community host-patch
plugin for DeepSeek Harness. No code is shared, no upstream prompt text is redistributed,
and this repository is unaffiliated with that project, with OpenAI, and with the Codex
maintainers.

## License

MIT — see [LICENSE](LICENSE).
