/**
 * HINATA IO relay protocol.
 *
 * Ported from the standalone `aimeio-backend-ws` relay, minus the controller
 * HTTP surface: this platform is the controller, so it calls the relay Durable
 * Object directly instead of POSTing to itself.
 */

export type RelayMessage = Record<string, unknown> & {
  action: string;
};

export type ClientRole = "agent" | "controller";

export type ClientCapabilities = {
  cardProtocol: number;
  clientVersion: string;
  role: ClientRole;
};

/** Methods the IO reports over the same socket it receives commands on. */
export type IoEventMethod =
  | "event.cardStateChanged"
  | "event.cardConsumed"
  | "event.ledSet";

export const IO_EVENT_METHODS: readonly IoEventMethod[] = [
  "event.cardStateChanged",
  "event.cardConsumed",
  "event.ledSet",
];

export type IoEvent = {
  method: IoEventMethod;
  params: Record<string, unknown>;
};

export function isActionMessage(value: unknown): value is RelayMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { action?: unknown }).action === "string"
  );
}

export function capabilitiesFromRequest(request: Request): ClientCapabilities {
  const url = new URL(request.url);
  const cardProtocol = Number(url.searchParams.get("card_protocol") ?? "1");
  const roleParam = url.searchParams.get("role")?.trim().toLowerCase();
  return {
    cardProtocol: Number.isFinite(cardProtocol) ? cardProtocol : 1,
    clientVersion: url.searchParams.get("client_version") ?? "legacy",
    role: roleParam === "controller" ? "controller" : "agent",
  };
}

export function capabilitiesForAttachment(attachment: unknown): ClientCapabilities {
  if (typeof attachment !== "object" || attachment === null) {
    return { cardProtocol: 1, clientVersion: "legacy", role: "agent" };
  }
  const value = attachment as Partial<ClientCapabilities>;
  return {
    cardProtocol: typeof value.cardProtocol === "number" ? value.cardProtocol : 1,
    clientVersion: typeof value.clientVersion === "string" ? value.clientVersion : "legacy",
    role: value.role === "controller" ? "controller" : "agent",
  };
}

/**
 * The IO advertises `card_protocol=2` but still accepts `SET_CARD`, so a v2 body
 * is only rewritten for a connection that asked for protocol 1.
 */
export function messageForClient(
  message: RelayMessage,
  capabilities: ClientCapabilities,
): RelayMessage {
  if (message.action !== "SET_CARD_V2" || capabilities.cardProtocol >= 2) return message;
  const body = message.body;
  if (!isRecord(body) || !isRecord(body.card) || typeof body.card.type !== "string") {
    return message;
  }
  const card = body.card;
  let legacy: Record<string, unknown>;
  switch (card.type) {
    case "aime":
      legacy = { type: "aime", value: card.accessCode };
      break;
    case "aic":
      legacy = { type: "aic", value: `${card.id}:${card.accessCode}` };
      break;
    case "felica":
      legacy = { type: "felica", value: card.id };
      break;
    case "banapass":
      legacy = {
        type: "mifare",
        value: `${card.block1}${typeof card.block2 === "string" ? card.block2 : ""}`,
      };
      break;
    case "tunion":
      legacy = { type: "aime", value: card.cardNumber };
      break;
    case "suica":
      legacy = { type: "felica", value: card.id };
      break;
    default:
      return message;
  }
  for (const key of ["source", "duration", "disposable"]) {
    if (key in body) legacy[key] = body[key];
  }
  return { action: "SET_CARD", body: legacy };
}

export function prepareMessageForClient(
  message: string | ArrayBuffer,
  capabilities: ClientCapabilities,
): string | ArrayBuffer {
  if (typeof message !== "string") return message;
  try {
    const parsed: unknown = JSON.parse(message);
    if (isActionMessage(parsed)) {
      const transformed = messageForClient(parsed, capabilities);
      if (transformed !== parsed) return JSON.stringify(transformed);
    }
  } catch {
    // Not JSON; pass it through untouched.
  }
  return message;
}

