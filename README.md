# Free Coding Agents

A verified directory of AI coding agents, CLI assistants and IDE agents that are **genuinely
free to use** — free tier, free open-source or fair-source self-hosted, or free models — with
the route, the published limit, the models, the surfaces and the licence for every row.

Built with the **Directory Engine** shell: no hand-written HTML. `dist/` is generated from
`site.json` + `data/entities.json` + `engine.py`.

- Live: https://free-coding-agents.pages.dev
- Intended custom domain: `freecodingagents.com` (to attach once registered)
- Entity: coding agent / coding agents at `/coding-agents/{slug}/`
- Data: `data/entities.json` (written by `run.py`), rendered to `dist/`

## What "verified" means here

Every record carries dated proof. `engine.py` fetches each cited vendor page live on the run:

- `verify` fails the candidate when a cited page stops answering, **or** when the phrase that
  makes it free (e.g. "2,000 completions per month", "light quota to code with agents") is no
  longer present in the live text — so a vendor that withdraws its free tier drops out by itself;
- `extract` ships a fact only when **all** of that fact's quoted phrases are present on the page
  it cites; otherwise the fact is omitted and the surface renders "not published".
- Liveness: for open-source rows `verify` also reads the repository from the GitHub API and drops
  it when the repo is archived or has had no commit in three years; a repo with no commit in the
  last 12 months is kept but labelled `maintenance: stale` with its `last_commit` date. Vendor
  rows are re-proved live on every run (the free-tier page must still say so). Set `GITHUB_TOKEN`
  in CI so the repository reads are not rate-limited.

## Commands

```bash
python3 run.py            # discover -> verify -> extract -> data/entities.json
python3 build.py          # writes dist/
python3 verify_matrix.py  # links, JSON-LD, md twins, sitemap, feeds, guard rails
python3 -m unittest discover -s tests -v
```

Set `DIRECTORY_ENGINE_HOME=~/Projects/directory-engine` if the engine checkout is not an
ancestor of this folder.

## Layout

- `engine.py` — discover / verify / extract (the only per-site code)
- `data/sources/seed.json` — the curated candidate manifest: pages to probe, the claim phrase,
  and each fact with its value, source URL and quoted phrases
- `data/sources/discovery.json` — domains seen in the live HN discovery pass
- `site.json` — categories, fact vocabulary, answer block, telemetry dataset
- `DEPLOY.md` — Cloudflare Pages deploy, workflow secrets, custom domain steps
