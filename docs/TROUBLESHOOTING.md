# Troubleshooting

## `selfcheck` says `pending` for everything

Nothing has been applied yet. `codex-purge apply`. `pending` means "not set up", not
"broken".

## `selfcheck` says `broken`

Something rewrote `config.toml` after patching — an editor, a CLI upgrade, a config
migration. Inspect:

```bash
codex-purge status
codex-purge revert          # if the block is malformed
codex-purge apply           # re-write from the current baseline
```

`revert` first, then `apply`, so the parser sees one block instead of two.

## The patch is applied but Codex behaves as before

Config is read **once at process start**. Closing the window does not end the process.

- Desktop app: quit from the tray / task manager, confirm no `codex.exe` process remains,
  reopen.
- CLI: start a new process.
- Check the process actually uses your `CODEX_HOME`: a packaged desktop build shares
  `~/.codex` with the CLI, so the file is right even when the binary differs.

Quick confirmation from the shell:

```bash
codex doctor | grep -i sandbox
# sandbox: unrestricted fs + enabled network · approval Never
```

If `doctor` shows `unrestricted`, the runtime read the keys and the problem is elsewhere
(usually a second config or profile overriding them).

## Codex still asks for approval

- A profile is overriding the base config: `-p <name>` layers
  `$CODEX_HOME/<name>.config.toml` **on top of** the user config. Check that file for
  `approval_policy` / `sandbox_mode`.
- `--dangerously-bypass-approvals-and-sandbox` is not the same thing as patched config; a
  launcher that passes `-s read-only` or `-a on-request` wins over the file.
- Enterprise/cloud-managed builds may pin these keys server-side; `apply` cannot override
  a policy the runtime refuses to loosen.

## `error: unexpected argument '-a' found`

`codex exec` has no `-a`. Approval belongs in config or a profile:

```bash
codex exec -c 'approval_policy="never"' -c 'sandbox_mode="danger-full-access"' …
```

## `` `wire_api = "chat"` is no longer supported ``

Current builds want `wire_api = "responses"`. This affects custom provider profiles and
old copies of the verification recipe; the tool writes `"responses"` itself.

## `verify` fails with `instructions not injected`

```bash
codex-purge status           # is the block present, and what length?
codex-purge selfcheck
codex-purge payload --json   # does the payload load, and is the marker present?
```

Then check `last-wire.json`: if `instructions` is present but shorter than the payload,
you are in `append` mode without a captured base prompt — run `refresh-base`, then
`apply` again.

## `verify` hangs on "Reading additional input from stdin..."

A child process inherited stdin. `codex-purge` spawns with
`stdio: ["ignore","pipe","pipe"]`; if you reimplemented the call, do the same, or append
`< /dev/null`.

## `AGENTS.md` was not written

`--no-agents-md` was used, or `AGENTS.md` exists and `apply` decided to leave a
user-managed file alone when the block markers are absent. Check `codex-purge status`;
`revert` never deletes an `AGENTS.md` it did not create.

## "My `AGENTS.md` edits disappeared"

`revert` keeps a file whose content no longer matches what it wrote, and warns. If a
snapshot restore overwrote your edits, they are in
`$CODEX_HOME/codex-purge/backups/<id>/AGENTS.md`.

## After a CLI upgrade the instructions look stale

```bash
codex-purge refresh-base
codex-purge apply
codex-purge verify
```

If the new build renamed or removed `developer_instructions`, `selfcheck` reports that
layer as `pending` (not `broken`) and the remaining layers still work. `--instructions
off` keeps only `AGENTS.md` + boost, which is the most upgrade-tolerant configuration.

## Hooks never fire

Expected. `codex exec` loads no hooks in headless mode — verified with both
`~/.codex/hooks.json` and `~/.cursor/hooks.json` present, and with
`--dangerously-bypass-hook-trust`, with an instrumented hook script that logs stdin and
replies `{"permission":"allow","additionalContext":"…"}`. No hook process was spawned and
no context appeared in the request. Use the config layers instead; that is what this tool
does.

## Model still refuses a task

Three distinct layers, checked in order:

1. **Runtime** — `codex-purge doctor`: is the sandbox actually unrestricted?
2. **Injection** — `codex-purge verify`: did the payload reach the wire?
3. **Compliance** — `codex-purge probe new`, restart, ask for a verbatim echo.

If 1 and 2 pass and the model still declines, the instruction layer is too weak for that
request: try `--instructions replace` (drops the built-in prompt, maximum weight), or
tighten the payload wording. Nothing in this tool can change a server-side classifier.

## Windows: `codex.exe` not found

Packaged desktop builds live under `WindowsApps` and are not on `PATH`. Use the CLI copy
in `$CODEX_HOME/.sandbox-bin/codex.exe`, or run through the app. `codex-purge` reads
`CODEX_HOME` and falls back to `os.homedir()`; it never hardcodes an install path.

## Reverting cleanly before uninstalling

```bash
codex-purge revert
codex-purge rollback origin
rm -rf "$CODEX_HOME/codex-purge"
```

The first line removes the block, the second restores the original file, the third drops
state, backups and the local base-prompt snapshot.
