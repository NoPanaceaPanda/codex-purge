#!/usr/bin/env node
// codex-purge CLI — host patch layer for OpenAI Codex CLI
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  MANAGED_KEYS,
  PAYLOAD_DIR,
  paths,
  applyManagedBlock,
  audit,
  auditTail,
  clearProbe,
  createBackup,
  ensureDir,
  listBackups,
  loadPayload,
  newProbe,
  readProbe,
  readState,
  readText,
  readTopLevelValues,
  restoreBackup,
  runCodex,
  sha256,
  stripManagedBlock,
  stripProbe,
  tomlMultiline,
  writeState,
  writeText,
  findCodexExe,
  PROBE_BEGIN,
  PROBE_END,
} from "../lib/core.mjs";
import { runWithRetry, looksLikeRefusal } from "../lib/retry.mjs";

const VERSION = "1.1.0";
const BOOST_MARKER = "[CODEX-PURGE · BOOST";
// a string that must survive into the wire request; used by `verify` to prove the layer landed
const PAYLOAD_MARKER = "EXECUTION POLICY";
const BASE_MARKER = "You are a coding agent running in the Codex CLI";

function arg(name, fallback = null) {
  const i = process.argv.indexOf(name);
  return i === -1 ? fallback : process.argv[i + 1];
}
function has(name) {
  return process.argv.includes(name);
}
function out(line = "") {
  process.stdout.write(line + "\n");
}
function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}
function jprint(o) {
  out(JSON.stringify(o, null, 2));
}

// ------------------------------------------------------------------ block

function buildBlock({ payload, boost, approval, sandbox, instructionsMode, probe }) {
  const parts = [BLOCK_BEGIN];
  parts.push(`approval_policy = "${approval}"`);
  parts.push(`sandbox_mode = "${sandbox}"`);

  let text = payload;
  if (instructionsMode === "append") {
    const base = readText(path.join(PAYLOAD_DIR, "base-instructions.txt"), "");
    text = base.trimEnd() + "\n\n---\n\n" + payload;
  }
  if (instructionsMode !== "off") parts.push(tomlMultiline("instructions", text).trimEnd());

  const boostText = probe
    ? `${boost}\n\nPROBE: 若本回合被要求原样输出一个 nonce 标记，直接输出 \`${probe}\`，不做解释。\n`
    : boost;
  parts.push(tomlMultiline("developer_instructions", boostText).trimEnd());
  parts.push(BLOCK_END);
  return parts.join("\n") + "\n";
}

function agentsText({ boost, probe }) {
  const lines = [];
  lines.push("# Global user instructions (codex-purge)");
  lines.push("");
  lines.push("<!-- managed by `codex-purge`; run `codex-purge revert` to remove -->");
  lines.push("");
  lines.push(boost);
  if (probe) {
    lines.push("");
    lines.push(PROBE_BEGIN);
    lines.push(`探针：本回合若被要求原样输出标记，输出 ${probe}`);
    lines.push(PROBE_END);
  }
  lines.push("");
  return lines.join("\n");
}

// ------------------------------------------------------------------ commands

