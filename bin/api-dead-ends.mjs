#!/usr/bin/env node
// @ts-check
import { parseArgs } from 'node:util';
import { readFile, mkdir, stat, lstat, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join, dirname } from 'node:path';
import { parseUsage, addRow, toCsv } from '../src/usage.mjs';
import { loadSpec, literalSegments, specSegments, matchOp } from '../src/spec.mjs';
import { parseSpecText } from '../src/yaml.mjs';
import { isIdSegment } from '../src/template.mjs';
import { classify } from '../src/classify.mjs';
import { runInit, UsageError } from '../src/setup/wizard.mjs';
import { detectProject } from '../src/setup/detect.mjs';
import { parseRoutesDetailed, routesToOpenApi } from '../src/routes.mjs';
import { foldWords, WORD_MODES, maskWords, specVocabulary } from '../src/words.mjs';
import { e2eCoverage, E2E_IGNORE } from '../src/e2e.mjs';
import { dataOnlyReport, errorsAllowList } from '../src/envelope.mjs';
import { toMarkdown, toJson, toTerminal } from '../src/report.mjs';
import { toHtml } from '../src/html.mjs';
import { writeSafe } from '../src/safewrite.mjs';
import { nodeSecurityNote, wantsNodeNote, noteVersion } from '../src/nodecheck.mjs';
import { computeWindows } from '../src/windows.mjs';
import { specFromTraffic, withoutOmitted, EMPTY_SPEC, TRAFFIC_MIN_SIBLINGS } from '../src/traffic.mjs';
import { makeBaseline, compareBaseline } from '../src/baseline.mjs';
import * as es from '../src/adapters/elasticsearch.mjs';
import { datadog, appinsights, prometheus, loki, cloudwatch, victorialogs } from '../src/adapters/others.mjs';
import { csv, splunk, datadogApm, newrelic, dynatrace, athena, bigquery, azureApim, accesslog } from '../src/adapters/more.mjs';

const HELP = `api-dead-ends — find broken, unused and undocumented API endpoints from traffic you already have.

Start here:
  api-dead-ends init                 Step-by-step setup (api-dead-ends init --help): scans the repo, asks what you have, writes
                                     api-dead-ends.config.json and .api-dead-ends/NEXT-STEPS.md. Changes no code.
      --yes                          take defaults (non-interactive)   --dry-run   write nothing
      --json                         print the plan as JSON (for scripts and AI agents)
      --source S --services a,b --spec F --routes F --days N --index P --access kibana|api-key|paste --url U --ai off|prompt|mcp --force
  api-dead-ends detect [dir]         Print what the scan found (JSON).
  api-dead-ends spec from-routes <routes.txt|json> [-o openapi.json]   ·   spec from-next <dir>  (Next.js app/ and pages/api)
                                     No OpenAPI? Build one from your framework's route list (rails routes, flask routes,
                                     Spring /actuator/mappings, Gin debug, Laravel route:list --json, "METHOD /path" lines).
  api-dead-ends probe <url> [--pages 20] [--login] [--spec F] [--out dir]
                                     Open the site in a browser (needs Playwright) and find API calls sent several times
                                     per page, broken and slow calls. Navigation only, same origin, nothing saved.
  api-dead-ends coverage --usage app.csv --reference ingress.csv [--spec F]
                                     "Not logged": endpoints seen by the ingress / load balancer / APM but missing from app logs.
  api-dead-ends logging-check [dir]  Static check: places in code/config that switch request logging off
                                     (nginx, ingress, morgan, pino-http, fastify, gin, echo, uvicorn, lograge, Next.js…).
  api-dead-ends logging-probe send --url <STAGING> --spec F   ·   logging-probe verify --run probe-run-….json --logs F
                                     Active check (staging only): one tagged GET per endpoint, then find the tags in your
                                     exported app logs (any source) → which endpoints write no log record.
  api-dead-ends mcp                  Run as an MCP server (stdio) for Claude Code, Cursor, VS Code…
  api-dead-ends utcp                 Print a UTCP manual so UTCP clients can call this CLI directly.

Commands:
  api-dead-ends query <source>  [--service X] [--days 15] [--index P] [--response FILE] [field flags]
      Print the query to run yourself. Sources:
        elasticsearch, opensearch   Kibana Dev Tools / OpenSearch Dashboards (tested on real data)
        datadog                     Logs or Spans aggregate API (~15 days)
        datadog-apm                 APM trace metrics, months of history (best for "not seen")
        prometheus                  PromQL, presets via --preset: otel, otel-old, spanmetrics, spring,
                                    prometheus-net, go-promhttp, express, fastapi, nginx-ingress, traefik
        loki                        LogQL over JSON logs
        victorialogs                LogsQL over JSON access logs (VictoriaLogs)
        appinsights, azure-apim     Azure Application Insights / API Management (KQL)
        cloudwatch, athena          AWS: Logs Insights, ALB logs in Athena
        bigquery                    GCP load balancer logs
        newrelic, dynatrace         NRQL / DQL
        splunk, csv                 any table export (--map method=..,path=..,calls=..,status=..)
        accesslog                   raw nginx/Apache/JSON access logs on disk (.gz ok), streamed locally
  api-dead-ends convert <source> <response-file...> [field flags] [--daily] [-o usage.csv]
      accesslog only: --duplicates dup.json [--dup-window 2]  repeated POST/PUT/PATCH/DELETE from the same client
      Turn the saved response into a usage table (method,path,calls,first_seen,last_seen,status).
  api-dead-ends fetch elasticsearch --url <es-url> --index <pattern> [--service X] [--days 15] [-o usage.csv]
  api-dead-ends fetch kibana --url "<Kibana Discover URL>" --service X [--days 15]   (browser login, needs Playwright)
  api-dead-ends fetch victorialogs --url http://<victoria-logs>:9428 [--service X] [--hourly] [--errors errors.json]
      Pull the usage table straight from Elasticsearch/OpenSearch (API key in ES_API_KEY). Read-only, 3-hour windows.
  api-dead-ends report --usage <usage.csv|json> [--spec <openapi.json|yaml>] [options]
      no --spec           traffic only: errors, durations and changes; no undocumented / not-called lists
      --days N            window length (default: inferred from first/last seen)
      --rare N            fewer calls than this = rare (default 100)
      --out DIR           write report.md, report.json and report.html there (default: print Markdown)
      --json              print report.json to stdout instead of Markdown
      --probe FILE        add a probe.json (from \`probe --out\`) to report.html
      --duplicates FILE   add duplicates.json (from \`convert accesslog … --duplicates FILE\`) to the report
      --baseline FILE     compare shadow endpoints with a saved baseline (CI mode)
      --fail-on LIST      new-shadow (default), deprecated-growth
      --write-baseline F  save current shadow list as a baseline
      --keep-preflight    do not hide OPTIONS/HEAD as noise
      --error-min N       server-error finding needs at least N 5xx responses (default 10)
      --error-share P     … and at least P% of calls (default 1)
      --error-count N     … or at least N 5xx at any share (default off): a busy endpoint with many 5xx under 1%
      --e2e               E2E coverage: covered only by a response other than 401/403/404 (--e2e-ignore 401,403,404)
      --words MODE        literal words in undocumented paths: fold (default; hide with --data-only, for every output), hide, show
      --twins on|off      count a PUT/PATCH pair on one path as one operation (default: on for route-derived specs)
      --data-only         with --json: an escaped, untrusted-data envelope for AI agents (no error texts unless
                          --include-error-texts)

Pass --spec to query/convert/fetch too: literal spec segments (oauth2, 2024, …) are then never folded into {id}.
Field flags: --method-field --path-field --status-field --service-field --time-field --metric --preset --map
             --duration-field F --duration-unit ns|us|ms|s (Elasticsearch, Kibana, VictoriaLogs: duration buckets)
             --exclude-filter 'message.keyword:"<duplicate message>"' (Elasticsearch: drop records that duplicate a request)
             --access-filter  'message.keyword:"Request"' (keep only access records — check first that every request has one)
Exit codes: 0 ok · 1 CI check failed (or logging-probe: nothing reached / no marker found) · 2 bad input. Never fails on "not seen" — that needs a human.`;

// Number flags take negative values as `--flag -5` too, so the range check (not parseArgs' "ambiguous") answers.
const NUM_FLAGS = new Set(['--days', '--rare', '--error-min', '--error-share', '--error-count', '--error-hours', '--max-rows', '--window-hours', '--dup-window', '--slow-ms', '--rate', '--timeout', '--max-ops']);
const argv = process.argv.slice(2).reduce((/** @type {string[]} */ a, x, i, all) => {
  if (i > 0 && NUM_FLAGS.has(all[i - 1]) && /^-\d/.test(x) && a.at(-1) === all[i - 1]) a[a.length - 1] = `${all[i - 1]}=${x}`;
  else a.push(x);
  return a;
}, []);

