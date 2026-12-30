import { expect, test } from "bun:test"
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
type WireExport = {
  resourceSpans?: { scopeSpans: { spans: WireSpan[] }[] }[]
  resourceLogs?: { scopeLogs: { logRecords: WireLog[] }[] }[]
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
    execution.onModelEvent({ type: "session.step.started", id: "start", created: 1100, data: { ...step, model } })
    execution.captureContext(
      {
        ...session,
        model,
        system: [{ type: "text", text: "instructions" }, { type: "text" }],
        messages: [{ role: "user", content: [{ type: "text", text: "query" }, { type: "text" }] }],
        tools: { read: { input: { type: "object" } }, malformed: { input: { type: 42 } } }
      },
      "primary"
    )
    execution.toolBefore({ ...session, id: "tool", tool: "read", input: '{"path":"test","password":"hidden"}' })
    execution.toolAfter({ ...session, id: "tool", tool: "read", result: { content: ["example", 5] } })
    execution.onTextEnded({ type: "session.text.ended", data: { ...step, ordinal: 0, text: "answer" } })
    execution.onModelEvent({ type: "session.step.ended", id: "end", created: 1200, data: { ...step, finish: "stop" } })
    execution.onEvent({ type: "session.execution.succeeded", id: "root-end", created: 1300, data: session }, "project")
    await telemetry.traces?.forceFlush()

    const inference = attributes(otlp.spans().find((span) => span.name === "chat mistral-test")!.attributes)
    const tool = attributes(otlp.spans().find((span) => span.name === "execute_tool read")!.attributes)
    expect(inference["gen_ai.provider.name"]).toBe("mistral")
    expect(inference["gen_ai.input.messages"]).toEqual([{ role: "user", parts: [{ type: "text", content: "query" }] }])
    expect(inference["gen_ai.tool.definitions"]).toEqual([
      { type: "function", name: "read", parameters: { type: "object" } },
      { type: "function", name: "malformed" }
    ])
    expect(tool["gen_ai.tool.call.arguments"]).toEqual({ path: "test", password: "[redacted]" })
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
