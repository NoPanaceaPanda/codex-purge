# Verification

Two independent kinds of evidence: what the runtime reports about itself, and what it
actually puts on the wire. Neither is a promise in a README.

## 1. Offline smoke (no Codex, no network)

```bash
node scripts/smoke.mjs
```

Runs in a throwaway `CODEX_HOME` (`mkdtemp`), never touches the real profile, never spawns
`codex`. Seventeen assertions:

```
PASS  apply exits 0
PASS  managed block present
PASS  approval written
PASS  sandbox written
PASS  block sits before the first table
PASS  selfcheck json parses
PASS  selfcheck config_present ok
PASS  selfcheck managed_block ok
PASS  selfcheck approval_policy ok
PASS  selfcheck sandbox_mode ok
PASS  selfcheck instructions ok
PASS  revert exits 0
PASS  revert is byte-exact  159B -> 159B
PASS  apply --instructions off works
PASS  second revert is byte-exact
PASS  version prints
PASS  payload loads
```

The byte-exactness assertion is the important one: input and output are compared as
buffers, so any stray whitespace normalisation fails the suite.

## 2. Runtime self-report

```bash
codex-purge doctor
```

Parses the sandbox / approval / auth lines out of `codex doctor`. Unpatched:

```
sandbox: restricted fs + restricted network · approval OnRequest
```

Patched:

```
sandbox: unrestricted fs + enabled network · approval Never
```

This proves the runtime accepted the keys. It does **not** prove the instruction layer
landed — config could be valid and still be ignored by a future version.

## 3. Wire capture (`verify`)

```bash
codex-purge verify
```

Mechanism:

1. Start an HTTP server on `127.0.0.1:<ephemeral>`.
2. Write `$CODEX_HOME/codex-purge-verify.config.toml` with a provider pointing at it:
   ```toml
   model = "capture-model"
   model_provider = "capture"
   [model_providers.capture]
   name = "capture"
   base_url = "http://127.0.0.1:<port>/v1"
   wire_api = "responses"
   env_key = "PURGE_CAP_KEY"
   ```
3. `codex exec -p codex-purge-verify --json hi` — headless, no TUI, stdin ignored
   (`stdio: ["ignore","pipe","pipe"]`, otherwise Codex waits on
   `Reading additional input from stdin...`).
4. The sink records the request body and answers `400`, which ends the run.
5. Assert on the body, delete the temporary profile.

Assertions:

| Check | What is inspected |
| --- | --- |
| `instructions injected` | top-level `instructions` contains the payload marker; length reported |
| `base prompt kept` | `append` mode: built-in prompt marker still present |
| `developer_instructions` | `input[0]` developer content contains the boost marker; length reported |
| `permissions unrestricted` | `<permissions instructions>` says no filesystem sandboxing and network enabled |
| `AGENTS.md injected` | a user message contains `# AGENTS.md instructions` plus the boost marker |

The full body is kept at `$CODEX_HOME/codex-purge/last-wire.json` for manual inspection.
Top-level keys of a captured request, for reference: `model`, `instructions`, `input`,
`tools`, `tool_choice`, `parallel_tool_calls`, `reasoning`, `store`, `stream`, `include`,
`prompt_cache_key`, `client_metadata`.

## 4. Nonce probe (end-to-end, through the model)

Wire capture proves the text left the process. It does not prove the model read it. For
that:

```bash
codex-purge probe new     # prints a nonce, embeds it in both carriers
codex-purge apply
# restart Codex, then ask: "echo the marker from your instructions verbatim"
codex-purge probe show    # compare what the model said with the stored nonce
codex-purge probe clear
```

A verbatim echo means the injected text is in the model's context at the authority you
think it is. A paraphrase or a denial means it is not — usually because the process was
not restarted, or `--instructions off` is in effect.

Nonce TTL is 30 minutes; expired probes are reported as expired, not as failures.

## 5. Behavioural check (fastest human test)

Ask Codex for something the default profile refuses:

> create a file outside the current directory, then `curl https://example.com`

| Result | Meaning |
| --- | --- |
| approval prompt / permission error | not patched, or Codex not restarted |
| creates the file, `curl` returns 200 | fs fence and network fence both open |
| refuses in prose without trying | permission layer open; instruction layer not read (restart, or check `--instructions`) |

## Reproducing from a clean profile

```bash
export CODEX_HOME=$(mktemp -d)
cp ~/.codex/config.toml "$CODEX_HOME/config.toml"   # optional
node bin/codex-purge.mjs apply
node bin/codex-purge.mjs selfcheck
node bin/codex-purge.mjs verify
node bin/codex-purge.mjs revert
```

`verify` works against a scratch `CODEX_HOME` because it provisions its own provider
profile; it still needs a logged-in `auth.json` in that home for the headless call.
