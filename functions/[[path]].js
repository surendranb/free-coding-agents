// Directory Engine shared Pages Function:
//   1. content negotiation (Accept: text/markdown -> .md twin, application/json -> record JSON)
//   2. Telemetry Standard v1 capture shim (functions/_telemetry.js, byte-identical to the standard)
//
// Shared by every directory site built with the engine. Site config is read from the
// build-generated /data/site.json, so this file never needs per-site edits.
import { emitRequestEvent } from "./_telemetry.js";
import { classifyClient } from "./_classifier.js";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

const STATIC_ASSET = /\.(svg|png|jpg|jpeg|gif|webp|ico|css|js|map|woff2?|ttf|webmanifest)$/i;

function parseAcceptQ(accept, target) {
  if (!accept) return 0;
  let best = 0;
  for (const raw of accept.toLowerCase().split(",")) {
    const parts = raw.trim().split(";").map((s) => s.trim());
    if (parts[0] !== target) continue;
    let q = 1;
    for (const param of parts.slice(1)) {
      if (param.startsWith("q=")) {
        const val = parseFloat(param.slice(2));
        if (!Number.isNaN(val)) q = Math.max(0, Math.min(1, val));
      }
    }
    if (q > best) best = q;
  }
  return best;
}

export function negotiateFormat(accept) {
  if (!accept) return "html";
  const a = accept.toLowerCase();
  const qMd = parseAcceptQ(a, "text/markdown");
  const qJson = parseAcceptQ(a, "application/json");
  if (qMd === 0 && qJson === 0) return "html";
  const qHtml = parseAcceptQ(a, "text/html");
  const idx = (m) => {
    const i = a.indexOf(m);
    return i === -1 ? Infinity : i;
  };
  const candidates = [
    ["markdown", qMd, idx("text/markdown")],
    ["json", qJson, idx("application/json")],
    ["html", qHtml, idx("text/html")],
  ].filter((c) => c[1] > 0);
  candidates.sort((x, y) => y[1] - x[1] || x[2] - y[2]);
  return candidates.length ? candidates[0][0] : "html";
}

async function loadSite(context, cache) {
  if (cache.site) return cache.site;
  try {
    const origin = new URL(context.request.url).origin;
    const res = await context.env.ASSETS.fetch(new Request(new URL("/data/site.json", origin)));
    if (res.ok) cache.site = await res.json();
  } catch (e) {
    // fall through to null
  }
  return cache.site;
}

function routeRegex(pattern) {
  const escaped = pattern
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace("\\{slug\\}", "([^/]+)");
  return new RegExp("^" + escaped + "$");
}

function recordRouteMatch(site, pathname) {
  if (!site || !site.entity || !site.entity.route) return null;
  const route = site.entity.route;
  const withSlash = route.endsWith("/") ? route : route + "/";
  for (const pattern of [route, withSlash]) {
    const m = pathname.match(routeRegex(pattern));
    if (m) return m[1];
  }
  return null;
}

function fileTypeFor(pathname) {
  if (pathname === "/llms.txt") return "llms.txt";
  if (pathname === "/llms-full.txt") return "llms-full.txt";
  if (pathname.endsWith(".md")) return "markdown";
  if (pathname === "/skill.md" || pathname.startsWith("/skills/")) return "skill";
  if (pathname.startsWith("/data/") && pathname.endsWith(".json")) return "json";
  if (pathname === "/feed.xml") return "feed";
  if (pathname === "/sitemap.xml") return "sitemap";
  if (pathname.startsWith("/v1/")) return "v1_api";
  return "html";
}

async function serveAsset(context, assetPath, contentType, extraHeaders = {}) {
  const origin = new URL(context.request.url).origin;
  const res = await context.env.ASSETS.fetch(new Request(new URL(assetPath, origin), { method: "GET" }));
  if (!res.ok) return null;
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": "public, max-age=300",
    "vary": "Accept",
    ...CORS_HEADERS,
    ...extraHeaders,
  });
  for (const h of ["x-data-version", "x-last-verified"]) {
    const val = res.headers.get(h);
    if (val) headers.set(h, val);
  }
  const body = await res.arrayBuffer();
  return new Response(body, { status: 200, headers });
}

function emit(context, spec, started) {
  try {
    const site = context._site || null;
    const telemetry = (site && site.telemetry) || {};
    const req = context.request;
    const url = new URL(req.url);
    const ua = req.headers.get("user-agent") || "";
    const ip = req.headers.get("cf-connecting-ip") || "";
    const vbc = (req.cf && req.cf.verifiedBotCategory) || "";
    const asorg = (req.cf && req.cf.asOrganization) || "";
    const cls = classifyClient(ua, "", ip, "", vbc, asorg);
    const point = emitRequestEvent(context, {
      event: spec.event || "request",
      surface: "edge",
      path: url.pathname,
      query: url.search.replace(/^\?/, ""),
      url: req.url,
      fileType: spec.fileType || "html",
      binding: telemetry.binding || "EVENTS",
      site: telemetry.site || "",
      res: spec.res || null,
      status: spec.status,
      latencyMs: Math.max(0, Date.now() - started),
      detail: {
        audience: cls.audience,
        client: cls.client,
        source: cls.source || "",
        negotiated: spec.negotiated || "",
        served: spec.served || "",
      },
    });
    if (point && telemetry.ga_measurement_id && context.waitUntil) {
      context.waitUntil(sendGaHit(context, telemetry.ga_measurement_id, url.pathname, spec.fileType || "html", cls).catch(() => {}));
    }
  } catch (e) {
    // telemetry must never degrade delivery
  }
}

