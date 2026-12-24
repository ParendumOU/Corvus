import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import type { WebContents } from "electron";
import type { AgentModelProvider, AgentTurnRequest, AnswerProvider, ProviderEvent, TurnEvent } from "@corvus/ai-engine";
import { NEW_TAB_URL, internalPageOf, isNewTabUrl } from "../shared/internal-urls";
import type { WindowState } from "../shared/ipc";
import { displayUrl, searchQueryOf } from "../shared/omnibox";
import type { AppContext } from "./context";
import { selfSignedCert } from "./smoke-assist";
import { pageOf } from "./tab-page";
import type { BrowserWindowCtl, TabRuntime } from "./window";

interface Helpers {
  win: BrowserWindowCtl;
  check: (name: string, ok: boolean, detail?: unknown) => void;
  capture: (name: string, wc: WebContents) => Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(80);
  }
  return false;
}

const js = <T>(wc: WebContents | undefined, expr: string, gesture = false): Promise<T | null> =>
  !wc || wc.isDestroyed() ? Promise.resolve(null) : (wc.executeJavaScript(expr, gesture) as Promise<T>).catch(() => null);

const page = (title: string, body = ""): string => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

/** Records in the chrome UI the last state it was sent (tab ids and active tab), next to what it shows. */
const PROBE = `(() => {
  if (!window.__tabCloseProbe) {
    window.__tabCloseProbe = { ids: null, active: null };
    window.corvus.onState((s) => { window.__tabCloseProbe = { ids: s.tabs.map((t) => t.id), active: s.activeTabId }; });
  }
  const input = document.querySelector('.omni-input');
  return {
    tabs: [...document.querySelectorAll('.tab-strip .tab')].map((t) => ({ title: t.querySelector('.tab-title')?.textContent ?? null, active: t.classList.contains('active') })),
    omni: input ? input.value : null,
    received: window.__tabCloseProbe,
  };
})()`;

interface ChromeView {
  tabs: Array<{ title: string | null; active: boolean }>;
  omni: string | null;
  received: { ids: string[] | null; active: string | null };
}

/** What the strip shows for a state: collapsed groups keep only their active tab; pinned tabs have no title. */
function expectedView(state: WindowState): { ids: string[]; titles: Array<string | null>; active: number; omni: string[] } {
  const collapsed = new Set(state.groups.filter((g) => g.collapsed).map((g) => g.id));
  const shown = state.tabs.filter((t) => !(t.groupId && collapsed.has(t.groupId) && !t.active));
  const active = state.tabs.find((t) => t.id === state.activeTabId);
  const url = active?.url ?? "";
  const edit = isNewTabUrl(url) || url === "about:blank" ? "" : (searchQueryOf(url) ?? url);
  return {
    ids: state.tabs.map((t) => t.id),
    titles: shown.map((t) => (t.pinned ? null : t.title || t.url)),
    active: shown.findIndex((t) => t.active),
    omni: [displayUrl(url), edit],
  };
}

/** Benign agent loop: open the page, then read it, until stopped. */
function loopProvider(url: string): AgentModelProvider {
  return {
    kind: "anthropic-api",
    model: "claude-haiku-5-5",
    async *streamTurn(req: AgentTurnRequest): AsyncGenerator<TurnEvent> {
      const issued = req.messages.filter((m) => m.role === "assistant" && m.content.some((c) => c.type === "tool_use")).length;
      await sleep(40);
      yield issued === 0 ? { type: "tool_use", id: `c${issued}`, name: "navigate", input: { url } } : { type: "tool_use", id: `c${issued}`, name: "page_snapshot", input: {} };
      yield { type: "usage", inputTokens: 60, outputTokens: 12, model: "claude-haiku-5-5" };
      yield { type: "end", stopReason: "tool_use" };
    },
  };
}

/** A readable page in another language: Corvus probes it for reader mode, offers to translate it, indexes and annotates it. */
const ARTICLE = `<!doctype html><html lang="de"><head><meta charset="utf-8"><title>Raben</title></head><body><article><h1>Raben</h1>${Array.from(
  { length: 8 },
  (_, i) =>
    `<p>Raben gehören zu den klügsten Vögeln der Welt (Absatz ${i + 1}). Sie lösen Rätsel, merken sich Gesichter und planen für die Zukunft. In vielen Geschichten begleiten sie Götter und Reisende, und in Städten lernen sie schnell, wo es etwas zu fressen gibt.</p>`,
).join("")}</article></body></html>`;

/** An AI provider that answers slowly (about two seconds), so a summary or a translation is still under way when its tab closes. */
function slowProvider(): AnswerProvider {
  return {
    kind: "anthropic-api",
    model: "claude-haiku-5-5",
    async *answer(req): AsyncGenerator<ProviderEvent> {
      for (let i = 0; i < 40; i++) {
        if (req.signal?.aborted) return;
        await sleep(50);
        yield { type: "delta", text: `Zeile ${i + 1}\n` };
      }
      yield { type: "usage", inputTokens: 100, outputTokens: 40, model: "claude-haiku-5-5" };
    },
  };
}

/**
 * Closing a tab closes that tab and no other. Tabs a page opened (window.open, target=_blank links)
 * sit to its right; Electron used to destroy them along with their opener, and each destroyed page
 * closed its tab, so closing one tab took all the tabs it had opened with it.
 */
