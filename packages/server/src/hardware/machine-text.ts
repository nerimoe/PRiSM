/**
 * Text files on arcade machines: often Shift-JIS or GBK, often CRLF. Edits are spliced into the
 * original bytes, so everything outside the replaced text stays exactly as it was.
 */

export const MACHINE_TEXT_ENCODINGS = [
  "utf-8",
  "shift_jis",
  "gb18030",
  "utf-16le",
  "utf-16be",
] as const;
export type MachineTextEncoding = (typeof MACHINE_TEXT_ENCODINGS)[number];

export type MachineText = {
  /** Includes the BOM, if the file has one. */
  text: string;
  encoding: MachineTextEncoding;
  /** False when the bytes are valid in more than one legacy encoding. */
  certain: boolean;
};

export type TextEdit = { oldText: string; newText: string; replaceAll?: boolean };

/** Tells a caller what is wrong with the file or the edit; safe to show. */
export class MachineTextError extends Error {}

export function base64ToBytes(value: string): Uint8Array {
  return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function tryDecode(bytes: Uint8Array, encoding: MachineTextEncoding): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function decodeMachineText(
  bytes: Uint8Array,
  requested?: MachineTextEncoding,
): MachineText {
  if (requested) {
    const text = tryDecode(bytes, requested);
    if (text === null) throw new MachineTextError(`文件不是有效的 ${requested} 文本`);
    return { text, encoding: requested, certain: true };
  }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    const encoding = bytes[0] === 0xff ? "utf-16le" : "utf-16be";
    const text = tryDecode(bytes, encoding);
    if (text !== null) return { text, encoding, certain: true };
  }
  if (bytes.includes(0)) throw new MachineTextError("这是二进制文件，不能按文本读取或修改");
  const utf8 = tryDecode(bytes, "utf-8");
  if (utf8 !== null) return { text: utf8, encoding: "utf-8", certain: true };
  const sjis = tryDecode(bytes, "shift_jis");
  const gbk = tryDecode(bytes, "gb18030");
  if (sjis === null && gbk === null) {
    throw new MachineTextError("认不出这个文件的文字编码，可能是二进制文件");
  }
  if (sjis === null) return { text: gbk!, encoding: "gb18030", certain: true };
  if (gbk === null) return { text: sjis, encoding: "shift_jis", certain: true };
  // Chinese read as Shift-JIS turns into half-width katakana; real Japanese has full-width kana.
  const japanese = /[ぁ-ヶ]/.test(sjis) && !/[\uff61-\uff9f]/.test(sjis);
  return japanese
    ? { text: sjis, encoding: "shift_jis", certain: false }
    : { text: gbk, encoding: "gb18030", certain: false };
}

const legacyMaps = new Map<string, Map<string, number>>();

/** Unicode to double-byte codes, read back from the platform's own decoder. */
function legacyMap(encoding: "shift_jis" | "gb18030"): Map<string, number> {
  const cached = legacyMaps.get(encoding);
  if (cached) return cached;
  const map = new Map<string, number>();
  const decoder = new TextDecoder(encoding);
  const leads: number[] = [];
  const last: number[] = [];
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    if (encoding === "shift_jis" && lead > 0x9f && (lead < 0xe0 || lead > 0xfc)) continue;
    // Windows writes the IBM extension codes, not their NEC-selected duplicates.
    (encoding === "shift_jis" && (lead === 0xed || lead === 0xee) ? last : leads).push(lead);
  }
  for (const lead of [...leads, ...last]) {
    const row: number[] = [];
    for (let trail = 0x40; trail <= 0xfe; trail++) row.push(lead, trail, 0x0a);
    decoder
      .decode(new Uint8Array(row))
      .split("\n")
      .forEach((char, index) => {
        if (char.length === 1 && char !== "\ufffd" && !map.has(char)) {
          map.set(char, (lead << 8) | (0x40 + index));
        }
      });
  }
  legacyMaps.set(encoding, map);
  return map;
}

