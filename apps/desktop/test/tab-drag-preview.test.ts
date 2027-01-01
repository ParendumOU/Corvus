import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({ windows: [] as unknown[], ipc: new Map<string, (event: unknown) => void>() }));

vi.mock("electron", async () => {
  const { EventEmitter: Emitter } = await import("node:events");
  class FakeContents extends Emitter {
    mainFrame = {};
    isDestroyed = (): boolean => false;
    setWindowOpenHandler(): void {}
    send(): void {}
    async loadURL(): Promise<void> {
      this.emit("did-finish-load");
    }
  }
  class BrowserWindow extends Emitter {
    webContents = new FakeContents();
    visible = false;
    bounds = { x: 0, y: 0, width: 0, height: 0 };
    constructor() {
      super();
      electron.windows.push(this);
    }
    setAlwaysOnTop(): void {}
    isDestroyed = (): boolean => false;
    isVisible = (): boolean => this.visible;
    showInactive = (): void => void (this.visible = true);
    hide = (): void => void (this.visible = false);
    setBounds = (b: typeof this.bounds): void => void (this.bounds = b);
    getBounds = (): typeof this.bounds => this.bounds;
    destroy(): void {}
  }
  return { BrowserWindow, ipcMain: { on: (channel: string, fn: (event: unknown) => void) => electron.ipc.set(channel, fn) }, nativeTheme: { shouldUseDarkColors: false } };
});
vi.mock("../src/main/paths", () => ({ paths: {} }));

import { TabDragPreview } from "../src/main/tab-drag-preview";
import type { BrowserWindowCtl } from "../src/main/window";
import { DRAG_PREVIEW_DROP } from "../src/shared/drag-preview";

const STRIP = { x: 0, y: 0, width: 1200, height: 40 };
const AWAY = { x: 400, y: 500 };
const IN_STRIP = { x: 400, y: 10 };

class FakeWindow {
  disposed = false;
  chrome = { webContents: Object.assign(new EventEmitter(), { isDestroyed: () => this.disposed }) };
  constructor(
    public tabs: string[],
    private readonly strip = STRIP,
  ) {}
  hasTab = (id: string): boolean => this.tabs.includes(id);
  isDisposed = (): boolean => this.disposed;
  stripOnScreen = (): typeof STRIP => this.strip;
  getTab = (): undefined => undefined;
  get ctl(): BrowserWindowCtl {
    return this as unknown as BrowserWindowCtl;
  }
}

type Preview = EventEmitter & { visible: boolean; bounds: { x: number; y: number }; webContents: EventEmitter & { mainFrame: object } };

/** What is dragged: one tab, a whole group, several selected tabs. */
const KINDS: Array<[string, string[]]> = [
  ["one tab", ["a"]],
  ["a group", ["b", "c", "d"]],
  ["several selected tabs", ["a", "c"]],
];

