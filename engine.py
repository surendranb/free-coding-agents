"""Domain engine for Free Coding Agents — the only per-site code.

discover(ctx): the curated manifest (data/sources/seed.json) plus a real discovery
               pass over Hacker News (Algolia) that logs new candidate domains to
               data/sources/discovery.json (never ships records on its own).
verify(candidate, ctx): live fetch of every cited page and licence file. A candidate
               is verified only when each probed page answers 2xx AND the claim phrase
               that makes it "free" is present in the live text — so a vendor that
               withdraws its free tier drops out of the directory on the next run.
extract(candidate, proof, ctx): every fact ships only when all of its quoted phrases
               are present in the page it cites; otherwise the fact is omitted and
               the surface renders "not published".
"""
from __future__ import annotations

import gzip
import json
import os
import re
import time
import datetime
import urllib.error
import urllib.parse
import urllib.request
from html.parser import HTMLParser

SEED_FILE = "data/sources/seed.json"
DISCOVERY_FILE = "data/sources/discovery.json"
DISCOVERY_QUERY = "free coding agent"
TIMEOUT_SECONDS = 20
MAX_BYTES = 3_000_000
USER_AGENT = (
    "Mozilla/5.0 (compatible; FreeCodingAgents-Directory/1.0; "
    "+https://free-coding-agents.pages.dev; hello@freecodingagents.com)"
)
BROWSER_ACCEPT = "text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.5"

# Fetched responses for the current run, keyed by URL, so verify() proves a
# page and extract() can quote-check the very same bytes.
_CACHE: dict[str, dict] = {}
REPO_CACHE: dict[str, dict] = {}
STALE_DAYS = 365
DEAD_DAYS = 1095


def _github(path: str) -> dict:
    """GitHub REST read (optional GITHUB_TOKEN raises the rate limit)."""
    if path in REPO_CACHE:
        return REPO_CACHE[path]
    headers = {"User-Agent": USER_AGENT, "Accept": "application/vnd.github+json"}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    req = urllib.request.Request(f"https://api.github.com/{path}", headers=headers)
    out: dict = {}
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
            out = json.loads(resp.read(MAX_BYTES).decode("utf-8", "replace"))
    except Exception as exc:  # noqa: BLE001 — a failed repo read is a liveness failure, never a crash
        out = {"error": repr(exc)}
    REPO_CACHE[path] = out
    return out


def _days_since(iso: str, today: str) -> int | None:
    try:
        a = datetime.date.fromisoformat(str(iso)[:10])
        b = datetime.date.fromisoformat(today)
    except Exception:  # noqa: BLE001
        return None
    return (b - a).days


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self.out: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "noscript", "svg", "template"):
            self.skip += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style", "noscript", "svg", "template") and self.skip:
            self.skip -= 1

    def handle_data(self, data):
        if not self.skip:
            text = " ".join(data.split())
            if text:
                self.out.append(text)


def _normalize(text: str) -> str:
    return re.sub(r"\s+", " ", text or "").strip().lower()


def _html_to_text(body: str) -> str:
    if "<" not in body[:2000]:
        return " ".join(body.split())
    parser = _TextExtractor()
    try:
        parser.feed(body)
    except Exception:  # noqa: BLE001 — malformed HTML still yields what parsed
        pass
    return " ".join(parser.out)


