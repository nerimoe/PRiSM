import net from "node:net";
import tls from "node:tls";
import type { Dial } from "./keeper.js";
import { mqttFramer } from "./framing.js";

/** Dialing outside Workers: the Bun server and tests. */
export const standardDial: Dial = (transport, events) => {
  if (transport.kind === "websocket") {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(transport.url);
      socket.binaryType = "arraybuffer";
      let open = false;
      socket.addEventListener("open", () => {
        open = true;
        resolve({ send: (frame) => socket.send(frame), close: () => socket.close() });
      });
      socket.addEventListener("message", (event) => {
        events.frame(typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer));
      });
      socket.addEventListener("close", (event) => {
        if (open) events.closed(`closed ${event.code}${event.reason ? ` ${event.reason}` : ""}`);
        else reject(new Error(`the WebSocket was not accepted (${event.code})`));
      });
      socket.addEventListener("error", () => {
        if (!open) reject(new Error("the WebSocket was not accepted"));
      });
    });
  }
  return new Promise((resolve, reject) => {
    let open = false;
    const ready = () => {
      open = true;
      resolve({
        send: (frame) => {
          socket.write(typeof frame === "string" ? frame : Buffer.from(frame));
        },
        close: () => socket.destroy(),
      });
    };
    const socket = transport.tls
      ? tls.connect({ host: transport.host, port: transport.port, servername: transport.host }, ready)
      : net.connect({ host: transport.host, port: transport.port }, ready);
    const hand = transport.framing === "mqtt"
      ? mqttFramer(events.frame, (reason) => {
          events.closed(reason);
          socket.destroy();
        })
      : events.frame;
    socket.on("data", (chunk: Buffer) => hand(new Uint8Array(chunk)));
    socket.on("error", (error) => {
      if (!open) reject(error);
    });
    socket.on("close", () => {
      if (open) events.closed("the connection ended");
    });
  });
};
