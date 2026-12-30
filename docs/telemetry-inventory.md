# v1 telemetry inventory

Private trace, metric, and logger providers. Inference details and inference, agent, and tool exception events use the corresponding trace and span IDs when available. Metrics contain no captured content, conversation IDs, paths, commands, or permission resources.

| Trace operation | Shape | Attributes/events |
| --- | --- | --- |
| Agent execution | `invoke_agent` INTERNAL root, with agent name when available | Conversation ID, opaque project/workspace attributes, and bounded outcome/error type. Permission asks/replies are root span events. |
| Tool execution | `execute_tool <tool name>` INTERNAL child | Conversation ID, tool name, matching model call ID when observed, and bounded outcome/error type. |
| Primary model | `chat <model>` CLIENT child | Provider/model, usage and retry; independently opted-in input/output/instructions/tool definitions and errors. |
| Compaction | `chat` CLIENT child when execution active; standalone root otherwise | Same model metrics; only completed summary may be captured. |
| Child/fork execution | new `invoke_agent` root | Link to active parent context when known; distinct trace ID. |

| Metric | Unit | Purpose |
| --- | --- | --- |
| `gen_ai.invoke_agent.duration` | s | Agent execution latency. |
| `gen_ai.execute_tool.duration` | s | Tool latency. |
| `gen_ai.invoke_agent.tool_calls` | {tool_call} | Tool calls per execution. |
| `gen_ai.client.inference.duration` | s | Model/compaction operation latency. |
| `gen_ai.client.inference.operation.input_tokens` / `.output_tokens` | {token} | Token distributions per inference operation. |
| `gen_ai.client.inference.usage.*` | {token} | Counters for known positive usage. |
| `gen_ai.invoke_agent.inference_calls` | {inference_call} | Logical inference calls per execution. |
| `opencode.gen_ai.cost` | USD | Provider-reported cost. |
| `opencode.gen_ai.retry.count` | {retry} | Scheduled retries. |
| `opencode.permission.request.count` | {request} | Permission demand. |
| `opencode.permission.reply.count` | {reply} | Once/always/reject decisions. |
| `opencode.permission.wait.duration` | s | Nonnegative request-to-reply wait. |

- No model telemetry for title generation or transient `session.generate`.
- No chunk timing metrics: text deltas do not reliably map to provider chunks.
- Unknown provider IDs can add cardinality; normalize them with `providerNames`.

See [model conventions](model-telemetry.md), [permission policy](permission-telemetry.md), and [content capture](content-capture.md).
