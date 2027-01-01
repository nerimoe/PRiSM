/**
 * Unified edge-node protocol definitions and wire-format adapters.
 *
 * Every edge node (`hinata_io`, `launcher`, `iot`) follows the same server-
 * driven lifecycle: the node only stores how to connect (`url` + `token`),
 * announces passive runtime metadata on connect (`hello`), sends periodic
 * heartbeats, receives pushed runtime configuration, and answers RPC commands.
 *
 * All of them speak JSON-RPC 2.0 (`node.hello`, `node.heartbeat`,
 * `node.setConfig`, `line.keep`, and typed command methods). A HINATA IO that
 * predates this speaks an action/JSON-RPC hybrid of its own; it is told apart
 * before anything is said, by `NODE_PROTOCOL_HEADER` on the request that opens
 * the connection, and one connection never mixes the two.
 */
import { z } from "zod";
import type { Delivery } from "@prism/gateway";
import { parseLineHeard, type ClientLines } from "../gateway/line-wire.js";
import {
  isRecord,
  parseCabinetEvent,
  parseClientHello,
  parseHaStates,
  parseHeartbeat,
  parseIoEvent,
  parseReadersEvent,
  type CabinetSnapshot,
  type ClientHello,
  type HaReport,
  type IoEvent,
  type IoHeartbeat,
  type IoReader,
  type RelayMessage,
} from "./aimeio-relay.js";

export type HaHealth = IoHeartbeat["ha"][number];

export const nodeKinds = ["hinata_io", "launcher", "iot", "agent"] as const;
export type NodeKind = (typeof nodeKinds)[number];

export const nodeKindSchema = z.enum(nodeKinds);

/**
 * Said by a client as it connects, and answered by a platform that knows it:
 * from then on everything on the connection is the node protocol. A HINATA IO
 * and a shop bot have to say it, because older ones speak dialects of their own.
 */
export const NODE_PROTOCOL_HEADER = "x-prism-node-protocol";
export const NODE_PROTOCOL = "1";

export const asksForNodeProtocol = (request: Request): boolean => request.headers.get(NODE_PROTOCOL_HEADER)?.trim() === NODE_PROTOCOL;

/** What a connection is written in: the node protocol, or an older HINATA IO's own dialect. */
export type NodeWire = "rpc" | "action";

/** One JSON-RPC 2.0 message. */
export const rpcFrame = (message: Record<string, unknown>): string => JSON.stringify({ jsonrpc: "2.0", ...message });

// ---------------------------------------------------------------------------
// Node-own stored configuration (`shop_nodes.config_json`)
// ---------------------------------------------------------------------------

export const hinataNodeConfigSchema = z.object({
  haWatch: z.boolean().default(true),
});
export type HinataNodeConfig = z.infer<typeof hinataNodeConfigSchema>;

export const launcherNodeConfigSchema = z.object({
  haWatch: z.boolean().default(false),
});
export type LauncherNodeConfig = z.infer<typeof launcherNodeConfigSchema>;

/** PRiSM Agent (LocalSystem service). What it needs comes from the machine's `host` capability. */
export const agentNodeConfigSchema = z.object({});
export type AgentNodeConfig = z.infer<typeof agentNodeConfigSchema>;

export const iotBleConfigSchema = z.object({
  enabled: z.boolean().default(true),
  /** Shop-unique beacon id (1..65535), auto-allocated by the server when enabled. */
  beaconId: z.number().int().min(1).max(65535).nullable().default(null),
  /** Calibrated RSSI at 1 m (dBm) advertised in the BLE packet. */
  txPower: z.number().int().min(-100).max(20).default(-59),
});
export type IotBleConfig = z.infer<typeof iotBleConfigSchema>;

export const iotNodeConfigSchema = z.object({
  haWatch: z.boolean().default(true),
  ble: iotBleConfigSchema.default({ enabled: true, beaconId: null, txPower: -59 }),
});
export type IotNodeConfig = z.infer<typeof iotNodeConfigSchema>;

