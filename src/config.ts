import { readFileSync } from "node:fs"
import type { CaptureOptions } from "./privacy"

export type Protocol = "http/protobuf" | "http/json" | "grpc"
export type Signal = "traces" | "metrics" | "logs"
export type CaptureMode = "NO_CONTENT" | "SPAN_ONLY" | "EVENT_ONLY" | "SPAN_AND_EVENT"
export type SignalOptions = {
  endpoint?: string
  protocol?: Protocol
  headers?: Record<string, string>
  timeoutMillis?: number
  compression?: "none" | "gzip"
  certificate?: string
  clientCertificate?: string
  clientKey?: string
  batchQueueSize?: number
  batchMaxSize?: number
  batchDelayMillis?: number
  batchTimeoutMillis?: number
  exportIntervalMillis?: number
  metricTimeoutMillis?: number
}
export type Options = SignalOptions & {
  traces?: SignalOptions
  metrics?: SignalOptions
  logs?: SignalOptions | false
  providerNames?: Record<string, string>
  executionExpiryMillis?: number
  propagateTraceContext?: boolean
  capture?: Partial<CaptureOptions>
}
export type SignalConfig = Required<Pick<SignalOptions, "endpoint" | "protocol" | "headers" | "timeoutMillis" | "compression">> &
  Pick<
    SignalOptions,
    | "certificate"
    | "clientCertificate"
    | "clientKey"
    | "batchQueueSize"
    | "batchMaxSize"
    | "batchDelayMillis"
    | "batchTimeoutMillis"
    | "exportIntervalMillis"
    | "metricTimeoutMillis"
  >
export type Config = {
  traces?: SignalConfig
  metrics?: SignalConfig
  logs?: SignalConfig
  providerNames?: Record<string, string>
  executionExpiryMillis: number
  propagateTraceContext: boolean
  capture: CaptureOptions
  captureMode: CaptureMode
  diagnostics: string[]
}
type Environment = Record<string, string | undefined>
type PrivateOptions = Pick<SignalConfig, "headers" | "certificate" | "clientCertificate" | "clientKey">
const secrets = new WeakMap<SignalConfig, PrivateOptions>()
export function exporterSecrets(signal: SignalConfig): PrivateOptions {
  return secrets.get(signal) ?? { headers: {} }
}

function record(value: unknown): Record<string, unknown> {
  if (value === undefined) return {}
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw Error("options")
  return value as Record<string, unknown>
}

function text(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim()) throw Error(field)
  return value.trim()
}

function secret(value: unknown, field: string, env: Environment): string | undefined {
  const raw = text(value, field)
  if (raw === undefined) return undefined
  const match = /^\{env:([A-Za-z_][A-Za-z_0-9]*)\}$/.exec(raw)
  if (!match) throw Error(field + " reference")
  const resolved = env[match[1]]
  if (!resolved) throw Error(field + " reference")
  return resolved
}

function headers(value: unknown, env: Environment, fromOptions: boolean): Record<string, string> {
  const name = (key: string): string => {
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) throw Error("header")
    return key.toLowerCase()
  }
  if (value === undefined) return {}
  if (!fromOptions && typeof value === "string") {
    return Object.fromEntries(
      value
        .split(",")
        .filter(Boolean)
        .map((pair) => {
          const i = pair.indexOf("=")
          if (i < 1) throw Error("header")
          return [name(decodeURIComponent(pair.slice(0, i).trim())), decodeURIComponent(pair.slice(i + 1).trim())]
        })
    )
  }
  const obj = record(value)
  return Object.fromEntries(
    Object.entries(obj).map(([key, raw]) => {
      return [name(key), secret(raw, "header", env)!]
    })
  )
}

function endpoint(value: unknown, field: string, generic: boolean, signal: Signal, protocol: Protocol): string {
  const raw = text(value, field)!
  if (protocol === "grpc") {
    const url = new URL(raw.includes("://") ? raw : `https://${raw}`)
    if (
      !/^https?:$/.test(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password ||
      (url.pathname !== "/" && url.pathname !== "") ||
      url.search ||
      url.hash
    )
      throw Error(field)
    return raw
  }
  const url = new URL(raw)
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash) throw Error(field)
  if (generic) return raw.replace(/\/$/, "") + `/v1/${signal}`
  return raw
}