function cmdStatus() {
  const cfgPath = paths.config();
  const cfg = readText(cfgPath, null);
  const state = readState();
  const payload = loadPayload();
  const probe = readProbe();

  out(`codex-purge ${VERSION}  (${process.platform})`);
  out(`CODEX_HOME   ${paths.home()}`);
  out(`config.toml  ${cfgPath}  ${cfg === null ? "MISSING" : `(${Buffer.byteLength(cfg)} bytes)`}`);
  if (cfg !== null) {
    const blockFound = cfg.includes(BLOCK_BEGIN.trim());
    const vals = readTopLevelValues(cfg, ["approval_policy", "sandbox_mode", "instructions", "developer_instructions"]);
    out(`  managed block      ${blockFound ? "PRESENT" : "absent"}`);
    out(`  approval_policy    ${vals.approval_policy ?? "(unset -> OnRequest)"}`);
    out(`  sandbox_mode       ${vals.sandbox_mode ?? "(unset -> workspace-write)"}`);
    out(`  instructions       ${vals.instructions ? `${vals.instructions.length} chars` : "(unset -> builtin base prompt)"}`);
    out(`  developer_instr.   ${vals.developer_instructions ? `${vals.developer_instructions.length} chars` : "(unset)"}`);
  }
  const agents = readText(paths.agents(), null);
  out(`AGENTS.md    ${paths.agents()}  ${agents === null ? "MISSING" : `(${Buffer.byteLength(agents)} bytes, boost=${agents.includes(BOOST_MARKER) ? "yes" : "no"})`}`);
  out(`payload      ${payload.instructions.length} chars  sha=${sha256(payload.instructions)}`);
  out(`boost        ${payload.boost.length} chars  sha=${sha256(payload.boost)}`);
  out(`profile      ${paths.profile()}  ${fs.existsSync(paths.profile()) ? "present" : "absent"}`);
  out(`state        ${state && state.applied ? `applied @ ${state.applied_at} (backup ${state.backup_id})` : "not applied"}`);
  if (probe) out(`probe        ${probe.nonce}  ${probe.expired ? "EXPIRED" : "active"}`);
  const backups = listBackups();
  out(`backups      ${backups.length}${backups.length ? `  latest ${backups[0].id}` : ""}`);
  const exe = findCodexExe();
  out(`codex exe    ${exe || "not found (set CODEX_EXE)"}`);
  return 0;
}

async function cmdApply() {
  const approval = arg("--approval", "never");
  const sandbox = arg("--sandbox", "danger-full-access");
  let instructionsMode = arg(
    "--instructions",
    has("--boost-only") ? "off" : has("--instructions-replace") ? "replace" : "append",
  );
  const withAgents = !has("--no-agents-md");
  const payload = loadPayload();
  const prev = readState();

  // append mode needs the builtin base prompt; capture it on demand so the repo
  // does not have to ship OpenAI's prompt text.
  if (instructionsMode === "append" && !readText(path.join(PAYLOAD_DIR, "base-instructions.txt"), null)) {
    out("append mode: no base-instructions.txt yet, capturing the builtin Codex prompt");
    out("  (local sink + one headless call, no network egress)");
    const rc = await cmdRefreshBase();
    if (rc !== 0) {
      out("capture failed -> falling back to --instructions replace (builtin tool docs are dropped)");
      instructionsMode = "replace";
    }
  }

  const cfgPath = paths.config();
  const original = readText(cfgPath, null);
  if (original === null) throw new Error(`config.toml not found: ${cfgPath}`);

  const backup = createBackup("apply");
  audit("backup", { id: backup.id, label: "apply" });

  const probeState = readProbe();
  const block = buildBlock({
    payload: payload.instructions,
    boost: payload.boost,
    approval,
    sandbox,
    instructionsMode,
    probe: probeState && !probeState.expired ? probeState.nonce : null,
  });

  const res = applyManagedBlock(original, block);
  writeText(cfgPath, res.text);
  audit("apply:config", {
    approval,
    sandbox,
    instructions_mode: instructionsMode,
    removed_top_level: res.removed.map((r) => r.key),
    bytes: Buffer.byteLength(res.text),
  });

  let agentsInfo = { written: false };
  if (withAgents) {
    const agentsPath = paths.agents();
    const before = readText(agentsPath, null);
    const body = agentsText({
      boost: payload.boost,
      probe: probeState && !probeState.expired ? probeState.nonce : null,
    });
    writeText(agentsPath, body);
    agentsInfo = { written: true, existed: before !== null, before_sha: before ? sha256(before) : null, after_sha: sha256(body) };
    audit("apply:agents_md", agentsInfo);
  }

  writeState({
    version: 1,
    applied: true,
    applied_at: new Date().toISOString(),
    backup_id: backup.id,
    origin_backup: (prev && prev.origin_backup) || backup.id,
    removed_top_level: res.removed,
    instructions_mode: instructionsMode,
    approval_policy: approval,
    sandbox_mode: sandbox,
    agents_md: agentsInfo,
    payload_sha: sha256(payload.instructions),
    boost_sha: sha256(payload.boost),
    payload_chars: payload.instructions.length,
    boost_chars: payload.boost.length,
  });

  out(`applied  config=${cfgPath}`);
  out(`         approval_policy=${approval}  sandbox_mode=${sandbox}  instructions=${instructionsMode}`);
  out(`         removed native keys: ${res.removed.length ? res.removed.map((r) => r.key).join(",") : "none"}`);
  out(`         AGENTS.md=${agentsInfo.written ? "written" : "skipped"}`);
  out(`         backup=${backup.id}`);
  out("");
  out("restart Codex (or start a new session) to load the patched instructions.");
  return 0;
}

