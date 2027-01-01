import { nativeImage, type ContextMenuParams, type MenuItemConstructorOptions, type NativeImage } from "electron";
import { ANNOTATION_COLORS, ANNOTATION_COLOR_HEX, type AnnotationColor, MAX_QUOTE_CHARS, isAnnotatableUrl } from "../shared/annotations";
import { annotationColorNames } from "./annotation-service";
import { tr } from "./menu-i18n";

/** Whether the selection a page's menu opened on can be highlighted: text of a web page itself, not of a field or a frame in it. */
export function canHighlight(url: string, params: Pick<ContextMenuParams, "isEditable" | "selectionText">, inTopFrame: boolean): boolean {
  return inTopFrame && !params.isEditable && isAnnotatableUrl(url) && params.selectionText.trim().length > 0 && params.selectionText.length <= MAX_QUOTE_CHARS;
}

/** "Highlight" in the menu of a selection: its colours, and a note to write first (kept in yellow). */
export function highlightItem(highlight: (color: AnnotationColor, withNote: boolean) => void): MenuItemConstructorOptions {
  const names = annotationColorNames();
  return {
    label: tr("Highlight"),
    submenu: [
      ...ANNOTATION_COLORS.map((color) => ({ label: names[color], icon: colorDot(ANNOTATION_COLOR_HEX[color]), click: () => highlight(color, false) })),
      { type: "separator" },
      { label: tr("Note…"), click: () => highlight(ANNOTATION_COLORS[0], true) },
    ],
  };
}

/** A round swatch of a colour (#rrggbb), 16 px wide on screen. */
function colorDot(hex: string): NativeImage {
  const size = 32;
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const alpha = Math.min(1, Math.max(0, size / 2 - 1 - Math.hypot(x + 0.5 - size / 2, y + 0.5 - size / 2)));
      pixels.set([b * alpha, g * alpha, r * alpha, 255 * alpha], (y * size + x) * 4);
    }
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
}
