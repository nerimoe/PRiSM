/**
 * What a shop bot and the platform say to each other over the bot's WebSocket.
 *
 * A bot that opens its connection with `NODE_PROTOCOL_HEADER` speaks the node
 * protocol, as every other client does (`docs/nodes-protocol.md`). One that
 * does not speaks the older `{ type }` frames. The hub works with the latter
 * either way: `parseBotRpc` and `encodeBotFrame` are where the two meet, and a
 * connection is one or the other from its first message to its last.
 *
 * A bot that sends its players' commands has them run by
 * `resources/bot-commands.ts`, and is told what to say: the answers, and the
 * shop's news. Older bots send `request` frames, run through the platform's own
 * routes in-process with the bot's token, as an HTTP request would be.
 */
import type { BotMessage } from "@prism/core";
import type { Env } from "../bindings.js";
import { parseHaHealthList, rpcFrame, type HaHealth } from "../hardware/node-protocol.js";
import { chatNames, type ChatName } from "../resources/player-names.js";
import { parseLineHeard } from "../gateway/line-wire.js";
import { parseHaReport, type HaReport } from "../hardware/aimeio-relay.js";

export type BotFrame =
  /**
   * `ha` says the bot can watch Home Assistant for the shop; `name` is how the board calls it.
   * Neither is sent by a bot that predates watching, which is then never asked to. `lines` says it
   * keeps any line it is given a recipe for (`line.keep`), Home Assistant's and Mijia's alike, and
   * knows nothing of `ha.watch`.
   */
  /** `commands: 1`: the bot sends its players' commands and says what the platform tells it to. */
  | { type: "hello"; ha?: true; lines?: true; name?: string; commands?: 1; schedules?: true }
  | BotCommandFrame
  | { type: "request"; id: string; method: "GET" | "POST" | "PUT"; path: string; query?: Record<string, unknown>; body?: unknown }
  /** What a watching bot reports, in the shape an IO reports it: `ha.status` and `ha.states`. */
  | { type: "ha"; report: HaReport }
  /** How every line the bot keeps is doing, in one message. */
  | { type: "beat"; ha: HaHealth[] }
  /** What was heard on a line the bot keeps, as it came. */
  | ({ type: "line" } & NonNullable<ReturnType<typeof parseLineHeard>>)
  /** What the chat calls people, read from a group's member list: kept for the shop's players among them. */
  | { type: "names"; names: ChatName[] };

/**
 * A chat identity: the platform (`onebot`, `qqbot`, etc.) and who on it.
 * `nickname` is the platform global nickname (`default` scope), `groupCard` is
 * the group/guild card in the current channel (`group:<id>` scope), and `name`
 * is kept for backwards compatibility with older bot plugins.
 */
export type ChatIdentity = {
  provider: string;
  subject: string;
  name?: string;
  nickname?: string;
  groupCard?: string;
};

/**
 * A player's command. `id` is the bot's own and the same when it sends it
 * again, so it runs once. `name` is the command as the bot registers it
 * (aliases already resolved), `args` its arguments as typed; `target` the
 * person it names (an @mention), `channel` where it was said.
 */
export type BotCommandFrame = {
  type: "command";
  id: string;
  name: string;
  args: string[];
  from: ChatIdentity;
  target?: ChatIdentity;
  channel: string;
  /** Explicit direct-message (private chat) flag from the chat adapter (e.g. Koishi session.isDirect). */
  isDirect?: boolean;
  /** Optional platform-provided group/channel display name (e.g. OneBot group_name). */
  channelName?: string;
  /** Optional platform server timestamp (Unix seconds or milliseconds) when the message was sent, for deterministic cross-bot deduplication. */
  sentAt?: number;
};

/**
 * Something the bot says. `replyTo` names the command it answers; `to` where,
 * by default where the command was said; `done` marks a command's last word.
 */
export type SayFrame = { type: "say"; message: BotMessage; replyTo?: string; to?: string; done?: true };

/** Silent completion ack for a command that intentionally produced no reply (deduplicated or filtered). */
export type CommandDoneFrame = { type: "command.done"; replyTo: string };

export function commandDoneFrame(replyTo: string): CommandDoneFrame {
  return { type: "command.done", replyTo };
}

export function sayFrame(message: BotMessage, options: { replyTo?: string; to?: string; done?: boolean } = {}): SayFrame {
  return {
    type: "say",
    message,
    ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    ...(options.to ? { to: options.to } : {}),
    ...(options.done ? { done: true as const } : {}),
  };
}

/** `serverMs` is how long the platform spent on the request, so the Bot can tell the network from the server. */
export type BotResponse = { type: "response"; id: string; status: number; body: unknown; serverMs?: number };

