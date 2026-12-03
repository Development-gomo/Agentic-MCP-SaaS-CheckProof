import express from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const VERSION = "1.1.0";

// ---- Configuration (validated at start-up; the process exits on bad values) ----
function intEnv(name: string, def: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.error(JSON.stringify({ level: "fatal", msg: `Invalid ${name}: ${raw} (expected integer ${min}-${max})` }));
    process.exit(1);
  }
  return n;
}
const API_BASE = (process.env.CHECKPROOF_API_BASE ?? "https://www.checkproof.com/agent/v1").replace(/\/+$/, "");
try {
  const u = new URL(API_BASE);
  if (u.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(u.hostname)) throw new Error("CHECKPROOF_API_BASE must be https");
} catch (e) {
  console.error(JSON.stringify({ level: "fatal", msg: `Invalid CHECKPROOF_API_BASE: ${e instanceof Error ? e.message : String(e)}` }));
  process.exit(1);
}
const PORT = intEnv("PORT", 3000, 1, 65535);
const HOST = process.env.HOST ?? "127.0.0.1"; // behind nginx: listen on loopback only
const API_TIMEOUT = intEnv("API_TIMEOUT_MS", 10000, 500, 60000);
const RATE_LIMIT_PER_MIN = intEnv("RATE_LIMIT_PER_MIN", 100, 1, 100000);
// Express "trust proxy": "loopback" (default, nginx on the same host), a hop count such as "1", or a CIDR list "10.0.0.0/8,127.0.0.1".
const TRUST_PROXY_RAW = process.env.TRUST_PROXY ?? "loopback";
const TRUST_PROXY: string | number | string[] = /^\d+$/.test(TRUST_PROXY_RAW) ? Number(TRUST_PROXY_RAW) : TRUST_PROXY_RAW.includes(",") ? TRUST_PROXY_RAW.split(",").map((s) => s.trim()) : TRUST_PROXY_RAW;
const EXPOSE_TOOLS = process.env.EXPOSE_TOOLS === "true";       // GET /tools (off by default)
const HEALTH_DETAIL = process.env.HEALTH_DETAIL === "true";     // version and API base in /health (off by default)
const CONTACT_TOKEN = process.env.CHECKPROOF_CONTACT_TOKEN ?? ""; // sent as a bearer token to the WordPress contact endpoint

