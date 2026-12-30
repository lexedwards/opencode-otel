# Content capture

**Default:** metadata only. Prompts, responses, tool payloads, exception messages, and stacks require opt-in. Content is never a metric dimension.

## Select categories

Set `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` to `SPAN_ONLY`, `EVENT_ONLY`, or `SPAN_AND_EVENT` to enable content on those signals. The value is case-insensitive. `NO_CONTENT` and invalid values disable message and tool payload capture. `EVENT_ONLY` needs an enabled logs endpoint.

| Plugin option under `capture` | Supported destination |
| --- | --- |
| `inputMessages`, `outputMessages`, `systemInstructions` | Inference span or `gen_ai.client.inference.operation.details` event. |
| `toolArguments`, `toolResults` | Matching `execute_tool` span or opted-in input history on an inference span. Inference details events omit tool arguments and results. |
| `toolDefinitions` | Inference span or inference details event. Opt in separately; the standard switch does not enable this category. |
| `errorMessages`, `stackTraces` | Failing spans unless `EVENT_ONLY` is set. Correlated exception events receive details only in `EVENT_ONLY` or `SPAN_AND_EVENT`. Stack-only capture omits error messages. Opt in to each category separately. |

With no standard switch set, granular options enable capture on spans. For example, `"capture": { "inputMessages": true, "toolArguments": true }` enables only those two categories. The legacy `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true` still enables messages, instructions, and tool definitions on spans unless the standard switch is set. Invalid granular options disable capture with a content-free diagnostic.

## Bound and redact

1. Built-in credential-like property names (`authorization`, `password`, `secret`, `token`, `apiKey`, `accessKey`, `privateKey`, `clientSecret`, `credential`, cookies) are redacted, including nested objects and assignment-like text.
2. Add case-insensitive property names in `capture.redactKeys` and text regexes in `capture.redactPatterns`. These rules cannot find every secret; configure them for your data.
3. Redaction runs **before** measuring. Each text part is at most **4 KiB UTF-8**, with `[truncated]` when shortened; each serialized attribute is at most **32 KiB**.
4. Oversized input drops oldest complete messages first. Spans record `opencode.gen_ai.input.messages.omitted_messages` and `.omitted_bytes`. Other lists trim from the end; oversized tool objects drop trailing entries. Unsupported nested values use placeholders. Non-object tool payloads are omitted if they cannot be decoded as objects.

Inline image, audio, video, file bytes, base64 and data URLs are omitted. External URI/file references may include modality and MIME type. The exporter sends native OTLP arrays and maps. Tests validate these values against the GenAI v0.1.0 schemas.

## Source limitations

- Structured tool output is redacted even when OpenCode also supplies it as JSON text. Invalid or oversized JSON-like tool text is omitted. Failed tool result parts are omitted from input history; use the separate exception controls for diagnostic details.
- Primary input: OpenCode context hook. Assistant output: completed text events for the active model. Missing or unmatched events are omitted.
- Compaction: only the **completed summary** may be captured as output; no partial input transcript or text deltas.
- Title and transient generate requests have no model spans or captured content.
