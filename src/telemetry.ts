import { randomUUID } from "node:crypto"
import {
  type Attributes,
  type Logger,
  type Meter,
  ROOT_CONTEXT,
  SeverityNumber,
  type Span,
  type SpanContext,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace
} from "@opentelemetry/api"
import type { ExportResult } from "@opentelemetry/core"
import { OTLPLogExporter as GrpcLogExporter } from "@opentelemetry/exporter-logs-otlp-grpc"
import { OTLPLogExporter as JsonLogExporter } from "@opentelemetry/exporter-logs-otlp-http"
import { OTLPLogExporter } from "@opentelemetry/exporter-logs-otlp-proto"
import { OTLPMetricExporter as GrpcMetricExporter } from "@opentelemetry/exporter-metrics-otlp-grpc"
import { OTLPMetricExporter as JsonMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http"
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-proto"
import { OTLPTraceExporter as GrpcTraceExporter } from "@opentelemetry/exporter-trace-otlp-grpc"
import { OTLPTraceExporter as JsonTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto"
import { CompressionAlgorithm } from "@opentelemetry/otlp-exporter-base"
import { createEmptyMetadata, createInsecureCredentials, createSslCredentials } from "@opentelemetry/otlp-grpc-exporter-base"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { BatchLogRecordProcessor, LoggerProvider, type LogRecordExporter } from "@opentelemetry/sdk-logs"
import { MeterProvider, PeriodicExportingMetricReader, type PushMetricExporter } from "@opentelemetry/sdk-metrics"
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  type SpanExporter,
  type SpanLimits,
  TraceIdRatioBasedSampler,
  TracerProvider
} from "@opentelemetry/sdk-trace"
import { type CaptureMode, type Config, exporterSecrets, type Signal, type SignalConfig } from "./config"
import { type Bounded, PrivacyPipeline } from "./privacy"

export type ExecutionEvent = {
  id: string
  created: number
  type: "session.execution.started" | "session.execution.succeeded" | "session.execution.failed" | "session.execution.interrupted"
  location?: { workspaceID?: string; directory?: string }
  data: { sessionID: string; error?: { type: string; message: string; stack?: string; status?: number }; reason?: string }
}

export type ModelEvent = {
  id: string
  created: number
  type: "session.step.started" | "session.step.streamed" | "session.step.ended" | "session.step.failed" | "session.retry.scheduled"
  location?: { directory?: string }
  data: {
    sessionID: string
    assistantMessageID: string
    started?: number
    model?: { id: string; providerID: string }
    agent?: string
    agentName?: string
    agentDescription?: string
    attempt?: number
    error?: { type: string; message: string; stack?: string; status?: number }
    finish?: string
    cost?: number
    tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
  }
}

export type PermissionEvent = {
  id: string
  created: number
  type: "permission.asked" | "permission.replied"
  location?: { directory?: string }
  data: {
    sessionID: string
    id?: string
    action?: string
    requestID?: string
    reply?: "once" | "always" | "reject"
    resources?: string[]
    message?: string
    metadata?: unknown
    save?: string[]
  }
}

export type CompactionEvent = {
  id: string
  created: number
  type: "session.compaction.started" | "session.compaction.delta" | "session.compaction.ended" | "session.compaction.failed"
  location?: { directory?: string }
  data: {
    sessionID: string
    reason: "auto" | "manual"
    model?: { id: string; providerID: string }
    cost?: number
    tokens?: ModelEvent["data"]["tokens"]
    error?: { type: string; message: string; stack?: string }
    recent?: string
    text?: string
  }
}
export type SessionRelationEvent = {
  id: string
  created: number
  type: "session.created" | "session.forked"
  location?: { directory?: string }
  data: { sessionID: string; parentID?: string; title?: string }
}

type ToolState = { started: number; name: string; agentName?: string; span?: Span; identified: boolean; nested: Map<string, number> }
type FinishedTool = { messageID: string; span: Span; ended: number }
type ModelState = {
  started: number
  sessionID: string
  span?: Span
  provider: string
  model: string
  responseEnded?: number
  streaming?: boolean
  retries: number
  retryEvents: Set<string>
  outputParts?: Map<number, string>
  eventContent?: Attributes
  requestAttributes?: Attributes
}
type CapturedContext = Partial<Record<"gen_ai.input.messages" | "gen_ai.system_instructions" | "gen_ai.tool.definitions" | "gen_ai.output.messages", Bounded>>
type RequestContext = { model: { id: string; providerID: string }; attributes: Attributes; content: CapturedContext; eventInput?: Bounded }
type CompactionState = { started: number; model: ModelState; execution?: Active; request?: RequestContext; observed: boolean }
type Active = {
  id: string
  started: number
  span?: Span
  agentName?: string
  tools: Map<string, ToolState>
  providerToolCalls: Set<string>
  finishedToolSpans: Map<string, FinishedTool>
  completedTools: Set<string>
  toolCalls: number
  models: Map<string, ModelState>
  completedModels: Set<string>
  inferenceCalls: number
  permissions: Map<string, { started: number; action: string }>
  completedPermissions: Set<string>
}

export type ToolEvent = {
  sessionID: string
  id: string
  messageID?: string
  tool: string
  agentName?: string
  agentDescription?: string
  status?: "completed" | "error"
  input?: unknown
  result?: unknown
  error?: unknown
}
export type ToolCalledEvent = { sessionID: string; id: string; assistantMessageID?: string; executed: boolean }

const inferenceMetric = "gen_ai.client.inference"
const toolKey = (messageID: string | undefined, id: string) => JSON.stringify([messageID ?? "", id])
// OpenCode's Gemini adapter generates IDs of this form when the response has no usable ID.
const canBeProviderToolID = (id: string) => id.length > 0 && !/^tool_[a-f0-9]{32}$/i.test(id)
const compactionPreflightErrors = new Set(["compaction.unavailable", "provider.no-route", "provider.unsupported-operation"])
const shortDurationBuckets = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92]
const agentDurationBuckets = [0.1, 0.2, 0.4, 0.8, 1.6, 3.2, 6.4, 12.8, 25.6, 51.2, 102.4, 204.8, 409.6, 900, 1800, 3600, 7200, 14400, 43200, 86400]
const callBuckets = [1, 2, 4, 8, 16, 32, 64, 128]
const tokenBuckets = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864]
const usageAttributes = {
  input: "input_tokens",
  output: "output_tokens",
  cacheRead: "cache_read.input_tokens",
  cacheWrite: "cache_write.input_tokens",
  reasoning: "reasoning.output_tokens"
} as const
type Usage = Partial<Record<keyof typeof usageAttributes, number>>

