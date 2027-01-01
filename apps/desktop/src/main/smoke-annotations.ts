import type http from "node:http";
import { Menu, type WebContents } from "electron";
import type { Annotation } from "../shared/annotations";
import type { AppContext } from "./context";
import { tr } from "./menu-i18n";
import type { BrowserWindowCtl } from "./window";

interface SmokeCtx {
  url: string;
  win: BrowserWindowCtl;
  check: (name: string, ok: boolean, detail?: unknown) => void;
  capture: (name: string, wc: WebContents) => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Polls every 150 ms, up to about 15 s by default: a busy machine is slow, and a check that holds returns at once. */
async function poll(fn: () => boolean | Promise<boolean>, tries = 100): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return true;
    await delay(150);
  }
  return fn();
}

/** The first value of `fn` that is not null, polled like poll(); null when none came. */
async function pollValue<T>(fn: () => Promise<T | null>, tries = 100): Promise<T | null> {
  for (let i = 0; i < tries; i++) {
    const value = await fn();
    if (value !== null) return value;
    await delay(150);
  }
  return fn();
}

/**
 * Drives page annotations headlessly: a seeded highlight (anchored to text that exists on the page)
 * is re-anchored and rendered on revisit while an orphaned one is skipped; the manager page lists it
 * grouped by page; deleting it live-clears the in-page highlight.
 */
export async function runAnnotationsSmoke(ctx: AppContext, { url, win, check, capture }: SmokeCtx): Promise<void> {
  const store = win.profile.annotations;
  const matching = store.add({
    url,
    pageTitle: "Smoke",
    color: "yellow",
    note: "a highlighted phrase",
    anchor: { quote: "Hello from the smoke test.", prefix: "", suffix: "" },
  });
  const orphan = store.add({
    url,
    pageTitle: "Smoke",
    color: "green",
    note: "",
    anchor: { quote: "this text is not on the page at all", prefix: "", suffix: "" },
  });
  check("annotation store add", Boolean(matching && orphan) && store.forUrl(url).length === 2, store.forUrl(url).length);

  const tab = win.createTab(url);
  const wc = tab.view.webContents;
  await poll(() => !wc.isDestroyed() && wc.getURL().startsWith(url.replace(/\/$/, "")) && !tab.loading);
  await delay(300);

  const applied = await poll(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === "1");
  const appliedCount = await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')");
  check("saved highlight re-anchors on revisit, orphan skipped", applied && appliedCount === "1", appliedCount);
  await capture("annotations-page", wc);

  const manager = win.createTab("corvus://annotations");
  const listed = await poll(async () =>
    manager.view.webContents
      .executeJavaScript(`Boolean(window.corvusInternal) && Boolean(document.querySelector(".anno-quote")) && document.body.innerText.includes("Hello from the smoke test")`)
      .then((v) => v === true, () => false),
  );
  check("corvus://annotations lists the highlight", listed, listed);
  await capture("annotations", manager.view.webContents);

  store.remove(matching!.id);
  const cleared = await poll(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === "0");
  check("deleting an annotation live-clears its highlight", cleared, await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')"));

  store.remove(orphan!.id);

  await runHighlightSmoke(url, win, check, capture);
}

/** A page whose Content-Security-Policy refuses style elements, as many sites and local tools do. */
const CSP_PAGE = `<!doctype html><html><head><title>Strict page</title></head><body>
<p style="margin:260px 40px 0;font:20px sans-serif" id="quote">Ravens solve puzzles and remember faces.</p>
<p style="margin:40px;font:20px sans-serif" id="other">Crows use tools.</p>
</body></html>`;

export function serveAnnotationsSmokeRoute(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if ((req.url ?? "/").split("?")[0] !== "/annotations-csp") return false;
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": "default-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'",
  });
  res.end(CSP_PAGE);
  return true;
}