async function checkOneTabPerClose(
  ctx: AppContext,
  w: BrowserWindowCtl,
  at: (name: string) => string,
  h: {
    check: Helpers["check"];
    verify: (step: string) => Promise<void>;
    loaded: (tab: TabRuntime) => Promise<boolean>;
    gone: (id: string) => Promise<boolean>;
  },
): Promise<void> {
  const { check, verify, loaded, gone } = h;
  const opens = async (from: TabRuntime, name: string, how: "open" | "link"): Promise<TabRuntime | null> => {
    const before = new Set(w.tabIds());
    const url = at(name);
    const script =
      how === "open"
        ? `window.open(${JSON.stringify(url)}, "_blank"); true`
        : `(() => { const a = document.createElement("a"); a.href = ${JSON.stringify(url)}; a.target = "_blank"; a.textContent = "x"; document.body.append(a); a.click(); a.remove(); return true; })()`;
    await js(from.view.webContents, script, true);
    await until(() => w.tabIds().some((id) => !before.has(id)), 5000);
    const id = w.tabIds().find((t) => !before.has(t));
    const tab = id ? w.getTab(id) : undefined;
    if (tab) await loaded(tab);
    return tab ?? null;
  };
  const openedAll = (tabs: Array<TabRuntime | null>): tabs is TabRuntime[] => tabs.every((t) => t !== null);
  // Long enough for a cascade (page destroyed, then its tab closed) to have happened.
  const stillOpen = async (ids: string[]): Promise<boolean> => {
    await sleep(1500);
    return ids.every((id) => w.hasTab(id));
  };
  const press = (id: string, detail: number): string =>
    `document.querySelector('.tab-strip .tab[data-tab-id=${JSON.stringify(id)}] .tab-close')?.dispatchEvent(new MouseEvent('click', { bubbles: true, button: 0, detail: ${detail} }));`;

  // A person's tab with tabs it opened (window.open and a target=_blank link), next to an agent's tab
  // with one it opened, closed from the strip's X: only that tab goes.
  const keeper = w.createTab(at("keeper"));
  await loaded(keeper);
  const parent = w.createTab(at("parent"));
  await loaded(parent);
  const children = [await opens(parent, "child-1", "open"), await opens(parent, "child-2", "link"), await opens(parent, "child-3", "open")];
  const agentTab = w.createTab(at("agent-parent"), { agent: true });
  w.markAgent(agentTab.id);
  await loaded(agentTab);
  const agentChild = await opens(agentTab, "agent-child", "open");
  if (!openedAll(children) || !agentChild) {
    check("tab close: pages open tabs of their own", false, { children: children.map((c) => c?.url), agentChild: agentChild?.url });
    return;
  }
  check("tab close: tabs a page opens sit to its right", children.every((c) => w.tabIds().indexOf(c.id) > w.tabIds().indexOf(parent.id)), w.tabIds());
  const others = [keeper.id, ...children.map((c) => c.id), agentTab.id, agentChild.id];
  w.activate(parent.id);
  await verify("a page with tabs it opened, shown");
  const count = w.tabIds().length;
  await js(w.chrome.webContents, `${press(parent.id, 1)} true`);
  check("tab close: the X closes its tab", await gone(parent.id));
  check("tab close: closing a tab with the X leaves the tabs it opened open", (await stillOpen(others)) && w.tabIds().length === count - 1, { open: w.tabIds(), expected: others });
  await verify("a tab that opened others closed with its X");

  // An agent closing its own tab (MCP tab_close, by id) leaves the tab that page opened.
  const agentCount = w.tabIds().length;
  await ctx.controller.closeTab(agentTab.id);
  check("tab close: tab_close closes the agent's tab", await gone(agentTab.id));
  check("tab close: tab_close leaves the tabs that page opened open", (await stillOpen([agentChild.id, keeper.id])) && w.tabIds().length === agentCount - 1, w.tabIds());
  await verify("an agent's tab closed by tab_close");

  // A middle click closes one tab and leaves the tabs it opened.
  const [first, second, third] = children as [TabRuntime, TabRuntime, TabRuntime];
  const grandchild = await opens(first, "grandchild", "open");
  if (grandchild) {
    const middleCount = w.tabIds().length;
    await js(w.chrome.webContents, `document.querySelector('.tab-strip .tab[data-tab-id=${JSON.stringify(first.id)}]')?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true, detail: 1 })); true`);
    check("tab close: a middle click closes its tab", await gone(first.id));
    check("tab close: a middle click leaves the tabs that page opened open", (await stillOpen([grandchild.id, keeper.id])) && w.tabIds().length === middleCount - 1, w.tabIds());
  } else {
    check("tab close: a page opens a tab of its own", false);
  }

  // Fast clicks: the second click of a double click lands on the next tab's X (tabs keep their width
  // while the pointer is on the strip) and must not close that one too; a repeated event on the same
  // X closes nothing more.
  w.activate(second.id);
  await verify("a tab shown before a double click on its X");
  const fastCount = w.tabIds().length;
  await js(w.chrome.webContents, `${press(second.id, 1)} ${press(second.id, 1)} ${press(third.id, 2)} true`);
  check("tab close: a double click on the X closes one tab", (await gone(second.id)) && (await stillOpen([third.id, keeper.id])) && w.tabIds().length === fastCount - 1, w.tabIds());
  await verify("a double click on a tab's X");
  // A click of its own closes the next tab as usual.
  await js(w.chrome.webContents, `${press(third.id, 1)} true`);
  check("tab close: a later single click closes the next tab", await gone(third.id));
  for (const id of [keeper.id, agentChild.id, ...(grandchild ? [grandchild.id] : [])]) if (w.hasTab(id)) w.closeTab(id);
  await verify("tabs of the one-tab-per-close checks closed");
}

