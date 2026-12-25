import { ipcMain, nativeTheme, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import {
  LEAVE_PLAN,
  THEME_SWITCHES,
  WEB_DARK_ASK_CHANNEL,
  WEB_DARK_PUSH_CHANNEL,
  WEB_DARK_REPORT_CHANNEL,
  darkWant,
  parseDarkReport,
  setSiteDark,
  settle,
  siteDarkFor,
  startPlan,
  webDarkKey,
  type DarkFrame,
  type DarkPlan,
  type DarkWant,
  type SiteDark,
  type SiteDarkChoice,
  type SiteDarkMap,
} from "../shared/web-dark";
import type { AppContext } from "./context";
import type { ProfileRuntime } from "./profiles";

interface Page {
  readonly profile: ProfileRuntime;
  readonly isPrivate: boolean;
  /** Paints the view's base again (see shared/page-base.ts). */
  readonly rebase: () => void;
  key: string | null;
  want: DarkWant;
  plan: DarkPlan;
  /** The plan the engine was last told, or null: nothing of dark mode is in it. */
  told: DarkPlan | null;
  /** DevTools sessions of the page's frames that run in processes of their own. */
  readonly frames: Set<string>;
  /** The script that sets the site's theme switch before each page paints. */
  themeScript: Promise<string | null> | null;
  hooked: boolean;
  /** Being printed: shown its light side meanwhile, which says nothing about the site. */
  printing: boolean;
}

interface AttachedTarget {
  sessionId: string;
  targetInfo?: { type?: string };
}

/**
 * Chromium also pauses the workers that a filter leaves out, without announcing them, so nobody could
 * start them again: only service workers, which it does not pause, are left out.
 */
const PAUSE_NEW_TARGETS = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "browser", exclude: true }, { type: "tab", exclude: true }, { type: "service_worker", exclude: true }, {}] };
const FRAME_ANSWER_MS = 3000;

/**
 * Dark mode for web pages: tells Chromium, per tab and over its
 * DevTools protocol, which colour scheme the page is asked for and whether to darken what stays
 * light. The page's tab preload reports how it turned out (preload/web-dark.ts), which settles this
 * page and is remembered for the site's next one. A tab that needs none of it is never debugged.
 */
export class WebDarkService {
  private readonly pages = new Map<WebContents, Page>();
  /** What private windows chose and learned, gone with the last of their tabs. */
  private readonly privateSites = new Map<ProfileRuntime, SiteDarkMap>();

  constructor(private readonly ctx: AppContext) {}

  start(): void {
    const answer = (event: IpcMainEvent | IpcMainInvokeEvent): DarkFrame | null => {
      const page = this.pages.get(event.sender);
      return page?.want === "dark" ? this.frameState(page) : null;
    };
    ipcMain.handle(WEB_DARK_ASK_CHANNEL, answer);
    ipcMain.on(WEB_DARK_ASK_CHANNEL, (event: IpcMainEvent) => {
      event.returnValue = answer(event);
    });
    ipcMain.on(WEB_DARK_REPORT_CHANNEL, (event: IpcMainEvent, raw: unknown) => {
      const page = this.pages.get(event.sender);
      const report = parseDarkReport(raw);
      if (!page || !report || page.printing || page.want !== "dark" || !page.key || event.senderFrame !== event.sender.mainFrame || webDarkKey(event.senderFrame.url) !== page.key) return;
      const next = settle(report, this.site(page));
      this.remember(page, { look: next.site.look, theme: next.site.theme });
      this.setPlan(event.sender, page, next.plan);
    });
    nativeTheme.on("updated", () => this.refresh());
    this.ctx.settings.onChange((next, prev) => {
      if (next.appearance.webDarkMode !== prev.appearance.webDarkMode) this.refresh();
    });
  }

  /** Whether a page of this address will be dark: the base painted behind it is dark too. */
  isDark(profile: ProfileRuntime, isPrivate: boolean, url: string): boolean {
    return this.wantFor(profile, isPrivate, webDarkKey(url)) === "dark";
  }