export class ExecutionTelemetry {
  private readonly active = new Map<string, Active>()
  private readonly compactions = new Map<string, CompactionState>()
  private readonly compactionSeen = new Set<string>()
  private readonly parents = new Map<string, { parentID: string; created: number; context?: SpanContext }>()
  private readonly pendingTerminals = new Map<string, ExecutionEvent | ModelEvent | CompactionEvent>()
  private readonly pendingContext = new Map<string, { created: number; request: RequestContext }>()
  private readonly seen = new Map<string, number>()
  private readonly histogram?: ReturnType<Meter["createHistogram"]>
  private readonly toolDuration?: ReturnType<Meter["createHistogram"]>
  private readonly toolCalls?: ReturnType<Meter["createHistogram"]>
  private readonly modelDuration?: ReturnType<Meter["createHistogram"]>
  private readonly inputTokens?: ReturnType<Meter["createHistogram"]>
  private readonly outputTokens?: ReturnType<Meter["createHistogram"]>
  private readonly usageCounters = new Map<keyof Usage, ReturnType<Meter["createCounter"]>>()
  private readonly inferenceCalls?: ReturnType<Meter["createHistogram"]>
  private readonly cost?: ReturnType<Meter["createCounter"]>
  private readonly retryCount?: ReturnType<Meter["createCounter"]>
  private readonly permissionRequests?: ReturnType<Meter["createCounter"]>
  private readonly permissionReplies?: ReturnType<Meter["createCounter"]>
  private readonly permissionWait?: ReturnType<Meter["createHistogram"]>
  private lastDroppedDiagnostic = 0
  private lastPermissionDiagnostic = 0

  constructor(
    private readonly tracer?: Tracer,
    meter?: Meter,
    private readonly now: () => number = Date.now,
    private readonly providerNames: Record<string, string> = {},
    private readonly expiryMillis = 24 * 60 * 60_000,
    private readonly privacy?: PrivacyPipeline,
    private readonly logger?: Logger,
    private readonly captureMode: CaptureMode = "SPAN_ONLY",
    private readonly spanValueLimit = Infinity
  ) {
    this.histogram = meter?.createHistogram("gen_ai.invoke_agent.duration", { unit: "s", advice: { explicitBucketBoundaries: agentDurationBuckets } })
    this.toolDuration = meter?.createHistogram("gen_ai.execute_tool.duration", { unit: "s", advice: { explicitBucketBoundaries: shortDurationBuckets } })
    this.toolCalls = meter?.createHistogram("gen_ai.invoke_agent.tool_calls", { unit: "{tool_call}", advice: { explicitBucketBoundaries: callBuckets } })
    this.modelDuration = meter?.createHistogram(`${inferenceMetric}.duration`, { unit: "s", advice: { explicitBucketBoundaries: shortDurationBuckets } })
    const tokens = { unit: "{token}", advice: { explicitBucketBoundaries: tokenBuckets } }
    this.inputTokens = meter?.createHistogram(`${inferenceMetric}.operation.input_tokens`, tokens)
    this.outputTokens = meter?.createHistogram(`${inferenceMetric}.operation.output_tokens`, tokens)
    if (meter) {
      for (const key of Object.keys(usageAttributes) as (keyof Usage)[]) {
        this.usageCounters.set(key, meter.createCounter(`${inferenceMetric}.usage.${usageAttributes[key]}`, { unit: "{token}" }))
      }
    }
    this.inferenceCalls = meter?.createHistogram("gen_ai.invoke_agent.inference_calls", {
      unit: "{inference_call}",
      advice: { explicitBucketBoundaries: callBuckets }
    })
    this.cost = meter?.createCounter("opencode.gen_ai.cost", { unit: "USD" })
    this.retryCount = meter?.createCounter("opencode.gen_ai.retry.count", { unit: "{retry}" })
    this.permissionRequests = meter?.createCounter("opencode.permission.request.count", { unit: "{request}" })
    this.permissionReplies = meter?.createCounter("opencode.permission.reply.count", { unit: "{reply}" })
    this.permissionWait = meter?.createHistogram("opencode.permission.wait.duration", { unit: "s" })
  }

  onEvent(event: ExecutionEvent, projectID: string): void {
    const session = event.data.sessionID
    if (event.type === "session.execution.started") {
      if (this.seen.has(event.id) || this.active.has(session)) return
      if (this.active.size >= 2048) {
        if (Date.now() - this.lastDroppedDiagnostic > 60_000) {
          this.lastDroppedDiagnostic = Date.now()
          console.info("[opencode-otel] Execution telemetry capacity reached; dropping records")
        }
        return
      }
      this.seen.set(event.id, event.created)
      if (this.seen.size > 4096) this.seen.delete(this.seen.keys().next().value!)
      const opaqueID = (id: string) => (/^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "unknown")
      const attributes: Record<string, string> = {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.conversation.id": session,
        "opencode.project.id": opaqueID(projectID)
      }
      if (event.location?.workspaceID) attributes["opencode.workspace.id"] = opaqueID(event.location.workspaceID)
      const relation = this.parents.get(session)
      this.parents.delete(session)
      const parentContext = relation && (this.active.get(relation.parentID)?.span?.spanContext() ?? relation.context)
      const span = this.tracer?.startSpan(
        "invoke_agent",
        { kind: SpanKind.INTERNAL, attributes, startTime: event.created, links: parentContext ? [{ context: parentContext }] : [] },
        ROOT_CONTEXT
      )
      this.active.set(session, {
        id: event.id,
        started: event.created,
        span,
        tools: new Map(),
        providerToolCalls: new Set(),
        finishedToolSpans: new Map(),
        completedTools: new Set(),
        toolCalls: 0,
        models: new Map(),
        completedModels: new Set(),
        inferenceCalls: 0,
        permissions: new Map(),
        completedPermissions: new Set()
      })
      const terminal = this.takeTerminal<ExecutionEvent>(`execution:${session}`, event.created)
      if (terminal) this.onEvent(terminal, projectID)
      return
    }
    const execution = this.active.get(session)
    if (!execution) {
      this.bufferTerminal(`execution:${session}`, event)
      return
    }
    this.active.delete(session)
    this.flushToolSpans(execution)
    for (const tool of execution.tools.values()) {
      tool.span?.setAttribute("opencode.tool.outcome", "abandoned")
      tool.span?.end(event.created)
    }
    for (const model of execution.models.values()) {
      model.span?.setAttribute("opencode.model.outcome", "abandoned")
      this.finishModel(model, event.created, {}, event.type === "session.execution.interrupted" ? "interrupted" : "abandoned")
    }
    const compaction = this.compactions.get(session)
    if (compaction?.execution === execution) {
      this.abandonCompaction(compaction, event.created, event.type === "session.execution.interrupted")
      this.compactions.delete(session)
    }
    const invocation = { "gen_ai.operation.name": "invoke_agent", ...(execution.agentName ? { "gen_ai.agent.name": execution.agentName } : {}) }
    this.toolCalls?.record(execution.toolCalls, invocation)
    this.inferenceCalls?.record(execution.inferenceCalls, invocation)
    const outcome = event.type.slice("session.execution.".length)
    const duration = Math.max(0, (event.created - execution.started) / 1000)
    const errorType =
      event.type === "session.execution.failed"
        ? safeErrorType(event.data.error?.type)
        : event.type === "session.execution.interrupted"
          ? "interrupted"
          : undefined
    const attrs = errorType ? { ...invocation, "error.type": errorType } : invocation
    this.histogram?.record(duration, attrs)
    execution.span?.setAttribute("opencode.execution.outcome", outcome)
    if (errorType) {
      execution.span?.setStatus({ code: SpanStatusCode.ERROR })
      execution.span?.setAttribute("error.type", errorType)
      this.recordException("gen_ai.invoke_agent.exception", execution.span, event.created, errorType, event.data.error)
      if (event.data.error?.status !== undefined) execution.span?.setAttribute("opencode.error.status", event.data.error.status)
    }
    execution.span?.end(event.created)
    for (const key of this.pendingContext.keys()) if (key.startsWith(`primary:${session}:`) || key === `compaction:${session}`) this.pendingContext.delete(key)
  }