/**
 * Closing tabs never leaves the chrome UI behind (tabs that stay on the strip after they closed, an
 * address bar stuck on an old page): tabs in every state (internal pages, certificate errors, crashed,
 * asleep, not loaded yet, a page dialog or permission prompt open, split, agent run, pinned, grouped,
 * private window, container, pages that close themselves or their popups) are closed every way the
 * person can (active and background, close others and to the right, the strip's close and middle
 * click, Ctrl+W, the page's window.close()), also while work runs in them (a reader probe, a translation, a
 * summary, an agent step, a page watch check) and from a page menu left open. After each step the
 * window's state builds and can be sent, no error was thrown in the main process, and the strip and
 * the address bar show the window's tabs.
 */
export async function runTabCloseSmoke(ctx: AppContext, { win, check, capture }: Helpers): Promise<void> {
  const server = http.createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const name = decodeURIComponent((req.url ?? "").split("?")[1] ?? "") || path.slice(1) || "home";
    const send = (html: string): void => void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    if (path === "/article") send(ARTICLE);
    else if (path === "/slow") setTimeout(() => send(page("Close slow")), 2500);
    else send(page(`Close ${name}`));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const at = (name: string): string => `${base}p?${encodeURIComponent(name)}`;
  const tls = selfSignedCert("corvus-smoke.test");
  const router = tls ? https.createServer(tls, (_req, res) => res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page("Router admin"))) : null;
  if (router) await new Promise<void>((resolve) => router.listen(0, "127.0.0.1", resolve));
  const routerUrl = router ? `https://corvus-smoke.test:${(router.address() as AddressInfo).port}/` : "";

  // Every error the main process swallows (uncaught exceptions, unhandled rejections) while this runs.
  const errors: Array<{ kind: string; message: unknown; stack?: unknown }> = [];
  let stateFailures = 0;
  const record = ctx.crashReporter.record.bind(ctx.crashReporter);
  ctx.crashReporter.record = (kind, data = {}) => {
    if (kind === "uncaught-exception" || kind === "unhandled-rejection") errors.push({ kind, message: data.message, stack: data.stack });
    if (kind === "window-state-failed") stateFailures++;
    record(kind, data);
  };
  const appearance = ctx.settings.get().appearance;
  ctx.settings.update({ appearance: { tabLayout: "horizontal" } });
  const profileId = win.profile.profile.id;
  const w = ctx.windows.open(profileId, [NEW_TAB_URL]);
  const windows: BrowserWindowCtl[] = [w];
  let containerId: string | null = null;
  let seen = 0;

  /** The window's state builds and goes out, nothing threw, and the chrome UI shows what it holds. */
  const verify = async (step: string, target: BrowserWindowCtl = w): Promise<void> => {
    if (target.isDisposed()) {
      check(`tab close: ${step}: window state reaches the chrome UI`, errors.length === seen, { disposed: true, errors: errors.slice(seen) });
      seen = errors.length;
      return;
    }
    let last: unknown = null;
    const shows = await until(async () => {
      let state: WindowState;
      try {
        state = target.state();
        structuredClone(state);
      } catch (err) {
        last = { stateError: err instanceof Error ? err.stack : String(err) };
        return false;
      }
      const want = expectedView(state);
      const view = await js<ChromeView>(target.chrome.webContents, PROBE);
      const strip = target.tabIds();
      last = { want, view, strip };
      if (!view) return false;
      // The probe was just put in (a new chrome UI): it learns of the state from the next one sent.
      if (view.received.ids === null) target.pushState();
      return (
        strip.every((id) => want.ids.includes(id)) &&
        JSON.stringify(view.received.ids) === JSON.stringify(want.ids) &&
        view.received.active === state.activeTabId &&
        JSON.stringify(view.tabs.map((t) => t.title)) === JSON.stringify(want.titles) &&
        view.tabs.findIndex((t) => t.active) === want.active &&
        view.omni !== null &&
        want.omni.includes(view.omni)
      );
    }, 5000);
    const fresh = errors.slice(seen);
    seen = errors.length;
    check(`tab close: ${step}: window state reaches the chrome UI`, shows && fresh.length === 0, { ...(last as object), errors: fresh });
  };

  const loaded = (tab: TabRuntime): Promise<boolean> => until(() => !tab.loading && !tab.view.webContents.isDestroyed() && tab.view.webContents.getURL() !== "", 10_000);
  const open = async (url: string, opts: Parameters<BrowserWindowCtl["createTab"]>[1] = {}, target: BrowserWindowCtl = w): Promise<TabRuntime> => {
    const tab = target.createTab(url, opts);
    if (!(opts.lazy && opts.activate === false)) await loaded(tab);
    return tab;
  };
  const gone = (id: string, target: BrowserWindowCtl = w): Promise<boolean> => until(() => !target.hasTab(id), 4000);

  try {
    await until(async () => (await js<boolean>(w.chrome.webContents, "Boolean(document.querySelector('.omni-input'))")) === true, 10_000);
    const first = w.activeTab();

    // Internal pages and web pages, closed in the background, while shown, from the strip, by Ctrl+W.
    const settings = await open("corvus://settings/");
    const webscope = await open("corvus://webscope/");
    const history = await open("corvus://history/");
    const a = await open(at("a"));
    const b = await open(at("b"));
    await verify("tabs opened");
    w.closeTab(settings.id);
    await verify("a background internal page closed");
    w.activate(history.id);
    await sleep(200);
    w.closeTab(history.id);
    await verify("the shown internal page closed");
    await js(w.chrome.webContents, `window.corvus.call('tabs.close', ${JSON.stringify(webscope.id)})`);
    await gone(webscope.id);
    await verify("closed from the strip (tabs.close)");
    const index = (await js<number>(w.chrome.webContents, `[...document.querySelectorAll('.tab-strip .tab')].findIndex((t) => t.querySelector('.tab-title')?.textContent === 'Close a')`)) ?? -1;
    await js(w.chrome.webContents, `document.querySelectorAll('.tab-strip .tab')[${index}]?.dispatchEvent(new MouseEvent('auxclick', { button: 1, bubbles: true }))`);
    check("tab close: a middle click on the strip closes the tab", await gone(a.id), { index });
    await verify("closed with a middle click");
    w.activate(b.id);
    await sleep(200);
    b.view.webContents.focus();
    b.view.webContents.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: ["control"] });
    b.view.webContents.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: ["control"] });
    check("tab close: Ctrl+W closes the shown tab", await gone(b.id));
    await verify("closed with Ctrl+W");

    // Many tabs: a narrow background tab has no close button to hit when clicked to switch to it,
    // and the narrow active tab's button fits in it instead of lying over the next tab.
    const crowd: TabRuntime[] = [];
    for (let i = 0; i < 40; i++) crowd.push(await open(at(`crowd ${i}`), { lazy: true, activate: false }));
    type Narrow = {
      width: number | null;
      display: string | null;
      active: { tab: { left: number; right: number; top: number; bottom: number }; close: { left: number; right: number; top: number; bottom: number }; display: string } | null;
    };
    let narrow: Narrow | null = null;
    const narrowOk = await until(async () => {
      narrow = await js<Narrow>(
        w.chrome.webContents,
        `(() => {
          const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
          const tab = document.querySelector('.tab-strip .tab[data-tab-id=${JSON.stringify(crowd[5]?.id)}]');
          const close = tab?.querySelector('.tab-close');
          const activeTab = document.querySelector('.tab-strip .tab.active:not(.pinned)');
          const activeClose = activeTab?.querySelector('.tab-close');
          return {
            width: tab ? tab.getBoundingClientRect().width : null,
            display: close ? getComputedStyle(close).display : null,
            active: activeTab && activeClose ? { tab: box(activeTab), close: box(activeClose), display: getComputedStyle(activeClose).display } : null,
          };
        })()`,
      );
      const n = narrow as Narrow | null;
      return n !== null && n.width !== null && n.width <= 88 && n.display === "none" && n.active !== null && n.active.display !== "none";
    }, 5000);
    check("tab close: a narrow background tab hides its close button, the active one keeps it", narrowOk, narrow);
    const fit = (narrow as Narrow | null)?.active;
    check(
      "tab close: the narrow active tab's close button lies inside the tab, not over the next one",
      fit != null && fit.close.left >= fit.tab.left - 0.5 && fit.close.right <= fit.tab.right + 0.5 && fit.close.top >= fit.tab.top - 0.5 && fit.close.bottom <= fit.tab.bottom + 0.5,
      fit,
    );
    w.closeTabs(crowd.map((t) => t.id));
    await verify("a crowd of tabs closed");

    // Certificate errors: the error page, and a site let through with Proceed.
    if (router) {
      const certTab = await open(routerUrl);
      await until(() => certTab.view.webContents.getURL().startsWith("corvus://cert-error/"));
      await verify("certificate error page shown");
      w.closeTab(certTab.id);
      await verify("certificate error page closed while shown");
      const background = w.createTab(routerUrl, { activate: false });
      await until(() => background.view.webContents.getURL().startsWith("corvus://cert-error/"));
      w.closeTab(background.id);
      await verify("certificate error page closed in the background");
      const racing = w.createTab(routerUrl);
      await until(() => Boolean(racing.certError), 5000);
      w.closeTab(racing.id);
      await verify("certificate error tab closed before its page loaded");
      const proceeded = await open(routerUrl);
      await until(() => proceeded.view.webContents.getURL().startsWith("corvus://cert-error/"));
      w.proceedPastCertError(proceeded);
      await until(() => proceeded.view.webContents.getURL() === routerUrl && !proceeded.loading);
      const other = await open(routerUrl);
      await verify("tabs on a site let through with Proceed");
      w.closeTab(proceeded.id);
      await verify("a Proceed tab closed in the background");
      w.closeTab(other.id);
      await verify("a Proceed tab closed while shown");
    } else {
      check("tab close: self-signed test server (openssl)", false);
    }

    // A server that never answers: "Website not available right now" in its place, the tab keeps the address.
    const closedPort = await new Promise<number>((resolve) => {
      // A port that was free a moment ago: connecting to it is refused at once.
      const probe = http.createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as AddressInfo;
        probe.close(() => resolve(port));
      });
    });
    const unreachableUrl = `http://127.0.0.1:${closedPort}/`;
    const unreachable = await open(unreachableUrl);
    const notAvailable = await until(() => unreachable.view.webContents.getURL().startsWith("corvus://net-error/") && unreachable.url === unreachableUrl);
    check("net error: an unreachable site shows the not-available page and keeps its address", notAvailable, { url: unreachable.url, page: unreachable.view.webContents.getURL(), error: unreachable.netError });
    w.reload(unreachable.id);
    const retried = await until(() => unreachable.view.webContents.getURL().startsWith("corvus://net-error/") && !unreachable.loading && unreachable.netError?.url === unreachableUrl);
    check("net error: Reload tries the site again and shows the page again", retried, { url: unreachable.url, page: unreachable.view.webContents.getURL() });
    w.closeTab(unreachable.id);
    await verify("a not-available page closed while shown");

    // A crashed tab, in the background and shown.
    const crashed = await open(at("crashed"));
    const crashedBack = await open(at("crashed-back"));
    for (const t of [crashed, crashedBack]) t.view.webContents.forcefullyCrashRenderer();
    // Out of sight it goes to sleep and loads again when shown; on screen it reloads by itself, once.
    const sleptAfterCrash = await until(() => Boolean(crashed.asleep) && !crashed.crashed && crashed.pendingUrl === at("crashed"));
    check("tab crash: a background tab whose page died sleeps instead of showing the recovery page", sleptAfterCrash, { crashed: crashed.crashed, pending: crashed.pendingUrl, page: crashed.view.webContents.getURL() });
    // Until its crash is reported the page still looks fine: only a reload that was asked for counts.
    const reloadedAfterCrash = await until(() => crashedBack.crashReloadedAt !== undefined && !crashedBack.crashed && crashedBack.view.webContents.getURL() === at("crashed-back") && !crashedBack.view.webContents.isLoading() && !crashedBack.view.webContents.isCrashed());
    check("tab crash: the tab on screen reloads its page by itself", reloadedAfterCrash, { crashed: crashedBack.crashed, reloadedAt: crashedBack.crashReloadedAt, page: crashedBack.view.webContents.getURL() });
    // Dying again soon after: the recovery page, not a reload loop.
    crashedBack.view.webContents.forcefullyCrashRenderer();
    // The recovery page loaded, not still on its way: the next crash must hit the recovery page itself.
    const settled = (t: typeof crashed): boolean => t.crashed && t.view.webContents.getURL().startsWith("corvus://crash/") && !t.view.webContents.isLoading();
    check("tab crash: a page that dies again soon shows the recovery page", await until(() => settled(crashedBack)), { page: crashedBack.view.webContents.getURL() });
    await verify("crashed tabs");
    // The recovery page's own process going too does not load it again (a loop when no page can start).
    let reloads = 0;
    const loads: string[] = [];
    const countLoad = (): void => {
      reloads++;
      loads.push(crashedBack.view.webContents.getURL());
    };
    // Who started it, if it was Corvus.
    const callers: string[] = [];
    const bwc = crashedBack.view.webContents as unknown as Record<string, (...args: unknown[]) => unknown>;
    const originals = Object.fromEntries(["loadURL", "reload", "reloadIgnoringCache"].map((m) => [m, bwc[m]]));
    for (const [m, fn] of Object.entries(originals)) bwc[m] = (...args: unknown[]) => {
      callers.push(`${m} ${String(args[0] ?? "")} ${new Error().stack?.split("\n").slice(2, 6).join(" < ")}`);
      return fn?.apply(crashedBack.view.webContents, args);
    };
    crashedBack.view.webContents.on("did-start-loading", countLoad);
    crashedBack.view.webContents.forcefullyCrashRenderer();
    // A busy machine reports the crash late; then a while for a reload that must not come.
    await until(() => crashedBack.crashed, 20_000);
    await sleep(1500);
    crashedBack.view.webContents.removeListener("did-start-loading", countLoad);
    for (const [m, fn] of Object.entries(originals)) bwc[m] = fn!;
    check("tab close: a crash of the recovery page itself does not load it again", reloads === 0 && crashedBack.crashed, { reloads, loads, callers, crashed: crashedBack.crashed });
    w.activate(crashed.id);
    await sleep(300);
    w.closeTab(crashedBack.id);
    await verify("a crashed tab closed in the background");
    w.closeTab(crashed.id);
    await verify("a crashed tab closed while shown");

    // Sleeping tabs and tabs restored without loading.
    const sleepy = await open(at("asleep"), { activate: false });
    const waking = await open(at("waking"), { activate: false });
    check("tab close: background tabs go to sleep", w.sleepTab(sleepy.id) && w.sleepTab(waking.id));
    const lazy = await open(at("lazy"), { activate: false, lazy: true, title: "Close lazy" });
    const lazyShown = await open(at("lazy-shown"), { activate: false, lazy: true, title: "Close lazy-shown" });
    await verify("sleeping and not yet loaded tabs");
    check("tab close: a sleeping tab stays open when its page is let go", w.hasTab(sleepy.id) && w.hasTab(waking.id));
    w.closeTab(sleepy.id);
    w.closeTab(lazy.id);
    await verify("sleeping and not yet loaded tabs closed in the background");
    w.activate(waking.id);
    w.closeTab(waking.id);
    await verify("a sleeping tab closed as it wakes");
    w.activate(lazyShown.id);
    w.closeTab(lazyShown.id);
    await verify("a restored tab closed as it starts loading");

    // A page dialog and a permission prompt open.
    const dialogTab = await open(at("dialog"));
    await js(dialogTab.view.webContents, "setTimeout(() => alert('Closing with a dialog open'), 0); true");
    await until(() => w.state().dialog !== null, 4000);
    await verify("a page dialog open");
    w.closeTab(dialogTab.id);
    await verify("a tab closed with its dialog open");
    check("tab close: the dialog of a closed tab goes with it", await until(() => w.state().dialog === null, 4000), w.state().dialog);
    const promptTab = await open(at("prompt"));
    void js(promptTab.view.webContents, "Notification.requestPermission()", true);
    await until(() => w.state().permissionPrompt !== null, 4000);
    await verify("a permission prompt open");
    w.closeTab(promptTab.id);
    await verify("a tab closed with its permission prompt open");
    check("tab close: the permission prompt of a closed tab goes with it", w.state().permissionPrompt === null, w.state().permissionPrompt);

    // Split view: a shown pane, a pane in the background, a tab outside the split.
    const left = await open(at("left"));
    const right = await open(at("right"));
    w.enterSplit(left.id, right.id);
    await verify("a split");
    w.closeTab(left.id);
    await verify("the focused pane of a two-pane split closed");
    const p1 = await open(at("pane-1"));
    const p2 = await open(at("pane-2"));
    const p3 = await open(at("pane-3"));
    const outside = await open(at("outside"), { activate: false });
    w.enterSplit(p1.id, p2.id);
    w.addToSplit(p3.id);
    await verify("a three-pane split");
    w.closeTab(p2.id);
    await verify("a background pane of a three-pane split closed");
    w.closeTab(outside.id);
    await verify("a tab outside the split closed");
    w.activate(right.id);
    w.closeTab(p3.id);
    w.closeTab(p1.id);
    await verify("the rest of the split closed while another tab is shown");

    // Pinned and grouped tabs, a collapsed group closed whole.
    const pinned = await open(at("pinned"));
    w.pin(pinned.id, true);
    const g1 = await open(at("group-1"));
    const g2 = await open(at("group-2"));
    const g3 = await open(at("group-3"));
    const group = w.createGroup([g1.id, g2.id, g3.id], { title: "Closing" });
    await verify("pinned and grouped tabs");
    w.closeTab(pinned.id);
    await verify("a pinned tab closed");
    w.closeTab(g3.id);
    await verify("a grouped tab closed while shown");
    const after = await open(at("after-group"));
    if (group) w.updateGroup(group.id, { collapsed: true });
    await verify("a collapsed group");
    if (group) w.closeGroup(group.id);
    await verify("a collapsed group closed");
    check("tab close: closing a group closes its tabs", !w.hasTab(g1.id) && !w.hasTab(g2.id) && w.hasTab(after.id));

    // A container tab.
    const container = w.profile.containers.add("Tab close smoke", "blue");
    containerId = container.id;
    const boxed = await open(at("container"), { containerId: container.id });
    await verify("a container tab");
    w.closeTab(boxed.id);
    await verify("a container tab closed");

    // An agent run working in a tab that is closed under it.
    ctx.agentRunner.setTestProvider(loopProvider(at("agent")));
    ctx.agentRunner.start(w, "Read the page again and again");
    await until(() => (ctx.agentRunner.windowExtras(w).agentRun?.stepCount ?? 0) >= 2, 12_000);
    const runTab = ctx.agentRunner.windowExtras(w).agentRun?.tabId ?? null;
    check("tab close: an agent run works in a tab of the window", runTab !== null && w.hasTab(runTab), ctx.agentRunner.windowExtras(w).agentRun);
    await verify("an agent run at work");
    if (runTab) w.closeTab(runTab);
    await sleep(800);
    await verify("the agent run's tab closed");
    ctx.agentRunner.stop(w);
    await until(() => ctx.agentRunner.windowExtras(w).agentRun?.status !== "running", 6000);
    await verify("the agent run stopped");

    // Close other tabs and close tabs to the right, over a mix of states.
    const mix = [await open(at("mix-1")), await open("corvus://history/"), await open(at("mix-3"), { activate: false }), await open(at("mix-4"), { activate: false, lazy: true, title: "Close mix-4" })];
    w.sleepTab(mix[2]!.id);
    const keep = mix[1]!;
    const ids = w.tabIds();
    w.closeTabs(ids.slice(ids.indexOf(keep.id) + 1));
    await verify("close tabs to the right");
    w.closeTabs(w.tabIds().filter((id) => id !== keep.id));
    await verify("close other tabs");
    check("tab close: close other tabs leaves just the one", w.tabIds().join() === keep.id && w.hasTab(keep.id) && (!first || !w.hasTab(first.id)));

    // A private window: its tabs, then its last one (the window goes).
    const pw = ctx.windows.openPrivate(profileId, [at("private-1"), at("private-2")]);
    windows.push(pw);
    await until(async () => (await js<boolean>(pw.chrome.webContents, "Boolean(document.querySelector('.omni-input'))")) === true, 10_000);
    const privateTabs = pw.tabIds();
    await verify("a private window", pw);
    pw.closeTab(privateTabs[0]!);
    await verify("a private tab closed while shown", pw);
    const lastPrivate = pw.tabIds()[0];
    if (lastPrivate) pw.closeTab(lastPrivate);
    check("tab close: closing its last tab closes the private window", await until(() => pw.isDisposed(), 4000));
    await verify("the main window after the private one closed");

    // Pages that close themselves (window.close()), and popups their opener closes.
    const selfClosing = await open(at("self-closing"));
    await js(selfClosing.view.webContents, "window.close()");
    check("tab close: a page's window.close() closes its tab", await gone(selfClosing.id), { page: (selfClosing.view.webContents as WebContents | undefined)?.isDestroyed() ?? "gone" });
    await verify("a page closed itself");
    await capture("tab-close-self-closed", w.chrome.webContents);
    const opener = await open(at("opener"));
    await js(opener.view.webContents, `window.__popup = window.open(${JSON.stringify(at("popup"))}, "_blank"); true`, true);
    await until(() => w.activeTab()?.url === at("popup"), 5000);
    const popup = w.activeTab();
    if (popup && popup.id !== opener.id) {
      await loaded(popup);
      await verify("a popup opened in a tab");
      await js(popup.view.webContents, "window.close()");
      check("tab close: a popup that closes itself closes its tab", await gone(popup.id));
      await verify("a popup closed itself");
    } else {
      check("tab close: window.open opens a tab", false, { active: w.activeTab()?.url });
    }
    await js(opener.view.webContents, `window.__popup = window.open(${JSON.stringify(at("popup-2"))}, "_blank"); true`, true);
    await until(() => w.activeTab()?.url === at("popup-2"), 5000);
    const popup2 = w.activeTab();
    if (popup2 && popup2.id !== opener.id) {
      await loaded(popup2);
      w.activate(opener.id);
      await js(opener.view.webContents, "window.__popup.close(); true");
      check("tab close: a popup its opener closes closes its tab", await gone(popup2.id));
      await verify("a popup closed by its opener");
    } else {
      check("tab close: window.open opens a second tab", false, { active: w.activeTab()?.url });
    }
    await checkOneTabPerClose(ctx, w, at, { check, verify, loaded, gone });

    // Background work still running when its tab (or its window) closes: once the page is gone, what
    // comes after an await finds it gone and stops, with nothing thrown in the main process.
    ctx.assist.setTestProvider(slowProvider());
    const article = `${base}article`;
    // Page-load work (reader probe, translation offer, page index, saved notes, logins): the tab
    // closes the moment its page has loaded, in the background and while shown.
    for (const activate of [false, true]) {
      const loading = w.createTab(article, { activate });
      loading.view.webContents.once("did-finish-load", () => w.closeTab(loading.id));
      check(`tab close: a tab closes as its page finishes loading (${activate ? "shown" : "background"})`, await until(() => !w.hasTab(loading.id), 10_000));
    }
    const annotation = w.profile.annotations.add({ url: article, pageTitle: "Raben", color: "yellow", note: "", anchor: { quote: "Raben", prefix: "", suffix: "" } });
    await sleep(600);
    await verify("tabs closed as their pages finished loading");
    // A translation from the address bar, a summary and an Assist translation under way.
    const translating = await open(article);
    void ctx.translate.translate(w, translating);
    const summarizing = await open(article, { activate: false });
    ctx.assist.runPage(w, summarizing, "summarize");
    const assistTranslating = await open(article, { activate: false });
    ctx.assist.runPage(w, assistTranslating, "translate-page");
    await sleep(400);
    const started = await until(() => w.state().translate?.state === "translating", 20_000);
    w.closeTabs([translating.id, summarizing.id, assistTranslating.id]);
    // Longer than the provider takes to answer: whatever kept going has ended by now.
    await sleep(2500);
    check("tab close: a translation was under way when its tab closed", started);
    check("tab close: a closed tab's translation leaves nothing behind", ctx.translate.barState(translating) === null, ctx.translate.barState(translating));
    await verify("tabs closed while they were translated and summarized");
    // The same in a window that closes.
    const busy = ctx.windows.open(profileId, [article]);
    windows.push(busy);
    const busyFirst = busy.activeTab();
    if (busyFirst) await loaded(busyFirst);
    const busySecond = await open(article, {}, busy);
    if (busyFirst) void ctx.translate.translate(busy, busyFirst);
    ctx.assist.runPage(busy, busySecond, "translate-page");
    await sleep(400);
    busy.close();
    check("tab close: a window closes while its tabs translate", await until(() => busy.isDisposed(), 4000));
    await sleep(2500);
    await verify("a window closed while its tabs translated", busy);
    // An agent waiting on a tab, and loading a page in it, when the tab closes: it hears that the tab closed.
    const agentTab = await open(at("agent-wait"));
    const waiting = ctx.controller.waitFor(agentTab.id, { text: "text that never shows", timeoutMs: 15_000 }).then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    const navigating = ctx.controller.navigate(agentTab.id, `${base}slow`).then(
      () => "resolved",
      (err: unknown) => (err instanceof Error ? err.message : String(err)),
    );
    await sleep(500);
    w.closeTab(agentTab.id);
    const [waited, navigated] = await Promise.all([waiting, navigating]);
    check("tab close: an agent waiting on a tab hears that it closed", /closed/.test(waited), { waited, navigated });
    await verify("an agent's tab closed while it waited and loaded");
    // A page watch checked from a tab that closes while the check runs.
    ctx.monitor.setTestFetcher(async () => {
      await sleep(800);
      return "Raben gehören zu den klügsten Vögeln der Welt.";
    });
    const watchFrom = await open(at("watch-from"));
    ctx.monitor.watchTab(w, { url: "https://watched.example.com/raben", title: "Raben" });
    w.closeTab(watchFrom.id);
    const watches = ctx.monitor.storeFor(w.profile);
    const watch = watches.list().find((x) => x.url.startsWith("https://watched.example.com/"));
    const checked = await until(() => Boolean(watch && watches.get(watch.id)?.lastCheckedAt), 6000);
    check("tab close: a page watch check ends normally after the tab it was started from closed", checked && watches.get(watch?.id ?? "")?.lastResult === "ok", watch && watches.get(watch.id));
    if (watch) watches.remove(watch.id);
    w.closeTabs(w.tabIds().filter((id) => internalPageOf(w.getTab(id)?.url ?? "") === "watches"));
    await verify("a page watch checked from a closed tab");
    // A page's menu left open while its tab closed: what is picked in it then does nothing.
    const late = await open(article);
    w.closeTab(late.id);
    await until(() => pageOf(late.view) === null, 4000);
    const outcomes = await Promise.allSettled([
      ctx.assist.writeInField(w, late, "fix"),
      ctx.translate.translate(w, late),
      ctx.translate.showOriginal(w, late),
      ctx.reader.probe(w, late),
      ctx.adblock.pickElement(w, late),
      ctx.grabber.grabTab(w, late.id),
      ctx.grabber.grabSelection(w, late.id),
      ctx.assist.restoreTranslation(late),
      (async () => {
        ctx.assist.runPage(w, late, "summarize");
        ctx.assist.runSelection(w, late, "explain", "Raben");
        w.zoomTab(late, 1);
        w.proceedPastCertError(late);
        w.leaveCertError(late);
      })(),
    ]);
    await sleep(300);
    const rejected = outcomes.flatMap((o, i) => (o.status === "rejected" ? [`${i}: ${o.reason instanceof Error ? o.reason.message : String(o.reason)}`] : []));
    check("tab close: actions from a page menu left open after its tab closed do nothing", rejected.length === 0 && pageOf(late.view) === null, rejected);
    ctx.assist.close(w);
    if (annotation) w.profile.annotations.remove(annotation.id);
    await verify("actions on a closed tab");

    // A part of the window's state that throws: it is logged, and the strip and the address bar still follow the tabs.
    const copiedLinks = ctx.grabber.copiedLinks;
    ctx.grabber.copiedLinks = () => {
      throw new Error("smoke: a broken part of the window state");
    };
    try {
      const kept = await open(at("broken-1"));
      const closed = await open(at("broken-2"));
      w.closeTab(closed.id);
      let view: ChromeView | null = null;
      const follows = await until(async () => {
        const now = await js<ChromeView>(w.chrome.webContents, PROBE);
        view = now;
        if (!now) return false;
        return JSON.stringify(now.received.ids) === JSON.stringify(w.tabIds()) && now.received.active === kept.id && now.tabs.find((t) => t.active)?.title === "Close broken-1" && [displayUrl(kept.url), kept.url].includes(now.omni ?? "");
      }, 5000);
      check("tab close: with a part of the window state broken, the strip and the address bar still follow the tabs", follows && stateFailures > 0 && errors.length === seen, { view, strip: w.tabIds(), stateFailures, errors: errors.slice(seen) });
    } finally {
      ctx.grabber.copiedLinks = copiedLinks;
    }
    await verify("the window state builds again");

    // The window closes: nothing of it is left behind for the profile's other windows.
    w.close();
    check("tab close: a closed window leaves the window list", await until(() => w.isDisposed() && !ctx.windows.all().includes(w), 4000));
    await verify("the smoke window closed", w);
    await verify("the first window after another window of its profile closed", win);
  } catch (err) {
    check("tab close smoke", false, err instanceof Error ? err.stack : String(err));
  } finally {
    ctx.agentRunner.stop(w);
    ctx.agentRunner.clear(w);
    ctx.agentRunner.setTestProvider(undefined);
    ctx.assist.setTestProvider(undefined);
    ctx.monitor.setTestFetcher(undefined);
    for (const win2 of windows) if (!win2.isDisposed()) win2.close();
    if (containerId) w.profile.containers.remove(containerId);
    ctx.certErrors.exceptions.revoke(win.profile.session, "corvus-smoke.test");
    ctx.settings.update({ appearance: { tabLayout: appearance.tabLayout } });
    ctx.crashReporter.record = record;
    server.close();
    router?.close();
    await sleep(300);
  }
}
