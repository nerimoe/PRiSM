/**
 * As much of MQTT 5 as a subscriber needs: the packets it sends and the
 * reading of those it gets. The platform gateway only cuts the stream into
 * packets and carries them; what they say is read here, in the Worker.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const string = (value: string): number[] => {
  const bytes = encoder.encode(value);
  return [bytes.length >> 8, bytes.length & 255, ...bytes];
};

const variable = (value: number): number[] => {
  const out: number[] = [];
  do {
    let byte = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) byte |= 128;
    out.push(byte);
  } while (value > 0);
  return out;
};

const packet = (first: number, body: number[]): Uint8Array => new Uint8Array([first, ...variable(body.length), ...body]);

/** CONNECT with a clean start, a user name and a password, and no properties. */
export function connectPacket(input: { clientId: string; username: string; password: string; keepAliveSeconds: number }): Uint8Array {
  return packet(0x10, [
    ...string("MQTT"), 5, 0xc2, input.keepAliveSeconds >> 8, input.keepAliveSeconds & 255, 0,
    ...string(input.clientId), ...string(input.username), ...string(input.password),
  ]);
}

/** SUBSCRIBE to every topic at one level of service. */
export function subscribePacket(packetId: number, topics: string[], qos: 0 | 1 | 2 = 0): Uint8Array {
  return packet(0x82, [packetId >> 8, packetId & 255, 0, ...topics.flatMap((topic) => [...string(topic), qos])]);
}

export const PINGREQ = new Uint8Array([0xc0, 0x00]);
/** The first byte of the answer to a PINGREQ. */
export const PINGRESP_TYPE = 0xd0;

const acknowledge = (first: number, packetId: number) => new Uint8Array([first, 2, packetId >> 8, packetId & 255]);
/** What a subscriber owes for a message of level 1, for one of level 2, and for the release that follows that. */
export const pubackPacket = (packetId: number) => acknowledge(0x40, packetId);
export const pubrecPacket = (packetId: number) => acknowledge(0x50, packetId);
export const pubcompPacket = (packetId: number) => acknowledge(0x70, packetId);

export type MqttPacket =
  | { type: "connack"; reasonCode: number }
  | { type: "suback"; packetId: number; reasonCodes: number[] }
  | { type: "publish"; topic: string; payload: Uint8Array; qos: 0 | 1 | 2; packetId?: number }
  | { type: "pubrel"; packetId: number }
  | { type: "disconnect"; reasonCode: number }
  | { type: "other"; packetType: number };

/** Reads one whole packet. A packet cut short or malformed reads as `other`. */
export function readPacket(bytes: Uint8Array): MqttPacket {
  const packetType = (bytes[0] ?? 0) >> 4;
  const other: MqttPacket = { type: "other", packetType };
  let at = 1;
  while (at < bytes.length && bytes[at]! & 128) at++;
  at++;
  const number = () => {
    let value = 0;
    for (let shift = 0; at < bytes.length; shift += 7) {
      const byte = bytes[at++]!;
      value += (byte & 127) << shift;
      if (!(byte & 128)) break;
    }
    return value;
  };
  const word = () => ((bytes[at++] ?? 0) << 8) | (bytes[at++] ?? 0);
  if (at > bytes.length) return other;
  switch (packetType) {
    case 2:
      return bytes.length >= at + 2 ? { type: "connack", reasonCode: bytes[at + 1]! } : other;
    case 3: {
      const qos = ((bytes[0]! >> 1) & 3) as 0 | 1 | 2;
      const length = word();
      if (qos > 2 || at + length > bytes.length) return other;
      const topic = decoder.decode(bytes.subarray(at, at + length));
      at += length;
      const packetId = qos > 0 ? word() : undefined;
      const properties = number();
      at += properties;
      if (at > bytes.length) return other;
      return { type: "publish", topic, payload: bytes.subarray(at), qos, ...(packetId !== undefined && { packetId }) };
    }
    case 6:
      return bytes.length >= at + 2 ? { type: "pubrel", packetId: word() } : other;
    case 9: {
      if (bytes.length < at + 3) return other;
      const packetId = word();
      const properties = number();
      at += properties;
      return { type: "suback", packetId, reasonCodes: [...bytes.subarray(at)] };
    }
    case 14:
      return { type: "disconnect", reasonCode: bytes[at] ?? 0 };
    default:
      return other;
  }
}
