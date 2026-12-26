# api-dead-ends — more

Everything that does not fit on the front page. Back to [README](../README.md).

## Setup with `init`

```bash
npx api-dead-ends init
```

`init` runs in your repository root and:

1. **Scans** the repo (read-only): services, languages, frameworks, OpenAPI files, hints like `dd-trace`, `prometheus`, `elasticsearch` in your manifests and compose files. Monorepos with several languages give one entry per service.
2. **Asks** a few questions — press Enter to accept the default in brackets:
   - where your traffic is (Elasticsearch/Kibana, Datadog APM or Logs, Prometheus, Loki, App Insights, CloudWatch, New Relic, Dynatrace, Splunk, access log files, any CSV, or nothing yet);
   - which services to include and their names in that tool;
   - the OpenAPI file (JSON or YAML) for each service, or a route list file if there is no spec;
   - the window in days;
   - whether to write instructions for your AI assistant.
3. **Writes** `api-dead-ends.config.json` and `.api-dead-ends/NEXT-STEPS.md` with the exact commands for every service. It never changes your code and never overwrites files without `--force`.

Then follow `NEXT-STEPS.md`. For most sources it is three commands: print the query → run it in your tool and save the response → `convert` and `report`.

`init --help` lists all flags. For Elasticsearch there are three ways: `--access kibana` — a browser opens, you log in to Kibana and the export runs through your session (needs Playwright; the default when `init` asks); `--access api-key` — pulls directly with a read-only key in `ES_API_KEY`; `--access paste` — the tool prints a query, you run it in Kibana Dev Tools and save the response (the default with `--yes` and no `--url`). Without a terminal, `init` refuses to guess: pipe answers (one per line) or add `--yes`.

### Already have an export?

If a colleague already saved the response from Kibana, Datadog, Prometheus… skip `init`:

```bash
api-dead-ends convert elasticsearch kibana-response.json --spec openapi.json -o usage.csv
api-dead-ends report --usage usage.csv --spec openapi.json --days 15 --out report/
```

`--days` is the length of the export window; without it the report says "unknown window" when the source has no dates.

Non-interactive (CI, scripts, AI agents):

```bash
api-dead-ends init --yes --source datadog-apm --service orders --days 90   # defaults + flags, writes files
api-dead-ends init --yes --source accesslog --service accounts --routes routes.txt --logs access.log   # no spec + log files
api-dead-ends init --yes --json --dry-run --source elasticsearch    # plan as JSON, writes nothing
```

### No OpenAPI spec?

Ask your framework for its route list and build a spec from it — no code parsing involved:

| Framework | Command | Then |
|---|---|---|
| Spring Boot | `curl localhost:8080/v3/api-docs > openapi.json` (springdoc) or `/actuator/mappings > routes.json` | use it / `spec from-routes` |
| FastAPI | `curl localhost:8000/openapi.json > openapi.json` | use it |
| Django | `python manage.py show_urls > routes.txt` | `spec from-routes` |
| Flask | `flask routes > routes.txt` | `spec from-routes` |
| Rails | `bin/rails routes \| api-dead-ends spec from-routes - -o openapi.json` (pipe it; see below) | done |
| Laravel | `php artisan route:list --json > routes.json` | `spec from-routes` |
| Gin | the `[GIN-debug] GET /x --> …` lines at startup → `routes.txt` | `spec from-routes` |
| Echo / Fiber / Hono | print `e.Routes()` / `app.GetRoutes()` / `app.routes` as JSON | `spec from-routes` |
| Express 4 | `express-list-endpoints(app)` as JSON | `spec from-routes` |
| NestJS / Fastify / ASP.NET | Swagger JSON endpoint | use it |
| anything | lines like `GET /users/{id}` | `spec from-routes` |

```bash
api-dead-ends spec from-routes routes.txt -o openapi.json
some-route-command | api-dead-ends spec from-routes - -o openapi.json   # - reads stdin (up to 20 MB)
```