/** Everything the platform says to a bot. */
export type BotOutbound =
  | SayFrame
  | CommandDoneFrame
  | BotResponse
  | { type: "schedules"; timeZone: string; rules: unknown[] }
  /** The bot's settings changed: it says hello again and is told them anew. */
  | { type: "config.changed" }
  | { type: "line.keep"; assignment: unknown }
  | { type: "line.drop" }
  | { type: "ha.watch"; watch: unknown }
  | { type: "ha.unwatch" };

/** What goes over the connection for a frame: in the node protocol an answer's last word is two messages. */
export function encodeBotFrame(frame: BotOutbound, rpc: boolean): string[] {
  if (!rpc) return [JSON.stringify(frame)];
  switch (frame.type) {
    case "say": {
      const { message, replyTo, to, done } = frame;
      const said = rpcFrame({ method: "chat.say", params: { message, ...(replyTo ? { replyTo } : {}), ...(to ? { to } : {}) } });
      return done && replyTo ? [said, rpcFrame({ id: replyTo, result: {} })] : [said];
    }
    case "command.done":
      return [rpcFrame({ id: frame.replyTo, result: {} })];
    case "response": {
      const { type: _type, id, ...result } = frame;
      return [rpcFrame({ id, result })];
    }
    case "schedules":
      return [rpcFrame({ method: "node.setConfig", params: { schedules: { timeZone: frame.timeZone, rules: frame.rules } } })];
    case "config.changed":
      return [rpcFrame({ method: "node.configChanged", params: {} })];
    case "line.keep":
      return [rpcFrame({ method: "line.keep", params: frame.assignment })];
    case "ha.watch":
      return [rpcFrame({ method: "ha.watch", params: frame.watch })];
    case "line.drop":
    case "ha.unwatch":
      return [rpcFrame({ method: frame.type, params: {} })];
  }
}

/** What a bot is called on the board when it does not say. */
export const DEFAULT_BOT_NAME = "Bot";

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A message from a bot that speaks the node protocol, as the frame it stands for; null for anything malformed. */
export function parseBotRpc(raw: string): BotFrame | null {
  const value = parseObject(raw);
  if (!value) return null;
  const { id, method } = value;
  const params = value.params && typeof value.params === "object" ? (value.params as Record<string, unknown>) : {};
  switch (method) {
    case "node.hello": {
      const features = Array.isArray(params.features) ? params.features : [];
      return readBotFrame({
        type: "hello", name: params.name, schedules: true,
        ...(features.includes("chat.command") ? { commands: 1 } : {}),
        ...(features.includes("line.keep") ? { lines: true } : {}),
      });
    }
    case "node.heartbeat":
      return { type: "beat", ha: parseHaHealthList(params.ha) ?? [] };
    case "chat.command":
      return readBotFrame({ ...params, type: "command", id });
    case "chat.names":
      return readBotFrame({ ...params, type: "names" });
    case "api.request":
      return readBotFrame({ ...params, type: "request", id });
    case "line.heard":
      return readBotFrame({ ...value, type: "line" });
    default:
      return null;
  }
}

/** The answer to a request that could not be read, so the bot does not wait for one; null when it was no request. */
export function refuseBotRpc(raw: string): string | null {
  const value = parseObject(raw);
  if (!value || typeof value.id !== "string" || typeof value.method !== "string") return null;
  const known = value.method === "chat.command" || value.method === "api.request";
  return rpcFrame({ id: value.id, error: known ? { code: -32602, message: "Invalid params" } : { code: -32601, message: "Method not found" } });
}

/** A request frame, hello or watcher report, or null for anything malformed. */
export function parseBotFrame(raw: string): BotFrame | null {
  const value = parseObject(raw);
  return value && readBotFrame(value);
}

function readBotFrame(value: Record<string, unknown>): BotFrame | null {
  if (value.type === "hello") {
    const name = typeof value.name === "string" ? value.name.trim().slice(0, 40) : "";
    return {
      type: "hello",
      ...(value.ha === true ? { ha: true as const } : {}),
      ...(value.lines === true ? { lines: true as const } : {}),
      ...(name ? { name } : {}),
      ...(value.schedules === true ? { schedules: true as const } : {}),
      ...(value.commands === 1 ? { commands: 1 as const } : {}),
    };
  }
  if (value.type === "command") return parseCommand(value);
  if (value.type === "names") return { type: "names", names: chatNames(value.names) };
  if (value.type === "ha") {
    const report = parseHaReport(value);
    return report ? { type: "ha", report } : null;
  }
  if (value.type === "line") {
    const heard = parseLineHeard(value);
    return heard ? { type: "line", ...heard } : null;
  }
  if (value.type !== "request") return null;
  const { id, method, path, query, body } = value;
  if (typeof id !== "string" || !id || id.length > 64) return null;
  if (method !== "GET" && method !== "POST" && method !== "PUT") return null;
  if (typeof path !== "string") return null;
  return {
    type: "request",
    id,
    method,
    path,
    ...(query && typeof query === "object" ? { query: query as Record<string, unknown> } : {}),
    ...(body === undefined ? {} : { body }),
  };
}

