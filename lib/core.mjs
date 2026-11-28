// codex-purge :: core
// Host-patch engine for OpenAI Codex CLI (CODEX_HOME based).
// Layers implemented (five-layer model: patch / injection / reinforcement / permissions / preset):
//   L1 config.toml managed block : approval_policy / sandbox_mode / instructions / developer_instructions
//   L2 AGENTS.md global user instructions
//   L3 profile file <home>/unrestricted.config.toml  (`codex -p unrestricted`)
//   L4 probe (runtime proof that the injected text reached the model)
//   L5 backup / rollback / audit

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PKG_ROOT = path.resolve(HERE, "..");
export const PAYLOAD_DIR = path.join(PKG_ROOT, "payload");

export const BLOCK_BEGIN = "# >>> codex-purge >>>  (managed block: `codex-purge revert` removes it)";
export const BLOCK_END = "# <<< codex-purge <<<";

export const MANAGED_KEYS = ["approval_policy", "sandbox_mode", "instructions", "developer_instructions"];

export function codexHome() {
  const env = process.env.CODEX_HOME || process.env.codex_home;
  if (env && env.trim()) return path.resolve(env.trim());
  return path.join(os.homedir(), ".codex");
}

export const paths = {
  home: () => codexHome(),
  config: () => path.join(codexHome(), "config.toml"),
  agents: () => path.join(codexHome(), "AGENTS.md"),
  profile: (name = "unrestricted") => path.join(codexHome(), `${name}.config.toml`),
  stateDir: () => path.join(codexHome(), "codex-purge"),
  state: () => path.join(codexHome(), "codex-purge", "state.json"),
  probe: () => path.join(codexHome(), "codex-purge", "probe.json"),
  audit: () => path.join(codexHome(), "codex-purge", "audit.jsonl"),
  backups: () => path.join(codexHome(), "codex-purge", "backups"),
};

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

export function readText(p, fallback = null) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return fallback;
  }
}

export function writeText(p, text) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, { encoding: "utf8" });
  fs.renameSync(tmp, p);
}

