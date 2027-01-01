import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { nativeImage, nativeTheme, type WebContents } from "electron";
import type { TabId } from "@corvus/shared";
import { ANNOTATION_COLORS } from "../shared/annotations";
import type { WebDarkMode } from "../shared/web-dark";
import type { AppContext } from "./context";
import { clickAt, textAt, yellowBox } from "./smoke-annotations";
import { windowShot } from "./smoke-cert-errors";
import type { BrowserWindowCtl, TabRuntime } from "./window";

interface Helpers {
  win: BrowserWindowCtl;
  check: (name: string, ok: boolean, detail?: unknown) => void;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await cond()) return true;
    await sleep(60);
  }
  return false;
}

/** A photo with colours no dark style may change: orange on the left, light blue on the right. */
function photo(): Buffer {
  const pixels = Buffer.alloc(240 * 160 * 4);
  for (let i = 0; i < 240 * 160; i++) pixels.set(i % 240 < 120 ? [20, 130, 240, 255] : [250, 220, 170, 255], i * 4);
  return nativeImage.createFromBitmap(pixels, { width: 240, height: 160 }).toPNG();
}

const page = (style: string, body: string, head = ""): string =>
  `<!doctype html><html><head><meta charset="utf-8"><title>Web dark smoke</title>${head}<style>${style}</style></head><body>${body}</body></html>`;
const ARTICLE = `<header><b>The Daily Example</b> <a href="#">World</a> <a href="#">Science</a></header><main><h1>Tides under a full moon</h1><p id="text">The harbour was quiet when the boats came back, and the water stood higher than anyone in the village remembered.</p><img id="photo" src="/photo.png" width="240" height="160"><p>Text after the picture, with <a href="#">a link</a> in it.</p></main>`;
const PLAIN_STYLE = "body{margin:0;background:#fff;color:#222;font:17px/1.5 sans-serif}header{background:#f4f4f6;padding:14px 24px}main{padding:8px 24px}";
const SHOP = page(
  `${PLAIN_STYLE}.card{border:1px solid #ddd;border-radius:8px;padding:16px;width:300px;display:inline-block;margin-right:12px}.buy{background:#ffcc33;color:#111;border:0;border-radius:6px;padding:14px 26px;font-size:16px}.tint{width:240px;height:60px;background:url(/photo.png)}#band{background:#c8c8c8;height:300px;padding:20px}table{border-collapse:collapse}td{border:1px solid #ccc;padding:6px}pre{background:#f6f8fa;padding:10px}`,
  `<header><b>Example Shop</b></header><main><div class="card"><img id="photo" src="/photo.png" width="240" height="160"><p id="text">A kettle for two</p><button class="buy" id="buy">Add to basket</button></div><div class="card"><table><tr><td>Size</td><td>1.2 l</td></tr></table><pre>npm install kettle</pre><input value="Search"> <select><option>Red</option></select><div class="tint" id="tint"></div><canvas id="canvas" width="60" height="30"></canvas> <svg width="30" height="30"><path id="icon" d="M2 2h26v26H2z" fill="#222"/></svg></div></main><div id="band"><p id="bandtext">Free delivery this week</p></div><script>const g=document.getElementById("canvas").getContext("2d");g.fillStyle="rgb(240,240,120)";g.fillRect(0,0,60,30)</script>`,
);
const DARK_STYLE = "body{margin:0;background:#101418;color:#e6e6e6;font:17px/1.5 sans-serif}header{background:#1b2127;padding:14px 24px}main{padding:8px 24px}.chip{background:#fff;color:#111;padding:6px;display:inline-block}";

