import { format } from "node:util";
import { SeverityNumber, type Logger } from "@opentelemetry/api-logs";
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchLogRecordProcessor, LoggerProvider } from "@opentelemetry/sdk-logs";
import { logExportTarget, type Env } from "./env.js";

export interface LogExport {
  destination: "otlp" | "posthog";
  /** The OTLP logs URL. Headers, and so credentials, stay out of it. */
  url: string;
  stop(): Promise<void>;
}

const CONSOLE_LEVELS = [
  ["debug", SeverityNumber.DEBUG, "debug"],
  ["log", SeverityNumber.INFO, "info"],
  ["info", SeverityNumber.INFO, "info"],
  ["warn", SeverityNumber.WARN, "warn"],
  ["error", SeverityNumber.ERROR, "error"],
] as const;

type ConsoleMethod = (typeof CONSOLE_LEVELS)[number][0];
type ConsoleFn = (...args: unknown[]) => void;

/** One export per process: nested console wrappers cannot be restored safely. */
let active = false;

/** stop()'s flush budget, kept under the ten second shutdown deadline. */
const STOP_BUDGET_MS = 3000;

/**
 * Ships the server's logs over OTLP (destination from logExportTarget), or
 * returns null. Wraps console: the original method runs first, and the
 * wrapper never recurses into console.
 */
export function startLogExport(env: Env): LogExport | null {
  const target = logExportTarget(env);
  if (!target) return null;
  if (active) return null;
  active = true;

  const provider = new LoggerProvider({
    resource: resourceFromAttributes({
      "service.name": env.OTEL_SERVICE_NAME,
      "bento.mode": env.BENTO_MODE,
      // The same name and values the events carry, so one filter works across
      // metrics, errors and logs.
      environment: env.BENTO_ENVIRONMENT,
    }),
    processors: [
      new BatchLogRecordProcessor({
        // Explicit url and headers from env, because the embedded CLI passes
        // overrides that never reach process.env. The exporter reads timeout,
        // compression and TLS from the process environment itself.
        exporter: new OTLPLogExporter({
          url: target.url,
          headers: target.headers,
        }),
      }),
    ],
  });
  const logger: Logger = provider.getLogger(env.OTEL_SERVICE_NAME);

  /** Plain references: restore must return the exact function objects Node installed. */
  const wrapped: Array<{ method: ConsoleMethod; original: ConsoleFn; wrapper: ConsoleFn }> = [];
  for (const [method, severityNumber, severityText] of CONSOLE_LEVELS) {
    const original = console[method] as ConsoleFn;
    const wrapper: ConsoleFn = (...args: unknown[]) => {
      original(...args);
      try {
        logger.emit({
          severityNumber,
          severityText,
          body: format(...args),
          attributes: { "log.source": "console" },
        });
      } catch {
        // A log record that cannot be built must not break the code that was
        // logging.
      }
    };
    wrapped.push({ method, original, wrapper });
    console[method] = wrapper;
  }

  return {
    destination: target.destination,
    url: target.url,
    async stop(): Promise<void> {
      for (const { method, original, wrapper } of wrapped) {
        // Restore only what is still this wrapper, so a layer someone else
        // added on top is not torn off.
        if (console[method] === wrapper) console[method] = original;
      }
      active = false;
      await Promise.race([
        provider.shutdown(),
        new Promise<void>((resolve) => setTimeout(resolve, STOP_BUDGET_MS).unref()),
      ]);
    },
  };
}
