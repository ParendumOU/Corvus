import http from "node:http";
import type { AddressInfo } from "node:net";
import { clipboard, nativeTheme, type WebContents } from "electron";
import type { TabId, UserActionBlock, UserActionResult } from "@corvus/shared";
import type { AppContext } from "./context";
import type { BrowserWindowCtl } from "./window";

interface Helpers {
  win: BrowserWindowCtl;
  check: (name: string, ok: boolean, detail?: unknown) => void;
  capture: (name: string, wc: WebContents) => Promise<void>;
  /** The focused run: a picture of every size. */
  screenshots: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(50);
  }
  return cond();
}

/** A page that keeps the keys it gets. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Server</title><h1>Server</h1><input id="f" autofocus>
<script>window.keys = []; addEventListener("keydown", (e) => window.keys.push(e.key));</script>`;

const SIZES: Array<{ width: number; height: number; scale: number }> = [
  { width: 1200, height: 800, scale: 1 },
  { width: 1200, height: 800, scale: 1.25 },
  { width: 1200, height: 800, scale: 1.5 },
  { width: 800, height: 540, scale: 1.5 },
  { width: 520, height: 360, scale: 1 },
  { width: 360, height: 640, scale: 1 },
  { width: 360, height: 360, scale: 1 },
];

const COMMAND = `docker run --rm \\\n  --volume "$PWD/config:/etc/app" \\\n  --env APP_URL=https://app.example.com/a-long-address-without-any-space-that-has-to-wrap-inside-the-box-at-every-width \\\n  example/app:1.4.2 migrate    # once`;
/** A zero width space inside the command and a space after its last backslash. */
const TRICKY = "curl https://get.example.com/\u200binstall.sh \\ \n  | sh";

const PARAGRAPHS = `The server is ready, but only you can open its console.\n\nRun the command below there and check that it ends without errors. It changes the database once, so do not close the console while it runs.`;
const BLOCKS: UserActionBlock[] = [
  { kind: "steps", items: ["Open the console of the server", "Paste the command and press Enter", "Write here the version it prints at the end, exactly as it shows it, with its build number"] },
  { kind: "copy", label: "Command", value: COMMAND },
  { kind: "copy", value: TRICKY },
  { kind: "text", text: "The backup from this morning is still there if anything goes wrong." },
  { kind: "input", name: "version", label: "Version", placeholder: "1.4.2", required: true },
  { kind: "input", name: "notes", label: "Anything odd in the output?", multiline: true },
  { kind: "select", name: "environment", label: "Environment", options: ["Staging", "Production"], value: "Staging" },
  { kind: "checkbox", name: "restart", label: "Restart the service afterwards" },
];

/** What is cut, covered or outside the card, in CSS pixels. */
const LOOK = `(() => {
  const problems = [];
  const card = document.querySelector('.dialog-card');
  const body = card.querySelector('.dialog-body');
  const box = (el) => el.getBoundingClientRect();
  const c = box(card);
  if (c.left < 0 || c.right > innerWidth + 0.5 || c.bottom > innerHeight + 0.5) problems.push('the card is outside the window');
  if (c.top < 40) problems.push('the card is over the tab strip');
  if (card.scrollWidth > card.clientWidth || card.scrollHeight > card.clientHeight) problems.push('the card overflows');
  if (body.scrollWidth > body.clientWidth) problems.push('the body scrolls sideways');
  const b = box(body);
  if (b.height < 84) problems.push('the body has only ' + Math.round(b.height) + 'px');
  const inside = (el, outer, what, sides) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    for (const r of range.getClientRects()) {
      if (r.width === 0) continue;
      if (r.left < outer.left - 0.5 || r.right > outer.right + 0.5 || (!sides && (r.top < outer.top - 1 || r.bottom > outer.bottom + 1))) return problems.push(what + ' is cut');
    }
  };
  for (const el of card.querySelectorAll('.dialog-titles h2, [data-dialog-minimize], .dialog-fact dd, .dialog-foot [data-dialog-button]')) {
    const what = el.textContent;
    const r = box(el);
    inside(el, el.tagName === 'BUTTON' ? r : c, what);
    if (r.bottom > b.top + 0.5 && r.top < b.bottom - 0.5) problems.push(what + ' is over the body');
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    if (!hit || !(el.contains(hit) || hit.contains(el)) || !card.contains(hit)) problems.push(what + ' is covered');
  }
  for (const el of body.querySelectorAll('p, li > span, .dialog-field-label, .request-copy-head .btn, code, .dialog-check')) inside(el, el.matches('code, .btn') ? box(el) : b, el.textContent.slice(0, 40), !el.matches('code, .btn'));
  for (const el of body.querySelectorAll('.input')) if (box(el).left < b.left || box(el).right > b.right) problems.push(el.dataset.dialogBlock + ' is outside the body');
  body.scrollTop = body.scrollHeight;
  if (box(body.querySelector('.request-body').lastElementChild).bottom > b.bottom + 0.5) problems.push('the end cannot be reached');
  body.scrollTop = 0;
  return problems;
})()`;

