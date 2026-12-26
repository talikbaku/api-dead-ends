# Sources

Back to [README](../README.md). Every source works the same way: `query <source>` prints a query, you run it with your own access and save the response, `convert <source> <file>` turns it into a usage table.


| Source | Command | History it usually keeps | Verified |
|---|---|---|---|
| Elasticsearch / OpenSearch / Kibana | `query elasticsearch`, `fetch elasticsearch` (`--hourly`), `fetch kibana` (`--hourly`, `--errors`) | log retention (often 7–30 days) | ✅ real data |
| Datadog APM metrics | `query datadog-apm` (`--hourly`) | ~15 months — best for "not seen" | docs only |
| Datadog Logs / Spans | `query datadog` | ~15 days | docs only |
| Prometheus, Thanos, Mimir, VictoriaMetrics | `query prometheus --preset …` | 15 days to months | docs only |
| Grafana Loki | `query loki` | log retention | docs only |
| VictoriaLogs (LogsQL) | `query victorialogs`, `fetch victorialogs` (fields detected; `--hourly`, `--errors`) | log retention | ✅ real data (Kong JSON access logs) |
| Azure Application Insights / API Management | `query appinsights`, `query azure-apim` | 90 days by default | docs only |
| AWS CloudWatch Logs Insights / Athena (ALB logs) | `query cloudwatch`, `query athena` | as configured | docs only |
| GCP BigQuery (load balancer logs) | `query bigquery` | as configured | docs only |
| New Relic / Dynatrace / Splunk | `query newrelic`, `query dynatrace`, `query splunk` | varies | docs only |
| nginx / Apache / JSON access logs (`.gz` ok) | `convert accesslog <files…>` | whatever files you have | synthetic |
| Any CSV export | `convert csv --map …` | any | synthetic |

Prometheus presets (`--preset`, `init` picks one from your stack):

| Your stack | Preset |
|---|---|
| Spring Boot / Micrometer | `spring` |
| OpenTelemetry (new / pre-1.20 semconv), spanmetrics connector | `otel`, `otel-old`, `spanmetrics` |
| ASP.NET Core prometheus-net | `prometheus-net` |
| Go promhttp | `go-promhttp` |
| Node express-prom-bundle | `express` |
| prometheus-fastapi-instrumentator | `fastapi` |
| ingress-nginx, Traefik (service level only) | `nginx-ingress`, `traefik` |
| anything else | `generic` + `--method-field --path-field --status-field` |

### Datadog APM metrics per hour

Hourly rows (for "What changed today" and for [logs2k6](https://github.com/talikbaku/logs2k6), which needs an hour column to find the real peak) come from the same trace metric with 1-hour buckets:

```bash
npx api-dead-ends query datadog-apm --service orders-api --days 14 --hourly --metric trace.http.server.request.hits > query.txt
# run the printed curl with your own DD_API_KEY / DD_APP_KEY → datadog-apm.json
npx api-dead-ends convert datadog-apm datadog-apm.json --hourly --spec openapi.json -o usage.csv
```

- The query is `sum:<metric>{service:…} by {resource_name,http.status_code}.as_count().rollup(sum, 3600)` over whole hours (the current hour is left out). Trace metrics count all requests, before trace sampling.
- Datadog returns at most 1,500 points per series, so one hourly query covers at most 62 days (default 14). For a longer window, save one response per window and pass them all to `convert`.
- `convert … --hourly` refuses a response with buckets longer than one hour (a daily query, or one Datadog widened to stay under the point limit), so a day's calls never land in hour 00.
- `resource_name` such as `GET /api/v1/categories/:slug` becomes method `GET` and path `/api/v1/categories/{slug}`; parameters keep their name (`:slug` / `{slug}` → `{slug}`). Tag normalisation turns `{id}` into `_id_` (or `_id` / `_order_id` at the end); those become `{id}`. A trailing `_search` or `_bulk` stays literal; pass `--spec` to `convert` so no literal segment of your spec is ever folded.
- `convert … --hourly` needs the bucket size: from the series' `interval`, or from the gaps between points. A response with neither (one point per series, no `interval`) is refused.
- Only counts per endpoint, hour and status are kept — the same aggregates as the daily query, no request data.
- Not yet verified on a real Datadog account (built from the [query API](https://docs.datadoghq.com/api/latest/metrics/#query-timeseries-points), [rollup](https://docs.datadoghq.com/dashboards/functions/rollup/), [trace metrics](https://docs.datadoghq.com/tracing/metrics/metrics_namespace/) and [tag](https://docs.datadoghq.com/getting_started/tagging/) docs).

Sources without first/last seen dates (Loki instant queries, Kibana responses without date aggregations): pass `--days N` to `report`.