  onSessionRelation(event: SessionRelationEvent): void {
    const parentID = event.data.parentID
    if (!parentID || this.parents.has(event.data.sessionID) || this.parents.size >= 4096) return
    this.parents.set(event.data.sessionID, { parentID, created: event.created, context: this.active.get(parentID)?.span?.spanContext() })
  }

  contextForRequest(
    sessionID: string,
    kind: "primary" | "compaction" | "title" | "generate",
    model: { id: string; providerID: string }
  ): SpanContext | undefined {
    if (kind === "compaction") {
      const compaction = this.compactions.get(sessionID)
      if (!compaction) return undefined
      this.observeCompaction(compaction, model)
      return compaction.model.span?.spanContext()
    }
    if (kind !== "primary") return undefined
    const execution = this.active.get(sessionID)
    if (!execution) return undefined
    let selected: ModelState | undefined
    for (const step of execution.models.values()) {
      if (step.model !== model.id || step.provider !== this.modelProvider(model.providerID)) continue
      if (!selected || step.started > selected.started) selected = step
    }
    return selected?.span?.spanContext()
  }

  captureContext(
    event: {
      sessionID: string
      model: { id: string; providerID: string }
      system: unknown
      messages: unknown
      tools?: unknown
      options?: Record<string, unknown>
    },
    kind: "primary" | "compaction"
  ): void {
    if (kind === "primary" && (!this.active.has(event.sessionID) || this.compactions.has(event.sessionID))) return
    const content: CapturedContext = {}
    let eventInput: Bounded | undefined
    if (this.privacy) {
      const { options } = this.privacy
      if (kind === "primary" && options.inputMessages) {
        content["gen_ai.input.messages"] = this.privacy.bound(this.privacy.messages(event.messages, this.captureMode !== "EVENT_ONLY"), true)
        if (this.captureMode === "SPAN_AND_EVENT" && this.logger && (options.toolArguments || options.toolResults)) {
          eventInput = this.privacy.bound(this.privacy.messages(event.messages, false), true)
        }
      }
      if (options.systemInstructions) content["gen_ai.system_instructions"] = this.privacy.bound(this.privacy.instructions(event.system))
      if (options.toolDefinitions) content["gen_ai.tool.definitions"] = this.privacy.bound(this.privacy.definitions(event.tools))
    }
    const request = { model: { id: event.model.id, providerID: event.model.providerID }, attributes: requestAttributes(event.options), content, eventInput }
    const provider = this.modelProvider(event.model.providerID)
    const compaction = kind === "compaction" ? this.compactions.get(event.sessionID) : undefined
    if (compaction) compaction.request = request
    const active =
      kind === "compaction"
        ? compaction?.model
        : [...(this.active.get(event.sessionID)?.models.values() ?? [])]
            .reverse()
            .find((step) => step.model === event.model.id && step.provider === provider && step.responseEnded === undefined)
    if (active) this.applyContext(active, request)
    else if (this.pendingContext.size < 2048) {
      const key = kind === "compaction" ? `compaction:${event.sessionID}` : `primary:${event.sessionID}:${provider}:${event.model.id}`
      this.pendingContext.set(key, { created: this.now(), request })
    }
  }

  private applyContext(step: ModelState, request: RequestContext): void {
    step.model = request.model.id
    step.provider = this.modelProvider(request.model.providerID)
    step.requestAttributes = request.attributes
    step.span?.setAttributes({ "gen_ai.request.model": step.model, "gen_ai.provider.name": step.provider, ...request.attributes })
    step.span?.updateName(`chat ${step.model}`)
    this.attachContent(step, request.content, request.eventInput)
  }

  private attachContent(step: ModelState, content: CapturedContext, eventInput?: Bounded): void {
    for (const [key, bounded] of Object.entries(content)) {
      if (!bounded) continue
      if ((this.captureMode === "EVENT_ONLY" || this.captureMode === "SPAN_AND_EVENT") && this.logger) {
        const eventValue = key === "gen_ai.input.messages" && eventInput ? eventInput.value : bounded.value
        if (eventValue.length) {
          step.eventContent ??= {}
          step.eventContent[key] = eventValue
        }
      }
      if (this.captureMode === "EVENT_ONLY") continue
      if (bounded.omittedMessages) {
        step.span?.setAttribute(`opencode.${key}.omitted_messages`, bounded.omittedMessages)
        step.span?.setAttribute(`opencode.${key}.omitted_bytes`, bounded.omittedBytes)
      }
      if (bounded.value.length) this.setStructuredAttribute(step.span, key, bounded.value)
    }
  }

  private setStructuredAttribute(span: Span | undefined, key: string, value: unknown): void {
    if (!span || value === undefined) return
    if (this.spanValueLimit !== Infinity && !fitsSpanValue(value, this.spanValueLimit)) return
    span.setAttribute(key, value)
  }

  private recordException(eventName: string, span: Span | undefined, timestamp: number, type: string, error: unknown): void {
    if (!error || typeof error !== "object") return
    const details = this.privacy?.exception(error)
    if (this.captureMode !== "EVENT_ONLY") {
      span?.setAttribute("exception.message", details?.message)
      span?.setAttribute("exception.stacktrace", details?.stack)
    }
    const eventDetails = this.captureMode === "EVENT_ONLY" || this.captureMode === "SPAN_AND_EVENT" ? details : undefined
    const attributes: Attributes = { "exception.type": type, "exception.message": eventDetails?.message, "exception.stacktrace": eventDetails?.stack }
    this.emitLog(eventName, SeverityNumber.WARN, timestamp, span, attributes)
  }

  private modelProvider(id: string): string {
    const provider = Object.hasOwn(this.providerNames, id) ? this.providerNames[id] : providerName(id)
    return provider === "mistral_ai" ? "mistral" : provider
  }

  private identifyAgent(execution: Active, name?: string, description?: string): void {
    if (execution.agentName !== undefined || !name) return
    execution.agentName = name
    execution.span?.setAttribute("gen_ai.agent.name", name)
    if (description && this.privacy) execution.span?.setAttribute("gen_ai.agent.description", this.privacy.text(description))
    execution.span?.updateName(`invoke_agent ${name}`)
  }

  private emitLog(eventName: string, severityNumber: SeverityNumber, timestamp: number, span: Span | undefined, attributes: Attributes): void {
    try {
      this.logger?.emit({ eventName, severityNumber, timestamp, context: span ? trace.setSpan(ROOT_CONTEXT, span) : ROOT_CONTEXT, attributes })
    } catch {
      /* fail open */
    }
  }

  onTextEnded(event: { type: "session.text.ended"; data: { sessionID: string; assistantMessageID: string; ordinal: number; text: string } }): void {
    if (!this.privacy?.options.outputMessages) return
    const step = this.active.get(event.data.sessionID)?.models.get(event.data.assistantMessageID)
    if (!step || typeof event.data.text !== "string" || !Number.isSafeInteger(event.data.ordinal) || event.data.ordinal < 0) return
    step.outputParts ??= new Map()
    if (step.outputParts.size < 256 || step.outputParts.has(event.data.ordinal)) step.outputParts.set(event.data.ordinal, this.privacy.text(event.data.text))
  }