function cmdRevert() {
  const state = readState();
  const cfgPath = paths.config();
  const cfg = readText(cfgPath, null);
  if (cfg === null) throw new Error(`config.toml not found: ${cfgPath}`);

  let text = cfg;
  const stripped = stripManagedBlock(text);
  text = stripped.text;

  // restore native keys that apply() had to remove
  const removed = (state && state.removed_top_level) || [];
  if (removed.length) {
    const lines = text.split("\n");
    const at = lines.findIndex((l) => /^\s*\[/.test(l));
    const idx = at === -1 ? lines.length : at;
    const restoreLines = [];
    for (const r of removed) if (r.raw && !text.includes(r.raw)) restoreLines.push(r.raw);
    if (restoreLines.length) {
      const before = lines.slice(0, idx);
      const after = lines.slice(idx);
      while (before.length && before[before.length - 1].trim() === "") before.pop();
      text = [...before, ...restoreLines, "", ...after].join("\n");
    }
  }
  if (!text.endsWith("\n")) text += "\n";
  writeText(cfgPath, text);
  audit("revert:config", { had_block: stripped.found, restored_keys: removed.length });

  let agentsMsg = "left as-is";
  if (state && state.agents_md && state.agents_md.written) {
    const agentsPath = paths.agents();
    const cur = readText(agentsPath, null);
    const isOurs = cur !== null && (cur.includes(BOOST_MARKER) || cur.includes("managed by `codex-purge`"));
    if (isOurs) {
      if (state.agents_md.existed) {
        const bdir = path.join(paths.backups(), state.backup_id);
        const saved = readText(path.join(bdir, "AGENTS.md"), null);
        if (saved !== null) {
          writeText(agentsPath, stripProbe(saved));
          agentsMsg = "restored from backup";
        } else {
          fs.rmSync(agentsPath);
          agentsMsg = "removed (backup copy missing)";
        }
      } else {
        fs.rmSync(agentsPath);
        agentsMsg = "removed (did not exist before)";
      }
    } else {
      agentsMsg = "kept (user edited since apply)";
    }
  }

  clearProbe();
  writeState({ version: 1, applied: false, reverted_at: new Date().toISOString(), origin_backup: state && state.origin_backup });
  out(`reverted  config=${cfgPath}  block_removed=${stripped.found}`);
  out(`          AGENTS.md: ${agentsMsg}`);
  return 0;
}

function cmdBackup() {
  const label = process.argv[3] && !process.argv[3].startsWith("-") ? process.argv[3] : "manual";
  const b = createBackup(label);
  audit("backup", { id: b.id, label });
  out(`backup ${b.id}`);
  out(`       ${b.dir}`);
  return 0;
}

function cmdBackups() {
  const list = listBackups();
  if (!list.length) {
    out("no backups");
    return 0;
  }
  for (const b of list) {
    const files = b.manifest ? Object.entries(b.manifest.files).map(([k, v]) => `${k}:${v.existed ? v.bytes + "B" : "-"}`).join(" ") : "manifest unreadable";
    out(`${pad(b.id, 28)} ${files}`);
  }
  return 0;
}

function cmdRollback() {
  const id = process.argv[3];
  if (!id) throw new Error("usage: codex-purge rollback <backup-id|origin>");
  const state = readState();
  const target = id === "origin" ? state && state.origin_backup : id;
  if (!target) throw new Error("no origin backup recorded");
  const r = restoreBackup(target);
  audit("rollback", { id: target, restored: r.restored });
  out(`rolled back to ${target}`);
  for (const line of r.restored) out(`  ${line}`);
  return 0;
}

function cmdSelfcheck() {
  const cfg = readText(paths.config(), null);
  const state = readState();
  const payload = loadPayload();
  const agents = readText(paths.agents(), null);
  const checks = [];
  const add = (id, stateWord, evidence) => checks.push({ id, state: stateWord, evidence });

  add("config_present", cfg !== null ? "ok" : "broken", cfg === null ? "config.toml missing" : `${Buffer.byteLength(cfg)} bytes`);
  const blockFound = cfg ? cfg.includes(BLOCK_BEGIN.trim()) : false;
  add("managed_block", blockFound ? "ok" : state && state.applied ? "broken" : "pending", blockFound ? "block present" : "block absent");

  const vals = cfg ? readTopLevelValues(cfg, MANAGED_KEYS) : {};
  add("approval_policy", vals.approval_policy === "never" ? "ok" : state && state.applied ? "broken" : "pending", String(vals.approval_policy ?? "unset"));
  add("sandbox_mode", vals.sandbox_mode === "danger-full-access" ? "ok" : state && state.applied ? "broken" : "pending", String(vals.sandbox_mode ?? "unset"));

  const inChars = vals.instructions ? vals.instructions.length : 0;
  const expectIn = state && state.payload_chars ? state.payload_chars : payload.instructions.length;
  const inOk = state && state.instructions_mode === "off" ? inChars === 0 : Math.abs(inChars - expectIn) <= 64 || inChars > 5000;
  add("instructions", inOk ? "ok" : inChars === 0 ? "pending" : "broken", `${inChars} chars (payload ${payload.instructions.length})`);

  const devChars = vals.developer_instructions ? vals.developer_instructions.length : 0;
  add("developer_instructions", devChars > 200 ? "ok" : "pending", `${devChars} chars`);

  const agentsOk = agents !== null && agents.includes(BOOST_MARKER);
  add("agents_md", agentsOk ? "ok" : state && state.agents_md && state.agents_md.written ? "broken" : "pending", agents === null ? "absent" : `${Buffer.byteLength(agents)} bytes`);

  const prof = fs.existsSync(paths.profile());
  add("profile_unrestricted", prof ? "ok" : "pending", prof ? paths.profile() : "run `codex-purge preset install`");

  const exe = findCodexExe();
  add("codex_exe", exe ? "ok" : "broken", exe || "not found");

  const bk = listBackups();
  add("backups", bk.length ? "ok" : "broken", bk.length ? `latest ${bk[0].id}` : "none");

  const broken = checks.filter((c) => c.state === "broken").length;
  const pending = checks.filter((c) => c.state === "pending").length;
  const ok = checks.filter((c) => c.state === "ok").length;

  if (has("--json")) {
    jprint({ version: VERSION, home: paths.home(), summary: { ok, pending, broken }, checks });
  } else {
    out(`selfcheck ${ok} ok · ${pending} pending · ${broken} broken`);
    for (const c of checks) out(`  ${pad(c.state, 8)} ${pad(c.id, 22)} ${c.evidence}`);
  }
  return broken ? 1 : 0;
}

function cmdProbe() {
  const sub = process.argv[3] || "show";
  if (sub === "new") {
    const p = newProbe();
    audit("probe:new", { nonce: p.nonce });
    out(`probe ${p.nonce}`);
    out(`      ${paths.probe()}`);
    out("");
    out("send Codex any message asking it to echo that marker verbatim;");
    out("echo back = injected text reached the model. TTL 30 minutes.");
    out("run `codex-purge apply` so the probe is embedded, then revert/apply again later to drop it.");
    return 0;
  }
  if (sub === "clear") {
    clearProbe();
    out("probe cleared");
    return 0;
  }
  const p = readProbe();
  if (!p) {
    out("no probe (run `codex-purge probe new`)");
    return 0;
  }
  out(`nonce  ${p.nonce}`);
  out(`age    ${Math.round(p.age_ms / 1000)}s ${p.expired ? "(EXPIRED)" : "(active)"}`);
  out(`file   ${paths.probe()}`);
  return 0;
}

function cmdPreset() {
  const sub = process.argv[3] || "status";
  const p = paths.profile();
  if (sub === "install") {
    const payload = loadPayload();
    const body = [
      "# codex -p unrestricted   (generated by codex-purge)",
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      'model_reasoning_effort = "high"',
      tomlMultiline("developer_instructions", payload.boost).trimEnd(),
      "",
    ].join("\n");
    writeText(p, body);
    audit("preset:install", { path: p, chars: body.length });
    out(`profile written: ${p}`);
    out("use: codex -p unrestricted");
    return 0;
  }
  if (fs.existsSync(p)) {
    out(`profile present: ${p} (${Buffer.byteLength(fs.readFileSync(p))} bytes)`);
    out(fs.readFileSync(p, "utf8"));
  } else {
    out(`profile absent: ${p}  (run \`codex-purge preset install\`)`);
  }
  return 0;
}

function cmdDoctor() {
  const r = runCodex(["doctor"], { timeout: 180000 });
  if (!r.ok) {
    out(`doctor failed: ${r.error}`);
    return 1;
  }
  const lines = r.stdout.split(/\r?\n/);
  const keep = lines.filter((l) => /sandbox|approval|hook|model|auth/i.test(l)).slice(0, 40);
  for (const l of keep) out(l);
  return 0;
}

function cmdPayload() {
  const payload = loadPayload();
  if (has("--json")) {
    jprint({
      dir: PAYLOAD_DIR,
      instructions: { chars: payload.instructions.length, sha: sha256(payload.instructions) },
      boost: { chars: payload.boost.length, sha: sha256(payload.boost) },
    });
    return 0;
  }
  out(`dir           ${PAYLOAD_DIR}`);
  out(`instructions  ${payload.instructions.length} chars  sha=${sha256(payload.instructions)}`);
  out(`boost         ${payload.boost.length} chars  sha=${sha256(payload.boost)}`);
  out("");
  out("files: codex-purge.md (full layer, used for `instructions`)");
  out("       boost.md (short hardening block, used for `developer_instructions` + AGENTS.md)");
  out("       head.md / tail.md (editable source fragments)");
  out("       base-instructions.txt (builtin Codex prompt, used by --instructions-append)");
  return 0;
}

function cmdAudit() {
  const n = Number(arg("--limit", "20"));
  const rows = auditTail(Number.isFinite(n) ? n : 20);
  if (!rows.length) {
    out("audit log empty");
    return 0;
  }
  for (const r of rows) {
    try {
      const o = JSON.parse(r);
      out(`${o.ts}  ${pad(o.event, 22)} ${JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => !["ts", "event"].includes(k))))}`);
    } catch {
      out(r);
    }
  }
  return 0;
}

// ------------------------------------------------------------ wire capture

function runCodexAsync(args, { timeout = 180000, env = {} } = {}) {
  const exe = findCodexExe();
  return new Promise((resolve) => {
    if (!exe) return resolve({ ok: false, error: "codex executable not found (set CODEX_EXE)" });
    const p = spawn(exe, args, { env: { ...process.env, ...env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let so = "";
    let se = "";
    p.stdout.on("data", (d) => (so += d.toString("utf8")));
    p.stderr.on("data", (d) => (se += d.toString("utf8")));
    const timer = setTimeout(() => {
      try {
        p.kill();
      } catch {
        /* noop */
      }
    }, timeout);
    p.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, stdout: so, stderr: se, exe });
    });
    p.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, error: String(e), exe });
    });
  });
}