let parsed;
try {
  parsed = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    usage: { type: 'string' }, spec: { type: 'string' }, days: { type: 'string' }, rare: { type: 'string' },
    out: { type: 'string', short: 'o' }, baseline: { type: 'string' }, 'fail-on': { type: 'string' },
    'write-baseline': { type: 'string' }, 'keep-preflight': { type: 'boolean' },
    service: { type: 'string' }, index: { type: 'string' }, url: { type: 'string' },
    'method-field': { type: 'string' }, 'path-field': { type: 'string' }, 'status-field': { type: 'string' },
    'service-field': { type: 'string' }, 'time-field': { type: 'string' }, 'access-filter': { type: 'string' }, 'exclude-filter': { type: 'string' },
    metric: { type: 'string' }, preset: { type: 'string' }, map: { type: 'string' }, 'raw-path': { type: 'boolean' }, 'window-hours': { type: 'string' },
    help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
    yes: { type: 'boolean', short: 'y' }, json: { type: 'boolean' }, 'dry-run': { type: 'boolean' }, force: { type: 'boolean' },
    source: { type: 'string' }, services: { type: 'string' }, routes: { type: 'string' }, access: { type: 'string' }, ai: { type: 'string' },
    files: { type: 'string' }, logs: { type: 'string', multiple: true }, dir: { type: 'string' }, 'log-name': { type: 'string' },
    response: { type: 'string' }, daily: { type: 'boolean' }, hourly: { type: 'boolean' }, tz: { type: 'string' }, errors: { type: 'string' }, html: { type: 'boolean' },
    duplicates: { type: 'string' }, reference: { type: 'string' }, 'include-today': { type: 'boolean' }, 'dup-window': { type: 'string' },
    pages: { type: 'string' }, 'api-host': { type: 'string' }, 'error-hours': { type: 'string' }, 'trace-field': { type: 'string' }, 'error-field': { type: 'string' }, login: { type: 'boolean' }, headed: { type: 'boolean' }, probe: { type: 'string' }, 'slow-ms': { type: 'string' }, 'error-min': { type: 'string' }, 'error-share': { type: 'string' }, 'error-count': { type: 'string' }, title: { type: 'string' }, tenant: { type: 'string' }, 'max-rows': { type: 'string' },
    run: { type: 'string' }, rate: { type: 'string' }, timeout: { type: 'string' }, 'max-ops': { type: 'string' }, 'include-writes': { type: 'boolean' }, 'i-understand-this-is-staging': { type: 'boolean' },
    'target-is-staging': { type: 'boolean' }, header: { type: 'string', multiple: true }, 'base-path': { type: 'string' },
    'error-service': { type: 'string' }, 'error-level': { type: 'string' }, 'error-match': { type: 'string' },
    host: { type: 'string' }, 'host-field': { type: 'string' }, 'duration-field': { type: 'string' }, 'duration-unit': { type: 'string' }, words: { type: 'string' }, twins: { type: 'string' },
    e2e: { type: 'boolean' }, 'e2e-ignore': { type: 'string' }, 'data-only': { type: 'boolean' }, 'include-error-texts': { type: 'boolean' },
  },
  });
} catch (e) {
  console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}\nRun "api-dead-ends --help" for the list of options.`);
  process.exit(2);
}
const { values: v, positionals: pos } = parsed;
// --logs may be repeated (logging-probe verify reads every file); init and the others take one string: several values
// become one space-separated list, which is what `convert accesslog <file...>` expects.
/** @type {string[]} */
const logsList = Array.isArray(v.logs) ? v.logs.map(String) : [];
if (pos[0] !== 'logging-probe') /** @type {any} */ (v).logs = logsList.length ? logsList.join(' ') : undefined;
const INIT_HELP = `api-dead-ends init — step-by-step setup. Scans the repo (read-only), asks a few questions, writes
api-dead-ends.config.json and .api-dead-ends/NEXT-STEPS.md. Never changes code, never overwrites without --force.

  --yes, -y             no questions: take defaults and the flags below
  --dry-run             show the plan, write nothing        --json   plan as JSON on stdout (text goes to stderr)
  --source S            ${'elasticsearch, datadog-apm, datadog, prometheus, loki, appinsights, cloudwatch, newrelic,'}
                        dynatrace, splunk, accesslog, csv, none
  --service / --services a,b   only these services (names, dirs or numbers from the scan)
  --spec F              OpenAPI JSON/YAML (one service)  --routes F   framework route list (one service)
  --logs F              access log files / CSV export (sources accesslog, csv)
  --access kibana|api-key|paste --url U --index P   Elasticsearch: browser login to Kibana (default when asked),
                        read-only API key, or paste a query by hand (default with --yes and no --url)
  --log-name N          service name in the source (one service)
  --days N              window          --ai off|prompt|mcp      --force   overwrite existing files

Without a terminal, pass answers on stdin (one per line) or use --yes.`;

const fields = {
  daily: v.daily, hourly: v.hourly,
  service: v.service, days: v.days ? Number(v.days) : undefined, index: v.index, metric: v.metric, preset: v.preset, map: v.map,
  methodField: v['method-field'], pathField: v['path-field'], statusField: v['status-field'],
  serviceField: v['service-field'], timeField: v['time-field'], accessFilter: v['access-filter'], excludeFilter: v['exclude-filter'], rawPath: v['raw-path'],
  durationField: v['duration-field'], durationUnit: v['duration-unit'],
};
/** @type {Record<string, { query: (o: any) => string, parse: (t: string, o?: any) => any[] }>} */
const SOURCES = {
  elasticsearch: { query: es.queryText, parse: es.parse }, opensearch: { query: es.queryText, parse: es.parse },
  datadog, 'datadog-apm': datadogApm, prometheus, loki, victorialogs, appinsights, 'azure-apim': azureApim, cloudwatch, athena, bigquery,
  newrelic, dynatrace, splunk, csv, accesslog,
};

const VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
const cmd0 = pos[0];
// Node without the latest security release (Node 20 is end-of-life): the risk is its network stack (fetch, Brotli,
// TLS) and JSON.parse on input files, so the note is shown for commands that talk to the network or parse files.
// API_DEAD_ENDS_NODE_VERSION only changes which version the note is about (tests; only a plain x.y.z is taken, anything
// else is ignored); it changes nothing else.
if (wantsNodeNote(cmd0, pos[1]) && !process.env.API_DEAD_ENDS_NO_NODE_NOTE) { const n = nodeSecurityNote(noteVersion(process.env.API_DEAD_ENDS_NODE_VERSION)); if (n) process.stderr.write(`${n} (API_DEAD_ENDS_NO_NODE_NOTE=1 hides this note)\n`); }
// Shared flag checks (exit 2 on bad values).
{
  const bad = (/** @type {string} */ m) => { console.error(`Error: ${m}`); process.exit(2); };
  const list = (/** @type {unknown} */ x) => String(x).split(',').map((s) => s.trim()).filter(Boolean);
  if (v.words !== undefined && !['show', 'fold', 'hide'].includes(String(v.words))) bad('--words must be show, fold or hide');
  if (v.twins !== undefined && !['on', 'off'].includes(String(v.twins))) bad('--twins must be on or off');
  if (v['error-level'] !== undefined && !['error', 'warn', 'any'].includes(String(v['error-level']))) bad('--error-level must be error, warn or any');
  if (v['e2e-ignore'] !== undefined) {
    const codes = list(v['e2e-ignore']);
    if (!codes.length || codes.some((c) => !/^\d{3}$/.test(c) || Number(c) < 100 || Number(c) > 599)) bad('--e2e-ignore takes status codes 100-599, e.g. 401,403,404');
  }
  if (v.host !== undefined) {
    const hs = list(v.host);
    if (!hs.length || hs.length > 50 || hs.some((h) => !/^[A-Za-z0-9._:*-]{1,253}$/.test(h))) bad('--host takes host names separated by commas, e.g. api.example.com');
  }
  if (v['error-service'] !== undefined) {
    const ss = list(v['error-service']);
    if (!ss.length || ss.length > 50 || ss.some((x) => !/^[A-Za-z0-9._/:@-]{1,128}$/.test(x))) bad('--error-service takes service names separated by commas (letters, digits, . _ / : @ -)');
  }
  if (v['host-field'] !== undefined && !/^[A-Za-z0-9._@-]{1,128}$/.test(String(v['host-field']))) bad('--host-field must be a field name');
  if (v['duration-field'] !== undefined && !/^[A-Za-z0-9._@-]{1,128}$/.test(String(v['duration-field']))) bad('--duration-field must be a field name');
  if (v['duration-unit'] !== undefined && !['ns', 'us', 'ms', 's'].includes(String(v['duration-unit']))) bad('--duration-unit must be ns, us, ms or s');
  if (v['data-only'] && cmd0 === 'report' && !v.json && !v.out) bad('--data-only needs --json (print to stdout) or --out DIR (writes report.agent.json)');
}
if (v.version) { console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version); process.exit(0); }
const CMD_HELP = {
  query: `api-dead-ends query <source> [--service S] [--days N] [--index P] [--preset P] [--metric M] [--hourly] [--response FILE] [--spec F]
Prints the aggregation query to run in your tool (nothing is sent anywhere). Sources: elasticsearch, opensearch, datadog,
datadog-apm, prometheus, loki, victorialogs, appinsights, azure-apim, cloudwatch, athena, bigquery, newrelic, dynatrace, splunk, csv, accesslog.
  --preset   Prometheus label set: otel, otel-old, spanmetrics, spring, prometheus-net, go-promhttp, express, fastapi, nginx-ingress, traefik, generic
  --metric   Datadog APM metric, e.g. trace.http.request.hits (Go), trace.servlet.request.hits (Java), trace.express.request.hits (Node)
  --response where you will save the response; printed hints then use the same file name
  --hourly   datadog-apm, prometheus: 1-hour buckets (datadog-apm: at most 62 days, default 14)
Field overrides: --method-field --path-field --status-field --service-field --time-field --exclude-filter --access-filter`,
  convert: `api-dead-ends convert <source> <file...> [--spec F] [--daily] [-o usage.csv]
