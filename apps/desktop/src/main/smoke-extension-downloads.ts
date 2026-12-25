import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { WebContents } from "electron";
import type { DownloadRecord } from "../shared/downloads";
import type { AppContext } from "./context";
import { setInstallPrompt } from "./extensions";
import type { SmokeHelpers } from "./smoke-extensions";
import type { BrowserWindowCtl, TabRuntime } from "./window";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const CASE_TIMEOUT_MS = 20_000;
const BIG = 40 * 1024 * 1024;

async function waitFor<T>(fn: () => T | Promise<T>, timeoutMs = CASE_TIMEOUT_MS): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // keep polling
    }
    await sleep(100);
  }
  return undefined;
}

/** Shared by the test extension's worker and pages: `dl` uses the callback form and reads lastError, as most extensions do. */
const LIB = `
self.dl = (options) => new Promise((resolve) => {
  try {
    chrome.downloads.download(options, (id) => {
      const e = chrome.runtime.lastError;
      resolve({ id: id === undefined ? null : id, lastError: e ? e.message : null });
    });
  } catch (e) { resolve({ id: null, threw: String((e && e.message) || e) }); }
});
self.settle = async (r) => {
  if (r.id === null) return r;
  for (let i = 0; i < 150; i++) {
    const [item] = await chrome.downloads.search({ id: r.id });
    if (item && item.state !== "in_progress") return { ...r, state: item.state, error: item.error || null, filename: item.filename, exists: item.exists, mime: item.mime };
    await new Promise((f) => setTimeout(f, 100));
  }
  return { ...r, state: "in_progress" };
};
self.blobUrl = (text, type = "text/plain") => URL.createObjectURL(new Blob([text], { type }));
`;

const WORKER = `
importScripts("lib.js");
const offscreen = async (msg) => {
  if (!(await chrome.offscreen.hasDocument())) await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["BLOBS"], justification: "smoke" });
  return chrome.runtime.sendMessage({ to: "offscreen", ...msg });
};
const cases = {
  http: async (m) => settle(await dl({ url: m.url, filename: m.filename })),
  data: async (m) => settle(await dl({ url: "data:text/plain;base64," + btoa(m.text), filename: m.filename })),
  offscreenBlob: async (m) => {
    const url = await offscreen({ make: "blob", text: m.text });
    const r = await dl({ url, filename: m.filename });
    await chrome.offscreen.closeDocument();
    return settle(r);
  },
  offscreenAnchor: async (m) => { await offscreen({ make: "anchor", text: m.text, filename: m.filename }); return { clicked: true }; },
};
chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (!m || m.to !== "worker") return;
  cases[m.run](m).then(reply, (e) => reply({ threw: String((e && e.message) || e) }));
  return true;
});
`;

const ANCHOR = `(url, name) => { const a = document.createElement("a"); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove(); }`;

function extensionFiles(): Record<string, string> {
  const page = (scripts: string): string => `<!doctype html><html><head><meta charset="utf-8"><title>Downloads probe</title></head><body><h1>Downloads probe</h1>${scripts}</body></html>`;
  return {
    "manifest.json": JSON.stringify({
      manifest_version: 3,
      name: "Corvus Downloads Probe",
      version: "1.0.0",
      background: { service_worker: "sw.js" },
      action: { default_popup: "popup.html" },
      options_page: "options.html",
      optional_permissions: ["bookmarks"],
      permissions: ["downloads", "offscreen", "storage", "tabs", "scripting"],
      host_permissions: ["<all_urls>"],
    }),
    "lib.js": LIB,
    "sw.js": WORKER,
    "options.html": page(`<script src="lib.js"></script>`),
    "offscreen.html": page(`<script src="lib.js"></script><script src="offscreen.js"></script>`),
    "offscreen.js": `chrome.runtime.onMessage.addListener((m, _s, reply) => {
  if (!m || m.to !== "offscreen") return;
  const url = blobUrl(m.text);
  if (m.make === "anchor") (${ANCHOR})(url, m.filename);
  reply(url);
});`,
    "popup.html": page(`<script src="lib.js"></script><script src="popup.js"></script>`),
    // As soon as the download has an id the popup goes, and its blob with it.
    "popup.js": `dl({ url: blobUrl("from the popup"), filename: "popup.txt" }).then((r) => chrome.storage.local.set({ popup: r }).then(() => window.close()));`,
    "bundled.txt": "bundled with the extension",
  };
}

