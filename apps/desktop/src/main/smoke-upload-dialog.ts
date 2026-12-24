import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { nativeTheme, type WebContents } from "electron";
import type { DialogView } from "../shared/dialog";
import { visibleText } from "../shared/dialog-files";
import type { AppContext } from "./context";
import type { BrowserWindowCtl } from "./window";

interface UploadDialogSmokeHelpers {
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

const CLIENT = "claude-code";
const PAGE = '<!doctype html><meta charset="utf-8"><title>Upload</title><label for="f">Attachments</label><input type="file" id="f" multiple>';

/** Window sizes in pixels, and the display scale each is seen at. */
const SIZES: Array<{ width: number; height: number; scale: number }> = [
  { width: 1200, height: 800, scale: 1 },
  { width: 1200, height: 800, scale: 1.25 },
  { width: 1200, height: 800, scale: 1.5 },
  { width: 800, height: 540, scale: 1.5 },
  { width: 520, height: 360, scale: 1 },
  { width: 360, height: 640, scale: 1 },
  { width: 360, height: 360, scale: 1 },
];

interface Look {
  problems: string[];
  /** Each row's folder and name as drawn. */
  paths: string[];
  scrolls: boolean;
}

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
  if (body.scrollWidth > body.clientWidth) problems.push('the list scrolls sideways');
  const b = box(body);
  if (b.height < 60) problems.push('the list has only ' + Math.round(b.height) + 'px');
  const linesInside = (el, outer, what) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    for (const r of range.getClientRects()) {
      if (r.width === 0) continue;
      if (r.left < outer.left - 0.5 || r.right > outer.right + 0.5 || r.top < outer.top - 1 || r.bottom > outer.bottom + 1) return problems.push(what + ' is cut');
    }
  };
  for (const sel of ['.dialog-titles h2', '.dialog-files-summary', '[data-dialog-fact="agent"] dd', '[data-dialog-fact="site"] dd', '[data-dialog-button="0"]', '[data-dialog-button="1"]']) {
    const el = card.querySelector(sel);
    if (!el) { problems.push(sel + ' is missing'); continue; }
    const r = box(el);
    linesInside(el, c, sel);
    if (r.bottom > b.top + 0.5 && r.top < b.bottom - 0.5) problems.push(sel + ' is over the list');
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    if (!hit || !(el.contains(hit) || hit.contains(el)) || !card.contains(hit)) problems.push(sel + ' is covered');
  }
  const facts = card.querySelector('.dialog-facts');
  if (facts.scrollHeight > facts.clientHeight) problems.push('who asks and the site do not fit');
  const rows = [...body.querySelectorAll('[data-dialog-file]')];
  const text = (el) => el.textContent;
  rows.forEach((row, i) => {
    for (const sel of ['.dialog-file-name', '.dialog-file-folder', '.dialog-file-meta']) linesInside(row.querySelector(sel), box(row), 'row ' + (i + 1) + ' ' + sel);
    if (box(row.querySelector('.dialog-file-text')).right > box(row).right + 0.5) problems.push('row ' + (i + 1) + ' text is outside it');
  });
  const before = body.scrollTop;
  body.scrollTop = body.scrollHeight;
  if (box(rows.at(-1)).bottom > box(body).bottom + 0.5) problems.push('the last file cannot be reached');
  body.scrollTop = before;
  return { problems, scrolls: body.scrollHeight > body.clientHeight, paths: rows.map((r) => text(r.querySelector('.dialog-file-folder')) + text(r.querySelector('.dialog-file-name'))) };
})()`;

/** The files of each run: everyday names, then ones that try to mislead, then as many as an agent may send. */
function makeFiles(dir: string): Record<1 | 3 | 20, string[]> {
  const deep = path.join(dir, "Clients and projects 2026", "a-folder-name-without-any-space-that-goes-on-and-on-until-it-is-wider-than-the-card", "Contracts", "Signed", "Final versions");
  fs.mkdirSync(deep, { recursive: true });
  const put = (folder: string, name: string, bytes: number): string => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, Buffer.alloc(bytes));
    return file;
  };
  const report = put(dir, "Quarterly report.pdf", 1_480_000);
  const tricky = [
    put(deep, `${"a very long name to push the end of it out of sight ".repeat(4)}${"x".repeat(30)}.html`, 5_300),
    put(dir, "holiday\u202egnp.html", 900),
    put(dir, `invoice.pdf${" ".repeat(60)}.zip`, 48_000),
  ];
  const names = ["photo.jpg", "clip.mp4", "song.mp3", "table.xlsx", "backup.tar.gz", "styles.css", "notes", "readme.md", "picture.png", "data.csv", "slides.pptx", "Carta de España.docx", "map.svg", "scan.tiff", "log.txt", "config.yaml"];
  return { 1: [report], 3: tricky, 20: [report, ...tricky, ...names.map((name, i) => put(i % 2 ? deep : dir, name, 1000 * (i + 1) ** 3))] };
}

/**
 * The dialog that asks before an AI agent uploads files (CORVUS_SMOKE_ONLY=uploaddialog, with
 * screenshots; also in the full run): at any window size every file shows whole, with the client, the
 * site and the buttons always in view; the safe answer has the focus; keyboard and mouse answer it;
 * and a tab in the background asks with a bar first.
 */
export async function runUploadDialogSmoke(ctx: AppContext, { win: main, check, capture, screenshots }: UploadDialogSmokeHelpers): Promise<void> {
  const server = http.createServer((_req, res) => void res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(PAGE));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corvus-upload-dialog-"));
  const { language, theme } = ctx.settings.get().appearance;
  const themeBefore = nativeTheme.themeSource;
  const trustedBefore = ctx.settings.get().passwords.agentSignInWithoutAsking;
  const win = ctx.windows.open(main.profile.profile.id, [`http://${host}/`]);
  const chrome = win.chrome.webContents;
  const js = <T>(code: string): Promise<T> => chrome.executeJavaScript(code) as Promise<T>;
  const painted = (): Promise<unknown> => js("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  const press = (keyCode: string, char?: string, modifiers: Array<"shift"> = []): void => {
    chrome.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    if (char) chrome.sendInputEvent({ type: "char", keyCode: char, modifiers });
    chrome.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  };
  const clickOn = async (selector: string): Promise<void> => {
    let at = { x: 0, y: 0 };
    // The browser UI grows for a new bar a moment after drawing it: until then a click there reaches nothing.
    await until(async () => {
      const found = await js<{ x: number; y: number; hit: boolean }>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); const r = el.getBoundingClientRect(); const at = { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) }; return { ...at, hit: el.contains(document.elementFromPoint(at.x, at.y)) }; })()`);
      at = { x: found.x, y: found.y };
      return found.hit;
    });
    chrome.sendInputEvent({ type: "mouseMove", ...at });
    for (const type of ["mouseDown", "mouseUp"] as const) chrome.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
  };
  const resize = async ({ width, height, scale }: (typeof SIZES)[number]): Promise<void> => {
    win.win.setContentSize(width, height);
    chrome.setZoomFactor(scale);
    // Without a dialog the browser UI is only as tall as its bars.
    const tall = async (): Promise<boolean> => ctx.dialogs.current(win) === null || Math.abs((await js<number>("innerHeight")) - height / scale) <= 1;
    await until(async () => Math.abs((await js<number>("innerWidth")) - width / scale) <= 1 && (await tall()));
    await painted();
  };
  const look = async (next: { language: "en" | "es"; theme: "light" | "dark" }): Promise<void> => {
    ctx.settings.update({ appearance: next });
    nativeTheme.themeSource = next.theme;
    chrome.reload();
    await until(async () => (await js<boolean>(`Boolean(document.querySelector('.omni-input')) && document.documentElement.lang === '${next.language}'`).catch(() => false)) === true);
  };
  const focused = (): Promise<string> => js("document.activeElement?.dataset?.dialogButton ?? document.activeElement?.className ?? ''");

  try {
    const files = makeFiles(dir);
    Object.defineProperty(ctx.agents, "currentClient", { value: CLIENT, configurable: true });
    ctx.settings.update({ passwords: { agentSignInWithoutAsking: false } });
    win.win.setMinimumSize(200, 200);
    const tab = win.activeTab()!;
    const page = tab.view.webContents;
    await until(async () => !page.isLoading() && (await page.executeJavaScript("Boolean(document.querySelector('#f'))")) === true);
    const ref = (await ctx.controller.snapshot(tab.id, { maxChars: 0 })).elements.find((e) => e.role === "file-input")?.ref ?? "";
    /** Asks as upload_file does; the answer is "uploaded" or the refusal the agent gets. */
    const ask = (paths: string[]): Promise<string> => ctx.controller.uploadFiles(tab.id, ref, paths).then(
      () => "uploaded",
      (err: Error) => err.message,
    );
    const modal = async (): Promise<DialogView | null> => {
      await until(async () => (await js<boolean>("document.querySelectorAll('[data-dialog-file]').length > 0")) === true);
      await until(async () => (await focused()) === "0", 3000);
      // Measured once its opening animation is over.
      await until(() => js<boolean>("document.getAnimations().every((a) => a.playState === 'finished' || !a.effect?.target?.closest?.('.dialog-layer'))"), 3000);
      return ctx.dialogs.current(win);
    };
    const onPage = (): Promise<string[]> => page.executeJavaScript("[...document.querySelector('#f').files].map((f) => f.name)") as Promise<string[]>;
    const refused = (answer: string): boolean => answer.includes("did not allow this upload");

    const wrong: Record<string, string[]> = {};
    const answers: Record<string, unknown> = {};
    const looks = [
      { count: 1, language: "en", theme: "light" },
      { count: 3, language: "es", theme: "dark" },
      { count: 3, language: "en", theme: "light" },
      { count: 20, language: "en", theme: "dark" },
      { count: 20, language: "es", theme: "light" },
    ] as const;
    for (const [round, { count, ...appearance }] of looks.entries()) {
      await resize(SIZES[0]!);
      await look(appearance);
      const paths = files[count];
      const asked = ask(paths);
      const view = await modal();
      const name = `${count}-files-${appearance.language}-${appearance.theme}`;
      if (view?.defaultId !== 0 || view.cancelId !== 0 || view.notify !== "open" || (await focused()) !== "0") wrong[`${name}, the safe answer`] = [JSON.stringify(view), await focused()];
      for (const size of SIZES) {
        await resize(size);
        const seen = await js<Look>(LOOK);
        const problems = [...seen.problems];
        const shown = seen.paths.map((p) => p.replaceAll("U+202E", "[U+202E]").replace(/\[(\d+) (?:spaces|espacios)\]/g, (_all, n: string) => " ".repeat(Number(n))));
        if (JSON.stringify(shown) !== JSON.stringify(paths.map(visibleText))) problems.push(`shows ${JSON.stringify(seen.paths)}`);
        if (count === 20 && !seen.scrolls) problems.push("20 files do not scroll");
        const sizeName = `${size.width}x${size.height}-at-${size.scale * 100}`;
        if (problems.length > 0) wrong[`${name}, ${sizeName}`] = problems;
        if (screenshots) await capture(`upload-dialog/${name}-${sizeName}`, chrome);
      }
      await resize(SIZES[0]!);
      if (round === 0) {
        await clickOn('[data-dialog-button="1"]');
        answers["a click on Upload"] = (await asked) === "uploaded" && JSON.stringify(await onPage()) === JSON.stringify(paths.map((p) => path.basename(p)));
      } else if (round === 1) {
        press("Escape");
        answers["Escape refuses"] = refused(await asked) && (await onPage()).length === 1;
      } else if (round === 2) {
        press("Return", "\r");
        answers["Enter at once refuses"] = refused(await asked) && (await onPage()).length === 1;
      } else if (round === 3) {
        await clickOn('[data-dialog-button="0"]');
        answers["a click on Don't upload"] = refused(await asked) && (await onPage()).length === 1;
      } else {
        press("Tab", undefined, ["shift"]);
        answers["the list takes the keyboard"] = await until(async () => (await focused()) === "dialog-body", 3000);
        press("End");
        answers["End scrolls the list"] = await until(() => js<boolean>("(() => { const b = document.querySelector('.dialog-body'); return b.scrollTop > 0 && b.scrollTop + b.clientHeight >= b.scrollHeight - 2; })()"), 3000);
        press("Tab");
        await until(async () => (await focused()) === "0", 3000);
        press("Tab");
        answers["Tab reaches Upload"] = await until(async () => (await focused()) === "1", 3000);
        press("Space", " ");
        const answer = await asked;
        const received = await onPage();
        // Without a UTF-8 locale (the dev container), Chromium leaves out files whose names are not ASCII.
        const missing = paths.map((p) => path.basename(p)).filter((n) => !received.includes(n) && /^[ -~]*$/.test(n));
        answers["Space on Upload"] = (answer === "uploaded" && missing.length === 0) || { answer, received, missing };
      }
      await until(async () => (await js<boolean>("!document.querySelector('.dialog-card')")) === true);
    }
    check("upload dialog: 1, 3 and 20 files show whole at every size, scale, theme and language, with who asks, the site and the buttons in view", Object.keys(wrong).length === 0, wrong);
    check("upload dialog: keyboard and mouse answer it, and only Upload uploads", Object.values(answers).every((ok) => ok === true), answers);

    // A tab in the background: a bar says how many files and where to, and Review opens the dialog.
    await look({ language: "en", theme: "light" });
    const front = win.createTab(`http://${host}/front`, { activate: true });
    const asked = ask(files[3]);
    const barShown = await until(async () => (await js<boolean>("Boolean(document.querySelector('.dialog-bar'))")) === true);
    const bar = await js<string>("document.querySelector('.dialog-bar strong')?.textContent ?? ''");
    if (screenshots) await capture("upload-dialog/bar-in-background", chrome);
    const stayed = win.activeTab()?.id === front.id && ctx.dialogs.current(win) === null;
    await clickOn('.dialog-bar [data-dialog-button="1"]');
    const view = await modal();
    const brought = win.activeTab()?.id === tab.id && view?.files?.length === 3;
    press("Escape");
    const answer = await asked;
    check(
      "upload dialog: a background tab asks with a bar (how many files, where to) and Review opens the dialog",
      barShown && bar === `"${CLIENT}" wants to upload 3 files to ${host}` && stayed && brought && refused(answer),
      { barShown, bar, stayed, brought, answer },
    );
  } catch (err) {
    check("upload dialog smoke", false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  } finally {
    delete (ctx.agents as unknown as Record<string, unknown>).currentClient;
    ctx.settings.update({ passwords: { agentSignInWithoutAsking: trustedBefore }, appearance: { language, theme } });
    nativeTheme.themeSource = themeBefore;
    if (!chrome.isDestroyed()) chrome.setZoomFactor(1);
    if (!win.isDisposed()) win.close();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
