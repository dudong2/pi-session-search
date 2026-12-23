export const KIB = 1024;
export const MIB = KIB * KIB;

export const APP_NAME = "pi-session-search";

export const ENV = {
  stateDirectory: "PI_SESSION_SEARCH_STATE_DIR",
  xdgStateHome: "XDG_STATE_HOME",
  mcpUrl: "PI_SESSION_SEARCH_MCP_URL",
} as const;

export const PREVIOUS = {
  appName: "session-search",
  stateDirectoryEnv: "SESSION_SEARCH_STATE_DIR",
  mcpUrlEnv: "SESSION_SEARCH_MCP_URL",
  packageName: "@dudong2/session-search",
  repository: "github.com/dudong2/session-search",
  launchAgent: "com.github.dudong2.session-search",
  marker: ".session-search.json",
  receipt: "[session-search output]",
} as const;

export const MCP = {
  host: "127.0.0.1",
  port: 7339,
  maxPort: 65535,
  path: "/mcp",
  protocolVersion: "2025-11-25",
  serverVersion: "0.0.2",
  requestTimeoutMs: 10_000,
  // JSON escaping can use up to six bytes per byte of searchable text.
  maxBodyBytes: 224 * MIB,
  tools: {
    query: "session_query",
    ingest: "session_ingest",
    saveOutput: "session_save_output",
    archiveOutputs: "session_archive_tool_results",
    hasToolTimeline: "session_has_tool_timeline",
    projects: "session_projects",
    allocateScope: "session_allocate_scope",
  },
} as const;

export const INSTALL = {
  packageName: `@dudong2/${APP_NAME}`,
  repository: `github.com/dudong2/${APP_NAME}`,
  launchAgent: `com.github.dudong2.${APP_NAME}`,
  piAgentEnv: "PI_CODING_AGENT_DIR",
  startupTimeoutMs: 10_000,
  probeIntervalMs: 100,
} as const;

export const QUERY = {
  modes: ["search", "around", "output"],
  maxTextLength: 300,
  defaultHits: 8,
  maxHits: 20,
  defaultContext: 2,
  maxContext: 6,
  maxAdditionalProjects: 20,
  maxTokens: 40,
  excerptLength: 480,
  excerptLead: 100,
  maxContextTextLength: 3500,
  projectsCommand: `${APP_NAME}-projects`,
} as const;

export const TOOL_OUTPUT = {
  receipt: `[${APP_NAME} output]`,
  piContextReceipt: "[context-sidecar]",
  captureBytes: 24 * KIB,
  captureLines: 300,
  previewCharacters: 768,
  maxBytes: MIB,
  writeTimeoutMs: 1500,
  archiveBatchEntries: 128,
  archiveBatchBytes: 4 * MIB,
} as const;

export const TRANSCRIPT = {
  maxLogBytes: 512 * MIB,
  maxRecordBytes: 16 * MIB,
  maxHeaderBytes: 64 * KIB,
  maxEntries: 500_000,
  readChunkBytes: 64 * KIB,
} as const;

export const TOOL_TIMELINE = {
  inlineBytes: 4 * KIB,
  inlineLines: 60,
  previewBytes: 512,
  sessionBytes: 256 * KIB,
  maxEvents: TRANSCRIPT.maxEntries,
  queryEntries: 64,
  queryEvents: 40,
  queryBytes: 12 * KIB,
} as const;

export const SNAPSHOT = {
  version: 2,
  timelineVersion: 3,
  maxTextBytes: 32 * MIB,
  maxMessages: 50_000,
} as const;

export const MAX_IDENTIFIER_LENGTH = 160;
export const MAX_CWD_LENGTH = 4096;
export const MAX_STDIN_BYTES = 32 * MIB;

export const PROJECT = {
  marker: `.${APP_NAME}.json`,
  maxMarkerBytes: 4 * KIB,
  legacyMarker: ".pi-memory-scope.json",
  maxLegacyMarkerBytes: 16 * KIB,
  maxKeyLength: 64,
  maxScopeHintLength: 255,
  defaultKey: "project",
  defaultScope: "checkout",
  maxMappingBytes: MIB,
  maxMappings: 4096,
} as const;

export const STORAGE = {
  endpointSettings: "mcp.json",
  scopeCatalog: "scopes.sqlite",
  legacyCatalog: "projects.sqlite",
  sessionsDatabase: "sessions.sqlite",
  projectsDirectory: "projects",
  scopesDirectory: "scopes",
  busyTimeoutMs: 500,
  nonOwnerModeMask: 0o077,
  fileMode: 0o600,
  directoryMode: 0o700,
} as const;
