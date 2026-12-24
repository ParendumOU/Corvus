import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OmniboxKeys, keyEvents, type KeyEvent } from "../src/main/omnibox-keys";
import type { KeyInput } from "../src/shared/shortcuts";

const key = (k: string, mods: Partial<KeyInput> = {}): KeyInput => ({ type: "keyDown", key: k, code: "", control: false, meta: false, shift: false, alt: false, ...mods });

describe("keyEvents", () => {
  it("repeats characters and the keys that edit the address", () => {
    expect(keyEvents(key("a"), "win32")?.map((e) => e.type)).toEqual(["keyDown", "char", "keyUp"]);
    expect(keyEvents(key("Ñ", { shift: true }), "win32")?.[1]).toEqual({ type: "char", keyCode: "Ñ" });
    expect(keyEvents(key("Backspace"), "win32")?.map((e) => e.keyCode)).toEqual(["Backspace", "Backspace"]);
    expect(keyEvents(key("Enter"), "win32")?.[0]?.keyCode).toBe("Return");
  });

  it("takes AltGr on Windows and Option on macOS as typing, never a shortcut", () => {
    expect(keyEvents(key("@", { control: true, alt: true }), "win32")).not.toBeNull();
    expect(keyEvents(key("@", { alt: true }), "darwin")).not.toBeNull();
    expect(keyEvents(key("f", { alt: true }), "win32")).toBeNull();
    expect(keyEvents(key("c", { control: true }), "win32")).toBeNull();
    expect(keyEvents(key("c", { meta: true }), "darwin")).toBeNull();
  });

  it("leaves modifiers, dead keys, IME keys and key releases alone", () => {
    for (const k of ["Shift", "Dead", "Process", "Escape", "Tab"]) expect(keyEvents(key(k), "win32")).toBeNull();
    expect(keyEvents(key("a", { type: "keyUp" }), "win32")).toBeNull();
  });
});

describe("OmniboxKeys", () => {
  let sent: KeyEvent[];
  let loaded: boolean;
  let keys: OmniboxKeys;
  const typed = (): string => sent.filter((e) => e.type === "char").map((e) => e.keyCode).join("");

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    loaded = true;
    keys = new OmniboxKeys((e) => sent.push(e), () => loaded);
  });
  afterEach(() => vi.useRealTimers());

  it("holds nothing until the address bar is asked to take the caret", () => {
    expect(keys.take(key("a"))).toBe(false);
  });

  it("sends the keys in order once the field is ready, then lets the next ones through", () => {
    const request = keys.hold();
    for (const k of "abc") expect(keys.take(key(k))).toBe(true);
    expect(sent).toEqual([]);
    keys.ready(request);
    expect(typed()).toBe("abc");
    expect(keys.take(key("d"))).toBe(false);
  });

  it("waits for the last request when two came in a row", () => {
    const first = keys.hold();
    keys.take(key("a"));
    const second = keys.hold();
    keys.ready(first);
    expect(sent).toEqual([]);
    keys.ready(second);
    expect(typed()).toBe("a");
  });

  it("forgets the keys when the keyboard goes elsewhere", () => {
    const request = keys.hold();
    keys.take(key("a"));
    keys.drop();
    keys.ready(request);
    expect(sent).toEqual([]);
  });

  it("stops waiting for a field that never answers, but not while the chrome UI loads", () => {
    loaded = false;
    keys.hold();
    keys.take(key("a"));
    vi.advanceTimersByTime(6000);
    expect(sent).toEqual([]);
    loaded = true;
    vi.advanceTimersByTime(5000);
    expect(typed()).toBe("a");
  });
});
