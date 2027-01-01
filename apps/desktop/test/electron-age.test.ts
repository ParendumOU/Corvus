import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import release from "../electron-release.json";
import pkg from "../package.json";
import { electronAge } from "../scripts/electron-age.mjs";

const after = (days: number): string => electronAge({ version: "1.2.3", published: "2026-01-01" }, Date.parse("2026-01-01T12:00:00Z") + days * 86_400_000).verdict;

describe("the age of Electron", () => {
  it("is known for the version in use", () => {
    expect(release.version).toBe(pkg.devDependencies.electron);
    expect(release.published).toMatch(/^\d{4}-\d\d-\d\d$/);
  });

  it("warns over six weeks and stops a release over nine", () => {
    expect([0, 42, 43, 63, 64, 400].map(after)).toEqual(["ok", "ok", "old", "old", "expired", "expired"]);
  });

  it("takes a date that cannot be right for an old one", () => {
    expect(after(-2)).toBe("expired");
    expect(electronAge({ version: "1.2.3", published: "soon" }).verdict).toBe("expired");
  });

  it("is checked by the release script, which stops, and by the validation, which only tells", () => {
    const script = (name: string): string => readFileSync(new URL(`../../../scripts/${name}`, import.meta.url), "utf8");
    expect(script("publish-release.sh")).toMatch(/^ *node apps\/desktop\/scripts\/electron-age\.mjs --release \|\| die /m);
    expect(script("validate.sh")).toMatch(/^node apps\/desktop\/scripts\/electron-age\.mjs 2>&1 \| sed /m);
  });
});