const PAGES: Record<string, { html: string; csp?: string }> = {
  "/plain": { html: page(PLAIN_STYLE, ARTICLE) },
  "/shop": { html: SHOP },
  "/transparent": { html: page("", ARTICLE) },
  "/prefers": { html: page(`${PLAIN_STYLE}@media (prefers-color-scheme:dark){body{background:#0d2230;color:#eee}header{background:#143042}}`, ARTICLE) },
  "/dark": { html: page(DARK_STYLE, `<header>Night Example</header><main><p id="text">Dark by itself.</p><p class="chip" id="chip">A white label</p></main>`) },
  // Says it has a dark theme and paints white all the same.
  "/declares": { html: page(PLAIN_STYLE, ARTICLE, '<meta name="color-scheme" content="light dark">') },
  "/only": { html: page(`:root{color-scheme:only light}${PLAIN_STYLE}`, ARTICLE) },
  "/switch": { html: page(`${PLAIN_STYLE}[data-theme="dark"] body{background:#241a33;color:#eee}[data-theme="dark"] header{background:#33264a}`, ARTICLE) },
  "/csp": { html: `<!doctype html><html><head><meta charset="utf-8"><title>CSP</title><link rel="stylesheet" href="/plain.css"></head><body>${ARTICLE}</body></html>`, csp: "default-src 'none'; style-src 'self'; img-src 'self'" },
  "/frames": { html: page(`${PLAIN_STYLE}iframe{border:0;width:420px;height:200px;display:block}`, `<p id="text">Frames</p><iframe id="same" src="/plain"></iframe><iframe id="other" src="http://127.0.0.1:PORT/plain"></iframe>`) },
  "/shadow": { html: page(PLAIN_STYLE, `<x-card id="card"></x-card><script>customElements.define("x-card",class extends HTMLElement{connectedCallback(){this.attachShadow({mode:"closed"}).innerHTML="<style>div{background:#f4f4f4;color:#222;height:300px}</style><div>In the shadow</div>"}})</script>`) },
  "/marks": { html: page(PLAIN_STYLE, ANNOTATION_COLORS.map((c) => `<p><span id="${c}">A sentence kept in ${c}</span></p>`).join("")) },
  // A light page whose first screen is a dark header, and a dark app over a white body.
  "/hero": { html: page(`${PLAIN_STYLE}.hero{background:#1d70b8;color:#fff;height:100vh}main{height:1500px}`, `<div class="hero"><p id="text">A blue header</p></div><main>${ARTICLE}</main>`) },
  "/below": { html: page("body{margin:0;background:#1d3b57;color:#fff}.top{height:100vh}.rest{background:#fff;color:#222;height:1500px}", `<div class="top"><p id="text">Dark at the top</p></div><div class="rest">White further down</div>`) },
  "/app": { html: page("body{margin:0;background:#fff}#root{background:#101418;color:#e6e6e6;height:3000px}.chip{background:#fff;color:#111;padding:6px;display:inline-block}", `<div id="root"><p class="chip" id="chip">A white label</p></div>`) },
  "/select": { html: page(PLAIN_STYLE, `<p id="quote" style="margin:260px 40px 0">Ravens solve puzzles and remember faces.</p>`) },
  // A frame that starts a worker of its own and tells the page around it what it hears.
  "/working": { html: page(DARK_STYLE, `<script>new Worker("/worker.js").onmessage = () => parent.postMessage("frame worker", "*")</script>`) },
  "/changes": { html: page(PLAIN_STYLE, `<div id="app">Loading</div>`) },
};

const SCRIPTS: Record<string, string> = {
  "/worker.js": "postMessage(1)",
  "/nested.js": 'new Worker("/worker.js").onmessage = () => postMessage(1)',
  "/shared.js": "onconnect = (e) => e.ports[0].postMessage(1)",
  "/service.js": "oninstall = () => skipWaiting(); onactivate = (e) => e.waitUntil(clients.claim())",
};

/** What pages start after they load: each part answers, or is still stopped when the time is up. */
const PARTS = `(async () => {
  const say = (name) => "<script>parent.postMessage(" + JSON.stringify(name) + ", '*')<" + "/script>";
  const blob = (text, type) => URL.createObjectURL(new Blob([text], { type }));
  const heard = (target) => new Promise((resolve) => { target.onmessage = () => resolve(true); });
  const frame = (name, set) => new Promise((resolve) => {
    addEventListener("message", (e) => e.data === name && resolve(true));
    const el = document.createElement("iframe");
    set(el, say(name));
    document.body.append(el);
  });
  const parts = {
    "worker": () => heard(new Worker("/worker.js")),
    "module worker": () => heard(new Worker("/worker.js", { type: "module" })),
    "blob worker": () => heard(new Worker(blob("postMessage(1)", "text/javascript"))),
    "worker in a worker": () => heard(new Worker("/nested.js")),
    "shared worker": () => { const shared = new SharedWorker("/shared.js"); return heard(shared.port); },
    "service worker": () => navigator.serviceWorker.register("/service.js").then(() => navigator.serviceWorker.ready).then(() => true),
    "sandboxed srcdoc": () => frame("sandboxed srcdoc", (el, html) => { el.sandbox = "allow-scripts"; el.srcdoc = html; }),
    "sandboxed blob": () => frame("sandboxed blob", (el, html) => { el.sandbox = "allow-scripts"; el.src = blob(html, "text/html"); }),
    "written frame": () => frame("written frame", (el, html) => setTimeout(() => { el.contentDocument.write(html); el.contentDocument.close(); })),
    "frame worker": () => frame("frame worker", (el) => { el.src = "http://127.0.0.1:" + location.port + "/working"; }),
    "refused request": () => fetch("/refused").then((r) => r.status === 422),
  };
  const late = () => new Promise((resolve) => setTimeout(resolve, 8000, false));
  const answers = await Promise.all(Object.entries(parts).map(async ([name, start]) => [name, await Promise.race([start().catch(String), late()])]));
  return answers.filter(([, answer]) => answer !== true);
})()`;

