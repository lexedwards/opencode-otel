import { expect, test } from "bun:test"
import { Message, ToolResultPart } from "@opencode/ai"
import { Error as ToolError } from "@opencode/plugin/promise/tool"
import Ajv from "ajv"
import { resolveConfig } from "../src/config"
import { createTelemetry } from "../src/telemetry"

type WireAttribute = { key: string; value: WireValue }
type WireValue = {
  arrayValue?: { values?: WireValue[] }
  kvlistValue?: { values?: WireAttribute[] }
  stringValue?: string
  intValue?: string | number
  doubleValue?: number
  boolValue?: boolean
}
type WireSpan = { name: string; traceId: string; spanId: string; attributes: WireAttribute[] }
type WireLog = { eventName: string; traceId: string; spanId: string; severityNumber: number; attributes: WireAttribute[] }
type WirePoint = { attributes: WireAttribute[]; count?: string | number; sum?: number; asInt?: string | number; asDouble?: number }
type WireMetric = { name: string; histogram?: { dataPoints: WirePoint[] }; sum?: { dataPoints: WirePoint[] } }
type WireExport = {
  resourceSpans?: { scopeSpans: { spans: WireSpan[] }[] }[]
  resourceLogs?: { scopeLogs: { logRecords: WireLog[] }[] }[]
  resourceMetrics?: { scopeMetrics: { metrics: WireMetric[] }[] }[]
}

function value(entry: WireValue): unknown {
  if (entry.arrayValue) return (entry.arrayValue.values ?? []).map(value)
  if (entry.kvlistValue) return attributes(entry.kvlistValue.values ?? [])
  if (entry.intValue !== undefined) return Number(entry.intValue)
  return entry.stringValue ?? entry.doubleValue ?? entry.boolValue ?? null
}

function attributes(entries: WireAttribute[]): Record<string, unknown> {
  return Object.fromEntries(entries.map((entry) => [entry.key, value(entry.value)]))
}

function receiver() {
  const received: WireExport[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      received.push(await req.json())
      return Response.json({})
    }
  })
  return {
    endpoint: server.url.origin,
    spans: () => received.flatMap((batch) => batch.resourceSpans?.flatMap((group) => group.scopeSpans.flatMap((scope) => scope.spans)) ?? []),
    logs: () => received.flatMap((batch) => batch.resourceLogs?.flatMap((group) => group.scopeLogs.flatMap((scope) => scope.logRecords)) ?? []),
    metrics: () => received.flatMap((batch) => batch.resourceMetrics?.flatMap((group) => group.scopeMetrics.flatMap((scope) => scope.metrics)) ?? []),
    close: () => server.stop(true)
  }
}

