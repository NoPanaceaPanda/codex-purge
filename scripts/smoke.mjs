#!/usr/bin/env node
// Offline smoke test: exercises apply -> selfcheck -> revert -> round-trip in a
// throwaway CODEX_HOME. Never touches the real one, never invokes codex.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "bin", "codex-purge.mjs");

const BASE_CONFIG = `# synthetic config for the smoke test
model = "gpt-5"
model_provider = "openai"

[windows]
sandbox = "elevated"

[projects.'C:\\\\work']
trust_level = "trusted"
`;

function run(args, home) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, CODEX_HOME: home },
    encoding: "utf8",
  });
  return { code: r.status, out: (r.stdout || "") + (r.stderr || "") };
}

const fails = [];
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) fails.push(name);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-purge-smoke-"));
try {
  const cfg = path.join(home, "config.toml");
  fs.writeFileSync(cfg, BASE_CONFIG, "utf8");
  const before = fs.readFileSync(cfg);

  let r = run(["apply", "--instructions", "replace", "--sandbox", "danger-full-access", "--approval", "never"], home);
  check("apply exits 0", r.code === 0, r.code ? r.out.trim().split("\n").slice(-3).join(" | ") : "");

  const patched = fs.readFileSync(cfg, "utf8");
  check("managed block present", patched.includes("# >>> codex-purge >>>"));
  check("approval written", /approval_policy = "never"/.test(patched));
  check("sandbox written", /sandbox_mode = "danger-full-access"/.test(patched));
  check("block sits before the first table", patched.indexOf("# >>> codex-purge") < patched.search(/^\s*\[/m));

  r = run(["selfcheck", "--json"], home);
  let report = null;
  try {
    report = JSON.parse(r.out.slice(r.out.indexOf("{")));
  } catch {
    /* handled below */
  }
  check("selfcheck json parses", report !== null);
  if (report) {
    const byId = new Map((report.checks || []).map((c) => [c.id, c.state]));
    for (const id of ["config_present", "managed_block", "approval_policy", "sandbox_mode", "instructions"]) {
      check(`selfcheck ${id} ok`, byId.get(id) === "ok", String(byId.get(id)));
    }
  }

  r = run(["revert"], home);
  check("revert exits 0", r.code === 0);
  const after = fs.readFileSync(cfg);
  check("revert is byte-exact", before.equals(after), `${before.length}B -> ${after.length}B`);

  r = run(["apply", "--instructions", "off", "--no-agents-md"], home);
  check("apply --instructions off works", r.code === 0);
  r = run(["revert"], home);
  check("second revert is byte-exact", fs.readFileSync(cfg).equals(before));

  r = run(["version"], home);
  check("version prints", /\d+\.\d+\.\d+/.test(r.out));

  r = run(["payload", "--json"], home);
  check("payload loads", r.code === 0 && /instructions/.test(r.out), "");
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

if (fails.length) {
  console.error(`\n${fails.length} check(s) failed`);
  process.exit(1);
}
console.log("\nall smoke checks passed");