type Rgb = [number, number, number];
const light = ([r, g, b]: Rgb): number => (r * 299 + g * 587 + b * 114) / 1000;
const near = (a: Rgb | null, b: Rgb, by = 12): boolean => a !== null && a.every((v, i) => Math.abs(v - b[i]!) <= by);

/** The share of a picture that is (nearly) white. */
function whiteShare(image: Electron.NativeImage): number {
  const pixels = image.toBitmap();
  let white = 0;
  for (let i = 0; i < pixels.length; i += 4) if (light([pixels[i + 2]!, pixels[i + 1]!, pixels[i]!]) > 225) white++;
  return pixels.length ? (white * 4) / pixels.length : 0;
}

/** The painted pixel at a point of an element (shares of its box). */
async function pixelAt(wc: WebContents, selector: string, fx = 0.5, fy = 0.5): Promise<Rgb | null> {
  const at = (await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + r.width * ${fx}, y: r.y + r.height * ${fy}, w: innerWidth }; })()`)) as { x: number; y: number; w: number };
  const image = await wc.capturePage();
  if (image.isEmpty()) return null;
  const { width } = image.getSize();
  const scale = width / at.w;
  const pixels = image.toBitmap();
  const i = (Math.round(at.y * scale) * width + Math.round(at.x * scale)) * 4;
  return i + 2 < pixels.length ? [pixels[i + 2]!, pixels[i + 1]!, pixels[i]!] : null;
}

/** The lightest and darkest pixels of an element: its text and its background. */
async function contrastOf(wc: WebContents, selector: string): Promise<{ ratio: number; light: Rgb; dark: Rgb }> {
  const box = (await wc.executeJavaScript(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.x + 2), y: Math.round(r.y + 2), width: Math.round(r.width - 4), height: Math.round(r.height - 4) }; })()`)) as Electron.Rectangle;
  const pixels = (await wc.capturePage(box)).toBitmap();
  let high: Rgb = [0, 0, 0];
  let low: Rgb = [255, 255, 255];
  for (let i = 0; i < pixels.length; i += 4) {
    const p: Rgb = [pixels[i + 2]!, pixels[i + 1]!, pixels[i]!];
    if (light(p) > light(high)) high = p;
    if (light(p) < light(low)) low = p;
  }
  const lum = (p: Rgb): number => {
    const [r, g, b] = p.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)) as Rgb;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  return { ratio: (lum(high) + 0.05) / (lum(low) + 0.05), light: high, dark: low };
}

/** Fill colours (0 to 255) in a PDF's content. */
function pdfColors(pdf: Buffer): Rgb[] {
  const found = new Map<string, Rgb>();
  for (let at = pdf.indexOf("stream"); at >= 0; at = pdf.indexOf("stream", at + 6)) {
    if (pdf.subarray(at - 3, at).toString("latin1") === "end") continue;
    const start = pdf[at + 6] === 13 ? at + 8 : at + 7;
    let text = "";
    try {
      text = zlib.inflateSync(pdf.subarray(start), { finishFlush: zlib.constants.Z_SYNC_FLUSH }).toString("latin1");
    } catch {
      continue;
    }
    for (const m of text.matchAll(/(?:^|\s)([\d.]+) ([\d.]+) ([\d.]+) rg(?=\s)/g)) found.set(m[0].trim(), [Number(m[1]) * 255, Number(m[2]) * 255, Number(m[3]) * 255]);
  }
  return [...found.values()];
}

