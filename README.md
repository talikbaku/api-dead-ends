# api-dead-ends

[![Tests status](https://github.com/talikbaku/api-dead-ends/actions/workflows/test.yml/badge.svg)](https://github.com/talikbaku/api-dead-ends/actions/workflows/test.yml)
[![npm version](https://img.shields.io/npm/v/api-dead-ends)](https://www.npmjs.com/package/api-dead-ends)
[![MCP server](https://img.shields.io/badge/MCP-server-6E56CF)](#ai-agents-mcp-utcp)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)](#ai-agents-mcp-utcp)
[![UTCP](https://img.shields.io/badge/UTCP-manual-2E7D32)](#ai-agents-mcp-utcp)
![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)
[![Sponsor](https://img.shields.io/badge/sponsor-%E2%99%A5-db61a2)](https://github.com/sponsors/talikbaku)

**Find API endpoints that fail, are never called, or are missing from your OpenAPI spec — using the logs and metrics you already have.** CLI, MCP server, UTCP manual and Claude Code plugin.

**Website:** [talik.dev/api-dead-ends](https://talik.dev/api-dead-ends/)

OpenAPI vs real traffic: compares your spec (or your framework's route list) with request counts from your logs, APM or metrics, and finds unused API endpoints, endpoints not called in production, shadow APIs and zombie APIs — an API inventory from facts. No spec yet? Start with errors from the traffic alone, then add a spec or route list to see what is undocumented or never called. Timeouts need a duration field, "what changed today" needs hourly data. Local, never changes your code, zero dependencies, any language.

**Install** (Node.js 20+, no dependencies):

```bash
npx api-dead-ends init          # CLI: scans your repo and writes the next steps
npm install -g api-dead-ends    # or install it globally
```

Claude Code: `/plugin marketplace add talikbaku/api-dead-ends` → `/plugin install api-dead-ends@api-dead-ends-marketplace` · MCP clients: `npx -y api-dead-ends@0.6.0 mcp` ([setup for Claude Desktop, Cursor, VS Code, Windsurf, Codex, Gemini CLI, Zed](#ai-agents-mcp-utcp)) · also in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.talikbaku/api-dead-ends`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/talikbaku/api-dead-ends/main/docs/media/report-dark.svg">
  <img src="https://raw.githubusercontent.com/talikbaku/api-dead-ends/main/docs/media/report-light.svg" width="720" alt="api-dead-ends in a terminal: what changed today with the hour and minutes of a 5xx burst, recent 5xx spikes, endpoints with server errors, 5xx that look like a timeout, undocumented endpoints, endpoints not called in 30 days, and deprecated endpoints that are still called">
</picture>

## Don't want to read? Copy this into Claude Code or Cursor

```text
Set up api-dead-ends for me (https://github.com/talikbaku/api-dead-ends) — a local CLI and MCP server (never changes code) that compares my OpenAPI spec (or route list) with real traffic and lists endpoints with errors, endpoints not called in the window, and undocumented (shadow) endpoints.
1. Check Node.js >= 20 (22+ recommended); tell me how to install it if missing.
2. Claude Code: /plugin marketplace add talikbaku/api-dead-ends then /plugin install api-dead-ends@api-dead-ends-marketplace
   Cursor or another MCP client: add server "ade" = {"command":"npx","args":["-y","api-dead-ends@0.6.0","mcp"]}
3. Run detect_project, tell me which services, specs and traffic sources you found, and ask what's missing in one block.
4. Rules: never paste raw logs into the chat, never call non-GET endpoints in production, never call an endpoint "dead" — "not called" is only a hint.
Short docs: https://github.com/talikbaku/api-dead-ends/blob/main/llms.txt
```

## What it finds

| | Finding | Example |
|---|---|---|
| ✖ | **Broken** — share of 5xx per endpoint, plus endpoints with many client errors (4xx); `--error-count N` also catches busy endpoints with many 5xx under 1% | `POST /promo/apply` — 23% of calls end in 500 |
| ⏱ | **Looks like a timeout** — how long the 5xx took, when most of them took about the same 5 s or more (needs a duration field; `fetch` from Kibana, Elasticsearch or VictoriaLogs) | `POST /payments` — 5xx took 30–60 s |
| Δ | **What changed today** — 5xx up against the same hours before, the first hour with a jump and the busiest minutes (hourly table) | `POST /payments` — burst at 14:00 UTC, not a trend |
| ! | **Undocumented (shadow)** — called in production, missing from the spec | `GET /api/v1/products/{id}/reviews` — 34,507 calls |
| ○ | **Not called** in the window — with the window length and a confidence level | `POST /orders/{id}/repeat` — 0 calls in 30 days |
| ↓ | **Deprecated but still called** | `GET /legacy/catalog` — 6,826 calls |
| ▲ | **Recent spikes** — over the 5xx threshold in the last 7/3/1 days and ≥ 3× the days before, hidden by the period average | `POST /payments` — 2.4% 5xx in the last day vs 0.04% before |
| ⧉ | **Duplicates** — the same request several times per page load (`probe`), repeated POST/PATCH from one client (access logs) | `GET /api/me` ×3 on `/` |
| ∅ | **Not logged** — endpoints the ingress/APM sees but app logs miss (`coverage`), "do not log" settings in code (`logging-check`), and marked test requests on staging you can't find in your logs (`logging-probe`) | `location /health { access_log off; }` |

> [!NOTE]
> "Not called" is a hint, not a verdict: the endpoint may be used monthly, by a partner, by an old app version — or its traffic may not be logged. api-dead-ends recommends; a human decides.

## Why not just Datadog, Sentry or an AI?

- **Spec vs reality, without a platform.** Datadog can flag undocumented and unused endpoints too, with App and API Protection enabled and your spec uploaded. api-dead-ends does it locally from counts you export: no agent, no account.
- **Numbers come from code, not from a model.** Same input → same report. AI is optional, on top.
- **CI fails only on what's new** — a new undocumented endpoint or growing use of a deprecated one. Never on "not called".

**Verified on real production data:** Elasticsearch / Kibana / OpenSearch · VictoriaLogs with Kong gateway JSON access logs and a Rails route list as the spec. New in 0.6.0 and so far tested only on synthetic data (local Elasticsearch 8.19 and VictoriaLogs 1.57): request duration and two records per request.
**Built from vendor docs, feedback welcome:** Datadog APM & Logs · Prometheus / Thanos / Mimir / VictoriaMetrics · Loki · App Insights · CloudWatch · Athena · BigQuery · New Relic · Dynatrace · Splunk · nginx / Apache / JSON access logs · any CSV

```mermaid
flowchart LR
  src["Your logs / APM / metrics"] -->|"query → aggregated counts only"| use["usage table<br/>method · path · calls · status"]
  spec["OpenAPI spec<br/>or framework route list"] --> rep
  use --> rep{{"report<br/>by code, not LLM"}}
  rep --> md["report.md / .json"]
  rep --> ci["CI gate"]
  rep --> mcp["MCP → Claude Code, Cursor"]
```

## Quick start

Node.js 20+ (22+ recommended). No install, no dependencies.

```bash
npx api-dead-ends init
```

`init` scans your repo (services, languages, frameworks, specs), asks a few questions — Enter accepts the default — and writes `.api-dead-ends/NEXT-STEPS.md` with the exact commands for each service. It never changes your code.

**Only a browser login to Kibana?** `npx api-dead-ends fetch kibana --url "<Discover URL>" --service my-api --daily -o usage.csv` — a browser opens, you log in, and the export runs through your session (needs Playwright; nothing is saved).

**Something broke today? What changed:** fetch per hour, then compare today with the same hours on previous days:

```bash
npx api-dead-ends fetch victorialogs --url http://localhost:9428 --service gateway --days 3 --hourly --errors errors.json -o usage.csv
#   or: fetch kibana --url "<Discover URL>" --service my-api --days 3 --hourly --errors errors.json -o usage.csv
npx api-dead-ends report --usage usage.csv --spec openapi.json --include-today --errors errors.json --tz America/New_York --out report/
```

`--errors` reads only error-level records (or error-looking messages when there is no level field) from the traces of failed requests, skips trace ids shared by several requests (two records of one request — access and error record — are read once), and masks IDs and secrets; narrow it to your app with `--error-service app` and read [what is not masked](docs/MORE.md#what-is-not-masked) before using it on production. Do your logs write two records per failed request (an access record and an error record)? `fetch` warns when 5xx records outnumber requests about 2:1; add `--access-filter 'message.keyword:"<text of the access record>"'` (Kibana) or a LogsQL filter (VictoriaLogs) so each request is counted once ([two records per request](docs/MORE.md#two-records-per-request)). One gateway serving several APIs? Add `--host api.example.com` (`fetch victorialogs` warns when it sees several hosts).

The report then says which endpoints got 5xx today and **the first hour with a jump** (in your time zone too — compare with your release time; a one-hour burst is labelled "not a trend", and the error texts add the busiest minutes), **how long the 5xx took** ("looks like a timeout" when most took the same 5 s or more; needs a duration field, detected by `fetch`), total traffic and peak req/s against the same hours before, endpoints whose **calls and 5xx went up together** (retries, client loops), new and vanished endpoints, and the **error texts** behind the 5xx (from the same traces, IDs masked).

**Need a load test with the same mix?** [logs2k6](https://github.com/talikbaku/logs2k6) (early, v0.2) turns this hourly `usage.csv` into a k6 script with the real endpoint mix and the peak-hour rate. Hourly tables come from `fetch kibana|victorialogs`, `convert accesslog`, `query`/`convert prometheus` and `query`/`convert datadog-apm` with `--hourly` ([Datadog per hour](docs/SOURCES.md#datadog-apm-metrics-per-hour)).

**Already have an export** from Kibana, Datadog, Prometheus…? Two commands:

```bash
npx api-dead-ends convert elasticsearch kibana-response.json --spec openapi.json -o usage.csv
npx api-dead-ends report --usage usage.csv --spec openapi.json --days 15 --out report/   # the spec can be JSON or YAML
```

**No logs?** Today the tool needs some traffic data — at least nginx/Apache access logs. Options: [no logs](docs/MORE.md#no-logs-at-all).

**Open the HTML report:** `report --out` also writes `report.html` — tabs per finding, and 30/7/3/1-day windows when the usage table has days (`convert … --daily`).

**Front end:** `npx api-dead-ends probe https://your-site --spec openapi.json` opens the site in a browser (needs Playwright) and finds calls sent several times per page, broken and slow calls.

**No OpenAPI spec?** Leave `--spec` out: the report then covers errors, timeouts and changes, but not undocumented or not-called endpoints ([example](examples/report-no-spec/report.md)). For those, ask your framework for its route list (`rails routes`, `flask routes`, Spring `/actuator/mappings`, Gin debug output, Laravel `route:list`…):

```bash
bin/rails routes | npx api-dead-ends spec from-routes - -o openapi.json   # pipe it: nothing raw is saved
npx api-dead-ends spec from-routes routes.txt -o openapi.json
npx api-dead-ends spec from-next ./web -o openapi.json        # Next.js app/ and pages/api
```

> **Route dumps can contain secrets.** `rails routes` prints the configuration of mounted apps; with Action Cable mounted that can include the Redis URL **with its password**. Pipe the output as above instead of saving it to a file. `spec from-routes` keeps only METHOD + path, drops anything with a query string or a URL, and only counts the lines it did not recognise — it never prints them.

Route-derived specs list PUT and PATCH for the same handler (Rails `resources`); the report counts such a pair as one operation (`PUT|PATCH`). `--twins on|off` overrides it.

**E2E coverage on staging.** Run the report right after your end-to-end suite to see which API operations it never reached:

```bash
npx api-dead-ends report --usage usage.csv --spec openapi.json --e2e --out report/
```

An operation counts as covered only when at least one response was not 401, 403 or 404 (`--e2e-ignore` changes the list), so denial tests and wrong URLs do not hide gaps. Today's rows are counted. The report lists covered operations, operations reached only with 401/403/404, and operations never called.

**♥ Useful? [Sponsor it on GitHub](https://github.com/sponsors/talikbaku)**: monthly or one-time, it pays for fixes and new sources.

## Example report

From the synthetic demo in [`examples/`](examples/) — [full report](examples/report/report.md), and the same traffic [without a spec](examples/report-no-spec/report.md):

```text
## Summary
- 5 endpoints with server errors (5xx ≥ 1% of calls and ≥ 10 responses, or ≥ 500 responses at any share) — and 406 more 5xx on 2 endpoints below that threshold.
- 5xx that look like a timeout on POST /payments (30–60 s): at least 80% of their 5xx took about the same time.
- 2 recent spikes: 5xx over the threshold in the last days and ≥ 3× the days before.
- 1 endpoint with many client errors (4xx other than 401/404 ≥ 10%).
- 3 undocumented endpoints called (not in the spec).
- 3 endpoints not called in 30 days, 2 rare, 2 deprecated but still called. Confidence: low.

## 5xx up today
- POST /payments: 65 × 5xx (before 3), first hour with a jump 14:00 UTC — burst in one hour, not a trend;
  95% of 5xx between 14:31 and 14:34 UTC (2026-11-24)
```

## By role

| You are | You ask | Look at |
|---|---|---|
| QA / SDET | Which endpoints return 5xx in real traffic? Which have no traffic at all? | Server errors · Client errors · Not called |
| Backend | What does my API actually serve before I refactor or deprecate? | Not called · Deprecated but still called |
| DevOps / SRE | Can I get this from the Prometheus / Loki / ES I already run, with no agent? | `query prometheus --preset …`, `query loki` |
| AppSec | Which undocumented endpoints do real clients hit? Any debug paths answering 200? | Undocumented (flags debug/admin paths) |
| Analyst | Where does the spec differ from reality? | Undocumented · Not called |
| Product | Which features' endpoints does nobody use? | Not called (with confidence) |
| Small team, no logs | What can I get today? | Access logs → `convert accesslog`; see [no logs](docs/MORE.md#no-logs-at-all) |

## AI agents (MCP, UTCP)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/talikbaku/api-dead-ends/main/docs/media/claude-dark.svg">
  <img src="https://raw.githubusercontent.com/talikbaku/api-dead-ends/main/docs/media/claude-light.svg" width="720" alt="Claude Code with the api-dead-ends plugin, asked what broke on 24 November. Answer: POST /payments broke and it looks like a timeout. 5xx errors a day went from 2.5 to 65, starting with a 3-minute burst at 14:31 UTC; 60 of 65 failures took 30–60 s; 3 endpoints had no calls in 30 days, which is not proof they are dead">
</picture>

<sub>A real Claude Code run with the plugin (0.6.0) on the synthetic Shop API from `examples/`; its answer condensed into cards, same numbers.</sub>

**Claude Code plugin** (MCP server + a skill with guardrails):

```
/plugin marketplace add talikbaku/api-dead-ends
/plugin install api-dead-ends@api-dead-ends-marketplace
```

The marketplace entry installs the plugin from the release tag (`v0.6.0`), not from the main branch.

**Any MCP client** — pick yours (same local server everywhere; it runs on your machine under your user, nothing is hosted):

<details>
<summary><b>Claude Code</b></summary>

The plugin above is the easiest. MCP server only, in every project:

```bash
claude mcp add --scope user ade -- npx -y api-dead-ends@0.6.0 mcp
```

</details>
<details>
<summary><b>Claude Desktop</b></summary>

Settings → Developer → Edit Config (`claude_desktop_config.json`), then restart:

```json
{ "mcpServers": { "ade": { "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>
<details>
<summary><b>Cursor</b></summary>

`~/.cursor/mcp.json` (all projects) or `.cursor/mcp.json` (one project):

```json
{ "mcpServers": { "ade": { "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>
<details>
<summary><b>VS Code (Copilot agent mode)</b></summary>

`.vscode/mcp.json` in your project — note the key is `servers`:

```json
{ "servers": { "ade": { "type": "stdio", "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>
<details>
<summary><b>Windsurf</b></summary>

`~/.codeium/windsurf/mcp_config.json`:

```json
{ "mcpServers": { "ade": { "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>
<details>
<summary><b>Codex CLI</b></summary>

`~/.codex/config.toml`:

```toml
[mcp_servers.ade]
command = "npx"
args = ["-y", "api-dead-ends@0.6.0", "mcp"]
```

</details>
<details>
<summary><b>Gemini CLI</b></summary>

`~/.gemini/settings.json` (all projects) or `.gemini/settings.json` (one project):

```json
{ "mcpServers": { "ade": { "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>
<details>
<summary><b>Zed</b></summary>

`settings.json`:

```json
{ "context_servers": { "ade": { "command": "npx", "args": ["-y", "api-dead-ends@0.6.0", "mcp"] } } }
```

</details>

Always keep the version pinned (`@0.6.0`), never a bare `npx api-dead-ends`. On Windows, if the client cannot start `npx`, use `"command": "cmd", "args": ["/c", "npx", "-y", "api-dead-ends@0.6.0", "mcp"]`. The server is called `ade` everywhere, so tool names match the Claude Code plugin.

Seven tools: `detect_project`, `setup_plan`, `build_query`, `spec_from_routes`, `analyze_usage` read inside the working directory; `init` and `write_report` write only `api-dead-ends.config.json` and files under `.api-dead-ends/` (never your code, never an existing file outside it).

**UTCP**: no server needed — `npx api-dead-ends utcp` prints a UTCP manual with the read-only tools (detect, plan, query, spec, analyze) that call the CLI directly. Register it as a `cli` call template in any UTCP client (requires utcp-cli 1.1.3 or newer; tested with utcp 1.2.0 + utcp-cli 1.1.5).

Any other chat assistant: paste [`prompts/any-ai.md`](prompts/any-ai.md) with your `report.json`. Details: [docs/MCP.md](docs/MCP.md).

## Safe by default

- **Aggregates only.** The tool reads counts per method + path + status. Raw log lines, IPs, tokens and request bodies never enter it; IDs and token-like path segments are folded to `{id}`, query strings dropped.
- **No network by default.** It prints queries; you run them with your own access. Exceptions you start yourself: `fetch elasticsearch` (your read-only key), `fetch kibana` (your browser login), `fetch victorialogs` (your VictoriaLogs URL; read-only LogsQL), `probe <url>` (a browser on the site you name), and `logging-probe send --url` (marked test requests to the staging URL you name; GET/HEAD only unless you add two explicit flags, rate-limited, no redirects followed).
- **Nothing changes your code.** `init` writes a config and next steps, never overwrites, and keeps raw exports out of git.
- **Traffic is untrusted.** Paths from logs are escaped in reports; MCP output and `report --json --data-only` wrap them in an untrusted-data envelope, percent-encoded, with error texts left out unless you add `--include-error-texts`. Words in undocumented paths (customer slugs, names) are folded to `{word}` (`--words fold|hide|show`). [docs/SECURITY.md](docs/SECURITY.md)

## CI gate

```bash
npx api-dead-ends report --usage usage.csv --spec openapi.json --write-baseline baseline.json   # once
npx api-dead-ends report --usage usage.csv --spec openapi.json --baseline baseline.json --fail-on new-shadow,deprecated-growth
```

Exit codes: `0` ok · `1` check failed · `2` bad input.

## Try the demo

```bash
git clone https://github.com/talikbaku/api-dead-ends.git && cd api-dead-ends
node bin/api-dead-ends.mjs report --usage examples/shop-usage-hourly.csv --spec examples/shop.openapi.json --errors examples/shop-errors.json --error-count 500 --out /tmp/report   # then open /tmp/report/report.html
node bin/api-dead-ends.mjs report --usage examples/shop-usage-hourly.csv --errors examples/shop-errors.json --error-count 500 --out /tmp/report-no-spec   # no spec: traffic only
```

All data in `examples/` is synthetic.

## Limits

- **Window.** Logs often keep 7–30 days; monthly jobs may not show up. Confidence: low < 35 days, medium < 90, high ≥ 90. APM metrics keep months — prefer them for "not called".
- **Coverage.** Traffic that bypasses the logged layer, or endpoints that don't log, are invisible.
- **Verified sources.** Elasticsearch/Kibana and VictoriaLogs (Kong JSON access logs) are verified on real production data, except the 0.6.0 queries for request duration and two records per request (synthetic data on local servers so far); the other adapters are built from vendor docs — please report parsing problems.

## Family

Tools for QA from real traffic, each standalone. All of them on [talik.dev](https://talik.dev/):

- [curl2k6](https://github.com/talikbaku/curl2k6) — a curl, HAR file, Postman collection or OpenAPI spec → a k6 load test and a regression check ([site](https://talik.dev/curl2k6/))
- [logs2k6](https://github.com/talikbaku/logs2k6) — hourly production traffic → a k6 load test with the real endpoint mix and peak rate, or stepped above it for a stress test ([site](https://talik.dev/logs2k6/) · [npm](https://www.npmjs.com/package/logs2k6))
- **api-dead-ends** — the same traffic vs your OpenAPI spec: endpoints that fail or spike, are never called, undocumented (shadow) or deprecated but still used ([site](https://talik.dev/api-dead-ends/) · [npm](https://www.npmjs.com/package/api-dead-ends))

## More

**Status:** v0.6.0. [docs/MORE.md](docs/MORE.md) — all flags, thresholds, path templating, framework route lists, no-logs options, FAQ · [docs/SOURCES.md](docs/SOURCES.md) — every source · [docs/MCP.md](docs/MCP.md) · [docs/SECURITY.md](docs/SECURITY.md) · [CHANGELOG.md](CHANGELOG.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [ACCESSIBILITY.md](ACCESSIBILITY.md)

**Try it on your traffic and tell me what broke** — [open an issue](https://github.com/talikbaku/api-dead-ends/issues). Useful? ⭐ Star the repo.

[MIT](LICENSE) © 2026 Talat Gurbanbayov
