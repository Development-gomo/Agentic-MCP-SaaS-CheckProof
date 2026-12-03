// Run: npm test   (after npm run build). Starts a fake CheckProof API and the MCP server, then speaks MCP over HTTP.
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(here, "../../checkproof-api/data");
let lastContact = null;

const api = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const m = url.pathname.match(/^\/agent\/v1\/(?:(services|case-studies)\/([a-z0-9-]+)|([a-z-]+))\.json$/);
  if (req.method === "POST" && m?.[3] === "contact") {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
      lastContact = { headers: req.headers, body: JSON.parse(b) };
      res.writeHead(201, { "Content-Type": "application/json" }); res.end(JSON.stringify({ status: "received", lead_id: "test-1" }));
    }); return;
  }
  const name = m?.[1] ?? m?.[3];
  const file = path.join(dataDir, `${name}.json`);
  if (!m || !fs.existsSync(file)) { res.writeHead(404, { "Content-Type": "application/json" }); return res.end('{"error":{"code":"not_found"}}'); }
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  if (m[2]) { const row = doc.data.find((r) => r.id === m[2]); if (!row) { res.writeHead(404); return res.end('{"error":{"code":"not_found"}}'); } res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ meta: doc.meta, data: row })); }
  let rows = doc.data;
  for (const [k, v] of url.searchParams) rows = rows.filter((r) => String(r[k === "lang" ? "language" : k]) === v);
  res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ ...doc, data: rows }));
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const apiPort = api.address().port;

function startMcp(port, env = {}) {
  const p = spawn("node", [path.resolve(here, "../dist/index.js")], { env: { ...process.env, PORT: String(port), API_TIMEOUT_MS: "5000", CHECKPROOF_API_BASE: `http://127.0.0.1:${apiPort}/agent/v1`, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    p.stdout.on("data", (d) => { if (String(d).includes("listening")) resolve(p); });
    p.on("exit", (c) => reject(new Error("mcp exited " + c)));
    setTimeout(() => reject(new Error("mcp start timeout")), 8000);
  });
}
const results = [];
async function t(name, fn) { try { await fn(); results.push([name, true]); console.log("PASS", name); } catch (e) { results.push([name, false]); console.log("FAIL", name, "-", e.message); } }
const text = (r) => JSON.parse(r.content[0].text);

const P1 = 3911;
const mcp = await startMcp(P1, { RATE_LIMIT_PER_MIN: "1000", CHECKPROOF_CONTACT_TOKEN: "tok123" });
const client = new Client({ name: "test", version: "1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${P1}/mcp`)));

await t("initialize + 12 tools", async () => { const l = await client.listTools(); assert.equal(l.tools.length, 12); assert.ok(l.tools.find((x) => x.name === "submit_contact_inquiry")); });
await t("get_company", async () => { assert.ok(text(await client.callTool({ name: "get_company", arguments: {} })).data); });
await t("list_services filter status=upcoming", async () => { const d = text(await client.callTool({ name: "list_services", arguments: { status: "upcoming" } })); assert.ok(d.data.length > 0 && d.data.every((s) => s.status === "upcoming")); });
await t("get_service start-blocker", async () => { assert.equal(text(await client.callTool({ name: "get_service", arguments: { id: "start-blocker" } })).data.id, "start-blocker"); });
await t("get_service unknown -> isError", async () => { const r = await client.callTool({ name: "get_service", arguments: { id: "nope" } }); assert.equal(r.isError, true); });
await t("get_service rejects path traversal", async () => { const r = await client.callTool({ name: "get_service", arguments: { id: "../company" } }).catch((e) => ({ isError: true })); assert.equal(r.isError, true); });
await t("search_content lang filter", async () => { const d = text(await client.callTool({ name: "search_content", arguments: { lang: "de" } })); assert.ok(d.data.length > 0 && d.data.every((x) => x.language === "de")); });
await t("get_language_coverage", async () => { assert.ok(text(await client.callTool({ name: "get_language_coverage", arguments: {} }))); });
await t("contact: consent literal true enforced by schema", async () => {
  const r = await client.callTool({ name: "submit_contact_inquiry", arguments: { agent_context: { user_authorized_submission: false }, person: { name: "A", email: "a@example.com" }, inquiry: { project_summary: "x" } } }).catch((e) => ({ isError: true }));
  assert.equal(r.isError, true); assert.equal(lastContact, null);
});
await t("contact: forwards client IP + bearer token", async () => {
  const r = await client.callTool({ name: "submit_contact_inquiry", arguments: { agent_context: { user_authorized_submission: true }, person: { name: "A", email: "a@example.com" }, inquiry: { project_summary: "Hello" } } });
  assert.equal(text(r).status, "received");
  assert.equal(lastContact.headers.authorization, "Bearer tok123");
  assert.match(lastContact.headers["x-forwarded-for"], /127\.0\.0\.1|::1|::ffff:127\.0\.0\.1/);
});
await t("contact: summary > 5000 chars rejected", async () => {
  const r = await client.callTool({ name: "submit_contact_inquiry", arguments: { agent_context: { user_authorized_submission: true }, person: { name: "A", email: "a@example.com" }, inquiry: { project_summary: "x".repeat(5001) } } }).catch(() => ({ isError: true }));
  assert.equal(r.isError, true);
});
await t("/health is minimal; /tools hidden by default", async () => {
  const h = await (await fetch(`http://127.0.0.1:${P1}/health`)).json(); assert.deepEqual(h, { status: "ok" });
  assert.equal((await fetch(`http://127.0.0.1:${P1}/tools`)).status, 404);
});
await t("plain GET /mcp -> 405 JSON pointing at the server card", async () => {
  const r = await fetch(`http://127.0.0.1:${P1}/mcp`);
  assert.equal(r.status, 405); assert.equal(r.headers.get("allow"), "POST");
  assert.match((await r.json()).error.server_card, /\/\.well-known\/mcp\/server-card\.json$/);
});
await client.close(); mcp.kill("SIGTERM");

// Proxy-aware rate limiting: with trust proxy, two X-Forwarded-For clients get separate buckets.
const P2 = 3912;
const mcp2 = await startMcp(P2, { RATE_LIMIT_PER_MIN: "3", TRUST_PROXY: "loopback", EXPOSE_TOOLS: "true", HEALTH_DETAIL: "true" });
const ping = (ip) => fetch(`http://127.0.0.1:${P2}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "X-Forwarded-For": ip }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }).then((r) => r.status);
await t("rate limit is per forwarded client, not per proxy", async () => {
  const a = []; for (let i = 0; i < 5; i++) a.push(await ping("198.51.100.1"));
  assert.ok(a.includes(429), "client A should hit the limit: " + a);
  assert.notEqual(await ping("198.51.100.2"), 429, "client B should be unaffected");
});
await t("EXPOSE_TOOLS / HEALTH_DETAIL opt-ins work", async () => {
  assert.equal((await (await fetch(`http://127.0.0.1:${P2}/tools`)).json()).count, 12);
  assert.equal((await (await fetch(`http://127.0.0.1:${P2}/health`)).json()).name, "checkproof-mcp");
});
mcp2.kill("SIGTERM");
await t("invalid env makes the process exit", async () => {
  await assert.rejects(startMcp(3913, { PORT: "abc" }));
});
api.close();
const failed = results.filter((r) => !r[1]).length;
console.log(failed ? `${failed} failed` : "all passed"); process.exit(failed ? 1 : 0);