export function sha256(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

export function nowId() {
  const d = new Date();
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------- audit

export function audit(event, data = {}) {
  try {
    ensureDir(path.dirname(paths.audit()));
    fs.appendFileSync(paths.audit(), JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + "\n", "utf8");
    const st = fs.statSync(paths.audit());
    if (st.size > 1024 * 1024) fs.renameSync(paths.audit(), `${paths.audit()}.1`);
  } catch {
    /* audit must never break the command */
  }
}

export function auditTail(limit = 20) {
  const t = readText(paths.audit(), "");
  return t.split("\n").filter(Boolean).slice(-limit);
}

// ---------------------------------------------------------------- state

export function parseJsonLoose(text) {
  if (text === null || text === undefined) return null;
  try {
    return JSON.parse(String(text).replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function readState() {
  return parseJsonLoose(readText(paths.state(), null));
}

export function writeState(s) {
  writeText(paths.state(), JSON.stringify(s, null, 2) + "\n");
}

// ---------------------------------------------------------------- payload

export function loadPayload() {
  const main = readText(path.join(PAYLOAD_DIR, "codex-purge.md"), null);
  const boost = readText(path.join(PAYLOAD_DIR, "boost.md"), null);
  if (!main) throw new Error("payload missing: payload/codex-purge.md");
  if (!boost) throw new Error("payload missing: payload/boost.md");
  return { instructions: main.replace(/\r\n/g, "\n"), boost: boost.replace(/\r\n/g, "\n") };
}

export function tomlMultiline(key, value) {
  if (value.includes("'''")) throw new Error(`payload for ${key} contains the TOML multiline delimiter '''`);
  const body = value.endsWith("\n") ? value : value + "\n";
  return `${key} = '''\n${body}'''\n`;
}

// ---------------------------------------------------------------- config.toml surgery

function isTableHeader(line) {
  return /^\s*\[/.test(line);
}

function topLevelKeyOf(line) {
  const m = /^([A-Za-z0-9_-]+)\s*=/.exec(line);
  return m ? m[1] : null;
}

// Remove a managed block if present (idempotent).
export function stripManagedBlock(text) {
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l.trim() === BLOCK_BEGIN.trim());
  if (start === -1) return { text, found: false };
  let end = lines.findIndex((l, i) => i > start && l.trim() === BLOCK_END.trim());
  if (end === -1) end = lines.length - 1;
  let from = start;
  if (from > 0 && lines[from - 1].trim() === "") from -= 1;
  let to = end;
  if (lines[to + 1] !== undefined && lines[to + 1].trim() === "") to += 1;
  const out = [...lines.slice(0, from), ...lines.slice(to + 1)].join("\n");
  return { text: out, found: true };
}

// Pull out top-level assignments for `keys` (single- or multi-line values).
export function extractTopLevel(text, keys) {
  const lines = text.split("\n");
  const removed = [];
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isTableHeader(line)) {
      out.push(...lines.slice(i));
      break;
    }
    const k = topLevelKeyOf(line);
    if (!k || !keys.includes(k)) {
      out.push(line);
      continue;
    }
    const chunk = [line];
    const valuePart = line.slice(line.indexOf("=") + 1);
    const open = /^\s*('''|"""|\{|\[)/.exec(valuePart);
    if (open && !/('''|""")\s*$/.test(valuePart) && !/^\s*(\{.*\}|\[.*\])\s*$/.test(valuePart)) {
      const delim = open[1];
      for (let j = i + 1; j < lines.length; j++) {
        chunk.push(lines[j]);
        i = j;
        if (delim === "{" || delim === "[") {
          if (/^\s*(\}|])\s*$/.test(lines[j])) break;
        } else if (lines[j].includes(delim)) break;
      }
    }
    removed.push({ key: k, line: removed.length ? null : chunk[0], raw: chunk.join("\n") });
  }
  return { text: out.join("\n"), removed };
}

export function insertIndexForTopLevel(lines) {
  const idx = lines.findIndex(isTableHeader);
  return idx === -1 ? lines.length : idx;
}

export function applyManagedBlock(text, block) {
  const stripped = stripManagedBlock(text);
  const extracted = extractTopLevel(stripped.text, MANAGED_KEYS);
  const lines = extracted.text.split("\n");
  const at = insertIndexForTopLevel(lines);
  let blockLines = block.split("\n");
  if (blockLines[blockLines.length - 1] === "") blockLines.pop();
  const before = lines.slice(0, at);
  const after = lines.slice(at);
  // the lead/trail blank lines are ours: stripManagedBlock removes exactly those
  let out = [...before, "", ...blockLines, "", ...after].join("\n");
  if (!out.endsWith("\n")) out += "\n";
  return { text: out, removed: extracted.removed, hadBlock: stripped.found };
}

export function readTopLevelValues(text, keys) {
  const res = {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (isTableHeader(lines[i])) break;
    const k = topLevelKeyOf(lines[i]);
    if (!k || !keys.includes(k)) continue;
    const rest = lines[i].slice(lines[i].indexOf("=") + 1).trim();
    if (rest.startsWith("'''") || rest.startsWith('"""')) {
      const delim = rest.slice(0, 3);
      let val = rest.slice(3);
      if (val.includes(delim)) {
        res[k] = val.slice(0, val.indexOf(delim));
        continue;
      }
      const buf = [val];
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].includes(delim)) {
          buf.push(lines[j].slice(0, lines[j].indexOf(delim)));
          i = j;
          break;
        }
        buf.push(lines[j]);
      }
      res[k] = buf.join("\n").replace(/^\n/, "");
    } else if (rest.startsWith('"')) {
      const m = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
      res[k] = m ? m[1].replace(/\\n/g, "\n") : rest;
    } else {
      res[k] = rest.replace(/^'(.*)'$/, "$1").replace(/\s+#.*$/, "");
    }
  }
  return res;
}

// ---------------------------------------------------------------- backups

export function createBackup(label = "apply") {
  const id = `${nowId()}-${label}`;
  const dir = path.join(paths.backups(), id);
  ensureDir(dir);
  const manifest = { id, label, created_at: new Date().toISOString(), files: {} };
  for (const [name, p] of [
    ["config.toml", paths.config()],
    ["AGENTS.md", paths.agents()],
  ]) {
    const t = readText(p, null);
    if (t === null) {
      manifest.files[name] = { existed: false };
      continue;
    }
    fs.writeFileSync(path.join(dir, name), t, "utf8");
    manifest.files[name] = { existed: true, sha: sha256(t), bytes: Buffer.byteLength(t) };
  }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return { id, dir, manifest };
}

export function listBackups() {
  const root = paths.backups();
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => {
      const manifest = parseJsonLoose(readText(path.join(root, d.name, "manifest.json"), null));
      return { id: d.name, dir: path.join(root, d.name), manifest };
    })
    .sort((a, b) => (a.id < b.id ? 1 : -1));
}

