/** Download list model, file naming and executable detection. Pure and unit tested. */

import { fileExtension, isDangerousExtension, type TrustScope } from "./download-trust";

export type DownloadState = "progressing" | "paused" | "completed" | "cancelled" | "interrupted" | "blocked";

export interface DownloadRecord {
  id: string;
  url: string;
  filename: string;
  /** Empty until the save location is known (e.g. while the save dialog is open). */
  savePath: string;
  mime: string;
  totalBytes: number;
  receivedBytes: number;
  state: DownloadState;
  startedAt: number;
  endedAt?: number;
  /** Started from a tab driven by an AI agent. */
  agent: boolean;
  /** Started by an extension (chrome.downloads.download). */
  extensionId?: string;
  /** From a private window: listed while it is open, never saved. */
  ephemeral?: boolean;
  canResume: boolean;
  /** It cannot be asked for again (an extension's blob:, POST or own headers): no Retry. */
  once?: boolean;
  /** A program the person downloaded (state "blocked"): it waits under a temporary name for Keep or Discard. */
  warning?: DownloadWarning;
}

export interface DownloadWarning {
  ext: string;
  /** Where it comes from ("" when the address has no site). */
  site: string;
  /** "Always keep" starts ticked: the person kept this type before (see keepSuggestion). */
  ticked: boolean;
  scope: TrustScope;
  /** Offer "Always keep" (not in private windows, which keep nothing). */
  canRemember: boolean;
}

export const DOWNLOAD_ACTIONS = ["pause", "resume", "cancel", "open", "show", "remove", "keep", "discard", "retry"] as const;
export type DownloadAction = (typeof DOWNLOAD_ACTIONS)[number];

export function isDownloadAction(value: unknown): value is DownloadAction {
  return typeof value === "string" && (DOWNLOAD_ACTIONS as readonly string[]).includes(value);
}

/** Files that run code when opened: agents never get them without the person, and the person is warned. */
export function isExecutableFilename(name: string): boolean {
  return isDangerousExtension(fileExtension(name));
}

/** "report.pdf" -> "report (1).pdf" -> "report (2).pdf"... until `taken` says it is free. */
export function uniqueFilename(name: string, taken: (candidate: string) => boolean): string {
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim() || "download";
  if (!taken(clean)) return clean;
  const dot = clean.lastIndexOf(".");
  const hasExt = dot > 0 && dot < clean.length - 1;
  const stem = hasExt ? clean.slice(0, dot) : clean;
  const ext = hasExt ? clean.slice(dot) : "";
  for (let i = 1; i < 10_000; i++) {
    const candidate = `${stem} (${i})${ext}`;
    if (!taken(candidate)) return candidate;
  }
  return `${stem} (${Date.now()})${ext}`;
}

export function isActiveDownload(record: DownloadRecord): boolean {
  return record.state === "progressing" || record.state === "paused";
}

/** Insert or replace by id, newest first, capped. */
export function upsertDownload(list: DownloadRecord[], record: DownloadRecord, cap = 200): DownloadRecord[] {
  const index = list.findIndex((d) => d.id === record.id);
  if (index >= 0) {
    const next = [...list];
    next[index] = record;
    return next;
  }
  const next = [record, ...list];
  if (next.length <= cap) return next;
  // Drop the oldest finished entries first; live downloads always stay listed.
  const out: DownloadRecord[] = [];
  let excess = next.length - cap;
  for (let i = next.length - 1; i >= 0; i--) {
    const d = next[i] as DownloadRecord;
    if (excess > 0 && !isActiveDownload(d) && d.state !== "blocked") {
      excess--;
      continue;
    }
    out.unshift(d);
  }
  return out;
}

export function removeDownload(list: DownloadRecord[], id: string): DownloadRecord[] {
  return list.filter((d) => d.id !== id);
}

/** "Clear all": keep only downloads that are still running or waiting for a decision. */
export function clearFinished(list: DownloadRecord[]): DownloadRecord[] {
  return list.filter((d) => isActiveDownload(d) || d.state === "blocked");
}

const STATES: readonly DownloadState[] = ["progressing", "paused", "completed", "cancelled", "interrupted", "blocked"];