  onPermissionEvent(event: PermissionEvent): void {
    const execution = this.active.get(event.data.sessionID)
    if (!execution) return
    const completed = execution.completedPermissions
    const pending = execution.permissions
    for (const [id, request] of pending) {
      if (event.created - request.started < 30 * 60_000) continue
      pending.delete(id)
      completed.add(id)
      this.permissionDiagnostic()
    }
    while (completed.size > 4096) completed.delete(completed.values().next().value!)
    const id = event.type === "permission.asked" ? event.data.id : event.data.requestID
    if (!id || completed.has(id)) return
    if (event.type === "permission.asked") {
      if (pending.has(id)) return
      if (pending.size >= 2048) {
        this.permissionDiagnostic()
        return
      }
      const action = safePermissionAction(event.data.action)
      pending.set(id, { started: event.created, action })
      const attrs = { "opencode.permission.action": action }
      execution.span?.addEvent("opencode.permission.asked", attrs, event.created)
      this.permissionRequests?.add(1, attrs)
      return
    }
    const request = pending.get(id)
    if (!request) {
      this.permissionDiagnostic()
      completed.add(id)
    } else {
      pending.delete(id)
      completed.add(id)
      const reply = event.data.reply
      if (reply === "once" || reply === "always" || reply === "reject") {
        const attrs = { "opencode.permission.action": request.action, "opencode.permission.reply": reply }
        execution.span?.addEvent("opencode.permission.replied", attrs, event.created)
        this.permissionReplies?.add(1, attrs)
        this.permissionWait?.record(Math.max(0, (event.created - request.started) / 1000), attrs)
      }
    }
    if (completed.size > 4096) completed.delete(completed.values().next().value!)
  }

  private permissionDiagnostic(): void {
    if (Date.now() - this.lastPermissionDiagnostic < 60_000) return
    this.lastPermissionDiagnostic = Date.now()
    console.info("[opencode-otel] Permission telemetry event unmatched, expired, or capacity reached")
  }

  expire(): void {
    const now = this.now()
    let expired = false
    for (const [session, execution] of this.active) {
      if (now - execution.started < this.expiryMillis) continue
      this.active.delete(session)
      this.flushToolSpans(execution)
      for (const tool of execution.tools.values()) {
        tool.span?.setAttribute("opencode.tool.outcome", "abandoned")
        tool.span?.end(now)
      }
      for (const model of execution.models.values()) {
        model.span?.setAttribute("opencode.model.outcome", "abandoned")
        this.finishModel(model, now, {}, "abandoned")
      }
      execution.span?.setAttribute("opencode.execution.outcome", "abandoned")
      execution.span?.end(now)
      expired = true
    }
    for (const [session, compaction] of this.compactions) {
      if (now - compaction.started < this.expiryMillis && (!compaction.execution || this.active.get(session) === compaction.execution)) continue
      this.abandonCompaction(compaction, now)
      this.compactions.delete(session)
      expired = true
    }
    for (const [session, relation] of this.parents) if (now - relation.created >= this.expiryMillis) this.parents.delete(session)
    for (const [key, event] of this.pendingTerminals) if (now - event.created >= this.expiryMillis) this.pendingTerminals.delete(key)
    for (const [key, value] of this.pendingContext) if (now - value.created >= this.expiryMillis) this.pendingContext.delete(key)
    if (expired && Date.now() - this.lastDroppedDiagnostic >= 60_000) {
      this.lastDroppedDiagnostic = Date.now()
      console.info("[opencode-otel] Stale telemetry operation abandoned")
    }
  }

  onModelEvent(event: ModelEvent): void {
    const execution = this.active.get(event.data.sessionID)
    if (!execution) return
    const id = event.data.assistantMessageID
    const key = `model:${event.data.sessionID}:${id}`
    if (event.type === "session.step.started") {
      if (execution.models.has(id) || execution.completedModels.has(id) || execution.models.size >= 2048 || !event.data.model) return
      const started = event.data.started ?? event.created
      const provider = this.modelProvider(event.data.model.providerID)
      const model = event.data.model.id
      this.identifyAgent(execution, event.data.agentName, event.data.agentDescription)
      const contentKey = `primary:${event.data.sessionID}:${provider}:${model}`
      const pending = this.pendingContext.get(contentKey)?.request
      const attrs = {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": provider,
        "gen_ai.request.model": model,
        "gen_ai.conversation.id": event.data.sessionID,
        "gen_ai.request.stream": true,
        ...pending?.attributes
      }
      const parent = execution.span ? trace.setSpan(ROOT_CONTEXT, execution.span) : ROOT_CONTEXT
      const span =
        this.tracer && execution.span
          ? this.tracer.startSpan(`chat ${model}`, { kind: SpanKind.CLIENT, startTime: started, attributes: attrs }, parent)
          : undefined
      const step = { started, sessionID: event.data.sessionID, span, provider, model, streaming: true, retries: 0, retryEvents: new Set<string>() }
      execution.models.set(id, step)
      execution.inferenceCalls++
      if (pending) this.applyContext(step, pending)
      this.pendingContext.delete(contentKey)
      const terminal = this.takeTerminal<ModelEvent>(key, started)
      if (terminal) this.onModelEvent(terminal)
      return
    }
    const step = execution.models.get(id)
    if (!step) {
      if ((event.type === "session.step.ended" || event.type === "session.step.failed") && !execution.completedModels.has(id)) this.bufferTerminal(key, event)
      return
    }
    if (event.type === "session.retry.scheduled") {
      if (step.retryEvents.has(event.id)) return
      step.retryEvents.add(event.id)
      step.retries++
      if (step.responseEnded !== undefined && step.responseEnded <= event.created) step.responseEnded = undefined
      step.span?.addEvent("opencode.gen_ai.retry", { "error.type": safeErrorType(event.data.error?.type) }, event.created)
      return
    }
    if (event.type === "session.step.streamed") {
      if (event.created >= step.started) step.responseEnded ??= event.created
      return
    }
    execution.models.delete(id)
    this.flushToolSpans(execution, id)
    execution.completedModels.add(id)
    if (execution.completedModels.size > 4096) execution.completedModels.delete(execution.completedModels.values().next().value!)
    const outcome = event.type === "session.step.ended" ? "completed" : event.data.error?.type === "aborted" ? "interrupted" : "failed"
    this.finishModel(step, event.created, event.data, outcome)
  }