export type ClientHello = {
  events: string[];
  e2ee: boolean;
  authenticated: boolean;
  /** Optional abilities beyond the card relay, such as `ha.watch`. */
  features: string[];
  /** The IO's own version; null from an IO that predates reporting it. */
  ioVersion: string | null;
  /** The game it was started for, when the Launcher started it. */
  game?: string;
};

/** A card reader connected to an IO. */
export type IoReader = {
  /** Null when the reader did not say. */
  chipId: string | null;
  name: string;
  /** Null when the reader did not say. */
  firmwareTimestamp: number | null;
  commitHash: string | null;
};

function parseIoReaders(value: unknown): IoReader[] | null {
  if (!Array.isArray(value)) return null;
  const readers: IoReader[] = [];
  for (const item of value) {
    if (!isRecord(item)) return null;
    readers.push({
      chipId: typeof item.chip_id === "string" ? item.chip_id : null,
      name: typeof item.name === "string" ? item.name : "",
      // A reader that could not be asked reports 0.
      firmwareTimestamp: count(item.firmware_timestamp) || null,
      commitHash: typeof item.commit_hash === "string" ? item.commit_hash : null,
    });
  }
  return readers;
}

/**
 * `event.readersChanged`: the whole list as it is now, and when one was plugged in
 * or unplugged, which. The IO's first scan after starting changes the list only.
 */
export function parseReadersEvent(value: unknown): { readers: IoReader[]; change: { signal: string; reader: IoReader } | null } | null {
  if (!isRecord(value) || value.method !== "event.readersChanged") return null;
  if (value.id !== undefined && value.id !== null) return null;
  const params = isRecord(value.params) ? value.params : {};
  const readers = parseIoReaders(params.readers);
  if (!readers) return null;
  const change = isRecord(params.change) ? params.change : null;
  const reader = change ? parseIoReaders([change.reader])?.[0] : undefined;
  const signal = change?.type === "connected" ? "reader.connected" : change?.type === "disconnected" ? "reader.disconnected" : null;
  return { readers, change: signal && reader ? { signal, reader } : null };
}

/**
 * The IO announces its transports on connect. `auth`/`e2ee` are only sent by
 * clients built for direct connection, so their absence means a legacy relay
 * client and the platform must keep talking the legacy dialect to it.
 */
export function parseClientHello(value: unknown): ClientHello | null {
  if (!isRecord(value) || value.action !== "CLIENT_HELLO") return null;
  const body = isRecord(value.body) ? value.body : {};
  return {
    events: Array.isArray(body.events)
      ? body.events.filter((item): item is string => typeof item === "string")
      : [],
    e2ee: body.e2ee === true,
    authenticated: body.auth === "bearer",
    features: Array.isArray(body.features)
      ? body.features.filter((item): item is string => typeof item === "string")
      : [],
    ...(isRecord(body.io) && typeof body.io.game === "string" ? { game: body.io.game } : {}),
    ioVersion: isRecord(body.io) && typeof body.io.version === "string" ? body.io.version : null,
  };
}

/**
 * One Home Assistant connection's health, as an IO reports it in its heartbeat.
 *
 * A machine's IO is the only one who can tell whether the shop's Home
 * Assistant is reachable from inside the shop, and it says so on every beat
 * rather than in a report of its own.
 */
export type HaConnectionHealth = {
  connection: string;
  term: number;
  connected: boolean;
  error: string | null;
};

/**
 * What the hub is told about Home Assistant: each connection's health (carried
 * by the IO's heartbeat) and the states themselves.
 */
export type HaReport =
  | { method: "ha.status"; params: HaConnectionHealth }
  | { method: "ha.states"; params: { term: number; connection: string; full: boolean; states: HaEntityState[] } };

