// Dark mode for web pages, inside each frame: tells the main process whether the page is dark by its
// own colours, sets a site's own theme switch, and keeps text readable where the engine's darkening
// would not. Exposes nothing to the page.
import { ipcRenderer, webFrame, type IpcRendererEvent } from "electron";
import {
  DARK_LUMINANCE,
  THEME_SWITCHES,
  WEB_DARK_ASK_CHANNEL,
  WEB_DARK_PUSH_CHANNEL,
  WEB_DARK_REPORT_CHANNEL,
  darkened,
  isDarkPage,
  losesContrast,
  luminance,
  themeSwitchOf,
  type DarkFrame,
  type DarkReport,
  type Rgb,
  type ThemeSwitch,
} from "../shared/web-dark";

// Type-checked with the Node project (no DOM lib); declare the globals it reads.
/* eslint-disable @typescript-eslint/no-explicit-any */
declare const location: { protocol: string };
declare const document: any;
declare const window: any;
declare const getComputedStyle: (el: any) => any;
declare const requestIdleCallback: (run: (deadline: { timeRemaining(): number }) => void, options?: { timeout: number }) => void;
declare const MutationObserver: new (run: () => void) => { observe(target: any, options: object): void; disconnect(): void };
declare const OffscreenCanvas: new (w: number, h: number) => any;

/** The page is looked at again this long after it changes. */
const LOOK_AFTER_MS = 250;
/** A theme switch may fade in: what it did shows after this. */
const THEME_SETTLE_MS = 400;
const GRID = 6;
const MAX_RULES = 20_000;
/** An element this share of the window or more is part of the page, not a button or a label. */
const LARGE_SHARE = 0.3;
const PICTURES = new Set(["IMG", "VIDEO", "CANVAS", "IFRAME", "EMBED", "OBJECT", "FRAME"]);

type Color = { rgb: Rgb; alpha: number };

const colors = new Map<string, Color>();
let canvas: any = null;

/** A computed colour, in whatever colour space the page wrote it. */
function parse(value: string): Color {
  const known = colors.get(value);
  if (known) return known;
  let color: Color;
  const plain = /^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/.exec(value);
  if (plain) color = { rgb: [Number(plain[1]), Number(plain[2]), Number(plain[3])], alpha: plain[4] === undefined ? 1 : Number(plain[4]) };
  else {
    canvas ??= new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = "transparent";
    canvas.fillStyle = value;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    color = { rgb: [r, g, b], alpha: a / 255 };
  }
  if (colors.size > 5000) colors.clear();
  colors.set(value, color);
  return color;
}

let shownDark = false;
const followers: Array<(dark: boolean) => void> = [];

/** For what Corvus itself draws in a page: runs now and whenever this frame starts or stops being dark. */
export function onWebDark(follow: (dark: boolean) => void): void {
  followers.push(follow);
  follow(shownDark);
}

const parentOf = (el: any): any => el.parentElement ?? el.getRootNode()?.host ?? null;