**Route dumps can contain secrets.** Some route lists print the configuration of mounted apps: `rails routes` with Action Cable mounted can show the Redis URL with its password. Pipe the command into `spec from-routes -` instead of saving the output. `spec from-routes` keeps only METHOD + path; it drops entries with a query string, a URL (`://`), quotes or spaces, and prints only how many lines it did not recognise, never their text.

**PUT/PATCH twins.** Route lists (Rails `resources`, Laravel, Flask) list PUT and PATCH for the same handler. For a route-derived spec the report merges them into one operation `PUT|PATCH`, so a client that only sends PATCH does not make PUT look "not called". `--twins on` merges them for a hand-written spec too; `--twins off` keeps them apart.

## Classes and thresholds

| Class | Meaning |
|---|---|
| server errors | ≥ 1% **and** ≥ 10 responses are 5xx (`--error-share`, `--error-min`), **or** at least `--error-count N` 5xx at any share (off by default; for busy endpoints where many 5xx stay under 1%, marked "over by count"); smaller 5xx counts are listed separately. 5xx on undocumented paths are listed here too, marked "not in the spec" |
| client errors | ≥ 10% of calls end in 4xx other than 401/404 (validation, conflicts) |
| possibly separate routes | a word in the path (`/orders/export`) landed on a parameter (`/orders/{id}`): check whether it is its own route |
| `not_seen` | no calls in the window — a hint, **not a verdict**: it may be rare, or its traffic may not be logged |
| `rare` | fewer than `--rare` calls (default 100) |
| `deprecated_in_use` | marked `deprecated` in the spec but still called |
| shadow | called, but missing from the spec (path or method) |
| `used` | everything else |

Noise is set aside: `OPTIONS`/`HEAD` preflights, scanners (`/wp-*`, `/.env`), and unknown paths that only ever returned 404/405.

`report --out DIR` writes `report.md` and `report.json`; `report --json` prints the JSON (`schemaVersion` 2 since 0.4.0: twins appear as `PUT|PATCH`, folded paths contain `{word}`, `window.excludedToday` names the partial day that was left out).

