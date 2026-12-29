import type { Frame, Matcher } from "./contract.js";

/**
 * Cuts a byte stream into MQTT control packets: a type byte, a length of one
 * to four bytes with seven bits each, and that many bytes. This is all the
 * gateway knows of MQTT; what a packet means is the owner's business.
 */
export function mqttFramer(onPacket: (packet: Uint8Array) => void, onError: (reason: string) => void) {
  let held: Uint8Array = new Uint8Array(0);
  return (chunk: Uint8Array) => {
    if (held.length) {
      const joined = new Uint8Array(held.length + chunk.length);
      joined.set(held);
      joined.set(chunk, held.length);
      held = joined;
    } else {
      held = chunk;
    }
    for (;;) {
      if (held.length < 2) return;
      let length = 0;
      let used = 1;
      let complete = false;
      for (let shift = 0; used < held.length && used <= 4; shift += 7) {
        const byte = held[used++]!;
        length += (byte & 127) << shift;
        if (!(byte & 128)) {
          complete = true;
          break;
        }
      }
      if (!complete) {
        if (used > 4) {
          held = new Uint8Array(0);
          onError("a packet length longer than four bytes");
        }
        return;
      }
      const total = used + length;
      if (held.length < total) return;
      onPacket(held.slice(0, total));
      held = held.subarray(total);
    }
  };
}

const utf8 = new TextDecoder();

export function matches(frame: Frame, matcher: Matcher): boolean {
  if (matcher.includes !== undefined) {
    const text = typeof frame === "string" ? frame : utf8.decode(frame);
    if (!text.includes(matcher.includes)) return false;
  }
  for (const [offset, value] of matcher.bytes ?? []) {
    const actual = typeof frame === "string" ? frame.charCodeAt(offset) : frame[offset];
    if (actual !== value) return false;
  }
  return true;
}
