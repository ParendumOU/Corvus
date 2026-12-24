import type { WebContents } from "electron";
import { isNewTabUrl } from "../shared/internal-urls";
import type { AppContext } from "./context";
import type { UxSmokeHelpers } from "./smoke-ux";
import type { BrowserWindowCtl, TabRuntime } from "./window";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(25);
  }
  return false;
}

const js = <T>(wc: WebContents, expr: string): Promise<T | null> => (wc.executeJavaScript(expr) as Promise<T>).catch(() => null);

interface Field {
  value: string;
  start: number;
  end: number;
  focused: boolean;
}

const FIELD = `(() => { const i = document.querySelector('.omni-input');
  return i && { value: i.value, start: i.selectionStart, end: i.selectionEnd, focused: document.activeElement === i && document.hasFocus() }; })()`;

/** The keys as the person's keyboard sends them: to whichever view of the window has the focus. */
function sendKey(win: BrowserWindowCtl, key: string, modifiers: Array<"control" | "meta"> = []): void {
  const views = [win.chrome.webContents, ...win.tabRuntimes().map((t) => t.view.webContents)];
  const target = views.find((wc) => !wc.isDestroyed() && wc.isFocused());
  if (!target) return;
  target.sendInputEvent({ type: "keyDown", keyCode: key, modifiers });
  if (key.length === 1 && modifiers.length === 0) target.sendInputEvent({ type: "char", keyCode: key });
  target.sendInputEvent({ type: "keyUp", keyCode: key, modifiers });
}

/** Gaps of a fast typist, with the overlaps and bursts of a real one (ms). */
const GAPS = [4, 18, 35, 9, 60, 1, 27, 14, 45, 7];

/** Matches no site of the smoke's history, so nothing is completed after it. */
const TEXT = "zq caret stays here";

async function typeFast(win: BrowserWindowCtl, text: string, round = 0): Promise<void> {
  for (const [i, ch] of [...text].entries()) {
    sendKey(win, ch);
    await sleep(GAPS[(i + round) % GAPS.length]!);
  }
}

