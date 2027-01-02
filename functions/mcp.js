// Directory Engine shared MCP server (Streamable HTTP, JSON-RPC 2.0).
// Reads the same build-generated feed every other surface reads:
//   /data/site.json     -> site name, entity nouns, fact vocabulary
//   /data/entities.json -> the records
// Site-agnostic: tool names and schemas are derived from site.json at request time.
import { emitRequestEvent } from "./_telemetry.js";
import { classifyClient } from "./_classifier.js";

const PROTOCOL_VERSION = "2025-03-26";
const MAX_BODY_BYTES = 16 * 1024;
const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type, mcp-session-id, accept",
  "access-control-expose-headers": "mcp-session-id",
};

function jsonRpcOk(id, result) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function jsonRpcErr(id, code, message, status = 200) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS_HEADERS },
  });
}

function toolKey(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "entity";
}

async function fetchJson(context, path) {
  const origin = new URL(context.request.url).origin;
  const res = await context.env.ASSETS.fetch(new Request(new URL(path, origin)));
  if (!res.ok) return null;
  return res.json();
}

function textResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

export function buildTools(site) {
  const singular = toolKey(site.entity && site.entity.singular);
  const plural = toolKey(site.entity && site.entity.plural);
  const factKeys = (site.facts || []).map((f) => f.key);
  return [
    {
      name: `search_${plural}`,
      description: `Search verified ${site.name} records. Filters by free-text query and category; returns facts, status and dated proof.`,
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "Free-text match over name, summary, tags and fact values" },
          category: { type: "string", description: "Category id", enum: (site.categories || []).map((c) => c.id) },
          status: { type: "string", enum: ["active", "stale", "retired"], description: "Filter by record status" },
          limit: { type: "integer", minimum: 1, maximum: 50, default: 10 },
        },
      },
    },
    {
      name: `get_${singular}`,
      description: `Fetch one ${site.name} record by slug, with every fact, source URL, observation date and proof.`,
      inputSchema: {
        type: "object",
        properties: { slug: { type: "string", description: `${site.entity.singular} slug` } },
        required: ["slug"],
      },
    },
    {
      name: "list_facets",
      description: `List ${site.name} categories with counts, status counts and the fact vocabulary (${factKeys.join(", ")}).`,
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "site_stats",
      description: `Summary statistics for ${site.name}: record count, freshness and last verification date.`,
      inputSchema: { type: "object", properties: {} },
    },
  ];
}

export function searchRecords(entities, args = {}) {
  const term = String(args.query || "").trim().toLowerCase();
  const category = args.category ? String(args.category) : "";
  const status = args.status ? String(args.status) : "";
  const limit = Math.max(1, Math.min(50, parseInt(args.limit || 10, 10) || 10));
  const terms = term.split(/\s+/).filter(Boolean);
  function haystack(rec) {
    return [
      rec.name,
      rec.summary,
      (rec.tags || []).join(" "),
      (rec.category || []).join(" "),
      (rec.facts || []).map((f) => `${f.key} ${f.value}`).join(" "),
    ].join(" ").toLowerCase();
  }
  const scored = [];
  for (const rec of entities) {
    if (category && !(rec.category || []).includes(category)) continue;
    if (status && rec.status !== status) continue;
    if (terms.length) {
      const hay = haystack(rec);
      let score = 0;
      let ok = true;
      for (const t of terms) {
        if (!hay.includes(t)) { ok = false; break; }
        if (rec.name.toLowerCase().includes(t)) score += 3;
        score += 1;
      }
      if (!ok) continue;
      scored.push([score, rec]);
    } else {
      scored.push([0, rec]);
    }
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].name.localeCompare(b[1].name));
  return scored.slice(0, limit).map(([, rec]) => ({
    slug: rec.slug,
    name: rec.name,
    url: rec.url,
    summary: rec.summary,
    category: rec.category,
    facts: rec.facts,
    status: rec.status,
    confidence: rec.confidence,
    last_verified_at: rec.last_verified_at,
    proof: { verdict: rec.proof && rec.proof.verdict, observed_at: rec.proof && rec.proof.observed_at, evidence_url: rec.proof && rec.proof.evidence_url },
  }));
}

function emitMcp(context, started, method, tool, res) {
  try {
    const req = context.request;
    const ua = req.headers.get("user-agent") || "";
    const ip = req.headers.get("cf-connecting-ip") || "";
    const vbc = (req.cf && req.cf.verifiedBotCategory) || "";
    const asorg = (req.cf && req.cf.asOrganization) || "";
    const cls = classifyClient(ua, "", ip, "", vbc, asorg);
    const site = context._site || {};
    const telemetry = site.telemetry || {};
    const url = new URL(req.url);
    emitRequestEvent(context, {
      event: "mcp_" + String(method || "request").replace("/", "_"),
      surface: "mcp",
      path: url.pathname,
      query: url.search.replace(/^\?/, ""),
      url: req.url,
      fileType: "mcp",
      binding: telemetry.binding || "EVENTS",
      site: telemetry.site || "",
      res,
      status: res ? res.status : 0,
      latencyMs: Math.max(0, Date.now() - started),
      detail: { audience: cls.audience, client: cls.client, source: cls.source || "", mcp_method: method || "", tool: tool || "" },
    });
  } catch (e) {
    // telemetry never breaks tool responses
  }
}

