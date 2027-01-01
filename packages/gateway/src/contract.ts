/**
 * What the platform gateway and the Workers that use it agree on.
 *
 * The gateway keeps connections that the platform has to dial itself (Xiaomi's
 * MQTT broker, a shop's Home Assistant) and knows nothing of what is said on
 * them. A Worker hands it a recipe: where to connect, what to say first, what
 * to say to stay connected, and whom to hand what is heard. Everything about a
 * protocol, an account or a shop stays in that Worker, so the gateway seldom
 * has a reason to change. Every change here must leave older recipes readable:
 * the gateway serves Workers of different releases at once.
 */

/** Text on a WebSocket, bytes on a TCP connection. */
export type Frame = string | Uint8Array;

/** A frame matches when it has all of what is named. A matcher that names nothing matches anything. */
export type Matcher = {
  /** Text the frame contains. Bytes are read as UTF-8. */
  includes?: string;
  /** Bytes at given offsets, as `[offset, value]`. For text, the UTF-16 code units. */
  bytes?: Array<[number, number]>;
};

/** One turn of the opening: wait for a frame, then say something. Either part may be left out. */
export type Step = {
  /** The next frame must match this; any other frame ends the opening as refused. */
  await?: Matcher;
  send?: Frame;
};

export type Transport =
  | { kind: "websocket"; url: string }
  | {
      kind: "tcp";
      host: string;
      port: number;
      tls: boolean;
      /** `mqtt`: one frame for each MQTT control packet. `raw`: one frame for each read. */
      framing: "mqtt" | "raw";
    };

export type Recipe = {
  /** Who gets what is heard: the gateway's binding `OWNER_<NAME>`, in upper case. */
  owner: string;
  /** Handed back with every delivery and otherwise not looked at. */
  tag?: string;
  transport: Transport;
  /** Said in order once connected. The connection counts as open when the last step is done. */
  opening: Step[];
  /** How long the opening may take. Default 20 s. */
  openingTimeoutMs?: number;
  /** Said at this interval while open. */
  keepAlive?: { everyMs: number; send: Frame };
  /** Nothing heard for this long means the connection is dead, and it is made again. */
  silentMs?: number;
  /** Frames heard while open that are not handed on, such as the answers to keep-alives. */
  ignore?: Matcher[];
  /** The least time between two deliveries; what is heard meanwhile is handed on together. Default 1 s. */
  gatherMs?: number;
};

/**
 * In a text frame the gateway sends, `$seq` becomes a number that grows by one
 * with each frame sent on the connection, starting at 1. Home Assistant wants
 * every command to carry a larger id than the one before.
 */
export const SEQUENCE_TOKEN = "$seq";

export type GatewayEvent =
  /** The opening is done. Anything heard before this was part of the opening and is not handed on. */
  | { type: "open"; at: number }
  | { type: "frame"; at: number; frame: Frame }
  /** An open connection ended. The gateway connects again by itself. */
  | { type: "closed"; at: number; reason: string }
  /**
   * The connection could not be made or its opening failed: `frame` is what was
   * heard where step `step` expected something else. The gateway tries again,
   * more slowly; a recipe that can no longer work (an expired token) is replaced
   * with `open`.
   */
  | { type: "refused"; at: number; step: number; reason: string; frame?: Frame };

export type Delivery = {
  id: string;
  tag?: string;
  /** In the order they happened. */
  events: GatewayEvent[];
  /** Frames left out because more were waiting than the gateway keeps. Anything above 0 calls for a full read. */
  dropped: number;
};

/** What a Worker that owns connections offers the gateway. */
export interface GatewayOwner {
  deliver(delivery: Delivery): Promise<void>;
}

export type ConnectionState = "connecting" | "opening" | "open" | "waiting";

export type ConnectionStatus = {
  id: string;
  owner: string;
  tag?: string;
  state: ConnectionState;
  /** When it came to this state. */
  since: number;
  /** Tries since it was last open. */
  attempts: number;
  lastError?: string;
  lastFrameAt?: number;
  /** Events waiting to be delivered. */
  waiting: number;
};

/** What the gateway offers the Workers bound to it. */
export interface GatewayApi {
  /**
   * Keep this connection. A connection already kept under `id` to the same
   * place stays as it is and only uses the new recipe the next time it has to
   * connect; `restart` connects again now.
   */
  open(id: string, recipe: Recipe, options?: { restart?: boolean }): Promise<ConnectionStatus>;
  /** Stop keeping it. What was waiting to be delivered is dropped. */
  close(id: string): Promise<boolean>;
  /** Say something on an open connection. False when it is not open. */
  send(id: string, frames: Frame[]): Promise<boolean>;
  list(owner?: string): Promise<ConnectionStatus[]>;
}