  onCompactionEvent(event: CompactionEvent): void {
    const session = event.data.sessionID
    if (event.type === "session.compaction.delta") {
      const compaction = this.compactions.get(session)
      if (compaction && event.created >= compaction.started) {
        compaction.model.streaming = true
        this.observeCompaction(compaction)
        compaction.model.span?.setAttribute("gen_ai.request.stream", true)
      }
      return
    }
    if (event.type === "session.compaction.started") {
      if (this.compactionSeen.has(event.id) || this.compactions.has(session) || this.compactions.size >= 2048) return
      this.compactionSeen.add(event.id)
      if (this.compactionSeen.size > 4096) this.compactionSeen.delete(this.compactionSeen.values().next().value!)
      const execution = this.active.get(session)
      const key = `compaction:${session}`
      const request = this.pendingContext.get(key)?.request
      this.pendingContext.delete(key)
      const model = { started: event.created, sessionID: session, provider: "unknown", model: "", retries: 0, retryEvents: new Set<string>() }
      this.compactions.set(session, { started: event.created, execution, model, observed: false, request })
      const terminal = this.takeTerminal<CompactionEvent>(`compaction:${session}`, event.created)
      if (terminal) this.onCompactionEvent(terminal)
      return
    }
    const compaction = this.compactions.get(session)
    if (!compaction) {
      this.bufferTerminal(`compaction:${session}`, event)
      return
    }
    if (event.created < compaction.started) return
    this.compactions.delete(session)
    const error = event.data.error?.type
    if (
      !compaction.observed &&
      event.type === "session.compaction.failed" &&
      (compactionPreflightErrors.has(error ?? "") ||
        (!compaction.request && !event.data.tokens && !event.data.model && !/^(provider\.|context\.|compaction\.failed$)/.test(error ?? "")))
    )
      return
    this.observeCompaction(compaction, event.data.model)
    if (this.privacy?.options.outputMessages && event.type === "session.compaction.ended" && event.data.text) {
      this.attachContent(compaction.model, {
        "gen_ai.output.messages": this.privacy.bound([{ role: "assistant", parts: [{ type: "text", content: this.privacy.text(event.data.text) }] }])
      })
    }
    const outcome =
      event.type === "session.compaction.ended" ? "completed" : error === "aborted" || error === "compaction.interrupted" ? "interrupted" : "failed"
    this.finishModel(compaction.model, event.created, event.data, outcome)
  }