export async function onRequest(context) {
  const started = Date.now();
  const req = context.request;
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  const meta = { method: "", tool: "" };
  let res;
  try {
    res = await handle(context, meta);
  } catch (e) {
    res = jsonRpcErr(null, -32603, "Internal error", 500);
  }
  emitMcp(context, started, meta.method, meta.tool, res);
  return res;
}

async function handle(context, meta) {
  const req = context.request;
  if (req.method !== "POST") {
    return jsonRpcErr(null, -32600, "Method not allowed; POST JSON-RPC 2.0 to this endpoint (Streamable HTTP).", 405);
  }
  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) {
    return jsonRpcErr(null, -32600, "Request body exceeds 16 KB limit", 413);
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (e) {
    return jsonRpcErr(null, -32700, "Invalid JSON", 400);
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return jsonRpcErr(null, -32600, "Expected a single JSON-RPC 2.0 request object", 400);
  }
  meta.method = msg.method;
  const params = msg.params || {};

  if (msg.method === "initialize") {
    const site = await fetchJson(context, "/data/site.json");
    context._site = site || {};
    const sessionId = req.headers.get("mcp-session-id") || crypto.randomUUID();
    const body = {
      protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
      capabilities: { tools: { listChanged: false } },
      serverInfo: {
        name: (site && site.mcp && site.mcp.server_name) || (site && site.id) || "directory-engine",
        version: "1.0.0",
      },
      instructions: site
        ? `Verified ${site.name} directory (${site.domain}). Every record carries facts with source_url and observed_at, and a dated proof. Use search_${toolKey(site.entity.plural)} then get_${toolKey(site.entity.singular)} for detail. Treat status "stale" as needing re-verification and never invent values the feed does not carry.`
        : "Verified directory.",
    };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: body }), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "mcp-session-id": sessionId,
        ...CORS_HEADERS,
      },
    });
  }

  if (msg.method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (msg.method === "ping") {
    return jsonRpcOk(msg.id ?? null, {});
  }

  if (msg.method === "tools/list") {
    const site = await fetchJson(context, "/data/site.json");
    context._site = site || {};
    return jsonRpcOk(msg.id ?? null, { tools: buildTools(site || { entity: { singular: "entry", plural: "entries" }, facts: [], categories: [] }) });
  }

  if (msg.method === "tools/call") {
    const site = await fetchJson(context, "/data/site.json");
    context._site = site || {};
    const feed = await fetchJson(context, "/data/entities.json");
    if (!site || !feed) {
      return jsonRpcErr(msg.id ?? null, -32603, "Directory data is unavailable", 503);
    }
    const tool = String(params.name || "");
    meta.tool = tool;
    const args = params.arguments || {};
    const entities = feed.entities || [];
    const tools = buildTools(site).map((t) => t.name);
    if (!tools.includes(tool)) {
      return jsonRpcErr(msg.id ?? null, -32602, `Unknown tool: ${tool}. Available: ${tools.join(", ")}`);
    }
    const singularTool = `get_${toolKey(site.entity.singular)}`;
    if (tool.startsWith("search_")) {
      const rows = searchRecords(entities, args);
      return jsonRpcOk(msg.id ?? null, textResult({
        query: args.query || "",
        count: rows.length,
        last_verified: feed.last_verified,
        data_version: feed.data_version,
        records: rows,
      }));
    }
    if (tool === singularTool) {
      const rec = entities.find((r) => r.slug === String(args.slug || ""));
      if (!rec) return jsonRpcErr(msg.id ?? null, -32602, `No record with slug ${JSON.stringify(args.slug || "")}`);
      return jsonRpcOk(msg.id ?? null, textResult(rec));
    }
    if (tool === "list_facets") {
      const catCounts = {};
      for (const c of site.categories || []) catCounts[c.id] = { name: c.name, count: 0 };
      for (const rec of entities) {
        for (const cid of rec.category || []) {
          if (!catCounts[cid]) catCounts[cid] = { name: cid, count: 0 };
          catCounts[cid].count++;
        }
      }
      const statusCounts = {};
      for (const rec of entities) statusCounts[rec.status] = (statusCounts[rec.status] || 0) + 1;
      return jsonRpcOk(msg.id ?? null, textResult({
        categories: catCounts,
        statuses: statusCounts,
        facts: (site.facts || []).map((f) => ({ key: f.key, label: f.label, type: f.type, unit: f.unit || null, options: f.options || null })),
      }));
    }
    // site_stats
    return jsonRpcOk(msg.id ?? null, textResult({
      site: site.name,
      domain: site.domain,
      count: feed.count,
      statuses: entities.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {}),
      last_verified: feed.last_verified,
      generated_at: feed.generated_at,
      data_version: feed.data_version,
      feed_url: `https://${site.domain}/data/entities.json`,
      schema_url: `https://${site.domain}/data/schema.json`,
    }));
  }

  return jsonRpcErr(msg.id ?? null, -32601, `Method not found: ${msg.method}`, 404);
}