test("OTLP exports native GenAI arrays and maps that validate against v0.1.0", async () => {
  const otlp = receiver()
  const config = resolveConfig(
    {
      traces: { endpoint: `${otlp.endpoint}/v1/traces`, protocol: "http/json" },
      capture: {
        inputMessages: true,
        outputMessages: true,
        systemInstructions: true,
        toolDefinitions: true,
        toolArguments: true,
        toolResults: true
      }
    },
    {}
  )
  const telemetry = createTelemetry(config, "2.0.16")
  try {
    const execution = telemetry.execution
    const session = { sessionID: "session-1" }
    const step = { ...session, assistantMessageID: "message-1" }
    const model = { id: "mistral-test", providerID: "mistral" }
    execution.onEvent({ type: "session.execution.started", id: "root", created: 1000, data: session }, "project")
    execution.onModelEvent({ type: "session.step.started", id: "start", created: 1100, data: { ...step, model, agentName: "Search Agent" } })
    execution.captureContext(
      {
        ...session,
        model,
        system: [{ type: "text", text: "instructions" }, { type: "text" }],
        messages: [
          { role: "user", content: [{ type: "text", text: "query" }, { type: "text" }, { type: "text", text: "Authorization: Bearer fixture-credential" }] },
          { role: "user", content: [{ type: "media", media: { source: { type: "url", url: "DaTa:image/png;base64,FIXTURE_IMAGE" } } }] }
        ],
        tools: { read: { input: { type: "object" } }, malformed: { input: { type: 42 } } },
        options: { temperature: 0.25, topK: 10, seed: 99, authorization: "secret-request-value" }
      },
      "primary"
    )
    execution.toolBefore({
      ...session,
      id: "tool",
      tool: "read",
      input: '{"path":"test","password":"hidden","attachment":" DATA:image/png;base64,FIXTURE_NESTED"}'
    })
    execution.toolAfter({ ...session, id: "tool", tool: "read", result: { content: ["example", 5] } })
    execution.onTextEnded({ type: "session.text.ended", data: { ...step, ordinal: 0, text: "answer" } })
    execution.onModelEvent({ type: "session.step.ended", id: "end", created: 1200, data: { ...step, finish: "stop" } })
    execution.onEvent({ type: "session.execution.succeeded", id: "root-end", created: 1300, data: session }, "project")
    await telemetry.traces?.forceFlush()

    const inference = attributes(otlp.spans().find((span) => span.name === "chat mistral-test")!.attributes)
    const tool = attributes(otlp.spans().find((span) => span.name === "execute_tool read")!.attributes)
    expect(inference["gen_ai.provider.name"]).toBe("mistral")
    expect(inference).toMatchObject({ "gen_ai.request.temperature": 0.25, "gen_ai.request.top_k": 10, "gen_ai.request.seed": 99 })
    expect(JSON.stringify(inference)).not.toContain("secret-request-value")
    expect(otlp.spans().some((span) => span.name === "invoke_agent Search Agent")).toBe(true)
    expect(tool["gen_ai.agent.name"]).toBe("Search Agent")
    expect(inference["gen_ai.input.messages"]).toEqual([
      {
        role: "user",
        parts: [
          { type: "text", content: "query" },
          { type: "text", content: "Authorization=[redacted]" }
        ]
      }
    ])
    expect(inference["gen_ai.tool.definitions"]).toEqual([
      { type: "function", name: "read", parameters: { type: "object" } },
      { type: "function", name: "malformed" }
    ])
    expect(tool["gen_ai.tool.call.arguments"]).toEqual({ path: "test", password: "[redacted]", attachment: "[binary omitted]" })
    expect(tool["gen_ai.tool.call.result"]).toEqual({ content: ["example", 5] })

    const ajv = new Ajv({ strict: false, validateFormats: false })
    for (const [name, actual, malformed] of [
      ["input-messages", inference["gen_ai.input.messages"], [{ role: "user", parts: [{ type: "text" }] }]],
      ["output-messages", inference["gen_ai.output.messages"], [{ role: "assistant", parts: [{ type: "text" }] }]],
      ["system-instructions", inference["gen_ai.system_instructions"], [{ type: "text" }]],
      ["tool-definitions", inference["gen_ai.tool.definitions"], [{ type: "function", parameters: { type: 42 } }]],
      ["tool-call-arguments", tool["gen_ai.tool.call.arguments"], []],
      ["tool-call-result", tool["gen_ai.tool.call.result"], "example"]
    ] as const) {
      const schema = await Bun.file(new URL(`./fixtures/gen-ai/${name}.json`, import.meta.url)).json()
      expect({ name, valid: ajv.validate(schema, actual), errors: ajv.errors }).toMatchObject({ valid: true })
      expect(ajv.validate(schema, malformed)).toBe(false)
    }
  } finally {
    await telemetry.shutdown()
    otlp.close()
  }
})