  private observeCompaction(compaction: CompactionState, model?: ModelEvent["data"]["model"]): void {
    const step = compaction.model
    const selected = model ?? compaction.request?.model
    if (selected) {
      step.provider = this.modelProvider(selected.providerID)
      step.model = selected.id
    }
    if (compaction.observed) {
      if (selected) {
        step.span?.updateName(`chat ${step.model}`)
        step.span?.setAttributes({ "gen_ai.request.model": step.model, "gen_ai.provider.name": step.provider })
      }
      return
    }
    compaction.observed = true
    if (compaction.execution) compaction.execution.inferenceCalls++
    const parent = compaction.execution?.span ? trace.setSpan(ROOT_CONTEXT, compaction.execution.span) : ROOT_CONTEXT
    step.span = this.tracer?.startSpan(
      step.model ? `chat ${step.model}` : "chat",
      {
        kind: SpanKind.CLIENT,
        startTime: step.started,
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.conversation.id": step.sessionID,
          "gen_ai.provider.name": step.provider,
          ...(step.model ? { "gen_ai.request.model": step.model } : {}),
          "opencode.model.kind": "compaction"
        }
      },
      parent
    )
    if (compaction.request) this.applyContext(step, { ...compaction.request, model: model ?? compaction.request.model })
  }

  private abandonCompaction(compaction: CompactionState, ended: number, interrupted = false): void {
    if (!compaction.observed) return
    compaction.model.span?.setAttribute("opencode.model.outcome", "abandoned")
    this.finishModel(compaction.model, ended, {}, interrupted ? "interrupted" : "abandoned")
  }

  private finishModel(
    step: ModelState,
    ended: number,
    data: { error?: { type: string; message: string; stack?: string }; tokens?: ModelEvent["data"]["tokens"]; cost?: number; finish?: string },
    outcome: "completed" | "failed" | "interrupted" | "abandoned"
  ): void {
    const failed = outcome !== "completed"
    const finish = knownFinishReason(data.finish) ?? (outcome === "interrupted" ? "interrupted" : failed && step.streaming ? "error" : undefined)
    if (step.outputParts?.size && this.privacy) {
      const parts = [...step.outputParts].sort(([a], [b]) => a - b).map(([, content]) => ({ type: "text", content }))
      this.attachContent(step, { "gen_ai.output.messages": this.privacy.bound([{ role: "assistant", parts }]) })
    }
    if (finish) step.span?.setAttribute("gen_ai.response.finish_reasons", [finish])
    step.span?.setAttribute("gen_ai.provider.name", step.provider)
    const dimensions = { "gen_ai.operation.name": "chat", "gen_ai.provider.name": step.provider }
    const inference = step.model ? { ...dimensions, "gen_ai.request.model": step.model } : dimensions
    const errorType = outcome === "failed" ? safeErrorType(data.error?.type) : failed ? outcome : undefined
    const attrs = errorType ? { ...inference, "error.type": errorType } : inference
    step.span?.setAttribute("opencode.gen_ai.retry.count", step.retries)
    if (errorType) {
      step.span?.setAttribute("error.type", errorType)
      step.span?.setStatus({ code: SpanStatusCode.ERROR })
      if (outcome === "failed") this.recordException("gen_ai.client.inference.exception", step.span, ended, errorType, data.error)
    }
    const tokenAttributes = this.recordInferenceUsage(step.span, inference, attrs, inferenceUsage(data.tokens))
    ended = Math.min(ended, step.responseEnded ?? ended)
    if (this.logger) {
      this.emitLog("gen_ai.client.inference.operation.details", SeverityNumber.DEBUG, ended, step.span, {
        ...attrs,
        ...step.requestAttributes,
        ...tokenAttributes,
        "gen_ai.conversation.id": step.sessionID,
        "gen_ai.request.stream": step.streaming,
        "gen_ai.response.finish_reasons": finish ? [finish] : undefined,
        ...step.eventContent
      })
    }
    this.modelDuration?.record(Math.max(0, (ended - step.started) / 1000), attrs)
    if (data.cost !== undefined && Number.isFinite(data.cost) && data.cost >= 0) this.cost?.add(data.cost, dimensions)
    if (step.retries) this.retryCount?.add(step.retries, dimensions)
    step.span?.end(ended)
  }

  private recordInferenceUsage(span: Span | undefined, dimensions: Attributes, attrs: Attributes, usage: Usage): Attributes {
    const attributes: Attributes = {}
    this.inputTokens?.record(usage.input ?? 0, attrs)
    this.outputTokens?.record(usage.output ?? 0, attrs)
    for (const key of Object.keys(usage) as (keyof Usage)[]) {
      const count = usage[key]
      if (count === undefined) continue
      if (count > 0 || key === "input" || key === "output") attributes[`gen_ai.usage.${usageAttributes[key]}`] = count
      if (count > 0) this.usageCounters.get(key)?.add(count, key === "reasoning" ? dimensions : { ...dimensions, "gen_ai.token.modality": "unknown" })
    }
    span?.setAttributes(attributes)
    return attributes
  }

  private bufferTerminal(key: string, event: ExecutionEvent | ModelEvent | CompactionEvent): void {
    // Buffer only fields needed for correlation and telemetry; terminal payloads may carry content.
    let safe: ExecutionEvent | ModelEvent | CompactionEvent
    if (event.type.startsWith("session.execution.")) {
      const source = event as ExecutionEvent
      safe = {
        id: source.id,
        created: source.created,
        type: source.type,
        data: {
          sessionID: source.data.sessionID,
          error: this.bufferedError(source.data.error)
        }
      }
    } else if (event.type.startsWith("session.step.")) {
      const source = event as ModelEvent
      safe = {
        id: source.id,
        created: source.created,
        type: source.type,
        data: {
          sessionID: source.data.sessionID,
          assistantMessageID: source.data.assistantMessageID,
          tokens: safeTokens(source.data.tokens),
          finish: knownFinishReason(source.data.finish),
          cost: source.data.cost,
          error: this.bufferedError(source.data.error)
        }
      }
    } else {
      const source = event as CompactionEvent
      safe = {
        id: source.id,
        created: source.created,
        type: source.type,
        data: {
          sessionID: source.data.sessionID,
          reason: source.data.reason,
          model: source.data.model && { id: source.data.model.id, providerID: source.data.model.providerID },
          tokens: safeTokens(source.data.tokens),
          cost: source.data.cost,
          text: this.privacy?.options.outputMessages && typeof source.data.text === "string" ? this.privacy.text(source.data.text) : undefined,
          error: this.bufferedError(source.data.error)
        }
      }
    }
    const old = this.pendingTerminals.get(key)
    if (old) {
      if (event.created < old.created) this.pendingTerminals.set(key, safe)
    } else if (this.pendingTerminals.size < 4096) this.pendingTerminals.set(key, safe)
  }

  private bufferedError(error: ExecutionEvent["data"]["error"]): ExecutionEvent["data"]["error"] {
    if (!error) return undefined
    const details = this.privacy?.exception(error)
    return { type: safeErrorType(error.type), message: details?.message ?? "", stack: details?.stack, status: error.status }
  }

  private takeTerminal<T extends ExecutionEvent | ModelEvent | CompactionEvent>(key: string, started: number): T | undefined {
    const event = this.pendingTerminals.get(key)
    this.pendingTerminals.delete(key)
    return event && event.created >= started ? (event as T) : undefined
  }

  onToolCalled(event: ToolCalledEvent): void {
    const execution = this.active.get(event.sessionID)
    const key = toolKey(event.assistantMessageID, event.id)
    if (!execution || event.executed || !canBeProviderToolID(event.id)) return
    const finished = execution.finishedToolSpans.get(key)
    if (finished) {
      execution.finishedToolSpans.delete(key)
      finished.span.setAttribute("gen_ai.tool.call.id", event.id)
      finished.span.end(finished.ended)
      return
    }
    const tool = execution.tools.get(key)
    if (tool) {
      tool.identified = true
      tool.span?.setAttribute("gen_ai.tool.call.id", event.id)
    } else if (!execution.completedTools.has(key) && execution.providerToolCalls.size < 2048) execution.providerToolCalls.add(key)
  }

  private flushToolSpans(execution: Active, messageID?: string): void {
    for (const [key, finished] of execution.finishedToolSpans) {
      if (messageID !== undefined && messageID !== finished.messageID) continue
      finished.span.end(finished.ended)
      execution.finishedToolSpans.delete(key)
    }
  }

  toolBefore(event: ToolEvent): void {
    const execution = this.active.get(event.sessionID)
    const key = toolKey(event.messageID, event.id)
    if (!execution || execution.completedTools.has(key)) return
    const pending = execution.tools.get(key)
    if (pending) {
      if (event.tool !== pending.name) pending.nested.set(event.tool, (pending.nested.get(event.tool) ?? 0) + 1)
      return
    }
    if (execution.tools.size >= 2048) return
    const started = this.now()
    this.identifyAgent(execution, event.agentName, event.agentDescription)
    execution.toolCalls++
    const callID = execution.providerToolCalls.delete(key) ? event.id : undefined
    const parent = execution.span ? trace.setSpan(ROOT_CONTEXT, execution.span) : ROOT_CONTEXT
    const span =
      this.tracer && execution.span
        ? this.tracer.startSpan(
            `execute_tool ${event.tool}`,
            {
              kind: SpanKind.INTERNAL,
              attributes: {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": event.tool,
                "gen_ai.agent.name": event.agentName ?? execution.agentName,
                "gen_ai.conversation.id": event.sessionID,
                "gen_ai.tool.call.id": callID
              },
              startTime: started
            },
            parent
          )
        : undefined
    execution.tools.set(key, {
      started,
      span,
      name: event.tool,
      agentName: event.agentName ?? execution.agentName,
      identified: callID !== undefined,
      nested: new Map()
    })
    if (span && this.captureMode !== "EVENT_ONLY" && this.privacy?.options.toolArguments)
      this.setStructuredAttribute(span, "gen_ai.tool.call.arguments", this.privacy.boundObject(event.input))
  }

  toolAfter(event: ToolEvent): void {
    const execution = this.active.get(event.sessionID)
    const key = toolKey(event.messageID, event.id)
    const tool = execution?.tools.get(key)
    if (!execution || !tool) return
    // Code Mode shares the outer call ID with its nested tools. Direct aliases can resolve to a different name.
    const nested = tool.nested.get(event.tool)
    if (nested !== undefined) {
      if (nested > 1) tool.nested.set(event.tool, nested - 1)
      else tool.nested.delete(event.tool)
      return
    }
    execution.tools.delete(key)
    execution.completedTools.add(key)
    const ended = this.now()
    const outcome = event.status === "error" ? "error" : "completed"
    this.toolDuration?.record(Math.max(0, (ended - tool.started) / 1000), {
      "gen_ai.tool.name": tool.name,
      ...(tool.agentName ? { "gen_ai.agent.name": tool.agentName } : {}),
      ...(outcome === "error" ? { "error.type": "tool.error" } : {})
    })
    tool.span?.setAttribute("opencode.tool.outcome", outcome)
    if (outcome === "error") tool.span?.setAttribute("error.type", "tool.error")
    if (outcome === "error") this.recordException("gen_ai.execute_tool.exception", tool.span, ended, "tool.error", event.error)
    if (outcome === "completed" && tool.span && this.captureMode !== "EVENT_ONLY" && this.privacy?.options.toolResults)
      this.setStructuredAttribute(tool.span, "gen_ai.tool.call.result", this.privacy.boundObject(event.result))
    if (outcome === "error") tool.span?.setStatus({ code: SpanStatusCode.ERROR })
    if (tool.span && !tool.identified && event.messageID && canBeProviderToolID(event.id) && execution.finishedToolSpans.size < 2048) {
      execution.finishedToolSpans.set(key, { messageID: event.messageID, span: tool.span, ended })
    } else tool.span?.end(ended)
  }

  end(): void {
    const now = this.now()
    for (const execution of this.active.values()) {
      this.flushToolSpans(execution)
      for (const tool of execution.tools.values()) tool.span?.end()
      for (const model of execution.models.values()) this.finishModel(model, now, {}, "abandoned")
      execution.span?.setAttribute("opencode.execution.outcome", "abandoned")
      execution.span?.end()
    }
    for (const compaction of this.compactions.values()) this.abandonCompaction(compaction, now)
    this.compactions.clear()
    this.compactionSeen.clear()
    this.parents.clear()
    this.pendingTerminals.clear()
    this.pendingContext.clear()
    this.active.clear()
    this.seen.clear()
  }
}

