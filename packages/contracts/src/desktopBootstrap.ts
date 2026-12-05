import * as Schema from "effect/Schema";

import { PortSchema, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const DesktopBackendBootstrap = Schema.Struct({
  mode: Schema.Literal("desktop"),
  noBrowser: Schema.Boolean,
  port: PortSchema,
  // Omitted when the desktop launches the backend inside WSL, since the
  // Windows-side baseDir maps to /mnt/c/... and the Linux side should use its
  // own home directory instead.
  t3Home: Schema.optional(Schema.String),
  // Isolated Dev/test profiles must not reuse an environment identity copied
  // from the primary app's userdata directory.
  environmentIdPath: Schema.optional(Schema.String),
  installIdentity: Schema.optional(
    Schema.Struct({ bundleId: TrimmedNonEmptyString, dataRoot: TrimmedNonEmptyString }),
  ),
  host: Schema.String,
  desktopBootstrapToken: Schema.String,
  otlpTracesUrl: Schema.optional(Schema.String),
  otlpMetricsUrl: Schema.optional(Schema.String),
  desktopTelemetryFd: Schema.optionalKey(PositiveInt),
  desktopTelemetryControlFd: Schema.optionalKey(PositiveInt),
  resourceMonitorPath: Schema.optionalKey(TrimmedNonEmptyString),
  // The bundled agent browser folder (`<resources>/agent-browser`) in packaged builds.
  agentBrowserDir: Schema.optionalKey(TrimmedNonEmptyString),
  agentDesktopDir: Schema.optionalKey(TrimmedNonEmptyString),
  // Main-process custody capability. Only inherited by the backend, never
  // exposed to the renderer, agent environment, settings or MCP responses.
  actasCustody: Schema.optionalKey(Schema.Struct({
    url: Schema.String,
    vaultUrl: Schema.optionalKey(Schema.String),
    token: Schema.String,
  })),
});

export type DesktopBackendBootstrap = typeof DesktopBackendBootstrap.Type;