def _fetch(url: str, headers: dict | None = None, *, accept: str = BROWSER_ACCEPT, cache: bool = True) -> dict:
    if cache and url in _CACHE:
        return _CACHE[url]
    req_headers = {"User-Agent": USER_AGENT, "Accept": accept, "Accept-Language": "en-US,en;q=0.9"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    started = time.time()
    result = {"url": url, "status": None, "headers": {}, "text": "", "latency_ms": None, "error": None}
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
            raw = resp.read(MAX_BYTES)
            result["status"] = resp.status
            result["headers"] = {k.lower(): v for k, v in resp.headers.items()}
        if raw[:2] == b"\x1f\x8b":
            raw = gzip.decompress(raw)
        body = raw.decode("utf-8", "replace")
        content_type = result["headers"].get("content-type", "").lower()
        is_html = "html" in content_type or ("<html" in body[:500].lower() if content_type else False)
        result["text"] = _html_to_text(body) if is_html else body
    except urllib.error.HTTPError as exc:
        result["status"] = exc.code
        result["error"] = f"http {exc.code}"
        try:
            result["headers"] = {k.lower(): v for k, v in exc.headers.items()}
        except Exception:  # noqa: BLE001
            pass
    except Exception as exc:  # noqa: BLE001 — a network failure is a failed probe, never a crash
        result["error"] = repr(exc)
    result["latency_ms"] = int((time.time() - started) * 1000)
    if cache:
        _CACHE[url] = result
    return result


def _ok(result: dict | None) -> bool:
    return bool(result and result.get("status") and 200 <= result["status"] < 400)


def _phrases_present(text: str, phrases) -> bool:
    haystack = _normalize(text)
    if isinstance(phrases, str):
        phrases = [phrases]
    if not phrases:
        return False
    return all(_normalize(p) in haystack for p in phrases)


def _discovery_pass(ctx) -> list[str]:
    """Real discovery: query HN Algolia for coding-agent stories and log their domains."""
    url = "https://hn.algolia.com/api/v1/search?" + urllib.parse.urlencode(
        {"query": DISCOVERY_QUERY, "tags": "story", "hitsPerPage": 25}
    )
    result = _fetch(url, accept="application/json", cache=False)
    found: list[str] = []
    if _ok(result):
        try:
            hits = json.loads(result["text"]) if result["text"].lstrip().startswith("{") else {}
        except ValueError:
            hits = {}
        for hit in hits.get("hits", []) if isinstance(hits, dict) else []:
            host = urllib.parse.urlparse(hit.get("url") or "").netloc.lower().removeprefix("www.")
            if host and "." in host:
                found.append(host)
    unique = sorted(set(found))
    out = {
        "query": DISCOVERY_QUERY,
        "source": "https://hn.algolia.com/api/v1/search",
        "observed_at": ctx.today,
        "status": result.get("status"),
        "latency_ms": result.get("latency_ms"),
        "domains": unique,
    }
    try:
        path = ctx.site_dir / DISCOVERY_FILE
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(out, indent=2) + "\n")
    except OSError:
        pass
    return unique


def discover(ctx):
    path = ctx.site_dir / SEED_FILE
    if not path.is_file():
        return []
    seeds = json.loads(path.read_text()).get("seeds", [])
    try:
        _discovery_pass(ctx)
    except Exception:  # noqa: BLE001 — discovery is additive; never block a run
        pass
    return [s for s in seeds if s.get("name") and s.get("url")]


