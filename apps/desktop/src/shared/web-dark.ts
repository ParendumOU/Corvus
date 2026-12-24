/**
 * Dark mode for web pages: whether it applies to a page, what is remembered per site, and how a
 * page is judged dark.
 */

/** Settings > Appearance: off, only while Corvus itself is dark, or always. */
export type WebDarkMode = "off" | "theme" | "on";
export const WEB_DARK_MODES: readonly WebDarkMode[] = ["off", "theme", "on"];

/** What the person chose for one site; without a choice the general setting applies. */
export type SiteDarkChoice = "on" | "off";

/**
 * What a site needs beyond the usual start (its dark theme asked for, Corvus's dark style over what
 * stays light): "own" its colours are dark, so nothing goes over them; "switched" the same once its
 * theme switch is set; "mixed" only some of its pages are dark; "forced" it says it has a dark
 * theme (or wants none) but paints light, and only looks dark when treated as a light site.
 */
export type DarkLook = "own" | "switched" | "mixed" | "forced";
const DARK_LOOKS: readonly DarkLook[] = ["own", "switched", "mixed", "forced"];

/** The usual ways sites switch to their dark theme: a class or an attribute on <html>. */
export const THEME_SWITCHES = {
  dark: { attribute: "class", value: "dark" },
  "dark-mode": { attribute: "class", value: "dark-mode" },
  "dark-theme": { attribute: "class", value: "dark-theme" },
  "theme-dark": { attribute: "class", value: "theme-dark" },
  "data-theme": { attribute: "data-theme", value: "dark" },
  "data-bs-theme": { attribute: "data-bs-theme", value: "dark" },
  "data-color-scheme": { attribute: "data-color-scheme", value: "dark" },
  "data-color-mode": { attribute: "data-color-mode", value: "dark" },
  "data-mode": { attribute: "data-mode", value: "dark" },
} as const;
export type ThemeSwitch = keyof typeof THEME_SWITCHES;

export function isThemeSwitch(value: unknown): value is ThemeSwitch {
  return typeof value === "string" && Object.hasOwn(THEME_SWITCHES, value);
}