function providerName(id: string): string {
  const known: Record<string, string> = {
    "google-vertex": "gcp.vertex_ai",
    google: "gcp.gemini",
    "amazon-bedrock": "aws.bedrock",
    azure: "azure.ai.openai",
    moonshotai: "moonshot_ai",
    xai: "x_ai"
  }
  return Object.hasOwn(known, id) ? known[id] : id
}

function knownFinishReason(value?: string): string | undefined {
  if (value === "tool-calls") return "tool_calls"
  if (value === "content-filter") return "content_filter"
  return value === "stop" || value === "length" || value === "error" || value === "tool_calls" || value === "content_filter" ? value : undefined
}

function requestAttributes(options?: Record<string, unknown>): Attributes {
  if (!options) return {}
  const attributes: Attributes = {}
  for (const [option, attribute, integer] of [
    ["maxTokens", "max_tokens", true],
    ["temperature", "temperature", false],
    ["topP", "top_p", false],
    ["topK", "top_k", true],
    ["frequencyPenalty", "frequency_penalty", false],
    ["presencePenalty", "presence_penalty", false],
    ["seed", "seed", true]
  ] as const) {
    const value = options[option]
    if (typeof value === "number" && (integer ? Number.isSafeInteger(value) : Number.isFinite(value))) attributes[`gen_ai.request.${attribute}`] = value
  }
  return attributes
}

function inferenceUsage(tokens: ModelEvent["data"]["tokens"]): Usage {
  const count = (value?: number) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined)
  if (!tokens) return {}
  const nonCached = count(tokens.input)
  const visible = count(tokens.output)
  const cacheRead = count(tokens.cache?.read)
  const cacheWrite = count(tokens.cache?.write)
  const reasoning = count(tokens.reasoning)
  return {
    input: nonCached === undefined ? undefined : count(nonCached + (cacheRead ?? 0) + (cacheWrite ?? 0)),
    output: visible === undefined ? undefined : count(visible + (reasoning ?? 0)),
    cacheRead,
    cacheWrite,
    reasoning
  }
}

function safePermissionAction(action?: string): string {
  return action && new Set(["read", "edit", "shell", "webfetch", "task", "skill", "external_directory"]).has(action) ? action : "other"
}

function safeTokens(tokens?: ModelEvent["data"]["tokens"]): ModelEvent["data"]["tokens"] {
  return tokens?.cache
    ? { input: tokens.input, output: tokens.output, reasoning: tokens.reasoning, cache: { read: tokens.cache.read, write: tokens.cache.write } }
    : undefined
}

const knownErrors = new Set([
  "provider.timeout",
  "provider.rate-limit",
  "provider.invalid-request",
  "provider.auth",
  "provider.error",
  "context.overflow",
  "aborted",
  ...compactionPreflightErrors,
  "compaction.failed",
  "compaction.interrupted"
])

function safeErrorType(type?: string): string {
  // Arbitrary provider error types may themselves contain content or high-cardinality identifiers.
  return type && knownErrors.has(type) ? type : "_OTHER"
}

export type Exporters = { traces?: SpanExporter; metrics?: PushMetricExporter; logs?: LogRecordExporter }
type HttpOptions = NonNullable<ConstructorParameters<typeof OTLPTraceExporter>[0]>
type GrpcOptions = NonNullable<ConstructorParameters<typeof GrpcTraceExporter>[0]>
type Factories = {
  traces: Record<"http/protobuf" | "http/json", (options: HttpOptions) => SpanExporter & { forceFlush(): Promise<void> }>
  logs?: Record<"http/protobuf" | "http/json", (options: HttpOptions) => LogRecordExporter>
  metrics: Record<
    "http/protobuf" | "http/json",
    (options: HttpOptions) => PushMetricExporter & { selectAggregationTemporality: NonNullable<PushMetricExporter["selectAggregationTemporality"]> }
  >
  grpcTraces?: (options: GrpcOptions) => SpanExporter & { forceFlush(): Promise<void> }
  grpcMetrics?: (options: GrpcOptions) => PushMetricExporter & { selectAggregationTemporality: NonNullable<PushMetricExporter["selectAggregationTemporality"]> }
  grpcLogs?: (options: GrpcOptions) => LogRecordExporter
  credentials?: {
    ssl: typeof createSslCredentials
    insecure: typeof createInsecureCredentials
    metadata: typeof createEmptyMetadata
  }
}
const httpFactories: Factories = {
  traces: { "http/protobuf": (options) => new OTLPTraceExporter(options), "http/json": (options) => new JsonTraceExporter(options) },
  metrics: { "http/protobuf": (options) => new OTLPMetricExporter(options), "http/json": (options) => new JsonMetricExporter(options) },
  logs: { "http/protobuf": (options) => new OTLPLogExporter(options), "http/json": (options) => new JsonLogExporter(options) },
  grpcTraces: (options) => new GrpcTraceExporter(options),
  grpcMetrics: (options) => new GrpcMetricExporter(options),
  grpcLogs: (options) => new GrpcLogExporter(options),
  credentials: { ssl: createSslCredentials, insecure: createInsecureCredentials, metadata: createEmptyMetadata }
}
const setupFailures = new Map<string, number>()
export function makeExporters(config: Config, factories: Factories = httpFactories): Exporters {
  const result: Exporters = {}
  let lastFailure = 0
  const diagnostic = () => {
    if (Date.now() - lastFailure < 60_000) return
    lastFailure = Date.now()
    console.info("[opencode-otel] OTLP export failed; telemetry may be dropped")
  }
  const options = (signal: SignalConfig): HttpOptions => ({
    url: signal.endpoint,
    headers: exporterSecrets(signal).headers,
    timeoutMillis: signal.timeoutMillis,
    compression: signal.compression === "gzip" ? CompressionAlgorithm.GZIP : CompressionAlgorithm.NONE,
    httpAgentOptions: {
      keepAlive: true,
      ca: exporterSecrets(signal).certificate,
      cert: exporterSecrets(signal).clientCertificate,
      key: exporterSecrets(signal).clientKey
    }
  })
  const grpcOptions = (signal: SignalConfig): GrpcOptions => {
    const privateOptions = exporterSecrets(signal)
    const credentials = factories.credentials ?? httpFactories.credentials!
    const metadata = credentials.metadata()
    for (const [key, value] of Object.entries(privateOptions.headers)) metadata.set(key, value)
    const insecure = signal.endpoint.startsWith("http://")
    return {
      url: signal.endpoint,
      metadata,
      credentials: insecure
        ? credentials.insecure()
        : credentials.ssl(
            privateOptions.certificate ? Buffer.from(privateOptions.certificate) : undefined,
            privateOptions.clientKey ? Buffer.from(privateOptions.clientKey) : undefined,
            privateOptions.clientCertificate ? Buffer.from(privateOptions.clientCertificate) : undefined
          ),
      timeoutMillis: signal.timeoutMillis,
      compression: signal.compression === "gzip" ? CompressionAlgorithm.GZIP : CompressionAlgorithm.NONE
    }
  }
  const setup = <T>(signal: Signal, protocol: string, construct: () => T): T | undefined => {
    try {
      return construct()
    } catch {
      const key = `${signal}:${protocol}`
      const now = Date.now()
      if (now - (setupFailures.get(key) ?? 0) > 60_000) {
        setupFailures.set(key, now)
        console.info(`[opencode-otel] ${signal} ${protocol === "grpc" ? "experimental gRPC" : "HTTP"} exporter initialization failed; signal disabled`)
      }
      return undefined
    }
  }
  const exportBatch = <T>(send: (batch: T, done: (result: ExportResult) => void) => void, batch: T, done: (result: ExportResult) => void): void => {
    try {
      send(batch, (result) => {
        if (result.code !== 0) diagnostic()
        done(result)
      })
    } catch {
      diagnostic()
      done({ code: 1 })
    }
  }
  const traceConfig = config.traces
  if (traceConfig) {
    const exporter = setup("traces", traceConfig.protocol, () =>
      traceConfig.protocol === "grpc" ? factories.grpcTraces?.(grpcOptions(traceConfig)) : factories.traces[traceConfig.protocol]!(options(traceConfig))
    )
    if (exporter) {
      result.traces = {
        export(spans, callback) {
          exportBatch((batch, done) => exporter.export(batch, done), spans, callback)
        },
        shutdown: () => exporter.shutdown(),
        forceFlush: () => exporter.forceFlush()
      }
    }
  }
  const metricConfig = config.metrics
  if (metricConfig) {
    const exporter = setup("metrics", metricConfig.protocol, () =>
      metricConfig.protocol === "grpc" ? factories.grpcMetrics?.(grpcOptions(metricConfig)) : factories.metrics[metricConfig.protocol]!(options(metricConfig))
    )
    if (exporter) {
      result.metrics = {
        export(metrics, callback) {
          exportBatch((batch, done) => exporter.export(batch, done), metrics, callback)
        },
        shutdown: () => exporter.shutdown(),
        forceFlush: () => exporter.forceFlush(),
        selectAggregationTemporality: (type) => exporter.selectAggregationTemporality(type)
      }
    }
  }
  const logConfig = config.logs
  if (logConfig) {
    const exporter = setup("logs", logConfig.protocol, () =>
      logConfig.protocol === "grpc" ? factories.grpcLogs?.(grpcOptions(logConfig)) : factories.logs?.[logConfig.protocol](options(logConfig))
    )
    if (exporter) {
      result.logs = {
        export(logs, callback) {
          exportBatch((batch, done) => exporter.export(batch, done), logs, callback)
        },
        shutdown: () => exporter.shutdown(),
        forceFlush: () => exporter.forceFlush()
      }
    }
  }
  return result
}