function log(level: string, msg: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...extra }));
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = API_TIMEOUT): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
function fail(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

async function get(path: string, params: Record<string, string | undefined> = {}) {
  const url = new URL(`${API_BASE}/${path}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  try {
    const res = await fetchWithTimeout(url.toString(), { headers: { Accept: "application/json" } });
    const text = await res.text();
    if (!res.ok) return fail(`CheckProof API returned ${res.status}: ${text.slice(0, 500)}`);
    return ok(JSON.parse(text));
  } catch (err) {
    return fail(`CheckProof API request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const lang = z.enum(["en", "sv", "de", "fr"]);

const TOOLS = [
  { name: "get_company", phase: 1, method: "GET", description: "Company profile, contact details, proof points and FAQ." },
  { name: "list_services", phase: 1, method: "GET", description: "Products and features; filter by category, tag or status." },
  { name: "get_service", phase: 1, method: "GET", description: "One product or feature by id." },
  { name: "list_pricing", phase: 1, method: "GET", description: "Pricing plans (USD per user per month, billed annually)." },
  { name: "list_industries", phase: 1, method: "GET", description: "Industries served and customer challenges addressed." },
  { name: "list_case_studies", phase: 1, method: "GET", description: "Customer case studies; filter by language." },
  { name: "get_case_study", phase: 1, method: "GET", description: "One case study by id." },
  { name: "search_content", phase: 1, method: "GET", description: "Search blog, news, guides and pages in English, Swedish, German and French." },
  { name: "get_language_coverage", phase: 1, method: "GET", description: "Which pages are translated, which exist in one language only, and which localized URLs serve untranslated English text." },
  { name: "list_team", phase: 1, method: "GET", description: "People named publicly on checkproof.com." },
  { name: "list_offices", phase: 1, method: "GET", description: "Office locations." },
  { name: "submit_contact_inquiry", phase: 2, method: "POST", description: "Send an inquiry to the CheckProof team. Requires explicit user consent." },
];

function buildServer(clientIp: string): McpServer {
  const server = new McpServer({ name: "checkproof-mcp", version: VERSION });

  server.tool("get_company", TOOLS[0].description, {}, async () => get("company.json"));

  server.tool("list_services", TOOLS[1].description,
    { category: z.enum(["maintenance", "ehs-quality", "platform"]).optional(), tag: z.string().optional(), status: z.enum(["available", "new", "beta", "upcoming", "waitlist"]).optional() },
    async ({ category, tag, status }) => get("services.json", { category, tag, status }));

  server.tool("get_service", TOOLS[2].description, { id: z.string().regex(/^[a-z0-9-]+$/) },
    async ({ id }) => get(`services/${id}.json`));

  server.tool("list_pricing", TOOLS[3].description, {}, async () => get("pricing.json"));

  server.tool("list_industries", TOOLS[4].description, {}, async () => get("industries.json"));

  server.tool("list_case_studies", TOOLS[5].description,
    { language: lang.optional(), industry: z.string().optional() },
    async ({ language, industry }) => get("case-studies.json", { language, industry }));

  server.tool("get_case_study", TOOLS[6].description, { id: z.string().regex(/^[a-z0-9-]+$/) },
    async ({ id }) => get(`case-studies/${id}.json`));

  server.tool("search_content", TOOLS[7].description,
    { q: z.string().optional(), lang: lang.optional(), type: z.enum(["blog", "news", "case", "guide", "feature", "industry", "challenge", "event", "page"]).optional(), category: z.string().optional(), translated: z.boolean().optional() },
    async ({ q, lang: l, type, category, translated }) => get("content.json", { q, lang: l, type, category, translated: translated === undefined ? undefined : String(translated) }));

  server.tool("get_language_coverage", TOOLS[8].description, {}, async () => get("languages.json"));

  server.tool("list_team", TOOLS[9].description, {}, async () => get("team.json"));

  server.tool("list_offices", TOOLS[10].description, {}, async () => get("offices.json"));

  server.tool("submit_contact_inquiry",
    TOOLS[11].description + " You MUST set agent_context.user_authorized_submission to true to confirm the human user explicitly asked you to send this and approved the details.",
    {
      agent_context: z.object({ user_authorized_submission: z.literal(true), agent_name: z.string().optional() }),
      person: z.object({ name: z.string().min(1), email: z.email(), phone: z.string().optional() }),
      company: z.object({ name: z.string().optional() }).optional(),
      inquiry: z.object({ service_interest: z.string().optional(), project_summary: z.string().min(1).max(5000), language: lang.optional() }),
    },
    async (body) => {
      try {
        // The WordPress plugin rate-limits per client IP: forward the real caller's address (the plugin trusts this host's IP via CHECKPROOF_API_TRUSTED_PROXIES).
        const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json", "X-Forwarded-For": clientIp };
        if (CONTACT_TOKEN) headers.Authorization = `Bearer ${CONTACT_TOKEN}`;
        const res = await fetchWithTimeout(`${API_BASE}/contact.json`, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await res.text();
        if (!res.ok) return fail(`CheckProof API returned ${res.status}: ${text.slice(0, 500)}`);
        return ok(JSON.parse(text));
      } catch (err) {
        return fail(`Submission failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    });

  return server;
}

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", TRUST_PROXY);
app.use(express.json({ limit: "100kb" }));

const limiter = rateLimit({ windowMs: 60 * 1000, max: RATE_LIMIT_PER_MIN, standardHeaders: true, legacyHeaders: false });
app.use("/mcp", limiter);

app.get("/health", (_req, res) => {
  res.json(HEALTH_DETAIL ? { status: "ok", name: "checkproof-mcp", version: VERSION, api_base: API_BASE } : { status: "ok" });
});
if (EXPOSE_TOOLS) app.get("/tools", (_req, res) => { res.json({ count: TOOLS.length, tools: TOOLS }); });

app.all("/mcp", async (req, res) => {
  // Stateless server: no server-initiated SSE stream and no sessions, so only POST is meaningful.
  // MCP clients treat 405 on GET as "no stream offered"; a plain fetch gets a readable answer.
  if (req.method !== "POST") {
    res.status(405).set({ Allow: "POST", "Cache-Control": "no-store" }).json({ error: {
      code: "method_not_allowed",
      message: "This is a Model Context Protocol endpoint (Streamable HTTP, stateless). Send JSON-RPC requests with POST, Content-Type: application/json and Accept: application/json, text/event-stream.",
      server_card: "https://www.checkproof.com/.well-known/mcp/server-card.json",
    } });
    return;
  }
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = buildServer(req.ip ?? "unknown");
  res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log("error", "MCP handler error", { error: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent) res.status(500).json({ error: "Internal MCP server error" });
  }
});

const httpServer = app.listen(PORT, HOST, () => log("info", "checkproof-mcp listening", { version: VERSION, host: HOST, port: PORT, api_base: API_BASE, trust_proxy: TRUST_PROXY, rate_limit_per_min: RATE_LIMIT_PER_MIN }));

function shutdown(signal: string) {
  log("info", "shutting down", { signal });
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref(); // force-exit if connections hang
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (r) => log("error", "unhandledRejection", { reason: String(r) }));