export function installWebDark(): void {
  if (!["http:", "https:", "file:"].includes(location.protocol)) return;
  const top = window.top === window;
  let frame: DarkFrame = { dark: false, plan: { scheme: null, auto: false }, tryThemes: false };
  let observer: { disconnect(): void } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastReport = "";
  let lastDark = false;
  let themesTried = false;
  let theme: ThemeSwitch | null = null;
  /** Something light came into view further down a page that started dark: it stays a light one, so it does not go back and forth. */
  let lightBelow = false;
  let scrolled = false;
  let scan = 0;
  let quietUntil = 0;
  /** Styles changed to keep text readable, with what they were. */
  const fixed = new Map<any, { property: string; value: string; priority: string; background: Rgb }>();

  // ---------------------------------------------------------------- the page's own colours

  const declaredScheme = (): string => {
    const own = String(getComputedStyle(document.documentElement).colorScheme);
    return own !== "normal" ? own : String(document.querySelector("meta[name='color-scheme' i]")?.content ?? "").toLowerCase();
  };

  /** The colour behind everything: html's background, else body's, else the browser's. */
  const pageColor = (scheme: string): Rgb => {
    for (const el of [document.documentElement, document.body]) {
      const color = el ? parse(getComputedStyle(el).backgroundColor) : null;
      if (color && color.alpha >= 0.5) return color.rgb;
    }
    return /\bdark\b/.test(scheme) && (frame.plan.scheme === "dark" || !/\blight\b/.test(scheme)) ? [18, 18, 18] : [255, 255, 255];
  };

  /** What is painted under an element's text by its own colours; null: a picture. */
  const backgroundOf = (el: any, page: Rgb, seen: Map<any, Rgb | null>): Rgb | null => {
    const path: any[] = [];
    let found: Rgb | null = page;
    for (let at = el; at; at = parentOf(at)) {
      if (seen.has(at)) {
        found = seen.get(at)!;
        break;
      }
      path.push(at);
      if (PICTURES.has(at.tagName)) {
        found = null;
        break;
      }
      const fix = fixed.get(at);
      const style = getComputedStyle(at);
      const color = fix ? { rgb: fix.background, alpha: 1 } : parse(style.backgroundColor);
      if (String(style.backgroundImage).includes("url(")) {
        found = null;
        break;
      }
      if (color.alpha >= 0.5) {
        found = color.rgb;
        break;
      }
    }
    for (const at of path) seen.set(at, found);
    return found;
  };

  /** On a light page, a dark first screen may be only its header: something dark must go on to the end. */
  const darkToTheEnd = (): boolean => {
    const { scrollHeight } = document.documentElement;
    if (scrollHeight < window.innerHeight * 1.2) return true;
    for (let el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2); el; el = parentOf(el)) {
      const color = parse(getComputedStyle(el).backgroundColor);
      if (color.alpha >= 0.5 && luminance(...color.rgb) < DARK_LUMINANCE && el.getBoundingClientRect().height > scrollHeight * 0.8) return true;
    }
    return false;
  };

  const isDark = (scheme: string): boolean => {
    const page = pageColor(scheme);
    const width = window.innerWidth;
    const height = window.innerHeight;
    const seen = new Map<any, Rgb | null>();
    const points: Array<number | null> = [];
    for (let i = 0; i < GRID * GRID; i++) {
      let el = document.elementFromPoint(((i % GRID) + 0.5) * (width / GRID), (Math.floor(i / GRID) + 0.5) * (height / GRID));
      while (el?.shadowRoot) {
        const inner = el.shadowRoot.elementFromPoint(((i % GRID) + 0.5) * (width / GRID), (Math.floor(i / GRID) + 0.5) * (height / GRID));
        if (!inner || inner === el) break;
        el = inner;
      }
      if (!el) continue;
      const color = backgroundOf(el, page, seen);
      points.push(color ? luminance(...color) : null);
    }
    return isDarkPage(points, luminance(...page)) && (luminance(...page) < DARK_LUMINANCE || darkToTheEnd());
  };

  // ---------------------------------------------------------------- the site's theme switch

  const setTheme = (name: ThemeSwitch, on: boolean): void => {
    const { attribute, value } = THEME_SWITCHES[name];
    const root = document.documentElement;
    if (attribute === "class") root.classList.toggle(value, on);
    else if (on) {
      previousTheme = root.getAttribute(attribute);
      root.setAttribute(attribute, value);
    } else if (previousTheme === null || previousTheme === value) root.removeAttribute(attribute);
    else root.setAttribute(attribute, previousTheme);
  };
  let previousTheme: string | null = null;

  const isSet = (name: ThemeSwitch): boolean => {
    const { attribute, value } = THEME_SWITCHES[name];
    const root = document.documentElement;
    return attribute === "class" ? root.classList.contains(value) : root.getAttribute(attribute) === value;
  };

  /** Theme switches the page's own style sheets have rules for (sheets of other sites cannot be read). */
  const themesInStyles = (): ThemeSwitch[] => {
    const found = new Set<ThemeSwitch>();
    let left = MAX_RULES;
    const walk = (rules: any): void => {
      for (const rule of rules) {
        if (left-- <= 0) return;
        const name = rule.selectorText ? themeSwitchOf(rule.selectorText) : null;
        if (name) found.add(name);
        if (rule.cssRules?.length) walk(rule.cssRules);
      }
    };
    for (const sheet of [...document.styleSheets, ...(document.adoptedStyleSheets ?? [])]) {
      try {
        walk(sheet.cssRules);
      } catch {
        // Another site's style sheet.
      }
    }
    return [...found].filter((name) => !isSet(name)).slice(0, 3);
  };

  // Meanwhile the page is not judged: it may be dark with a switch that is not settled yet.
  let trying = false;
  const tryThemes = async (): Promise<void> => {
    themesTried = true;
    trying = true;
    for (const name of themesInStyles()) {
      setTheme(name, true);
      await new Promise((done) => setTimeout(done, THEME_SETTLE_MS));
      if (!frame.dark) {
        setTheme(name, false);
        break;
      }
      if (isDark(declaredScheme())) {
        theme = name;
        break;
      }
      setTheme(name, false);
    }
    trying = false;
  };

  // ---------------------------------------------------------------- readable text

  const putBack = (el: any, property: string, was: { value: string; priority: string }): void => {
    if (was.value) el.style.setProperty(property, was.value, was.priority);
    else el.style.removeProperty(property);
  };

  const restoreText = (): void => {
    scan++;
    for (const [el, was] of fixed) putBack(el, was.property, was);
    fixed.clear();
  };

  /**
   * Text the engine turns light over a background it keeps: a button or a label stays as the site
   * made it, a large area gets a darker background. In idle moments, a few elements at a time.
   */
  const fixText = (): void => {
    const run = ++scan;
    const page = pageColor(declaredScheme());
    const area = window.innerWidth * window.innerHeight * LARGE_SHARE;
    const seen = new Map<any, Rgb | null>();
    const started = Date.now();
    const roots: any[] = [document];
    let walker: any = null;
    const step = (deadline: { timeRemaining(): number }): void => {
      if (run !== scan) return;
      do {
        const node = walker?.nextNode();
        if (!node) {
          const root = roots.shift();
          if (!root) {
            quietUntil = Date.now() + Math.min(10_000, 4 * (Date.now() - started));
            return;
          }
          walker = document.createTreeWalker(root, 1 | 4);
          continue;
        }
        if (node.nodeType === 1) {
          if (node.shadowRoot) roots.push(node.shadowRoot);
          continue;
        }
        const el = parentOf(node) ?? node.parentNode?.host;
        if (!el || !node.data.trim()) continue;
        const background = backgroundOf(el, page, seen);
        if (!background || !losesContrast(parse(getComputedStyle(el).color).rgb, background)) continue;
        let owner = el;
        while (owner && !fixed.has(owner) && parse(getComputedStyle(owner).backgroundColor).alpha < 0.5) owner = parentOf(owner);
        if (!owner || fixed.has(owner) || !owner.style) continue;
        const box = owner.getBoundingClientRect();
        const keep = frame.plan.scheme === "dark" && box.width * box.height < area;
        const property = keep ? "color-scheme" : "background-color";
        fixed.set(owner, { property, value: owner.style.getPropertyValue(property), priority: owner.style.getPropertyPriority(property), background });
        owner.style.setProperty(property, keep ? "only light" : `rgb(${darkened(background).join(", ")})`, "important");
      } while (deadline.timeRemaining() > 2);
      requestIdleCallback(step, { timeout: 1000 });
    };
    requestIdleCallback(step, { timeout: 1000 });
  };

  // ---------------------------------------------------------------- keeping an eye on the page

  const look = async (): Promise<void> => {
    timer = null;
    if (!frame.dark || trying || !document.documentElement) return;
    const scheme = declaredScheme();
    const wasDark = lastDark;
    let dark = !lightBelow && isDark(scheme);
    if (scrolled && wasDark && !dark) lightBelow = true;
    scrolled = false;
    const optsOut = /\bonly\b/.test(scheme) || (frame.plan.scheme === "dark" && /\bdark\b/.test(scheme));
    if (top && !dark && !optsOut && frame.tryThemes && !themesTried && document.readyState === "complete") {
      await tryThemes();
      if (!frame.dark) return;
      dark = isDark(declaredScheme());
    }
    if (top) {
      lastDark = dark;
      const report: DarkReport = { media: /^(image|video|audio)\//.test(document.contentType), dark, optsOut, ...(dark && theme && isSet(theme) ? { theme } : {}) };
      const text = JSON.stringify(report);
      if (text !== lastReport) ipcRenderer.send(WEB_DARK_REPORT_CHANNEL, report);
      lastReport = text;
    }
    // The engine leaves other frames' plan to the page's own; a dark one needs nothing.
    if (dark) restoreText();
    else fixText();
  };

  const lookSoon = (): void => {
    if (timer === null && frame.dark) timer = setTimeout(() => void look(), Math.max(LOOK_AFTER_MS, quietUntil - Date.now()));
  };

  const update = (next: DarkFrame): void => {
    const started = !frame.dark && next.dark;
    const schemeChanged = frame.plan.scheme !== next.plan.scheme;
    frame = next;
    if (shownDark !== next.dark) {
      shownDark = next.dark;
      for (const follow of followers) follow(shownDark);
    }
    if (!next.dark) {
      observer?.disconnect();
      observer = null;
      lastReport = "";
      lastDark = false;
      lightBelow = false;
      restoreText();
      if (theme) setTheme(theme, false);
      theme = null;
      themesTried = false;
      return;
    }
    if (next.plan.theme && !theme) {
      // Set before the first paint (see main/web-dark-service.ts), or by another tab of the site.
      theme = next.plan.theme;
      if (!isSet(theme)) setTheme(theme, true);
    }
    if (started) {
      const watch = new MutationObserver(lookSoon);
      watch.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", ...new Set(Object.values(THEME_SWITCHES).map((s) => s.attribute))] });
      watch.observe(document, { childList: true, subtree: true });
      if (document.body) watch.observe(document.body, { attributes: true, attributeFilter: ["class", "style"] });
      observer = watch;
    }
    if (schemeChanged) restoreText();
    void look();
  };

  let told = false;
  const tell = (next: DarkFrame | null): void => {
    told = true;
    if (next) update(next);
  };
  ipcRenderer.on(WEB_DARK_PUSH_CHANNEL, (_event: IpcRendererEvent, next: DarkFrame) => tell(next));
  const ask = (): void => void ipcRenderer.invoke(WEB_DARK_ASK_CHANNEL).then(tell, () => undefined);
  if (document.readyState === "loading") window.addEventListener("DOMContentLoaded", ask, { once: true });
  else ask();
  window.addEventListener("load", lookSoon, { once: true });
  window.addEventListener("resize", lookSoon, { passive: true });
  document.addEventListener(
    "scroll",
    () => {
      if (!lastDark) return;
      scrolled = true;
      lookSoon();
    },
    { passive: true, capture: true },
  );
  // Paper gets the page's own colours (the engine already prints undarkened), on white: what is
  // behind a page, margins included, is dark.
  let paper: string | null = null;
  window.addEventListener("beforeprint", () => {
    // A page that prints as it loads does so before the answer is here.
    if (!told) tell(ipcRenderer.sendSync(WEB_DARK_ASK_CHANNEL) as DarkFrame | null);
    if (!frame.dark) return;
    restoreText();
    if (theme) setTheme(theme, false);
    paper ??= webFrame.insertCSS("@page { background: #fff }");
  });
  window.addEventListener("afterprint", () => {
    if (paper) webFrame.removeInsertedCSS(paper);
    paper = null;
    if (theme) setTheme(theme, true);
    lookSoon();
  });
}
