# Prometheus scrape notes

The API `GET /metrics` endpoint requires a shared bearer token (#682). Configure
the scrape job with the same value as the API `METRICS_TOKEN` environment
variable:

```yaml
scrape_configs:
  - job_name: brandblitz-api
    metrics_path: /metrics
    authorization:
      type: Bearer
      credentials_file: /etc/prometheus/secrets/brandblitz-metrics-token
    static_configs:
      - targets: ["api:3001"]
```

When `METRICS_TOKEN` is unset on the API, every request to `/metrics` returns
401. `GET /health` is mounted before the global rate limiter (#683), so probes
never return 429 under load.
