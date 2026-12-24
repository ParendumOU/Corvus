import { describe, expect, it } from "vitest";
import {
  LEAVE_PLAN,
  MAX_REMEMBERED_LOOKS,
  darkWant,
  darkened,
  isDarkPage,
  losesContrast,
  luminance,
  parseDarkReport,
  reviveSiteDark,
  setSiteDark,
  settle,
  siteDarkFor,
  startPlan,
  themeSwitchOf,
  wantsDark,
  webDarkKey,
  type SiteDarkMap,
} from "../src/shared/web-dark";

describe("webDarkKey", () => {
  it("is the host of web pages, and one key for local files", () => {
    expect(webDarkKey("https://Www.Example.com:8443/a?b")).toBe("www.example.com");
    expect(webDarkKey("http://127.0.0.1:8080/")).toBe("127.0.0.1");
    expect(webDarkKey("file:///C:/doc.html")).toBe("file");
  });

  it("leaves every other page alone", () => {
    for (const url of ["corvus://newtab/", "corvus://pdf/?url=x", "corvus://reader/", "view-source:https://example.com/", "chrome-extension://abc/options.html", "about:blank", "data:text/html,hi", ""]) {
      expect(webDarkKey(url)).toBeNull();
    }
  });
});

describe("wantsDark", () => {
  it("follows the general setting", () => {
    for (const dark of [true, false]) {
      expect(wantsDark("example.com", "off", dark, undefined)).toBe(false);
      expect(wantsDark("example.com", "theme", dark, undefined)).toBe(dark);
      expect(wantsDark("example.com", "on", dark, undefined)).toBe(true);
    }
  });

  it("gives the site's own choice the last word", () => {
    expect(wantsDark("example.com", "off", false, "on")).toBe(true);
    expect(wantsDark("example.com", "on", true, "off")).toBe(false);
  });

  it("never applies to a page without a site", () => {
    expect(wantsDark(null, "on", true, undefined)).toBe(false);
  });
});

describe("site memory", () => {
  it("keeps the choice and the look apart", () => {
    let map: SiteDarkMap = setSiteDark({}, "example.com", { look: "mixed" });
    map = setSiteDark(map, "example.com", { choice: "off" });
    expect(siteDarkFor(map, "example.com")).toEqual({ choice: "off", look: "mixed" });
    map = setSiteDark(map, "example.com", { choice: undefined });
    expect(siteDarkFor(map, "example.com")).toEqual({ look: "mixed" });
    expect(setSiteDark(map, "example.com", { look: undefined })).toEqual({});
  });

  it("returns the same map when nothing changes", () => {
    const map = setSiteDark({}, "example.com", { look: "own" });
    expect(setSiteDark(map, "example.com", { look: "own" })).toBe(map);
  });

  it("is not fooled by names every object has", () => {
    expect(siteDarkFor({}, "constructor")).toEqual({});
  });

  it("forgets the oldest looks past the limit, never a choice", () => {
    let map: SiteDarkMap = { "chosen.example.com": { choice: "on" } };
    for (let i = 0; i < MAX_REMEMBERED_LOOKS; i++) map[`s${i}.example.com`] = { look: "mixed" };
    map = setSiteDark(map, "new.example.com", { look: "own" });
    expect(map["chosen.example.com"]).toEqual({ choice: "on" });
    expect(map["s0.example.com"]).toBeUndefined();
    expect(map["s1.example.com"]).toBeDefined();
    expect(map["new.example.com"]).toEqual({ look: "own" });
  });

  it("revives only what it knows", () => {
    expect(reviveSiteDark({ a: { choice: "on", look: "x" }, e: { look: "switched", theme: "constructor" }, f: { look: "switched", theme: "dark" }, b: { choice: "maybe" }, c: 1, d: { look: "own", extra: true } })).toEqual({ a: { choice: "on" }, d: { look: "own" }, f: { look: "switched", theme: "dark" } });
    expect(reviveSiteDark([])).toEqual({});
    expect(reviveSiteDark(null)).toEqual({});
  });
});

describe("isDarkPage", () => {
  const white = luminance(255, 255, 255);
  const dark = luminance(24, 26, 27);

  it("measures luminance as WCAG does", () => {
    expect(white).toBeCloseTo(1);
    expect(luminance(0, 0, 0)).toBe(0);
    expect(luminance(118, 118, 118)).toBeCloseTo(0.181, 2);
  });

  it("goes by most of what is seen, not by one dark bar", () => {
    expect(isDarkPage([dark, dark, dark, dark], dark)).toBe(true);
    expect(isDarkPage([dark, white, white, white], dark)).toBe(false);
    expect(isDarkPage([dark, dark, dark, dark, white], dark)).toBe(true);
    expect(isDarkPage([dark, dark, dark, white], dark)).toBe(false);
  });

  it("does not count pictures: with nothing else the page background decides", () => {
    expect(isDarkPage([null, null, dark, dark], dark)).toBe(true);
    expect(isDarkPage([null, null], white)).toBe(false);
    expect(isDarkPage([], dark)).toBe(true);
  });
});