**Without a spec.** `report --usage usage.csv` (no `--spec`; MCP: neither `spec` nor `routes`) builds the endpoint list from the traffic itself, like `spec from-routes` does from a route list. Preflight, scanner paths and paths that only answered 404/405 stay noise. The report is labelled "traffic only, no spec": server errors, 5xx durations, spikes and "What changed today" work as usual; undocumented, not-called and deprecated sections are left out (they need a spec), and `--e2e`, `--baseline`, `--write-baseline` are refused. Nothing is ever "not called" without a spec. At most 5,000 endpoints are kept: endpoints with 5xx first, then new ones (seen only on the last day or hour of the table; about 10% of the cap, so thousands of one-off paths cannot push out the busy endpoints), then the busiest. How many more were left out, and their requests, is said in the terminal, report.md, report.html and saved as `api.omittedEndpoints` / `api.omittedRequests` in report.json; their requests still count in `totals.requests`. With no spec every word in a path is unknown, so `--words fold` (the CLI default) folds a position only when it holds 20 or more different words (customer slugs), not 3 — a few customer words can stay readable, so pass `--words hide` before you share those files (the report then says that routes may be merged, report.json keeps `api.words`, and noise is listed as counts only in report.md, report.html and report.json). `--data-only` without `--words` hides words for **every** output of that run — stdout, stderr (notes, terminal summary, NEW SHADOW lines), report.md / report.json / report.html and the agent JSON — since an agent may read any of them; an explicit `--words` applies to all outputs. In the same way error texts (`--errors`) stay out of every output of a `--data-only` run (report.md, report.json, report.html and the agent JSON show counts and minutes only) unless you add `--include-error-texts`. Every output (report.md, report.json, `--json`, report.html, the agent JSON) reads errors.json through an allow-list of the fields the tool writes: other keys of a hand-edited file are dropped, the file's `note` is replaced by a note built from validated fields (`basis`: window, traces per endpoint, level filter, services, whether 5xx are distinct trace ids; `twinTraces`), and `since` is kept only as "last N h" or an ISO date. Service names are shown only without `--data-only` and `--words hide`; otherwise as a count ("2 services"). The note also says why the 5xx count of an error-text section can differ from the Server errors table (its own time window). A baseline written with `--write-baseline` under `--data-only` stores hidden words (`{word}`); a `{word}` segment matches the literal words of a baseline written without it, so comparing an older baseline in a `--data-only` run gives no false NEW SHADOW, and a hidden-words baseline matches runs that show or fold the words (parameter names do not matter either: `{tenant}` = `{id}`). Baselines are written with `schemaVersion: 2`. Keys are compared exactly, then with parameter names as `{id}` (two verbs must be equal: `{id}:archive` ≠ `{id}:purge`; only a baseline from before 0.6.0, `schemaVersion` < 2, lets a run's `{id}:archive` match its bare `{id}`, and its `7:run` is read as `{id}:run`; its area and risky words such as `healthz`, `status` or `debug` may also match `{word}`, as 0.5.0 folded them; what its `{word}` may stand for is decided with 0.5.0's spec words (whole segments), everything else with today's), then — only when one side has `{word}` — segment by segment by the `--words hide` rules: a `{word}` matches whatever hiding turns into it, two literal segments must be equal (also percent-decoded), so a new undocumented route next to a known one is still new. The cost of hiding: a `{word}` in a baseline also covers a new sibling at that position that hides to the same thing (`/api/{word}/export` covers a new `/api/zz-shop/export`). Agent output (MCP, the agent JSON of `--data-only`) hides words by default: there every word that is not spec vocabulary, a common area name or a risky developer word becomes `{word}` and different routes can merge (`/api/orders` and `/api/carts` → `/api/{word}`); `data.wordsNote` says so. Pass a spec or routes, or `--words fold` (MCP: `words: "fold"`) if the user agrees to share path words.