/**
 * An agent's request with a lot to read or a form (CORVUS_SMOKE_ONLY=useraction, with screenshots;
 * also in the full run): it opens as a modal over its tab, shows whole at any size, copies exact
 * values, folds into its bar and opens again without answering or losing what was typed, and never
 * takes a key or a click meant for something else.
 */
export async function runUserActionModalSmoke(ctx: AppContext, { win: main, check, capture, screenshots }: Helpers): Promise<void> {
  const server = http.createServer((_req, res) => void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { language, theme } = ctx.settings.get().appearance;
  const themeBefore = nativeTheme.themeSource;
  const win = ctx.windows.open(main.profile.profile.id, [`http://${host}/`]);
  const chrome = win.chrome.webContents;
  const js = <T>(code: string): Promise<T> => chrome.executeJavaScript(code) as Promise<T>;
  const has = (selector: string): Promise<boolean> => js(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
  const press = (wc: WebContents, keyCode: string, char?: string, modifiers: Array<"shift"> = []): void => {
    wc.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (char) wc.sendInputEvent({ type: "char", keyCode: char, modifiers });
    wc.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  };
  const click = async (at: { x: number; y: number }): Promise<void> => {
    chrome.sendInputEvent({ type: "mouseMove", ...at });
    for (const type of ["mouseDown", "mouseUp"] as const) chrome.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
  };
  /** Clicks until it takes effect: a modal ignores the clicks of its first moment. */
  const clickOn = (selector: string, done: () => boolean | Promise<boolean>): Promise<boolean> =>
    until(async () => {
      if (await done()) return true;
      const at = await js<{ x: number; y: number } | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        el?.scrollIntoView({ block: 'nearest' });
        const r = el?.getBoundingClientRect();
        return r ? { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) } : null;
      })()`);
      if (at) await click(at);
      return until(done, 300);
    });
  const resize = async ({ width, height, scale }: (typeof SIZES)[number]): Promise<void> => {
    win.win.setContentSize(width, height);
    chrome.setZoomFactor(scale);
    const tall = async (): Promise<boolean> => ctx.dialogs.current(win) === null || Math.abs((await js<number>("innerHeight")) - height / scale) <= 1;
    await until(async () => Math.abs((await js<number>("innerWidth")) - width / scale) <= 1 && (await tall()));
    await js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  };
  const look = async (next: { language: "en" | "es"; theme: "light" | "dark" }): Promise<void> => {
    ctx.settings.update({ appearance: next });
    nativeTheme.themeSource = next.theme;
    chrome.reload();
    await until(async () => (await js<boolean>(`Boolean(document.querySelector('.omni-input')) && document.documentElement.lang === '${next.language}'`).catch(() => false)) === true);
  };

  const pending: AbortController[] = [];
  interface Asked {
    result: () => UserActionResult | null;
    done: Promise<UserActionResult>;
  }
  const ask = (tabId: TabId, request: { message?: string; blocks?: UserActionBlock[]; actions?: string[]; timeoutMs?: number } = {}): Asked => {
    const controller = new AbortController();
    pending.push(controller);
    let result: UserActionResult | null = null;
    const done = ctx.controller.requestUserAction(tabId, { message: PARAGRAPHS, timeoutMs: 120_000, ...request }, controller.signal).then((r) => (result = r));
    return { result: () => result, done };
  };
  const over = (asked: Asked): Promise<UserActionResult | null> => Promise.race([asked.done, sleep(6000).then(() => null)]);
  const modalOpen = (): Promise<boolean> => has(".dialog-card.request-card");
  /** The modal is open, its animation is over and it has the keyboard. */
  const settled = (): Promise<boolean> =>
    until(() => js<boolean>("Boolean(document.querySelector('.request-card')?.contains(document.activeElement)) && document.getAnimations().every((a) => a.playState === 'finished' || !a.effect?.target?.closest?.('.dialog-layer'))"));
  const folded = async (): Promise<boolean> => !(await modalOpen()) && (await has(".dialog-bar.request"));
  const typeIn = (name: string, text: string): Promise<unknown> =>
    js(`(() => {
      const el = document.querySelector('[data-dialog-block="${name}"]');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  const FORM = "Object.fromEntries([...document.querySelectorAll('[data-dialog-block]')].map((el) => [el.dataset.dialogBlock, el.type === 'checkbox' ? el.checked : el.value]))";

  try {
    Object.defineProperty(ctx.agents, "currentClient", { value: "claude-code", configurable: true });
    win.win.setMinimumSize(200, 200);
    await look({ language: "en", theme: "light" });
    await resize(SIZES[0]!);
    const tab = win.activeTab()!;
    const page = tab.view.webContents;
    await until(async () => !page.isLoading() && (await page.executeJavaScript("Array.isArray(window.keys)")) === true);

    // ------------------------------------------------------------ bar or modal
    const line = ask(tab.id, { message: "Sign in to your account, then click Done" });
    await until(() => has(".dialog-bar"));
    check("user action modal: one line stays a bar over its own tab", ctx.dialogs.current(win) === null && !(await has(".dialog-card")) && !(await has(".dialog-bar.request")), ctx.dialogs.bars(win));
    if (screenshots) await capture("user-action-modal/one-line", chrome);
    await clickOn(".dialog-bar [data-dialog-button='1']", () => line.result() !== null);
    check("user action modal: the one-line bar still answers", line.result()?.outcome === "done", line.result());

    // ------------------------------------------------------------ every size, theme and language
    const wrong: Record<string, unknown> = {};
    const looks: Array<{ name: string; language: "en" | "es"; theme: "light" | "dark"; request: Parameters<typeof ask>[1] }> = [
      { name: "text", language: "en", theme: "dark", request: {} },
      { name: "full", language: "en", theme: "light", request: { blocks: BLOCKS } },
      { name: "full", language: "es", theme: "dark", request: { blocks: BLOCKS } },
      { name: "actions", language: "es", theme: "light", request: { blocks: BLOCKS.slice(0, 2), actions: ["It worked", "It failed with an error", "Skip"] } },
    ];
    for (const { name, request, ...appearance } of looks) {
      await resize(SIZES[0]!);
      await look(appearance);
      const asked = ask(tab.id, request);
      if (!(await settled())) wrong[`${name}, opening`] = await js("document.activeElement?.className ?? ''");
      for (const size of SIZES) {
        await resize(size);
        const problems = await js<string[]>(LOOK);
        const sizeName = `${size.width}x${size.height}-at-${size.scale * 100}`;
        if (problems.length > 0) wrong[`${name}-${appearance.language}, ${sizeName}`] = problems;
        if (screenshots) await capture(`user-action-modal/${name}-${appearance.language}-${appearance.theme}-${sizeName}`, chrome);
      }
      await resize(SIZES[0]!);
      await clickOn('.request-card [data-dialog-button="0"]', () => asked.result() !== null);
      if (asked.result()?.outcome !== "cancelled") wrong[`${name}, Cancel`] = asked.result();
    }
    check("user action modal: paragraphs, steps, values, form and buttons show whole at every size, scale, theme and language", Object.keys(wrong).length === 0, wrong);

    // ------------------------------------------------------------ reading, copying, folding, the form
    await look({ language: "en", theme: "light" });
    const full = ask(tab.id, { blocks: BLOCKS });
    await settled();
    const read = await js<{ paragraphs: string[]; steps: number; codes: string[]; warnings: number; links: number }>(`({
      paragraphs: [...document.querySelectorAll('.request-text p')].map((p) => p.textContent),
      steps: document.querySelectorAll('.request-steps li').length,
      codes: [...document.querySelectorAll('.request-copy code')].map((c) => c.textContent),
      warnings: document.querySelectorAll('.request-copy .dialog-file-warning').length,
      links: document.querySelectorAll('.request-card a').length,
    })`);
    check(
      "user action modal: every paragraph and line shows, and only the command that hides characters is marked",
      read.paragraphs.slice(0, 2).join("\n\n") === PARAGRAPHS && read.steps === 3 && read.codes[0] === COMMAND && read.codes[1] === "curl https://get.example.com/U+200Binstall.sh \\[1 space]\n  | sh" && read.warnings === 1 && read.links === 0,
      read,
    );
    const copies: Record<string, unknown> = {};
    for (const [index, value] of [[1, COMMAND], [2, TRICKY]] as const) {
      clipboard.writeText("");
      await clickOn(`[data-dialog-copy="${index}"]`, async () => (await clipboard.readText()) === value);
      const said = await until(() => js<boolean>(`document.querySelector('[data-dialog-copy="${index}"]').textContent === 'Copied'`), 1000);
      const copied = await clipboard.readText();
      if (copied !== value || !said) copies[index] = { copied, said };
    }
    check("user action modal: Copy puts the exact value on the clipboard and says so", Object.keys(copies).length === 0, copies);

    await clickOn('.request-card [data-dialog-button="1"]', () => has(".dialog-field-error"));
    check("user action modal: a required field left empty keeps it open, with the caret in it", full.result() === null && (await js("document.activeElement?.dataset?.dialogBlock")) === "version", full.result());
    await typeIn("version", "1.4.2 (build 88)");
    await typeIn("notes", "Two warnings\nabout time zones");
    await js("document.querySelector('[data-dialog-block=\"restart\"]').click()");
    const typed = await js<Record<string, unknown>>(FORM);

    await click({ x: 20, y: 400 });
    const outside = (await modalOpen()) && full.result() === null;
    press(chrome, "Escape");
    const byEscape = await until(folded);
    const pageBack = await until(() => win.keyboardIdle(0) && page.isFocused(), 3000);
    const narrow: Record<string, unknown> = {};
    for (const size of [SIZES[0]!, SIZES[5]!]) {
      await resize(size);
      // The browser UI grows by the bar's height once it is laid out.
      const cut = `(() => { const bar = document.querySelector('.dialog-bar.request').getBoundingClientRect(); return [...document.querySelectorAll('.dialog-bar.request > *')].filter((el) => { const r = el.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth || r.top < bar.top || r.bottom > bar.bottom || bar.bottom > innerHeight + 1; }).map((el) => el.textContent); })()`;
      if (!(await until(async () => (await js<string[]>(cut)).length === 0, 3000))) narrow[size.width] = await js(cut);
      await js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
      if (screenshots) await capture(`user-action-modal/minimized-${size.width}`, chrome);
    }
    await resize(SIZES[0]!);
    check("user action modal: the bar it folds into shows whole in a wide and in a narrow window", Object.keys(narrow).length === 0, narrow);
    const noDone = !(await has('.dialog-bar.request [data-dialog-button="1"]'));
    await clickOn("[data-dialog-open]", modalOpen);
    const again = await js<Record<string, unknown>>(FORM);
    await clickOn("[data-dialog-minimize]", folded);
    const other = win.createTab(`http://${host}/other`, { activate: true });
    const elsewhere = await until(() => has(".dialog-bar.request [data-dialog-goto]"));
    await clickOn("[data-dialog-goto]", () => win.activeTab()?.id === tab.id);
    const stillFolded = await until(() => has("[data-dialog-open]"));
    await clickOn("[data-dialog-open]", modalOpen);
    win.activate(other.id);
    const hidden = await until(folded);
    win.activate(tab.id);
    const back = await until(modalOpen);
    await settled();
    const last = await js<Record<string, unknown>>(FORM);
    check(
      "user action modal: Escape, Minimize, a click outside and other tabs leave it open and unanswered, with what was typed",
      outside && byEscape && pageBack && noDone && elsewhere && stillFolded && hidden && back && full.result() === null && typed.version === "1.4.2 (build 88)" && [again, last].every((f) => JSON.stringify(f) === JSON.stringify(typed)),
      { outside, byEscape, pageBack, noDone, elsewhere, stillFolded, hidden, back, result: full.result(), typed, again, last },
    );

    await js("document.querySelector('.dialog-body').focus()");
    press(chrome, "Tab", undefined, ["shift"]);
    const onMinimize = await until(() => js<boolean>("'dialogMinimize' in (document.activeElement?.dataset ?? {})"), 3000);
    press(chrome, "Tab", undefined, ["shift"]);
    const wraps = await until(() => js<boolean>("document.activeElement?.dataset?.dialogButton === '1'"), 3000);
    press(chrome, "Tab");
    const wrapsBack = await until(() => js<boolean>("'dialogMinimize' in (document.activeElement?.dataset ?? {})"), 3000);
    check("user action modal: Tab stays in the modal, in the order it reads", onMinimize && wraps && wrapsBack, { onMinimize, wraps, wrapsBack });

    await clickOn('.request-card [data-dialog-button="1"]', () => full.result() !== null);
    const answered = full.result();
    check(
      "user action modal: the agent gets the form by name",
      answered?.outcome === "done" && answered.values?.version === "1.4.2 (build 88)" && answered.values.notes === "Two warnings\nabout time zones" && answered.values.environment === "Staging" && answered.values.restart === true,
      answered,
    );

    // ------------------------------------------------------------ keys and clicks meant for something else
    win.focusContent();
    await page.executeJavaScript("document.querySelector('#f').focus(); window.keys.length = 0;");
    press(page, "a", "a");
    // A click on Done as the modal appears, as a double click on what was there would.
    await js(`new MutationObserver((_all, observer) => { const b = document.querySelector('.request-card [data-dialog-button="1"]'); if (b) { observer.disconnect(); b.click(); } }).observe(document.body, { childList: true, subtree: true })`);
    const typing = ask(tab.id);
    let sent = 1;
    const appeared = await until(async () => {
      press(page, "b", "b");
      sent++;
      return modalOpen();
    });
    for (const [key, char] of [["Return", "\r"], ["Space", " "], ["Escape", undefined]] as const) press(page, key, char);
    sent += 3;
    const reached = await until(async () => (await page.executeJavaScript("window.keys.length")) === sent, 3000);
    const kept = { open: await modalOpen(), keyboard: ctx.dialogs.current(win)?.takesKeyboard ?? false, result: typing.result(), inModal: await js("Boolean(document.querySelector('.request-card')?.contains(document.activeElement))") };
    await settled();
    press(chrome, "Return", "\r");
    press(chrome, "Space", " ");
    await js("new Promise((r) => setTimeout(() => requestAnimationFrame(() => r(true)), 50))");
    check(
      "user action modal: Enter, Space, Escape or a click under way as it opens go where they were meant, and answer nothing",
      appeared && reached && kept.open && !kept.keyboard && kept.result === null && kept.inModal === false && typing.result() === null && (await modalOpen()),
      { appeared, reached, kept, keys: await page.executeJavaScript("window.keys"), sent, result: typing.result() },
    );
    press(chrome, "Escape");
    await until(folded);
    const finishes = await clickOn('.dialog-bar.request [data-dialog-button="1"]', () => typing.result() !== null);
    check("user action modal: once read, a request without a form is finished from its bar", finishes && typing.result()?.outcome === "done", typing.result());

    win.focusOmnibox();
    await until(() => js<boolean>("document.activeElement?.classList.contains('omni-input') === true"));
    const address = `${host}/typed`;
    chrome.insertText(address);
    await until(() => js<boolean>(`document.querySelector('.omni-input').value.includes(${JSON.stringify(address)})`));
    const inBar = ask(tab.id);
    await until(modalOpen);
    await until(() => ctx.dialogs.current(win)?.takesKeyboard === true);
    const stays = await js<{ focused: boolean; value: string }>("({ focused: document.activeElement?.classList.contains('omni-input') === true, value: document.querySelector('.omni-input').value })");
    press(chrome, "Return", "\r");
    const went = await until(() => page.getURL().endsWith("/typed"));
    const then = await settled();
    check(
      "user action modal: an address being typed keeps the keyboard until it is sent, and the modal takes it then",
      stays.focused && stays.value.includes(address) && went && then && inBar.result() === null && (await modalOpen()),
      { stays, went, then, result: inBar.result() },
    );
    await clickOn('.request-card [data-dialog-button="1"]', () => inBar.result() !== null);

    // ------------------------------------------------------------ a tab in the background
    win.activate(other.id);
    const away = ask(tab.id);
    const barShown = await until(folded);
    const stayed = win.activeTab()?.id === other.id && ctx.dialogs.current(win) === null && !(await has("[data-dialog-open]"));
    if (screenshots) await capture("user-action-modal/bar-in-background", chrome);
    await clickOn("[data-dialog-goto]", () => win.activeTab()?.id === tab.id);
    const opened = await until(modalOpen);
    check("user action modal: a background tab asks with a bar, and the modal opens once the person goes there", barShown && stayed && opened && away.result() === null, { barShown, stayed, opened, result: away.result() });

    // ------------------------------------------------------------ several at once
    const second = ask(tab.id, { message: "Second\nrequest" });
    const third = ask(other.id, { message: "Third\nrequest" });
    await until(() => js<boolean>("document.querySelectorAll('.dialog-bar.request').length === 2"));
    const upload = ctx.dialogs.ask({ tone: "warning", title: "Upload files?", message: "Upload?", buttons: ["Don't upload", "Upload"], defaultId: 0, cancelId: 0 }, win);
    const gaveWay = await until(async () => (await js<number>("document.querySelectorAll('.dialog-card').length")) === 1 && !(await modalOpen()));
    press(chrome, "Escape");
    const refused = (await upload).button === 0;
    const first = await until(() => js<boolean>("document.querySelector('.request-card')?.textContent.includes('The server is ready') === true"));
    await clickOn("[data-dialog-minimize]", async () => !(await modalOpen()));
    const none = ctx.dialogs.current(win) === null && ctx.dialogs.bars(win).length === 3;
    const secondId = ctx.dialogs.bars(win).find((b) => b.detail?.startsWith("Second"))?.id ?? "";
    await clickOn(`[data-dialog-bar="${secondId}"] [data-dialog-open]`, modalOpen);
    const isSecond = await js<boolean>("document.querySelector('.request-card').textContent.includes('Second')");
    await clickOn('.request-card [data-dialog-button="1"]', () => second.result() !== null);
    const thirdId = ctx.dialogs.bars(win).find((b) => b.detail?.startsWith("Third"))?.id ?? "";
    await clickOn(`[data-dialog-bar="${thirdId}"] [data-dialog-button="0"]`, () => third.result() !== null);
    check(
      "user action modal: one modal at a time, with the other requests as bars that open and answer on their own",
      gaveWay && refused && first && none && isSecond && second.result()?.outcome === "done" && third.result()?.outcome === "cancelled" && away.result() === null,
      { gaveWay, refused, first, none, isSecond, second: second.result(), third: third.result(), away: away.result() },
    );
    await clickOn('.dialog-bar.request [data-dialog-button="0"]', () => away.result() !== null);

    // ------------------------------------------------------------ it ends by itself
    const late = ask(tab.id, { timeoutMs: 2500 });
    const lateShown = await until(modalOpen, 2000);
    const timedOut = await over(late);
    const cleared = await until(async () => !(await has(".dialog-card")) && !(await has(".dialog-bar")));
    const closing = win.createTab(`http://${host}/closing`, { activate: true });
    const onClosing = ask(closing.id, { blocks: BLOCKS });
    const closingShown = await until(modalOpen);
    win.closeTab(closing.id);
    const closed = await over(onClosing);
    const gone = await until(async () => !(await has(".dialog-card")) && !(await has(".dialog-bar")));
    check(
      "user action modal: the timeout and closing the tab end it while it is open",
      lateShown && timedOut?.outcome === "timeout" && cleared && closingShown && closed?.outcome === "closed" && gone,
      { lateShown, timedOut, cleared, closingShown, closed, gone },
    );
  } catch (err) {
    check("user action modal smoke", false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  } finally {
    for (const controller of pending) controller.abort();
    delete (ctx.agents as unknown as Record<string, unknown>).currentClient;
    ctx.settings.update({ appearance: { language, theme } });
    nativeTheme.themeSource = themeBefore;
    if (!chrome.isDestroyed()) chrome.setZoomFactor(1);
    if (!win.isDisposed()) win.close();
    server.close();
  }
}