export type NodeConfigByKind = {
  hinata_io: HinataNodeConfig;
  launcher: LauncherNodeConfig;
  iot: IotNodeConfig;
  agent: AgentNodeConfig;
};

export type NodeConfig = NodeConfigByKind[NodeKind];

export function parseNodeConfig<K extends NodeKind>(kind: K, raw: unknown): NodeConfigByKind[K] {
  const input = isRecord(raw) ? raw : {};
  switch (kind) {
    case "hinata_io":
      return hinataNodeConfigSchema.parse(input) as NodeConfigByKind[K];
    case "launcher":
      return launcherNodeConfigSchema.parse(input) as NodeConfigByKind[K];
    case "iot":
      return iotNodeConfigSchema.parse(input) as NodeConfigByKind[K];
    case "agent":
      return agentNodeConfigSchema.parse(input) as NodeConfigByKind[K];
  }
}

export function safeParseNodeConfig(kind: NodeKind, raw: unknown) {
  const input = isRecord(raw) ? raw : {};
  switch (kind) {
    case "hinata_io":
      return hinataNodeConfigSchema.safeParse(input);
    case "launcher":
      return launcherNodeConfigSchema.safeParse(input);
    case "iot":
      return iotNodeConfigSchema.safeParse(input);
    case "agent":
      return agentNodeConfigSchema.safeParse(input);
  }
}

// ---------------------------------------------------------------------------
// Server-pushed runtime configuration (`node.setConfig`)
// ---------------------------------------------------------------------------

export const programNameSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const launcherRootSchema = z.string().trim().min(1).max(512);

const httpsUrlSchema = z.string().trim().min(1).max(1024).refine((raw) => {
  try {
    return new URL(raw).protocol === "https:";
  } catch {
    return false;
  }
}, "必须使用有效的 https:// 地址");

export const launcherUpdateSourceSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("platform") }),
  z.object({ mode: z.literal("github") }),
  z.object({ mode: z.literal("mirror"), prefix: httpsUrlSchema }),
  z.object({ mode: z.literal("custom"), manifestUrl: httpsUrlSchema }),
]);
export type LauncherUpdateSource = z.infer<typeof launcherUpdateSourceSchema>;

/**
 * What a running game takes from a player's phone: the cabinet's card and coin
 * (whichever the resource has), or typing. A game that wants one does not want
 * the other on the same page.
 */
export const gameControlsSchema = z.enum(["cabinet", "text"]);
export type GameControls = z.infer<typeof gameControlsSchema>;

/** Who may start a game from the scanned page. Playing one that is already running is not decided here. */
export const gameAccessSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({ mode: z.literal("everyone") }),
  z.object({ mode: z.literal("groups"), groupIds: z.array(z.string().min(1).max(64)).min(1).max(20) }),
]);
export type GameAccess = z.infer<typeof gameAccessSchema>;

/** A game's coin. `keyId` is one of the resource's `keys`; null is a game that takes none. */
export const gameCoinSchema = z.object({
  keyId: z.string().min(1).max(40).nullable(),
  /** The most credits a coin through the platform may leave in this game; null for no limit. */
  cap: z.number().int().min(1).max(99).nullable().default(null),
  /** A coin for the player whose card the game just took. */
  afterSwipe: z.boolean().default(false),
});

export const launcherProgramSchema = z.object({
  /** How the platform and the launcher refer to the program. Nobody is shown it. */
  name: programNameSchema,
  path: z.string().min(1).max(512),
  /** The game's name wherever it is shown; the identifier stands in without one. */
  title: z.string().trim().max(40).optional(),
  /** Absent is `cabinet`. */
  controls: gameControlsSchema.optional(),
  /** Absent is `none`. */
  access: gameAccessSchema.optional(),
  /** How this game takes a coin. Absent is the machine's own coin settings. */
  coin: gameCoinSchema.optional(),
  /** Game data pack directories (each holds folders with DataConfig.xml or data.conf). */
  dataDirs: z.array(launcherRootSchema).max(16).optional(),
});
export type LauncherProgram = z.infer<typeof launcherProgramSchema>;

