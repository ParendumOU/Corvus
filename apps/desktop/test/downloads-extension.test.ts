import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "corvus-extdl-user-"));
vi.mock("electron", () => ({ app: { getPath: () => userData, getAppPath: () => userData }, dialog: {}, shell: {}, net: {}, protocol: {}, session: {} }));

import type { AppContext } from "../src/main/context";
import { DownloadManager } from "../src/main/downloads";
import type { ProfileRuntime } from "../src/main/profiles";
import type { DownloadRecord } from "../src/shared/downloads";

const EXT = "a".repeat(32);
const BLOB = `blob:chrome-extension://${EXT}/1-2`;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeItem extends EventEmitter {
  savePath = "";
  dialog: { defaultPath?: string } | null = null;
  constructor(private readonly url: string) {
    super();
  }
  getURL = (): string => this.url;
  getURLChain = (): string[] => [this.url];
  getFilename = (): string => "1-2";
  getContentDisposition = (): string => "";
  getMimeType = (): string => "video/mp4";
  getTotalBytes = (): number => 3;
  getReceivedBytes = (): number => 3;
  canResume = (): boolean => false;
  isPaused = (): boolean => false;
  cancel = (): void => undefined;
  setSaveDialogOptions = (o: { defaultPath?: string }): void => void (this.dialog = o);
  setSavePath = (p: string): void => void (this.savePath = p);
  getSavePath = (): string => this.savePath;
  finish(body: string): void {
    fs.writeFileSync(this.savePath, body);
    this.emit("done", {}, "completed");
  }
}

/** A manager whose session starts a FakeItem for every downloadURL, as the browser does. */
function setup(settings: { askWhereToSave?: boolean; promptDestination?: boolean } = {}, answer = 2) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corvus-extdl-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "corvus-extdl-data-"));
  dirs.push(dir, dataDir);
  const items: FakeItem[] = [];
  const prevented = vi.fn();
  let willDownload: (event: unknown, item: FakeItem, wc: undefined) => void = () => undefined;
  const runtime = {
    profile: { id: "default" },
    dataDir,
    locked: false,
    isPrivateSession: () => false,
    session: {
      on: (_name: string, fn: typeof willDownload) => (willDownload = fn),
      downloadURL: (url: string) => {
        const item = new FakeItem(url);
        items.push(item);
        willDownload({ preventDefault: prevented }, item, undefined);
      },
    },
  } as unknown as ProfileRuntime;
  const window = { pushState: () => undefined, notifyInternalPages: () => undefined, sendCommand: () => undefined };
  const ask = vi.fn(async () => ({ button: answer, checked: false, value: "" }));
  const manager = new DownloadManager({
    settings: { get: () => ({ downloads: { directory: dir, askWhereToSave: false, promptDestination: false, ...settings }, pdf: { openInViewer: false } }) },
    windows: { forProfile: () => [window] },
    dialogs: { ask },
    queue: { summary: () => null },
  } as unknown as AppContext);
  manager.attach(runtime);
  const states: string[] = [];
  manager.onChange((_id, _before, after) => states.push((after as DownloadRecord[]).map((d) => d.state).join() || "none"));
  return { dir, items, prevented, manager, runtime, ask, states };
}

describe("downloads an extension starts", () => {
  it("saves a blob: under the extension's name and lists it", async () => {
    const t = setup();
    const id = await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "videos/clip.mp4" });
    t.items[0]!.finish("mp4");
    expect(fs.readFileSync(path.join(t.dir, "videos", "clip.mp4"), "utf8")).toBe("mp4");
    expect(t.manager.list(t.runtime)).toMatchObject([{ id, state: "completed", extensionId: EXT, once: true, filename: "clip.mp4" }]);
  });

  it("holds a program from a blob: until the person keeps it, never offering to trust it", async () => {
    const t = setup();
    const id = await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "tools/setup.exe" });
    t.items[0]!.finish("MZ");
    expect(t.prevented).not.toHaveBeenCalled();
    expect(t.manager.list(t.runtime)).toMatchObject([{ state: "blocked", filename: "setup.exe", warning: { ext: "exe", canRemember: false } }]);
    expect(fs.existsSync(path.join(t.dir, "tools"))).toBe(false);
    t.manager.keep(t.runtime, id);
    await vi.waitFor(() => expect(t.manager.list(t.runtime)[0]!.state).toBe("completed"));
    expect(fs.readFileSync(path.join(t.dir, "tools", "setup.exe"), "utf8")).toBe("MZ");
  });

  it("asks where to save it when the person chose to be asked", async () => {
    const t = setup({ promptDestination: true });
    await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "clip.mp4" });
    expect(t.ask).toHaveBeenCalledOnce();
    t.items[0]!.finish("mp4");
    await vi.waitFor(() => expect(t.manager.list(t.runtime)[0]!.state).toBe("completed"));
    expect(fs.readdirSync(t.dir)).toEqual(["clip.mp4"]);
  });

  it("opens the save dialog on the extension's name with the always ask setting, or saveAs", async () => {
    const always = setup({ askWhereToSave: true });
    await always.manager.downloadForExtension(always.runtime, EXT, BLOB, { filename: "clip.mp4" });
    expect(always.items[0]!.dialog?.defaultPath).toBe(path.join(always.dir, "clip.mp4"));
    const asked = setup({ promptDestination: true });
    await asked.manager.downloadForExtension(asked.runtime, EXT, BLOB, { filename: "clip.mp4", saveAs: true });
    expect(asked.items[0]!.dialog?.defaultPath).toBe(path.join(asked.dir, "clip.mp4"));
    expect(asked.ask).not.toHaveBeenCalled();
  });

  it("tells the extension it was cancelled before it leaves the list", async () => {
    const t = setup({ promptDestination: true }, 0);
    await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "clip.mp4" });
    await vi.waitFor(() => expect(t.manager.list(t.runtime)).toEqual([]));
    expect(t.states).toEqual(["progressing", "cancelled", "none"]);
  });

  it("follows conflictAction", async () => {
    const t = setup();
    fs.writeFileSync(path.join(t.dir, "clip.mp4"), "old");
    await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "clip.mp4" });
    await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "clip.mp4", conflictAction: "overwrite" });
    await t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "clip.mp4", conflictAction: "prompt" });
    expect(t.items.map((i) => path.basename(i.savePath))).toEqual(["clip (1).mp4", "clip.mp4", ""]);
    expect(t.items[2]!.dialog).not.toBeNull();
  });

  it("refuses names outside the folder and addresses that are not the extension's", async () => {
    const t = setup();
    await expect(t.manager.downloadForExtension(t.runtime, EXT, BLOB, { filename: "../x.mp4" })).rejects.toThrow("Invalid filename.");
    await expect(t.manager.downloadForExtension(t.runtime, EXT, "file:///c:/x")).rejects.toThrow("Invalid URL.");
    await expect(t.manager.downloadForExtension(t.runtime, EXT, BLOB, { method: "POST" })).rejects.toThrow("Only http and https");
    expect(t.items).toEqual([]);
  });
});
