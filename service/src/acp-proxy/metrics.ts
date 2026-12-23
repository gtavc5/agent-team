import { constants } from "node:fs";
import { open, rename } from "node:fs/promises";
import {
  yaatLayout,
  type YaatLayout,
  ensurePrivateDir,
  PRIVATE_FILE_MODE,
  restrictPrivateFile,
  restrictPrivateHandle,
} from "../storage/layout";

export interface MetricRow {
  ts: string;
  reqId: string;
  path: string;
  model: string;
  isStream: boolean;
  httpProto: string | null;
  connReused: boolean;
  tlsHandshakeMs: number | null;
  ttfbMs: number | null;
  totalMs: number;
  statusCode: number;
  bytesIn: number;
  bytesOut: number;
  attempts: number;
  proxyRetryRecovered: boolean;
  circuitBreakerTripped: boolean;
  breaker?: "blocked" | "probe" | "probe_failed" | "probe_recovered";
  retryAfterMs?: number;
  errorClass: string | null;
  // Last transport failure on this request, including a recovered pre-header retry.
  errorCode: string | null;
  errorElapsedMs: number | null;
  pingRttMs: number | null;
}

export interface ProxyHealth {
  totalRequests: number;
  activeH2Sessions: number;
  lastPingRttMs: number | null;
  connectionReuseRate: number;
  retryRecoveries: number;
  circuitBreakerTrips: number;
  perModel: Record<string, number>;
  errors: Record<string, number>;
}

// Persist only bounded code tokens, never exception text, URLs, or arbitrary cause data.
export function transportCode(error: unknown): string | null {
  let code: string | null = null;
  for (let depth = 0; depth < 4 && error instanceof Error; depth++, error = error.cause) {
    const value = (error as NodeJS.ErrnoException).code;
    if (
      typeof value === "string" &&
      value.length <= 64 &&
      /^(?:[A-Z][A-Z0-9_]*|ping_timeout|h2_goaway|h2_refused|pre_header_eof|connect_error|tls_eof)$/.test(
        value,
      )
    )
      code = value;
  }
  return code;
}

const healthWindow = 1024;
const maxPendingRows = 256;
const maxRowBytes = 16 * 1024;
const maxLogBytes = 8 * 1024 * 1024;
const appendFlags =
  constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW;

function healthLabel(label: string): string {
  return label.length <= maxRowBytes ? label : "(oversized)";
}

type HealthRow = Pick<
  MetricRow,
  "model" | "errorClass" | "connReused" | "proxyRetryRecovered" | "circuitBreakerTripped"
>;

export class ProxyMetrics {
  private readonly layout: YaatLayout;
  private readonly recent: HealthRow[] = [];
  private nextRecent = 0;
  private readonly pending: { line: string; bytes: number }[] = [];
  private writer?: Promise<void>;
  private closed = false;

  constructor(baseDir: string) {
    this.layout = yaatLayout(baseDir);
  }

  record(row: MetricRow): void {
    if (this.closed) return;

    this.recent[this.nextRecent] = {
      model: healthLabel(row.model),
      errorClass: row.errorClass === null ? null : healthLabel(row.errorClass),
      connReused: row.connReused,
      proxyRetryRecovered: row.proxyRetryRecovered,
      circuitBreakerTripped: row.circuitBreakerTripped,
    };
    this.nextRecent = (this.nextRecent + 1) % healthWindow;

    if (this.pending.length >= maxPendingRows) return;
    const line = JSON.stringify(row) + "\n";
    const bytes = Buffer.byteLength(line);
    if (bytes > maxRowBytes) return;
    this.pending.push({ line, bytes });
    this.writer ??= this.drain();
  }

  health(activeH2Sessions: number, lastPingRttMs: number | null): ProxyHealth {
    const perModel = new Map<string, number>();
    const errors = new Map<string, number>();
    let reused = 0;
    let retryRecoveries = 0;
    let circuitBreakerTrips = 0;
    for (const row of this.recent) {
      perModel.set(row.model, (perModel.get(row.model) ?? 0) + 1);
      if (row.errorClass !== null)
        errors.set(row.errorClass, (errors.get(row.errorClass) ?? 0) + 1);
      if (row.connReused) reused++;
      if (row.proxyRetryRecovered) retryRecoveries++;
      if (row.circuitBreakerTripped) circuitBreakerTrips++;
    }
    return {
      totalRequests: this.recent.length,
      activeH2Sessions,
      lastPingRttMs,
      connectionReuseRate: this.recent.length ? reused / this.recent.length : 0,
      retryRecoveries,
      circuitBreakerTrips,
      perModel: Object.fromEntries(perModel),
      errors: Object.fromEntries(errors),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.writer;
  }

  private async drain(): Promise<void> {
    while (this.pending.length) {
      const batch = this.pending.splice(0);
      try {
        await this.appendBatch(batch);
      } catch {
        // Disk errors only drop the log batch; the proxy and health summary stay available.
      }
    }
    this.writer = undefined;
  }

  private async appendBatch(batch: { line: string; bytes: number }[]): Promise<void> {
    const { root, logsDir, proxyMetricsFile: logPath, proxyMetricsRotatedFile } = this.layout;
    ensurePrivateDir(logsDir, root);
    restrictPrivateFile(proxyMetricsRotatedFile, root);
    let offset = 0;
    let flags = appendFlags | constants.O_NONBLOCK;
    while (offset < batch.length) {
      const file = await open(logPath, flags, PRIVATE_FILE_MODE);
      try {
        const info = await file.stat();
        if (!info.isFile()) return;
        await restrictPrivateHandle(file, info);
        let size = info.size;
        let chunk = "";
        while (offset < batch.length && size + batch[offset].bytes <= maxLogBytes) {
          chunk += batch[offset].line;
          size += batch[offset].bytes;
          offset++;
        }
        if (chunk) await file.appendFile(chunk);
      } finally {
        await file.close();
      }
      if (offset === batch.length) return;
      await rename(logPath, proxyMetricsRotatedFile);
      flags |= constants.O_EXCL;
    }
  }
}