/**
 * A heartbeat from a connected IO, with whatever Home Assistant health it
 * holds and, when it reads its cabinet (`cabinetMonitor=1`), the latest of that.
 */
export type IoHeartbeat = { ha: HaConnectionHealth[]; readers: IoReader[] | null; cabinet: CabinetSnapshot | null };

/**
 * What an IO read from the cabinet's amdaemon backup (`sysfile.dat`), as it
 * read it. `error` when the file could not be read; then nothing else is known.
 * The counters are cumulative and only go down when the cabinet's books are
 * cleared.
 */
export type CabinetSnapshot =
  | {
      revision: number;
      readAtMs: number;
      players: Array<{ credit: number; remain: number }>;
      bookkeeping: {
        totalCoin: number;
        coinCredit: number;
        serviceCredit: number;
        emoneyCredit: number;
        totalCredit: number;
      };
      creditConfig: { cost: number[] } & Record<string, unknown>;
    }
  | { revision: number; readAtMs: number; error: string };

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** The snapshot in an `event.cabinetSnapshot` or a heartbeat's `cabinet`; null when it is not one. */
export function parseCabinetSnapshot(value: unknown): CabinetSnapshot | null {
  if (!isRecord(value)) return null;
  const revision = count(value.revision);
  const readAtMs = count(value.read_at_ms);
  if (revision === null || readAtMs === null) return null;
  if (typeof value.error === "string") return { revision, readAtMs, error: value.error };
  const book = isRecord(value.bookkeeping) ? value.bookkeeping : null;
  const config = isRecord(value.credit_config) ? value.credit_config : null;
  if (!book || !config || !Array.isArray(value.players)) return null;
  const players = value.players.map((p) => (isRecord(p) ? { credit: count(p.credit), remain: count(p.remain) } : null));
  if (!players.length || players.some((p) => !p || p.credit === null || p.remain === null)) return null;
  const bookkeeping = {
    totalCoin: count(book.total_coin),
    coinCredit: count(book.coin_credit),
    serviceCredit: count(book.service_credit),
    emoneyCredit: count(book.emoney_credit),
    totalCredit: count(book.total_credit),
  };
  if (Object.values(bookkeeping).some((v) => v === null)) return null;
  const cost = Array.isArray(config.cost) ? config.cost.map(count) : [];
  if (!cost.length || cost.some((v) => v === null)) return null;
  return {
    revision,
    readAtMs,
    players: players as Array<{ credit: number; remain: number }>,
    bookkeeping: bookkeeping as Extract<CabinetSnapshot, { players: unknown }>["bookkeeping"],
    creditConfig: { ...config, cost: cost as number[] },
  };
}

/** `event.cabinetSnapshot`: the IO read something new from its cabinet. */
export function parseCabinetEvent(value: unknown): CabinetSnapshot | null {
  if (!isRecord(value) || value.method !== "event.cabinetSnapshot") return null;
  if (value.id !== undefined && value.id !== null) return null;
  return parseCabinetSnapshot(value.params);
}

export type HaEntityState = {
  entity_id: string;
  state: string;
  last_changed: string | null;
  /**
   * When the state or any attribute last changed. Unlike `last_changed` it moves
   * on an attribute-only change, so it orders reports from two watchers. Absent
   * from an IO that predates the field.
   */
  last_updated: string | null;
  attributes: Record<string, unknown>;
};

