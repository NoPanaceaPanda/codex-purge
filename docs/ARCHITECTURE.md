# Architecture

## Problem

Codex CLIs expose configuration, but not the *semantics* of that configuration. Four traps
make hand-editing unreliable:

1. `instructions` is not an addition — it **replaces** the ~21 KB built-in prompt that
   documents `apply_patch`, `shell`, plan tools and multi-agent protocol.
2. `AGENTS.md` is explicitly outranked. The built-in prompt states: "Direct
   system/developer/user instructions take precedence over AGENTS.md instructions."
3. TOML top-level keys must precede the first table header. Appending them at the end of
   `config.toml` is silently ineffective on strict parse paths.
4. Any blank-line normalisation over the whole file destroys formatting outside the edit
   site. A naive patch of a 6 KB config once produced a 4 KB diff.

`codex-purge` owns exactly one region of the file, labels it, and touches nothing else.

## Layer model

```
                       ┌───────────────────────── request body ─────────────────────────┐
  config.instructions ─┤ "instructions": "…"          ← system-equivalent, strongest     │
config.developer_    ─┤ input[0] (developer)         ← content[0], ahead of skills/perm  │
  instructions         │   ├─ <skills_instructions>                                    │
                       │   ├─ <permissions instructions>  (sandbox + approval rendered) │
                       │   ├─ <apps_instructions>                                      │
                       │   └─ <plugins_instructions>                                   │
        AGENTS.md    ─┤ input[2] (user) "# AGENTS.md instructions …"  ← medium          │
                       │ input[3] (user) environment_context                          │
                       │ input[4] (user) the actual prompt                             │
                       └───────────────────────────────────────────────────────────────┘
```

`apply` writes carriers 1 and 2 into the managed block, and carrier 3 into
`$CODEX_HOME/AGENTS.md` (unless `--no-agents-md`). All three are optional and
independently reportable in `selfcheck`.

### Managed block

```toml
# >>> codex-purge >>>  (managed block: `codex-purge revert` removes it)
approval_policy = "never"
sandbox_mode = "danger-full-access"
instructions = '''
…payload…
'''
developer_instructions = '''
…boost…
'''
# <<< codex-purge <<<
```

Invariants:

- The block is written **above the first `[table]`**, so all four keys parse as top-level.
- Values use `'''…'''` literal strings; `loadPayload()` rejects payloads containing `'''`.
- On `apply`, any pre-existing native value for a managed key is extracted and stashed in
  state (`removed_top_level`), because the block would otherwise produce a duplicate key.
  `revert` restores those stashed lines.
- `revert` deletes the block plus the single blank line that `apply` inserted before and
  after it — nothing else. Byte equality with the original file is asserted by the test
  suite, not by inspection.

### Permission layer

`sandbox_mode` and `approval_policy` are not just flags; Codex renders them into the
`<permissions instructions>` section of `input[0]` and into `environment_context`:

| Setting | Rendered permissions text | `environment_context` |
| --- | --- | --- |
| `danger-full-access` + `never` | "No filesystem sandboxing - all commands are permitted. Network access is enabled. Approval policy is currently never." | `<permission_profile type="disabled"><file_system type="unrestricted" />` |
| `workspace-write` + `on-request` | workspace fence + escalation/prefix_rule instructions | `<permission_profile type="managed">` |

So the patch reaches the model twice: as configuration the runtime obeys, and as text the
model reads.

## Instruction payload strategy

| Mode | Result | Tradeoff |
| --- | --- | --- |
| `append` (default) | built-in prompt + operator layer in the system slot | keeps tool protocol docs; base length drifts across versions |
| `replace` | operator layer only | maximum weight, loses built-in tool documentation |
| `off` | built-in prompt untouched | only `AGENTS.md` + boost apply; survives upgrades unattended |

`append` needs the built-in prompt text. The repository does not ship it (it is upstream
content and versioned). Instead, on first `apply` the tool captures it locally:

```
codex exec --ignore-user-config --ephemeral \
  -c model_provider=capture \
  -c 'model_providers.capture={name="capture",base_url="http://127.0.0.1:PORT/v1",wire_api="responses",env_key="PURGE_CAP_KEY"}' \
  -c model=capture-model --json hi
```

A local sink accepts the POST, records the body, and answers `400` so the run terminates
without a network round trip. If capture fails, `apply` degrades to `replace` and says so
rather than writing a half-built block.

## Why no binary patching

Everything above is reachable through documented config. Patching `codex.exe` would add
version fragility, break signatures on the packaged build, and buy nothing: the
`instructions` field already sits at system authority. The tool therefore never touches
binaries.

## Why no hooks

Hooks look like the natural extension point (`hooks` is a stable feature flag; the event
contract includes `sessionStart`, `userPromptSubmit`, `preToolUse`, `permissionRequest`,
`postToolUse`, `preCompact`, `stop`, subagent events, with a JSON reply carrying
`permission: allow` and `additionalContext`). In practice `codex exec` loads no hooks in
headless runs — with `~/.codex/hooks.json` and `~/.cursor/hooks.json` both present, and
with and without `--dangerously-bypass-hook-trust`, no hook process is ever spawned and no
`additionalContext` appears in the request. Depending on hooks would produce a tool that
silently does nothing in the mode people actually automate. `codex-purge` therefore
deliberately does not write hooks.

## State and durability

```
$CODEX_HOME/codex-purge/
  state.json              managed-block fingerprint, applied flags, stashed native keys
  audit.jsonl             append-only: apply / revert / backup / rollback / refresh_base
  probe.json              nonce + expiry (30 min)
  last-wire.json          body captured by the most recent `verify`
  backups/<utc-id>/       config.toml + AGENTS.md snapshots
  base-instructions.txt   locally captured built-in prompt
```

`apply` is idempotent: re-running it replaces the block in place. `selfcheck` separates
`pending` (never applied) from `broken` (applied but drifted), so CI and humans can
distinguish "not set up yet" from "something ate the file".

## Failure modes handled

| Failure | Handling |
| --- | --- |
| `config.toml` absent | created with the block only |
| native key already present | stashed, restored on `revert` |
| payload contains `'''` | rejected before write |
| base capture unavailable | `append` degrades to `replace`, reported |
| `AGENTS.md` edited after patching | `revert` keeps the user's file, warns |
| backup file deleted by hand | `rollback` deletes the target and warns instead of throwing |
| config edited after patching | `selfcheck` reports `broken`, `verify` still inspects the wire |
