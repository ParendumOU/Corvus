import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ nativeImage: { createFromBitmap: (pixels: Buffer, size: object) => ({ pixels, size }) } }));

import type { MenuItemConstructorOptions } from "electron";
import { canHighlight, highlightItem } from "../src/main/highlight-menu";
import { setMenuLanguage } from "../src/main/menu-i18n";
import { ANNOTATION_COLORS, MAX_QUOTE_CHARS } from "../src/shared/annotations";

const items = (highlight = vi.fn()): MenuItemConstructorOptions[] => highlightItem(highlight).submenu as MenuItemConstructorOptions[];

describe("Highlight in the right-click menu", () => {
  afterEach(() => setMenuLanguage(() => "en"));

  it("is there for a selection of a web page's own text only", () => {
    const params = { isEditable: false, selectionText: "Ravens solve puzzles" };
    expect(canHighlight("https://example.com/", params, true)).toBe(true);
    expect(canHighlight("https://example.com/", { ...params, selectionText: "  " }, true)).toBe(false);
    expect(canHighlight("https://example.com/", { ...params, isEditable: true }, true)).toBe(false);
    expect(canHighlight("https://example.com/", params, false)).toBe(false);
    expect(canHighlight("corvus://settings/", params, true)).toBe(false);
    expect(canHighlight("https://example.com/", { ...params, selectionText: "a".repeat(MAX_QUOTE_CHARS + 1) }, true)).toBe(false);
  });

  it("offers every colour and a note, in Corvus's language", () => {
    expect(highlightItem(vi.fn()).label).toBe("Highlight");
    expect(items().map((i) => i.label)).toEqual(["Yellow", "Green", "Blue", "Pink", "Orange", undefined, "Note…"]);
    setMenuLanguage(() => "es");
    expect(highlightItem(vi.fn()).label).toBe("Subrayar");
    expect(items().map((i) => i.label)).toEqual(["Amarillo", "Verde", "Azul", "Rosa", "Naranja", undefined, "Nota…"]);
  });

  it("highlights in the colour picked, and asks for the note first", () => {
    const highlight = vi.fn();
    for (const item of items(highlight)) (item.click as (() => void) | undefined)?.();
    expect(highlight.mock.calls).toEqual([...ANNOTATION_COLORS.map((color) => [color, false]), ["yellow", true]]);
  });
});
