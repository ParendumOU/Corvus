import { nativeTheme, type WebContents } from "electron";
import type { AppContext } from "./context";
import type { BrowserWindowCtl, TabRuntime } from "./window";

interface CrowdedTabsSmokeHelpers {
  url: string;
  win: BrowserWindowCtl;
  check: (name: string, ok: boolean, detail?: unknown) => void;
  capture: (name: string, wc: WebContents) => Promise<void>;
  /** "counts": any number of tabs at any width, and closing several; "kinds": pinned, grouped, playing... tabs, and vertical tabs. */
  part: "counts" | "kinds";
  /** The focused run: every tab count, width, theme and layout, with screenshots. */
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

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface TabLook {
  id: string;
  active: boolean;
  pinned: boolean;
  hovered: boolean;
  box: Box;
  /** The parts drawn (laid out, not transparent). */
  parts: { icon?: Box; title?: Box; audio?: Box; badge?: Box; close?: Box };
  /** The X drawn inside the close button. */
  glyph: Box | null;
  /** What a click on the middle of the tab, and of its X, lands on. */
  atMiddle: "close" | "tab" | "other";
  atClose: "close" | "tab" | "other";
}

interface StripLook {
  /** Where tabs may be drawn: from the strip's left edge to the organize button; the whole sidebar for vertical tabs. */
  room: Box;
  newTab: Box & { hit: boolean };
  tabs: TabLook[];
}

/** How wide the X is drawn, whatever the width of its tab. */
const GLYPH_SIZE = 10;

/** Everything the strip (or the sidebar of vertical tabs) draws, in CSS pixels. */
const LOOK = `(() => {
  const box = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
  const sidebar = document.querySelector('.v-tabs');
  const strip = sidebar ?? document.querySelector('.tab-strip');
  const organize = strip.querySelector('.organize-btn');
  const style = getComputedStyle(strip);
  const s = box(strip);
  const room = sidebar ? s : { ...s, left: s.left + parseFloat(style.paddingLeft), right: organize ? box(organize).left : s.right - parseFloat(style.paddingRight) };
  const hit = (b, tab) => {
    const el = document.elementFromPoint((b.left + b.right) / 2, (b.top + b.bottom) / 2);
    if (!el || el.closest('.tab, .v-tab') !== tab) return 'other';
    return el.closest('.tab-close') ? 'close' : 'tab';
  };
  const plus = strip.querySelector('.new-tab-btn, .v-newtab');
  const plusBox = box(plus);
  const plusHit = document.elementFromPoint((plusBox.left + plusBox.right) / 2, (plusBox.top + plusBox.bottom) / 2);
  const tabs = [...strip.querySelectorAll('.tab, .v-tab')].map((tab) => {
    const parts = {};
    for (const [name, sel] of [['icon', '.tab-icon'], ['title', '.tab-title, .v-tab-title'], ['audio', '.tab-audio'], ['badge', '.ai-badge'], ['close', '.tab-close']]) {
      const el = tab.querySelector(sel);
      if (el && el.getBoundingClientRect().width > 0 && getComputedStyle(el).opacity !== '0') parts[name] = box(el);
    }
    const glyph = parts.close ? tab.querySelector('.tab-close path') : null;
    const b = box(tab);
    return {
      id: tab.dataset.tabId, active: tab.classList.contains('active'), pinned: tab.classList.contains('pinned'), hovered: tab.matches(':hover'),
      box: b, parts, glyph: glyph ? box(glyph) : null, atMiddle: hit(b, tab), atClose: parts.close ? hit(parts.close, tab) : 'other',
    };
  });
  return { room, newTab: { ...plusBox, hit: Boolean(plusHit && plus.contains(plusHit)) }, tabs };
})()`;

const middle = (b: Box): number => (b.left + b.right) / 2;
const middleY = (b: Box): number => (b.top + b.bottom) / 2;

/** What is wrong with one tab that is on screen. */
function tabProblems(tab: TabLook): string[] {
  const problems: string[] = [];
  const drawn = Object.entries(tab.parts) as Array<[string, Box]>;
  for (const [name, b] of drawn) if (b.left < tab.box.left - 0.5 || b.right > tab.box.right + 0.5) problems.push(`${name} outside the tab`);
  drawn.sort((a, b) => a[1].left - b[1].left);
  for (let i = 1; i < drawn.length; i++) if (drawn[i]![1].left < drawn[i - 1]![1].right - 0.5) problems.push(`${drawn[i]![0]} over the ${drawn[i - 1]![0]}`);
  const { close } = tab.parts;
  if (close && tab.glyph) {
    if (Math.abs(middle(close) - middle(tab.glyph)) > 0.6 || Math.abs(middleY(close) - middleY(tab.glyph)) > 0.6) problems.push("X not centred in its button");
    if (tab.glyph.right - tab.glyph.left > (close.right - close.left) / 2) problems.push("X too big for its button");
    if (Math.abs(tab.glyph.right - tab.glyph.left - GLYPH_SIZE) > 0.5) problems.push(`X drawn ${Math.round((tab.glyph.right - tab.glyph.left) * 10) / 10}px wide, not ${GLYPH_SIZE}px`);
  }
  const only = drawn.length === 1 ? drawn[0] : undefined;
  if (only && only[0] !== "title" && Math.abs(middle(only[1]) - middle(tab.box)) > 1) problems.push(`${only[0]} alone but not centred in the tab`);
  if (tab.active && !tab.pinned && tab.atClose !== "close") problems.push("the active tab's X cannot be clicked");
  if (!tab.active && tab.atMiddle === "close") problems.push("a click on the middle of an inactive tab closes it");
  return problems;
}

const describe = (tab: TabLook): string =>
  `${tab.active ? "active" : tab.hovered ? "hovered" : "inactive"}${tab.pinned ? " pinned" : ""} tab ${Math.round((tab.box.right - tab.box.left) * 10) / 10}px`;

/** What is wrong with the sidebar of vertical tabs. */
function sidebarProblems(look: StripLook): string[] {
  const problems: string[] = [];
  const active = look.tabs.find((t) => t.active);
  if (!active || active.box.top < look.room.top - 0.5 || active.box.bottom > look.room.bottom + 0.5) problems.push("the active tab is not all on screen");
  if (look.tabs.some((t) => t.box.bottom - t.box.top < 31.5)) problems.push("tabs squeezed in height");
  for (const tab of look.tabs) {
    if (tab.atMiddle === "other") continue;
    // Collapsed, a tab is its icon alone: closing takes the menu, a middle click or Ctrl+W.
    const known = tab.parts.close ? tabProblems(tab) : tabProblems({ ...tab, atClose: "close" });
    for (const p of known) problems.push(`${describe(tab)}: ${p}`);
  }
  return [...new Set(problems)];
}

/** What is wrong with the strip: each tab on screen, the active tab off it, tabs over the buttons on the right. */
function stripProblems(look: StripLook): string[] {
  const { room, tabs, newTab } = look;
  const problems: string[] = [];
  const active = tabs.find((t) => t.active);
  if (!active) problems.push("no active tab");
  else if (active.box.left < room.left - 0.5 || active.box.right > room.right + 0.5) problems.push("the active tab is not all on screen");
  const under = tabs.filter((t) => t.atMiddle !== "other" && middle(t.box) > room.right);
  if (under.length > 0) problems.push(`${under.length} tabs under the organize button and the window controls`);
  if (newTab.right > room.right + 0.5 || !newTab.hit) problems.push("the new tab button is not on screen");
  for (const tab of tabs) {
    if (tab.atMiddle === "other") continue;
    for (const p of tabProblems(tab)) problems.push(`${describe(tab)}: ${p}`);
  }
  return [...new Set(problems)];
}

/**
 * A strip full of tabs (CORVUS_SMOKE_ONLY=crowdedtabs and crowdedkinds, with screenshots; also in the full run): at
 * any number of tabs the active one is on screen with an X that can be clicked, no X is cut, off
 * centre or over the icon or title, hovering does not move it, an inactive tab is never closed by a
 * click on its middle, and closing several in a row keeps the next X under the pointer.
 */
export async function runCrowdedTabsSmoke(ctx: AppContext, h: CrowdedTabsSmokeHelpers): Promise<void> {
  const { check, screenshots } = h;
  const win = ctx.windows.open(h.win.profile.profile.id, [`${h.url}ux-plain`]);
  const chrome = win.chrome.webContents;
  const appearance = ctx.settings.get().appearance;
  const themeBefore = nativeTheme.themeSource;
  const look = (): Promise<StripLook> => chrome.executeJavaScript(LOOK) as Promise<StripLook>;
  const painted = (): Promise<unknown> => chrome.executeJavaScript("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))");
  const shot = (name: string): Promise<void> => (screenshots ? h.capture(`crowded-tabs/${name}`, chrome) : Promise.resolve());
  const pointer = (x: number, y: number): void => chrome.sendInputEvent({ type: "mouseMove", x: Math.round(x), y: Math.round(y) });
  const away = async (): Promise<void> => {
    // Over the toolbar: the page below is another view, which would keep the leaving to itself.
    pointer(600, 60);
    await until(async () => (await chrome.executeJavaScript("!document.querySelector('.tab:hover, .tab-strip.frozen')")) === true, 2000);
  };
  const addTab = (n: number, opts: Parameters<BrowserWindowCtl["createTab"]>[1] = {}): TabRuntime =>
    win.createTab(`${h.url}ux-plain?crowded=${n}`, { activate: false, lazy: true, title: `Page number ${n}`, ...opts });
  const fill = async (count: number): Promise<void> => {
    while (win.tabIds().length < count) addTab(win.tabIds().length + 1);
    await until(async () => (await look()).tabs.length === win.tabIds().length);
  };
  const resize = async (width: number): Promise<void> => {
    win.win.setContentSize(width, 700);
    await until(async () => (await chrome.executeJavaScript("innerWidth")) === width);
    await painted();
  };
  const show = async (id: string): Promise<void> => {
    win.activate(id);
    await until(async () => (await look()).tabs.some((t) => t.id === id && t.active));
    await painted();
  };
  /** What is wrong with the tabs as they are, then with the pointer on the active one and on `hover` (or a few inactive ones): hovering moves nothing. */
  const problemsNow = async (hover?: string[]): Promise<string[]> => {
    const problemsOf = ctx.settings.get().appearance.tabLayout === "vertical" ? sidebarProblems : stripProblems;
    await away();
    const rest = await look();
    const problems = problemsOf(rest);
    const inactive = rest.tabs.filter((t) => !t.active && t.atMiddle !== "other");
    const targets = [rest.tabs.find((t) => t.active), ...(hover ? inactive.filter((t) => hover.includes(t.id)) : [inactive[0], inactive[Math.floor(inactive.length / 2)]])];
    for (const target of targets) {
      if (!target || target.atMiddle === "other") continue;
      pointer(middle(target.box), middleY(target.box));
      await until(async () => (await look()).tabs.some((t) => t.id === target.id && t.hovered), 2000);
      await painted();
      const now = await look();
      problems.push(...problemsOf(now));
      const hovered = now.tabs.find((t) => t.id === target.id);
      if (!hovered) continue;
      const what = target.active ? "active" : "inactive";
      const icons = [hovered.parts.icon, target.parts.icon];
      if (icons[0] && icons[1] && Math.abs(middleY(icons[0]) - middleY(icons[1])) > 0.5) problems.push(`hovering an ${what} tab moves its icon`);
      // A tab that shrinks under the pointer loses it at its edge, and flickers there.
      if ((["left", "right", "top", "bottom"] as const).some((side) => Math.abs(hovered.box[side] - target.box[side]) > 0.5)) problems.push(`hovering an ${what} tab changes its box`);
    }
    return [...new Set(problems)];
  };
  /** Presses the X under the pointer `times` in a row without moving it, as a person clearing tabs does: one tab closes each time, and another X lands there. */
  const closeInARow = async (id: string, times: number): Promise<string[]> => {
    await away();
    const start = (await look()).tabs.find((t) => t.id === id);
    if (!start) return ["the tab to close is not drawn"];
    pointer(middle(start.box), middleY(start.box));
    await until(async () => (await look()).tabs.some((t) => t.id === id && t.hovered && t.parts.close), 2000);
    const close = (await look()).tabs.find((t) => t.id === id)?.parts.close;
    if (!close) return ["no X to press"];
    const at = { x: Math.round(middle(close)), y: Math.round(middleY(close)) };
    pointer(at.x, at.y);
    for (let i = 1; i <= times; i++) {
      const before = win.tabIds().length;
      const under = (await look()).tabs.find((t) => t.parts.close && t.atClose === "close" && at.x > t.parts.close.left && at.x < t.parts.close.right);
      if (!under) return [`no X under the pointer for close ${i}`];
      for (const type of ["mouseDown", "mouseUp"] as const) chrome.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
      await until(() => !win.hasTab(under.id), 3000);
      await until(async () => (await look()).tabs.every((t) => t.id !== under.id), 3000);
      await painted();
      if (win.hasTab(under.id) || win.tabIds().length !== before - 1) return [`close ${i} left ${win.tabIds().length} tabs of ${before}`];
      const wrong = stripProblems(await look());
      if (wrong.length > 0) return wrong.map((p) => `after close ${i}: ${p}`);
    }
    await away();
    const stuck = (await chrome.executeJavaScript("Boolean(document.querySelector('.tab-strip.frozen'))")) === true;
    return stuck ? ["the tabs keep their width after the pointer left the strip"] : [];
  };

  /** The person scrolls a full strip with the wheel. */
  const wheelProblems = async (): Promise<string[]> => {
    const problems: string[] = [];
    const expect = (ok: boolean, problem: string): void => {
      if (!ok) problems.push(problem);
    };
    const scrolled = (): Promise<number> => chrome.executeJavaScript("document.querySelector('.tabs').scrollLeft") as Promise<number>;
    const onScreen = async (id: string): Promise<boolean> => {
      const now = await look();
      const tab = now.tabs.find((t) => t.id === id);
      return Boolean(tab && tab.atMiddle !== "other" && tab.box.left >= now.room.left - 0.5 && tab.box.right <= now.room.right + 0.5);
    };
    // Electron's wheel deltas point the other way: negative scrolls on.
    const wheel = async (delta: { deltaX?: number; deltaY?: number }): Promise<void> => {
      chrome.sendInputEvent({ type: "mouseWheel", x: 300, y: 24, deltaX: 0, deltaY: 0, canScroll: true, ...delta });
      await painted();
    };
    const wheelTo = (id: string, delta: { deltaX?: number; deltaY?: number }): Promise<boolean> =>
      until(async () => {
        if (await onScreen(id)) return true;
        await wheel(delta);
        return onScreen(id);
      }, 5000);
    const fades = (): Promise<string> =>
      chrome.executeJavaScript("['left', 'right'].filter((side) => document.querySelector('.tabs').classList.contains('more-' + side)).join(' ')") as Promise<string>;

    while (win.tabIds().length > 5) win.closeTab(win.tabIds().at(-1)!);
    await fill(5);
    await resize(1000);
    await away();
    await wheel({ deltaY: -300 });
    expect((await scrolled()) === 0 && (await fades()) === "", "a strip whose tabs fit scrolls or fades");

    await fill(45);
    const ids = win.tabIds();
    const [first, last] = [ids[0]!, ids[44]!];
    await show(first);
    expect((await fades()) === "right", `at the first tab the fades are "${await fades()}"`);
    expect(await wheelTo(last, { deltaY: -120 }), "the wheel does not reach the last tab");
    expect(win.activeTab()?.id === first, "the wheel switches tabs");
    await wheel({ deltaY: -600 });
    expect((await fades()) === "left", `at the last tab the fades are "${await fades()}"`);
    await shot("wheel-45-tabs-1000px-end");
    expect(await wheelTo(first, { deltaX: 120 }), "a sideways wheel does not reach the first tab");
    await wheelTo(ids[24]!, { deltaY: -120 });
    expect((await fades()) === "left right", `in the middle the fades are "${await fades()}"`);
    await shot("wheel-45-tabs-1000px-middle");

    const before = await scrolled();
    await win.activeTab()!.view.webContents.executeJavaScript("document.title = 'A new title'");
    const titled = await until(async () => (await chrome.executeJavaScript("document.querySelector('.tab.active .tab-title').textContent")) === "A new title");
    await painted();
    expect(titled && before > 0 && (await scrolled()) === before, `a new title moves the strip from ${before} to ${await scrolled()}`);

    // The last tab dropped on the right half of a tab in view lands right after it.
    await chrome.executeJavaScript(`(() => {
      const data = new DataTransfer();
      const fire = (id, type, side) => {
        const tab = document.querySelector('.tab[data-tab-id="' + id + '"]');
        const r = tab.getBoundingClientRect();
        tab.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data, clientX: r.left + r.width * side, clientY: r.top + 10 }));
      };
      data.setData('application/x-corvus-tab', ${JSON.stringify(last)});
      const over = document.elementFromPoint(document.querySelector('.tab[data-tab-id=${JSON.stringify(ids[24]!)}]').getBoundingClientRect().left + 33, 24).closest('.tab').dataset.tabId;
      fire(over, 'dragover', 0.75);
      fire(over, 'drop', 0.75);
    })()`);
    await until(() => win.tabIds()[25] === last, 3000);
    expect(win.tabIds()[24] === ids[24] && win.tabIds()[25] === last, `a tab dropped after tab 25 of a scrolled strip lands at ${win.tabIds().indexOf(last) + 1}`);

    // Switching tab from the keyboard brings the active one back in view.
    await wheelTo(win.tabIds()[44]!, { deltaY: -120 });
    expect(!(await onScreen(first)), "the active tab is still in view after scrolling to the end");
    win.runCommand({ type: "next-tab" });
    expect(await until(() => onScreen(ids[1]!), 3000), "switching tab does not bring the active one back in view");

    // A hidden tab reached with the wheel: a click shows it, then its X closes it.
    const target = win.tabIds()[40]!;
    expect(!(await onScreen(target)) && (await wheelTo(target, { deltaY: -120 })), "the wheel does not reach a hidden tab");
    const press = async (part: "tab" | "close"): Promise<void> => {
      const tab = (await look()).tabs.find((t) => t.id === target);
      const box = part === "tab" ? tab?.box : tab?.parts.close;
      if (!box) return;
      const at = { x: Math.round(middle(box)), y: Math.round(middleY(box)) };
      pointer(at.x, at.y);
      for (const type of ["mouseDown", "mouseUp"] as const) chrome.sendInputEvent({ type, ...at, button: "left", clickCount: 1 });
    };
    await press("tab");
    expect(await until(async () => win.activeTab()?.id === target && (await look()).tabs.some((t) => t.id === target && t.active && t.atClose === "close"), 3000), "a click does not show a tab reached with the wheel");
    await press("close");
    expect(await until(() => !win.hasTab(target), 3000), "the X of a tab reached with the wheel does not close it");
    expect(win.tabIds().length === 44, `${win.tabIds().length} tabs left of 45`);

    // Widths are frozen now, with the pointer on the strip: it still scrolls, and stays where it was put.
    await painted();
    const frozen = await chrome.executeJavaScript("Boolean(document.querySelector('.tab-strip.frozen'))");
    const kept = await scrolled();
    await wheel({ deltaY: 200 });
    expect(frozen === true && (await until(async () => (await scrolled()) < kept, 2000)), "a strip with frozen widths does not scroll");
    await away();
    return problems;
  };

  try {
    await until(async () => (await chrome.executeJavaScript("document.querySelectorAll('.tab-strip .tab').length").catch(() => 0)) === 1);
    ctx.settings.update({ appearance: { tabLayout: "horizontal", theme: "light" } });
    if (h.part === "counts") {
      const failures: Record<string, string[]> = {};
      const note = (scene: string, problems: string[]): void => {
        if (problems.length > 0) failures[scene] = problems;
      };
      const widths = screenshots ? [1000, 1400, 1920] : [1000, 1400];
      for (const count of screenshots ? [10, 20, 30, 45, 60] : [10, 20, 45]) {
        await fill(count);
        for (const width of widths) {
          await resize(width);
          const ids = win.tabIds();
          for (const [where, id] of [["first", ids[0]!], ["middle", ids[Math.floor(count / 2)]!], ["last", ids[count - 1]!]] as const) {
            await show(id);
            note(`${count} tabs, ${width}px, ${where} active`, await problemsNow());
            await away();
            await shot(`${count}-tabs-${width}px-${where}`);
          }
        }
      }
      // Maximized, tabs reach the top edge of the window (the look alone: the headless display has no window manager).
      const maximized = (on: boolean): Promise<unknown> => chrome.executeJavaScript(`document.querySelector('.chrome-root').classList.toggle('maximized', ${on})`);
      await maximized(true);
      for (const width of widths) {
        await resize(width);
        await show(win.tabIds()[2]!);
        note(`maximized, ${width}px`, await problemsNow());
        await shot(`maximized-${width}px`);
      }
      await maximized(false);
      check("crowded tabs: at any number of tabs the active one is on screen, every X is centred, whole and clear of the icon, and hovering moves nothing", Object.keys(failures).length === 0, failures);

      const wheelFailures = await wheelProblems();
      check("crowded tabs: the wheel reaches every tab of a full strip, only switching or changing tabs moves it back, and a tab reached so can be dropped on, clicked and closed", wheelFailures.length === 0, wheelFailures);

      // Closing several in a row: the active tab's X on a full strip, an inactive one's where it shows, and the last tab.
      const closing: Record<string, string[]> = {};
      for (const [count, width, from] of [[45, 1000, "middle"], [45, 1000, "last"], [24, 1000, "first"], [10, 1400, "hovered"], [12, 1000, "middle"]] as const) {
        while (win.tabIds().length > count) win.closeTab(win.tabIds().at(-1)!);
        await fill(count);
        await resize(width);
        const ids = win.tabIds();
        const id = ids[from === "first" ? 0 : from === "last" ? count - 1 : Math.floor(count / 2)]!;
        await show(from === "hovered" ? ids[0]! : id);
        const wrong = await closeInARow(id, 5);
        if (wrong.length > 0) closing[`${count} tabs, ${width}px, ${from}`] = wrong;
        await shot(`closing-${count}-tabs-${width}px-${from}`);
      }
      check("crowded tabs: closing five in a row without moving the pointer closes one each time, and leaves the next X under it", Object.keys(closing).length === 0, closing);
      return;
    }

    // Pinned, grouped, container, playing and AI-driven tabs among the others, each active in turn.
    const kinds: Record<string, TabRuntime> = {
      pinned: addTab(1, { pinned: true }),
      "pinned, sound and AI": addTab(2, { pinned: true }),
      plain: addTab(3),
      sound: addTab(4),
      AI: addTab(5),
      "sound and AI": addTab(6),
      container: addTab(7, { containerId: win.profile.containers.list()[0]!.id }),
      grouped: addTab(8),
      "grouped, sound and AI": addTab(9),
    };
    for (const [kind, tab] of Object.entries(kinds)) {
      if (kind.includes("sound")) tab.audible = true;
      if (kind.includes("AI")) win.markAgent(tab.id);
    }
    win.createGroup([kinds["grouped"]!.id, kinds["grouped, sound and AI"]!.id], { title: "Group", color: "green" });
    const special = Object.values(kinds).map((t) => t.id);
    const mixed: Record<string, string[]> = {};
    for (const count of screenshots ? [10, 12, 14, 18, 40] : [10, 14, 40]) {
      await fill(count);
      await resize(1200);
      for (const [kind, tab] of Object.entries(kinds)) {
        await show(tab.id);
        const problems = await problemsNow(special);
        if (problems.length > 0) mixed[`${count} tabs, ${kind} active`] = problems;
      }
      for (const theme of ["light", "dark"] as const) {
        ctx.settings.update({ appearance: { theme } });
        await until(async () => (await chrome.executeJavaScript("matchMedia('(prefers-color-scheme: dark)').matches")) === (theme === "dark"));
        await away();
        await shot(`mixed-${count}-tabs-${theme}`);
      }
    }
    check("crowded tabs: pinned, grouped, container, playing and AI-driven tabs keep every part inside the tab and apart", Object.keys(mixed).length === 0, mixed);

    const vertical: Record<string, string[]> = {};
    for (const sidebarCollapsed of [false, true]) {
      ctx.settings.update({ appearance: { tabLayout: "vertical", sidebarCollapsed, theme: "light" } });
      await until(async () => (await chrome.executeJavaScript(`Boolean(document.querySelector('.v-tabs${sidebarCollapsed ? ".collapsed" : ":not(.collapsed)"}'))`)) === true);
      for (const id of [...special, win.tabIds().at(-1)!]) {
        await show(id);
        const problems = await problemsNow(special);
        if (problems.length > 0) vertical[`${sidebarCollapsed ? "collapsed" : "open"}, tab ${win.tabIds().indexOf(id) + 1} active`] = problems;
      }
      await shot(`vertical-${sidebarCollapsed ? "collapsed" : "open"}`);
    }
    check("crowded tabs: a full sidebar of vertical tabs keeps the active one on screen, and every X whole and centred", Object.keys(vertical).length === 0, vertical);
  } catch (err) {
    check("crowded tabs smoke", false, err instanceof Error ? (err.stack ?? err.message) : String(err));
  } finally {
    ctx.settings.update({ appearance });
    nativeTheme.themeSource = themeBefore;
    if (!win.isDisposed()) win.close();
  }
}
