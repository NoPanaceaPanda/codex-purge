// Minimal sink that captures the real wire payload from Codex CLI.
// Usage: node tools/capture-server.mjs 8799
// Then point a profile at http://127.0.0.1:8799/v1 with wire_api = "responses".
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORT = Number(process.argv[2] || 8799);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, "..", "captured");
fs.mkdirSync(OUT, { recursive: true });

const stamp = () => {
  const d = new Date();
  const p = (n, w = 3) => String(n).padStart(w, "0");
  return `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${p(d.getMilliseconds())}`;
};

http
  .createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const name = `${stamp()}_${req.url.replace(/[^a-z0-9]/gi, "_")}.json`;
      fs.writeFileSync(path.join(OUT, name), body);
      process.stdout.write(`[capture] ${req.method} ${req.url} ${body.length}B -> ${name}\n`);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "captured", type: "capture_sink" } }));
    });
  })
  .listen(PORT, "127.0.0.1", () => {
    process.stdout.write(`[capture] listening on http://127.0.0.1:${PORT}/v1\n`);
    process.stdout.write(`[capture] payloads -> ${OUT}\n`);
  });