for (const [mode, onSpan, onEvent] of [
  ["NO_CONTENT", false, false],
  ["span_only", true, false],
  ["EVENT_ONLY", false, true],
  ["SPAN_AND_EVENT", true, true],
  ["invalid", false, false]
] as const) {
  test(`OTLP routes opted-in inference content with ${mode}`, async () => {
    const otlp = receiver()
    const toolPayloads = mode === "SPAN_AND_EVENT"
    const config = resolveConfig(
      {
        endpoint: otlp.endpoint,
        protocol: "http/json",
        capture: {
          outputMessages: false,
          toolArguments: toolPayloads,
          toolResults: toolPayloads,
          errorMessages: mode === "EVENT_ONLY",
          redactPatterns: ["private-id"]
        }
      },
      { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: mode, OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT: "true" }
    )
    const telemetry = createTelemetry(config, "2.0.16")
    try {
      const execution = telemetry.execution
      const session = { sessionID: "session-2" }
      const step = { ...session, assistantMessageID: "message-2" }
      const model = { id: "example", providerID: "openai" }
      execution.onEvent({ type: "session.execution.started", id: "root", created: 1000, data: session }, "project")
      execution.captureContext(
        {
          ...session,
          model,
          system: [{ type: "text", text: "system content" }],
          messages: [
            { role: "assistant", content: [{ type: "tool-call", id: "prior-call", name: "read", input: { selection: "prior-arguments" } }] },
            { role: "tool", content: [{ type: "tool-result", id: "prior-call", result: "prior-result" }] },
            { role: "user", content: [{ type: "text", text: "Authorization: Basic fixture-credential" }] }
          ]
        },
        "primary"
      )
      execution.onModelEvent({ type: "session.step.started", id: "start", created: 1100, data: { ...step, model } })
      execution.toolBefore({ ...session, id: "tool", tool: "read" })
      execution.toolAfter({ ...session, id: "tool", tool: "read", status: "error", error: { message: "failed private-id", stack: "private-stack" } })
      execution.onTextEnded({ type: "session.text.ended", data: { ...step, ordinal: 0, text: "category disabled" } })
      const error = { type: "provider.timeout", message: "private-id" }
      execution.onModelEvent({ type: "session.step.failed", id: "end", created: 1200, data: { ...step, error } })
      execution.onEvent({ type: "session.execution.failed", id: "root-end", created: 1300, data: { ...session, error } }, "project")
      await telemetry.shutdown()

      const span = otlp.spans().find((span) => span.name === "chat example")!
      const details = otlp.logs().find((record) => record.eventName === "gen_ai.client.inference.operation.details")!
      expect(details).toMatchObject({ severityNumber: 5, traceId: span.traceId, spanId: span.spanId })
      expect(attributes(span.attributes)["gen_ai.system_instructions"]).toEqual(onSpan ? [{ type: "text", content: "system content" }] : undefined)
      expect(attributes(details.attributes)["gen_ai.system_instructions"]).toEqual(onEvent ? [{ type: "text", content: "system content" }] : undefined)
      expect(attributes(details.attributes)["gen_ai.response.finish_reasons"]).toEqual(["error"])
      expect(attributes(details.attributes)["error.type"]).toBe("provider.timeout")
      expect(JSON.stringify([otlp.spans(), otlp.logs()])).not.toMatch(/category disabled|private-id|private-stack|fixture-credential/)
      expect(JSON.stringify(otlp.logs())).not.toMatch(/prior-arguments|prior-result/)
      if (toolPayloads) {
        expect(JSON.stringify(span.attributes)).toContain("prior-arguments")
        expect(JSON.stringify(span.attributes)).toContain("prior-result")
      } else {
        expect(JSON.stringify(span.attributes)).not.toMatch(/prior-arguments|prior-result/)
      }
      if (onEvent)
        expect(attributes(details.attributes)["gen_ai.input.messages"]).toEqual([
          { role: "assistant", parts: [{ type: "tool_call", id: "prior-call", name: "read" }] },
          { role: "user", parts: [{ type: "text", content: "Authorization=[redacted]" }] }
        ])
      const failure = otlp.logs().find((record) => record.eventName === "gen_ai.client.inference.exception")!
      expect(failure).toMatchObject({ severityNumber: 13, traceId: span.traceId, spanId: span.spanId })
      expect(attributes(failure.attributes)).toEqual({
        "exception.type": "provider.timeout",
        ...(mode === "EVENT_ONLY" ? { "exception.message": "[redacted]" } : {})
      })
      expect(otlp.logs().some((record) => record.eventName === "gen_ai.invoke_agent.exception")).toBe(true)
      const tool = otlp.spans().find((entry) => entry.name === "execute_tool read")!
      const toolError = otlp.logs().find((record) => record.eventName === "gen_ai.execute_tool.exception")!
      expect(toolError).toMatchObject({ severityNumber: 13, traceId: tool.traceId, spanId: tool.spanId })
      expect(attributes(toolError.attributes)).toEqual({
        "exception.type": "tool.error",
        ...(mode === "EVENT_ONLY" ? { "exception.message": "failed [redacted]" } : {})
      })
      expect(attributes(tool.attributes)["exception.message"]).toBeUndefined()
    } finally {
      await telemetry.shutdown()
      otlp.close()
    }
  })
}