**Request duration.** `fetch kibana`, `fetch victorialogs` and `fetch elasticsearch` can add how long requests took, as counts per fixed bucket (< 0.1 s, 0.1–0.5, 0.5–1, 1–2, 2–5, 5–10, 10–20, 20–30, 30–60 s, ≥ 60 s), never single values. Two optional columns at the end of the usage table: `dur` (all requests) and `dur5xx` (5xx only), written like `status` (`0.1:120|20:5`, the key is the bucket's upper bound in seconds, `inf` the last one). Tables without them work as before, and tools that do not know them ignore them. The field is detected among numeric fields (`event.duration` ns, `transaction.duration.us`, `request_time` s, `upstream_response_time` s, `latencies.request` ms, `duration_ms` ms, `took` ms, and `http.response.time`, `latency`, `duration`, `response_time`, `elapsed` whose unit is guessed from the median and printed); set it with `--duration-field F --duration-unit ns|us|ms|s` (`fetch elasticsearch`: only when `--duration-field` is given). The unit comes from `--duration-unit`, else from the field name (`event.duration` is nanoseconds), else from the values: a median under 0.5 means seconds, over 100 milliseconds (or µs/ns for very large values); a median of 0.5–100 fits both, so the largest value decides: ≥ 1000 → ms; seconds only for the timeout shape, where the median is close to the largest value (median ≥ 0.3 × max, e.g. 20 and 25: a 20 s timeout). When it is still unclear, no `dur` columns are written and a message asks for `--duration-unit`. The unit used is always printed. The report shows "n of N measured" when fewer than 90% of an endpoint's 5xx have a duration (e.g. only the last days were exported with durations). nginx `upstream_response_time` with several values (`0.1, 0.2`) is skipped. The report shows **5xx took** (the range from the 10th to the 90th percentile bucket) for endpoints with 5xx, and **looks like a timeout** when at least 80% of an endpoint's 5xx fall into one bucket of 5 s or more. Prometheus presets: not yet.

**Today.** With per-day data the report leaves today out (a partial day would lower every rate). The terminal summary, `report.md`, `report.html` and `report.json` say so; `--include-today` counts it.

### E2E coverage

`report --e2e` adds a coverage section for runs right after an end-to-end suite (usually on staging). An operation is **covered** when at least one response was not in `--e2e-ignore` (default `401,403,404`); 5xx counts as covered because the handler ran. The other buckets: **only ignored codes** (reached only by denial tests or wrong URLs), **never called**, and **status unclear** (no status, or only a class like `4xx` that could hide an ignored code). Coverage counts every row, today included, whatever `--include-today` says.

### Words in undocumented paths (`--words`)

Undocumented paths can carry customer data: a slug, a name, a title. `--words` decides what the report prints for words that are not in your spec:

| Mode | What happens | Default for |
|---|---|---|
| `fold` | a path position where 3 or more different words appear (same method, rest of the path equal) becomes `{word}`, calls summed | CLI `report` |
| `hide` | every segment, the first one too, is percent-decoded and kept only when it is a spec literal, a spec `{param}`, a short version (`v2`), made only of spec words joined by `.`/`:`, a risky developer word in any position (`debug`, `actuator`, `config`, `.env` …; after it only a known extension stays, else `admin.{word}`), or — first segment only — a common area name (`api`, `admin`, `static`, `health` …); an ID becomes `{id}` (`123:cancel` → `{id}:cancel` when `cancel` is a spec word, else `{id}:{word}`; a token-like verb makes the whole segment `{id}`), a `{name}` not in the spec `{id}`; `<word>.<common extension>` becomes `{word}.json`, `<word>:<spec verb>` `{word}:cancel`; anything else (a word, spaces, punctuation, non-ASCII letters, letters mixed with digits, other shapes) becomes `{word}`. Noise is listed as counts only | MCP, UTCP, CLI `report --data-only` (every output of the run) |
| `show` | paths as they came (0.3.0 behaviour) | — |

Under `fold` a word seen in only one or two paths is **still shown**: there is nothing to fold it with. `fold` never folds what `hide` keeps: spec words, a first segment that is a common area name (`healthz`, `metrics`, `api` …) and words that signal risk (`debug`, `config`, `trace`, `actuator` …) stay as they are, so the debug/admin flag is not lost. If your logs mix in other apps (a redirect service, a status page), filter by host (`fetch victorialogs --host`) or use `--words hide`. Words that are literals in your spec are never folded. In the "possibly separate routes" list words that are not in the spec are shown as `{word}` unless you pass `--words show`. `usage.csv` itself is never changed; folding happens when the report is built. Old baselines with literal words still match folded paths.

### Several hosts behind one gateway

A gateway logs every host it serves. Mixing them makes other apps' endpoints look undocumented. `fetch victorialogs --host api.example.com[,api2.example.com]` keeps only those hosts (`--host-field` if the field is not detected). Without `--host`, when a host field exists, `fetch victorialogs` prints a warning with the top values if it sees more than one (a host field can also be a machine name; then ignore it).

### Error texts (`--errors`)

`fetch victorialogs|kibana --errors errors.json` reads the application log lines that share a trace id with a failed (5xx) request. Since 0.4.0 it keeps only error-level records (`--error-level error`, the default; `warn` adds warnings; `any` turns the filter off). Without a level field it keeps only messages that look like errors (`--error-match` sets the pattern, VictoriaLogs). `--error-service a,b` keeps only those services' lines. A trace id seen on more than one access record is skipped, so a client that reuses a `traceparent` cannot pull other requests' logs into your report. `--access-filter` and `--exclude-filter` apply here too (the 5xx query and the check for reused trace ids). The 5xx count per endpoint is the number of distinct trace ids only when records are doubled (two records per failed request: twins or the double-record check) and no `--access-filter` keeps one of them; otherwise it is the number of 5xx records (`records5xx` always is). The report's note says which, per endpoint when they differ. `errors.json` also holds a 5xx timeline per endpoint (non-zero minutes only; coarser steps above 48 hours), from which the report says e.g. "86% of 5xx between 09:14 and 09:16 UTC".

#### Two records per request

Some logs write two records for a failed request: the access record and an error record with the same path and status (and the error text). Two effects:

- **5xx in the usage table are doubled.** `fetch kibana` and `fetch victorialogs` compare 5xx records with distinct trace ids over the last hour (one count-only query). At 1.8 or more records per trace id they print a warning, and `errors.json` keeps the counts (`doubleRecords`), which the report shows. Fix it at the source with `--access-filter 'message.keyword:"<text of the access record>"'` (Kibana/Elasticsearch: `field:"value"`, `.keyword` for an exact match) or `--access-filter '<LogsQL filter>'` (VictoriaLogs), or drop the error record with `--exclude-filter`. Check first that every request has exactly one record that matches.
- **Error texts.** Since 0.6.0 a trace id with exactly two records of one request — same path, same status, at most 5 s apart — is read once ("twin"), and its error text is taken from the record that has the error field (before, records with a status were never read, so these texts were lost). With `--access-filter`, two records that both pass the filter are two requests and the trace id is skipped. Any other trace id with several records is still skipped.

#### What is not masked

Masking covers UUIDs, numbers, e-mails, IPs, JWTs, bearer/basic credentials, PEM private keys, URL query strings, long mixed tokens, and values of secret-looking keys (`password`, `token`, `secret`, `api_key`, `session`, `cookie`… in `key=value`, `key: value`, quoted values, list or object values, `user[password]=`, `password%3D`, JSON, escaped JSON and Ruby `"key"=>"value"` form). It does **not** cover:

- names, titles and other free text written by users;
- destination URLs and paths inside messages (only their query strings are cut);
- secrets made only of letters, or shorter than 16 characters, outside a known key;
- secrets under key names it does not know.

Read `errors.json` before sharing a report, and keep `--errors` off production logs unless you narrowed it with `--error-service`.

### Hours and minutes

An hourly table cannot see inside an hour: a burst of a few seconds at 14:58 looks like "5xx up from 14:00". "What changed today" therefore calls the column **First hour with a jump**, and labels an endpoint **burst in one hour, not a trend** when at least 80% of today's 5xx fall into one hour and the next hour (already in the data) is quiet again. With `--errors`, the busiest few minutes come from the 5xx timeline in `errors.json`.

## Path templating

Paths are folded before comparison: numbers, UUIDs, ULIDs, long hex, anything with digits of 6+ characters, e-mail-like segments and token-like segments (`sk_live_…`, long mixed-case strings) become `{id}`. Query strings, fragments, `;matrix` params and encoded `?` are dropped. Literal segments from your spec (`oauth2`, `2024`) are never folded. A word that lands on a spec parameter (`/orders/export` vs `/orders/{id}`) is reported as a possible separate route instead of being counted into `{id}`.

## No logs at all?

Without traffic there is no report — an empty table would mark every endpoint "not called". Options today:

- **Web server / ingress access logs** (nginx, Apache, ALB): use the `accesslog` source.
- **Anything that already collects traces or metrics** (Datadog, Prometheus, OpenTelemetry, New Relic…): pick that source. For services that collect nothing, OpenTelemetry is the standard way to start: Java needs only an agent at startup; Python, Ruby, .NET and Go have auto-instrumentation.
- **Next.js on Vercel:** runtime logs are short-lived (about 1 hour on Hobby, 1 day on Pro). Use a log drain (Pro) or OpenTelemetry (`@vercel/otel`) to a backend, then pick that source.
- `probe <url>` checks the front end from a browser today, with no logs at all. Planned: a tiny in-repo recorder for Node.

## Logging coverage: which endpoints write no logs

Three checks, from cheap to certain:

- `logging-check [dir]` — static: finds explicit "do not log" settings in code and config (nginx `access_log off`, morgan `skip`, pino-http `ignore`, Next.js `matcher`…).
- `coverage --usage app.csv --reference ingress.csv` — compares two sources you already have: endpoints the ingress / APM sees but the app logs miss or under-count.
- `logging-probe` — active, **staging only**. Works with any log source, in two steps:

```bash
api-dead-ends logging-probe send --url https://staging.example.com --spec openapi.json --dry-run   # look at the plan first
api-dead-ends logging-probe send --url https://staging.example.com --spec openapi.json --header 'Authorization: $STAGING_TOKEN'
# → probe-run-<run>.json; export the app's logs for the printed time window (Kibana, VictoriaLogs, Loki, CloudWatch, plain files…), then:
api-dead-ends logging-probe verify --run probe-run-<run>.json --logs export.jsonl [--logs more files…] -o out/
```

`send` makes one GET/HEAD request per spec operation (path parameters become `ade-probe`), 2 per second by default, each tagged with a unique marker `ade-<run>-NNNN` in the `X-ADE-Probe` header, the User-Agent and the query (`?ade_probe=`) — access logs usually record at least one of these. The path between `--url` and the spec paths comes from the spec (`servers[0].url` with the server variables' defaults, or Swagger `basePath`), left out when the `--url` path already contains it; `--base-path P` replaces it (`''` = none). Every request URL must stay on the `--url` host and under the `--url` path and base path; spec paths with `.` / `..` segments (also `%2e`-encoded) are not sent. `-o` is checked before anything is sent: a directory, a symlink or anything but a regular file is refused (exit 2). Redirects are not followed and response bodies are never read; the run manifest (`probe-run-<run>.json` in the current folder unless you pass `-o`; `-o -` = stdout) keeps only operation → marker, status and latency. `--header 'Name: value'` (repeatable) adds e.g. auth. `$NAME` or `${NAME}` anywhere in the value is replaced from the environment, so `--header 'Authorization: Bearer $STAGING_TOKEN'` (single quotes) keeps the token out of shell history; an unset or empty variable stops `send` with exit 2 and names the variable, and `$$` is a literal `$`. Quote the whole header: unquoted, the shell splits `Name:` and the value into two arguments (`send` then refuses without echoing them). Header values are never written to the manifest or printed. `--dry-run` prints the plan (requests, URLs, operations not sent) and sends and writes nothing. If no request reaches the target, `send` says so and exits 1. Otherwise it prints search queries for common sources (KQL, LogsQL, LogQL, CloudWatch, Datadog, grep), each with a placeholder for your service.

Export only the logs of the application you want to check. Ingress, nginx, gateway and load balancer access logs record every request, so mixed into the export they make everything look logged; `verify` warns when a file name looks like one and shows in which file each marker was found.

`verify` streams the export (`.gz` and `-` for stdin are fine; single-line JSON exports too; `--logs` can be repeated) and reports per operation:

- **logged** — a log record has its marker (the "Found in" column says which file);
- **NOT logged** — the request got a response, no log record has its marker;
- **answered by gateway/auth (handler maybe not reached)** — the response was 401/403/404 or a redirect and no marker was found: a gateway, auth layer or router probably answered before the handler. Pass credentials with `--header` and send again;
- **not reached** — the request failed;
- **unknown (check the export)** — no marker of the run was found anywhere, so the export is probably wrong (other source or window, logs not shipped yet). `verify` exits 1.

`-o` for `verify`: `FILE.md` → Markdown, `FILE.json` → JSON, anything else is a folder with `logging-probe.md` and `logging-probe.json`. Without `-o` the Markdown goes to stdout (`--json`: JSON).

Why an endpoint is missing: the route is registered before the logging middleware or in a separate router/app, a skip/ignore rule (run `logging-check`), sampling, a gateway answering 401/403/404/3xx before the app, or filters in the log shipper.

Never point `send` at production. A host looks like staging when it is this machine (`localhost`, `*.localhost`, `127.x`, `::1`), ends in the reserved `.test` or `.local`, or has a subdomain label — left of the registrable domain, never the TLD or the domain itself, so `dev.to`, `test.com` and `api.myshop.dev` do not count (the registrable domain is taken as the last two labels, or three under `co.uk`-style suffixes; there is no public-suffix list, so `dev.github.io` counts) — that contains `stag`, `stage`, `staging`, `stg`, `uat` or `sandbox` as a hyphen-separated part, optionally with a number (`staging-api`, `api-stg`, `api.stage2`, `stg-1`), (a single-label host such as a docker-compose service `api-staging` counts as a whole), or is exactly `dev`, `test`, `testing`, `qa` or `local`, optionally with a number (`dev`, `qa2`, `test-3`; `dev-null` and `test-results` do not count). A name with `prod` in any part never counts. Private IP addresses (10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, IPv6 `fc00::/7` and `fe80::/10`, and `::ffff:`-mapped ones like their IPv4 address) may be production in a data centre: `send` asks you to confirm (in a terminal) or needs `--target-is-staging`, and writes there always need `--target-is-staging`. Any other host is refused unless you add `--target-is-staging`, or you are asked to confirm when `send` runs in a terminal. `--include-writes --i-understand-this-is-staging` (both required) also sends POST/PUT/PATCH/DELETE as a deliberately invalid request (`Content-Type: application/json`, body `{}`); on a host that does not look like staging (or a private IP) it needs `--target-is-staging` — a confirmation is not enough — and on a host with `prod` in its name it is always refused. Endpoints that need no body — `POST …/cancel`, `POST /internal/sync`, a `DELETE` — can really run, so use it only on disposable staging data. `send` and `verify` refuse flags they do not use. `logging-probe` is CLI only; the MCP server has no tool that sends requests. (`logging-check send` is an error that points here.)

## What is written to disk

| File | Contains | Safe to commit? |
|---|---|---|
| `api-dead-ends.config.json` | source type, service names, spec paths, env var **names** (never keys) | yes |
| `.api-dead-ends/NEXT-STEPS.md`, `AGENT.md` | commands and rules | yes |
| `.api-dead-ends/<service>/response.json` | the raw source response — **raw paths may contain tokens or IDs** | no; delete after `convert` |
| `usage.csv`, `report.md`, `report.json` | templated paths: numbers, UUIDs, hex, e-mails and token-like segments → `{id}`; query strings, `;params` and encoded `?` dropped. A plain lowercase word used as a secret (e.g. a reset code without digits) can still pass | review before sharing; internal paths |
| `probe-run-<run>.json`, `logging-probe.md/.json` (`logging-probe`) | run id, target base URL, spec paths, marker per operation, status code, latency, names of `--header` headers (never values), file names of the log exports; no response bodies, no log lines | yes, if the staging URL is not secret |

`init` writes `.api-dead-ends/.gitignore`, which keeps everything except NEXT-STEPS.md and AGENT.md out of git.

## CI

```bash
api-dead-ends report --usage usage.csv --spec openapi.json --write-baseline baseline.json   # once
api-dead-ends report --usage usage.csv --spec openapi.json --baseline baseline.json --fail-on new-shadow,deprecated-growth
```

Exit codes: `0` ok · `1` check failed · `2` bad input. CI **never** fails on `not_seen`: removing an endpoint needs a human.

## Limits

- **Window.** Log retention is often 7–30 days. Monthly jobs, partners and old mobile clients may not show up. Confidence: `low` under 35 days, `medium` under 90, `high` from 90. APM metrics keep months — prefer them for "not seen".
- **Coverage.** Traffic that bypasses the logged layer, or endpoints that do not log, are invisible.
- **Double counting.** Some services log two records per failed request. Exclude the duplicate with `--exclude-filter` (Elasticsearch), or error shares will be inflated.
- **Path templating.** IDs are folded to `{id}` by rules (numbers, UUID, ULID, long hex, anything with digits ≥ 6 chars, e-mail-like; also before a Google-style verb: `123:cancel` → `{id}:cancel`); literal segments from your spec are kept.
- **Specs** can be JSON or YAML (any file extension; JSON is tried first). The built-in YAML reader covers what OpenAPI files use (block and flow collections, quoted and block scalars, anchors/aliases and `<<` merges with an expansion cap, explicit `? key` entries with a scalar key, the core tags `!!str` `!!int` `!!float` `!!bool` `!!null` on scalars and `!!map` `!!seq` on the matching collection); it refuses custom tags, a tag on the wrong kind of value, collections used as keys, duplicate keys and a `__proto__` key. When a spec is neither valid JSON nor valid YAML, the error gives the YAML reason and line (also for flow-style files that start with `{`), never file content.

## FAQ

### How do I find API endpoints that are not called?
Export request counts per method and path from your logs or APM for as long a window as you have (90 days is best), and run `report` against your OpenAPI spec. Endpoints with zero calls are listed as "not called" — check them with their owners before removing anything.

### OpenAPI vs real traffic: what's undocumented?
Everything in the "Undocumented" section: method + path pairs that real clients called but your spec does not describe. Debug and admin paths answering 2xx are flagged.

### Does it work without an OpenAPI spec?
Yes. Without `--spec` the report covers errors, durations and changes from the traffic alone. For undocumented and not-called endpoints build a spec from your framework's route list with `spec from-routes` (Rails, Flask, Django, Spring, Gin, Echo, Laravel, Express…).

### Does it send my logs anywhere?
No. It reads aggregated counts locally. The only network access is what you start yourself: `fetch elasticsearch` / `fetch kibana` / `fetch victorialogs` to your own cluster, `probe <url>` to the site you name, and `logging-probe send --url` to the staging URL you name (marked test requests, GET/HEAD only unless you add two explicit flags; your logs are read locally by `logging-probe verify`).

### What about shadow APIs and zombie APIs?
Shadow APIs are the "Undocumented" endpoints. Zombie APIs are usually "Deprecated but still called" or "Not called" endpoints that are still deployed.

## Next.js on Vercel (no logs)

Vercel keeps runtime logs for a short time (about 1 hour on Hobby, 1 day on Pro), so there is no long history to analyse. What works today:

1. **Routes:** `npx api-dead-ends spec from-next . -o openapi.json` — from `app/**/route.*` and `pages/api`.
2. **Front end:** `npx api-dead-ends probe https://your-app.vercel.app --spec openapi.json` — duplicate, broken and slow API calls per page, and which routes the pages call. Use `--login` for pages behind a login.
3. **Traffic over time:** send logs somewhere that keeps them — a log drain (Pro) or OpenTelemetry (`@vercel/otel`) to Datadog, Grafana/Loki or Elastic — then pick that source in `init`. Any export with method, path, status and a timestamp also works: `convert csv export.csv --map method=…,path=…,status=…,day=… --daily`.

## Windows, spikes and the HTML report

With `--daily`, `convert` and `fetch` keep one row per day. `report` then computes the whole period and the last 7, 3 and 1 days, lists **recent spikes** (an endpoint over the 5xx threshold in a short window but not over the whole period) and writes `report.html` with a window switcher. Without days, the report covers the whole export and `--days` sets its length.