const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null);

function chatIdentity(value: unknown): ChatIdentity | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const provider = text(record.provider, 64)?.toLowerCase();
  const subject = text(record.subject, 256);
  if (!provider || !/^[a-z][a-z0-9_-]{0,63}$/.test(provider) || !subject) return null;
  const name = text(record.name, 100);
  const nickname = text(record.nickname, 100);
  const groupCard = text(record.groupCard, 100);
  return {
    provider,
    subject,
    ...(name ? { name } : {}),
    ...(nickname ? { nickname } : {}),
    ...(groupCard ? { groupCard } : {}),
  };
}

function parseCommand(value: Record<string, unknown>): BotCommandFrame | null {
  const id = text(value.id, 64);
  const name = text(value.name, 64);
  const from = chatIdentity(value.from);
  const channel = text(value.channel, 256);
  if (!id || !name || !from || !channel) return null;
  const args = Array.isArray(value.args) ? value.args.slice(0, 16).map((arg) => String(arg ?? "").slice(0, 512)) : [];
  const target = value.target === undefined ? null : chatIdentity(value.target);
  const isDirect = typeof value.isDirect === "boolean" ? value.isDirect : undefined;
  const channelName = text(value.channelName, 64);
  const sentAt =
    typeof value.sentAt === "number" && Number.isFinite(value.sentAt) && value.sentAt > 0
      ? Math.trunc(value.sentAt)
      : undefined;
  return {
    type: "command",
    id,
    name,
    args,
    from,
    ...(target ? { target } : {}),
    channel,
    ...(isDirect !== undefined ? { isDirect } : {}),
    ...(channelName ? { channelName } : {}),
    ...(sentAt !== undefined ? { sentAt } : {}),
  };
}

/**
 * The URL a bot path runs as. Only the shop's integration routes and the
 * version endpoint are reachable; anything else is refused before it runs.
 */
export function botRequestUrl(shopCode: string, path: string, query?: Record<string, unknown>): URL | null {
  const clean = path.replace(/^\/+/, "");
  let url: URL;
  if (clean === "version") url = new URL("https://prism.internal/version");
  else if (/^integration(\/[A-Za-z0-9._:~%-]+)+$/.test(clean)) {
    const prefix = `/api/v1/shops/${encodeURIComponent(shopCode)}/integration/`;
    url = new URL(`https://prism.internal/api/v1/shops/${encodeURIComponent(shopCode)}/${clean}`);
    // Dot segments are resolved by URL; what remains must still be inside.
    if (!url.pathname.startsWith(prefix) || /%2e|%2f/i.test(clean)) return null;
  } else return null;
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url;
}

// Hono's own context type is wider than what is passed here; the call site narrows it.
type App = { fetch(request: Request, env: Env, ctx: any): Response | Promise<Response> };

export async function runBotRequest(input: {
  app: App;
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
  token: string;
  shopCode: string;
  frame: Extract<BotFrame, { type: "request" }>;
}): Promise<BotResponse> {
  const { frame } = input;
  const url = botRequestUrl(input.shopCode, frame.path, frame.query);
  if (!url) return { type: "response", id: frame.id, status: 404, body: { error: { code: "NOT_FOUND", message: "Bot 不能访问这个接口" } } };
  const response = await input.app.fetch(
    new Request(url, {
      method: frame.method,
      headers: { authorization: `Bearer ${input.token}`, "content-type": "application/json" },
      ...(frame.method === "GET" ? {} : { body: JSON.stringify(frame.body ?? {}) }),
    }),
    input.env,
    { waitUntil: input.waitUntil, passThroughOnException() {} },
  );
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  const serverMs = Number.parseFloat(response.headers.get("x-response-time") ?? "");
  return { type: "response", id: frame.id, status: response.status, body, ...(Number.isFinite(serverMs) ? { serverMs } : {}) };
}

/** The bot's credentials stopped working: its connection should end too. */
export function revokedCredentials(response: BotResponse): boolean {
  const error = (response.body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return response.status === 403 && error?.code === "FORBIDDEN" && error.message === "店铺 Bot 凭据无效";
}
