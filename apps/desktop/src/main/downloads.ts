import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, dialog, shell, type DownloadItem, type Session, type WebContents } from "electron";
import type { ProfileId } from "@corvus/shared";
import type { DownloadsSummary } from "../shared/browser-ipc";
import type { ConflictAction, DownloadRequest } from "../shared/chrome-downloads";
import { filenameFromDisposition } from "../shared/download-queue";
import {
  clearFinished,
  downloadProgress,
  extensionDownloadUrl,
  isActiveDownload,
  isExecutableFilename,
  removeDownload,
  reviveDownloads,
  reviveHeldTempPaths,
  safeDownloadPath,
  saveLocationSettings,
  uniqueFilename,
  upsertDownload,
  type DownloadAction,
  type DownloadRecord,
} from "../shared/downloads";
import {
  cleanExtension,
  cleanSite,
  downloadSite,
  emptyDownloadChoices,
  fileExtension,
  isTrusted,
  keepSuggestion,
  recordKeep,
  reviveDownloadChoices,
  trustType,
  untrustType,
  type DownloadChoices,
  type TrustScope,
  type TrustedType,
} from "../shared/download-trust";
import type { AppContext } from "./context";
import { JsonFile } from "./json-file";
import { tr } from "./menu-i18n";
import { maybeInterceptPdf } from "./pdf-intercept";
import type { ProfileRuntime } from "./profiles";
import type { BrowserWindowCtl } from "./window";

const BUBBLE_ITEMS = 6;

interface ProfileDownloads {
  runtime: ProfileRuntime;
  file: JsonFile<DownloadRecord[]>;
  /** Downloads started since launch: the toolbar bubble only shows these. */
  sessionIds: Set<string>;
  /** Completed downloads the person has not looked at yet: the toolbar button shows a check. */
  unseen: Set<string>;
  notifyTimer: NodeJS.Timeout | null;
  /** Downloads of private windows: listed while they are open, never written to downloads.json. */
  ephemeral: DownloadRecord[];
  /** File types the person trusts and how often they kept each one (this computer only, never synced). */
  choices: JsonFile<DownloadChoices>;
}

/** A program the person downloaded: it lands under a temporary name until they keep it. */
interface HeldDownload {
  temp: string;
  /** The folder it goes to when kept. */
  folder: string;
  /** It finished downloading (into `temp`). */
  done: boolean;
  /** Kept while it was still downloading: it gets its name when it finishes. */
  kept: boolean;
  /** Not a program: the person is asked whether it goes to the downloads folder or somewhere they choose. */
  destination?: { abort: AbortController };
  /** Kept with "Choose where": the save dialog gives its place. */
  choose?: boolean;
  /** Answered by another file's "Don't ask again" while its own dialog waited: true = choose where. */
  settled?: boolean;
}

export class DownloadError extends Error {}

/** How long a download an extension asked for may take to start. */
const EXTENSION_START_TIMEOUT_MS = 30_000;

/** The largest answer of a POST an extension downloads: it is held in memory (see fetchForExtension). */
const MAX_COPY_BYTES = 100 * 1024 * 1024;

type DownloadListListener = (profileId: string, before: readonly DownloadRecord[], after: readonly DownloadRecord[]) => void;

interface ExtensionRequest {
  extensionId: string;
  /** The address the extension gave. */
  url: string;
  /** Relative path inside the downloads folder (safeDownloadPath). */
  filename?: string;
  saveAs: boolean;
  conflictAction?: ConflictAction;
  /** Its answer comes once: the list offers no Retry, and a program is held instead of asked for again. */
  once: boolean;
  /** The browser downloads a data: copy of the answer (see fetchForExtension): the list shows the extension's address, and this name when it gave none. */
  copy?: { name: string };
  resolve(id: string): void;
}

/**
 * Downloads for every profile session: save location (OS Downloads folder, a chosen folder or a
 * save dialog), progress, pause/resume/cancel, and a persisted per-profile list. Programs an AI
 * agent or an extension asks for are held back until the person keeps them; programs the person
 * downloads land under a temporary name until they keep them, unless they trust that file type.
 */