function resolveSignal(signal: Signal, options: Record<string, unknown>, env: Environment): SignalConfig | undefined {
  if (signal === "logs" && (options.logs === false || (options.logs === undefined && env.OTEL_LOGS_EXPORTER?.trim().toLowerCase() === "none"))) return
  const scoped = record(options[signal])
  const prefix = `OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_`
  const generic = "OTEL_EXPORTER_OTLP_"
  const select = (key: string, option: string = key.toLowerCase()) => scoped[option] ?? options[option] ?? env[prefix + key] ?? env[generic + key]
  const rawEndpoint = scoped.endpoint ?? options.endpoint ?? env[prefix + "ENDPOINT"] ?? env[generic + "ENDPOINT"]
  const isGenericEndpoint = scoped.endpoint === undefined && (options.endpoint !== undefined || env[prefix + "ENDPOINT"] === undefined)
  const rawProtocol = select("PROTOCOL", "protocol") ?? "http/protobuf"
  if (rawProtocol !== "http/protobuf" && rawProtocol !== "http/json" && rawProtocol !== "grpc") throw Error("protocol")
  const protocol: Protocol = rawProtocol
  const selectedHeaders = scoped.headers ?? options.headers
  const mergedHeaders = {
    ...headers(env[generic + "HEADERS"], env, false),
    ...headers(env[prefix + "HEADERS"], env, false),
    ...headers(selectedHeaders, env, true)
  }
  const rawTimeout = select("TIMEOUT", "timeoutMillis") ?? 10000
  const timeoutMillis = Number(rawTimeout)
  if (!Number.isSafeInteger(timeoutMillis) || timeoutMillis <= 0) throw Error("timeout")
  const compression = select("COMPRESSION", "compression") ?? "none"
  if (compression !== "none" && compression !== "gzip") throw Error("compression")
  const certificate = select("CERTIFICATE", "certificate")
  const clientCertificate = select("CLIENT_CERTIFICATE", "clientCertificate")
  const clientKey = select("CLIENT_KEY", "clientKey")
  if ((clientCertificate === undefined) !== (clientKey === undefined)) throw Error("client certificate")
  const resolvedCertificate =
    certificate === undefined
      ? undefined
      : scoped.certificate !== undefined || options.certificate !== undefined
        ? secret(certificate, "certificate", env)
        : text(certificate, "certificate")
  const resolvedClientCertificate =
    clientCertificate === undefined
      ? undefined
      : scoped.clientCertificate !== undefined || options.clientCertificate !== undefined
        ? secret(clientCertificate, "client certificate", env)
        : text(clientCertificate, "client certificate")
  const resolvedClientKey =
    clientKey === undefined
      ? undefined
      : scoped.clientKey !== undefined || options.clientKey !== undefined
        ? secret(clientKey, "client key", env)
        : text(clientKey, "client key")
  if (rawEndpoint === undefined) return undefined
  const pem = (value: string | undefined, fromOption: boolean): string | undefined => {
    if (value === undefined) return undefined
    if (fromOption) return value
    try {
      return readFileSync(value, "utf8")
    } catch {
      throw Error("certificate file")
    }
  }
  const privateOptions: PrivateOptions = {
    headers: mergedHeaders,
    certificate: pem(resolvedCertificate, scoped.certificate !== undefined || options.certificate !== undefined),
    clientCertificate: pem(resolvedClientCertificate, scoped.clientCertificate !== undefined || options.clientCertificate !== undefined),
    clientKey: pem(resolvedClientKey, scoped.clientKey !== undefined || options.clientKey !== undefined)
  }
  if (
    [privateOptions.certificate, privateOptions.clientCertificate].some(
      (value) => value !== undefined && !/-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/.test(value)
    )
  )
    throw Error("certificate")
  if (
    privateOptions.clientKey !== undefined &&
    !/-----BEGIN (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----[\s\S]+-----END (?:RSA |EC |ENCRYPTED )?PRIVATE KEY-----/.test(privateOptions.clientKey)
  )
    throw Error("client key")
  if ((privateOptions.certificate || privateOptions.clientCertificate) && String(rawEndpoint).startsWith("http://")) throw Error("certificate")
  const positive = (value: unknown, field: string): number => {
    const result = Number(value)
    if (!Number.isSafeInteger(result) || result <= 0) throw Error(field)
    return result
  }
  const batchPrefix = signal === "logs" ? "OTEL_BLRP_" : "OTEL_BSP_"
  const batchQueueSize =
    signal !== "metrics" ? positive(scoped.batchQueueSize ?? options.batchQueueSize ?? env[batchPrefix + "MAX_QUEUE_SIZE"] ?? 2048, "batch queue") : undefined
  const batchMaxSize =
    signal !== "metrics" ? positive(scoped.batchMaxSize ?? options.batchMaxSize ?? env[batchPrefix + "MAX_EXPORT_BATCH_SIZE"] ?? 512, "batch size") : undefined
  if (batchQueueSize !== undefined && batchMaxSize !== undefined && batchMaxSize > batchQueueSize) throw Error("batch size")
  const batchDelayMillis =
    signal !== "metrics"
      ? positive(scoped.batchDelayMillis ?? options.batchDelayMillis ?? env[batchPrefix + "SCHEDULE_DELAY"] ?? (signal === "logs" ? 1000 : 5000), "batch delay")
      : undefined
  const batchTimeoutMillis =
    signal !== "metrics"
      ? positive(scoped.batchTimeoutMillis ?? options.batchTimeoutMillis ?? env[batchPrefix + "EXPORT_TIMEOUT"] ?? 30000, "batch timeout")
      : undefined
  const exportIntervalMillis =
    signal === "metrics"
      ? positive(scoped.exportIntervalMillis ?? options.exportIntervalMillis ?? env.OTEL_METRIC_EXPORT_INTERVAL ?? 60000, "metric interval")
      : undefined
  const metricTimeoutMillis =
    signal === "metrics"
      ? positive(scoped.metricTimeoutMillis ?? options.metricTimeoutMillis ?? env.OTEL_METRIC_EXPORT_TIMEOUT ?? 30000, "metric timeout")
      : undefined
  const config: SignalConfig = {
    endpoint: endpoint(rawEndpoint, "endpoint", isGenericEndpoint, signal, protocol),
    protocol,
    headers: Object.fromEntries(Object.keys(mergedHeaders).map((key) => [key, "[redacted]"])),
    timeoutMillis,
    compression,
    certificate: privateOptions.certificate === undefined ? undefined : "[redacted]",
    clientCertificate: privateOptions.clientCertificate === undefined ? undefined : "[redacted]",
    clientKey: privateOptions.clientKey === undefined ? undefined : "[redacted]",
    batchQueueSize,
    batchMaxSize,
    batchDelayMillis,
    batchTimeoutMillis,
    exportIntervalMillis,
    metricTimeoutMillis
  }
  secrets.set(config, privateOptions)
  return config
}

export function resolveConfig(options: unknown, env: Environment = process.env): Config {
  const mode = env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT?.trim().toUpperCase()
  const legacy = mode === undefined && env.OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT?.toLowerCase() === "true"
  const optedIn = mode === "SPAN_ONLY" || mode === "EVENT_ONLY" || mode === "SPAN_AND_EVENT"
  const config: Config = {
    diagnostics: [],
    executionExpiryMillis: 24 * 60 * 60_000,
    propagateTraceContext: false,
    captureMode: optedIn ? mode : mode === undefined ? "SPAN_ONLY" : "NO_CONTENT",
    capture: {
      inputMessages: optedIn || legacy,
      outputMessages: optedIn || legacy,
      systemInstructions: optedIn || legacy,
      toolDefinitions: legacy,
      toolArguments: optedIn,
      toolResults: optedIn,
      errorMessages: false,
      stackTraces: false,
      redactKeys: [],
      redactPatterns: []
    }
  }
  try {
    const capture = record(record(options).capture)
    for (const key of [
      "inputMessages",
      "outputMessages",
      "systemInstructions",
      "toolDefinitions",
      "toolArguments",
      "toolResults",
      "errorMessages",
      "stackTraces"
    ] as const) {
      if (capture[key] === undefined) continue
      if (typeof capture[key] !== "boolean") throw Error("capture")
      config.capture[key] = capture[key]
    }
    for (const key of ["redactKeys", "redactPatterns"] as const) {
      if (capture[key] === undefined) continue
      if (!Array.isArray(capture[key]) || !capture[key].every((item) => typeof item === "string" && item.length <= 256) || capture[key].length > 64)
        throw Error("capture")
      config.capture[key] = [...capture[key]]
    }
    for (const expression of config.capture.redactPatterns) new RegExp(expression, "gu")
    if (config.captureMode === "NO_CONTENT") {
      for (const key of ["inputMessages", "outputMessages", "systemInstructions", "toolArguments", "toolResults"] as const) config.capture[key] = false
    }
  } catch {
    config.capture = {
      inputMessages: false,
      outputMessages: false,
      systemInstructions: false,
      toolDefinitions: false,
      toolArguments: false,
      toolResults: false,
      errorMessages: false,
      stackTraces: false,
      redactKeys: [],
      redactPatterns: []
    }
    config.diagnostics.push("Content capture settings invalid; capture disabled")
  }
  try {
    const raw = record(options).propagateTraceContext
    if (raw !== undefined) {
      if (typeof raw !== "boolean") throw Error("propagation")
      config.propagateTraceContext = raw
    }
  } catch {
    config.diagnostics.push("Trace propagation invalid; disabled")
  }
  try {
    const raw = record(options).executionExpiryMillis
    if (raw !== undefined) {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) throw Error("expiry")
      config.executionExpiryMillis = raw
    }
  } catch {
    config.diagnostics.push("Execution expiry invalid; using 24-hour default")
  }
  try {
    const names = record(record(options).providerNames)
    config.providerNames = Object.fromEntries(
      Object.entries(names).map(([key, value]) => {
        if (!/^[a-z][a-z0-9._-]{0,63}$/.test(key) || typeof value !== "string" || !/^[a-z][a-z0-9._-]{0,63}$/.test(value)) throw Error("provider names")
        return [key, value]
      })
    )
  } catch {
    config.diagnostics.push("Provider name overrides invalid; defaults used")
  }
  for (const signal of ["traces", "metrics", "logs"] as const) {
    try {
      config[signal] = resolveSignal(signal, record(options), env)
    } catch (error) {
      const field = error instanceof Error && /^[a-z ]+( reference)?$/.test(error.message) ? error.message : "setting"
      config.diagnostics.push(`${signal[0].toUpperCase()}${signal.slice(1)} configuration invalid (${field}); signal disabled`)
    }
  }
  if (!config.traces && !config.metrics && !config.logs && config.diagnostics.length === 0)
    config.diagnostics.push("No OTLP endpoint configured; telemetry is inactive")
  return config
}

export type Registry = { current?: Config; users: number }
export function createRegistry(): Registry {
  return { users: 0 }
}

export function establishConfig(registry: Registry, proposed: Config): { config: Config; diagnostic?: string; release: () => void } {
  const fingerprint = (config: Config) =>
    JSON.stringify([
      config.traces,
      config.metrics,
      config.logs,
      config.providerNames,
      config.executionExpiryMillis,
      config.propagateTraceContext,
      config.capture,
      config.captureMode,
      config.traces && exporterSecrets(config.traces),
      config.metrics && exporterSecrets(config.metrics),
      config.logs && exporterSecrets(config.logs)
    ])
  const diagnostic =
    registry.current && fingerprint(registry.current) !== fingerprint(proposed)
      ? "Effective exporter configuration conflicts with an active instance; restart the OpenCode service to apply changes"
      : undefined
  registry.current ??= proposed
  registry.users++
  let released = false
  return {
    config: registry.current,
    diagnostic,
    release() {
      if (released) return
      released = true
      if (--registry.users === 0) registry.current = undefined
    }
  }
}