export type LauncherRuntimeConfig = {
  default: string | null;
  programs: LauncherProgram[];
  allowedRoots?: string[];
  updateSource?: LauncherUpdateSource;
  /** What the HINATA IO of the games it starts connects with, where the machine has one connected directly. */
  io?: { token: string };
};

export type IotOutputPinConfig = {
  pin: number;
  activeLow: boolean;
  defaultPulseMs: number;
};

export type IotInputPinConfig = {
  pin: number;
  pull: "up" | "down" | "none";
  edge: "falling" | "rising" | "both";
  debounceMs: number;
};

export type IotRuntimeConfig = {
  ble: {
    enabled: boolean;
    beaconId: number | null;
    txPower: number;
  };
  gpio: {
    outputs: IotOutputPinConfig[];
    inputs: IotInputPinConfig[];
  };
};

/** The Agent installs Launcher updates on kiosk machines, under the Launcher's own settings. */
export type AgentRuntimeConfig = Pick<LauncherRuntimeConfig, "allowedRoots" | "updateSource">;

/** `cabinetMonitor`: read the cabinet's own books and report what changes in them. */
export type HinataRuntimeConfig = { cabinetMonitor: boolean };

export type NodeRuntimeConfig = LauncherRuntimeConfig | IotRuntimeConfig | AgentRuntimeConfig | HinataRuntimeConfig;

// ---------------------------------------------------------------------------
// Commands & RPC replies
// ---------------------------------------------------------------------------

export const MAX_HOST_FILE_BYTES = 512 * 1024;
export const MAX_HOST_PS_TIMEOUT_MS = 120_000;
export const DEFAULT_HOST_PS_TIMEOUT_MS = 15_000;

/** `.gitignore`-like patterns below a synced folder. */
export const syncPatternsSchema = z.array(z.string().trim().min(1).max(500)).max(200);
/** Where the machine being changed reads from, as `sync.share` on the other one answered. */
const syncSourceSchema = z.object({
  addresses: z.array(z.string().ip({ version: "v4" })).min(1).max(16),
  port: z.number().int().min(1).max(65535),
  key: z.string().min(1).max(128),
  /** Returned with the task as it is, so the other machine can be found again. */
  label: z.object({
    resourceId: z.string().min(1).max(200),
    name: z.string().max(200),
    dir: z.string().max(1024),
  }),
});