export class DownloadManager {
  private readonly profiles = new Map<ProfileId, ProfileDownloads>();
  private readonly live = new Map<string, DownloadItem>();
  /** Save paths of running downloads, so concurrent downloads never pick the same name. */
  private readonly reserved = new Set<string>();
  /**
   * `${profileId}|${url}`: programs the user chose to keep after an agent (null) or an extension
   * (its id) requested them.
   */
  private readonly approved = new Map<string, string | null>();
  /** URLs downloaded through "Save … as": always ask where to save. */
  private readonly saveAsUrls = new Set<string>();
  /** URLs the person chose to download from the PDF viewer: a file, not the viewer again. */
  private readonly withoutViewerUrls = new Set<string>();
  /** `${profileId}|${url}`: downloads extensions asked for, until the browser starts them. */
  private readonly extensionRequests = new Map<string, ExtensionRequest[]>();
  private readonly listeners = new Set<DownloadListListener>();
  /** Download id -> a program the person downloaded that waits for Keep or Discard. */
  private readonly held = new Map<string, HeldDownload>();
  /** Temporary files of held downloads, kept on disk so a crash or a quit that skipped cleanup leaves none behind at the next start. */
  private readonly temps = JsonFile.load(path.join(app.getPath("userData"), "download-temp-files.json"), (): string[] => [], reviveHeldTempPaths, 0);
  /** `${profileId}|${url}`: downloads Retry starts again, never asked about where to save. */
  private readonly retried = new Set<string>();