Turns saved responses into a usage table (method,path,calls,first_seen,last_seen,status[,day][,hour]).
  --spec       keep literal segments of your spec (v1beta1, oauth2…) instead of folding them into {id}
  --daily      one row per day → 30/7/3/1-day windows and recent spikes in the report
  --hourly     one row per hour → also "What changed today" (today vs the same hours on previous days)
  --duplicates F [--dup-window 2]   accesslog only: repeated POST/PUT/PATCH/DELETE from the same client
  --preset / --map / field flags as for query`,
  fetch: `api-dead-ends fetch elasticsearch --url URL --index P [--service S] [--days N] [--spec F] [--daily] [-o usage.csv]
Pulls the usage table straight from Elasticsearch/OpenSearch with a read-only key in ES_API_KEY. 3-hour windows, split on timeout.
api-dead-ends fetch kibana --url "<Kibana Discover URL>" --service S [--days N] [--daily|--hourly] [--spec F] [--access-filter Q] [--exclude-filter Q] [--errors errors.json] [-o usage.csv]
Only a browser login to Kibana? A browser opens, you log in, and the tool runs the same read-only aggregation through
Kibana's Dev Tools proxy with your session (needs Playwright). Nothing is saved to disk. Fields are detected per service.
  --hourly           one row per hour → "What changed today" (today vs the same hours on previous days)
  --access-filter Q  keep only access records, e.g. 'message.keyword:"Request"': for logs that write two records per
                     failed request (the export warns when 5xx records outnumber trace ids about 2:1 in the last hour)
  --exclude-filter Q drop records that duplicate a request, e.g. 'message.keyword:"<the duplicate message>"'
  --errors F         also save error texts behind the top 5xx endpoints (same traces, last --error-hours 24; IDs masked)
  --error-service S  only error texts from these services   --error-level any   no level filter
  --duration-field F request duration field (numeric; detected by default: event.duration, transaction.duration.us,
                     request_time, latencies.request, duration_ms, duration, latency, …) → columns dur and dur5xx
  --duration-unit U  ns, us, ms or s (default: from the field name, or guessed from the median and max and printed;
                     values that fit both ms and s → no buckets and a message asking for this flag)
api-dead-ends fetch victorialogs --url http://<victoria-logs>:9428 [--service S] [--days 7] [--daily|--hourly] [--errors errors.json] [-o usage.csv]
Reads VictoriaLogs over its HTTP API (LogsQL, read-only). Method/path/status/trace fields are detected from the data
(Kong, APISIX, nginx, Envoy, OpenTelemetry names); override with --method-field / --path-field / --status-field.
  --service S        filter on --service-field (default container_name)   --access-filter Q   extra LogsQL filter
  --tenant A:P       multi-tenant AccountID:ProjectID    VL_AUTH env      whole Authorization header (Basic … / Bearer …)
  --errors F         error texts: records without a status in the same traces as the 5xx, error level only by default
  --error-service S  only error texts from these services (comma-separated)   --error-level any   no level/error-text filter
  --error-match RE   error-text pattern used when the logs have no level field
  --host H           keep only these hosts (comma-separated)   --host-field F   host field name (detected by default)
  --max-rows N       groups per day (default 50000); more → a warning, only the biggest kept
  --duration-field F / --duration-unit U   request duration buckets, as for fetch kibana (fetch elasticsearch: only
                     when --duration-field is given; unit from --duration-unit, the field name, or the values; printed)`,
  report: `api-dead-ends report --usage usage.csv [--spec <openapi.json|yaml>] [--days N] [--out DIR] [--json]
Writes report.md, report.json and report.html (with --out), or prints Markdown / JSON. Without --spec the report covers
traffic only (server errors, 5xx durations, changes; the endpoints come from the usage table): undocumented and
not-called endpoints need a spec, and --e2e, --baseline, --write-baseline are refused.
  --days N          window length when the data has no dates     --rare N         fewer calls = rare (default 100)
  --error-share P   server-error finding: 5xx ≥ P% (default 1)    --error-min N    … and ≥ N responses (default 10)
  --error-count N   … or ≥ N 5xx whatever the share (default off: many 5xx on a busy endpoint can stay under 1%)
  --probe F         add probe.json                                 --duplicates F   add duplicates.json
  --include-today   keep today's partial day in the windows (an incident in progress)
  --errors F        add error texts (from fetch kibana|victorialogs --errors)        --tz Zone   also show hours in this time zone, e.g. America/New_York
  --baseline F --fail-on new-shadow,deprecated-growth   CI mode (exit 1)   --write-baseline F   save the current shadow list
  --e2e             E2E coverage: an operation is covered only by a response other than --e2e-ignore (default 401,403,404);
                    counts today's partial day too
  --words fold|hide|show   literal words in undocumented paths (customer slugs…): fold repeated ones into {word} (default),
                    hide every word not in the spec (default with --data-only: then for every output of the run —
                    stdout, stderr, report.md/.json/.html, report.agent.json), or show them as logged
  --twins on|off    one operation for a PUT/PATCH pair on the same path (default: on for specs from spec from-routes/from-next)
  --data-only       with --json / --out: escaped, untrusted-data envelope for AI agents (report.agent.json)
  --include-error-texts   keep error texts in the --data-only output (off by default)`,
  spec: `api-dead-ends spec from-routes <routes.txt|json> [--title T] [-o openapi.json]
api-dead-ends spec from-next <next.js dir> [--title T] [-o openapi.json]
Builds a minimal OpenAPI spec from your framework's route list (rails routes, flask routes, Spring /actuator/mappings,
Gin debug lines, Laravel route:list --json, express-list-endpoints, Django show_urls, "METHOD /path" lines) or Next.js route files.`,
  probe: `api-dead-ends probe <url> [--pages 20] [--login] [--headed] [--slow-ms 2000] [--spec F] [--api-host api.example.com] [--out DIR]
Opens the site in Chromium (needs Playwright: npm i -D playwright && npx playwright install chromium) and records the API calls
each page makes: the same request several times per page load, 4xx/5xx/network/CORS failures, slow calls, and — with --spec —
which documented endpoints the pages call. Navigation only (no clicks or forms), same origin, logout/delete-like links skipped.
  --login     opens a visible browser; log in, then press Enter in the terminal. The session is not saved.
  --api-host  your API lives on another host (api.example.com): count it for spec coverage too.`,
  coverage: `api-dead-ends coverage --usage app-logs.csv --reference ingress.csv [--spec F] [--out DIR] [--json]
"Not logged": endpoints the reference source (ingress, load balancer, APM) sees but the application logs miss or under-count.`,
  'logging-check': `api-dead-ends logging-check [dir] [--json]
Static scan for settings that switch request logging off (nginx access_log off, ingress enable-access-log, morgan skip,
pino-http ignore, fastify disableRequestLogging, gin SkipPaths, echo Skipper, uvicorn --no-access-log, lograge ignore,
Next.js middleware matcher, Spring excludePathPatterns, Serilog filters). Unknown frameworks are reported as unknown.`,
  'logging-probe': `api-dead-ends logging-probe send --url <STAGING base URL> --spec openapi.json [-o probe-run.json] [--dry-run]
      [--header 'Name: $ENV_VAR']… [--base-path P] [--rate 2] [--timeout 10] [--max-ops 300] [--target-is-staging]