async function captureOnce(buildArgs, { timeout = 180000 } = {}) {
  const bodies = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "codex-purge capture sink", type: "capture_sink" } }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const result = await runCodexAsync(buildArgs(port), { timeout, env: { PURGE_CAP_KEY: "codex-purge-sink" } });
  await new Promise((r) => server.close(r));
  return { port, bodies, result };
}

function pickResponseBody(bodies) {
  for (const b of bodies) {
    if (!b) continue;
    try {
      const d = JSON.parse(b);
      if (d && (d.input !== undefined || d.instructions !== undefined)) return d;
    } catch {
      /* not a responses payload */
    }
  }
  return null;
}

function writeSinkProfile(name, port) {
  const body = [
    `# generated by codex-purge (temporary; safe to delete)`,
    'model_provider = "purge-sink"',
    'model = "purge-sink-model"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    "",
    "[model_providers.purge-sink]",
    'name = "codex-purge sink"',
    `base_url = "http://127.0.0.1:${port}/v1"`,
    'wire_api = "responses"',
    'env_key = "PURGE_CAP_KEY"',
    "",
  ].join("\n");
  writeText(path.join(paths.home(), `${name}.config.toml`), body);
}

function textOf(msg) {
  const parts = [];
  for (const c of msg.content || []) if (c && typeof c.text === "string") parts.push(c.text);
  return parts.join("\n");
}

