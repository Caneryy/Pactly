/**
 * Issue #279: in-process counters and histograms rendered in the Prometheus
 * text format. Counters do not survive between serverless invocations, which
 * is documented and acceptable.
 */
export type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  return Object.keys(labels)
    .sort()
    .map((key) => `${key}="${String(labels[key] ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
    .join(",");
}

function formatLabels(labels: Labels): string {
  const key = labelKey(labels);
  return key ? `{${key}}` : "";
}

interface MetricMeta {
  name: string;
  help: string;
  type: "counter" | "histogram";
  labelNames: string[];
}

interface HistogramSeries {
  buckets: number[];
  sum: number;
  count: number;
}

export class MetricsRegistry {
  private readonly meta = new Map<string, MetricMeta>();
  private readonly counters = new Map<string, Map<string, number>>();
  /** Per series: one cumulative count per bound, then the sum and the count.
   * Fixed size, so a long-running process never grows with its traffic. */
  private readonly histograms = new Map<string, Map<string, HistogramSeries>>();
  private readonly histogramBounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

  describe(meta: MetricMeta): void {
    this.meta.set(meta.name, meta);
  }

  incCounter(name: string, labels: Labels = {}, value = 1): void {
    if (!this.meta.has(name)) {
      this.describe({ name, help: name, type: "counter", labelNames: Object.keys(labels) });
    }
    let byLabels = this.counters.get(name);
    if (!byLabels) {
      byLabels = new Map();
      this.counters.set(name, byLabels);
    }
    const key = labelKey(labels);
    byLabels.set(key, (byLabels.get(key) ?? 0) + value);
  }

  observeHistogram(name: string, value: number, labels: Labels = {}): void {
    if (!this.meta.has(name)) {
      this.describe({ name, help: name, type: "histogram", labelNames: Object.keys(labels) });
    }
    let byLabels = this.histograms.get(name);
    if (!byLabels) {
      byLabels = new Map();
      this.histograms.set(name, byLabels);
    }
    const key = labelKey(labels);
    const series = byLabels.get(key) ?? { buckets: this.histogramBounds.map(() => 0), sum: 0, count: 0 };
    this.histogramBounds.forEach((bound, index) => {
      if (value <= bound) series.buckets[index] = (series.buckets[index] ?? 0) + 1;
    });
    series.sum += value;
    series.count += 1;
    byLabels.set(key, series);
  }

  /** Renders every series in Prometheus text exposition format. */
  render(): string {
    const lines: string[] = [];
    for (const meta of this.meta.values()) {
      lines.push(`# HELP ${meta.name} ${meta.help}`);
      lines.push(`# TYPE ${meta.name} ${meta.type}`);
      if (meta.type === "counter") {
        const byLabels = this.counters.get(meta.name) ?? new Map();
        for (const [key, value] of byLabels) {
          const labels = key ? `{${key}}` : "";
          lines.push(`${meta.name}${labels} ${value}`);
        }
      } else {
        const byLabels = this.histograms.get(meta.name) ?? new Map<string, HistogramSeries>();
        for (const [key, series] of byLabels) {
          const parsed: Record<string, string> = key
            ? Object.fromEntries(key.split(",").map((pair: string) => {
                const index = pair.indexOf("=");
                return [pair.slice(0, index), pair.slice(index + 1).replace(/^"|"$/g, "")];
              }))
            : {};
          this.histogramBounds.forEach((bound, index) => {
            lines.push(`${meta.name}_bucket${formatLabels({ ...parsed, le: String(bound) })} ${series.buckets[index] ?? 0}`);
          });
          lines.push(`${meta.name}_bucket${formatLabels({ ...parsed, le: "+Inf" })} ${series.count}`);
          lines.push(`${meta.name}_sum${formatLabels(parsed)} ${series.sum}`);
          lines.push(`${meta.name}_count${formatLabels(parsed)} ${series.count}`);
        }
      }
    }
    return `${lines.join("\n")}\n`;
  }

  reset(): void {
    this.counters.clear();
    this.histograms.clear();
  }
}

export const defaultMetrics = new MetricsRegistry();

defaultMetrics.describe({
  name: "pactly_http_requests_total",
  help: "HTTP requests by route pattern and status",
  type: "counter",
  labelNames: ["route", "status"],
});
defaultMetrics.describe({
  name: "pactly_http_request_duration_seconds",
  help: "HTTP request duration in seconds",
  type: "histogram",
  labelNames: ["route"],
});
defaultMetrics.describe({
  name: "pactly_escrow_calls_total",
  help: "Escrow adapter calls by method and outcome",
  type: "counter",
  labelNames: ["method", "outcome"],
});
defaultMetrics.describe({
  name: "pactly_reconciler_results_total",
  help: "Reconciler outcomes by result",
  type: "counter",
  labelNames: ["result"],
});
defaultMetrics.describe({
  name: "pactly_job_runs_total",
  help: "Background job runs by job and outcome",
  type: "counter",
  labelNames: ["job", "outcome"],
});
defaultMetrics.describe({
  name: "pactly_job_duration_seconds",
  help: "Background job duration in seconds",
  type: "histogram",
  labelNames: ["job"],
});
defaultMetrics.describe({
  name: "pactly_external_calls_total",
  help: "Anchor and RPC call outcomes by target and outcome",
  type: "counter",
  labelNames: ["target", "outcome"],
});