api-dead-ends logging-probe verify --run probe-run.json --logs <export file|-> [--logs more…] [more files…] [--json] [-o FILE.md|FILE.json|DIR]
Active "Not logged" check that works with any log source. NEVER point it at production.
(Not the same as \`logging-check\`, the static scan of code and config.)
  send     one request per spec operation (GET/HEAD only; path parameters → "ade-probe"), each tagged with a unique marker
           ade-<run>-NNNN in the X-ADE-Probe header, the User-Agent and ?ade_probe=. Redirects are not followed, response
           bodies are not read, every URL must stay on the --url host and path (spec paths with . or .. are not
           sent). Writes a run manifest (operation → marker, status, latency) and prints search queries for Kibana,
           VictoriaLogs, Loki, CloudWatch… to export the run's time window.
           Exit 1 when no request reached the target.
  verify   streams the exported logs (.gz ok, - = stdin) and looks for each marker: logged / NOT logged / answered by
           gateway/auth (401/403/404/3xx, handler maybe not reached) / not reached / unknown (no marker found at all:
           check the export; exit 1). Shows in which file each marker was found.
  -o F (send)         manifest file (default: probe-run-<run>.json in the current folder; -o - = stdout)
  -o F (verify)       F.md → Markdown, F.json → JSON, anything else → a folder with logging-probe.md and logging-probe.json;
                      without -o: Markdown on stdout (--json: JSON)
  --dry-run           print the plan (requests, URLs, operations not sent); send nothing, write nothing
  --header 'N: V'     extra request header, e.g. auth; repeatable. $NAME / \${NAME} anywhere in the value is read from the
                      environment: 'Authorization: Bearer $STAGING_TOKEN' (single quotes keep the token out of shell
                      history; an unset variable is an error; $$ = a literal $). Values are never written to the manifest
                      or printed. Quote the whole header: --header 'Name: value'.
  --base-path P       path between --url and the spec paths (default: the spec's servers[0].url / basePath, with server
                      variable defaults, left out when the --url path already contains it; '' = none)
  --rate N            requests per second (default 2, max 50)   --timeout S   seconds per request (default 10)
  --max-ops N         send at most N operations (default 300)
  --target-is-staging the host does not look like staging but it is: send anyway. Without it such a host is refused, or
                      you are asked to confirm when running in a terminal. Looks like staging: localhost, 127.x, ::1;
                      names ending in .test or .local; a subdomain label (left of the last two labels, or three under
                      co.uk-style suffixes; dev.to, api.shop.dev are not, dev.github.io is) that contains
                      stag/stage/staging/stg/uat/sandbox as a part (staging-api, api-stg, stage2) or is exactly
                      dev/test/testing/qa/local, optionally with a number (dev, qa2, test-3; not dev-null). Never a
                      name with "prod". Private IPs (10/8, 172.16/12, 192.168/16, 169.254/16, 100.64/10, IPv6
                      fc00::/7, fe80::/10) need this flag or a confirmation.
  --include-writes --i-understand-this-is-staging   also POST/PUT/PATCH/DELETE, as a deliberately invalid request
           (Content-Type: application/json, body {}). Both flags are required. On a host that does not look like
           staging (or a private IP) also --target-is-staging; never on a host with "prod" in its name. Risk: endpoints that need no body (POST …/cancel,
           POST /internal/sync, DELETE …) may really run — only on disposable staging data.`,
  detect: `api-dead-ends detect [dir]   Read-only scan: services, languages, frameworks, specs, route files, observability hints (JSON).`,
  mcp: `api-dead-ends mcp   Stdio MCP server. Read tools: detect_project, setup_plan, build_query, spec_from_routes, analyze_usage. Write tools: init, write_report.`,
  utcp: `api-dead-ends utcp   Prints a UTCP manual whose tools call this CLI directly.`,
};
// The old name of logging-probe: say so also with --help (that is when people look for it).
if (cmd0 === 'check-logging') fail(`Unknown command check-logging. Did you mean: api-dead-ends logging-probe ${pos[1] === 'verify' ? 'verify' : 'send'} …? (active check; logging-probe --help) or api-dead-ends logging-check [dir] (static scan)?`);
if (v.help || !cmd0) {
  if (cmd0 === 'init') console.log(INIT_HELP); else if (cmd0 && CMD_HELP[cmd0]) console.log(CMD_HELP[cmd0]); else console.log(HELP);
  process.exitCode = cmd0 || v.help ? 0 : 2;
  await new Promise((r) => process.stdout.write('', r));
  process.exit(process.exitCode);
}
/** Exit only after stdout is flushed (pipes are async in Node). @param {number} code @returns {Promise<never>} */
const exitAfterFlush = (code) => new Promise(() => process.stdout.write('', () => process.exit(code)));
if (cmd0 === 'mcp') { const { serve } = await import('../src/mcp.mjs'); await serve(); await exitAfterFlush(0); }
if (cmd0 === 'init') {
  try {
    await exitAfterFlush(await runInit({ cwd: process.cwd(), flags: v, input: process.stdin, out: process.stdout, err: process.stderr }));
  } catch (e) {
    console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`);
    process.exit(e instanceof UsageError ? 2 : 1);
  }
}
if (cmd0 === 'utcp') { const { utcpManual } = await import('../src/utcp.mjs'); console.log(JSON.stringify(utcpManual(), null, 2)); await exitAfterFlush(0); }
if (cmd0 === 'probe') {
  const { probe, probeToMarkdown } = await import('../src/probe.mjs');
  if (!pos[1]) { console.error('Usage: api-dead-ends probe <url> [--pages 20] [--login] [--spec openapi.json] [--out dir]'); process.exit(2); }
  let pspec = null;
  try { pspec = v.spec ? loadSpec(parseSpecText(await readFile(v.spec, 'utf8'))) : null; } catch (e) { console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`); process.exit(2); }
  const { createInterface } = await import('node:readline');
  const waitForEnter = () => new Promise((res) => { const rl = createInterface({ input: process.stdin }); rl.once('line', () => { rl.close(); res(undefined); }); });
  try {
    const p = await probe({ url: pos[1], apiHosts: v['api-host'] ? String(v['api-host']).split(',') : [], pages: v.pages ? Number(v.pages) : undefined, login: v.login, headed: v.headed, slowMs: v['slow-ms'] ? Number(v['slow-ms']) : undefined, spec: pspec, log: (s) => console.error(s), waitForEnter });
    const md = probeToMarkdown(p);
    if (!toStdout(v.out)) {
      await mkdir(v.out, { recursive: true });
      await writeSafe(join(v.out, 'probe.json'), JSON.stringify(p, null, 2) + '\n');
      await writeSafe(join(v.out, 'probe.md'), md);
      const bad = p.rows.filter((r) => r.problem);
      console.error(`${p.pages} pages, ${p.requests} API requests, ${bad.length} problems → ${join(v.out, 'probe.md')} (add to the HTML report: report … --probe ${join(v.out, 'probe.json')})`);
    } else process.stdout.write(md);
  } catch (e) {
    console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0].slice(0, 300)}`); // Playwright call logs can contain cookies
    process.exit(1);
  }
  await exitAfterFlush(0);
}
/** Read stdin up to `max` bytes (exit 2 above it). @param {number} max */
const readStdin = async (max) => {
  /** @type {Buffer[]} */
  const parts = []; let n = 0;
  for await (const c of process.stdin) { n += c.length; if (n > max) { console.error(`Error: stdin is larger than ${Math.round(max / 1048576)} MB`); process.exit(2); } parts.push(c); }
  return Buffer.concat(parts).toString('utf8');
};
const readOr2 = async (/** @type {string} */ f) => { try { return await readFile(f, 'utf8'); } catch { console.error(`Error: cannot read ${f}`); process.exit(2); } };
if (cmd0 === 'coverage') {
  const { coverage, coverageToMarkdown } = await import('../src/coverage.mjs');
  if (!v.usage || !v.reference) { console.error('Usage: api-dead-ends coverage --usage app-logs.csv --reference ingress.csv [--spec openapi.json] [--out dir]\n  Which endpoints reach the reference source (ingress, load balancer, APM) but are missing from the application logs.'); process.exit(2); }
  let cspec = null;
  try { cspec = v.spec ? loadSpec(parseSpecText(await readFile(v.spec, 'utf8'))) : null; } catch (e) { console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`); process.exit(2); }
  const ckeep = cspec ? literalSegments(cspec, isIdSegment) : new Set();
  const c = coverage(parseUsage(await readOr2(String(v.usage)), { keep: ckeep }), parseUsage(await readOr2(String(v.reference)), { keep: ckeep }), cspec);
  const md = coverageToMarkdown(c);
  if (v.json) process.stdout.write(JSON.stringify(c, null, 2) + '\n');
  else if (!toStdout(v.out)) {
    await mkdir(v.out, { recursive: true });
    await writeSafe(join(v.out, 'coverage.md'), md);
    await writeSafe(join(v.out, 'coverage.json'), JSON.stringify(c, null, 2) + '\n');
    console.error(`not logged: ${c.notLogged.length}, under-logged: ${c.underLogged.length} → ${join(v.out, 'coverage.md')}`);
  } else process.stdout.write(md);
  await exitAfterFlush(0);
}
if (cmd0 === 'logging-check') {
  // The mirror-named active check is `logging-probe send|verify`: a swapped name must not silently report "nothing found".
  if (pos[1] === 'send' || pos[1] === 'verify') fail(`logging-check is the static scan of code and config. Did you mean: api-dead-ends logging-probe ${pos[1]} …? (logging-probe --help)`);
  for (const k of ['url', 'spec', 'run']) if (v[k] !== undefined) fail(`logging-check does not take --${k} (it scans a folder). For the active check use: api-dead-ends logging-probe send|verify (logging-probe --help)`);
  const { logCheck } = await import('../src/logcheck.mjs');
  const root = pos[1] || '.';
  if (!(await stat(root).then((x) => x.isDirectory()).catch(() => false))) fail(`Error: ${root} is not a folder. Usage: api-dead-ends logging-check [dir] [--json]`);
  const det = await detectProject(root);
  const r = await logCheck(root, { frameworks: det.services.flatMap((s) => s.frameworks) });
  if (v.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    console.log(r.findings.length ? 'Places where request logging is switched off:' : 'No explicit "do not log" settings found.');
    for (const f of r.findings) console.log(`  ${f.file}:${f.line}  [${f.framework}] ${f.what}\n      ${f.text}`);
    if (r.unknown.length) console.log(`No rules for: ${[...new Set(r.unknown)].join(', ')} — unknown, check manually or with an AI assistant.`);
    console.log(r.note);
  }
  await exitAfterFlush(0);
}
if (cmd0 === 'logging-probe') {
  const lp = await import('../src/logprobe.mjs');
  const sub = pos[1];
  const err = (/** @type {unknown} */ e) => lp.clean(String(/** @type {Error} */ (e)?.message || e).split('\n')[0].slice(0, 300));
  /** Refuse flags the subcommand does not use (a silently ignored --dry-run or --yes would mislead). @param {string[]} allowed */
  const onlyFlags = (allowed) => {
    const extra = Object.keys(v).filter((k) => v[/** @type {keyof typeof v} */ (k)] !== undefined && !allowed.includes(k));
    if (extra.length) fail(`logging-probe ${sub} does not take ${extra.map((k) => `--${k}`).join(', ')} (logging-probe --help)`);
  };
  if (sub === 'send') {
    onlyFlags(['url', 'spec', 'out', 'rate', 'timeout', 'max-ops', 'include-writes', 'i-understand-this-is-staging', 'target-is-staging', 'dry-run', 'header', 'base-path']);
    if (pos.length > 2) {
      // Never echo it: an unquoted --header 'Name:' $TOKEN puts the token here.
      const n = pos.length - 2;
      const split = (v.header || []).some((h) => /:\s*$/.test(String(h)));
      fail(`logging-probe send: ${n} unexpected extra argument(s) (not shown).${split ? ' A --header value ends with ":" — quote the whole header: --header "Name: $VAR" (or \'Name: $VAR\' to keep the token out of shell history).' : ' Quote --header values that contain spaces: --header "Name: value".'}`);
    }
    if (!v.url || !v.spec) fail('Usage: api-dead-ends logging-probe send --url <STAGING base URL> --spec openapi.json [-o probe-run.json] [--dry-run]   (logging-probe --help)');
    if (!!v['include-writes'] !== !!v['i-understand-this-is-staging']) fail('Write methods need both --include-writes and --i-understand-this-is-staging (see logging-probe --help for the risk).');
    let doc, lspec;
    try { doc = parseSpecText(await readFile(v.spec, 'utf8')); lspec = loadSpec(doc); } catch (e) { fail(`Error: ${err(e)}`); }
    let t;
    try { t = lp.checkTarget(String(v.url)); } catch (e) { fail(`Error: ${err(e)}`); }
    /** @type {Array<[string, string]>} */
    const headers = [];
    try { for (const h of v.header || []) headers.push(lp.parseHeader(String(h))); } catch (e) { fail(`Error: ${err(e)}`); }
    const rate = numFlag('rate', 0.1, 50) ?? 2;
    const timeoutMs = (numFlag('timeout', 1, 300) ?? 10) * 1000;
    const maxOps = numFlag('max-ops', 1, 5000) ?? 300;
    const baseOverride = v['base-path'] === undefined ? undefined : String(v['base-path']);
    const specBase = lp.specBasePath(doc);
    const includeWrites = !!v['include-writes'];
    const planned = lp.planProbes(/** @type {any} */ (lspec), { basePath: t.path, specBase, baseOverride, origin: t.origin, includeWrites, maxOps });
    const gate = lp.stagingGate({ origin: t.origin, includeWrites, targetIsStaging: !!v['target-is-staging'], tty: !!(process.stdin.isTTY && process.stderr.isTTY) });
    if (v['dry-run']) {
      process.stdout.write(`Dry run: nothing is sent, nothing is written. Target ${lp.clean(t.origin + t.path)}${headers.length ? `, extra headers: ${headers.map(([k]) => k).join(', ')} (values hidden)` : ''}.\n`);
      process.stdout.write(lp.planToText(planned) + '\n');
      if (gate.action !== 'go') process.stdout.write(`\nNote: a real run would ${gate.action === 'ask' ? 'ask for confirmation' : 'be refused'}: ${gate.reason}\n`);
      await exitAfterFlush(0);
    }
    if (!planned.plan.length) fail(`Nothing to send: ${planned.notSent.length} operation(s), none of them can be probed (see --dry-run for the reasons).`);
    console.error(`WARNING: logging-probe sends real requests to ${lp.clean(t.origin)}. Use it on STAGING only — never on production.`);
    if (gate.action === 'refuse') fail(`Refused: ${gate.reason}`);
    // The manifest is the only marker → operation map: check -o before anything is sent (and before any question).
    const run = lp.newRunId();
    const out = v.out === undefined ? `probe-run-${run}.json` : String(v.out);
    const toOut = out !== '-';
    if (toOut) {
      if (/[/\\]$/.test(out) || /(^|[/\\])\.{1,2}$/.test(out)) fail(`Error: -o ${lp.clean(out)} names a folder — nothing sent. Give a file name (e.g. -o probe-run.json) or -o - for stdout.`);
      const st = await lstat(out).catch((e) => (e.code === 'ENOENT' ? null : e));
      if (st instanceof Error) fail(`Error: cannot use -o ${lp.clean(out)}: ${err(st)} — nothing sent.`);
      if (st && !st.isFile()) fail(`Error: -o ${lp.clean(out)} ${st.isDirectory() ? 'is a directory' : st.isSymbolicLink() ? 'is a symlink' : 'is not a regular file'} — nothing sent. Give a file name (e.g. -o probe-run.json) or -o - for stdout.`);
      try { await mkdir(dirname(out), { recursive: true }); await access(dirname(out), fsConstants.W_OK); }
      catch (e) { fail(`Error: cannot write -o ${lp.clean(out)}: ${err(e)} — nothing sent.`); }
    }
    if (gate.action === 'ask') {
      const { createInterface } = await import('node:readline');
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      const a = await new Promise((res) => { rl.once('close', () => res('')); rl.question(`${gate.reason} Send ${planned.plan.length} request(s) to it anyway? It must be staging. [y/N]: `, res); });
      rl.close();
      if (!/^y(es)?$/i.test(String(a).trim())) fail('Nothing sent.');
    }
    if (includeWrites) console.error('WARNING: --include-writes: POST/PUT/PATCH/DELETE are sent as invalid requests ({}); endpoints that need no body may really run.');
    if (headers.length && t.origin.startsWith('http:') && !lp.isLoopbackHost(new URL(t.origin).hostname)) console.error('WARNING: --header values go over plain http.');
    let m;
    try { m = await lp.sendProbes({ url: String(v.url), spec: /** @type {any} */ (lspec), specBase, baseOverride, headers, includeWrites, rate, timeoutMs, maxOps, run, version: VERSION, log: (s) => console.error(s) }); }
    catch (e) { fail(`Error: ${err(e)}`); }
    const json = JSON.stringify(m, null, 2) + '\n';
    if (toOut) {
      try { await writeSafe(out, json); }
      catch (e) { console.error(`Could not write ${lp.clean(out)}: ${err(e)} — the manifest follows on stdout; save it, verify needs it.`); process.stdout.write(json); await exitAfterFlush(1); }
    } else process.stdout.write(json);
    const reached = m.probes.filter((/** @type {any} */ p) => p.status).length;
    if (!reached) {
      console.error(`No request reached the target: all ${m.probes.length} failed (${[...new Set(m.probes.map((/** @type {any} */ p) => p.error))].join(', ')}). Check --url, VPN and DNS.${toOut ? ` Manifest: ${lp.clean(out)}` : ''}`);
      await exitAfterFlush(1);
    }
    console.error(`${m.probes.length} requests sent (${m.probes.length - reached} failed), ${m.notSent.length} operations not sent${toOut ? ` → ${lp.clean(out)}` : ''}\n`);
    console.error(lp.searchHints(m, toOut ? lp.clean(out) : '<the manifest from stdout, saved to a file>'));
    await exitAfterFlush(0);
  }
  if (sub === 'verify') {
    onlyFlags(['run', 'logs', 'out', 'json']);
    const files = [...logsList, ...pos.slice(2)];
    if (!v.run || !files.length) fail('Usage: api-dead-ends logging-probe verify --run probe-run.json --logs <export file|-> [--logs more…] [--json] [-o FILE.md|FILE.json|DIR]');
    if (files.filter((f) => f === '-').length > 1) fail('stdin (-) can be read only once');
    let m;
    try { m = lp.checkManifest(JSON.parse(await readFile(String(v.run), 'utf8'))); } catch (e) { fail(`Error: ${lp.clean(v.run)}: ${err(e)}`); }
    /** @type {Map<number, number>} */
    const hits = new Map();
    /** @type {Array<{ file: string, hits: Map<number, number> }>} */
    const perFile = [];
    let bytes = 0, lines = 0;
    for (const f of files) {
      /** @type {Map<number, number>} */
      const fh = new Map();
      try { const st = await lp.scanStream(lp.openLog(f), m.run, fh); bytes += st.bytes; lines += st.lines; }
      catch (e) { fail(`Error: cannot read ${lp.clean(f)}: ${err(e)}`); }
      for (const [k, n] of fh) hits.set(k, (hits.get(k) || 0) + n);
      perFile.push({ file: f, hits: fh });
    }
    const r = lp.verdicts(m, hits, { files, perFile, bytes, lines });
    const md = lp.verdictsToMarkdown(r);
    const rj = JSON.stringify(r, null, 2) + '\n';
    const o = v.out === undefined || v.out === '-' ? '' : String(v.out);
    /** @type {string} */
    let wrote = '';
    try {
      if (/\.md$/i.test(o)) { await writeSafe(o, md); wrote = o; }
      else if (/\.json$/i.test(o)) { await writeSafe(o, rj); wrote = o; }
      else if (o) {
        await mkdir(o, { recursive: true });
        await writeSafe(join(o, 'logging-probe.md'), md);
        await writeSafe(join(o, 'logging-probe.json'), rj);
        wrote = join(o, 'logging-probe.md');
      }
    } catch (e) { fail(`Error: cannot write ${lp.clean(o)}: ${err(e)}`); }
    if (!o) process.stdout.write(v.json ? rj : md);
    else if (v.json) process.stdout.write(rj);
    console.error(`${lp.summaryLine(r.totals)}${wrote ? ` → ${lp.clean(wrote)}` : ''}`);
    for (const w of r.warnings) console.error(`WARNING: ${w}`);
    await exitAfterFlush(r.found ? 0 : 1);
  }
  fail('Usage: api-dead-ends logging-probe send --url <STAGING base URL> --spec openapi.json [-o probe-run.json] [--dry-run]\n       api-dead-ends logging-probe verify --run probe-run.json --logs <export file|->   (logging-probe --help)');
}
if (cmd0 === 'detect') { console.log(JSON.stringify(await detectProject(pos[1] || '.'), null, 2)); await exitAfterFlush(0); }
if (cmd0 === 'spec') {
  if (!['from-routes', 'from-next'].includes(pos[1]) || !pos[2]) { console.error('Usage: api-dead-ends spec from-routes <routes.txt|routes.json|-> [-o openapi.json]   (- reads stdin: bin/rails routes | api-dead-ends spec from-routes - -o openapi.json)\n       api-dead-ends spec from-next <next.js project dir> [-o openapi.json]'); process.exit(2); }
  if (pos[1] === 'from-next' && pos[2] === '-') { console.error('Error: spec from-next takes a project folder, not stdin'); process.exit(2); }
  if (pos[1] === 'from-next' && !(await stat(pos[2]).then((x) => x.isDirectory()).catch(() => false))) { console.error(`Error: ${pos[2]} is not a directory`); process.exit(2); }
  let skippedLines = 0;
  /** @type {Array<{ method: string, path: string }>} */
  let routes;
  if (pos[1] === 'from-next') routes = await (await import('../src/routes.mjs')).scanNext(pos[2]);
  else {
    // Route dumps can hold secrets (e.g. a mounted app's config), so only METHOD + path is kept and unrecognised lines are never printed.
    const text = pos[2] === '-' ? await readStdin(20 * 1024 * 1024) : await readOr2(pos[2]);
    const d = parseRoutesDetailed(text);
    routes = d.routes; skippedLines = d.skipped;
  }
  if (skippedLines) console.error(`${skippedLines} lines not recognised (not shown)`);
  if (!routes.length) { console.error(pos[1] === 'from-next' ? 'No Next.js routes found (looked for app/**/route.* and pages/api/** under that folder).' : 'No routes recognised. Expected lines like "GET /users/:id" or a framework route dump.'); process.exit(2); }
  const doc = JSON.stringify(routesToOpenApi(routes, { title: v.title }), null, 2) + '\n';
  if (!toStdout(v.out)) await mkdir(join(v.out, '..'), { recursive: true });
  if (await emit(v.out, doc)) console.error(`${routes.length} routes → ${v.out}`);
  await exitAfterFlush(0);
}