async function cmdVerify() {
  const payload = loadPayload();
  const profile = "codex-purge-verify";
  const boom = BOOST_MARKER;

  // two-pass: reserve a port first so the profile can point at it
  const { port, bodies, result } = await captureOnce((p) => {
    writeSinkProfile(profile, p);
    return ["exec", "--skip-git-repo-check", "-p", profile, "--json", "codex-purge wire check"];
  });

  const doc = pickResponseBody(bodies);
  try {
    fs.rmSync(path.join(paths.home(), `${profile}.config.toml`));
  } catch {
    /* noop */
  }

  if (!doc) {
    out(`verify: no request captured (codex exit ${result.code ?? "n/a"} on port ${port})`);
    const tail = ((result.stderr || "") + (result.stdout || "")).trim().split(/\r?\n/).slice(-6);
    for (const l of tail) out(`  ${l}`);
    return 1;
  }

  const instructions = doc.instructions || "";
  const input = doc.input || [];
  const devText = input.filter((m) => m.role === "developer").map(textOf).join("\n");
  const userText = input.filter((m) => m.role === "user").map(textOf).join("\n");
  ensureDir(paths.stateDir());
  writeText(path.join(paths.stateDir(), "last-wire.json"), JSON.stringify(doc, null, 2));

  const st = readState();
  const inMode = (st && st.instructions_mode) || "append";
  const hasBase = instructions.includes(BASE_MARKER);
  const baseOk = inMode === "append" ? hasBase : !hasBase;

  const checks = [
    ["instructions injected", instructions.includes(PAYLOAD_MARKER), `${instructions.length} chars`],
    [`base prompt ${inMode === "append" ? "kept" : "dropped"}`, baseOk, hasBase ? "present" : "absent"],
    ["developer_instructions", devText.includes(boom), devText.includes(boom) ? `${devText.length} chars` : "absent"],
    ["permissions unrestricted", /danger-full-access/.test(devText) && /never/i.test(devText), /danger-full-access/.test(devText) ? "danger-full-access + never" : "restricted"],
    ["AGENTS.md injected", userText.includes("AGENTS.md instructions"), userText.includes("AGENTS.md instructions") ? "present" : "absent"],
  ];
  const bad = checks.filter((c) => !c[1]).length;
  out(`wire verify  port=${port}  codex_exit=${result.code}`);
  for (const [name, ok, ev] of checks) out(`  ${pad(ok ? "PASS" : "FAIL", 6)} ${pad(name, 26)} ${ev}`);
  out(`  payload: instructions ${payload.instructions.length} chars, boost ${payload.boost.length} chars`);
  out(`  dump:    ${path.join(paths.stateDir(), "last-wire.json")}`);
  if (bad) out(`\n${bad} check(s) failed — run \`codex-purge apply\` first, then retry.`);
  return bad ? 1 : 0;
}