  /** Follows a page for as long as it lives, in whatever window its tab is. `loading`: the address it is on its way to already. */
  watch(wc: WebContents, opts: { profile: ProfileRuntime; isPrivate: boolean; rebase: () => void; loading?: string }): void {
    const page: Page = { ...opts, key: null, want: "leave", plan: LEAVE_PLAN, told: null, frames: new Set(), themeScript: null, hooked: false, printing: false };
    this.pages.set(wc, page);
    wc.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.starting(wc, page, details.url);
    });
    wc.on("did-redirect-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.starting(wc, page, details.url);
    });
    wc.on("did-navigate", () => {
      const { told } = page;
      this.enter(wc, page, wc.getURL());
      // What was sent while the page changed process may have stayed in the old one.
      if (told && page.told === told) {
        void this.paintAll(wc, page, told);
        this.setThemeScript(wc, page, told);
      }
    });
    // A navigation that never became a page (a download, a link stopped midway): back to the one on show.
    wc.on("did-stop-loading", () => {
      if (webDarkKey(wc.getURL()) !== page.key) this.enter(wc, page, wc.getURL());
    });
    wc.once("destroyed", () => {
      this.pages.delete(wc);
      if (page.isPrivate && ![...this.pages.values()].some((p) => p.isPrivate && p.profile === page.profile)) this.privateSites.delete(page.profile);
    });
    if (opts.loading) this.starting(wc, page, opts.loading);
  }

  /**
   * Prints a page. The engine itself leaves its darkening out on paper; a site's own dark theme is
   * asked for its light one until `print` is done.
   */
  async onPaper<T>(wc: WebContents, print: () => Promise<T>): Promise<T> {
    const page = this.pages.get(wc);
    if (!page || page.told?.scheme !== "dark") return print();
    page.printing = true;
    try {
      await this.paintAll(wc, page, { ...page.plan, scheme: "light" });
      return await print();
    } finally {
      page.printing = false;
      if (page.told && !wc.isDestroyed()) void this.paintAll(wc, page, page.plan);
    }
  }

  /** Corvus's own Print: the system's print dialog. */
  print(wc: WebContents): void {
    void this.onPaper(wc, () => new Promise<void>((done) => wc.print({}, () => done())));
  }

  /** The person's choice for a site (null: the general setting), as the quick switch shows it. */
  choice(profile: ProfileRuntime, isPrivate: boolean, url: string): { choice: SiteDarkChoice | null; general: boolean } | null {
    const key = webDarkKey(url);
    if (!key) return null;
    return { choice: this.siteOf(profile, isPrivate, key).choice ?? null, general: this.general(key) };
  }

  setChoice(profile: ProfileRuntime, isPrivate: boolean, url: string, choice: SiteDarkChoice | null): void {
    const key = webDarkKey(url);
    if (!key) return;
    // What was learned goes with it: the switch is also the way out when a site changed or was misjudged.
    this.store(profile, isPrivate, key, { choice: choice ?? undefined, look: undefined, theme: undefined });
    this.refresh(key);
  }

  // ---------------------------------------------------------------- what applies

  private general(key: string): boolean {
    return darkWant(key, this.ctx.settings.get().appearance.webDarkMode, nativeTheme.shouldUseDarkColors, undefined) === "dark";
  }

  private siteOf(profile: ProfileRuntime, isPrivate: boolean, key: string): SiteDark {
    const own = isPrivate ? this.privateSites.get(profile) : undefined;
    return own && Object.hasOwn(own, key) ? own[key]! : profile.siteSettings.dark(key);
  }

  private site(page: Page): SiteDark {
    return page.key ? this.siteOf(page.profile, page.isPrivate, page.key) : {};
  }

  private wantFor(profile: ProfileRuntime, isPrivate: boolean, key: string | null): DarkWant {
    if (!key) return "leave";
    return darkWant(key, this.ctx.settings.get().appearance.webDarkMode, nativeTheme.shouldUseDarkColors, this.siteOf(profile, isPrivate, key).choice);
  }

  private store(profile: ProfileRuntime, isPrivate: boolean, key: string, patch: { [K in keyof SiteDark]?: SiteDark[K] | undefined }): void {
    if (!isPrivate) return profile.siteSettings.setDark(key, patch);
    const own = this.privateSites.get(profile) ?? {};
    // A choice taken back in private stays taken back, whatever the profile has for the site.
    const next = setSiteDark({ ...own, [key]: this.siteOf(profile, true, key) }, key, patch);
    this.privateSites.set(profile, { ...next, [key]: siteDarkFor(next, key) });
  }

  private remember(page: Page, learned: Pick<{ [K in keyof SiteDark]: SiteDark[K] | undefined }, "look" | "theme">): void {
    const now = this.site(page);
    if (page.key && (now.look !== learned.look || now.theme !== learned.theme)) this.store(page.profile, page.isPrivate, page.key, learned);
  }

  // ---------------------------------------------------------------- following the page

  /**
   * A page on its way that will be dark is prepared for before it can paint; the one being left may
   * turn dark a moment early. Any other waits until it is there, so a dark page does not flash light.
   */
  private starting(wc: WebContents, page: Page, url: string): void {
    // A source view loads the page's own address.
    const key = wc.getURL().startsWith("view-source:") ? null : webDarkKey(url);
    if (this.wantFor(page.profile, page.isPrivate, key) === "dark") this.enter(wc, page, url);
  }

  private enter(wc: WebContents, page: Page, url: string): void {
    page.key = webDarkKey(url);
    page.want = this.wantFor(page.profile, page.isPrivate, page.key);
    this.setPlan(wc, page, startPlan(page.want, this.site(page)));
  }

  /** The setting, Corvus's theme or a site's choice changed: open pages follow without a reload. */
  private refresh(only?: string): void {
    for (const [wc, page] of this.pages) {
      if (wc.isDestroyed() || (only && page.key !== only)) continue;
      const want = this.wantFor(page.profile, page.isPrivate, page.key);
      if (want === page.want && !only) continue;
      page.want = want;
      this.setPlan(wc, page, startPlan(want, this.site(page)));
      page.rebase();
    }
  }

  private frameState(page: Page): DarkFrame {
    return { dark: page.want === "dark", plan: page.plan, tryThemes: page.want === "dark" && this.site(page).look !== "mixed" };
  }

  private setPlan(wc: WebContents, page: Page, plan: DarkPlan): void {
    page.plan = plan;
    if (page.told ? samePlan(page.told, plan) : samePlan(plan, LEAVE_PLAN)) return;
    this.tell(wc, page);
    const state = this.frameState(page);
    for (const frame of wc.mainFrame.framesInSubtree) {
      try {
        frame.send(WEB_DARK_PUSH_CHANNEL, state);
      } catch {
        // A frame going away has nothing to paint.
      }
    }
  }

  // ---------------------------------------------------------------- the engine

  /**
   * The debugger is shared (tab logs, WebScope, agents' file choosers and captures): attached here
   * only when a page needs it, never detached here, and attached again when another user lets go.
   */
  private tell(wc: WebContents, page: Page): void {
    if (wc.isDestroyed()) return;
    const dbg = wc.debugger;
    try {
      if (!dbg.isAttached()) dbg.attach("1.3");
    } catch {
      return;
    }
    if (!page.hooked) {
      page.hooked = true;
      dbg.on("message", (_event, method, params, parent) => {
        if (method === "Target.attachedToTarget") this.targetAttached(wc, page, params as AttachedTarget, parent || undefined);
        else if (method === "Target.detachedFromTarget") page.frames.delete((params as { sessionId: string }).sessionId);
      });
      dbg.on("detach", () => {
        page.frames.clear();
        page.themeScript = null;
        page.told = null;
        // Not from inside the detach, nor for a page that is closing.
        setImmediate(() => {
          if (this.pages.get(wc) === page && !wc.isDestroyed() && !samePlan(page.plan, LEAVE_PLAN)) this.tell(wc, page);
        });
      });
    }
    const { plan } = page;
    page.told = samePlan(plan, LEAVE_PLAN) ? null : plan;
    void this.paintAll(wc, page, plan);
    // Frames of other sites run in processes of their own and wait, unpainted, to be told the same.
    this.send(wc, "Target.setAutoAttach", page.told ? PAUSE_NEW_TARGETS : { autoAttach: false, waitForDebuggerOnStart: false, flatten: true });
    this.setThemeScript(wc, page, plan);
  }

  /** Everything announced here is stopped until it is told to go on: no path may leave it waiting. */
  private targetAttached(wc: WebContents, page: Page, { sessionId, targetInfo }: AttachedTarget, parent?: string): void {
    const release = (): Promise<unknown> => this.send(wc, "Runtime.runIfWaitingForDebugger", {}, sessionId);
    const letGo = (): Promise<unknown> => this.send(wc, "Target.detachFromTarget", { sessionId }, parent);
    if (targetInfo?.type !== "iframe") {
      void release().then(letGo);
      return;
    }
    page.frames.add(sessionId);
    // Told to go on before it has answered, the frame stays paused and takes the page around it along.
    const told = Promise.all([this.paint(wc, page.plan, sessionId), this.send(wc, "Target.setAutoAttach", PAUSE_NEW_TARGETS, sessionId)]);
    // A frame that does not answer is shown in its own colours rather than never.
    const late = setTimeout(() => void letGo(), FRAME_ANSWER_MS);
    void told.then(release).then(() => clearTimeout(late));
  }

  private paintAll(wc: WebContents, page: Page, plan: DarkPlan): Promise<unknown> {
    return Promise.all([undefined, ...page.frames].map((session) => this.paint(wc, plan, session)));
  }

  private paint(wc: WebContents, plan: DarkPlan, session?: string): Promise<unknown> {
    const media = this.send(wc, "Emulation.setEmulatedMedia", { features: plan.scheme ? [{ name: "prefers-color-scheme", value: plan.scheme }] : [] }, session);
    // A page dark by itself may still show another site's light frame.
    const auto = plan.auto || (session !== undefined && plan.scheme === "dark");
    return Promise.all([media, this.send(wc, "Emulation.setAutoDarkModeOverride", auto ? { enabled: true } : {}, session)]);
  }

  private setThemeScript(wc: WebContents, page: Page, plan: DarkPlan): void {
    const previous = page.themeScript;
    page.themeScript = null;
    void previous?.then((identifier) => identifier && this.send(wc, "Page.removeScriptToEvaluateOnNewDocument", { identifier }));
    if (!plan.theme || !page.key) return;
    // Scripts for new documents only run while the Page domain is on.
    void this.send(wc, "Page.enable", {});
    page.themeScript = this.send(wc, "Page.addScriptToEvaluateOnNewDocument", { source: themeScript(page.key, plan.theme), worldName: "corvus-dark", runImmediately: true }).then((answer) => (answer as { identifier?: string } | undefined)?.identifier ?? null);
  }

  /** Commands sent before the page has a process wait for it, so nothing waits for them. */
  private send(wc: WebContents, method: string, params: object, session?: string): Promise<unknown> {
    return wc.debugger.sendCommand(method, params, session).catch(() => undefined);
  }
}

function samePlan(a: DarkPlan, b: DarkPlan): boolean {
  return a.scheme === b.scheme && a.auto === b.auto && a.theme === b.theme;
}

/** Sets a site's theme switch on the page's <html> as soon as there is one. */
function themeScript(key: string, theme: keyof typeof THEME_SWITCHES): string {
  const { attribute, value } = THEME_SWITCHES[theme];
  return `(() => {
    if (window.top !== window || (location.protocol === "file:" ? "file" : location.hostname) !== ${JSON.stringify(key)}) return;
    const set = () => {
      const root = document.documentElement;
      if (!root) return false;
      ${attribute === "class" ? `root.classList.add(${JSON.stringify(value)});` : `root.setAttribute(${JSON.stringify(attribute)}, ${JSON.stringify(value)});`}
      return true;
    };
    if (!set()) new MutationObserver((_, observer) => { if (set()) observer.disconnect(); }).observe(document, { childList: true });
  })()`;
}
