# Model telemetry

## Spans

| Operation | Span | Parent | Captured content |
| --- | --- | --- | --- |
| Primary model step | `chat <model-id>` CLIENT | `invoke_agent` | Absent unless [opted in](content-capture.md). |
| Active compaction | `chat` CLIENT | `invoke_agent` | Only completed summary, if output capture enabled. |
| Manual compaction | `chat` CLIENT | Separate trace | Same summary rule. |
| Title / transient `session.generate` | None | — | None. |

Observed model operations use `gen_ai.operation.name=chat`. Spans carry the OpenCode session ID as `gen_ai.conversation.id`. The request model is also a dimension on standard inference metrics when known. Raw provider state is not captured. See [the convention pin](adrs/007-standalone-genai-conventions.md).

## Metrics

- `gen_ai.client.inference.duration`: primary dispatch through provider stream end, falling back to the terminal event if the stream boundary is missing. Compaction uses the observed operation's start and terminal events, and omits lifecycle attempts that end before inference begins.
- `gen_ai.client.inference.operation.input_tokens` and `.output_tokens`: per-operation histograms. Input includes cache reads and writes. Output includes reasoning tokens. Missing usage records zero in the histograms, and failures carry `error.type`.
- `gen_ai.client.inference.usage.*`: counters of known positive usage. Cache and reasoning counters are subsets of total input and output. OpenCode does not provide per-modality counts here, so counters that require a modality use `unknown`.
- `gen_ai.invoke_agent.inference_calls`: observed logical calls per execution, including failures. Retries do not add calls.
- `opencode.gen_ai.cost` and `opencode.gen_ai.retry.count`: reported USD cost and scheduled retries, respectively.

Chunk latency metrics are omitted. OpenCode's `session.step.streamed` marks the end of the provider response, and text deltas do not identify provider chunk boundaries. Unknown usage stays absent on spans and usage counters.

The standard inference metrics use operation, mapped provider, and request model; error and modality dimensions apply to the instruments described above. Custom metrics keep their existing operation and provider dimensions. Use `providerNames` to normalize custom provider IDs.

## Migrate dashboards and consumers

| Previous telemetry | v0.1.0 telemetry |
| --- | --- |
| `gen_ai.client.operation.duration` for model calls | `gen_ai.client.inference.duration` |
| `gen_ai.client.operation.time_to_first_chunk` | Remove the query; no equivalent measurement is emitted. |
| `gen_ai.client.token.usage` split by `gen_ai.token.type` | Use `gen_ai.client.inference.operation.input_tokens` and `.output_tokens` for distributions, or `gen_ai.client.inference.usage.input_tokens` and `.output_tokens` for totals. |
| `{call}` for agent call histograms | `{inference_call}` or `{tool_call}` as appropriate. |
| `gen_ai.provider.name=mistral_ai` | `gen_ai.provider.name=mistral` |
| `finish_reason` inside captured output messages | `gen_ai.response.finish_reasons`, independent of content capture. |
| JSON strings on captured content attributes | Native OTLP arrays or maps. |

Tool duration now includes `gen_ai.tool.name` and may include `gen_ai.agent.name`. If existing queries combine all tools, aggregate over those dimensions. Apply the same approach to `gen_ai.request.model` if a query combines all models.
