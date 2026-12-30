---
name: Structured GenAI content and event routing
status: accepted
---
# Structured GenAI content and event routing

## Context

GenAI v0.1.0 requires structured values for captured content on spans and events. A collector receiving JSON strings cannot validate them as GenAI arrays or maps. The previous tracing SDK rejected nested span attributes.

## Decision

Use a private OpenTelemetry SDK that supports structured attributes and emit GenAI log events through its private logger provider. Preserve explicit opt-in and redaction before routing content to spans or events. Keep compaction capture limited to the completed summary and available request context, without the partial input transcript.

## Consequences

- A generic OTLP endpoint receives the log signal as well as traces and metrics. Operators may disable logs or configure a separate endpoint.
- Consumers can validate content directly against the pinned schemas. Consumers that parse JSON from span attribute strings must use the exported arrays and maps.