describe("darkWant", () => {
  it("shows a site turned off by name light, even in Corvus's dark theme", () => {
    expect(darkWant("example.com", "on", true, "off")).toBe("light");
    expect(darkWant("example.com", "off", true, "off")).toBe("light");
  });

  it("leaves pages as they are when nothing asks for dark", () => {
    expect(darkWant("example.com", "off", true, undefined)).toBe("leave");
    expect(darkWant("example.com", "theme", false, undefined)).toBe("leave");
    expect(darkWant(null, "on", true, "off")).toBe("leave");
    expect(startPlan("leave", { look: "own" })).toEqual(LEAVE_PLAN);
  });
});

describe("startPlan and settle", () => {
  const page = { media: false, dark: false, optsOut: false };

  it("darkens an unknown site from its first paint, asking for its dark theme", () => {
    expect(startPlan("dark", {})).toEqual({ scheme: "dark", auto: true });
  });

  it("does not darken a page that is dark by itself, now or on the next visit", () => {
    const { plan, site } = settle({ ...page, dark: true }, {});
    expect(plan).toEqual({ scheme: "dark", auto: false });
    expect(site).toEqual({ look: "own" });
    expect(startPlan("dark", site)).toEqual(plan);
  });

  it("keeps darkening a site with no dark theme, with nothing to remember", () => {
    expect(settle(page, {})).toEqual({ plan: { scheme: "dark", auto: true }, site: {} });
  });

  it("treats as light a site that says it has a dark theme but paints light, and does not ask again", () => {
    const { plan, site } = settle({ ...page, optsOut: true }, {});
    expect(plan).toEqual({ scheme: "light", auto: true });
    expect(site).toEqual({ look: "forced" });
    expect(startPlan("dark", site)).toEqual(plan);
    expect(settle(page, site)).toEqual({ plan, site });
  });

  it("remembers the theme switch that worked, to set it before the next paint", () => {
    const { plan, site } = settle({ ...page, dark: true, theme: "data-theme" }, {});
    expect(plan).toEqual({ scheme: "dark", auto: false, theme: "data-theme" });
    expect(site).toEqual({ look: "switched", theme: "data-theme" });
    expect(startPlan("dark", site)).toEqual(plan);
  });

  it("goes back to darkening from the start on a site where only some pages are dark", () => {
    const { plan, site } = settle(page, { look: "own" });
    expect(plan).toEqual({ scheme: "dark", auto: true });
    expect(site).toEqual({ look: "mixed" });
    expect(settle({ ...page, dark: true }, site)).toEqual({ plan: { scheme: "dark", auto: false }, site });
  });

  it("leaves a picture opened by itself alone, and learns nothing from it", () => {
    expect(settle({ ...page, media: true }, { look: "own" })).toEqual({ plan: LEAVE_PLAN, site: { look: "own" } });
  });

  it("reads only what it knows from a report", () => {
    expect(parseDarkReport({ media: 1, dark: true, optsOut: "yes", theme: "toString" })).toEqual({ media: false, dark: true, optsOut: false });
    expect(parseDarkReport("x")).toBeNull();
  });
});

describe("themeSwitchOf", () => {
  it("knows the usual switches on the root", () => {
    expect(themeSwitchOf(".dark body")).toBe("dark");
    expect(themeSwitchOf("html.dark-mode .card")).toBe("dark-mode");
    expect(themeSwitchOf(':root[data-theme="dark"]')).toBe("data-theme");
    expect(themeSwitchOf("[data-bs-theme=dark]")).toBe("data-bs-theme");
    expect(themeSwitchOf(".text-white:is(.dark *)")).toBe("dark");
    expect(themeSwitchOf("body, .theme-dark body")).toBe("theme-dark");
  });

  it("ignores other names, light themes and classes of parts of the page", () => {
    for (const selector of [".btn.dark", ".darker", ".dark-blue p", '[data-theme="light"]', "nav .dark", ".data-theme", "[dark=dark]"]) expect(themeSwitchOf(selector)).toBeNull();
  });
});

describe("text that would lose its contrast", () => {
  it("finds dark text on a background that stays light", () => {
    expect(losesContrast([17, 17, 17], [255, 204, 51])).toBe(true);
    expect(losesContrast([0, 0, 0], [200, 200, 200])).toBe(true);
  });

  it("leaves alone what the engine darkens, dark backgrounds and light text", () => {
    expect(losesContrast([17, 17, 17], [255, 255, 255])).toBe(false);
    expect(losesContrast([17, 17, 17], [40, 40, 90])).toBe(false);
    expect(losesContrast([255, 255, 255], [255, 120, 0])).toBe(false);
  });

  it("darkens a background enough for white text (WCAG AA)", () => {
    for (const color of [[255, 204, 51], [200, 200, 200], [120, 220, 120]] as const) expect(1.05 / (luminance(...darkened(color)) + 0.05)).toBeGreaterThan(4.5);
  });
});