/** Home Assistant's compressed state gives Unix seconds; ISO text is accepted too. */
function changedAt(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return new Date(value * 1000).toISOString();
  if (typeof value === "string" && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

/**
 * The heartbeat a token-connected IO sends, whatever it is watching.
 *
 * Being connected is a fact the platform judges on its own, so every such IO
 * beats, and the beat carries the Home Assistant health only when this IO holds
 * an assignment. A beat with no `ha` says only "still here".
 */
export function parseHeartbeat(value: unknown): IoHeartbeat | null {
  if (!isRecord(value) || value.method !== "io.heartbeat") return null;
  if (value.id !== undefined && value.id !== null) return null;
  const params = isRecord(value.params) ? value.params : {};
  const ha: HaConnectionHealth[] = [];
  for (const item of Array.isArray(params.ha) ? params.ha : []) {
    if (!isRecord(item) || typeof item.connection !== "string" || typeof item.term !== "number") continue;
    ha.push({
      connection: item.connection,
      term: item.term,
      connected: item.connected === true,
      error: typeof item.error === "string" ? item.error : null,
    });
  }
  return { ha, readers: parseIoReaders(params.readers), cabinet: parseCabinetSnapshot(params.cabinet) };
}

/**
 * A Home Assistant report from a watching **bot**, which is told what to watch
 * and reports through its own connection rather than through an IO heartbeat.
 * Null for anything else.
 */
export function parseHaReport(value: unknown): HaReport | null {
  if (!isRecord(value) || (value.id !== undefined && value.id !== null)) return null;
  const params = isRecord(value.params) ? value.params : null;
  if (!params || typeof params.term !== "number" || typeof params.connection !== "string") return null;
  if (value.method === "ha.status") {
    return {
      method: "ha.status",
      params: {
        term: params.term,
        connection: params.connection,
        connected: params.connected === true,
        error: typeof params.error === "string" ? params.error : null,
      },
    };
  }
  if (value.method !== "ha.states" || !Array.isArray(params.states)) return null;
  return parseHaStates(value);
}

/** A Home Assistant state report from a watching IO, or null for anything else. */
export function parseHaStates(value: unknown): HaReport | null {
  if (!isRecord(value) || (value.id !== undefined && value.id !== null)) return null;
  const params = isRecord(value.params) ? value.params : null;
  if (!params || typeof params.term !== "number" || typeof params.connection !== "string") return null;
  if (value.method !== "ha.states" || !Array.isArray(params.states)) return null;
  const states: HaEntityState[] = [];
  for (const item of params.states) {
    if (!isRecord(item) || typeof item.entity_id !== "string" || typeof item.state !== "string") continue;
    states.push({
      entity_id: item.entity_id,
      state: item.state,
      last_changed: changedAt(item.last_changed),
      last_updated: changedAt(item.last_updated),
      attributes: isRecord(item.attributes) ? item.attributes : {},
    });
  }
  return { method: "ha.states", params: { term: params.term, connection: params.connection, full: params.full === true, states } };
}

export function isIoEventMethod(method: string): method is IoEventMethod {
  return (IO_EVENT_METHODS as readonly string[]).includes(method);
}

/**
 * IO events are JSON-RPC notifications (no `id`). Anything that is not one of
 * the known event methods is not an event, regardless of shape.
 */
export function parseIoEvent(raw: string): IoEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (typeof parsed.method !== "string" || !isIoEventMethod(parsed.method)) return null;
  if (parsed.id !== undefined && parsed.id !== null) return null;
  return {
    method: parsed.method,
    params: isRecord(parsed.params) ? parsed.params : {},
  };
}

/**
 * The operation a card report belongs to, or `null` when it is not ours.
 *
 * The IO echoes the `source` it was given, but the same field also carries the
 * IO's own labels for cards that never came from this platform: `Remote` is the
 * default when a command omitted a source, a physical reader reports
 * `HINATA(<instance>)`, and the text backend reports a file path. Every source
 * this platform sends is a UUID, so only a UUID is treated as a link; anything
 * else is a local card and must not be shown as related to a command.
 */
export function ioEventSource(params: Record<string, unknown>): string | null {
  const card = params.card;
  if (!isRecord(card)) return null;
  const source = typeof card.source === "string" ? card.source.trim() : "";
  return OPERATION_ID.test(source) ? source.toLowerCase() : null;
}

const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
