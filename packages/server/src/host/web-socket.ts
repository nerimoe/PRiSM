import { AsyncLocalStorage } from "node:async_hooks";

/**
 * `WebSocketPair` for the Bun host (`object-host.ts`): the two ends a Durable
 * Object makes when it accepts a connection. It keeps one end
 * (`ctx.acceptWebSocket`) and returns the other in its `101` response; the
 * server then joins that end to the real connection (`joinConnection`).
 *
 * Bun's `Response` drops the `webSocket` field the object returns, so the two
 * scopes below carry what it would have said: which pairs a `fetch` made, and
 * which end the HTTP request under way should be upgraded to.
 */

type Arrival =
  | { data: string | ArrayBuffer }
  | { code: number; reason: string };

/** Where what arrives at an end goes: an object's handlers, or the real connection. */
export type SocketSink = {
  message(data: string | ArrayBuffer): void;
  close(code: number, reason: string): void;
};

type Listener = (event: any) => void;

export class HostWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = HostWebSocket.OPEN;
  readonly url = null;
  readonly protocol = "";
  readonly extensions = "";

  /** The other end; set by the pair. */
  peer!: HostWebSocket;
  /** Tags given to `acceptWebSocket`; `null` until an object accepts this end. */
  tags: string[] | null = null;
  /** When the object's automatic reply last answered this end. */
  autoResponseAt: Date | null = null;

  private sink: SocketSink | null = null;
  /** What arrived before anything was listening, in order. */
  private readonly waiting: Arrival[] = [];
  private attachment: unknown = null;
  private closedByUs = false;
  private closedByPeer = false;
  private listeners: Record<string, Listener[]> | null = null;

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.closedByUs) throw new TypeError("Can't call WebSocket send() after close().");
    // The other side has gone: there is nobody to read it.
    if (this.closedByPeer) return;
    this.peer.arrive({ data: typeof data === "string" ? data : bytesOf(data) });
  }

  close(code?: number, reason?: string): void {
    if (this.closedByUs) return;
    this.closedByUs = true;
    this.readyState = this.closedByPeer ? HostWebSocket.CLOSED : HostWebSocket.CLOSING;
    this.peer.arrive({ code: code ?? 1005, reason: reason ?? "" });
  }

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
  }

  deserializeAttachment(): unknown {
    return structuredClone(this.attachment);
  }

  /** Receive through listeners instead of an object's handlers, as a socket nothing hibernates does. */
  accept(): void {
    if (this.sink) throw new TypeError("This WebSocket was already accepted.");
    this.listeners = {};
    this.attach({
      message: (data) => this.dispatch("message", { data }),
      close: (code, reason) => {
        this.dispatch("close", { code, reason, wasClean: code !== 1006 });
        this.end();
      },
    });
  }

  addEventListener(type: string, listener: Listener): void {
    ((this.listeners ??= {})[type] ??= []).push(listener);
  }

  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners?.[type];
    if (list) this.listeners![type] = list.filter((entry) => entry !== listener);
  }

  /** Start delivering what arrives, beginning with what already has. */
  attach(sink: SocketSink): void {
    this.sink = sink;
    for (const arrival of this.waiting.splice(0)) this.hand(arrival);
  }

  /** Nothing more will happen on this end. */
  end(): void {
    this.closedByUs = true;
    this.closedByPeer = true;
    this.readyState = HostWebSocket.CLOSED;
  }

  private arrive(arrival: Arrival): void {
    if ("code" in arrival) {
      if (this.closedByPeer) return;
      this.closedByPeer = true;
      this.readyState = this.closedByUs ? HostWebSocket.CLOSED : HostWebSocket.CLOSING;
    } else if (this.closedByUs) {
      // This end has stopped listening.
      return;
    }
    if (this.sink) this.hand(arrival);
    else this.waiting.push(arrival);
  }

  private hand(arrival: Arrival): void {
    if ("code" in arrival) this.sink!.close(arrival.code, arrival.reason);
    else this.sink!.message(arrival.data);
  }

  private dispatch(type: string, event: Record<string, unknown>): void {
    for (const listener of this.listeners?.[type] ?? []) listener({ type, target: this, ...event });
  }
}

function bytesOf(data: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data.slice(0);
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

/** The pairs made while one `fetch` of an object runs. */
export const pairScope = new AsyncLocalStorage<{ pairs: HostWebSocketPair[] }>();

/** The end the HTTP request under way is to be upgraded to, once an object has answered `101`. */
export const upgradeScope = new AsyncLocalStorage<{ socket: HostWebSocket | null }>();

export class HostWebSocketPair {
  readonly 0 = new HostWebSocket();
  readonly 1 = new HostWebSocket();

  constructor() {
    this[0].peer = this[1];
    this[1].peer = this[0];
    pairScope.getStore()?.pairs.push(this);
  }
}

export class HostWebSocketRequestResponsePair {
  constructor(readonly request: string, readonly response: string) {}
}

/** What the server needs of a real connection to join it to an end. */
export type Connection = {
  send(data: string | ArrayBuffer): unknown;
  close(code?: number, reason?: string): unknown;
};

export type Joined = {
  /** A message from the real client. */
  message(data: string | Uint8Array): void;
  /** The real connection has closed. */
  closed(code: number, reason: string): void;
};

/**
 * Join the end an object returned to the connection that asked for it: what the
 * object sent meanwhile goes out first, then both directions are live.
 */
export function joinConnection(end: HostWebSocket, connection: Connection): Joined {
  let gone = false;
  end.attach({
    message(data) {
      if (!gone) connection.send(data);
    },
    close(code, reason) {
      if (gone) return;
      gone = true;
      // Codes a peer may not send (no status, abnormal closure) say only that it closed.
      if (code === 1005 || code === 1006 || code === 1015) connection.close();
      else connection.close(code, reason);
    },
  });
  return {
    message(data) {
      if (gone) return;
      try {
        end.send(typeof data === "string" ? data : (data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer));
      } catch {
        // The object closed its end while this was on the wire.
      }
    },
    closed(code, reason) {
      gone = true;
      end.close(code, reason);
    },
  };
}