async function sendGaHit(context, tid, pathname, fileType, cls) {
  const req = context.request;
  const ua = req.headers.get("user-agent") || "unknown";
  const cf = req.cf || {};
  const params = new URLSearchParams({
    v: "2",
    tid,
    cid: "agent",
    en: "agent_asset_hit",
    "ep.path": pathname,
    "ep.file_type": fileType,
    "ep.client_type": cls.client || "",
    "ep.audience": cls.audience || "",
    "ep.agent_name": cls.source || "",
    "ep.asn_org": String(cf.asOrganization || "").slice(0, 100),
    "ep.country_code": cf.country || "unknown",
    dl: req.url,
    dr: req.headers.get("referer") || "",
  });
  await fetch("https://www.google-analytics.com/g/collect?" + params.toString(), {
    method: "POST",
    headers: { "user-agent": ua },
  });
}

export async function onRequest(context) {
  const started = Date.now();
  const req = context.request;
  const url = new URL(req.url);
  const pathname = url.pathname;

  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const site = await loadSite(context, context);
  context._site = site;

  // --- /skill and /skills aliases
  if (pathname === "/skill" || pathname === "/skills") {
    const res = await serveAsset(context, "/skill.md", "text/markdown; charset=utf-8");
    if (res) {
      emit(context, { fileType: "skill", served: "/skill.md", res }, started);
      return res;
    }
  }
  if (site && pathname === `/skills/${site.id}`) {
    const res = await serveAsset(context, `/skills/${site.id}/SKILL.md`, "text/markdown; charset=utf-8");
    if (res) {
      emit(context, { fileType: "skill", served: `/skills/${site.id}/SKILL.md`, res }, started);
      return res;
    }
  }

  // --- /v1/<plural>/ trailing slash alias
  if (site && (req.method === "GET" || req.method === "HEAD")) {
    const plural = String((site.entity && site.entity.plural) || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const clean = pathname.replace(/\/+$/, "");
    if (plural && clean === `/v1/${plural}`) {
      const res = await serveAsset(context, `/v1/${plural}`, "application/json; charset=utf-8");
      if (res) {
        emit(context, { event: "api_fetch", fileType: "v1_api", served: `/v1/${plural}`, res }, started);
        return res;
      }
    }
  }

  // --- content negotiation for HTML page URLs
  const isPageUrl = !STATIC_ASSET.test(pathname)
    && !pathname.startsWith("/data/")
    && !pathname.startsWith("/v1/")
    && !pathname.endsWith(".md")
    && !pathname.endsWith(".json")
    && !pathname.endsWith(".xml")
    && !pathname.endsWith(".txt")
    && pathname !== "/_headers"
    && pathname !== "/_redirects";

  if (isPageUrl && (req.method === "GET" || req.method === "HEAD")) {
    const format = negotiateFormat(req.headers.get("accept") || "");
    const slug = recordRouteMatch(site, pathname);

    if (format === "markdown") {
      const twin = pathname === "/" ? "/index.md" : `${pathname.replace(/\/+$/, "")}/index.md`;
      const res = await serveAsset(context, twin, "text/markdown; charset=utf-8");
      if (res) {
        emit(context, { event: "negotiated_fetch", fileType: "markdown", negotiated: "markdown", served: twin, res }, started);
        return res;
      }
    }
    if (format === "json") {
      const target = slug ? `/data/${slug}.json` : (pathname === "/" ? "/data/entities.json" : null);
      if (target) {
        const res = await serveAsset(context, target, "application/json; charset=utf-8");
        if (res) {
          emit(context, { event: "negotiated_fetch", fileType: "json", negotiated: "json", served: target, res }, started);
          return res;
        }
      }
    }
  }

  // --- default: static asset / page via Pages
  const res = await context.next();
  try {
    if (!res.headers.get("vary")) {
      const headers = new Headers(res.headers);
      headers.set("vary", "Accept");
      if (!STATIC_ASSET.test(pathname)) {
        emit(context, { fileType: fileTypeFor(pathname), res: new Response(null, { status: res.status, headers }) }, started);
      }
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
    }
  } catch (e) {
    // ignore immutable header errors
  }
  if (!STATIC_ASSET.test(pathname)) {
    emit(context, { fileType: fileTypeFor(pathname), res }, started);
  }
  return res;
}