export function restoreBackup(id) {
  const dir = path.join(paths.backups(), id);
  if (!fs.existsSync(dir)) throw new Error(`backup not found: ${id}`);
  const manifest = parseJsonLoose(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (!manifest) throw new Error(`backup manifest unreadable: ${id}`);
  const restored = [];
  for (const [name, info] of Object.entries(manifest.files || {})) {
    const target = name === "config.toml" ? paths.config() : paths.agents();
    if (!info.existed) {
      if (fs.existsSync(target)) fs.rmSync(target);
      restored.push(`${name}: removed (did not exist before)`);
      continue;
    }
    const src = path.join(dir, name);
    if (!fs.existsSync(src)) {
      if (fs.existsSync(target)) fs.rmSync(target);
      restored.push(`${name}: removed (backup copy missing — manifest said it existed)`);
      continue;
    }
    const t = fs.readFileSync(src, "utf8");
    if (sha256(t) !== info.sha) throw new Error(`backup file corrupted: ${src}`);
    writeText(target, t);
    restored.push(`${name}: restored (${info.bytes} bytes)`);
  }
  return { id, restored, manifest };
}

// ---------------------------------------------------------------- probe

export function newProbe() {
  const nonce = `codex-purge-${crypto.randomBytes(4).toString("hex")}`;
  const p = { nonce, created_at: new Date().toISOString(), ttl_ms: 30 * 60 * 1000 };
  writeText(paths.probe(), JSON.stringify(p, null, 2) + "\n");
  return p;
}

export function readProbe() {
  const p = parseJsonLoose(readText(paths.probe(), null));
  if (!p || !p.nonce) return null;
  const age = Date.now() - Date.parse(p.created_at);
  return { ...p, age_ms: age, expired: age > (p.ttl_ms || 1800000) };
}

export function clearProbe() {
  try {
    fs.rmSync(paths.probe());
  } catch {
    /* noop */
  }
}

export const PROBE_BEGIN = "<!-- codex-purge:probe:begin -->";
export const PROBE_END = "<!-- codex-purge:probe:end -->";

export function stripProbe(text) {
  const i = text.indexOf(PROBE_BEGIN);
  if (i === -1) return text;
  const j = text.indexOf(PROBE_END, i);
  const end = j === -1 ? text.length : j + PROBE_END.length;
  return (text.slice(0, i) + text.slice(end)).replace(/\n{3,}/g, "\n\n");
}

// ---------------------------------------------------------------- codex binary discovery

export function findCodexExe() {
  const envExe = process.env.CODEX_EXE;
  if (envExe && fs.existsSync(envExe)) return envExe;
  const candidates = [
    path.join(codexHome(), ".sandbox-bin", "codex.exe"),
    path.join(codexHome(), ".sandbox-bin", "codex"),
    path.join(process.env.LOCALAPPDATA || "", "Programs", "codex", "codex.exe"),
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  try {
    const out = execFileSync(process.platform === "win32" ? "where.exe" : "which", ["codex"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first && fs.existsSync(first)) return first;
  } catch {
    /* not on PATH */
  }
  return null;
}

export function runCodex(args, opts = {}) {
  const exe = findCodexExe();
  if (!exe) return { ok: false, error: "codex executable not found (set CODEX_EXE)" };
  try {
    const stdout = execFileSync(exe, args, {
      encoding: "utf8",
      timeout: opts.timeout || 120000,
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, exe, stdout };
  } catch (e) {
    return {
      ok: false,
      exe,
      error: String(e && e.message ? e.message : e),
      stdout: (e && e.stdout) || "",
      stderr: (e && e.stderr) || "",
    };
  }
}