function serve(req: http.IncomingMessage, res: http.ServerResponse): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  const name = decodeURIComponent(url.pathname.split("/").pop() ?? "");
  const file = (body: string): void => void res.writeHead(200, { "Content-Type": "application/octet-stream" }).end(body);
  if (url.pathname.startsWith("/file/")) return file(`served ${name}`);
  if (url.pathname.startsWith("/redirect/")) return void res.writeHead(302, { Location: `/file/${name}` }).end();
  if (url.pathname.startsWith("/missing/")) return void res.writeHead(404, { "Content-Type": "text/plain" }).end("not here");
  if (url.pathname.startsWith("/cut/")) {
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": "100000" });
    res.write("x".repeat(1000));
    setTimeout(() => res.destroy(), 300);
    return;
  }
  if (url.pathname.startsWith("/attach/")) return void res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename="${name}"` }).end(`served ${name}`);
  if (url.pathname.startsWith("/echo/")) {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => file(JSON.stringify({ method: req.method, probe: req.headers["x-probe"] ?? null, cookie: req.headers.cookie ?? null, body })));
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Set-Cookie": "session=abc; Path=/" }).end("<!doctype html><title>Page</title><h1>Page</h1>");
}

type Result = { id?: number | null; lastError?: string | null; threw?: string; state?: string; error?: string | null; filename?: string; exists?: boolean } & Record<string, unknown>;

/**
 * Downloads started by an extension in every way Chrome offers (chrome.downloads from its pages,
 * popup, offscreen document and worker, blob:, data: and filesystem: addresses, download links,
 * POST and headers): each ends as a real file in the list, and failures reach the extension
 * (CORVUS_SMOKE_ONLY=extdownloads; the worker ones need the sandbox: --cap-add SYS_ADMIN).
 */
export async function runExtensionDownloadsSmoke(ctx: AppContext, h: SmokeHelpers): Promise<void> {
  const server = http.createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  setInstallPrompt(async () => true);
  const win: BrowserWindowCtl = ctx.windows.target();
  const host = win.profile.extensions;
  await host.whenReady();
  // Cookies do not look at the port: other steps leave theirs on this host.
  await win.profile.session.clearStorageData({ origin, storages: ["cookies"] });
  const before = ctx.settings.get().downloads;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "corvus-extdl-"));
  const dir = path.join(root, "Downloads");
  const extDir = path.join(root, "extension");
  fs.mkdirSync(extDir);
  for (const [name, content] of Object.entries(extensionFiles())) fs.writeFileSync(path.join(extDir, name), content);
  ctx.settings.update({ downloads: { directory: dir, askWhereToSave: false, promptDestination: false } });

  const sandboxed = process.env.CORVUS_SMOKE_NO_SANDBOX !== "1";
  const saved = (name: string): string | null => {
    const file = path.join(dir, name);
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  };
  const listed = (name: string): DownloadRecord | undefined => ctx.downloads.list(win.profile).find((d) => d.savePath === path.join(dir, name));
  const run = async (wc: WebContents, body: string): Promise<Result> =>
    (await Promise.race([
      wc.executeJavaScript(`(async () => { ${body} })().catch((e) => ({ threw: String((e && e.message) || e) }))`, true),
      sleep(CASE_TIMEOUT_MS).then(() => ({ threw: "case timed out" })),
    ])) as Result;
  /** The file is there with its content, the list has it as completed and the extension was told so. */
  const landed = async (label: string, name: string, body: string, result: Result, viaApi = true): Promise<void> => {
    const ok = Boolean(await waitFor(() => saved(name) === body && listed(name)?.state === "completed", viaApi ? 3000 : 8000));
    const told = !viaApi || (typeof result.id === "number" && !result.lastError && result.state === "complete" && result.exists === true && result.filename === path.join(dir, name));
    h.check(`extdl: ${label}`, ok && told, { ...result, onDisk: saved(name)?.slice(0, 60) ?? null, listed: listed(name)?.state ?? null });
  };
  const opened: TabRuntime[] = [];
  const openPage = async (url: string): Promise<TabRuntime> => {
    const tab = win.createTab(url);
    opened.push(tab);
    await waitFor(() => tab.view.webContents.executeJavaScript("document.readyState === 'complete' && Boolean(document.querySelector('h1'))"));
    return tab;
  };

  let id = "";
  try {
    const probe = await host.loadUnpacked(extDir);
    id = probe.id;
    const options = `chrome-extension://${id}/options.html`;
    const wc = (await openPage(options)).view.webContents;

    // ------------------------------------------------------------ chrome.downloads from a page
    await landed("http from a page, into a subfolder", "sub/page.txt", "served page.txt", await run(wc, `return settle(await dl({ url: "${origin}/file/page.txt", filename: "sub/page.txt" }))`));
    await landed("http behind a redirect", "moved.txt", "served moved.txt", await run(wc, `return settle(await dl({ url: "${origin}/redirect/moved.txt" }))`));
    await landed("data: from a page", "data.txt", "from data", await run(wc, `return settle(await dl({ url: "data:text/plain,from%20data", filename: "data.txt" }))`));
    await landed("blob: from a page", "blob.txt", "from a blob", await run(wc, `return settle(await dl({ url: blobUrl("from a blob"), filename: "blob.txt" }))`));
    await landed("blob: revoked as soon as the download starts", "revoked.txt", "revoked", await run(wc, `const u = blobUrl("revoked"); const r = await dl({ url: u, filename: "revoked.txt" }); URL.revokeObjectURL(u); return settle(r)`));
    // Named: the container's locale cannot write the accent.
    await landed("an address with spaces and accents", "accents.txt", "served my vidéo.txt", await run(wc, `return settle(await dl({ url: "${origin}/file/my vidéo.txt", filename: "accents.txt" }))`));
    const bigData = await run(wc, `return settle(await dl({ url: "data:text/plain," + "x".repeat(8 * 1024 * 1024), filename: "big-data.txt" }))`);
    h.check("extdl: a data: address of 8 MB", bigData.state === "complete" && saved("big-data.txt")?.length === 8 * 1024 * 1024, bigData);
    await landed("a file of the extension itself", "bundled.txt", "bundled with the extension", await run(wc, `return settle(await dl({ url: chrome.runtime.getURL("bundled.txt") }))`));

    const big = await openPage(options);
    const bigStart = await run(big.view.webContents, `return dl({ url: URL.createObjectURL(new Blob([new Uint8Array(${BIG}).fill(65)], { type: "video/mp4" })), filename: "big.mp4" })`);
    win.closeTab(big.id);
    const bigDone = await waitFor(() => listed("big.mp4")?.state === "completed" && fs.statSync(path.join(dir, "big.mp4")).size === BIG);
    h.check("extdl: a 40 MB blob: whose page closes once the download has started", bigDone === true, { ...bigStart, listed: listed("big.mp4")?.state ?? null });

    // ------------------------------------------------------------ requests
    await run(wc, `await fetch("${origin}/", { credentials: "include" }); return {}`);
    const site = await openPage(`${origin}/`);
    const echo = async (label: string, name: string, extra: string, expected: Record<string, unknown>): Promise<void> => {
      const result = await run(wc, `return settle(await dl({ url: "${origin}/echo/${name}", filename: "${name}", ${extra} }))`);
      const got = JSON.parse(saved(name) ?? "null") as Record<string, unknown> | null;
      h.check(`extdl: ${label}`, result.state === "complete" && got !== null && Object.entries(expected).every(([k, v]) => got[k] === v), { ...result, got });
    };
    await echo("the site's cookies go with the request", "cookie.json", "", { method: "GET", cookie: "session=abc" });
    await echo("custom headers", "headers.json", `headers: [{ name: "X-Probe", value: "yes" }]`, { method: "GET", probe: "yes", cookie: "session=abc" });
    await echo("POST with a body", "post.json", `method: "POST", body: "a=1"`, { method: "POST", body: "a=1" });

    // ------------------------------------------------------------ names
    const overwrite = await run(wc, `await settle(await dl({ url: "data:text/plain,old", filename: "same.txt" })); return settle(await dl({ url: "data:text/plain,new", filename: "same.txt", conflictAction: "overwrite" }))`);
    h.check("extdl: conflictAction overwrite replaces the file", saved("same.txt") === "new" && saved("same (1).txt") === null, { ...overwrite, same: saved("same.txt") });
    const refused = await run(wc, `const before = (await chrome.downloads.search({})).length; const r = await dl({ url: "data:text/plain,x", filename: "../out.txt" }); r.added = (await chrome.downloads.search({})).length - before; return r`);
    h.check("extdl: a filename that climbs out of the folder is refused, with lastError", refused.id === null && Boolean(refused.lastError) && refused.added === 0 && !fs.existsSync(path.join(root, "out.txt")), refused);

    // ------------------------------------------------------------ failures reach the extension
    const invalid = await run(wc, `const cb = await dl({ url: "nonsense://x" }); cb.promise = await chrome.downloads.download({ url: "nonsense://x" }).then(() => "resolved", () => "rejected"); cb.after = chrome.runtime.lastError ? "left set" : null; return cb`);
    h.check("extdl: an address that cannot be downloaded sets lastError and rejects the promise", invalid.id === null && Boolean(invalid.lastError) && invalid.promise === "rejected" && invalid.after === null, invalid);
    const failure = async (label: string, url: string, error: RegExp): Promise<void> => {
      const result = await run(wc, `return settle(await dl({ url: ${JSON.stringify(url)}, filename: "failed.txt" }))`);
      h.check(`extdl: ${label}`, result.state === "interrupted" && error.test(result.error ?? "") && saved("failed.txt") === null, result);
    };
    await failure("a 404 ends as interrupted, with no file", `${origin}/missing/x.txt`, /^(NETWORK|SERVER)_/);
    await failure("a refused connection ends as interrupted", "http://127.0.0.1:9/x.txt", /^(NETWORK|SERVER)_/);
    await failure("a connection cut halfway ends as interrupted", `${origin}/cut/x.txt`, /^NETWORK_/);

    const dead = await run(wc, `const u = blobUrl("gone"); URL.revokeObjectURL(u); return Promise.race([dl({ url: u, filename: "failed.txt" }).then(settle), new Promise((r) => setTimeout(() => r({ threw: "no answer" }), 10000))])`);
    h.check("extdl: a blob: that no longer exists is reported as failed", !dead.threw && (dead.id === null ? Boolean(dead.lastError) : dead.state === "interrupted") && saved("failed.txt") === null, dead);

    // ------------------------------------------------------------ permission
    const noAccess = await run(wc, `const r = await chrome.permissions.contains({ permissions: ["bookmarks"] }); return { granted: r }`);
    h.check("extdl: an optional permission is not there until the person allows it", noAccess.granted === false, noAccess);

    // ------------------------------------------------------------ programs
    const program = await run(wc, `const r = await dl({ url: blobUrl("a program"), filename: "tools/tool.jar" }); const [i] = await chrome.downloads.search({ id: r.id }); return { ...r, state: i.state, danger: i.danger, accept: await chrome.downloads.acceptDanger(r.id).then(() => "accepted", () => "refused") }`);
    const waiting = await waitFor(() => ctx.downloads.list(win.profile).find((d) => d.state === "blocked" && d.filename === "tool.jar"));
    h.check(
      "extdl: a program from a blob: waits for the person, without its name on disk",
      program.state === "in_progress" && program.danger === "file" && program.accept === "refused" && waiting?.warning?.canRemember === false && saved("tools/tool.jar") === null,
      { ...program, waiting },
    );
    if (waiting) ctx.downloads.keep(win.profile, waiting.id);
    await landed("the program is there once the person keeps it", "tools/tool.jar", "a program", {}, false);
    win.sendCommand({ type: "close-overlays" });

    // ------------------------------------------------------------ download links and windows
    await landed("a download link to a blob: in a page of the extension", "link.txt", "from a link", await run(wc, `(${ANCHOR})(blobUrl("from a link"), "link.txt"); return {}`), false);
    await landed("window.open to an attachment", "opened.txt", "served opened.txt", await run(wc, `window.open("${origin}/attach/opened.txt"); return {}`), false);
    await landed(
      "a download link to a blob: from a content script",
      "content.txt",
      "from a content script",
      await run(
        wc,
        `const [tab] = await chrome.tabs.query({ url: "${origin}/*" });
         await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => (${ANCHOR})(URL.createObjectURL(new Blob(["from a content script"])), "content.txt") }); return {}`,
      ),
      false,
    );
    const fsUrl = await run(
        wc,
        `const [tab] = await chrome.tabs.query({ url: "${origin}/*" });
         const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: async () => {
           const fsys = await new Promise((ok, no) => webkitRequestFileSystem(0, 1024, ok, no));
           const entry = await new Promise((ok, no) => fsys.root.getFile("fs.txt", { create: true }, ok, no));
           await new Promise((ok, no) => entry.createWriter((w) => { w.onwriteend = ok; w.onerror = no; w.write(new Blob(["from a file system"])); }, no));
           return entry.toURL();
         } });
         return settle(await dl({ url: result, filename: "fs.txt" }))`,
      );
    h.check("extdl: filesystem: (which the browser engine cannot download) is reported as failed", fsUrl.state === "interrupted" && saved("fs.txt") === null, fsUrl);
    await landed(
      "blob: of a web page, made by a content script",
      "page-blob.txt",
      "blob of a page",
      await run(
        wc,
        `const [tab] = await chrome.tabs.query({ url: "${origin}/*" });
         const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => URL.createObjectURL(new Blob(["blob of a page"])) });
         return settle(await dl({ url: result, filename: "page-blob.txt" }))`,
      ),
    );
    win.closeTab(site.id);

    // ------------------------------------------------------------ the toolbar popup
    await waitFor(() => win.chrome.webContents.executeJavaScript(`(() => { const b = document.querySelector('.ext-action[data-extension-id="${id}"]'); if (!b) return false; b.click(); return true; })()`));
    const popup = await run(wc, `for (let i = 0; i < 80; i++) { const { popup } = await chrome.storage.local.get("popup"); if (popup) return settle(popup); await new Promise((r) => setTimeout(r, 100)); } return { threw: "the popup did not run" }`);
    await landed("blob: from the popup, which closes at once", "popup.txt", "from the popup", popup);

    // ------------------------------------------------------------ the service worker
    const worker = (msg: Record<string, string>): Promise<Result> => run(wc, `return chrome.runtime.sendMessage(${JSON.stringify({ to: "worker", ...msg })})`);
    if (sandboxed) {
      await landed("http from the service worker", "worker.txt", "served worker.txt", await worker({ run: "http", url: `${origin}/file/worker.txt`, filename: "worker.txt" }));
      await landed("data: from the service worker", "worker-data.txt", "worker data", await worker({ run: "data", text: "worker data", filename: "worker-data.txt" }));
      await landed("blob: of an offscreen document, downloaded by the worker, which closes it at once", "offscreen.txt", "joined offscreen", await worker({ run: "offscreenBlob", text: "joined offscreen", filename: "offscreen.txt" }));
      await landed("a download link in an offscreen document", "offscreen-link.txt", "offscreen link", await worker({ run: "offscreenAnchor", text: "offscreen link", filename: "offscreen-link.txt" }), false);
    } else {
      h.log("SKIP extdl: the service worker and offscreen document", "needs the Chromium sandbox (electron/electron#54322); run with --cap-add SYS_ADMIN");
    }
    h.log("extdl: extension errors", host.info(id)?.errors ?? []);
  } finally {
    for (const tab of opened) win.closeTab(tab.id);
    if (id) await host.remove(id).catch(() => undefined);
    ctx.settings.update({ downloads: before });
    server.closeAllConnections();
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