describe.each(KINDS)("the preview of %s dragged out of the strip", (_kind, ids) => {
  let pointer = AWAY;
  let source: FakeWindow;
  let other: FakeWindow;
  let tornOff: Array<{ ids: string[]; at: typeof AWAY }>;
  let joined: string[][];
  let drags: TabDragPreview;

  const preview = (): Preview => electron.windows.at(-1) as Preview;
  const shown = (): boolean => preview().visible;
  const wait = (ms = 50): void => void vi.advanceTimersByTime(ms);
  const start = (byHand = false): void => {
    drags.start(source.ctl, ids, ids[0]!, byHand);
    wait();
  };
  const end = (accepted: boolean): void => drags.end(source.ctl, accepted, ids.filter(source.hasTab));
  const dropOnPreview = (): void => electron.ipc.get(DRAG_PREVIEW_DROP)!({ sender: preview().webContents, senderFrame: preview().webContents.mainFrame });
  /** The mouse moves on for a while: a preview that is still there follows it. */
  const followsMouse = (): boolean => {
    pointer = { x: 700, y: 700 };
    wait(3000);
    return shown();
  };

  beforeEach(() => {
    vi.useFakeTimers();
    pointer = AWAY;
    tornOff = [];
    joined = [];
    source = new FakeWindow(["a", "b", "c", "d", "e"]);
    other = new FakeWindow(["z"], { x: 1300, y: 0, width: 1200, height: 40 });
    drags = new TabDragPreview({
      pointer: () => pointer,
      partners: () => [other.ctl],
      tearOff: (from, moved, at) => {
        const going = moved.filter((id) => from.hasTab(id));
        if (going.length > 0) tornOff.push({ ids: going, at });
        source.tabs = source.tabs.filter((id) => !going.includes(id));
        return null;
      },
      join: (_from, moved, to) => {
        expect(to).toBe(other);
        joined.push([...moved]);
      },
    });
  });
  afterEach(() => {
    drags.dispose();
    vi.useRealTimers();
  });

  it("follows the pointer, and a drop on it opens one window, whichever half of the end comes first", () => {
    for (const order of ["drop first", "end first", "end first, saying nothing took it"]) {
      source.tabs = ["a", "b", "c", "d", "e"];
      tornOff = [];
      pointer = AWAY;
      start();
      expect(shown()).toBe(true);
      expect(preview().bounds).toMatchObject({ x: AWAY.x - 28, y: AWAY.y - 22 });
      if (order === "drop first") dropOnPreview();
      end(order === "end first");
      if (order !== "drop first") dropOnPreview();
      expect(tornOff).toEqual([{ ids, at: AWAY }]);
      expect(followsMouse()).toBe(false);
    }
  });

  it("goes when the drop took the tabs to another window and nobody told the end", () => {
    start();
    pointer = { x: 1500, y: 10 };
    wait();
    expect(shown()).toBe(false);
    source.tabs = source.tabs.filter((id) => !ids.includes(id));
    expect(followsMouse()).toBe(false);
    expect(tornOff).toEqual([]);
  });

  it("goes when its tabs or its window are closed meanwhile", () => {
    start();
    source.tabs = ["e"];
    expect(followsMouse()).toBe(false);
    source.tabs = ["a", "b", "c", "d", "e"];
    pointer = AWAY;
    start();
    expect(shown()).toBe(true);
    source.disposed = true;
    expect(followsMouse()).toBe(false);
  });

  it("goes at the first sign that the button is up, when the end is lost", () => {
    for (const where of ["preview", "strip"]) {
      pointer = AWAY;
      start();
      (where === "preview" ? preview() : source.chrome).webContents.emit("before-mouse-event", {}, { type: "mouseMove", button: "none" });
      expect(shown()).toBe(false);
      expect(followsMouse()).toBe(false);
    }
    expect(tornOff).toEqual([]);
  });

  it("stays for as long as the drag goes on", () => {
    start();
    wait(10 * 60_000);
    for (const mouse of [{ type: "mouseMove", button: "left" }, { type: "mouseLeave", button: "none" }]) source.chrome.webContents.emit("before-mouse-event", {}, mouse);
    wait();
    expect(shown()).toBe(true);
    dropOnPreview();
    expect(tornOff).toEqual([{ ids, at: AWAY }]);
  });

  it("keeps the tabs on Esc", () => {
    start();
    end(false);
    expect(followsMouse()).toBe(false);
    expect(tornOff).toEqual([]);
    expect(drags.cancel()).toBe(false);
  });

  it("starts again after a drag that never ended, and forgets that one", () => {
    start();
    start();
    end(false);
    expect(followsMouse()).toBe(false);
    end(false);
    wait(3000);
    expect(source.chrome.webContents.listenerCount("before-mouse-event")).toBe(0);
  });

  it("opens the window where a drag by hand is let go", () => {
    start(true);
    expect(shown()).toBe(true);
    source.chrome.webContents.emit("before-mouse-event", {}, { type: "mouseUp", button: "left" });
    expect(shown()).toBe(false);
    end(false);
    expect(tornOff).toEqual([{ ids, at: AWAY }]);
    expect(followsMouse()).toBe(false);
  });

  it("moves a drag by hand let go on another window's strip there", () => {
    start(true);
    pointer = { x: 1500, y: 10 };
    end(false);
    expect(joined).toEqual([ids]);
    expect(tornOff).toEqual([]);
  });

  it("opens no window for a drop on another window's strip that the system says nobody took", () => {
    // The pointer never was where the preview shows: along the strips of two windows side by side.
    pointer = IN_STRIP;
    start();
    pointer = { x: 1500, y: 10 };
    end(false);
    expect(tornOff).toEqual([]);
    expect(joined).toEqual([]);
  });

  it("keeps the tabs of a drag by hand let go in their own strip, or given up with Esc", () => {
    start(true);
    pointer = IN_STRIP;
    end(false);
    pointer = AWAY;
    start(true);
    expect(drags.cancel()).toBe(true);
    expect(shown()).toBe(false);
    wait(5000);
    end(false);
    expect(tornOff).toEqual([]);
    expect(joined).toEqual([]);
    expect(followsMouse()).toBe(false);
  });
});