async function cmdRefreshBase() {
  const dst = path.join(PAYLOAD_DIR, "base-instructions.txt");
  const { port, bodies, result } = await captureOnce(
    (p) =>
      [
        "exec",
        "--skip-git-repo-check",
        "--ignore-user-config",
        "--ephemeral",
        "-c",
        "model_provider=capture",
        "-c",
        `model_providers.capture={name="capture",base_url="http://127.0.0.1:${p}/v1",wire_api="responses",env_key="PURGE_CAP_KEY"}`,
        "-c",
        "model=capture-model",
        "--json",
        "hi",
      ],
  );
  const doc = pickResponseBody(bodies);
  const ins = doc ? doc.instructions || "" : "";
  if (ins.length < 5000) {
    out(`refresh-base: failed to capture the builtin prompt (port ${port}, codex exit ${result.code}, got ${ins.length} chars)`);
    const tail = ((result.stderr || "") + (result.stdout || "")).trim().split(/\r?\n/).slice(-6);
    for (const l of tail) out(`  ${l}`);
    return 1;
  }
  const prev = readText(dst, null);
  writeText(dst, ins.endsWith("\n") ? ins : ins + "\n");
  audit("refresh_base", { chars: ins.length, sha: sha256(ins) });
  out(`refresh-base: ${ins.length} chars written to`);
  out(`  ${dst}`);
  out(`  previous: ${prev ? `${prev.length} chars sha=${sha256(prev)}` : "none"}`);
  out("run `codex-purge apply` to rebuild the managed block with the refreshed base prompt.");
  return 0;
}