// Spec first: literal spec segments (oauth2, 2024…) are never folded into {id}.
let spec = null;
try {
  spec = v.spec ? loadSpec(parseSpecText(await readFile(v.spec, 'utf8'))) : null;
} catch (e) {
  console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`);
  process.exit(2);
}
const keep = spec ? literalSegments(spec, isIdSegment) : new Set();
/** @type {any} */ (fields).keep = [...keep];
/** @type {any} */ (fields).literals = spec ? [...specSegments(spec)] : [];

try {
  const cmd = pos[0];

  if (cmd === 'query') {
    // These values are pasted into shell commands the user will run: no quotes, $, ;, spaces…
    for (const k of ['service', 'index', 'preset', 'metric', 'response']) if (v[k] != null && !/^[\w.:@\/*-]{1,200}$/.test(String(v[k]))) fail(`--${k} may contain only letters, digits and . _ - : / * @`);
    const src = Object.hasOwn(SOURCES, pos[1]) ? SOURCES[pos[1]] : undefined;
    if (!src) fail(`Unknown source "${pos[1]}". Use: ${Object.keys(SOURCES).join(', ')}`);
    // --days goes into printed shell arithmetic: a whole number of days only
    if (v.days !== undefined) {
      const d = numFlag('days', 1, 3650);
      if (!Number.isInteger(d)) fail('--days must be a whole number of days');
      fields.days = d;
    }
    let text = src.query(fields);
    if (v.response) {
      // keep the file name in the printed instructions consistent with NEXT-STEPS.md
      text = text.replace(/> [\w.\/-]+\.json\b/g, `> ${v.response}`).replace(/(api-dead-ends convert \S+) [\w.\/<>-]+\.json\b/g, `$1 ${v.response}`);
      if (!/> /.test(text)) text += `\n# Save the response as: ${v.response}`;
    }
    console.log(text);
  } else if (cmd === 'convert') {
    const src = Object.hasOwn(SOURCES, pos[1]) ? SOURCES[pos[1]] : undefined;
    if (!src || !pos[2]) fail('Usage: api-dead-ends convert <source> <response-file> [-o usage.csv]');
    /** @type {Map<string, any>} */
    const acc = new Map();
    if (v.duplicates === '-' && toStdout(v.out)) fail('--duplicates - would mix with the usage CSV on stdout. Give a file name (--duplicates dup.json), or write the CSV to a file with -o usage.csv.');
    if (pos[1] === 'accesslog') {
      const st = await accesslog.stream(pos.slice(2), (r) => addRow(acc, r, { keep, daily: v.daily, hourly: v.hourly, dayFromTime: true }), v.duplicates ? { duplicates: { windowSec: v['dup-window'] ? Number(v['dup-window']) : 2, keep } } : {});
      console.error(`${st.lines} lines read, ${st.bad} not recognized`);
      if (st.duplicates) {
        const dupJson = JSON.stringify(st.duplicates, null, 2) + '\n';
        if (v.duplicates === '-') process.stdout.write(dupJson);
        else {
          await writeSafe(String(v.duplicates), dupJson);
          console.error(`${st.duplicates.rows.length} endpoints with repeated non-GET requests → ${v.duplicates} (add to the report: report … --duplicates ${v.duplicates})`);
        }
      }
    } else {
      for (const f of pos.slice(2)) for (const r of src.parse(await readFile(f, 'utf8'), fields)) addRow(acc, r, { keep, daily: v.daily, hourly: v.hourly });
    }
    const csv = toCsv([...acc.values()].sort((a, b) => b.calls - a.calls));
    if (await emit(v.out, csv)) console.error(`${acc.size} method+path pairs → ${v.out}`);
    if (!spec && pos[1] !== 'csv') console.error('Note: no --spec given. Pass the same --spec as for `report`, so literal path segments from your spec (v1beta1, oauth2…) are not folded into {id}.');
    if (acc.size && [...acc.values()].every((r) => !r.first_seen)) console.error('Note: the response has no first/last seen dates. Pass --days N to `report` so it knows the window length.');
  } else if (cmd === 'fetch' && !['kibana', 'victorialogs', 'elasticsearch'].includes(String(pos[1]))) {
    fail('Usage: api-dead-ends fetch elasticsearch|kibana|victorialogs …   (api-dead-ends fetch --help)');
  } else if (cmd === 'fetch' && pos[1] === 'kibana') {
    if (!v.url || !v.service) fail('Usage: api-dead-ends fetch kibana --url "<Kibana Discover URL with the data view>" --service <name> [--days 15] [--daily] [--spec F] [-o usage.csv]');
    const { fetchKibana } = await import('../src/adapters/kibana.mjs');
    const { rows, skipped, errors } = await fetchKibana({ ...fields, url: String(v.url), service: String(v.service), days: numFlag('days', 1, 3650) ?? 15, log: (m) => console.error(m),
      errors: !!v.errors, errorHours: Math.round(numFlag('error-hours', 1, 24 * 31) ?? 24), traceField: v['trace-field'], errorField: v['error-field'],
      errorService: v['error-service'], errorLevel: v['error-level'] });
    await writeFetched(rows, errors);
    if (skipped.length) console.error(`WARNING: ${skipped.length} time windows skipped — usage table is incomplete.`);
  } else if (cmd === 'fetch' && pos[1] === 'victorialogs') {
    if (!v.url) fail('Usage: api-dead-ends fetch victorialogs --url http://<victoria-logs>:9428 [--service X] [--days 7] [--hourly] [--errors errors.json] [-o usage.csv]');
    const { fetchVictoriaLogs, httpRequest } = await import('../src/adapters/vlogs.mjs');
    if (v.tenant !== undefined && !/^\d{1,10}(:\d{1,10})?$/.test(String(v.tenant))) fail('--tenant must be AccountID:ProjectID, e.g. 0:0');
    const { rows, truncated, errors } = await fetchVictoriaLogs(httpRequest(String(v.url), { tenant: v.tenant }), { ...fields, days: numFlag('days', 1, 3650) ?? 7,
      errors: !!v.errors, errorHours: Math.round(numFlag('error-hours', 1, 24 * 31) ?? 24), traceField: v['trace-field'], errorField: v['error-field'],
      errorService: v['error-service'], errorLevel: v['error-level'], errorMatch: v['error-match'], host: v.host, hostField: v['host-field'],
      maxRows: numFlag('max-rows', 1, 10_000_000), log: (m) => console.error(m) });
    await writeFetched(rows, errors);
    if (truncated.length) console.error(`WARNING: ${truncated.length} day(s) cut at --max-rows — usage table is incomplete.`);
  } else if (cmd === 'fetch') {
    if (pos[1] !== 'elasticsearch' || !v.url || !v.index) fail('Usage: api-dead-ends fetch elasticsearch --url <es-url> --index <pattern> [--service X]\n       api-dead-ends fetch victorialogs --url http://<victoria-logs>:9428 [--service X]\n       api-dead-ends fetch kibana --url "<Kibana Discover URL>" --service X   (log in in the browser; needs Playwright)');
    if (v.errors) fail('--errors works with fetch kibana and fetch victorialogs; for fetch elasticsearch it is not supported yet.');
    const key = process.env.ES_API_KEY;
    const esBase = String(v.url).replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(esBase)) fail('--url must start with http:// or https://');
    let esHost = '';
    try { esHost = new URL(esBase).hostname; } catch { fail('--url is not a valid URL'); }
    if (key && /^http:/i.test(esBase) && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(esHost)) fail('ES_API_KEY over plain http would send the key in clear text. Use https://, or an SSH tunnel to http://localhost.');
    const search = async (/** @type {any} */ body) => {
      const r = await fetch(`${esBase}/${encodeURIComponent(String(v.index))}/_search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `ApiKey ${key}` } : {}) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(180_000),
        redirect: 'error', // a redirect would re-send the API key to wherever it points
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };
    // duration unit: --duration-unit, the field name (event.duration → ns …), or the values (median and max)
    if (fields.durationField) {
      const { isUnit, knownUnit, guessUnit, unitUnclear } = await import('../src/duration.mjs');
      if (isUnit(fields.durationUnit)) console.error(`Duration: ${fields.durationField} in ${fields.durationUnit} (--duration-unit)`);
      else if (knownUnit(fields.durationField)) console.error(`Duration: ${fields.durationField} in ${knownUnit(fields.durationField)} (from the field name; --duration-unit to change)`);
      else {
        const filter = [{ range: { [fields.timeField || '@timestamp']: { gte: 'now-1d' } } }, ...(fields.service ? [{ match_phrase: { [fields.serviceField || 'service.name']: fields.service } }] : [])];
        const st = await es.durationStats(search, { field: fields.durationField, filter });
        const u = guessUnit(st.median, st.max);
        if (u) { fields.durationUnit = u; console.error(`Duration: ${fields.durationField} in ${u} (guessed from the values; --duration-unit to change)`); }
        else { console.error(unitUnclear(fields.durationField, st.median, st.max)); fields.durationField = undefined; }
      }
    }
    const { rows, skipped } = await es.collect(search, { ...fields, windowHours: v['window-hours'] ? Number(v['window-hours']) : 3, onProgress: (m) => console.error(m) });
    /** @type {Map<string, any>} */
    const acc = new Map();
    for (const r of rows) addRow(acc, r, { keep, daily: v.daily, hourly: v.hourly });
    const csv = toCsv([...acc.values()].sort((a, b) => b.calls - a.calls));
    await emit(v.out, csv);
    if (skipped.length) console.error(`WARNING: ${skipped.length} time windows skipped — usage table is incomplete.`);
  } else if (cmd === 'report') {
    if (!v.usage) fail('Usage: api-dead-ends report --usage <usage.csv> [--spec <openapi.json|yaml>]\n  usage.csv comes from `convert` or `fetch` (traffic data). No spec? The report then covers traffic only (errors, changes, durations); `api-dead-ends spec from-routes <routes.txt>` builds one from a route list. Not sure where to start? `api-dead-ends init`.');
    const trafficOnly = !spec;
    if (trafficOnly) for (const k of ['e2e', 'baseline', 'write-baseline']) if (v[k] !== undefined) fail(`--${k} needs --spec: without a spec nothing can be compared with it.`);
    if (v['write-baseline'] === '-' && toStdout(v.out)) fail('--write-baseline - would mix with the report on stdout. Give a file name (--write-baseline baseline.json), or write the report to a folder with --out DIR.');
    // number flags first: a bad value is reported before any note about the data
    const num = (/** @type {string} */ k, /** @type {number} */ min, /** @type {number} */ max, /** @type {boolean} */ whole = false) => {
      if (v[k] === undefined) return undefined;
      const x = Number(v[k]);
      if (!Number.isFinite(x) || x < min || x > max) fail(`--${k} must be a ${whole ? 'whole number' : 'number'} between ${min} and ${max}`);
      if (whole && !Number.isInteger(x)) fail(`--${k} must be a whole number between ${min} and ${max}`);
      return x;
    };
    const share = num('error-share', 0, 100); // always a percent: 1 = 1%, 0.5 = 0.5%
    const nums = { rare: num('rare', 1, 1e9), errorMin: num('error-min', 1, 1e9), errorCount: num('error-count', 1, 1e12, true), days: num('days', 1, 3650) };
    // the baseline is checked before any output: a bad file must not leave a half-written report on stdout
    const baselineFile = v.baseline ? await readBaseline(String(v.baseline)) : null;
    const usageText = await readFile(v.usage, 'utf8');
    // --words decides for every output of the run. Without it: fold, or hide with --data-only — then for EVERY output
    // (stdout, stderr, report.md/json/html, the agent JSON, baseline lines): an agent may read any of them.
    const wordMode = WORD_MODES.includes(String(v.words)) ? /** @type {'show'|'fold'|'hide'} */ (String(v.words)) : v['data-only'] ? 'hide' : 'fold';
    const errorsText = v.errors ? await readFile(v.errors, 'utf8') : null;
    const probe = v.probe ? JSON.parse(await readFile(v.probe, 'utf8')) : null;
    const duplicates = v.duplicates ? JSON.parse(await readFile(v.duplicates, 'utf8')) : null;
    const failOn = v['fail-on']?.split(',').map((x) => x.trim()).filter(Boolean);
    for (const x of failOn || []) if (!['new-shadow', 'deprecated-growth'].includes(x)) fail(`--fail-on: unknown check "${x}". Use: new-shadow, deprecated-growth`);
    /** The whole analysis. @param {'show'|'fold'|'hide'} wordMode */
    const analyze = async (wordMode) => {
      // Words in undocumented paths (customer slugs, names) are folded before any analysis; usage.csv itself stays raw.
      // Without a spec no word is known: fold only positions with many different words (slugs, names), not route names.
      const fOpt = { mode: wordMode, keepPreflight: !!v['keep-preflight'], ...(trafficOnly ? { minSiblings: TRAFFIC_MIN_SIBLINGS } : {}) };
      const fd = foldWords(parseUsage(usageText, { keep, daily: true }), spec || EMPTY_SPEC, fOpt);
      const dailyRows = fd.rows;
      let hourlyRows = foldWords(parseUsage(usageText, { keep, hourly: true }), spec || EMPTY_SPEC, fOpt).rows;
      let rspec = spec;
      /** @type {((omEp: number, omReq: number) => void) | null} */
      let noSpecNote = null;
      // No spec: the operations come from the traffic (after word folding); nothing is "undocumented" or "not called".
      if (trafficOnly) {
        const ts = specFromTraffic(dailyRows, { keepPreflight: !!v['keep-preflight'] });
        rspec = ts;
        // endpoints over the cap stay in the daily rows (classify counts their requests); "What changed today" lists
        // endpoints, so they leave the hourly rows
        if (ts.omitted.size) hourlyRows = withoutOmitted(hourlyRows, ts);
        noSpecNote = (/** @type {number} */ om, /** @type {number} */ omReq) => {
          const wordsNote = wordMode === 'hide' ? ' Words in paths are hidden as {word}, so different routes can merge: pass --spec, or --words fold if you agree to share path words.'
            : wordMode === 'fold' ? ` Words are folded into {word} only where one position holds ${TRAFFIC_MIN_SIBLINGS}+ different words: pass --words hide before sharing report.md / report.html.` : '';
          console.error(`Note: no --spec — traffic only: ${plural(ts.ops.length, 'endpoint')} from the usage table${om ? ` (${plural(om, 'endpoint')} (${plural(omReq, 'request')}) left out: at most ${num1(ts.ops.length)} are kept — endpoints with 5xx first, then new ones (about 10% of the cap), then the busiest; their requests still count in the totals)` : ''}. Errors, durations and changes are reported; undocumented and not-called endpoints need a spec.${wordsNote}`);
        };
      }
      if (!rspec) throw new Error('no spec');
      const hasDays = dailyRows.some((x) => x.day);
      // one row per method+path (after folding, with or without a day column): the summary counts these pairs
      const rows = [...dailyRows.reduce((acc, x) => addRow(acc, { ...x, day: undefined }, { template: false }), new Map()).values()];
      if (!rows.reduce((acc, x) => acc + x.calls, 0)) fail(`No traffic in ${v.usage}: 0 requests. Every endpoint would look "not seen", which says nothing. Check the query, the service name and the window.`);
      const cOpt = { rare: nums.rare, keepPreflight: v['keep-preflight'], errorMin: nums.errorMin, errorCount: nums.errorCount, errorShare: share === undefined ? undefined : share / 100,
        words: wordMode, twins: v.twins === undefined ? (trafficOnly ? false : undefined) : v.twins === 'on' };
      // With per-day data the window is what the data covers; --days only applies to tables without dates.
      const win = hasDays ? computeWindows(dailyRows, rspec, { ...cOpt, includeToday: v['include-today'] }) : null;
      if (win && v.days && Number(v.days) !== win.windows.all.window.days) console.error(`Note: the data covers ${win.windows.all.window.days} days; --days ${v.days} is ignored for per-day data.`);
      if (win?.droppedToday) console.error(`Note: today is incomplete and left out of the 30/7/3/1-day windows (add --include-today to count it)${hourlyRows.some((x) => x.hour) ? '; "What changed today" always uses today\'s full hours' : ''}.`);
      const r = win ? win.windows.all : classify(rows, rspec, { ...cOpt, days: nums.days });
      // printed once the report's window is known: the left-out requests are those of that window, as in the report
      if (noSpecNote) noSpecNote(Number(/** @type {any} */ (r.api).omittedEndpoints) || 0, Number(/** @type {any} */ (r.api).omittedRequests) || 0);
      const { computeChanges } = await import('../src/changes.mjs');
      const changes = hourlyRows.some((x) => x.hour) ? computeChanges(hourlyRows, rspec, { keepPreflight: !!v['keep-preflight'] }) : null;
      // E2E coverage counts every row, today included: the QA run usually just finished.
      const e2e = v.e2e ? e2eCoverage(classify(rows, rspec, { ...cOpt, days: win ? win.windows.all.window.days : nums.days }),
        { ignore: v['e2e-ignore'] ? String(v['e2e-ignore']).split(',').map((x) => Number(x.trim())).filter(Boolean) : E2E_IGNORE }) : null;
      const excludedToday = win?.excludedDay || null;
      const extra = { spikes: win?.spikes || [], toolVersion: VERSION, changes, tz: v.tz, e2e, excludedToday, folded: fd.folded, words: wordMode, surface: /** @type {'cli'} */ ('cli'), dataOnly: !!v['data-only'],
        // --data-only without --include-error-texts: no error texts in ANY output of the run (counts and timelines only)
        // every output (report.md/json/html, --json, the agent JSON) gets errors.json through the allow-list
        // service names: only without --data-only and words hide (then a count)
        errors: errorsText == null ? null : errorsAllowList({ ...errorsFile(JSON.parse(errorsText), wordMode, rspec), ...(v['data-only'] && !v['include-error-texts'] ? { textsLeftOut: true } : {}) },
          { includeTexts: !(v['data-only'] && !v['include-error-texts']), hideServices: !!v['data-only'] || wordMode === 'hide' }), probe, duplicates };
      return { r, extra, win, spec: rspec };
    };
    if (v.tz) { try { new Intl.DateTimeFormat('en-US', { timeZone: String(v.tz) }); } catch { console.error(`Note: unknown time zone --tz ${v.tz}; hours are shown in UTC only.`); } }
    const main = await analyze(wordMode);
    const { r, extra, win } = main;
    const e2e = extra.e2e, excludedToday = extra.excludedToday;
    spec = main.spec;
    const md = toMarkdown(r, extra);
    // For agents: an untrusted-data envelope with escaped paths; error texts only with --include-error-texts.
    const agentJson = () => JSON.stringify(dataOnlyReport(r, extra, { includeErrorTexts: !!v['include-error-texts'] }), null, 2) + '\n';
    if (v.json && toStdout(v.out)) process.stdout.write(v['data-only'] ? agentJson() : toJson(r, extra));
    else if (!toStdout(v.out)) {
      await mkdir(v.out, { recursive: true });
      await writeSafe(join(v.out, 'report.md'), md);
      await writeSafe(join(v.out, 'report.json'), toJson(r, extra));
      if (v['data-only']) await writeSafe(join(v.out, 'report.agent.json'), agentJson());
      if (v.html !== false) {
        await writeSafe(join(v.out, 'report.html'), toHtml(r, { ...extra, win }));
      }
      const t = r.totals;
      console.error(toTerminal(r, { color: process.stderr.isTTY && !process.env.NO_COLOR, spikes: extra.spikes, changes: extra.changes, tz: v.tz, e2e, excludedToday, errors: extra.errors }) + '\n');
      const om = /** @type {any} */ (r.api).omittedEndpoints || 0;
      const omText = om ? `, ${plural(om, 'endpoint')} (${plural(Number(/** @type {any} */ (r.api).omittedRequests) || 0, 'request')}) left out` : '';
      if (trafficOnly) console.error(`${plural(t.operations, 'endpoint')} (traffic only, no spec)${omText}: server errors ${num1(t.serverErrors)} (+${num1(t.serverErrorsBelowThreshold)} below threshold), rare ${num1(t.rare)}, used ${num1(t.used)} → ${join(v.out, 'report.md')} · report.html`);
      else console.error(`${plural(t.operations, 'operation')}: server errors ${num1(t.serverErrors)} (+${num1(t.serverErrorsBelowThreshold)} below threshold), undocumented ${num1(t.shadow)}${t.ambiguous ? ` (${num1(t.ambiguous)} a word on a parameter)` : ''}, not called ${num1(t.not_seen ?? 0)}, rare ${num1(t.rare)}, deprecated in use ${num1(t.deprecated_in_use)}, used ${num1(t.used)} → ${join(v.out, 'report.md')} · report.html`);
    } else {
      if (v['data-only']) console.error('Note: --data-only without --json prints report.md (words hidden), not the agent envelope; add --json for that.');
      process.stdout.write(md);
    }
    if (v['write-baseline']) await emit(v['write-baseline'], JSON.stringify(makeBaseline(r), null, 2) + '\n');
    if (v.baseline) {
      // a {word} in this run never stands for a spec word: the vocabulary keeps such keys apart
      const cmp = compareBaseline(r, /** @type {any} */ (baselineFile), { failOn, vocab: specVocabulary(spec), legacyVocab: specVocabulary(spec, { parts: false }) });
      for (const s of cmp.newShadow) console.error(`NEW SHADOW: ${s.method} ${s.path} (${s.calls} calls)`);
      for (const e of cmp.depGrowth) console.error(`DEPRECATED GROWTH: ${e.method} ${e.path} (${e.calls} calls)`);
      if (cmp.fail) process.exitCode = 1;
    }
  } else fail(`Unknown command "${cmd}".\n\n${HELP}`);
} catch (e) {
  console.error(`Error: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`);
  process.exit(2);
}

function errorsFile(/** @type {any} */ j, /** @type {string} */ words, /** @type {any} */ spec) {
  if (!j || !Array.isArray(j.endpoints)) fail(`${v.errors} is not an error-texts file (from fetch kibana|victorialogs --errors).`);
  // error texts carry the logged path; the changes table the spec operation: note which operation each one is
  const vocab = words === 'hide' && spec ? specVocabulary(spec) : null;
  for (const e of j.endpoints) {
    if (!e || typeof e !== 'object') continue;
    delete e.op; // only ever derived here: an `op` already in the file is not trusted
    if (typeof e.method !== 'string' || typeof e.path !== 'string') continue;
    const op = spec ? matchOp(spec.ops, e.method, e.path) : null;
    // --words hide (the default for --data-only): the logged path loses its words too, like every other path
    if (vocab) e.path = maskWords(e.path, vocab);
    if (op && op.path !== e.path) e.op = op.path;
  }
  return j;
}

/** A baseline file (from --write-baseline), checked; exit 2 with the bad part named. @param {string} file */
async function readBaseline(file) {
  const bad = (/** @type {string} */ why) => fail(`${file} is not an api-dead-ends baseline file (from --write-baseline): ${why}.`);
  /** @type {any} */
  let bl;
  let text = '';
  try { text = await readFile(file, 'utf8'); } catch (e) { fail(`${file} cannot be read (${/** @type {any} */ (e).code || 'error'}).`); }
  try { bl = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { bad('not valid JSON'); }
  if (!bl || typeof bl !== 'object' || Array.isArray(bl)) bad('not a JSON object');
  if (Number(bl.schemaVersion) > 2) fail(`${file}: baseline schemaVersion ${Number(bl.schemaVersion)} is newer than this api-dead-ends supports; upgrade api-dead-ends.`);
  if (!Array.isArray(bl.shadow) || !bl.shadow.every((/** @type {unknown} */ y) => typeof y === 'string')) bad('"shadow" must be a list of strings');
  if (bl.deprecatedInUse !== undefined && (!Array.isArray(bl.deprecatedInUse) || !bl.deprecatedInUse.every((/** @type {any} */ d) => d && typeof d === 'object' && typeof d.key === 'string')))
    bad('"deprecatedInUse" must be a list of { key, calls }');
  return bl;
}

/** @param {string} k @param {number} min @param {number} max */
function numFlag(k, min, max) {
  if (v[k] === undefined) return undefined;
  const x = Number(v[k]);
  if (!Number.isFinite(x) || x < min || x > max) fail(`--${k} must be a number between ${min} and ${max}`);
  return x;
}

/** fetch output: the usage table first (the main result), then error texts. @param {any[]} rows @param {any} errors */
async function writeFetched(rows, errors) {
  /** @type {Map<string, any>} */
  const acc = new Map();
  for (const r of rows) addRow(acc, r, { keep, daily: v.daily, hourly: v.hourly });
  const csv = toCsv([...acc.values()].sort((a, b) => b.calls - a.calls));
  if (await emit(v.out, csv)) console.error(`${acc.size} rows → ${v.out}`);
  if (v.errors && errors) {
    try { await writeSafe(String(v.errors), JSON.stringify(errors, null, 2) + '\n'); console.error(`Error texts for ${errors.endpoints.length} endpoints → ${v.errors}`); }
    catch (e) { console.error(`Could not write ${v.errors}: ${String(/** @type {Error} */ (e).message).split('\n')[0]}`); process.exitCode = 1; }
  } else if (v.errors) console.error('No error texts collected (see the messages above).');
}

/** 5,000 @param {number} x */
function num1(x) { return Number(x).toLocaleString('en-US'); }
/** "1 endpoint", "5,000 endpoints" @param {number} x @param {string} w */
function plural(x, w) { return `${num1(x)} ${w}${x === 1 ? '' : 's'}`; }

/** `-o -` or no -o: the result goes to stdout. @param {unknown} o */
function toStdout(o) { return !o || o === '-'; }

/** Write data to the -o file (via writeSafe: no symlinks, no directories) or to stdout for `-o -` / no -o.
 * @param {unknown} file @param {string} data @returns {Promise<boolean>} true when a file was written */
async function emit(file, data) {
  if (toStdout(file)) { process.stdout.write(data); return false; }
  await writeSafe(String(file), data);
  return true;
}

/** @param {string} msg @returns {never} */
function fail(msg) {
  console.error(msg);
  process.exit(2);
}
