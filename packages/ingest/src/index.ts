/**
 * Ingest track (packages/ingest/README.md): the Compose stack (collector, RustFS, Postgres),
 * collector routing, bucket lifecycle and sweeper, `doctor`, and agent setup for the CLI.
 */
export { createIngestModule, parsePrometheus, PROBE, type IngestOptions } from "./module.ts";
export { renderCollectorConfig, collectorConfigObject, usesLocalStore, collectorStoreEndpoint, CONTAINER } from "./collector.ts";
export { renderCompose, renderElasticMqConfig, composeObject, usesLocalQueue, DEFAULT_PROJECT, SERVICES, VOLUMES } from "./compose.ts";
export { routingSteps, renderOttl, evaluateRouting, type Step } from "./routing.ts";
export { lifecycleRules, lifecycleMatches, expiredKeys, keyArea, keyDay, retentionPreview, sweep, agentPurgePlan, purgeAgent } from "./retention.ts";
export {
  agentsSetup,
  checkClaude,
  checkCodex,
  claudeEnv,
  codexOtel,
  mcpUrl,
  mergeClaudeSettings,
  mergeClaudeJson,
  mergeCodexConfig,
  AGENT_FILES,
  CLAUDE_CONFLICTING_ENV,
  MCP_SERVER_NAME,
  type AgentsSetupOptions,
  type AgentsSetupResult,
  type FileChange,
} from "./agents.ts";
export { shellInit, hookInstalled, rcLine, RC_FILES, type Shell } from "./shell.ts";
export {
  renderLaunchAgent,
  installLaunchAgent,
  launchAgentPath,
  isLaunchAgentProcess,
  LAUNCH_AGENT_LABEL,
  DAEMON_ENTRY,
  type LaunchAgentOptions,
  type InstallLaunchAgentOptions,
  type InstallLaunchAgentResult,
} from "./launchagent.ts";
export { colimaLoginState, colimaLoginAction, ensureColimaAtLogin, COLIMA_LOGIN_COMMAND, type ColimaLogin, type ColimaLoginResult } from "./login.ts";
export { Compose, execFileRunner, isPortFree, parseComposePs, DEFAULT_COMPOSE_PROJECT_ENV, type Exec, type ExecResult } from "./docker.ts";
export { otlpLogs, postOtlp, readObjectText, type TestLog } from "./otlp-client.ts";