/** Where the yellow swatch of a highlight's box is on the page (its pixels, in CSS px), or null when there is none. */
export async function yellowBox(wc: WebContents): Promise<{ top: number; bottom: number; count: number } | null> {
  const image = await wc.capturePage();
  const { width, height } = image.getSize();
  const scale = width / Math.max(1, (await wc.executeJavaScript("innerWidth")) as number);
  const bitmap = image.toBitmap();
  const [r, g, b] = [0xff, 0xf1, 0x8c];
  let top = Infinity;
  let bottom = -1;
  let count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      if (Math.abs((bitmap[i + 2] ?? 0) - r) < 6 && Math.abs((bitmap[i + 1] ?? 0) - g) < 6 && Math.abs((bitmap[i] ?? 0) - b) < 6) {
        count++;
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return count > 0 ? { top: top / scale, bottom: bottom / scale, count } : null;
}

/** Selects the page's quote with the mouse, as a person does (press, drag, release). */
export async function dragSelect(wc: WebContents): Promise<{ top: number }> {
  const rect = (await wc.executeJavaScript(
    "(() => { const r = document.getElementById('quote').firstChild; const range = document.createRange(); range.selectNodeContents(r); const b = range.getBoundingClientRect(); return { left: b.left, right: b.right, top: b.top, mid: b.top + b.height / 2 }; })()",
  )) as { left: number; right: number; top: number; mid: number };
  const y = Math.round(rect.mid);
  wc.sendInputEvent({ type: "mouseMove", x: Math.round(rect.left) + 1, y });
  wc.sendInputEvent({ type: "mouseDown", x: Math.round(rect.left) + 1, y, button: "left", clickCount: 1 });
  for (let x = Math.round(rect.left) + 20; x < rect.right; x += 40) wc.sendInputEvent({ type: "mouseMove", x, y, button: "left" });
  wc.sendInputEvent({ type: "mouseMove", x: Math.round(rect.right) - 1, y, button: "left" });
  wc.sendInputEvent({ type: "mouseUp", x: Math.round(rect.right) - 1, y, button: "left", clickCount: 1 });
  return { top: rect.top };
}

/** A click as a person does it, `times` in a row (2: a double click). */
export async function clickAt(wc: WebContents, at: { x: number; y: number }, opts: { times?: number; button?: "left" | "right" } = {}): Promise<void> {
  const button = opts.button ?? "left";
  wc.sendInputEvent({ type: "mouseMove", ...at });
  for (let clickCount = 1; clickCount <= (opts.times ?? 1); clickCount++) {
    wc.sendInputEvent({ type: "mouseDown", ...at, button, clickCount });
    wc.sendInputEvent({ type: "mouseUp", ...at, button, clickCount });
  }
}

/** The middle of an element's text, in CSS px. */
export async function textAt(wc: WebContents, id: string): Promise<{ x: number; y: number }> {
  return (await wc.executeJavaScript(
    `(() => { const range = document.createRange(); range.selectNodeContents(document.getElementById(${JSON.stringify(id)})); const b = range.getBoundingClientRect(); return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }; })()`,
  )) as { x: number; y: number };
}

/**
 * Selecting text opens nothing, however it is done; a highlight starts in the right-click menu of the
 * selection, with a colour or a note; a click on it opens its box. On a page whose CSP refuses style
 * elements, where that box once showed unstyled in the top-left corner.
 */
async function runHighlightSmoke(url: string, win: BrowserWindowCtl, check: SmokeCtx["check"], capture: SmokeCtx["capture"]): Promise<void> {
  const store = win.profile.annotations;
  const tab = win.createTab(`${url}annotations-csp`);
  const wc = tab.view.webContents;
  // The page's menu is native: keep the one it asks for instead of showing it.
  const menus: Menu[] = [];
  const popup = Menu.prototype.popup;
  Menu.prototype.popup = function (this: Menu) {
    menus.push(this);
  };
  const selected = (): Promise<string> => wc.executeJavaScript("String(getSelection())") as Promise<string>;
  const unselect = (): Promise<unknown> => wc.executeJavaScript("getSelection().removeAllRanges()");
  const saved = (): Annotation[] => store.forUrl(wc.getURL());
  /** Right-clicks the selected quote and picks an item of its Highlight submenu. */
  const pick = async (label: string): Promise<string[]> => {
    menus.length = 0;
    await clickAt(wc, await textAt(wc, "quote"), { button: "right" });
    await poll(() => menus.length > 0);
    const items = menus[0]?.items.find((i) => i.label === tr("Highlight"))?.submenu?.items ?? [];
    items.find((i) => i.label === label)?.click();
    return items.filter((i) => i.type !== "separator").map((i) => i.label);
  };
  try {
    await poll(() => !wc.isDestroyed() && wc.getURL().endsWith("/annotations-csp") && !tab.loading);
    await delay(500);
    const quote = await textAt(wc, "quote");

    const boxes: Record<string, unknown> = {};
    const nothingOpens = async (how: string, select: () => Promise<unknown>): Promise<void> => {
      await unselect();
      await select();
      const text = (await poll(async () => (await selected()).length > 0)) ? await selected() : "";
      await delay(600);
      boxes[how] = { text, box: await yellowBox(wc) };
    };
    await nothingOpens("drag", () => dragSelect(wc));
    await nothingOpens("double click", () => clickAt(wc, quote, { times: 2 }));
    await nothingOpens("triple click", () => clickAt(wc, quote, { times: 3 }));
    await nothingOpens("keyboard", async () => {
      wc.focus();
      for (const type of ["keyDown", "keyUp"] as const) wc.sendInputEvent({ type, keyCode: "A", modifiers: [process.platform === "darwin" ? "meta" : "control"] });
    });
    check("selecting text opens nothing (drag, double and triple click, keyboard)", Object.values(boxes).every((b) => (b as { text: string; box: unknown }).text.length > 0 && (b as { box: unknown }).box === null), boxes);
    await capture("annotations-selection", wc);

    await unselect();
    menus.length = 0;
    await clickAt(wc, quote, { button: "right" });
    await poll(() => menus.length > 0);
    // A right click selects the word under it on some systems: only a menu with no selection counts.
    const bare = (await selected()) === "" && Boolean(menus[0]?.items.some((i) => i.label === tr("Highlight")));
    await dragSelect(wc);
    const offered = await pick(tr("Green"));
    const green = await poll(() => saved().length === 1);
    check(
      "the right-click menu of a selection highlights it in a colour, and only of a selection",
      !bare && green && saved()[0]!.color === "green" && saved()[0]!.note === "" && saved()[0]!.anchor.quote.startsWith("Ravens solve") && offered.join() === [tr("Yellow"), tr("Green"), tr("Blue"), tr("Pink"), tr("Orange"), tr("Note…")].join(),
      { bare, offered, saved: saved() },
    );
    await poll(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === "1");

    await clickAt(wc, quote);
    const box = await pollValue(() => yellowBox(wc));
    check("a click on a saved highlight opens its box, styled under a strict CSP and next to it", box !== null && Math.abs(box.top - quote.y) < 200 && box.bottom - box.top <= 24, { box, quote });
    await capture("annotations-box", wc);
    // Empty parts of the page whose nearest text is the highlight: above it, and on either side of its line.
    const beside: unknown[] = [];
    for (const at of [{ x: 5, y: 5 }, { x: 5, y: quote.y }, { x: 900, y: quote.y }]) {
      await clickAt(wc, at);
      await delay(400);
      beside.push(await yellowBox(wc));
    }
    check("a click beside a highlight closes its box and opens none", beside.every((b) => b === null), beside);
    await unselect();
    await dragSelect(wc);
    await delay(600);
    check("selecting highlighted text opens nothing", (await selected()).length > 0 && (await yellowBox(wc)) === null, { selected: await selected(), box: await yellowBox(wc) });

    store.remove(saved()[0]!.id);
    await poll(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === "0");
    // A drag that starts on selected text would move that text, not select.
    await unselect();
    await dragSelect(wc);
    wc.focus();
    await pick(tr("Note…"));
    await delay(600);
    const unsaved = saved().length;
    await wc.insertText("Clever birds");
    await capture("annotations-note", wc);
    // From the field past Cancel to Save, with the keyboard.
    for (const keyCode of ["Tab", "Tab", "Space"]) for (const type of ["keyDown", "char", "keyUp"] as const) if (type !== "char" || keyCode === "Space") wc.sendInputEvent({ type, keyCode: type === "char" ? " " : keyCode });
    await poll(() => saved().length === 1);
    check("a note from the menu is written next to the selection and kept with its highlight", unsaved === 0 && saved()[0]?.note === "Clever birds" && saved()[0]?.color === "yellow", { unsaved, saved: saved() });

    win.markAgent(tab.id);
    await delay(100);
    await unselect();
    store.update(saved()[0]!.id, { color: "green" });
    await delay(300);
    win.markAgent(tab.id);
    await clickAt(wc, quote);
    await delay(500);
    check("an AI agent's click opens no highlight's box", (await yellowBox(wc)) === null);
  } finally {
    Menu.prototype.popup = popup;
    for (const a of saved()) store.remove(a.id);
    win.closeTab(tab.id);
  }
}