export const hostCommandSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("switch"), name: programNameSchema }),
  z.object({ action: z.literal("key"), key: z.number().int().min(1).max(65535), count: z.number().int().min(1).max(20).default(1) }),
  z.object({ action: z.literal("text"), text: z.string().min(1).max(2048) }),
  z.object({ action: z.literal("tasks.remove"), taskId: z.string().min(1).max(128) }),
  z.object({ action: z.literal("stop") }),
  z.object({ action: z.literal("tasks.list") }),
  z.object({ action: z.literal("tasks.retry"), taskId: z.string().min(1).max(128) }),
  z.object({ action: z.literal("maintenance.set"), enabled: z.boolean() }),
  z.object({ action: z.literal("log.read") }),
  z.object({ action: z.literal("update.check") }),
  z.object({
    action: z.literal("update.apply"),
    path: z.string().trim().min(1).max(1024).optional(),
    url: z.string().trim().min(1).max(2048).optional(),
    sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/).optional(),
    signature: z.string().trim().min(1).max(256).optional(),
    force: z.boolean().default(false),
  }),
  z.object({ action: z.literal("screenshot"), monitor: z.number().int().min(0).max(15).optional() }),
  z.object({ action: z.literal("reboot") }),
  z.object({ action: z.literal("shutdown") }),
  z.object({ action: z.literal("fs.list"), path: z.string().min(1).max(1024) }),
  z.object({
    action: z.literal("fs.read"),
    path: z.string().min(1).max(1024),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
  }),
  z.object({
    action: z.literal("fs.write"),
    path: z.string().min(1).max(1024),
    content: z.string().max(750_000),
    encoding: z.enum(["utf8", "base64"]).default("utf8"),
    createDirs: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.mkdir"),
    path: z.string().min(1).max(1024),
    recursive: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("fs.rename"),
    from: z.string().min(1).max(1024),
    to: z.string().min(1).max(1024),
    overwrite: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.copy"),
    from: z.string().min(1).max(1024),
    to: z.string().min(1).max(1024),
    overwrite: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("fs.delete"),
    path: z.string().min(1).max(1024),
    recursive: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("powershell"),
    script: z.string().min(1).max(32_768),
    cwd: z.string().min(1).max(1024).optional(),
    timeoutMs: z.number().int().min(1_000).max(MAX_HOST_PS_TIMEOUT_MS).default(DEFAULT_HOST_PS_TIMEOUT_MS),
    shell: z.enum(["powershell", "pwsh"]).default("powershell"),
  }),
  z.object({
    action: z.literal("download.inspect"),
    source: z.string().trim().min(1).max(2048),
    destDir: z.string().min(1).max(1024),
  }),
  z.object({
    action: z.literal("download.start"),
    source: z.string().trim().min(1).max(2048),
    destDir: z.string().min(1).max(1024),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    fileIds: z.array(z.string().min(1).max(512)).max(2000).optional(),
    filename: z.string().trim().min(1).max(255).optional(),
  }),
  z.object({
    action: z.literal("download.status"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("download.captcha"),
    taskId: z.string().min(1).max(128),
    ticket: z.string().min(1).max(2048),
    randstr: z.string().max(256).default(""),
  }),
  z.object({
    action: z.literal("download.cancel"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.extract"),
    path: z.string().min(1).max(1024),
    destDir: z.string().min(1).max(1024).optional(),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    password: z.string().max(256).optional(),
    smart: z.boolean().optional(),
    autoPlace: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("archive.smartApply"),
    taskId: z.string().min(1).max(128),
    placements: z.array(z.object({
      packageId: z.string().min(1).max(64),
      destDir: z.string().trim().min(1).max(1024),
      folderName: z.string().trim().min(1).max(255).optional(),
    })).min(1).max(256),
    conflict: z.enum(["skip", "overwrite"]).default("skip"),
    cleanup: z.boolean().default(true),
  }),
  z.object({
    action: z.literal("archive.smartDiscard"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.status"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    action: z.literal("archive.cancel"),
    taskId: z.string().min(1).max(128).optional(),
  }),
  z.object({ action: z.literal("sync.share"), dir: z.string().min(1).max(1024) }),
  z.object({
    action: z.literal("sync.compare"),
    dir: z.string().min(1).max(1024),
    source: syncSourceSchema,
    ignore: syncPatternsSchema.optional(),
    keep: syncPatternsSchema.optional(),
  }),
  z.object({
    action: z.literal("sync.apply"),
    taskId: z.string().min(1).max(128),
    source: syncSourceSchema,
    include: syncPatternsSchema.optional(),
    exclude: syncPatternsSchema.default([]),
    overwriteKept: syncPatternsSchema.default([]),
    deleteExtra: syncPatternsSchema.default([]),
  }),
  z.object({
    action: z.literal("sync.restore"),
    dir: z.string().min(1).max(1024),
    backupId: z.string().regex(/^[0-9-]{1,40}$/),
  }),
  z.object({ action: z.literal("sync.cancel"), taskId: z.string().min(1).max(128).optional() }),
]);
export type HostCommand = z.infer<typeof hostCommandSchema>;

export type NodeCallReply = { ok: boolean; result?: unknown; error?: string };

export type HaWatchPayload = {
  term: number;
  connections: Array<{ id: string; urls: string[]; token: string; entities: string[] }>;
};

// ---------------------------------------------------------------------------
// Wire-format encoders (Server -> Node)
// ---------------------------------------------------------------------------

export function encodeNodeConfig(wire: NodeWire, config: NodeRuntimeConfig): string | null {
  if (wire === "rpc") return rpcFrame({ method: "node.setConfig", params: config });
  // The one setting an older IO takes, by the method it has for it.
  if (!("cabinetMonitor" in config)) return null;
  return rpcFrame({ method: "io.setLiveConfig", params: { key: "cabinetMonitor", value: config.cabinetMonitor ? "1" : "0" } });
}

/** A card or a key press, as `RelayMessage` holds it, for a node that speaks the node protocol. */
export function encodeNodeAction(message: RelayMessage): string | null {
  const { message_id: id, ...params } = isRecord(message.body) ? message.body : {};
  // What a card leads to comes as events that name its `source`, so the request needs no name of its own.
  if (message.action === "SET_CARD") return rpcFrame({ id: crypto.randomUUID(), method: "card.set", params });
  if (message.action === "KEY_PRESS") return rpcFrame({ id, method: "key.press", params });
  return null;
}

export function encodeNodeCommand(
  wire: NodeWire,
  input: { id: string; method: string; params: Record<string, unknown>; expiresAt: number },
): string {
  if (wire === "action" && input.method === "key.press") {
    return JSON.stringify({
      action: "KEY_PRESS",
      body: {
        key: input.params.key,
        count: input.params.count ?? 1,
        message_id: input.id,
        expires_at: input.expiresAt,
      },
    });
  }
  return JSON.stringify({
    jsonrpc: "2.0",
    id: input.id,
    method: input.method,
    params: { ...input.params, expires_at: input.expiresAt },
  });
}

export function encodeNodeHaWatch(wire: NodeWire, watch: HaWatchPayload | null): string {
  if (wire === "action") {
    return JSON.stringify(watch ? { action: "HA_WATCH", body: watch } : { action: "HA_UNWATCH", body: {} });
  }
  return JSON.stringify(
    watch
      ? { jsonrpc: "2.0", method: "ha.watch", params: watch }
      : { jsonrpc: "2.0", method: "ha.unwatch", params: {} },
  );
}

/** The lines a node that follows recipes is to keep, all of them; null for none. */
export function encodeNodeLines(wire: NodeWire, lines: ClientLines | null): string {
  if (wire === "action") return JSON.stringify(lines ? { action: "LINE_KEEP", body: lines } : { action: "LINE_DROP", body: {} });
  return JSON.stringify(lines ? { jsonrpc: "2.0", method: "line.keep", params: lines } : { jsonrpc: "2.0", method: "line.drop", params: {} });
}

// ---------------------------------------------------------------------------
// Wire-format decoder (Node -> Server)
// ---------------------------------------------------------------------------

export type GpioEventMessage = {
  pin: number;
  edge: "pulse" | "falling" | "rising" | "high" | "low";
  count: number;
  value?: number;
};

export type DownloadEventMessage = {
  taskId: string;
  status: "completed" | "failed" | "captcha_required";
  kind: "qq_flash" | "https";
  title: string;
  destDir: string;
  totalFiles: number;
  completedFiles: number;
  skippedFiles: number;
  failedFiles: number;
  totalBytes: number;
  downloadedBytes: number;
  error?: string | null;
};

export type ArchiveEventMessage = {
  taskId: string;
  status: "completed" | "failed";
  format: "opt" | "app" | "zip" | "7z";
  name: string;
  sourcePath: string;
  destDir: string;
  extractedFiles: number;
  skippedFiles: number;
  totalBytes: number;
  extractedBytes: number;
  error?: string | null;
};

export type NodeHelloMessage = {
  version: string | null;
  model: string | null;
  /** Optional abilities, such as `line.keep`. */
  features: string[];
};

export type NodeHeartbeatMessage = {
  maintenance?: boolean;
  program?: string | null;
  uptimeSec?: number | null;
  ha?: HaHealth[];
};

export type NodeInbound =
  | { kind: "rpc_reply"; id: string; result?: unknown; error?: { code?: number; message: string } }
  | { kind: "io_hello"; hello: ClientHello }
  | { kind: "node_hello"; hello: NodeHelloMessage }
  | { kind: "io_heartbeat"; ha: HaHealth[]; cabinet: CabinetSnapshot | null; readers: IoReader[] | null }
  | { kind: "node_heartbeat"; heartbeat: NodeHeartbeatMessage }
  | { kind: "cabinet"; snapshot: CabinetSnapshot }
  | { kind: "readers"; readers: IoReader[]; change: { signal: string; reader: IoReader } | null }
  | { kind: "ha_report"; report: HaReport }
  | { kind: "line_heard"; term: number; delivery: Delivery }
  | { kind: "gpio_event"; event: GpioEventMessage }
  | { kind: "download_event"; event: DownloadEventMessage }
  | { kind: "archive_event"; event: ArchiveEventMessage }
  | { kind: "game_restarted"; program: string }
  | { kind: "io_event"; event: IoEvent };

/** How each line or Home Assistant connection a client keeps is doing, as a heartbeat's `ha` says it. */
export function parseHaHealthList(raw: unknown): HaHealth[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const ha: HaHealth[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.term !== "number" || typeof item.connection !== "string" || typeof item.connected !== "boolean") {
      continue;
    }
    ha.push({
      term: item.term,
      connection: item.connection,
      connected: item.connected,
      error: typeof item.error === "string" ? item.error : null,
    });
  }
  return ha;
}