/** The field shows the text, with the caret after it, and stays so once everything late has arrived. */
async function settled(win: BrowserWindowCtl, text: string): Promise<{ ok: boolean; field: Field | null }> {
  const chrome = win.chrome.webContents;
  const right = (f: Field | null): boolean => f !== null && f.value === text && f.start === text.length && f.end === text.length && f.focused;
  await until(async () => right(await js<Field>(chrome, FIELD)), 2500);
  const tab = win.activeTab();
  if (tab) await until(() => !tab.view.webContents.isLoading());
  await js(chrome, "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  const field = await js<Field>(chrome, FIELD);
  return { ok: right(field), field };
}

const newTabReady = (tab: TabRuntime | undefined): Promise<boolean> =>
  until(async () => Boolean(tab && isNewTabUrl(tab.url) && !tab.view.webContents.isLoading() && (await js<boolean>(tab.view.webContents, "Boolean(document.querySelector('.nt-search'))"))));

/**
 * Typing in the address bar from the moment a new tab opens: every key lands in order at the caret,
 * whatever arrives late (the tab's state, focus the page takes by itself, a busy chrome UI).
 */
export async function runOmniboxTypingSmoke(ctx: AppContext, h: UxSmokeHelpers): Promise<void> {
  const { url, check } = h;
  const win = ctx.windows.open(h.win.profile.profile.id);
  await until(() => win.chrome.webContents.isFocused());
  await typeFast(win, TEXT);
  const fresh = await settled(win, TEXT);
  check("typing in a new tab: a new window, while its address bar is still loading", fresh.ok, fresh.field);

  const chrome = win.chrome.webContents;
  const web = win.createTab(`${url}ux-plain?typing`);
  await until(() => !web.view.webContents.isLoading());
  const mod = process.platform === "darwin" ? "meta" : "control";

  const fromPage = async (): Promise<void> => {
    for (const tab of win.tabRuntimes()) if (tab.id !== web.id) win.closeTab(tab.id);
    win.activate(web.id);
    web.view.webContents.focus();
    await until(async () => web.view.webContents.isFocused() && (await js<string>(chrome, "document.querySelector('.omni-input')?.value ?? ''"))!.includes("typing"));
  };
  const rounds = async (name: string, run: (round: number) => Promise<string | void>, count = 6): Promise<void> => {
    const failed: unknown[] = [];
    for (let round = 0; round < count; round++) {
      await fromPage();
      const text = (await run(round)) ?? TEXT;
      const result = await settled(win, text);
      if (!result.ok) failed.push({ round, expected: text, ...result.field });
    }
    check(`typing in a new tab: ${name}`, failed.length === 0, failed);
  };
  const openTab = async (round: number): Promise<void> => {
    sendKey(win, "T", [mod]);
    await until(() => chrome.isFocused());
    await sleep(GAPS[round % GAPS.length]!);
  };

  await rounds("Ctrl+T in a page", async (round) => {
    await openTab(round);
    await typeFast(win, TEXT, round);
  }, 10);

  await rounds("Ctrl+T with text already typed in the address bar", async (round) => {
    win.focusOmnibox();
    await until(async () => (await js<Field>(chrome, FIELD))?.focused === true);
    await typeFast(win, "left over", round);
    await openTab(round);
    await typeFast(win, TEXT, round);
  });

  await rounds("the + button", async (round) => {
    const before = win.tabIds().length;
    const at = (await js<{ x: number; y: number }>(chrome, "(() => { const r = document.querySelector('.new-tab-btn').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()"))!;
    chrome.focus();
    chrome.sendInputEvent({ type: "mouseDown", ...at, button: "left", clickCount: 1 });
    chrome.sendInputEvent({ type: "mouseUp", ...at, button: "left", clickCount: 1 });
    await until(() => win.tabIds().length > before);
    await typeFast(win, TEXT, round);
  });

  // The new tab's state reaches the chrome UI in the middle of the typing, or after it.
  const send = chrome.send.bind(chrome);
  await rounds("its state arrives late", async (round) => {
    chrome.send = (channel, ...args) => {
      if ((args[0] as { kind?: string } | undefined)?.kind === "state") setTimeout(() => !chrome.isDestroyed() && send(channel, ...args), 60 + round * 90);
      else send(channel, ...args);
    };
    try {
      await openTab(round);
      await typeFast(win, TEXT, round);
      await sleep(60 + round * 90);
    } finally {
      chrome.send = send;
    }
  });

  await rounds("the chrome UI is busy while it opens", async (round) => {
    void js(chrome, `(() => { const end = performance.now() + ${100 + round * 60}; while (performance.now() < end); })()`);
    await openTab(round);
    await typeFast(win, TEXT, round);
  });

  // A window activating late hands focus to its page by itself, in the middle of the typing.
  await rounds("the page takes the focus by itself while typing", async (round) => {
    await openTab(round);
    const cut = 2 + round;
    await typeFast(win, TEXT.slice(0, cut), round);
    const tab = win.activeTab();
    await newTabReady(tab);
    tab?.view.webContents.focus();
    await typeFast(win, TEXT.slice(cut), round);
  });

  await runOmniboxEditingSmoke(h, win, web, fromPage);
  win.close();
  await until(() => !ctx.windows.all().includes(win));
}

/** What the address bar does with the caret otherwise: selecting on a click or a tab switch, editing in the middle, IME, Escape, a completion. */
async function runOmniboxEditingSmoke(h: UxSmokeHelpers, win: BrowserWindowCtl, web: TabRuntime, fromPage: () => Promise<void>): Promise<void> {
  const chrome = win.chrome.webContents;
  const read = (): Promise<Field | null> => js<Field>(chrome, FIELD);
  const shows = async (name: string, ok: (f: Field) => boolean): Promise<void> => {
    const good = async (): Promise<boolean> => {
      const f = await read();
      return f !== null && ok(f);
    };
    const reached = await until(good, 3000);
    // Two frames later it still holds: nothing moved the caret afterwards.
    await js(chrome, "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
    h.check(`address bar: ${name}`, reached && (await good()), await read());
  };
  const allOf = (part: string) => (f: Field): boolean => f.focused && f.value.includes(part) && f.start === 0 && f.end === f.value.length;
  const click = async (): Promise<void> => {
    const at = (await js<{ x: number; y: number }>(chrome, "(() => { const r = document.querySelector('.omni-input').getBoundingClientRect(); return { x: Math.round(r.left + 40), y: Math.round(r.top + r.height / 2) }; })()"))!;
    chrome.focus();
    chrome.sendInputEvent({ type: "mouseDown", ...at, button: "left", clickCount: 1 });
    chrome.sendInputEvent({ type: "mouseUp", ...at, button: "left", clickCount: 1 });
  };
  const suggested = (text: string): Promise<boolean> => until(async () => (await js<boolean>(chrome, `(document.querySelector('.omni-suggestions')?.textContent ?? '').includes(${JSON.stringify(text)})`)) === true, 3000);

  await fromPage();
  await click();
  await shows("a click on a page's address selects all of it", allOf("typing"));

  await typeFast(win, "zq midle");
  await suggested("zq midle");
  for (let i = 0; i < 3; i++) sendKey(win, "Left");
  await typeFast(win, "d");
  await suggested("zq middle");
  await shows("a key in the middle of the text leaves the caret there", (f) => f.value === "zq middle" && f.start === 6 && f.end === 6);

  sendKey(win, "Escape");
  await shows("Escape with suggestions open brings the page's address back", (f) => f.focused && f.value.includes("typing"));
  sendKey(win, "Escape");
  h.check("address bar: Escape again gives the keyboard to the page", await until(() => web.view.webContents.isFocused()));

  const other = win.createTab(`${h.url}ux-plain?second`, { activate: false });
  await until(() => !other.view.webContents.isLoading());
  await click();
  await shows("focused before a tab switch", allOf("typing"));
  win.activate(other.id);
  win.focusOmnibox();
  await shows("a tab switch with nothing typed selects the new tab's address", allOf("second"));

  // Text typed before the page is clicked does not come back with the keyboard.
  await typeFast(win, "zq gone");
  other.view.webContents.focus();
  other.view.webContents.sendInputEvent({ type: "mouseDown", x: 20, y: 300, button: "left", clickCount: 1 });
  other.view.webContents.sendInputEvent({ type: "mouseUp", x: 20, y: 300, button: "left", clickCount: 1 });
  await shows("a click in the page ends the typing and shows its address", (f) => !f.focused && f.value.includes("second"));

  // An IME composes at the end of the text while suggestions for it arrive.
  win.focusOmnibox();
  await shows("focused before composing", allOf("second"));
  await typeFast(win, "zq ");
  chrome.debugger.attach("1.3");
  try {
    for (const text of ["n", "ni", "に", "にほ", "にほn", "にほん"]) {
      await chrome.debugger.sendCommand("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
      await sleep(30);
    }
    await suggested("zq にほん");
    await chrome.debugger.sendCommand("Input.insertText", { text: "日本" });
  } finally {
    chrome.debugger.detach();
  }
  await shows("IME text lands once, with the caret after it", (f) => f.value === "zq 日本" && f.start === 5 && f.end === 5);

  // The completion: Right accepts it, Backspace takes it away.
  const history = win.profile.history;
  history.recordVisit("https://caret-smoke.example.com/", "Caret smoke", true);
  const seeded = history.all().filter((e) => e.url.includes("caret-smoke")).map((e) => e.id);
  const site = "caret-smoke.example.com";
  try {
    for (const [key, name, ok] of [
      ["Right", "Right accepts the completion", (f: Field) => f.value === site && f.start === site.length && f.end === site.length],
      ["End", "End accepts the completion", (f: Field) => f.value === site && f.start === site.length && f.end === site.length],
      ["Backspace", "Backspace takes the completion away", (f: Field) => f.value === "caret-s" && f.start === 7 && f.end === 7],
    ] as const) {
      await fromPage();
      sendKey(win, "T", [process.platform === "darwin" ? "meta" : "control"]);
      await until(() => chrome.isFocused());
      await typeFast(win, "caret-s");
      await until(async () => (await read())?.value === site, 3000);
      sendKey(win, key);
      await shows(name, ok);
    }
  } finally {
    history.remove(seeded);
  }

  // Characters no key code names, and Enter, typed before the field has the caret: they open in the new tab, not in the page it was opened from.
  await fromPage();
  const send = chrome.send.bind(chrome);
  chrome.send = (channel, ...args) => {
    if ((args[0] as { kind?: string } | undefined)?.kind === "state") setTimeout(() => !chrome.isDestroyed() && send(channel, ...args), 700);
    else send(channel, ...args);
  };
  try {
    void js(chrome, "(() => { const end = performance.now() + 200; while (performance.now() < end); })()");
    sendKey(win, "T", [process.platform === "darwin" ? "meta" : "control"]);
    await until(() => chrome.isFocused());
    await typeFast(win, `${h.url}ux-plain?ñ@`);
    sendKey(win, "Return");
    const opened = await until(() => win.activeTab()?.url === `${h.url}ux-plain?%C3%B1@`, 4000);
    h.check("address bar: an address and Enter typed before the new tab's state arrives open there", opened && web.url.includes("typing"), { active: win.activeTab()?.url, page: web.url });
  } finally {
    chrome.send = send;
  }
}
