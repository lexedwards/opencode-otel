---
name: Standalone GenAI semantic conventions
status: accepted
---
# Standalone GenAI semantic conventions

## Context

The first standalone GenAI release changes inference metric names, units, and required attributes. OpenCode exposes the provider response end for primary steps, but does not expose a reliable first provider chunk at that boundary.

## Decision

Pin the plugin's telemetry vocabulary and schema checks to [GenAI v0.1.0]. Export the new inference metrics without duplicating measurements under the old names. Keep the `chat` classification for observed model operations and omit chunk latency metrics that the available events cannot measure.

## Consequences

- Operators must migrate dashboards and alerts that use the old metrics.
- The pin is documented and tested against the tagged registry. The development manifest URI does not resolve to a published schema, so instrumentation scopes do not advertise it as a telemetry schema URL.

[GenAI v0.1.0]: https://github.com/open-telemetry/semantic-conventions-genai/releases/tag/v0.1.0