/** Load the stored list. Downloads cut short by a quit or crash become "interrupted". */
export function reviveDownloads(raw: unknown): DownloadRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: DownloadRecord[] = [];
  for (const d of raw) {
    if (typeof d !== "object" || d === null) continue;
    const r = d as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.url !== "string" || typeof r.filename !== "string") continue;
    const state = STATES.includes(r.state as DownloadState) ? (r.state as DownloadState) : "interrupted";
    if (state === "blocked") continue;
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    out.push({
      id: r.id,
      url: r.url,
      filename: r.filename,
      savePath: typeof r.savePath === "string" ? r.savePath : "",
      mime: typeof r.mime === "string" ? r.mime : "",
      totalBytes: num(r.totalBytes),
      receivedBytes: num(r.receivedBytes),
      state: state === "progressing" || state === "paused" ? "interrupted" : state,
      startedAt: num(r.startedAt),
      ...(typeof r.endedAt === "number" ? { endedAt: r.endedAt } : {}),
      agent: r.agent === true,
      canResume: false,
      ...(r.once === true ? { once: true } : {}),
    });
  }
  return out;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function downloadProgress(record: DownloadRecord): number | null {
  if (record.totalBytes <= 0) return null;
  return Math.max(0, Math.min(1, record.receivedBytes / record.totalBytes));
}

export function downloadStatus(record: DownloadRecord): string {
  const size = formatBytes(record.totalBytes);
  const received = formatBytes(record.receivedBytes);
  switch (record.state) {
    case "progressing":
      return record.totalBytes > 0 ? `${received} of ${size}` : `${received} downloaded`;
    case "paused":
      return record.totalBytes > 0 ? `Paused · ${received} of ${size}` : `Paused · ${received}`;
    case "completed":
      return size || "Done";
    case "cancelled":
      return "Cancelled";
    case "interrupted":
      return "Failed";
    case "blocked":
      if (record.warning) return `.${record.warning.ext} files can harm your computer`;
      return record.extensionId ? "Blocked: an extension tried to download a program" : "Blocked: an AI agent tried to download a program";
  }
}

/** Actions offered for a download, in display order. */
export function downloadActions(record: DownloadRecord): DownloadAction[] {
  switch (record.state) {
    case "progressing":
      return ["pause", "cancel"];
    case "paused":
      return ["resume", "cancel"];
    case "completed":
      return ["open", "show", "remove"];
    case "cancelled":
    case "interrupted":
      return record.once ? ["remove"] : ["retry", "remove"];
    case "blocked":
      return ["keep", "discard"];
  }
}

/** The temporary name a held download has until it is kept: the only files the startup sweep removes. */
const HELD_TEMP_NAME = /^Unconfirmed \d{6}\.crdownload$/;

/** Held downloads' temporary files read back from disk: absolute paths to a file named like one, nothing else. */
export function reviveHeldTempPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is string => typeof p === "string" && /^([a-z]:[\\/]|\/)/i.test(p) && HELD_TEMP_NAME.test(p.split(/[\\/]/).pop() ?? ""));
}

/**
 * A file name an extension suggests (chrome.downloads.download): a relative path inside the
 * downloads folder ("reports/a.pdf"), or null when it is absolute, climbs out or is empty.
 */
export function safeDownloadPath(name: string): string | null {
  const parts = name.replace(/\\/g, "/").split("/").filter((p) => p !== "" && p !== ".");
  if (/^([a-z]:|\/)/i.test(name) || parts.length === 0 || parts.some((p) => p === ".." || /[<>:"|?*\u0000-\u001f]/.test(p))) return null;
  return parts.join("/");
}

/**
 * The address an extension may download, normalized as the browser reports it back, or null: the
 * web, data:, its own files, and blob: or filesystem: addresses of its own pages or of web pages.
 */
export function extensionDownloadUrl(raw: string, extensionId: string): string | null {
  const own = `chrome-extension://${extensionId}`;
  try {
    const url = new URL(raw);
    if (/^(https?|ftp|data):$/.test(url.protocol)) return url.href;
    if (url.protocol === "chrome-extension:") return url.href.startsWith(`${own}/`) ? url.href : null;
    if (url.protocol !== "blob:" && url.protocol !== "filesystem:") return null;
    const inner = url.href.slice(url.protocol.length);
    return /^(https?:\/\/|null\/)/.test(inner) || inner.startsWith(`${own}/`) ? url.href : null;
  } catch {
    return null;
  }
}

/** Where a file the person downloads goes: ask each time (downloads folder or a place they choose), always the downloads folder, or always the save dialog. */
export type SaveLocationMode = "ask" | "downloads" | "choose";

export const SAVE_LOCATION_MODES: readonly SaveLocationMode[] = ["ask", "downloads", "choose"];

export function saveLocationMode(s: { askWhereToSave: boolean; promptDestination: boolean }): SaveLocationMode {
  return s.askWhereToSave ? "choose" : s.promptDestination ? "ask" : "downloads";
}

export function saveLocationSettings(mode: SaveLocationMode): { askWhereToSave: boolean; promptDestination: boolean } {
  return { askWhereToSave: mode === "choose", promptDestination: mode === "ask" };
}