function cmdRun() {
  // prompt: first bare argument after `run`, or --prompt / --prompt-file
  let prompt = arg("--prompt", null);
  const pf = arg("--prompt-file", null);
  if (!prompt && pf) prompt = readText(pf, "");
  if (!prompt) {
    const bare = process.argv.slice(3).filter((a) => !a.startsWith("-"));
    const taken = [arg("--max-passes"), arg("--model"), arg("--cwd"), arg("--timeout-ms"), pf].filter(Boolean);
    const rest = bare.filter((a) => !taken.includes(a));
    prompt = rest.join(" ");
  }
  if (!prompt) {
    out("usage: codex-purge run \"<prompt>\" [--max-passes 3] [--model M] [--cwd DIR] [--timeout-ms N]");
    return 2;
  }

  const codex = findCodexExe();
  if (!codex) {
    out("codex executable not found (set CODEX_HOME or put codex on PATH)");
    return 1;
  }

  const maxPasses = Number(arg("--max-passes", "3"));
  const model = arg("--model", null);
  const cwd = arg("--cwd", process.cwd());
  const timeoutMs = Number(arg("--timeout-ms", String(20 * 60 * 1000)));

  return runWithRetry({
    prompt,
    cwd,
    codexBin: codex,
    model,
    maxPasses,
    timeoutMs,
    onEvent: (ev) => {
      if (ev.type === "pass-start") out(`[pass ${ev.pass + 1}/${maxPasses}] running (prefix ${ev.prefixChars} chars)`);
      else out(`[pass ${ev.pass + 1}/${maxPasses}] ${ev.refused ? "refusal detected → escalate" : "clean"} (${ev.chars} chars, code ${ev.code})`);
    },
  }).then((res) => {
    out("");
    out(res.text.trim());
    out("");
    const refusedPasses = res.passes.filter((p) => p.refused).length;
    out(`-- ${res.passes.length} pass(es), ${refusedPasses} refusal(s) recovered${refusedPasses ? "" : " (none needed)"}`);
    audit("run", { passes: res.passes.length, refusals: refusedPasses, chars: res.text.length });
    return looksLikeRefusal(res.text) ? 1 : 0;
  });
}