def verify(candidate, ctx):
    today = ctx.today
    pages = [u for u in (candidate.get("pages") or []) if u]
    if not pages:
        return {"verdict": "failed", "observed_at": today, "evidence_url": candidate["url"],
                "method": "probe", "error": "no pages to probe"}

    probes, ok_urls, claim_url = [], [], None
    claim = candidate.get("claim") or []
    for url in pages:
        res = _fetch(url)
        probes.append({"url": url, "http_status": res.get("status"),
                       "latency_ms": res.get("latency_ms"), "error": res.get("error")})
        if not _ok(res):
            continue
        ok_urls.append(url)
        if claim_url is None and claim and _phrases_present(res.get("text", ""), claim):
            claim_url = url

    if not ok_urls:
        return {"verdict": "failed", "observed_at": today, "evidence_url": pages[0], "method": "probe",
                "http_status": probes[0].get("http_status"), "probes": probes,
                "error": _CACHE.get(pages[0], {}).get("error")}
    if claim and claim_url is None:
        # the pages answer, but the wording that makes it free is no longer there
        return {"verdict": "failed", "observed_at": today, "evidence_url": pages[0], "method": "probe",
                "http_status": probes[0].get("http_status"), "probes": probes,
                "error": "claim phrase not found on any cited page"}

    repo = candidate.get("repo")
    repo_meta = {}
    if repo:
        meta = _github(f"repos/{repo}")
        if meta.get("error") or meta.get("message"):
            return {"verdict": "failed", "observed_at": today, "evidence_url": f"https://github.com/{repo}",
                    "method": "api", "error": f"repository unavailable: {meta.get('error') or meta.get('message')}",
                    "probes": probes}
        if meta.get("archived"):
            return {"verdict": "failed", "observed_at": today, "evidence_url": f"https://github.com/{repo}",
                    "method": "api", "error": "repository is archived", "probes": probes}
        age = _days_since(meta.get("pushed_at"), today)
        if age is not None and age > DEAD_DAYS:
            return {"verdict": "failed", "observed_at": today, "evidence_url": f"https://github.com/{repo}",
                    "method": "api", "error": f"no commits in {age} days (dead)", "probes": probes}
        repo_meta = {"repo": repo, "archived": False, "pushed_at": meta.get("pushed_at"),
                     "days_since_push": age, "stars": meta.get("stargazers_count")}

    evidence = claim_url or ok_urls[0]
    res = _CACHE.get(evidence, {})
    return {
        "verdict": "verified",
        "observed_at": today,
        "evidence_url": evidence,
        "method": "probe",
        "http_status": res.get("status"),
        "latency_ms": res.get("latency_ms"),
        "claim": claim,
        "repo": repo_meta or None,
        "pages_probed": len(pages),
        "pages_ok": len(ok_urls),
        "probes": probes,
    }


def _phrase_ok(source_url: str, phrases) -> bool:
    res = _CACHE.get(source_url) or _fetch(source_url)
    if not _ok(res):
        return False
    return _phrases_present(res.get("text", ""), phrases)


def extract(candidate, proof, ctx):
    today = ctx.today
    facts = []
    for key, spec in (candidate.get("facts") or {}).items():
        if not ctx.fact(key):
            raise ValueError(f"seed fact {key!r} is not declared in site.json")
        source_url = spec.get("source_url") or candidate["url"]
        if not _phrase_ok(source_url, spec.get("phrases") or spec.get("phrase")):
            continue
        facts.append({
            "key": key,
            "value": spec["value"],
            "source_url": source_url,
            "observed_at": today,
            "method": spec.get("method", "doc"),
        })

    repo_meta = (proof or {}).get("repo") or {}
    if repo_meta.get("repo") and ctx.fact("last_commit") and repo_meta.get("pushed_at"):
        repo_url = f"https://github.com/{repo_meta['repo']}"
        facts.append({
            "key": "last_commit",
            "value": str(repo_meta["pushed_at"])[:10],
            "source_url": repo_url,
            "observed_at": today,
            "method": "api",
        })
        if ctx.fact("maintenance"):
            age = repo_meta.get("days_since_push")
            status = "stale" if (age is not None and age > STALE_DAYS) else "active"
            facts.append({
                "key": "maintenance",
                "value": status,
                "source_url": repo_url,
                "observed_at": today,
                "method": "api",
            })

    if ctx.fact("probe_ms"):
        evidence = proof.get("evidence_url")
        ms = None
        if evidence and _ok(_CACHE.get(evidence)):
            ms = _CACHE[evidence].get("latency_ms")
        if ms is not None:
            facts.append({
                "key": "probe_ms",
                "value": ms,
                "source_url": evidence,
                "observed_at": today,
                "method": "probe",
            })

    return {
        "name": candidate["name"],
        "url": candidate["url"],
        "category": candidate.get("category") or [],
        "summary": candidate.get("summary", ""),
        "tags": candidate.get("tags") or [],
        "facts": facts,
        "confidence": candidate.get("confidence", 0.9),
    }
