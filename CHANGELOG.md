# Changelog

## 0.5.0 — 2026-12-17

- **Datadog APM per hour:** `query datadog-apm --hourly` prints the trace-metric query with 1-hour buckets (`rollup(sum, 3600)`, whole hours, at most 62 days because Datadog returns up to 1,500 points per series; default 14 days), and `convert datadog-apm … --hourly` writes one row per endpoint, hour and status (`method,path,calls,first_seen,last_seen,status,day,hour`). This is the hourly table [logs2k6](https://github.com/talikbaku/logs2k6) needs for the peak-hour rate, and it enables "What changed today". `convert --hourly` refuses responses with longer buckets instead of putting a day's calls into one hour. `--metric` hints name `trace.http.server.request.hits`. Built from Datadog docs, not yet verified on a real account.
- **Datadog APM route names:** `resource_name` parameters keep their name in OpenAPI form: `GET /api/v1/categories/:slug` → `/api/v1/categories/{slug}`, `{order_id}` stays `{order_id}` (was `{id}`). Datadog-normalised `_id_`, and an ID name at the end of a resource (`_id`, `_order_id`, `_uuid`: tag normalisation drops the trailing `_`), become `{id}`; other forms such as `{id:\d+}` or `{*path}` also become `{id}`. A trailing `_search`, `_bulk` or `_internal` stays a literal segment, and with `--spec` no literal segment of the spec is ever folded, so a real route is not reported as "not called".
- **CI baselines keep working:** `report --baseline` treats parameter names as equal, so a shadow endpoint now keyed `GET /api/v1/categories/{slug}` matches a baseline written before with `{id}`. No need to regenerate the baseline after upgrading.
- `query --days` takes only a whole number of days from 1 to 3650 (before, `--days abc` or `--days -5` printed a broken or future `from=` in the shell command).
- Security: `--words hide` (the default for MCP and UTCP) turns a parameter name that is not in the spec into `{id}`, so a Datadog `resource_name` cannot carry text into agent output.
- Security: the Node.js check asks for the December 2026 security releases (22.24.0 / 24.24.0 / 26.15.0).

## 0.4.1 — 2026-11-30

- MCP: every tool schema is strict (`additionalProperties: false`) and every parameter has a description; unknown or misspelt arguments are refused with an error instead of being ignored.
- **Security, MCP:** every argument is checked against its schema (type, enum, range, required) before a tool runs. `days` must be a whole number from 1 to 3650: before, text in `days` from a prompt-injected agent could land inside the shell commands that `build_query` and `setup_plan` print (since 0.3.0; CLI and UTCP were not affected). Non-object `arguments` are refused; echoed key names are cleaned of invisible characters.
- Website: https://talik.dev/api-dead-ends/ (`homepage` in package.json, README, llms.txt).
- `funding` in package.json and `.github/FUNDING.yml`: a one-time support link (`npm fund api-dead-ends`).

## 0.4.0 — 2026-11-29

Based on a field report from a team that ran 0.3.0 on production and staging gateway logs (VictoriaLogs, Kong JSON access logs, a Rails route list as the spec).

- **E2E coverage:** `report --e2e` lists API operations an end-to-end run never reached. Covered only by a response other than `--e2e-ignore` (default 401, 403, 404; 5xx counts as covered); buckets: covered / only ignored codes / never called / status unclear. Counts today's rows. In report.md, report.html (new tab), report.json and the terminal summary.
- **PUT/PATCH twins:** for route-derived specs the same-path PUT and PATCH are one operation `PUT|PATCH`, so a client that only sends PATCH does not make PUT look "not called". `--twins on|off` overrides.
- **Words in undocumented paths:** `--words fold|hide|show`. CLI default `fold` (a path position with 3+ different words becomes `{word}`); MCP and UTCP default `hide`; `show` is the 0.3.0 behaviour. Words in the spec are never folded; "possibly separate routes" show words that are not in the spec as `{word}`. Old baselines still match folded paths.
- **Several hosts behind one gateway:** `fetch victorialogs --host a,b` (`--host-field`); without it, a warning when the host field has more than one value.
- **Today:** the partial day that was left out is named in the terminal summary, report.md, report.html and report.json (`window.excludedToday`), not only on stderr.
- **Agents:** MCP `analyze_usage` / `write_report` and `report --json --data-only` (or `--out DIR --data-only` → `report.agent.json`) return an untrusted-data envelope with percent-encoded paths; error texts only with `--include-error-texts` / `includeErrorTexts`. `analyze_usage` leaves today out like `write_report` (`includeToday`), and takes `words`, `twins`, `e2e`. UTCP `analyze_usage` uses the data-only report.
- **Security, `--errors`:** reads only error-level records (or error-looking messages without a level field; `--error-level error|warn|any`, `--error-match`), optionally only from `--error-service a,b`, and skips trace ids shared by several requests (a client-chosen `traceparent` cannot pull other requests' logs in). VictoriaLogs and Kibana.
- **Security, masking:** Ruby `"key"=>"value"`, quoted `key: "two words"`, list and object values (`password=[x]`, Django `QueryDict`, Node `util.inspect`), `user[password]=`, `password%3D`, escaped JSON, PEM private keys and more secret key names; lines cut to 4 KB and secret keys found by one bounded linear scan (a crafted line cannot make masking slow); report text strips bidi, invisible format and Unicode tag characters like the masking does. What is not masked is documented (docs/MORE.md).
- **Security, route lists:** `spec from-routes -` reads stdin, so `bin/rails routes | api-dead-ends spec from-routes - -o openapi.json` needs no saved dump (with Action Cable mounted, `rails routes` prints the Redis URL with its password — README warning). Only METHOD + path is kept; entries with a query string, a URL, quotes or spaces are dropped; unrecognised lines are counted, never printed. Rails mount lines keep `ANY /path` only (checked before any other rule, so text in a mount's config never becomes a route); paths with `@` are dropped.
- **Security, files and code loading:** `probe` and `fetch kibana` load Playwright only from `API_DEAD_ENDS_PLAYWRIGHT` (absolute path) or from where api-dead-ends is installed, never from the current folder. `init` writes every file through the symlink-safe writer (temp file + rename) and refuses a symlinked `.api-dead-ends/<service>` folder.
- **Supply chain:** every printed command (NEXT-STEPS.md, AGENT.md, MCP `setup_plan`) is pinned: `npx api-dead-ends@0.4.0`. The Claude Code marketplace installs the plugin from tag `v0.4.0` instead of the main branch. docs/SECURITY.md shows how to verify the npm tarball against the tag.
- **Security, network:** `fetch elasticsearch` no longer follows redirects (they would re-send `ES_API_KEY`), needs an http(s) URL and refuses the key over plain http to anything but localhost, like `fetch victorialogs`.
- **Security, UTCP:** the manual uses bare `UTCP_ARG_…` placeholders; wrapping them in single quotes undid utcp-cli's own quoting (GHSA-33p6-5jxp-p3x4). Requires utcp-cli 1.1.3 or newer.
- **Node note:** commands that use the network (`fetch`, `probe`, `logging-probe send`) and the MCP server say when Node lacks the latest security release (below 22.23.5 / 24.22.3 / 26.13.1, or end-of-life 20/23/25); other commands stay quiet. `API_DEAD_ENDS_NO_NODE_NOTE=1` hides it. The 0.3.0 Brotli check missed Node 25 and 26 and named the wrong fixed versions.
- **Reviews:** security review of all changes and an audit of vulnerabilities published Aug 29 – Nov 29, 2026; findings fixed with regression tests (see docs/SECURITY.md). CI: checkout v7.0.1, setup-node v7.1.0, no persisted credentials, Node 20/22/24/26.
- **Breaking for scripts:** `report.json` `schemaVersion` is 2 (twins as `PUT|PATCH`, folded `{word}` paths, `window.excludedToday`, optional `e2e` and `folded`); MCP `structuredContent` of `analyze_usage` / `write_report` is the envelope. Rails NEXT-STEPS use the stdin pipe.

## 0.3.0 — 2026-11-27

- YAML OpenAPI/Swagger specs are read everywhere a spec is read (CLI, MCP, `init`), with a built-in zero-dependency YAML reader: anchors and merges with an expansion cap, `__proto__` refused, errors give the line but never quote the file. Supports explicit `? key` entries (PyYAML output), block/flow scalars, core tags (`!!int`, `!!bool`, `!!map`, `!!seq`…; a value or collection that does not fit its tag is an error); flow-style specs that fail report the YAML reason and line; aliases are capped by nodes, characters and depth.
- `logging-probe send` / `verify`: the active logging check for staging. One marked GET/HEAD per spec operation (marker in `X-ADE-Probe`, User-Agent and `?ade_probe=`), rate-limited, no redirects followed, every URL kept on the `--url` host; `--dry-run`, `--header` (`$NAME` anywhere in the value read from the environment, values never stored), `--base-path`; paths with `.`/`..` segments are not sent; `-o` is checked before sending. Hosts that do not look like staging (only subdomain labels count, never the TLD or registrable domain; private IPs too) need `--target-is-staging` (or a confirmation in a terminal); writes need `--include-writes --i-understand-this-is-staging`, plus `--target-is-staging` on a host that does not look like staging (or a private IP), and are never sent to a host with "prod" in its name. Then search any app-log export for the markers → logged / NOT logged / answered by gateway/auth / not reached / unknown, with the file each marker was found in. `logging-check send|verify` now points to `logging-probe`; `logging-check` fails on a missing folder.
- Security: reviewed with Anthropic's `/security-review` (no findings) and an audit against vulnerabilities published Aug 27 – Nov 27, 2026; fixed YAML alias amplification, a spec `basePath` moving probe requests to another host, terminal escapes from spec paths; YAML quadratic-time quoted scalars and comment rescans; a final review: staging check (TLD/apex/private IPs), `..` in spec paths, an unquoted `--header` token echoed in an error, escape sequences from a run manifest in `verify`; `logging-probe send` uses `node:http` (no response decompression, see CVE-2026-111497) and warns on unpatched Node; `--write-baseline` and `--duplicates` use the symlink-safe writer; `operationId` limited to a 200-character string; CI actions pinned by SHA.
- `server.json` for the official MCP Registry; published there as `io.github.talikbaku/api-dead-ends` (see docs/MCP.md).
- README headings without emoji (screen readers read them aloud); `funding` removed from package.json (GitHub Sponsors is not set up).
- `report.html`: the 5xx share says "over threshold" / "below threshold" next to the number (not colour only); short sparkline labels (total, peak day, last N days); font sizes in rem; Windows High Contrast (`forced-colors`) styles. Checked with axe-core (0 violations), a keyboard run and Chromium forced-colours emulation.
- `report.md` has per-day tables (calls and 5xx) for endpoints with 5xx or spikes; `report.json` gets `perDay` for every endpoint when the data has days.
- `-o -` writes to stdout for every command (no file named `-`); `spec from-*` and `convert -o` now write through the same symlink-safe writer as the rest; clearer errors when the target is a directory or a symlink.
- `init`: NEXT-STEPS no longer says `probe` is unavailable; a warning when `--source` is not what the service's manifests show.
- README badges have meaningful alt text; Node badge added.
- The UTCP manual version follows the package version; a test checks every pinned version in the docs and the plugin manifest.
- `report.html` accessibility: WAI-ARIA tabs with arrow keys, Home and End; Overview tiles and "Look at first" rows are keyboard buttons; focus kept after redraws; visible focus outline; table captions and header scope; text alternative for sparklines; `aria-pressed` on the time window; text colours raised to WCAG AA 4.5:1 in light and dark mode (checked with axe-core: 0 violations). See ACCESSIBILITY.md.
- GitHub community files: code of conduct, contributing, issue and PR templates, accessibility statement.

## 0.2.0 — 2026-11-26

- `init`: step-by-step setup wizard (interactive, `--yes`, `--json`, `--dry-run`); scans polyglot repos per service.
- `spec from-routes`: OpenAPI from framework route lists (Rails, Flask, Django, Spring, Gin, Echo, Fiber, Laravel, Express, Next.js `[id]`).
- Reports: summary block, server errors with threshold rule, 5xx below threshold, client errors, undocumented incl. words on parameters, debug/admin path flags, terminal summary.
- MCP server (`mcp`), Claude Code plugin with the `api-health` skill, UTCP manual (tested with the UTCP Python client), prompt for any AI.
- Security hardening after review: confined MCP file access, sanitised traffic data, validated shell values, ReDoS and gzip-bomb protection.
- Per-day usage (`--daily`), 30/7/3/1-day windows and recent 5xx spikes; self-contained `report.html`.
- `probe <url>`: front-end API calls sent several times per page load, broken and slow calls, spec coverage (Playwright, optional).
- Duplicates: repeated POST/PUT/PATCH/DELETE from one client in access logs (`convert accesslog --duplicates`).
- Not logged: `coverage` (ingress/APM vs app logs) and `logging-check` (explicit "do not log" settings in code and config).
- VictoriaLogs source (LogsQL); Nuxt detection.
- "What changed today" (`--hourly`): today vs the same hours on previous days, first error hour, traffic changes; error texts behind 5xx via traces (`fetch kibana --errors`); `--tz`; spikes compare with the days before; `--include-today`.
- `fetch kibana`: export through a browser login to Kibana (no ES URL or API key needed).
- `fetch victorialogs`: VictoriaLogs over HTTP (read-only LogsQL); method/path/status/trace fields detected from the data (Kong, APISIX, nginx, Envoy, OpenTelemetry names); IDs folded on the server; `--hourly`, `--errors` (error texts from app logs in the same traces), `--tenant`, `VL_AUTH`.
- What changed: peak req/s today vs before, "calls and 5xx up together"; the last hour of an export made mid-hour is not compared.
- After review: "before" averaged per hour over the days that have it (partial first day no longer halves it); error-text failures no longer lose the usage table; error texts look in all services of the same traces and ignore placeholder trace ids; masking covers JWTs, credentials, query strings, IPs and long tokens; Prometheus hourly/daily points labelled by the start of their step; numeric flags validated; HTML opens on "What changed today" when 5xx went up.
- `spec from-next`: Next.js routes from `app/**/route.*` and `pages/api`.
- MCP write tools `init` and `write_report` (only the config and `.api-dead-ends/`); per-command `--help`.
- Node.js 20+ (22+ recommended).

## 0.1.0 — 2026-11-20 (not released)

- Core: usage table, path templating, classes (used, rare, not seen, deprecated in use, shadow, noise), report.md/json, CI baseline, 16 source adapters.