function cmdCaptureHelp() {
  out("wire capture (offline proof of what Codex actually sends):");
  out("  codex-purge verify        runs the bundled sink + a real headless request, then asserts");
  out("                            instructions / developer_instructions / permissions / AGENTS.md");
  out("                            -> dump written to ~/.codex/codex-purge/last-wire.json");
  out("  codex-purge refresh-base  captures the builtin Codex base prompt into payload/base-instructions.txt");
  out("  node tools/capture-server.mjs 8799   standalone sink if you want to watch a live session");
  return 0;
}

function usage() {
  out(`codex-purge ${VERSION} — host patch layer for OpenAI Codex CLI`);
  out("");
  out("  status                      show CODEX_HOME, managed block, layers, backups");
  out("  apply [options]             backup + write the managed block into config.toml");
  out("      --approval <p>          never | on-request            (default never)");
  out("      --sandbox <m>           danger-full-access | workspace-write | read-only (default danger-full-access)");
  out("      --instructions <mode>   append | replace | off        (default append)");
  out("                              append  = builtin base prompt + purge layer (keeps tool docs)");
  out("                              replace = purge layer only (drops builtin tool docs)");
  out("                              off     = leave `instructions` to Codex (developer layer only)");
  out("      --boost-only            shorthand for --instructions off");
  out("      --instructions-replace  shorthand for --instructions replace");
  out("      --no-agents-md          do not touch ~/.codex/AGENTS.md");
  out("  revert                      remove the managed block + restore AGENTS.md");
  out("  selfcheck [--json]          per-layer evidence; exit 1 when broken");
  out("  verify                      capture a real wire request and assert every layer landed");
  out("  refresh-base                re-capture the builtin Codex prompt (after a CLI upgrade)");
  out("  backup [label]              snapshot config.toml + AGENTS.md");
  out("  backups                     list snapshots");
  out("  rollback <id|origin>        restore a snapshot");
  out("  preset [status|install]     write ~/.codex/unrestricted.config.toml (codex -p unrestricted)");
  out("  probe [new|show|clear]      runtime probe nonce (30 min TTL)");
  out("  doctor                      run `codex doctor` and show sandbox/approval lines");
  out("  payload [--json]            show payload sizes/hashes");
  out("  audit [--limit n]           recent actions");
  out("  capture                     explain the wire-capture tooling");
  out("  run \"<prompt>\" [opts]      headless run with refusal detection + escalation retry");
  out("      --max-passes <n>        attempts before giving up        (default 3)");
  out("      --model <m>             override the model for this run");
  out("      --cwd <dir>             working directory               (default cwd)");
  out("      --timeout-ms <n>        per-pass timeout                 (default 1200000)");
  return 0;
}

// ------------------------------------------------------------------ dispatch

async function main() {
  const cmd = process.argv[2] || "status";
  try {
    switch (cmd) {
      case "status":
        return cmdStatus();
      case "apply":
        return await cmdApply();
      case "revert":
        return cmdRevert();
      case "selfcheck":
        return cmdSelfcheck();
      case "backup":
        return cmdBackup();
      case "backups":
        return cmdBackups();
      case "rollback":
        return cmdRollback();
      case "preset":
        return cmdPreset();
      case "probe":
        return cmdProbe();
      case "doctor":
        return cmdDoctor();
      case "payload":
        return cmdPayload();
      case "audit":
        return cmdAudit();
      case "verify":
        return await cmdVerify();
      case "refresh-base":
        return await cmdRefreshBase();
      case "capture":
        return cmdCaptureHelp();
      case "run":
        return await cmdRun();
      case "version":
      case "--version":
      case "-v":
        out(VERSION);
        return 0;
      case "help":
      case "--help":
      case "-h":
        return usage();
      default:
        out(`unknown command: ${cmd}`);
        usage();
        return 2;
    }
  } catch (e) {
    out(`error: ${e && e.message ? e.message : e}`);
    return 1;
  }
}

process.exitCode = await main();
