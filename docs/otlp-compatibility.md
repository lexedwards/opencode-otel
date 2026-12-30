# OTLP exporter compatibility

**Evidence:** Bun 1.4.5, OpenTelemetry exporters 0.303.0. Tests construct and shut down all nine signal/transport combinations and verify structured content and events on an HTTP/JSON loopback receiver. A separate loopback check received all three signals over HTTP/protobuf and cleartext gRPC. These checks do not test TLS, a Collector, a live provider, or launched OpenCode.

| Transport | Package suffix | Endpoint | Security/headers |
| --- | --- | --- | --- |
| HTTP/protobuf | `otlp-proto` | Full signal URL, or generic URL with appended signal path | HTTP headers; Node agent `ca`, `cert`, `key` options. |
| HTTP/JSON | `otlp-http` | Same HTTP rules | Same HTTP rules. |
| gRPC (experimental on Bun) | `otlp-grpc` | Host:port or `http(s)://host:port`, no path | gRPC Metadata and channel credentials (`createSsl` / `createInsecure`). |

All use explicit normalized endpoints, `timeoutMillis`, and `none`/`gzip` compression. A signal without an endpoint is never constructed: the exporter SDK's implicit localhost default is **not** a plugin default. Signal endpoints are used as-is; generic HTTP endpoints add `/v1/traces`, `/v1/metrics`, or `/v1/logs`. Invalid gRPC paths and incomplete certificate/key pairs are rejected.

Per-field precedence: signal plugin option → generic plugin option → signal OTLP environment → generic OTLP environment → default. Standard OTLP header variables merge case-insensitively; specific keys win. Plugin secret references use `{env:NAME}` for PEM contents or header values; standard certificate variables use PEM file paths. Resolved secrets are separate from printable configuration.

HTTP exporters use Node `http`/`https` agent options; `@grpc/grpc-js` targets Node.js. gRPC remains experimental under Bun. See [operator settings](operator-reference.md), [HTTP receiver](http-collector.md), and [experimental gRPC receiver](grpc-collector.md).