  constructor(private readonly ctx: AppContext) {
    for (const temp of this.temps.get()) {
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // Locked or not a file: it stays where it is rather than stopping Corvus from starting.
      }
    }
    this.temps.set([]);
  }

  attach(runtime: ProfileRuntime): void {
    const id = runtime.profile.id;
    if (this.profiles.has(id)) return;
    const file = JsonFile.load(path.join(runtime.dataDir, "downloads.json"), () => [], reviveDownloads, 1000);
    const choices = JsonFile.load(path.join(runtime.dataDir, "download-choices.json"), emptyDownloadChoices, reviveDownloadChoices);
    this.profiles.set(id, { runtime, file, sessionIds: new Set(), unseen: new Set(), notifyTimer: null, ephemeral: [], choices });
    runtime.session.on("will-download", (event, item, wc) => this.onWillDownload(runtime, event, item, wc));
  }

  /** Downloads from a container tab of the profile land in the profile's list like any other. */
  attachSession(runtime: ProfileRuntime, session: Session): void {
    const ephemeral = runtime.isPrivateSession(session);
    session.on("will-download", (event, item, wc) => this.onWillDownload(runtime, event, item, wc, ephemeral));
  }

  /** The last private window of a profile closed: its running downloads stop and its list goes. */
  forgetPrivate(runtime: ProfileRuntime): void {
    const entry = this.profiles.get(runtime.profile.id);
    if (!entry || entry.ephemeral.length === 0) return;
    for (const record of entry.ephemeral) this.live.get(record.id)?.cancel();
    entry.ephemeral = [];
    this.notify(entry);
  }

  /** Saved and private downloads, newest first. */
  private records(entry: ProfileDownloads): DownloadRecord[] {
    return entry.ephemeral.length === 0 ? entry.file.get() : [...entry.ephemeral, ...entry.file.get()].sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Download a URL from a tab, always asking where to save (context menu "Save … as"). */
  saveAs(wc: WebContents, url: string): void {
    this.saveAsUrls.add(url);
    wc.downloadURL(url);
  }

  /** Download a URL from a tab as a file, even a PDF the viewer would open (its "Download the file"). */
  downloadWithoutViewer(wc: WebContents, url: string): void {
    this.withoutViewerUrls.add(url);
    wc.downloadURL(url);
  }

  /** Called with the profile's id and its list before and after every change. */
  onChange(listener: DownloadListListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * chrome.downloads.download: starts a download for an extension and resolves with its id once
   * the browser has started it (or held it back, for a program).
   */
  async downloadForExtension(runtime: ProfileRuntime, extensionId: string, url: string, opts: DownloadRequest = {}): Promise<string> {
    // As the browser reports it back: a space or an accent left as given would never match.
    const address = extensionDownloadUrl(url, extensionId);
    if (address === null) throw new DownloadError("Invalid URL.");
    const filename = opts.filename === undefined ? undefined : safeDownloadPath(opts.filename);
    if (filename === null) throw new DownloadError("Invalid filename.");
    const { method, headers } = opts;
    if ((method || headers) && !/^https?:/.test(address)) throw new DownloadError("Only http and https downloads can have a method or headers.");
    const copy = method || address.startsWith("chrome-extension:") ? await this.fetchForExtension(runtime, extensionId, address, opts) : null;
    const start = copy?.url ?? address;
    const key = `${runtime.profile.id}|${start}`;
    return new Promise<string>((resolve, reject) => {
      const request: ExtensionRequest = {
        extensionId,
        url: address,
        ...(filename ? { filename } : {}),
        saveAs: opts.saveAs === true,
        ...(opts.conflictAction ? { conflictAction: opts.conflictAction } : {}),
        once: Boolean(copy || headers) || /^(blob|filesystem):/.test(address),
        ...(copy ? { copy: { name: copy.name } } : {}),
        resolve: (id) => {
          clearTimeout(timer);
          resolve(id);
        },
      };
      const timer = setTimeout(() => {
        const list = this.extensionRequests.get(key) ?? [];
        this.extensionRequests.set(key, list.filter((r) => r !== request));
        reject(new DownloadError("The download did not start."));
      }, EXTENSION_START_TIMEOUT_MS);
      this.extensionRequests.set(key, [...(this.extensionRequests.get(key) ?? []), request]);
      runtime.session.downloadURL(start, headers && !method ? { headers } : {});
    });
  }

  /** Session.downloadURL can neither POST nor read an extension's own files: Corvus gets them, and the browser saves the copy like any download. */
  private async fetchForExtension(runtime: ProfileRuntime, extensionId: string, address: string, opts: DownloadRequest): Promise<{ url: string; name: string }> {
    const { pathname } = new URL(address);
    const name = path.posix.basename(pathname);
    if (address.startsWith("chrome-extension:")) {
      const root = runtime.session.extensions.getExtension(extensionId)?.path;
      const file = root && path.join(root, decodeURIComponent(pathname));
      if (!file || !file.startsWith(root + path.sep)) throw new DownloadError("Invalid URL.");
      const own = await fs.promises.readFile(file).catch(() => null);
      if (!own) throw new DownloadError("The file does not exist.");
      return { url: `data:application/octet-stream;base64,${own.toString("base64")}`, name };
    }
    const response = await runtime.session.fetch(address, {
      ...(opts.method ? { method: opts.method } : {}),
      ...(opts.headers ? { headers: opts.headers } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      credentials: "include",
    });
    if (!response.ok) throw new DownloadError(`The server answered ${response.status}.`);
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const part of response.body ?? []) {
      size += part.byteLength;
      if (size > MAX_COPY_BYTES) throw new DownloadError("The file is too large for a POST download.");
      parts.push(part);
    }
    const mime = /^[\w.+-]+\/[\w.+-]+/.exec(response.headers.get("content-type") ?? "")?.[0] ?? "application/octet-stream";
    return { url: `data:${mime};base64,${Buffer.concat(parts).toString("base64")}`, name: filenameFromDisposition(response.headers.get("content-disposition")) || name };
  }

  private takeExtensionRequest(profileId: string, url: string): ExtensionRequest | undefined {
    const key = `${profileId}|${url}`;
    const [first, ...rest] = this.extensionRequests.get(key) ?? [];
    if (rest.length > 0) this.extensionRequests.set(key, rest);
    else this.extensionRequests.delete(key);
    return first;
  }

  directory(): string {
    const chosen = this.ctx.settings.get().downloads.directory.trim();
    return chosen && path.isAbsolute(chosen) ? chosen : app.getPath("downloads");
  }

  list(runtime: ProfileRuntime): DownloadRecord[] {
    return this.records(this.entry(runtime));
  }

  summary(runtime: ProfileRuntime): DownloadsSummary {
    const entry = this.profiles.get(runtime.profile.id);
    const recent = entry ? this.records(entry).filter((d) => entry.sessionIds.has(d.id)) : [];
    const active = recent.filter(isActiveDownload);
    const total = active.reduce((sum, d) => sum + d.totalBytes, 0);
    const known = active.every((d) => downloadProgress(d) !== null);
    return {
      recent: recent.slice(0, BUBBLE_ITEMS),
      active: active.length,
      progress: active.length > 0 && known && total > 0 ? active.reduce((sum, d) => sum + d.receivedBytes, 0) / total : null,
      attention: recent.some((d) => d.state === "blocked"),
      finished: recent.filter((d) => d.state === "completed" && entry?.unseen.has(d.id)).length,
      queue: this.ctx.queue.summary(runtime),
    };
  }

  /** The person opened the bubble or the downloads page: drop the toolbar's "finished" check. */
  markSeen(runtime: ProfileRuntime): void {
    const entry = this.entry(runtime);
    if (entry.unseen.size === 0) return;
    entry.unseen.clear();
    this.notify(entry);
  }

  private entry(runtime: ProfileRuntime): ProfileDownloads {
    this.attach(runtime);
    return this.profiles.get(runtime.profile.id) as ProfileDownloads;
  }

  private onWillDownload(runtime: ProfileRuntime, event: Electron.Event, item: DownloadItem, wc: WebContents | undefined, ephemeral = false): void {
    const itemUrl = item.getURL();
    const tab = wc && !wc.isDestroyed() ? this.ctx.windows.byTabWebContents(wc) : undefined;
    // Whatever becomes of the file, a tab opened only for it does not stay behind, and a tab with a
    // page keeps showing that page's address. After this event: the download needs the tab until then.
    const tidyTab = (): void => {
      if (tab) setImmediate(() => tab.window.afterDownload(tab.tab.id));
    };
    // A tab opened from the download queue ("Open page"): its download belongs to the queue.
    if (tab && this.ctx.queue.claimDownload(runtime, tab.window, tab.tab.id, item)) return tidyTab();
    // Matched on the address the extension gave, before any redirect.
    const request = [...new Set([...item.getURLChain(), itemUrl])].reduce<ExtensionRequest | undefined>((found, u) => found ?? this.takeExtensionRequest(runtime.profile.id, u), undefined);
    const url = request?.copy ? request.url : itemUrl;
    const filename = (request?.copy ? request.copy.name : item.getFilename()) || "download";
    const withoutViewer = [url, ...item.getURLChain()].some((u) => this.withoutViewerUrls.delete(u));
    if (!request && maybeInterceptPdf(this.ctx, item, tab, withoutViewer || this.saveAsUrls.has(url))) return;
    tidyTab();
    const approvalKey = `${runtime.profile.id}|${url}`;
    const approval = this.approved.get(approvalKey);
    this.approved.delete(approvalKey);
    const approved = approval !== undefined;
    const agent = approval === null || (tab !== undefined && tab.window.downloadByAgent(tab.tab.id));
    const extensionId = request?.extensionId ?? approval ?? undefined;
    // An extension may name the file, inside the downloads folder.
    const suggested = request?.filename;
    const program = isExecutableFilename(filename) || (suggested !== undefined && isExecutableFilename(path.basename(suggested)));
    const window = tab?.window ?? this.ctx.windows.forProfile(runtime.profile.id)[0];

    // Programs an agent or an extension asked for wait until the person keeps them, whatever types they trust.
    // One whose address works only once downloads under a temporary name meanwhile: Keep could not get it again.
    if ((agent || request) && !approved && program && !request?.once) {
      event.preventDefault();
      const blockedId = crypto.randomUUID();
      this.commit(runtime, {
        id: blockedId,
        url,
        filename,
        savePath: "",
        mime: item.getMimeType(),
        totalBytes: item.getTotalBytes(),
        receivedBytes: 0,
        state: "blocked",
        startedAt: Date.now(),
        agent,
        ...(extensionId ? { extensionId } : {}),
        ...(ephemeral ? { ephemeral: true } : {}),
        canResume: false,
      });
      request?.resolve(blockedId);
      window?.sendCommand({ type: "open-downloads" });
      return;
    }

    const dir = this.directory();
    const saveAs = this.saveAsUrls.delete(url);
    const entry = this.entry(runtime);
    const ext = fileExtension(filename);
    // The site of the link as clicked, before redirects to a download server.
    const site = downloadSite(item.getURLChain()[0] ?? url);
    // A program the person downloads, unless they chose "Save as" for it or trust its type from that
    // site: it downloads in the background under a temporary name while they decide.
    const warn = program && !approved && (request ? request.once : !agent && !saveAs && !isTrusted(entry.choices.get(), ext, site));
    const where = this.ctx.settings.get().downloads;
    const retried = this.retried.delete(approvalKey);
    // Any other file the person downloads, when they opt in (Settings, Downloads): a dialog asks whether it goes to the downloads
    // folder or somewhere they choose, and it downloads under a temporary name meanwhile.
    const prompt = !warn && !agent && !request?.saveAs && !approved && !saveAs && !retried && !where.askWhereToSave && where.promptDestination && window !== undefined;
    let held: HeldDownload | undefined;
    const folder = suggested ? path.join(dir, path.dirname(suggested)) : dir;
    const base = suggested ? path.basename(suggested) : filename;
    const taken = (n: string): boolean => this.reserved.has(path.join(folder, n)) || fs.existsSync(path.join(folder, n));
    const askConflict = request?.conflictAction === "prompt" && taken(base);
    if (warn || prompt) {
      fs.mkdirSync(dir, { recursive: true });
      const temp = uniqueFilename(`Unconfirmed ${crypto.randomInt(100_000, 1_000_000)}.crdownload`, (n) => this.reserved.has(path.join(dir, n)) || fs.existsSync(path.join(dir, n)));
      held = { temp: path.join(dir, temp), folder, done: false, kept: false, ...(prompt ? { destination: { abort: new AbortController() } } : {}) };
      item.setSavePath(held.temp);
    } else if (saveAs || request?.saveAs === true || askConflict || this.ctx.settings.get().downloads.askWhereToSave) {
      item.setSaveDialogOptions({ defaultPath: path.join(dir, suggested ?? filename) });
    } else {
      fs.mkdirSync(folder, { recursive: true });
      const overwrite = request?.conflictAction === "overwrite";
      const name = uniqueFilename(base, (n) => (overwrite ? this.reserved.has(path.join(folder, n)) : taken(n)));
      item.setSavePath(path.join(folder, name));
    }

    const learns = !ephemeral && !request;
    const suggestion = keepSuggestion(entry.choices.get(), ext);
    const record: DownloadRecord = {
      id: crypto.randomUUID(),
      url,
      filename: held ? base : filename,
      savePath: held ? "" : item.getSavePath(),
      mime: item.getMimeType(),
      totalBytes: item.getTotalBytes(),
      receivedBytes: 0,
      state: held && !held.destination ? "blocked" : "progressing",
      startedAt: Date.now(),
      agent,
      ...(extensionId ? { extensionId } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
      canResume: false,
      ...(request?.once ? { once: true } : {}),
      // A private window learns nothing and keeps nothing: no "Always keep" there, nor for what an extension brings.
      ...(warn ? { warning: { ext: isExecutableFilename(base) ? fileExtension(base) : ext, site, ticked: learns && suggestion.ticked, scope: site ? suggestion.scope : "any", canRemember: learns } } : {}),
    };
    this.live.set(record.id, item);
    if (held) {
      this.hold(record.id, held);
      this.reserved.add(held.temp);
    } else if (record.savePath) {
      this.reserved.add(record.savePath);
    }
    this.commit(runtime, record);
    request?.resolve(record.id);
    if (held?.destination && window) void this.askDestination(runtime, window, record.id, base, site, held);
    else if (held) window?.sendCommand({ type: "open-downloads" });

    // While a held program waits it has no place of its own yet, and the list shows its own name.
    const snapshot = (): DownloadRecord => {
      const waiting = this.held.get(record.id);
      const savePath = waiting ? "" : item.getSavePath();
      const { warning, ...rest } = record;
      return {
        ...rest,
        ...(warning && waiting && !waiting.kept ? { warning } : {}),
        filename: savePath ? path.basename(savePath) : record.filename,
        savePath,
        totalBytes: item.getTotalBytes(),
        receivedBytes: item.getReceivedBytes(),
        canResume: item.canResume(),
      };
    };
    const listed = (): boolean => this.records(this.entry(runtime)).some((d) => d.id === record.id);
    item.on("updated", (_e, state) => {
      const waiting = this.held.get(record.id);
      // Discarded while it was still downloading.
      if (waiting && !listed()) return;
      const next = snapshot();
      if (next.savePath) this.reserved.add(next.savePath);
      const shown = waiting && !waiting.kept && !waiting.destination ? "blocked" : state === "interrupted" ? "interrupted" : item.isPaused() ? "paused" : "progressing";
      this.commit(runtime, { ...next, state: shown });
    });
    item.once("done", (_e, state) => {
      this.live.delete(record.id);
      const waiting = this.held.get(record.id);
      const next = snapshot();
      if (waiting) {
        this.reserved.delete(waiting.temp);
        if (!listed()) {
          // Discarded while it was still downloading.
          this.release(record.id);
          fs.rmSync(waiting.temp, { force: true });
          return;
        }
        if (state === "completed") {
          waiting.done = true;
          this.commit(runtime, { ...next, state: waiting.kept || waiting.destination ? "progressing" : "blocked", endedAt: Date.now(), canResume: false });
          if (waiting.kept) void this.finalize(runtime, record.id);
          return;
        }
        waiting.destination?.abort.abort();
        this.release(record.id);
        fs.rmSync(waiting.temp, { force: true });
        const { warning: _warning, ...failed } = next;
        this.commit(runtime, { ...failed, state, endedAt: Date.now(), canResume: false });
        return;
      }
      this.reserved.delete(next.savePath);
      if (state === "cancelled" && !next.savePath) {
        // The save dialog was cancelled: nothing was downloaded, so nothing to list.
        this.drop(runtime, record.id);
        return;
      }
      if (state === "completed") this.entry(runtime).unseen.add(record.id);
      this.commit(runtime, { ...next, state, endedAt: Date.now(), canResume: false });
      this.entry(runtime).file.flush();
    });
  }

  /**
   * Keep a download that waits for the person. For a program they downloaded, `always` also trusts
   * its type from now on (from its site or from any site); keeps are counted so later warnings
   * offer that already ticked. A private window remembers neither.
   */
  keep(runtime: ProfileRuntime, id: string, always: TrustScope | null = null): void {
    const record = this.list(runtime).find((d) => d.id === id);
    if (!record) throw new DownloadError("Unknown download");
    const { warning, ...rest } = record;
    if (!warning) return this.act(runtime, id, "keep");
    const waiting = this.held.get(id);
    if (record.state !== "blocked" || !waiting || waiting.kept) return;
    if (warning.canRemember) {
      const entry = this.entry(runtime);
      const kept = recordKeep(entry.choices.get(), warning.ext, warning.site);
      entry.choices.set(always ? trustType(kept, warning.ext, always === "site" ? warning.site : "", Date.now()) : kept);
    }
    waiting.kept = true;
    if (waiting.done) void this.finalize(runtime, id);
    else this.commit(runtime, { ...rest, state: "progressing" });
  }

  /**
   * Asks whether a file the person downloads goes to the downloads folder or somewhere they choose
   * (it downloads meanwhile). Cancel discards it; "Don't ask again" makes that answer the setting.
   */
  private async askDestination(runtime: ProfileRuntime, window: BrowserWindowCtl, id: string, filename: string, site: string, held: HeldDownload): Promise<void> {
    // Locked, nobody is there to answer, and the file name would show over the lock screen: it is discarded.
    const answer = runtime.locked
      ? { button: 0, checked: false, value: "" }
      : await this.ctx.dialogs.ask(
          {
            tone: "question",
            title: tr("Save the file"),
            message: filename,
            ...(site ? { detail: tr("From {site}", { site }) } : {}),
            buttons: [tr("Cancel"), tr("Choose where…"), tr("Downloads")],
            defaultId: 2,
            cancelId: 0,
            checkbox: { label: tr("Don't ask again"), checked: false },
            settingsHint: { text: tr("You can change this in Settings, Downloads."), section: "downloads" },
          },
          window,
          held.destination?.abort.signal,
        );
    // Cancelled from the downloads list, failed or discarded meanwhile.
    if (this.held.get(id) !== held) return;
    const choose = held.settled ?? (answer.button === 1 ? true : answer.button === 2 ? false : undefined);
    if (choose === undefined) {
      this.drop(runtime, id);
      this.discardHeld(id);
      return;
    }
    if (answer.checked && held.settled === undefined) {
      this.ctx.settings.update({ downloads: saveLocationSettings(choose ? "choose" : "downloads") });
      // The files still waiting for their own dialog get the same answer.
      for (const other of this.held.values()) {
        if (other === held || !other.destination || other.kept || other.settled !== undefined) continue;
        other.settled = choose;
        other.destination.abort.abort();
      }
    }
    held.kept = true;
    held.choose = choose;
    if (held.done) void this.finalize(runtime, id);
  }

  /** A program the person kept has finished: it takes its own name in the downloads folder (or where they choose). */
  private async finalize(runtime: ProfileRuntime, id: string): Promise<void> {
    const waiting = this.held.get(id);
    if (!waiting) return;
    const record = this.list(runtime).find((d) => d.id === id);
    this.release(id);
    // Removed from the list meanwhile: nothing kept.
    if (!record) {
      fs.rmSync(waiting.temp, { force: true });
      return;
    }
    const dir = waiting.folder;
    let target: string;
    if (waiting.choose ?? this.ctx.settings.get().downloads.askWhereToSave) {
      const result = await dialog.showSaveDialog({ defaultPath: path.join(dir, record.filename) });
      if (result.canceled || !result.filePath) {
        // Like a cancelled save dialog: nothing kept, nothing listed.
        fs.rmSync(waiting.temp, { force: true });
        this.drop(runtime, id);
        return;
      }
      target = result.filePath;
    } else {
      target = path.join(dir, uniqueFilename(record.filename, (n) => this.reserved.has(path.join(dir, n)) || fs.existsSync(path.join(dir, n))));
    }
    const { warning: _warning, ...rest } = record;
    // Taken until the file is there: another kept file of the same name finishing meanwhile, or a new
    // download, would otherwise pick this name too and one would overwrite the other.
    this.reserved.add(target);
    try {
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.rename(waiting.temp, target);
    } catch {
      try {
        // Another drive than the downloads folder (a place chosen in the save dialog).
        await fs.promises.copyFile(waiting.temp, target);
        await fs.promises.rm(waiting.temp, { force: true });
      } catch {
        // The temporary file went (or the disk is full): the download failed, Retry gets it again.
        await fs.promises.rm(waiting.temp, { force: true }).catch(() => undefined);
        this.commit(runtime, { ...rest, savePath: "", state: "interrupted", endedAt: Date.now() });
        return;
      }
    } finally {
      this.reserved.delete(target);
    }
    this.entry(runtime).unseen.add(id);
    this.commit(runtime, { ...rest, filename: path.basename(target), savePath: target, state: "completed", endedAt: record.endedAt ?? Date.now() });
    this.entry(runtime).file.flush();
  }

  /** "Discard" on a program the person downloaded: the download stops and its temporary file goes. */
  private discardHeld(id: string): void {
    const waiting = this.held.get(id);
    if (!waiting) return;
    waiting.destination?.abort.abort();
    if (waiting.done) {
      this.release(id);
      fs.rmSync(waiting.temp, { force: true });
    } else {
      this.live.get(id)?.cancel();
    }
  }

  /** File types the person trusts in this profile, newest first. */
  trustedTypes(runtime: ProfileRuntime): TrustedType[] {
    return this.entry(runtime).choices.get().trusted;
  }

  /** Settings: trust a type (".jar") from a site ("example.com") or, with "", from any site. */
  addTrustedType(runtime: ProfileRuntime, ext: string, site: string): TrustedType[] {
    const type = cleanExtension(ext);
    if (!type) throw new DownloadError(tr("Corvus does not warn about .{ext} files.", { ext: ext.trim().replace(/^\*?\./, "") }));
    const from = cleanSite(site);
    if (from === null) throw new DownloadError(tr("That is not a site address."));
    const entry = this.entry(runtime);
    entry.choices.set(trustType(entry.choices.get(), type, from, Date.now()));
    return this.trustedTypes(runtime);
  }

  removeTrustedType(runtime: ProfileRuntime, ext: string, site: string): TrustedType[] {
    const entry = this.entry(runtime);
    entry.choices.set(untrustType(entry.choices.get(), ext, site));
    return this.trustedTypes(runtime);
  }

  /** Quitting: programs still waiting for Keep or Discard leave no temporary files behind. */
  dropHeld(): void {
    for (const [id, waiting] of this.held) {
      this.live.get(id)?.cancel();
      fs.rmSync(waiting.temp, { force: true });
    }
    this.held.clear();
    this.temps.set([]);
  }

  private hold(id: string, held: HeldDownload): void {
    this.held.set(id, held);
    this.temps.update((list) => [...list, held.temp]);
  }

  private release(id: string): void {
    const waiting = this.held.get(id);
    if (!waiting) return;
    this.held.delete(id);
    this.temps.update((list) => list.filter((t) => t !== waiting.temp));
  }

  /** The person cancelled where to save it: it leaves the list, and an extension that asked for it hears "cancelled" first. */
  private drop(runtime: ProfileRuntime, id: string): void {
    const record = this.list(runtime).find((d) => d.id === id);
    if (record?.extensionId) this.commit(runtime, { ...record, state: "cancelled", endedAt: Date.now() });
    this.mutate(runtime, (list) => removeDownload(list, id));
  }

  private commit(runtime: ProfileRuntime, record: DownloadRecord): void {
    this.entry(runtime).sessionIds.add(record.id);
    this.mutate(runtime, (list) => upsertDownload(list, record));
  }

  private mutate(runtime: ProfileRuntime, fn: (list: DownloadRecord[]) => DownloadRecord[]): void {
    const entry = this.entry(runtime);
    const before = this.records(entry);
    const after = fn(before);
    entry.file.set(after.filter((d) => !d.ephemeral));
    entry.ephemeral = after.filter((d) => d.ephemeral);
    for (const l of this.listeners) l(runtime.profile.id, before, after);
    this.notify(entry);
  }

  /** Re-render toolbars right away; refresh corvus://downloads pages at most a few times a second. */
  private notify(entry: ProfileDownloads): void {
    const windows = this.ctx.windows.forProfile(entry.runtime.profile.id);
    for (const w of windows) w.pushState();
    if (entry.notifyTimer) return;
    entry.notifyTimer = setTimeout(() => {
      entry.notifyTimer = null;
      for (const w of this.ctx.windows.forProfile(entry.runtime.profile.id)) w.notifyInternalPages({ type: "downloads-changed" }, ["downloads"]);
    }, 250);
  }

  act(runtime: ProfileRuntime, id: string, action: DownloadAction): void {
    const record = this.list(runtime).find((d) => d.id === id);
    if (!record) throw new DownloadError("Unknown download");
    const item = this.live.get(id);
    switch (action) {
      case "pause":
        item?.pause();
        break;
      case "resume":
        if (item?.canResume()) item.resume();
        else if (!item && !record.once) this.retry(runtime, record);
        break;
      case "cancel":
        item?.cancel();
        break;
      case "open":
        if (record.state === "completed" && record.savePath) void shell.openPath(record.savePath);
        break;
      case "show":
        if (record.savePath) shell.showItemInFolder(record.savePath);
        break;
      case "remove":
        item?.cancel();
        this.mutate(runtime, (list) => removeDownload(list, id));
        this.discardHeld(id);
        break;
      case "discard":
        if (record.state !== "blocked") break;
        this.mutate(runtime, (list) => removeDownload(list, id));
        this.discardHeld(id);
        break;
      case "keep":
        if (record.state !== "blocked") break;
        if (record.warning) {
          this.keep(runtime, id);
          break;
        }
        this.mutate(runtime, (list) => removeDownload(list, id));
        this.approved.set(`${runtime.profile.id}|${record.url}`, record.extensionId ?? null);
        runtime.session.downloadURL(record.url);
        break;
      case "retry":
        if (!item && !record.once && (record.state === "cancelled" || record.state === "interrupted")) this.retry(runtime, record);
        break;
    }
  }

  private retry(runtime: ProfileRuntime, record: DownloadRecord): void {
    this.mutate(runtime, (list) => removeDownload(list, record.id));
    this.retried.add(`${runtime.profile.id}|${record.url}`);
    runtime.session.downloadURL(record.url);
  }

  clear(runtime: ProfileRuntime): void {
    this.mutate(runtime, clearFinished);
  }

  flush(): void {
    for (const entry of this.profiles.values()) entry.file.flush();
  }
}