function fitsSpanValue(value: unknown, limit: number): boolean {
  if (typeof value === "string") return value.length <= limit
  return !value || typeof value !== "object" || Object.values(value).every((entry) => fitsSpanValue(entry, limit))
}

function traceSampler(env = process.env) {
  const ratio = env.OTEL_TRACES_SAMPLER_ARG?.trim() ? Number(env.OTEL_TRACES_SAMPLER_ARG) : NaN
  const probability = ratio >= 0 && ratio <= 1 ? ratio : 1
  switch (env.OTEL_TRACES_SAMPLER?.trim().toLowerCase()) {
    case "always_on":
      return new AlwaysOnSampler()
    case "always_off":
      return new AlwaysOffSampler()
    case "traceidratio":
      return new TraceIdRatioBasedSampler(probability)
    case "parentbased_always_off":
      return new ParentBasedSampler({ root: new AlwaysOffSampler() })
    case "parentbased_traceidratio":
      return new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(probability) })
    default:
      return undefined
  }
}

function traceLimits(env = process.env): SpanLimits {
  const setting = (key: string) => {
    const raw = env[key]?.trim()
    const value = raw ? Number(raw) : NaN
    return value >= 0 ? value : undefined
  }
  return {
    attributeCountLimit: setting("OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT") ?? setting("OTEL_ATTRIBUTE_COUNT_LIMIT"),
    attributeValueLengthLimit: setting("OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT") ?? setting("OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT"),
    linkCountLimit: setting("OTEL_SPAN_LINK_COUNT_LIMIT"),
    eventCountLimit: setting("OTEL_SPAN_EVENT_COUNT_LIMIT"),
    attributePerEventCountLimit: setting("OTEL_SPAN_ATTRIBUTE_PER_EVENT_COUNT_LIMIT"),
    attributePerLinkCountLimit: setting("OTEL_SPAN_ATTRIBUTE_PER_LINK_COUNT_LIMIT")
  }
}

const instanceID = randomUUID()
export function createTelemetry(
  config: Config,
  version: string,
  exporters: Exporters = makeExporters(config),
  shutdownTimeoutMillis = 5000,
  now: () => number = Date.now
) {
  const resource = resourceFromAttributes({ "service.name": "opencode", "service.version": version, "service.instance.id": instanceID })
  const spanLimits = traceLimits()
  const traces = exporters.traces
    ? new TracerProvider({
        resource,
        sampler: traceSampler(),
        spanLimits,
        spanProcessors: [
          new BatchSpanProcessor({
            exporter: exporters.traces,
            maxQueueSize: config.traces?.batchQueueSize ?? 2048,
            maxExportBatchSize: config.traces?.batchMaxSize ?? 512,
            scheduledDelayMillis: config.traces?.batchDelayMillis ?? 5000,
            exportTimeoutMillis: config.traces?.batchTimeoutMillis ?? 30000
          })
        ]
      })
    : undefined
  const metrics = exporters.metrics
    ? new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: exporters.metrics,
            exportIntervalMillis: config.metrics?.exportIntervalMillis ?? 60000,
            exportTimeoutMillis: config.metrics?.metricTimeoutMillis ?? 30000
          })
        ]
      })
    : undefined
  const logs = exporters.logs
    ? new LoggerProvider({
        resource,
        processors: [
          new BatchLogRecordProcessor({
            exporter: exporters.logs,
            maxQueueSize: config.logs?.batchQueueSize ?? 2048,
            maxExportBatchSize: config.logs?.batchMaxSize ?? 512,
            scheduledDelayMillis: config.logs?.batchDelayMillis ?? 1000,
            exportTimeoutMillis: config.logs?.batchTimeoutMillis ?? 30000
          })
        ]
      })
    : undefined
  const execution = new ExecutionTelemetry(
    traces?.getTracer("opencode-otel"),
    metrics?.getMeter("opencode-otel"),
    now,
    config.providerNames,
    config.executionExpiryMillis,
    new PrivacyPipeline(config.capture),
    logs?.getLogger("opencode-otel"),
    config.captureMode,
    spanLimits.attributeValueLengthLimit
  )
  const cleanup = setInterval(
    () => {
      try {
        execution.expire()
      } catch {
        /* fail open */
      }
    },
    Math.min(config.executionExpiryMillis, 60_000)
  )
  cleanup.unref?.()
  return {
    execution,
    traces,
    metrics,
    logs,
    async shutdown() {
      clearInterval(cleanup)
      execution.end()
      // SDK shutdown can wait on network I/O. Bound plugin unload independently.
      const work = Promise.allSettled([traces?.shutdown(), metrics?.shutdown(), logs?.shutdown()])
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        work,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, shutdownTimeoutMillis)
          timer.unref?.()
        })
      ])
      if (timer) clearTimeout(timer)
    }
  }
}
