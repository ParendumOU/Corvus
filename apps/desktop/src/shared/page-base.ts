import { isInternalUrl } from "./internal-urls";

export const PAGE_BASE = { light: "#ffffff", dark: "#202124", darkWeb: "#121212" } as const;

/**
 * Color painted behind a page that sets no background of its own. Web content always gets an
 * opaque white base, like Chrome does whatever the UI theme: a transparent page (boe.es sets no
 * background on html/body) would otherwise show a dark base through and render dark text on dark.
 * Only Corvus' own pages follow the theme, which also keeps a new tab's blank pre-paint dark.
 * Sites with real dark CSS still go dark: their own background (or `color-scheme: dark`) wins.
 * With dark mode for web pages on (`webDark`), the base is the dark one Chromium darkens pages to.
 */
export function pageBaseColor(url: string, dark: boolean, webDark = false): string {
  if (isInternalUrl(url)) return dark ? PAGE_BASE.dark : PAGE_BASE.light;
  return webDark ? PAGE_BASE.darkWeb : PAGE_BASE.light;
}