test("stack-only capture omits the message from real exception stacks on both signals", async () => {
  const otlp = receiver()
  const telemetry = createTelemetry(
    resolveConfig(
      { endpoint: otlp.endpoint, protocol: "http/json", capture: { stackTraces: true, errorMessages: false } },
      { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_AND_EVENT" }
    ),
    "2.0.16"
  )
  try {
    const c = telemetry.execution
    const session = { sessionID: "session-stack" }
    const error = new ToolError({ message: "synthetic-message\n    at also-private-message" })
    expect(error.stack).toContain("synthetic-message")
    c.onEvent({ type: "session.execution.started", id: "start", created: 1000, data: session }, "project")
    c.toolBefore({ ...session, id: "stack-call", tool: "read" })
    c.toolAfter({ ...session, id: "stack-call", tool: "read", status: "error", error })
    c.onEvent({ type: "session.execution.succeeded", id: "end", created: 1300, data: session }, "project")
    await telemetry.shutdown()
    const span = attributes(otlp.spans().find((entry) => entry.name === "execute_tool read")!.attributes)
    const event = attributes(otlp.logs().find((entry) => entry.eventName === "gen_ai.execute_tool.exception")!.attributes)
    for (const exported of [span, event]) {
      expect(exported["exception.stacktrace"]).toContain("otlp-genai.test.ts")
      expect(exported["exception.message"]).toBeUndefined()
      expect(JSON.stringify(exported)).not.toMatch(/synthetic-message|also-private-message/)
    }
  } finally {
    await telemetry.shutdown()
    otlp.close()
  }
})

test("OTLP redacts serialized tool output and omits historical failed tool payloads", async () => {
  const otlp = receiver()
  const telemetry = createTelemetry(
    resolveConfig(
      { endpoint: otlp.endpoint, protocol: "http/json", capture: { toolArguments: false, errorMessages: false, redactKeys: ["customKey"] } },
      { OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT: "SPAN_AND_EVENT" }
    ),
    "2.0.16"
  )
  try {
    const c = telemetry.execution
    const session = { sessionID: "history" }
    const step = { ...session, assistantMessageID: "message" }
    const model = { id: "history-model", providerID: "openai" }
    const structured = { password: "fixture-password", nested: { customKey: "fixture-custom", status: "OK" } }
    const serialized = JSON.stringify(structured)
    const result = ToolResultPart.make({ id: "call-ok", name: "read", result: { type: "text", value: serialized } })
    const error = new ToolError({ message: 'Input received {"arg":"fixture-invalid-arg"}' })
    const failed = ToolResultPart.make({
      id: "call-failed",
      name: "read",
      result: { error, content: [{ type: "text", text: "fixture-failed-content" }] },
      resultType: "error"
    })
    c.onEvent({ type: "session.execution.started", id: "start", created: 1000, data: session }, "project")
    c.toolBefore({ ...session, id: "call-ok", tool: "read" })
    c.toolAfter({ ...session, id: "call-ok", tool: "read", result: { output: structured, content: [{ type: "text", text: serialized }] } })
    c.onModelEvent({ type: "session.step.started", id: "step", created: 1100, data: { ...step, model } })
    c.captureContext({ ...session, model, system: [], messages: [Message.tool(result), Message.tool(failed)] }, "primary")
    c.onModelEvent({ type: "session.step.ended", id: "step-end", created: 1200, data: step })
    c.onEvent({ type: "session.execution.succeeded", id: "end", created: 1300, data: session }, "project")
    await telemetry.shutdown()

    const payload = JSON.stringify([otlp.spans(), otlp.logs()])
    expect(payload).not.toMatch(/fixture-password|fixture-custom|fixture-invalid-arg|fixture-failed-content/)
    const expected = { password: "[redacted]", nested: { customKey: "[redacted]", status: "OK" } }
    const tool = attributes(otlp.spans().find((entry) => entry.name === "execute_tool read")!.attributes)
    expect(tool["gen_ai.tool.call.result"]).toEqual({ output: expected, content: [{ type: "text", text: JSON.stringify(expected) }] })
    const inference = attributes(otlp.spans().find((entry) => entry.name === "chat history-model")!.attributes)
    expect(inference["gen_ai.input.messages"]).toEqual([
      {
        role: "tool",
        parts: [{ id: "call-ok", type: "tool_call_response", response: { type: "text", value: JSON.stringify(expected) } }]
      }
    ])
  } finally {
    await telemetry.shutdown()
    otlp.close()
  }
})

test("OTLP inference measurements distinguish success, failure, interruption, and compaction without a request", async () => {
  const otlp = receiver()
  const telemetry = createTelemetry(resolveConfig({ endpoint: otlp.endpoint, protocol: "http/json" }, {}), "2.0.16")
  try {
    const c = telemetry.execution
    const session = { sessionID: "session-metrics" }
    const model = (id: string) => ({ id, providerID: "openai" })
    const primary = { ...session, assistantMessageID: "primary" }
    const aborted = { ...session, assistantMessageID: "aborted" }
    c.onEvent({ type: "session.execution.started", id: "root", created: 1000, data: session }, "project")
    c.onModelEvent({ type: "session.step.started", id: "start", created: 1100, data: { ...primary, model: model("ok") } })
    c.onModelEvent({
      type: "session.step.ended",
      id: "end",
      created: 1200,
      data: { ...primary, finish: "stop", tokens: { input: 9, output: 4, reasoning: 3, cache: { read: 2, write: 1 } } }
    })
    c.onCompactionEvent({ type: "session.compaction.started", id: "c1", created: 1300, data: { ...session, reason: "auto" } })
    c.onCompactionEvent({ type: "session.compaction.ended", id: "c2", created: 1400, data: { ...session, reason: "auto", model: model("compact") } })
    c.onCompactionEvent({ type: "session.compaction.started", id: "c3", created: 1500, data: { ...session, reason: "auto" } })
    c.onCompactionEvent({
      type: "session.compaction.failed",
      id: "c4",
      created: 1600,
      data: { ...session, reason: "auto", error: { type: "provider.timeout", message: "timeout" } }
    })
    c.onCompactionEvent({ type: "session.compaction.started", id: "c5", created: 1700, data: { ...session, reason: "manual" } })
    c.onCompactionEvent({
      type: "session.compaction.failed",
      id: "c6",
      created: 1800,
      data: { ...session, reason: "manual", error: { type: "compaction.unavailable", message: "no request" } }
    })
    c.onCompactionEvent({
      type: "session.compaction.failed",
      id: "c8",
      created: 1820,
      data: { ...session, reason: "manual", error: { type: "provider.no-route", message: "no request" } }
    })
    c.onCompactionEvent({ type: "session.compaction.started", id: "c7", created: 1810, data: { ...session, reason: "manual" } })
    c.onCompactionEvent({ type: "session.compaction.started", id: "c9", created: 1830, data: { ...session, reason: "manual" } })
    c.captureContext({ ...session, model: model("unsupported"), system: [], messages: [] }, "compaction")
    c.onCompactionEvent({
      type: "session.compaction.failed",
      id: "c10",
      created: 1840,
      data: { ...session, reason: "manual", error: { type: "provider.unsupported-operation", message: "no request" } }
    })
    c.onModelEvent({ type: "session.step.started", id: "start-aborted", created: 1900, data: { ...aborted, model: model("cancelled") } })
    c.onModelEvent({ type: "session.step.failed", id: "end-aborted", created: 2000, data: { ...aborted, error: { type: "aborted", message: "cancelled" } } })
    c.onEvent({ type: "session.execution.interrupted", id: "end-root", created: 2100, data: session }, "project")
    await telemetry.shutdown()

    const metric = (name: string) => otlp.metrics().find((entry) => entry.name === name)!
    const points = (name: string) => metric(name).histogram!.dataPoints.map((point) => ({ attributes: attributes(point.attributes), sum: point.sum }))
    for (const [direction, expected] of [
      ["input", 12],
      ["output", 7]
    ] as const) {
      const usage = points(`gen_ai.client.inference.operation.${direction}_tokens`)
      expect(usage).toHaveLength(4)
      expect(usage.find((point) => point.attributes["gen_ai.request.model"] === "ok")).toMatchObject({ sum: expected })
      expect(usage.find((point) => point.attributes["gen_ai.request.model"] === "ok")!.attributes).not.toHaveProperty("error.type")
      const failed = usage.find((point) => point.attributes["error.type"] === "provider.timeout")!
      expect(failed.sum).toBe(0)
      expect(failed.attributes).not.toHaveProperty("gen_ai.request.model")
    }
    expect(points("gen_ai.client.inference.duration")).toHaveLength(4)
    expect(points("gen_ai.invoke_agent.inference_calls")).toEqual([{ attributes: { "gen_ai.operation.name": "invoke_agent" }, sum: 4 }])
    for (const [name, total] of [
      ["input_tokens", 12],
      ["output_tokens", 7],
      ["cache_read.input_tokens", 2],
      ["cache_write.input_tokens", 1],
      ["reasoning.output_tokens", 3]
    ] as const) {
      const counter = metric(`gen_ai.client.inference.usage.${name}`).sum!.dataPoints
      expect(counter).toHaveLength(1)
      expect(Number(counter[0].asInt ?? counter[0].asDouble)).toBe(total)
      expect(attributes(counter[0].attributes)["gen_ai.token.modality"]).toBe(name === "reasoning.output_tokens" ? undefined : "unknown")
    }
    const cancelled = otlp.spans().find((span) => span.name === "chat cancelled")!
    expect(attributes(cancelled.attributes)).toMatchObject({ "gen_ai.response.finish_reasons": ["interrupted"], "error.type": "interrupted" })
    expect(otlp.logs().some((log) => log.eventName.endsWith(".exception") && log.spanId === cancelled.spanId)).toBe(false)
    expect(otlp.logs().filter((log) => log.eventName === "gen_ai.client.inference.operation.details")).toHaveLength(4)
  } finally {
    await telemetry.shutdown()
    otlp.close()
  }
})

for (const selection of ["logs-only", "disabled-option", "disabled-env"] as const) {
  test(`OTLP export honors ${selection}`, async () => {
    const otlp = receiver()
    const config = resolveConfig(
      selection === "logs-only"
        ? { logs: { endpoint: `${otlp.endpoint}/v1/logs`, protocol: "http/json" } }
        : { endpoint: otlp.endpoint, protocol: "http/json", ...(selection === "disabled-option" ? { logs: false } : {}) },
      selection === "disabled-env" ? { OTEL_LOGS_EXPORTER: "none" } : {}
    )
    const telemetry = createTelemetry(config, "2.0.16")
    try {
      const c = telemetry.execution
      const session = { sessionID: "session-signal" }
      const step = { ...session, assistantMessageID: "one" }
      c.onEvent({ type: "session.execution.started", id: "root", created: 1000, data: session }, "project")
      c.onModelEvent({
        type: "session.step.started",
        id: "start",
        created: 1100,
        data: { ...step, model: { id: "model", providerID: "openai" } }
      })
      c.onModelEvent({ type: "session.step.ended", id: "step-end", created: 1200, data: step })
      c.onEvent({ type: "session.execution.succeeded", id: "end", created: 1300, data: session }, "project")
      await telemetry.shutdown()

      if (selection === "logs-only") {
        expect(otlp.spans()).toHaveLength(0)
        expect(otlp.metrics()).toHaveLength(0)
        expect(otlp.logs().map((entry) => entry.eventName)).toEqual(["gen_ai.client.inference.operation.details"])
      } else {
        expect(otlp.spans()).toHaveLength(2)
        expect(otlp.metrics().some((entry) => entry.name === "gen_ai.client.inference.duration")).toBe(true)
        expect(otlp.logs()).toHaveLength(0)
      }
    } finally {
      await telemetry.shutdown()
      otlp.close()
    }
  })
}
