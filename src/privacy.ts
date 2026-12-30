import Ajv from "ajv"

export type CaptureCategory =
  | "inputMessages"
  | "outputMessages"
  | "systemInstructions"
  | "toolDefinitions"
  | "toolArguments"
  | "toolResults"
  | "errorMessages"
  | "stackTraces"
export type CaptureOptions = Record<CaptureCategory, boolean> & { redactKeys: string[]; redactPatterns: string[] }
export type ChatMessage = { role: "system" | "user" | "assistant" | "tool"; parts: Record<string, unknown>[] }
export type Bounded = { value: unknown[]; omittedMessages: number; omittedBytes: number }

const encoder = new TextEncoder()
const credential =
  /^(?:authorization|proxy-authorization|password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential|cookie|set-cookie)$/i
const MAX_TEXT = 4096
const MAX_ATTRIBUTE = 32768
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length

export class PrivacyPipeline {
  private readonly keys: Set<string>
  private readonly patterns: RegExp[]
  private schemaValidator?: Ajv
  constructor(readonly options: CaptureOptions) {
    this.keys = new Set(options.redactKeys.map((key) => key.toLowerCase()))
    this.patterns = options.redactPatterns.map((pattern) => new RegExp(pattern, "gu"))
  }

  text(value: string): string {
    const credentialsRemoved = value
      .replace(/\b(authorization|proxy-authorization)["']?[ \t]*[:=][^\r\n]*/gi, "$1=[redacted]")
      .replace(
        /\b(password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|credential|cookie)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        "$1=[redacted]"
      )
      .replace(/\bdata:[^\s,]*,[^\s"'<>]+/gi, "[binary omitted]")
    const redacted = this.patterns.reduce((current, pattern) => current.replace(pattern, "[redacted]"), credentialsRemoved)
    if (encoder.encode(redacted).length <= MAX_TEXT) return redacted
    const suffix = "[truncated]"
    let size = encoder.encode(suffix).length
    let result = ""
    for (const char of redacted) {
      const bytes = encoder.encode(char).length
      if (size + bytes > MAX_TEXT) break
      result += char
      size += bytes
    }
    return result + suffix
  }

  value(input: unknown, toolPayload = false, depth = 0, seen = new WeakSet<object>()): unknown {
    if (depth >= 12) return "[omitted]"
    if (typeof input === "string") {
      if (/^[\u0000-\u0020]*d[\t\r\n]*a[\t\r\n]*t[\t\r\n]*a[\t\r\n]*:/i.test(input)) return "[binary omitted]"
      return toolPayload ? this.toolText(input, depth, seen) : this.text(input)
    }
    if (typeof input === "number") return Number.isFinite(input) ? input : null
    if (typeof input === "boolean" || input === null) return input
    if (!input || typeof input !== "object" || seen.has(input)) return "[omitted]"
    if (input instanceof Uint8Array || input instanceof ArrayBuffer || input instanceof Blob) return "[binary omitted]"
    if (!Array.isArray(input) && ["bytes", "base64", "blob"].includes(String((input as Record<string, unknown>).type))) return "[binary omitted]"
    seen.add(input)
    const result = Array.isArray(input)
      ? input.slice(0, 256).map((item) => this.value(item, toolPayload, depth + 1, seen))
      : Object.fromEntries(
          Object.entries(input)
            .slice(0, 256)
            .filter(([key]) => key !== "__proto__" && key !== "constructor")
            .map(([key, value]) => [
              key,
              credential.test(key) || this.keys.has(key.toLowerCase())
                ? "[redacted]"
                : /^(?:data|bytes|base64|blob)$/i.test(key)
                  ? "[binary omitted]"
                  : this.value(value, toolPayload, depth + 1, seen)
            ])
        )
    seen.delete(input)
    return result
  }

  private toolText(input: string, depth: number, seen: WeakSet<object>): string {
    const prefix = input.trimStart()[0]
    if (prefix !== "{" && prefix !== "[") return this.text(input)
    if (input.length > MAX_ATTRIBUTE) return "[omitted: oversized structured text]"
    try {
      // OpenCode also sends a JSON serialization of structured tool output as text content.
      const sanitized = JSON.stringify(this.value(JSON.parse(input), true, depth + 1, seen))
      return encoder.encode(sanitized).length <= MAX_TEXT ? sanitized : "[omitted: oversized structured text]"
    } catch {
      return "[omitted: invalid structured text]"
    }
  }

  private part(part: unknown, includeToolPayloads: boolean): Record<string, unknown> | undefined {
    if (!part || typeof part !== "object") return undefined
    const source = part as Record<string, unknown>
    if (source.type === "text" && typeof source.text === "string") return { type: "text", content: this.text(source.text) }
    if (source.type === "media" && source.media && typeof source.media === "object") {
      const media = source.media as Record<string, unknown>
      const ref = media.source && typeof media.source === "object" ? (media.source as Record<string, unknown>) : media
      const mime = typeof ref.mediaType === "string" ? this.text(ref.mediaType) : undefined
      const modality = mime?.startsWith("image/") ? "image" : mime?.startsWith("audio/") ? "audio" : mime?.startsWith("video/") ? "video" : "document"
      if (ref.type === "url" && typeof ref.url === "string") {
        try {
          const url = new URL(ref.url)
          if (url.protocol === "data:") return undefined
          url.username = ""
          url.password = ""
          url.search = ""
          url.hash = ""
          return { type: "uri", modality, ...(mime ? { mime_type: mime } : {}), uri: this.text(url.toString()) }
        } catch {
          return undefined
        }
      }
      if (ref.type === "ref" && typeof ref.id === "string") return { type: "file", modality, ...(mime ? { mime_type: mime } : {}), file_id: this.text(ref.id) }
      return undefined // inline bytes, base64, and data URLs never enter telemetry
    }
    if (source.type === "tool-call" && typeof source.name === "string")
      return {
        type: "tool_call",
        name: this.text(source.name),
        ...(typeof source.id === "string" ? { id: this.text(source.id) } : {}),
        ...(includeToolPayloads && this.options.toolArguments && source.input !== undefined ? { arguments: this.value(source.input, true) } : {})
      }
    if (source.type === "tool-result" && includeToolPayloads && this.options.toolResults && source.result !== undefined) {
      const result = source.result
      if (
        result &&
        typeof result === "object" &&
        ((result as { type?: unknown }).type === "error" || Object.hasOwn(result, "error") || result instanceof Error)
      )
        return undefined
      return { type: "tool_call_response", ...(typeof source.id === "string" ? { id: this.text(source.id) } : {}), response: this.value(result, true) }
    }
    return undefined
  }

  messages(input: unknown, includeToolPayloads = true): ChatMessage[] {
    if (!Array.isArray(input)) return []
    return input.slice(-1024).flatMap((message): ChatMessage[] => {
      if (!message || typeof message !== "object") return []
      const item = message as Record<string, unknown>
      const kind = item.role
      if (kind !== "user" && kind !== "assistant" && kind !== "tool" && kind !== "system") return []
      const parts: Record<string, unknown>[] = (Array.isArray(item.content) ? item.content : Array.isArray(item.parts) ? item.parts : [])
        .slice(0, 256)
        .flatMap((part) => {
          const converted = this.part(part, includeToolPayloads)
          return converted ? [converted] : []
        })
      return parts.length ? [{ role: kind, parts }] : []
    })
  }

  instructions(input: unknown): Record<string, unknown>[] {
    return (Array.isArray(input) ? input : []).slice(0, 256).flatMap((part) => {
      const converted = this.part(part, false)
      return converted?.type === "text" ? [converted] : []
    })
  }

  exception(error: unknown): { message?: string; stack?: string } {
    if (!error || typeof error !== "object") return {}
    try {
      const source = error as { message?: unknown; stack?: unknown }
      const message = typeof source.message === "string" ? source.message : undefined
      let stack = this.options.stackTraces && typeof source.stack === "string" ? source.stack : undefined
      if (stack && !this.options.errorMessages) {
        stack = stack.replaceAll("\r\n", "\n")
        if (message) stack = stack.replaceAll(message.replaceAll("\r\n", "\n"), "")
        stack = stack
          .split("\n")
          .filter((line) => /^\s+at\s/.test(line))
          .join("\n")
      }
      return { message: message && this.options.errorMessages ? this.text(message) : undefined, stack: stack ? this.text(stack) : undefined }
    } catch {
      return {}
    }
  }

  definitions(input: unknown): unknown[] {
    if (!input || typeof input !== "object" || Array.isArray(input)) return []
    this.schemaValidator ??= new Ajv({ strict: false, validateFormats: false })
    const validDraft7 = this.schemaValidator.getSchema("http://json-schema.org/draft-07/schema#")!
    return Object.entries(input)
      .slice(0, 256)
      .map(([name, value]) => {
        const definition = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
        const parameters = this.value(definition.input)
        return {
          type: "function",
          name: this.text(name),
          ...(typeof definition.description === "string" ? { description: this.text(definition.description) } : {}),
          ...(validDraft7(parameters) ? { parameters } : {})
        }
      })
  }

  bound(items: unknown[], removeOldest = false): Bounded {
    const remaining = [...items]
    let omittedMessages = 0
    let omittedBytes = 0
    while (byteLength(remaining) > MAX_ATTRIBUTE && remaining.length) {
      const removed = removeOldest ? remaining.shift() : remaining.pop()
      omittedMessages++
      omittedBytes += byteLength(removed)
    }
    return { value: remaining, omittedMessages, omittedBytes }
  }

  boundObject(input: unknown): Record<string, unknown> | undefined {
    try {
      const safe = this.value(typeof input === "string" ? JSON.parse(input) : input, true)
      if (!safe || typeof safe !== "object" || Array.isArray(safe)) return undefined
      const dropLast = (value: unknown): boolean => {
        if (Array.isArray(value)) {
          if (!value.length) return false
          if (!dropLast(value.at(-1))) value.pop()
          return true
        }
        if (value && typeof value === "object") {
          const object = value as Record<string, unknown>
          const key = Object.keys(object).at(-1)
          if (key === undefined) return false
          if (!dropLast(object[key])) delete object[key]
          return true
        }
        return false
      }
      let size = byteLength(safe)
      while (size > MAX_ATTRIBUTE && dropLast(safe)) size = byteLength(safe)
      return safe as Record<string, unknown>
    } catch {
      return undefined
    }
  }
}