/** What `node.hello` says, of whichever client. */
function parseNodeHello(value: unknown): NodeHelloMessage & { game?: string } {
  const params = isRecord(value) ? value : {};
  const text = (raw: unknown) => (typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 64) : null);
  return {
    version: text(params.version),
    model: text(params.model),
    features: Array.isArray(params.features) ? params.features.filter((item): item is string => typeof item === "string") : [],
    ...(typeof params.game === "string" ? { game: params.game } : {}),
  };
}

/**
 * A HINATA IO's own messages. Only its hello and its beat are written
 * differently in the node protocol; both come out as the same inbound.
 */
function parseIoMessage(wire: NodeWire, parsed: Record<string, unknown>, raw: string): NodeInbound | null {
  if (wire === "rpc" && parsed.method === "node.hello") {
    const { version, features, game } = parseNodeHello(parsed.params);
    return { kind: "io_hello", hello: { events: [], e2ee: false, authenticated: true, features, ioVersion: version, ...(game ? { game } : {}) } };
  }
  const hello = wire === "action" ? parseClientHello(parsed) : null;
  if (hello) return { kind: "io_hello", hello };
  const heartbeat = parseHeartbeat(wire === "rpc" && parsed.method === "node.heartbeat" ? { ...parsed, method: "io.heartbeat" } : parsed);
  if (heartbeat) return { kind: "io_heartbeat", ...heartbeat };
  const books = parseCabinetEvent(parsed);
  if (books) return { kind: "cabinet", snapshot: books };
  const readers = parseReadersEvent(parsed);
  if (readers) return { kind: "readers", ...readers };
  const report = parseHaStates(parsed);
  if (report) return { kind: "ha_report", report };
  const event = parseIoEvent(raw);
  return event ? { kind: "io_event", event } : null;
}