/** Dark mode for web pages, measured on what is painted. */
export async function runWebDarkSmoke(ctx: AppContext, h: Helpers): Promise<void> {
  const { win, check } = h;
  const picture = photo();
  const server = http.createServer((req, res) => {
    const route = (req.url ?? "/").split("?")[0]!;
    if (route === "/photo.png") return void res.writeHead(200, { "Content-Type": "image/png" }).end(picture);
    if (route === "/plain.css") return void res.writeHead(200, { "Content-Type": "text/css" }).end(PLAIN_STYLE);
    if (route === "/refused") return void res.writeHead(422).end();
    const script = SCRIPTS[route];
    if (script) return void res.writeHead(200, { "Content-Type": "text/javascript" }).end(script);
    const found = PAGES[route];
    if (!found) return void res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...(found.csp ? { "Content-Security-Policy": found.csp } : {}) }).end(found.html.replaceAll("PORT", String(port)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // A host of its own per page: what is learned is kept per site.
  const at = (route: string, host = route.slice(1)): string => `http://${host}.localhost:${port}${route}`;
  const opened: TabId[] = [];
  const settingsBefore = ctx.settings.get().appearance;
  const site = (host: string): unknown => win.profile.siteSettings.dark(`${host}.localhost`);
  const setMode = (webDarkMode: WebDarkMode): void => void ctx.settings.update({ appearance: { webDarkMode } });
  const wcOf = (tab: TabRuntime): WebContents => tab.view.webContents;
  const loaded = (tab: TabRuntime): Promise<boolean> => until(() => tab.committed && !tab.loading && !wcOf(tab).isLoading());
  const open = async (url: string): Promise<TabRuntime> => {
    const tab = win.createTab(url);
    opened.push(tab.id);
    await loaded(tab);
    return tab;
  };
  const close = (tab: TabRuntime): void => {
    if (win.hasTab(tab.id)) win.closeTab(tab.id);
  };
  const white = async (tab: TabRuntime): Promise<number> => whiteShare(await wcOf(tab).capturePage());
  const turnsDark = (tab: TabRuntime): Promise<boolean> => until(async () => (await white(tab)) < 0.1);
  const turnsLight = (tab: TabRuntime): Promise<boolean> => until(async () => (await white(tab)) > 0.5);
  /** The whitest frame painted while `act` runs and the page settles, and how many frames there were. */
  const watchFrames = async (wc: WebContents, act: () => Promise<unknown>): Promise<{ frames: number; whitest: number }> => {
    const shares: number[] = [];
    const subscribe = (): void => wc.beginFrameSubscription(false, (image) => void (image.isEmpty() || shares.push(whiteShare(image))));
    subscribe();
    // A tab without a page yet has nothing to subscribe to until it gets one.
    if (!wc.getURL()) wc.once("did-navigate", subscribe);
    try {
      await act();
      await until(() => shares.length > 0, 5000);
      await sleep(400);
    } finally {
      if (!wc.isDestroyed()) wc.endFrameSubscription();
    }
    return { frames: shares.length, whitest: Math.max(0, ...shares) };
  };
  const go = (tab: TabRuntime, url: string) => (): Promise<unknown> => wcOf(tab).loadURL(url).catch(() => undefined);
  const noFlash = (f: { frames: number; whitest: number }): boolean => f.frames > 0 && f.whitest < 0.12;

  try {
    ctx.settings.update({ appearance: { theme: "light", webDarkMode: "off" } });
    await until(() => !nativeTheme.shouldUseDarkColors);

    // ---------------------------------------------------------------- off
    const off = await open(at("/plain"));
    check("web dark: off, a page keeps its colours and is not debugged", (await turnsLight(off)) && !wcOf(off).debugger.isAttached(), { attached: wcOf(off).debugger.isAttached() });

    // ---------------------------------------------------------------- the switch, without a reload
    await wcOf(off).executeJavaScript("window.__same = true");
    setMode("on");
    const on = await turnsDark(off);
    check("web dark: turning it on darkens an open page without a reload", on && (await wcOf(off).executeJavaScript("window.__same === true")) === true, { white: await white(off) });
    check("web dark: the picture keeps its colours", near(await pixelAt(wcOf(off), "#photo", 0.25), [240, 130, 20]) && near(await pixelAt(wcOf(off), "#photo", 0.75), [170, 220, 250]), [await pixelAt(wcOf(off), "#photo", 0.25), await pixelAt(wcOf(off), "#photo", 0.75)]);
    const text = await contrastOf(wcOf(off), "#text");
    check("web dark: text is readable (WCAG AA)", text.ratio >= 4.5, text);

    // ---------------------------------------------------------------- no white frame
    const visits = await open(at("/dark"));
    for (const [name, route, host] of [["a first visit", "/plain", "first"], ["another site", "/transparent", "transparent"], ["strict CSP", "/csp", "csp"], ["its own dark theme", "/prefers", "prefers"]] as const) {
      const frames = await watchFrames(wcOf(visits), go(visits, at(route, host)));
      check(`web dark: no white frame (${name})`, noFlash(frames), frames);
    }
    const reloaded = await watchFrames(wcOf(visits), async () => {
      const stopped = new Promise<void>((resolve) => wcOf(visits).once("did-stop-loading", () => resolve()));
      wcOf(visits).reload();
      await stopped;
    });
    check("web dark: no white frame on reload", noFlash(reloaded), reloaded);

    // ---------------------------------------------------------------- sites dark by themselves
    await go(visits, at("/prefers"))();
    const own = await until(() => JSON.stringify(site("prefers")) === '{"look":"own"}');
    check("web dark: a site's own dark theme is used as it is", own && (await until(async () => near(await pixelAt(wcOf(visits), "main", 0.9, 0.9), [13, 34, 48], 3))), { site: site("prefers"), pixel: await pixelAt(wcOf(visits), "main", 0.9, 0.9) });
    await go(visits, at("/dark"))();
    const chip = await until(async () => near(await pixelAt(wcOf(visits), "#chip", 0.98, 0.1), [255, 255, 255], 3));
    check("web dark: a page already dark is not darkened again", chip && near(await pixelAt(wcOf(visits), "main", 0.9, 0.9), [16, 20, 24], 3), { chip: await pixelAt(wcOf(visits), "#chip", 0.98, 0.1), site: site("dark") });

    await go(visits, at("/hero"))();
    await wcOf(visits).executeJavaScript("scrollTo(0, document.documentElement.scrollHeight)");
    check("web dark: a light page under a dark first screen is darkened", await turnsDark(visits), { white: await white(visits), site: site("hero") });
    await go(visits, at("/below"))();
    const top = await until(() => JSON.stringify(site("below")) === '{"look":"own"}');
    await wcOf(visits).executeJavaScript("scrollTo(0, document.documentElement.scrollHeight)");
    const below = (await until(() => JSON.stringify(site("below")) === '{"look":"mixed"}')) && (await turnsDark(visits));
    check("web dark: white further down a dark page is darkened", top && below, { top, below, site: site("below") });
    await go(visits, at("/app"))();
    const app = await until(() => JSON.stringify(site("app")) === '{"look":"own"}');
    check("web dark: a dark app over a white body is left as it is", app && (await until(async () => near(await pixelAt(wcOf(visits), "#chip", 0.98, 0.1), [255, 255, 255], 3))), { site: site("app"), chip: await pixelAt(wcOf(visits), "#chip", 0.98, 0.1) });

    // ---------------------------------------------------------------- sites that get in the way
    for (const route of ["/declares", "/only"] as const) {
      const host = route.slice(1);
      await go(visits, at(route))();
      const forced = await turnsDark(visits);
      const again = await watchFrames(wcOf(visits), go(visits, at(`${route}`)));
      check(`web dark: a page the engine would skip is darkened (${host}), and has no white frame the next time`, forced && noFlash(again), { site: site(host), again, white: await white(visits) });
    }
    await go(visits, at("/switch"))();
    const switched = await until(async () => near(await pixelAt(wcOf(visits), "main", 0.9, 0.9), [36, 26, 51], 3));
    const switchedAgain = await watchFrames(wcOf(visits), go(visits, at("/switch")));
    check("web dark: a site's theme switch is used, and set from the first frame the next time", switched && noFlash(switchedAgain) && near(await pixelAt(wcOf(visits), "main", 0.9, 0.9), [36, 26, 51], 3), { site: site("switch"), switchedAgain, storage: await wcOf(visits).executeJavaScript("localStorage.length + document.cookie.length") });

    // ---------------------------------------------------------------- parts of a page
    await go(visits, at("/shop"))();
    const wc = wcOf(visits);
    const button = await until(async () => near(await pixelAt(wc, "#buy", 0.04, 0.5), [255, 204, 51], 3) && (await contrastOf(wc, "#buy")).ratio >= 4.5);
    check("web dark: a yellow button keeps its colour and readable text", button, await contrastOf(wc, "#buy"));
    const band = await until(async () => (await contrastOf(wc, "#bandtext")).ratio >= 4.5 && light((await pixelAt(wc, "#band", 0.9, 0.5)) ?? [255, 255, 255]) < 130);
    check("web dark: a large grey area is darkened with its text readable", band, await contrastOf(wc, "#bandtext"));
    const kept = { tint: await pixelAt(wc, "#tint", 0.25), canvas: await pixelAt(wc, "#canvas"), icon: await pixelAt(wc, "#icon") };
    check("web dark: background pictures and canvas keep their colours, a dark icon shows", near(kept.tint, [240, 130, 20]) && near(kept.canvas, [240, 240, 120]) && light(kept.icon ?? [0, 0, 0]) > 150, kept);
    await go(visits, at("/shadow"))();
    check("web dark: inside a closed shadow root", (await turnsDark(visits)) && light((await pixelAt(wc, "#card", 0.8, 0.5)) ?? [255, 255, 255]) < 60, await pixelAt(wc, "#card", 0.8, 0.5));
    const framed = await watchFrames(wc, go(visits, at("/frames")));
    const inFrames = async (): Promise<boolean> => light((await pixelAt(wc, "#same", 0.9, 0.9)) ?? [255, 255, 255]) < 60 && light((await pixelAt(wc, "#other", 0.9, 0.9)) ?? [255, 255, 255]) < 60;
    check("web dark: frames of the same site and of another one, with no white frame", (await until(inFrames)) && noFlash(framed), { framed, processes: new Set(wc.mainFrame.framesInSubtree.map((f) => f.osProcessId)).size, same: await pixelAt(wc, "#same", 0.9, 0.9), other: await pixelAt(wc, "#other", 0.9, 0.9) });
    for (const [name, route, host] of [["darkened", "/plain", "parts"], ["dark by itself", "/dark", "ownparts"]] as const) {
      await go(visits, at(route, host))();
      const stopped: unknown[] = [];
      // The second round starts them on a page whose look is known.
      for (let i = 0; i < 2; i++) stopped.push(...((await wc.executeJavaScript(PARTS)) as unknown[]));
      check(`web dark: nothing a page starts is held up (${name})`, stopped.length === 0, stopped);
    }
    await go(visits, at("/changes"))();
    await wc.executeJavaScript(`document.getElementById("app").innerHTML = '<div id="late" style="background:#fafafa;color:#333;height:300px">Later</div><button id="latebuy" style="background:#ffcc33;color:#111;border:0;padding:14px">Buy</button>'`);
    const late = await until(async () => light((await pixelAt(wc, "#late")) ?? [255, 255, 255]) < 60 && (await contrastOf(wc, "#latebuy")).ratio >= 4.5);
    check("web dark: what a page adds later is dark and readable too", late, { late: await pixelAt(wc, "#late"), button: await contrastOf(wc, "#latebuy") });

    // ---------------------------------------------------------------- what Corvus draws in a page
    const marked = ANNOTATION_COLORS.map((color) => win.profile.annotations.add({ url: at("/marks"), pageTitle: "Marks", color, note: "", anchor: { quote: `A sentence kept in ${color}`, prefix: "", suffix: "" } }));
    await go(visits, at("/marks"))();
    await until(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === String(ANNOTATION_COLORS.length));
    const marks: Record<string, unknown> = {};
    const readable = await until(async () => {
      for (const color of ANNOTATION_COLORS) marks[color] = await contrastOf(wc, `#${color}`);
      return Object.values(marks).every((m) => (m as { ratio: number }).ratio >= 4.5);
    }, 4000);
    check("web dark: highlighted text is readable", readable, marks);
    for (const mark of marked) if (mark) win.profile.annotations.remove(mark.id);

    const boxed = win.profile.annotations.add({ url: at("/select"), pageTitle: "Select", color: "green", note: "", anchor: { quote: "Ravens solve puzzles and remember faces.", prefix: "", suffix: "" } });
    await go(visits, at("/select"))();
    await turnsDark(visits);
    await until(async () => (await wc.executeJavaScript("document.documentElement.getAttribute('data-corvus-annotated')")) === "1");
    await clickAt(wc, await textAt(wc, "quote"));
    check("web dark: a highlight's box keeps its colours", await until(async () => (await yellowBox(wc)) !== null), await yellowBox(wc));
    if (boxed) win.profile.annotations.remove(boxed.id);

    // ---------------------------------------------------------------- paper
    for (const [route, ink] of [["/plain", [34, 34, 34]], ["/transparent", [0, 0, 0]], ["/shop", [34, 34, 34]], ["/switch", [34, 34, 34]], ["/prefers", [34, 34, 34]]] as Array<[string, Rgb]>) {
      await go(visits, at(route))();
      await turnsDark(visits);
      if (route === "/shop") await until(async () => (await contrastOf(wc, "#bandtext")).ratio >= 4.5);
      const colors = pdfColors(await ctx.webDark.onPaper(wc, () => wc.printToPDF({ printBackground: true })));
      const dark = colors.filter((c) => light(c) < 60 && !near(c, ink, 2) && !near(c, [0, 0, 0], 2) && !near(c, [17, 17, 17], 2) && !near(c, [0, 0, 238], 2));
      check(`web dark: ${route} is saved as a PDF in the page's own colours, and stays dark on screen`, near(colors[0] ?? null, [255, 255, 255], 1) && colors.some((c) => near(c, ink, 2)) && !colors.some((c) => near(c, [18, 18, 18], 0.5)) && dark.length === 0 && (await turnsDark(visits)), { colors: colors.map((c) => c.map(Math.round).join()), dark });
    }

    let early = 0;
    for (let i = 0; i < 5; i++) {
      const parsed = new Promise<void>((resolve) => wc.once("dom-ready", () => resolve()));
      const landed = go(visits, at("/switch"))();
      await parsed;
      if (!pdfColors(await wc.printToPDF({ printBackground: true })).some((c) => near(c, [36, 26, 51], 2))) early++;
      await landed;
    }
    check("web dark: a page printed as it loads is light on paper too", early === 5, { early });

    // ---------------------------------------------------------------- per site
    await go(visits, at("/plain", "chosen"))();
    await turnsDark(visits);
    win.activate(visits.id);
    win.setSiteDark("off");
    const chosenLight = await turnsLight(visits);
    await go(visits, at("/plain", "chosen"))();
    check("web dark: turned off for one site, at once and on its next visit", chosenLight && (await turnsLight(visits)) && JSON.stringify(site("chosen")) === '{"choice":"off"}', { site: site("chosen") });
    check("web dark: other sites stay dark", await turnsDark(off), await white(off));
    win.setSiteDark(null);
    check("web dark: back to the general setting", await turnsDark(visits), site("chosen"));

    // ---------------------------------------------------------------- Corvus's theme
    setMode("theme");
    const followsLight = await turnsLight(off);
    ctx.settings.update({ appearance: { theme: "dark" } });
    check("web dark: follows Corvus's theme both ways", followsLight && (await turnsDark(off)), await white(off));
    ctx.settings.update({ appearance: { theme: "light" } });
    setMode("on");

    // ---------------------------------------------------------------- the shared debugger
    await turnsDark(visits);
    ctx.settings.update({ webscope: { enabled: true } });
    ctx.webscope.apply();
    await until(() => wc.debugger.isAttached());
    let detached = 0;
    wc.debugger.on("detach", () => detached++);
    ctx.settings.update({ webscope: { enabled: false } });
    ctx.webscope.apply();
    // The open page goes light for a moment: only the next one is watched for white frames.
    const back = (await until(() => wc.debugger.isAttached())) && (await turnsDark(visits));
    const afterScope = await watchFrames(wc, go(visits, at("/transparent")));
    check("web dark: comes back by itself once WebScope lets go of the page's debugger", detached > 0 && back && noFlash(afterScope) && (await turnsDark(visits)), { detached, back, afterScope });

    // ---------------------------------------------------------------- a renderer that dies
    const pid = wc.getOSProcessId();
    win.activate(visits.id);
    wc.forcefullyCrashRenderer();
    await until(() => wc.getOSProcessId() !== pid && wc.getOSProcessId() !== 0);
    await loaded(visits);
    const afterCrash = await watchFrames(wc, go(visits, at("/plain", "aftercrash")));
    check("web dark: still there after the page's process died", noFlash(afterCrash) && (await turnsDark(visits)), { afterCrash, url: wc.getURL() });

    // ---------------------------------------------------------------- tabs out of sight
    const background = win.createTab(at("/plain", "background"), { activate: false });
    opened.push(background.id);
    await loaded(background);
    const shown = await watchFrames(wcOf(background), async () => win.activate(background.id));
    check("web dark: a tab opened in the background is dark when first shown", noFlash(shown), shown);
    win.activate(visits.id);
    const slept = await until(() => win.sleepTab(background.id) || background.asleep !== undefined);
    const woken = await watchFrames(wcOf(background), async () => win.activate(background.id));
    check("web dark: a sleeping tab wakes dark", slept && noFlash(woken), { slept, woken });
    const lazy = win.createTab(at("/plain", "lazy"), { activate: false, lazy: true });
    opened.push(lazy.id);
    const lazyIdle = !wcOf(lazy).debugger.isAttached();
    const lazyShown = await watchFrames(wcOf(lazy), async () => win.activate(lazy.id));
    check("web dark: a tab that waits unloaded costs nothing, and is dark when it loads", lazyIdle && noFlash(lazyShown), { lazyIdle, lazyShown });

    // ---------------------------------------------------------------- another window
    const other = ctx.windows.open(win.profile.profile.id, [at("/dark")]);
    const parcelTo = win.releaseTabs([visits.id]);
    const moved = other.adoptTabs(parcelTo);
    ctx.webDark.setChoice(win.profile, false, wc.getURL(), "off");
    const movedLight = await until(async () => whiteShare(await wc.capturePage()) > 0.5);
    ctx.webDark.setChoice(win.profile, false, wc.getURL(), null);
    const movedDark = await watchFrames(wc, async () => until(async () => whiteShare(await wc.capturePage()) < 0.1));
    check("web dark: a tab moved to another window goes on following", moved && movedLight && whiteShare(await wc.capturePage()) < 0.1, { moved, movedLight, movedDark });
    other.win.close();
    await until(() => !ctx.windows.all().includes(other));

    // ---------------------------------------------------------------- a private window
    const secret = ctx.windows.openPrivate(win.profile.profile.id, [at("/prefers", "secret")]);
    const secretTab = secret.activeTab()!;
    await loaded(secretTab);
    const secretDark = await until(async () => whiteShare(await wcOf(secretTab).capturePage()) < 0.1);
    secret.setSiteDark("off");
    const secretLight = await until(async () => whiteShare(await wcOf(secretTab).capturePage()) > 0.5);
    check("web dark: a private window follows the setting and its own switch, and leaves no trace", secretDark && secretLight && JSON.stringify(site("secret")) === "{}", { secretDark, secretLight, site: site("secret") });
    secret.win.close();
    await until(() => !ctx.windows.all().includes(secret));

    // ---------------------------------------------------------------- never touched
    win.activate(off.id);
    await wcOf(off).loadURL("corvus://settings/#appearance").catch(() => undefined);
    const internal = await until(async () => (await wcOf(off).executeJavaScript("Boolean(document.querySelector('#appearance')) && !matchMedia('(prefers-color-scheme: dark)').matches")) === true);
    check("web dark: Corvus's own pages keep Corvus's theme, also after a dark page in the tab", internal && (await turnsLight(off)), await white(off));
    await wcOf(off).loadURL(at("/photo.png", "image")).catch(() => undefined);
    const imageKept = await until(async () => near(await pixelAt(wcOf(off), "img", 0.25), [240, 130, 20]));
    check("web dark: a picture opened by itself keeps its colours", imageKept && JSON.stringify(site("image")) === "{}", { pixel: await pixelAt(wcOf(off), "img", 0.25), site: site("image") });

    // ---------------------------------------------------------------- off again
    await go(off, at("/plain"))();
    await turnsDark(off);
    setMode("off");
    check("web dark: turning it off gives every page its colours back", await turnsLight(off), await white(off));

    if (process.env.CORVUS_WEBDARK_SHOTS === "1") await screenshots(ctx, win, off, at);
    if (process.env.CORVUS_WEBDARK_SITES === "1") await realSites(ctx, win, off);
  } finally {
    ctx.settings.update({ webscope: { enabled: false }, appearance: { theme: settingsBefore.theme, webDarkMode: settingsBefore.webDarkMode, language: settingsBefore.language } });
    for (const id of opened) {
      const tab = win.getTab(id);
      if (tab) close(tab);
    }
    server.close();
  }
}

/** The fixtures before and after, the setting and the quick switch, in both themes and languages. */
async function screenshots(ctx: AppContext, win: BrowserWindowCtl, tab: TabRuntime, at: (route: string, host?: string) => string): Promise<void> {
  const chrome = win.chrome.webContents;
  win.activate(tab.id);
  for (const route of ["/plain", "/shop", "/switch", "/declares"]) {
    for (const mode of ["off", "on"] as const) {
      ctx.settings.update({ appearance: { webDarkMode: mode, theme: mode === "on" ? "dark" : "light" } });
      await tab.view.webContents.loadURL(at(route));
      await sleep(900);
      await windowShot(win, `${route.slice(1)}-${mode === "off" ? "before" : "after"}`, "webdark");
    }
  }
  for (const [language, theme] of [["en", "light"], ["es", "dark"]] as const) {
    ctx.settings.update({ appearance: { language, theme, webDarkMode: "theme" } });
    chrome.reload();
    await until(async () => (await chrome.executeJavaScript("Boolean(document.querySelector('.omni-input'))").catch(() => false)) === true);
    await tab.view.webContents.loadURL("corvus://settings/#appearance");
    await sleep(900);
    await windowShot(win, `setting-${language}-${theme}`, "webdark");
    await tab.view.webContents.loadURL(at("/shop"));
    await until(async () => (await chrome.executeJavaScript("(() => { const e = document.querySelector('.site-chip'); if (!e) return false; const r = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); })()")) === true);
    await chrome.executeJavaScript("document.querySelector('.site-chip').click()");
    await until(async () => (await chrome.executeJavaScript("Boolean(document.querySelector('.site-dark select'))")) === true);
    await windowShot(win, `switch-${language}-${theme}`, "webdark");
    win.sendCommand({ type: "close-overlays" });
  }
}

const SITES = ["https://en.wikipedia.org/wiki/Moon", "https://github.com/electron/electron", "https://www.bbc.com/", "https://news.ycombinator.com/", "https://stackoverflow.com/questions", "https://www.boe.es/", "https://developer.mozilla.org/en-US/docs/Web/CSS", "https://www.python.org/", "https://www.gov.uk/", "https://www.openstreetmap.org/", "https://getbootstrap.com/", "https://tailwindcss.com/", "https://www.w3.org/", "https://duckduckgo.com/"];

/** Well known sites (needs network), pictures only: to look at, nothing is checked. */
async function realSites(ctx: AppContext, win: BrowserWindowCtl, tab: TabRuntime): Promise<void> {
  const out = process.env.CORVUS_SMOKE_OUT;
  if (!out) return;
  fs.mkdirSync(path.join(out, "webdark-sites"), { recursive: true });
  win.activate(tab.id);
  ctx.settings.update({ appearance: { webDarkMode: "on", theme: "light" } });
  for (const url of SITES) {
    const wc = tab.view.webContents;
    await Promise.race([wc.loadURL(url).catch(() => undefined), sleep(12_000)]);
    await sleep(2500);
    const { hostname } = new URL(url);
    fs.writeFileSync(path.join(out, "webdark-sites", `${hostname}.png`), (await wc.capturePage()).toPNG());
    console.log(`[smoke] web dark site: ${JSON.stringify({ hostname, white: whiteShare(await wc.capturePage()).toFixed(3), site: win.profile.siteSettings.dark(hostname) })}`);
  }
}
