import { expect, test } from "bun:test";
import {
  decodeMachineText,
  editMachineText,
  encodeMachineText,
  MACHINE_TEXT_ENCODINGS,
  type MachineTextEncoding,
} from "../src/hardware/machine-text.js";

const edit = (bytes: Uint8Array, encoding: MachineTextEncoding | undefined, ...edits: { oldText: string; newText: string; replaceAll?: boolean }[]) =>
  editMachineText(bytes, decodeMachineText(bytes, encoding), edits);

test("edits keep the encoding and the bytes around them", () => {
  for (const encoding of MACHINE_TEXT_ENCODINGS) {
    const before = "; 設定ソ\r\n[io]\r\nname=音撃\r\nenable=0\r\n";
    const text = encoding === "gb18030" ? "; 设置\r\n[io]\r\nname=音击\r\nenable=0\r\n" : before;
    const out = edit(encodeMachineText(text, encoding), encoding, { oldText: "enable=0", newText: "enable=1" });
    expect(new TextDecoder(encoding).decode(out.bytes)).toBe(text.replace("enable=0", "enable=1"));
  }
});

test("legacy double-byte text round-trips for every character the decoder knows", () => {
  for (const encoding of ["shift_jis", "gb18030"] as const) {
    const decoder = new TextDecoder(encoding, { fatal: true });
    let count = 0;
    for (let lead = 0x81; lead <= 0xfe; lead++) for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (encoding === "shift_jis" && ((lead > 0x9f && lead < 0xe0) || lead > 0xfc)) continue;
      let text: string;
      try { text = decoder.decode(new Uint8Array([lead, trail])); } catch { continue; }
      if (text.length !== 1) continue;
      count++;
      if (decoder.decode(encodeMachineText(text, encoding)) !== text) throw new Error(`${encoding} ${text}`);
    }
    expect(count).toBeGreaterThan(6000);
  }
  expect([...encodeMachineText("ｱ表～", "shift_jis")]).toEqual([0xb1, 0x95, 0x5c, 0x81, 0x60]);
});

test("splices around four-byte GB18030 and duplicate Shift-JIS codes without touching them", () => {
  const gb = new Uint8Array([0x81, 0x30, 0x81, 0x30, 0x94, 0x39, 0xda, 0x33, 0x61, 0x3d, 0x30]);
  expect([...edit(gb, "gb18030", { oldText: "a=0", newText: "a=1" }).bytes]).toEqual([...gb.slice(0, -1), 0x31]);
  // 0xED40 is the NEC-selected twin of 0xFA5C; it must not be rewritten to the other code.
  const sjis = new Uint8Array([0xed, 0x40, 0x61, 0x3d, 0x30]);
  expect([...edit(sjis, "shift_jis", { oldText: "a=0", newText: "a=1" }).bytes]).toEqual([0xed, 0x40, 0x61, 0x3d, 0x31]);
});

test("a BOM and emoji survive, and Windows line endings follow the file", () => {
  const text = "\ufeff😀 a\r\nb\r\n";
  const out = edit(encodeMachineText(text, "utf-8"), undefined, { oldText: "a\nb", newText: "c\nd\ne" });
  expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(out.bytes)).toBe("\ufeff😀 c\r\nd\r\ne\r\n");
});

test("edits that do not match exactly once are refused", () => {
  const bytes = encodeMachineText("a=1\na=1\n", "utf-8");
  expect(() => edit(bytes, undefined, { oldText: "b", newText: "c" })).toThrow("找不到");
  expect(() => edit(bytes, undefined, { oldText: "a=1", newText: "a=2" })).toThrow("2 次");
  expect(() => edit(bytes, undefined, { oldText: "a=1", newText: "a=1", replaceAll: true })).toThrow("相同");
  expect(edit(bytes, undefined, { oldText: "a=1", newText: "a=2", replaceAll: true }).replacements).toBe(2);
  expect(() => edit(encodeMachineText("名前", "shift_jis"), "shift_jis", { oldText: "名", newText: "😀" })).toThrow("写不了");
});

test("detects encodings and says when it is guessing", () => {
  expect(decodeMachineText(encodeMachineText("ゲームの設定", "shift_jis"))).toMatchObject({ encoding: "shift_jis", text: "ゲームの設定" });
  expect(decodeMachineText(encodeMachineText("启动游戏设置", "gb18030"))).toMatchObject({ encoding: "gb18030", text: "启动游戏设置" });
  expect(decodeMachineText(new Uint8Array([0xff, 0xfe, 0x61, 0]))).toMatchObject({ encoding: "utf-16le", certain: true });
  expect(() => decodeMachineText(new Uint8Array([0x4d, 0x5a, 0, 1]))).toThrow("二进制");
});