/** The theme switch a CSS rule hangs from, when its selector starts at the root with one. */
export function themeSwitchOf(selector: string): ThemeSwitch | null {
  const found = /(?:^|,|:is\(|:where\()\s*(?:html|:root)?(?:\.([\w-]+)|\[([\w-]+)=["']?dark["']?\s*i?\])/gi;
  for (const [, className, attribute] of selector.matchAll(found)) {
    const name = className ?? attribute?.toLowerCase();
    if (isThemeSwitch(name) && (THEME_SWITCHES[name].attribute === "class") === Boolean(className)) return name;
  }
  return null;
}

export interface SiteDark {
  choice?: SiteDarkChoice;
  /** How it went last time, so the next visit is right from its first paint. */
  look?: DarkLook;
  /** For "switched": the switch that worked. */
  theme?: ThemeSwitch;
}

export type SiteDarkMap = Record<string, SiteDark>;

/** Sites whose look is remembered without a choice of the person's; the oldest go first. */
export const MAX_REMEMBERED_LOOKS = 2000;

/** The site a page's dark mode is kept under (its host), or null for pages it never touches. */
export function webDarkKey(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.hostname.toLowerCase() || null;
  return parsed.protocol === "file:" ? "file" : null;
}

/** Whether a page of `key` should be dark. */
export function wantsDark(key: string | null, mode: WebDarkMode, corvusDark: boolean, choice: SiteDarkChoice | undefined): boolean {
  if (!key) return false;
  if (choice) return choice === "on";
  return mode === "on" || (mode === "theme" && corvusDark);
}

export function siteDarkFor(map: SiteDarkMap, key: string | null): SiteDark {
  return key && Object.hasOwn(map, key) ? map[key]! : {};
}

/** The map with `patch` applied to a site (undefined clears a field); the same map when nothing changes. */
export function setSiteDark(map: SiteDarkMap, key: string, patch: { [K in keyof SiteDark]?: SiteDark[K] | undefined }): SiteDarkMap {
  const before = siteDarkFor(map, key);
  const { choice, look, theme } = { ...before, ...patch };
  if (choice === before.choice && look === before.look && theme === before.theme) return map;
  // Written last, so the keys stay ordered from the oldest change to the newest.
  const next: SiteDarkMap = { ...map };
  delete next[key];
  if (choice || look) next[key] = { ...(choice ? { choice } : {}), ...(look ? { look } : {}), ...(theme ? { theme } : {}) };
  return trimLooks(next);
}

function trimLooks(map: SiteDarkMap): SiteDarkMap {
  const lookOnly = Object.keys(map).filter((key) => !map[key]!.choice);
  if (lookOnly.length <= MAX_REMEMBERED_LOOKS) return map;
  const drop = new Set(lookOnly.slice(0, lookOnly.length - MAX_REMEMBERED_LOOKS));
  return Object.fromEntries(Object.entries(map).filter(([key]) => !drop.has(key)));
}

export function reviveSiteDark(raw: unknown): SiteDarkMap {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const out: SiteDarkMap = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const { choice, look, theme } = value as { choice?: unknown; look?: unknown; theme?: unknown };
    if (look === "switched" && !isThemeSwitch(theme)) continue;
    const site: SiteDark = {
      ...(choice === "on" || choice === "off" ? { choice } : {}),
      ...(DARK_LOOKS.includes(look as DarkLook) ? { look: look as DarkLook } : {}),
      ...(look === "switched" ? { theme: theme as ThemeSwitch } : {}),
    };
    if (site.choice || site.look) out[key] = site;
  }
  return trimLooks(out);
}

// ---------------------------------------------------------------- how a page is painted

/** "dark" and "light" are asked for; "leave" is the page as it is without this feature. */
export type DarkWant = "dark" | "light" | "leave";

/** What the browser engine is told for a page (see main/web-dark-service.ts). */
export interface DarkPlan {
  /** The value prefers-color-scheme takes in the page; null: Corvus's own theme, as always. */
  scheme: "dark" | "light" | null;
  /** The engine darkens what is painted light. */
  auto: boolean;
  /** The site's theme switch, set before the page paints. */
  theme?: ThemeSwitch;
}

/**
 * What the person asked for: a site turned off by name is shown light even while Corvus is dark
 * (its own dark theme would otherwise stay, and the switch would seem to do nothing).
 */
export function darkWant(key: string | null, mode: WebDarkMode, corvusDark: boolean, choice: SiteDarkChoice | undefined): DarkWant {
  if (wantsDark(key, mode, corvusDark, choice)) return "dark";
  return key && choice === "off" ? "light" : "leave";
}

export const LEAVE_PLAN: DarkPlan = { scheme: null, auto: false };

/** How a page starts, from what its site is known to need. */
export function startPlan(want: DarkWant, site: SiteDark): DarkPlan {
  if (want === "leave") return LEAVE_PLAN;
  if (want === "light") return { scheme: "light", auto: false };
  if (site.look === "own") return { scheme: "dark", auto: false };
  if (site.look === "switched" && site.theme) return { scheme: "dark", auto: false, theme: site.theme };
  // With a light preference the engine darkens every page, also those that opt out of it.
  if (site.look === "forced") return { scheme: "light", auto: true };
  return { scheme: "dark", auto: true };
}

/** What a dark page's own document says about itself. */
export interface DarkReport {
  /** A picture or a film opened by itself. */
  media: boolean;
  /** Its own colours are dark. */
  dark: boolean;
  /** It says it is dark already, or asks not to be darkened: the engine leaves it as it is. */
  optsOut: boolean;
  /** Its theme switch, when that is what made it dark. */
  theme?: ThemeSwitch;
}

/** The plan and the site's memory once a page that should be dark has been looked at. */
export function settle(report: DarkReport, site: SiteDark): { plan: DarkPlan; site: Pick<SiteDark, "look" | "theme"> } {
  const keep = { ...(site.look ? { look: site.look } : {}), ...(site.theme ? { theme: site.theme } : {}) };
  if (report.media) return { plan: LEAVE_PLAN, site: keep };
  // Known to paint light whatever it declares: its preference is not asked again.
  if (site.look === "forced") return { plan: { scheme: "light", auto: !report.dark }, site: keep };
  if (report.dark) {
    const plan: DarkPlan = { scheme: "dark", auto: false, ...(report.theme ? { theme: report.theme } : {}) };
    if (site.look === "mixed") return { plan, site: keep };
    return { plan, site: report.theme ? { look: "switched", theme: report.theme } : { look: "own" } };
  }
  if (report.optsOut) return { plan: { scheme: "light", auto: true }, site: { look: "forced" } };
  return { plan: { scheme: "dark", auto: true }, site: site.look === "own" || site.look === "switched" ? { look: "mixed" } : keep };
}

/** Frame's tab preload to main, once its document is parsed: what to do in it (DarkFrame). */
export const WEB_DARK_ASK_CHANNEL = "corvus:web-dark-ask";
/** Main to every frame of a tab: the same, when it changes. */
export const WEB_DARK_PUSH_CHANNEL = "corvus:web-dark";
/** A tab's top frame to main: a DarkReport. */
export const WEB_DARK_REPORT_CHANNEL = "corvus:web-dark-report";

export interface DarkFrame {
  /** The page should be dark: the frame keeps an eye on it. */
  dark: boolean;
  plan: DarkPlan;
  /** Whether to look for a theme switch in a page that stays light. */
  tryThemes: boolean;
}

export function parseDarkReport(raw: unknown): DarkReport | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { media, dark, optsOut, theme } = raw as Record<string, unknown>;
  return { media: media === true, dark: dark === true, optsOut: optsOut === true, ...(isThemeSwitch(theme) ? { theme } : {}) };
}

// ---------------------------------------------------------------- judging a page

/** WCAG relative luminance under which a background counts as dark (about #757575). */
export const DARK_LUMINANCE = 0.18;
/** Share of the page's sampled points that must be dark for the page to count as dark. */
const DARK_SHARE = 0.8;

/** WCAG relative luminance (0 to 1) of an sRGB colour with channels 0 to 255. */
export function luminance(r: number, g: number, b: number): number {
  const channel = (c: number): number => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/**
 * Whether a page is dark by its own colours, from the backgrounds under a grid of points (null: a
 * picture, unknown), or the page's own background when they say nothing. When in doubt it is light: darkening a dark page
 * hardly changes it, while a light one with a coloured header would stay white.
 */
export function isDarkPage(points: ReadonlyArray<number | null>, page: number): boolean {
  const known = points.filter((p): p is number => p !== null);
  if (known.length === 0) return page < DARK_LUMINANCE;
  return known.filter((p) => p < DARK_LUMINANCE).length / known.length >= DARK_SHARE;
}

export type Rgb = readonly [r: number, g: number, b: number];

/** Chromium's auto dark mode keeps backgrounds up to this brightness, and lightens text under the other. */
const KEPT_BACKGROUND = 205;
const LIGHTENED_TEXT = 150;
/** Luminance over which white text has less than WCAG AA's 4.5:1. */
const TOO_LIGHT_FOR_WHITE = 1.05 / 4.5 - 0.05;

const brightness = ([r, g, b]: Rgb): number => Math.floor((r * 299 + g * 587 + b * 114) / 1000);

/** Whether darkening would leave light text on a background that stays light (black text on a yellow button). */
export function losesContrast(text: Rgb, background: Rgb): boolean {
  return brightness(text) < LIGHTENED_TEXT && brightness(background) <= KEPT_BACKGROUND && luminance(...background) > TOO_LIGHT_FOR_WHITE;
}

/** The same hue, dark enough for white text. */
export function darkened(color: Rgb): Rgb {
  let out = color;
  while (luminance(...out) > TOO_LIGHT_FOR_WHITE * 0.8) out = [out[0] * 0.92, out[1] * 0.92, out[2] * 0.92];
  return [Math.round(out[0]), Math.round(out[1]), Math.round(out[2])];
}