export function parseNodeMessage(kind: NodeKind, raw: string, wire: NodeWire = kind === "hinata_io" ? "action" : "rpc"): NodeInbound | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;

  // JSON-RPC reply (shared across hinata_io, launcher, iot)
  if (typeof parsed.id === "string" && !("method" in parsed) && !("action" in parsed)) {
    const err = isRecord(parsed.error)
      ? {
          ...(typeof parsed.error.code === "number" ? { code: parsed.error.code } : {}),
          message: typeof parsed.error.message === "string" ? parsed.error.message : "节点返回错误",
        }
      : undefined;
    return { kind: "rpc_reply", id: parsed.id, ...(err ? { error: err } : { result: parsed.result }) };
  }

  const line = parseLineHeard(parsed);
  if (line) return { kind: "line_heard", ...line };

  if (kind === "hinata_io") return parseIoMessage(wire, parsed, raw);

  // Unified JSON-RPC 2.0 notifications for `launcher` and `iot`
  if (parsed.method === "node.hello") {
    const { version, model, features } = parseNodeHello(parsed.params);
    return { kind: "node_hello", hello: { version, model, features } };
  }

  if (parsed.method === "node.heartbeat") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const ha = parseHaHealthList(params.ha);
    return {
      kind: "node_heartbeat",
      heartbeat: {
        ...(kind === "launcher" && typeof params.maintenance === "boolean" ? { maintenance: params.maintenance } : {}),
        ...("program" in params ? { program: typeof params.program === "string" ? params.program.slice(0, 64) : null } : {}),
        ...(typeof params.uptime_s === "number" && Number.isFinite(params.uptime_s) ? { uptimeSec: params.uptime_s } : {}),
        ...(ha !== undefined ? { ha } : {}),
      },
    };
  }

  // HA state reports from IoT / other JSON-RPC nodes share the same parser as IO (`ha.states` / `ha.status`)
  const report = parseHaStates(parsed);
  if (report) return { kind: "ha_report", report };

  if (kind === "iot" && parsed.method === "event.gpio") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const pin = params.pin;
    if (typeof pin !== "number" || !Number.isInteger(pin) || pin < 0 || pin > 255) return null;
    const rawEdge = typeof params.edge === "string" ? params.edge : "pulse";
    const edge =
      rawEdge === "pulse" || rawEdge === "falling" || rawEdge === "rising" || rawEdge === "high" || rawEdge === "low"
        ? rawEdge
        : "pulse";
    const count =
      typeof params.count === "number" && Number.isInteger(params.count) && params.count >= 1 && params.count <= 100
        ? params.count
        : 1;
    const value = typeof params.value === "number" ? params.value : undefined;
    return { kind: "gpio_event", event: { pin, edge, count, ...(value !== undefined ? { value } : {}) } };
  }

  if (kind === "launcher" && parsed.method === "event.download") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const status = params.status;
    if (status !== "completed" && status !== "failed" && status !== "captcha_required") return null;
    const taskId = typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim().slice(0, 128) : null;
    if (!taskId) return null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
    return {
      kind: "download_event",
      event: {
        taskId,
        status,
        kind: params.kind === "https" ? "https" : "qq_flash",
        title: typeof params.title === "string" && params.title.trim() ? params.title.trim().slice(0, 256) : "远程文件",
        destDir: typeof params.destDir === "string" ? params.destDir.slice(0, 512) : "",
        totalFiles: num(params.totalFiles),
        completedFiles: num(params.completedFiles),
        skippedFiles: num(params.skippedFiles),
        failedFiles: num(params.failedFiles),
        totalBytes: num(params.totalBytes),
        downloadedBytes: num(params.downloadedBytes),
        ...(typeof params.error === "string" && params.error.trim() ? { error: params.error.trim().slice(0, 512) } : {}),
      },
    };
  }

  if (kind === "launcher" && parsed.method === "event.gameRestarted") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const program = typeof params.program === "string" && params.program.trim() ? params.program.trim().slice(0, 64) : null;
    if (!program) return null;
    return { kind: "game_restarted", program };
  }

  if (kind === "launcher" && parsed.method === "event.archive") {
    const params = isRecord(parsed.params) ? parsed.params : {};
    const status = params.status;
    if (status !== "completed" && status !== "failed") return null;
    const taskId = typeof params.taskId === "string" && params.taskId.trim() ? params.taskId.trim().slice(0, 128) : null;
    if (!taskId) return null;
    const rawFormat = params.format;
    const format =
      rawFormat === "opt" || rawFormat === "app" || rawFormat === "zip" || rawFormat === "7z"
        ? rawFormat
        : "zip";
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
    return {
      kind: "archive_event",
      event: {
        taskId,
        status,
        format,
        name: typeof params.name === "string" && params.name.trim() ? params.name.trim().slice(0, 256) : "压缩包",
        sourcePath: typeof params.sourcePath === "string" ? params.sourcePath.slice(0, 512) : "",
        destDir: typeof params.destDir === "string" ? params.destDir.slice(0, 512) : "",
        extractedFiles: num(params.extractedFiles),
        skippedFiles: num(params.skippedFiles),
        totalBytes: num(params.totalBytes),
        extractedBytes: num(params.extractedBytes),
        ...(typeof params.error === "string" && params.error.trim() ? { error: params.error.trim().slice(0, 512) } : {}),
      },
    };
  }

  return null;
}