export function encodeMachineText(text: string, encoding: MachineTextEncoding): Uint8Array {
  if (encoding === "utf-8") return new TextEncoder().encode(text);
  const out: number[] = [];
  if (encoding === "utf-16le" || encoding === "utf-16be") {
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (encoding === "utf-16le") out.push(unit & 0xff, unit >> 8);
      else out.push(unit >> 8, unit & 0xff);
    }
    return Uint8Array.from(out);
  }
  const map = legacyMap(encoding);
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) out.push(code);
    else if (encoding === "shift_jis" && code >= 0xff61 && code <= 0xff9f) {
      out.push(code - 0xff61 + 0xa1);
    } else {
      const pair = map.get(char);
      if (pair === undefined) {
        throw new MachineTextError(`文件是 ${encoding} 编码，写不了「${char}」这个字`);
      }
      out.push(pair >> 8, pair & 0xff);
    }
  }
  return Uint8Array.from(out);
}

/** Where each of the (ascending) text positions starts in the file. */
function byteOffsets(
  bytes: Uint8Array,
  encoding: MachineTextEncoding,
  positions: readonly number[],
): number[] {
  const offsets: number[] = [];
  let at = 0;
  let units = 0;
  for (const position of positions) {
    while (units < position && at < bytes.length) {
      const b = bytes[at]!;
      let size = 1;
      let width = 1;
      if (encoding === "utf-16le" || encoding === "utf-16be") size = 2;
      else if (encoding === "utf-8") {
        size = b < 0x80 ? 1 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4;
        if (size === 4) width = 2;
      } else if (encoding === "shift_jis") {
        if ((b >= 0x81 && b <= 0x9f) || (b >= 0xe0 && b <= 0xfc)) size = 2;
      } else if (b >= 0x81 && b <= 0xfe) {
        const four = bytes[at + 1]! >= 0x30 && bytes[at + 1]! <= 0x39;
        size = four ? 4 : 2;
        if (four && b >= 0x90) width = 2;
      }
      at += size;
      units += width;
    }
    if (units !== position) throw new MachineTextError("无法定位要修改的位置");
    offsets.push(at);
  }
  return offsets;
}

export function usesCrlf(text: string): boolean {
  return text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
}

function splice(
  bytes: Uint8Array,
  spans: readonly { from: number; to: number }[],
  insert: Uint8Array,
): Uint8Array {
  const removed = spans.reduce((sum, span) => sum + span.to - span.from, 0);
  const out = new Uint8Array(bytes.length - removed + insert.length * spans.length);
  let read = 0;
  let write = 0;
  for (const span of spans) {
    out.set(bytes.subarray(read, span.from), write);
    write += span.from - read;
    out.set(insert, write);
    write += insert.length;
    read = span.to;
  }
  out.set(bytes.subarray(read), write);
  return out;
}

/** Applies the edits in order. Nothing is returned unless every one of them matched. */
export function editMachineText(
  original: Uint8Array,
  source: MachineText,
  edits: readonly TextEdit[],
): { bytes: Uint8Array; replacements: number } {
  const crlf = usesCrlf(source.text);
  const lines = (value: string) => (crlf ? value.replace(/\r?\n/g, "\r\n") : value);
  let { text } = source;
  let bytes = original;
  let replacements = 0;
  edits.forEach((edit, index) => {
    const label = `第 ${index + 1} 处修改`;
    const oldText = lines(edit.oldText);
    const newText = lines(edit.newText);
    if (!oldText) throw new MachineTextError(`${label}没有给出原文`);
    const found: number[] = [];
    for (let at = text.indexOf(oldText); at !== -1; at = text.indexOf(oldText, at + oldText.length)) {
      found.push(at);
    }
    if (!found.length) throw new MachineTextError(`${label}的原文在文件里找不到，文件没有改动`);
    if (found.length > 1 && !edit.replaceAll) {
      throw new MachineTextError(`${label}的原文在文件里出现了 ${found.length} 次，请多带一些上下文，文件没有改动`);
    }
    const offsets = byteOffsets(
      bytes,
      source.encoding,
      found.flatMap((at) => [at, at + oldText.length]),
    );
    bytes = splice(
      bytes,
      found.map((_, i) => ({ from: offsets[i * 2]!, to: offsets[i * 2 + 1]! })),
      encodeMachineText(newText, source.encoding),
    );
    text = text.split(oldText).join(newText);
    replacements += found.length;
  });
  if (tryDecode(bytes, source.encoding) !== text) {
    throw new MachineTextError("修改后的内容核对不上，文件没有改动");
  }
  if (text === source.text) throw new MachineTextError("修改前后内容相同，文件没有改动");
  return { bytes, replacements };
}
