#!/usr/bin/env node
// How old the Electron that Corvus ships is. Chromium trusts what it was built with (above all its
// list of sites that only work over https) for ten weeks after the build, and then stops without a
// word; and its security fixes only come with new versions.
//
//   node apps/desktop/scripts/electron-age.mjs             warns once it is over six weeks old
//   node apps/desktop/scripts/electron-age.mjs --release   and fails once it is over nine (exit 1)
//
// electron-release.json has the version and the day it was published (https://releases.electronjs.org):
// change it along with the version in package.json (test/electron-age.test.ts checks that they agree).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DAY_MS = 86_400_000;
export const WARN_AFTER_DAYS = 6 * 7;
export const FAIL_AFTER_DAYS = 9 * 7;

/** What to say of an Electron published on `published` (YYYY-MM-DD): "old" warns, "expired" must not be released. */
export function electronAge({ version, published }, now = Date.now()) {
  const days = Math.floor((now - Date.parse(published)) / DAY_MS);
  if (!(days >= 0)) return { verdict: "expired", message: `Electron ${version}: "${published}" in electron-release.json is not the day it was published` };
  const verdict = days > FAIL_AFTER_DAYS ? "expired" : days > WARN_AFTER_DAYS ? "old" : "ok";
  const age = `Electron ${version} is ${days} days old`;
  if (verdict === "ok") return { verdict, message: age };
  return { verdict, message: `${age}: update it. No release can use it after ${FAIL_AFTER_DAYS} days, since at 70 Chromium stops using its built-in list of https-only sites` };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const release = JSON.parse(readFileSync(new URL("../electron-release.json", import.meta.url), "utf8"));
  const { verdict, message } = electronAge(release);
  if (verdict === "ok") console.log(message);
  else console.error(`WARNING: ${message}`);
  if (verdict === "expired" && process.argv.includes("--release")) process.exit(1);
}
