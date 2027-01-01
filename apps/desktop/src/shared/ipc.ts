/**
 * Typed IPC contracts between the main process and the two trusted renderers:
 *   - the browser chrome UI (tab strip, toolbar)   -> window.corvus
 *   - internal pages served from corvus://         -> window.corvusInternal
 * Each side uses a single RPC channel; the main process validates the sender and the method.
 * Web content never gets either API.
 */
import type { HistoryFilter } from "./history-ops";
import type { ImportKind, ImportResult, ImportScan, PasswordImportSummary } from "./browser-import";
import type { LiveHistoryPatch, LiveHistoryView } from "./live-history";
import type { AccessLevel, Bookmark, DeviceInfo, GroupColor, GroupId, LocalModelApi, PhoneServerAddress, Profile, SearchCategory, SearchEvent, SearchTurn, Tab, TabGroup, TabId } from "@corvus/shared";
import type { AdblockBarState, AdblockOptions, AdblockView } from "./adblock";
import type { TranslateBarState } from "./translate";
import type { Container, TabContainer } from "./containers";
import type { ConnectionChoice, ConnectionsConfig, ProxyKind, SiteRule } from "./connections";
import type { TelegramConnectResult, TelegramStatus } from "./phone-share";
import type { AnnotationLibraryRpc } from "./annotations-ipc";
import type { AgentRunsInternalEvent, AgentRunsInternalRpc } from "./agent-run-ipc";
import type { AssistChromeCommand, AssistChromeRpc, AssistWindowExtras } from "./assist-ipc";
import type { CommandBarChromeRpc, CommandBarWindowExtras } from "./command-bar-ipc";
import type { FlowChromeRpc, FlowInternalEvent, FlowInternalRpc } from "./flow-ipc";
import type { AutofillBarState, AutofillChromeRpc, CredentialsRpc } from "./credentials-ipc";
import type { KeePassRpc } from "./keepass-ipc";
import type { ExtensionSuggestion } from "./extension-suggestions";
import type { SyncConflictView } from "./sync-conflicts";
import type { BrowserChromeCommand, BrowserChromeRpc, BrowserInternalEvent, BrowserInternalRpc, BrowserWindowExtras } from "./browser-ipc";
import type { HistoryRecord } from "./history-ops";
import type { RemoteDeviceTabs } from "./open-tabs";
import type { NewTabInternalEvent, NewTabRpc } from "./newtab-ipc";
import type { ReaderChromeRpc, ReadingLibraryRpc } from "./reader-ipc";
import type { ScheduleInternalEvent, ScheduleInternalRpc } from "./schedule-ipc";
import type { SiteProfileInternalEvent, SiteProfileInternalRpc } from "./site-profile-ipc";
import type { SiteSearch } from "./site-search";
import type { SemanticSearchChromeRpc, SemanticSearchInternalRpc } from "./semantic-search-ipc";
import type { PdfRpc } from "./pdf-ipc";
import type { Suggestion } from "./suggest";
import type { SecretKey, SettingsPatch, SettingsView, TabLayout, UpdateChannel } from "./settings";
import type { SplitState } from "./split";
import type { GroupPatch } from "./tab-strip";
import type { WatchBarState, WatchChromeRpc, WatchInternalEvent, WatchInternalRpc } from "./watch-ipc";
import type { LockScreenView, NewProfileLock, ProfileLockChromeRpc, ProfileLockInternalRpc } from "./profile-lock";
import type { WorkspaceChromeRpc } from "./workspace-ipc";
import type { WebScopeInternalEvent, WebScopeRpc } from "./webscope-ipc";
import type { UserNote } from "./user-memory";

export const CHROME_RPC = "corvus:chrome-rpc";
export const CHROME_EVENT = "corvus:chrome-event";
export const INTERNAL_RPC = "corvus:internal-rpc";
export const INTERNAL_EVENT = "corvus:internal-event";

export interface TabView extends Tab {
  canGoBack: boolean;
  canGoForward: boolean;
  webContentsId: number;
  crashed: boolean;
  audible: boolean;
  /** Asleep to save memory; it wakes up where it was when shown. */
  sleeping?: boolean;
  /** Memory of the page's renderer process, in KB (shared by the tabs of one site). */
  memoryKB?: number;
  /** One of the panes of the window's split (shown together when any of them is active). */
  inSplit?: boolean;
  /** The container it runs in (its own cookies and site data). */
  container?: TabContainer;
  /** Its site's certificate is not valid ("ERR_CERT_…"): the error page, or a page let through anyway. */
  certError?: string;
  /** An AI agent asked the person to do something in it (request_user_action) and waits for the answer. */
  needsYou?: boolean;
  /** Selected together with other tabs (Ctrl+click, Shift+click): the tab menu, Ctrl+W and dragging apply to all of them. */
  selected?: boolean;
}

export interface WindowState extends BrowserWindowExtras, AssistWindowExtras, CommandBarWindowExtras {
  windowId: string;
  platform: string;
  profile: Profile;
  profiles: Profile[];
  partition: string;
  /** A private window: nothing of it is kept once it closes. */
  privateWindow: boolean;
  /** Dictation is set up: the Command Bar shows its microphone button. */
  dictationReady: boolean;
  /** Maximized or full screen: the tabs reach the top edge of the screen. */
  maximized: boolean;
  /** The proxy the active tab goes through, when it goes through one. */
  connection: ConnectionBadge | null;
  tabs: TabView[];
  groups: TabGroup[];
  /** Groups an agent run is working in right now (their chip shows it). */
  agentGroups: GroupId[];
  activeTabId: TabId | null;
  activeBookmarked: boolean;
  bookmarksBar: Bookmark[];
  /** Goes up when a bookmark may show another site icon: the UI asks Corvus's icon cache again. */
  faviconRevision: number;
  showBookmarksBar: boolean;
  showHomeButton: boolean;
  dark: boolean;
  mcpRunning: boolean;
  adblock: AdblockBarState;
  tabLayout: TabLayout;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  watches: WatchBarState;
  /** The active tab is an article worth a reader view. */
  readerable: boolean;
  /** Reader mode is on for the active tab. */
  readerActive: boolean;
  /** The active tab's translate button (offered, translating, translated), or null when hidden. */
  translate: TranslateBarState | null;
  /** Autofill availability and pending-save state for the active tab. */
  autofill: AutofillBarState;
  /** Two tabs tiled side by side, or null when the window shows a single tab. */
  split: SplitState | null;
  /** The profile is locked: the window shows only this form (and the state carries nothing of its pages). */
  lock?: LockScreenView;
}

export type ChromeCommand =
  /**
   * `newTab`: the new tab page that was just shown, whose address starts empty (its state may arrive
   * later). Without it and without `selectAll`, the address bar goes on where it was. `request` goes
   * back with ui.omniboxReady.
   */
  | { type: "focus-omnibox"; selectAll: boolean; newTab?: TabId; request?: number }
  | { type: "close-overlays" }
  /** `listen`: start dictating into it at once (the voice command shortcut). */
  | { type: "open-command-palette"; listen?: boolean }
  | { type: "edit-group"; groupId: GroupId }
  | { type: "open-workspaces" }
  | BrowserChromeCommand
  | AssistChromeCommand
  | { type: "extensions-changed" }
  /** An extension's _execute_action shortcut: open its toolbar button (popup or onClicked). */
  | { type: "activate-extension"; extensionId: string };

export interface ChromeRpc extends BrowserChromeRpc, AssistChromeRpc, WorkspaceChromeRpc, WatchChromeRpc, ReaderChromeRpc, CommandBarChromeRpc, AutofillChromeRpc, SemanticSearchChromeRpc, FlowChromeRpc, ProfileLockChromeRpc {
  "ui.setTabLayout"(layout: TabLayout): void;
  "ui.setSidebarWidth"(width: number): void;
  "ui.setSidebarCollapsed"(collapsed: boolean): void;
  "state.get"(): WindowState;
  "ui.setChromeHeight"(height: number): void;
  "ui.setOverlay"(open: boolean): void;
  "ui.appMenu"(x: number, y: number): void;
  "ui.profileMenu"(x: number, y: number): void;
  /** The connection chip's menu: how the active tab's profile or container connects. */
  "ui.connectionMenu"(x: number, y: number): void;
  "ui.tabMenu"(tabId: TabId, x: number, y: number): void;
  "ui.groupMenu"(groupId: GroupId, x: number, y: number): void;
  "ui.bookmarkFolderMenu"(folderId: string, x: number, y: number): void;
  /**
   * The person answered the window's dialog (WindowState.dialog); `values`: what its fields hold;
   * `choice`: the ready answer picked instead of a button.
   */
  "dialog.answer"(id: string, button: number, checked: boolean, value: string, values?: string[], choice?: number): void;
  "dialog.copy"(id: string, block: number): void;
  /** Folds the open question (DialogSpec.foldable) into its bar, or opens it again; it stays unanswered. */
  "dialog.fold"(id: string, folded: boolean): void;
  /** The open foldable question needs the keyboard, or held it and is gone: the page gets it back. */
  "dialog.keyboard"(id: string, wanted: boolean): void;
  /**
   * The bar's bookmarks from index `from` on, which do not fit in the bar. `icons`: each one's icon
   * as the bar draws it (bookmark id to a 32px PNG data: URL, shown at 16px).
   */
  "ui.bookmarkOverflowMenu"(from: number, x: number, y: number, icons?: Record<string, string>): void;
  "ui.bookmarkMenu"(bookmarkId: string, x: number, y: number): void;
  "ui.focusContent"(): void;
  /** Another part of this window (its page, a side panel) holds the keyboard, not Corvus's UI and not another app. */
  "ui.keyboardElsewhere"(): boolean;
  /** The address bar has the caret, as focus-omnibox asked (null: it took it as Corvus's UI loaded): keys typed meanwhile follow. */
  "ui.omniboxReady"(request: number | null): void;
  "tabs.create"(opts?: { url?: string; groupId?: GroupId; background?: boolean }): TabId;
  "tabs.close"(tabId: TabId): void;
  "tabs.activate"(tabId: TabId): void;
  /**
   * A press or click on a tab in the strip: `toggle` (Ctrl, Cmd on macOS) adds or takes it out of the
   * selection, `range` (Shift) picks from the last clicked tab to it, `keep` keeps the selection when
   * it is already one of several selected (a drag may follow).
   */
  "tabs.select"(tabId: TabId, mods: { toggle?: boolean; range?: boolean; keep?: boolean }): void;
  /** A tab dropped in the strip at `toIndex`; a tab of another window dropped here moves to this one (with the tabs selected with it). */
  "tabs.move"(tabId: TabId, toIndex: number, groupId: GroupId | null): void;
  /**
   * A tab drag started: a preview of the new window it may open follows the pointer away from the strip.
   * `byHand`: with no system drag behind it (see renderer/chrome/strip-drag.ts).
   */
  "tabs.dragStart"(tabId: TabId, byHand: boolean): void;
  /** A tab drag ended; `accepted`: a strip or the new window's preview took the drop (the system's drop effect was not "none"). */
  "tabs.dragEnd"(tabId: TabId, accepted: boolean): void;
  "tabs.pin"(tabId: TabId, pinned: boolean): void;
  "tabs.navigate"(tabId: TabId, input: string): void;
  "tabs.openUrl"(url: string, disposition: "current" | "new-tab" | "background-tab"): void;
  "tabs.back"(tabId: TabId): void;
  "tabs.forward"(tabId: TabId): void;
  "tabs.reload"(tabId: TabId): void;
  /** Opens the home page in the tab, or in a new tab. */
  "tabs.home"(tabId: TabId, inNewTab: boolean): void;
  "tabs.stop"(tabId: TabId): void;
  "tabs.reopenClosed"(): void;
  "groups.create"(tabIds: TabId[]): GroupId | null;
  "groups.update"(groupId: GroupId, patch: GroupPatch): void;
  "groups.ungroup"(groupId: GroupId): void;
  "groups.close"(groupId: GroupId): void;
  /** A group dropped in the strip; a group of another window dropped here moves to this one whole. */
  "groups.move"(groupId: GroupId, toIndex: number): void;
  /** A group drag started (see tabs.dragStart). */
  "groups.dragStart"(groupId: GroupId, byHand: boolean): void;
  /** A group drag ended (see tabs.dragEnd). */
  "groups.dragEnd"(groupId: GroupId, accepted: boolean): void;
  "groups.newTab"(groupId: GroupId): void;
  /** `inline`: the address bar may fill in the best page (inline autocomplete), which then comes first. */
  "omnibox.suggest"(input: string, inline?: boolean): Suggestion[];
  "bookmarks.toggleActive"(): boolean;
  /** A page dropped on the bookmarks bar (the address bar's site chip, or a link), at `index`. */
  "bookmarks.addToBar"(url: string, title: string, index: number): boolean;
  /** A bookmark dragged along the bookmarks bar, or into one of its folders (as bookmarks.move of the bookmarks page). */
  "bookmarks.move"(id: string, parentId: string, index?: number): void;
  /** A folder middle-clicked on the bar: its bookmarks in background tabs (asks first when many); how many opened. */
  "bookmarks.openFolder"(folderId: string): number;
  /** The sites' icons from Corvus's cache (as corvus://favicon/ serves them), as data: URLs; null for none. */
  "bookmarks.siteIcons"(urls: string[]): Array<string | null>;
  "profiles.openWindow"(profileId: string): void;
  "extensions.toolbar"(): ToolbarExtension[];
  "extensions.setPinned"(id: string, pinned: boolean): void;
  "extensions.menu"(id: string, x: number, y: number): void;
  "adblock.setEnabled"(enabled: boolean): void;
  "adblock.pauseSite"(paused: boolean): void;
  /** The shield on YouTube while ads are being skipped: remove them again. */
  "adblock.youtubeBlockAgain"(): void;
  /** The shield's "Forget this site when I close it", for the active tab's site. */
  "adblock.forgetOnClose"(forget: boolean): void;
  /** The shield's "Allow cookie banner on this site": leave the active tab's site's banner to you. */
  "adblock.allowCookieBanner"(allowed: boolean): void;
  /** "Hide an element" from the shield: the picker runs in the active tab's page. */
  "adblock.pickElement"(): void;
  /** The address bar's translate button: translate the page, or show its original again. */
  "translate.toggle"(): void;
  "split.with"(tabId: TabId): void;
  "split.focus"(tabId: TabId): void;
  "split.exit"(): void;
}

export interface ExtensionError {
  message: string;
  source: string;
  at: number;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  source: "webstore" | "unpacked";
  path: string;
  iconUrl: string;
  enabled: boolean;
  pinned: boolean;
  hasAction: boolean;
  manifestVersion: number;
  permissions: string[];
  hostPermissions: string[];
  /** Chrome-style permission warnings. */
  warnings: string[];
  /** Declared API permissions Corvus does not implement. */
  unsupported: string[];
  optionsUrl: string | null;
  homepageUrl: string | null;
  storeUrl: string | null;
  errors: ExtensionError[];
}

/** An extension as shown in the toolbar and the extensions (puzzle) menu. */
export interface ToolbarExtension {
  id: string;
  name: string;
  iconUrl: string;
  pinned: boolean;
  hasAction: boolean;
  hasOptions: boolean;
}

export interface McpStatus {
  available: boolean;
  enabled: boolean;
  running: boolean;
  port: number | null;
  url: string | null;
  token: string;
  command: string | null;
  error: string | null;
  /** Effective access level agents run at (folds in the legacy allowEvaluate switch). */
  accessLevel: AccessLevel;
  /** Bind interface: "127.0.0.1" (loopback) or "0.0.0.0" (all interfaces / remote). */
  host: string;
  /** True when bound to all interfaces, i.e. reachable by remote MCP clients. */
  remote: boolean;
  /** First non-internal IPv4 of this machine, for the remote connect hint; null if none/loopback. */
  lanAddress: string | null;
}

export type McpActivityOutcome = "ok" | "error" | "rate-limited";

/** One MCP tool call in the activity log: never its arguments, what was typed or page content. */
export interface McpActivityEntry {
  at: number;
  client: string;
  tool: string;
  /** Host of the page the call was about ("" for calls about no page). */
  host: string;
  outcome: McpActivityOutcome;
  durationMs: number;
  /** The tool's own error message, clipped (errors and rate-limited calls). */
  error?: string;
  /** The call went on past this certificate error of the site (full access only). */
  certificateError?: string;
}

export interface McpToolSummary {
  tool: string;
  calls: number;
  errors: number;
  /** Calls refused by the rate limit. */
  rateLimited: number;
  avgMs: number;
}

export interface McpActivityQuery {
  limit?: number;
  /** Skips this many of the newest matching calls (the pages after the first). */
  offset?: number;
  client?: string;
  /** Only calls that failed or hit the rate limit. */
  problemsOnly?: boolean;
}

export interface McpActivityView {
  /** False when Settings > AI agents > Activity log is off (nothing new is recorded). */
  enabled: boolean;
  entries: McpActivityEntry[];
  /** How many calls match the query in all (entries is one page of them). */
  total: number;
  clients: string[];
  /** Per tool over the last 24 hours. */
  summary: McpToolSummary[];
}

/** Lifecycle of an electron-updater check/download. */
export type UpdatePhase = "idle" | "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";

export interface UpdateStatus {
  /** electron-updater can run here (a packaged install). False when running from source. */
  supported: boolean;
  /** Why updates are unavailable, when they are. */
  reason: string | null;
  phase: UpdatePhase;
  currentVersion: string;
  channel: UpdateChannel;
  /** Effective feed URL in use (configured value or the baked default). */
  feedUrl: string;
  /** Version offered by the feed, when an update is available or downloaded. */
  newVersion: string | null;
  /** Download progress 0–100 while downloading, else null. */
  percent: number | null;
  releaseNotes: string | null;
  /** Last check time (epoch ms), null if never checked this session. */
  checkedAt: number | null;
  error: string | null;
  /** The Windows portable build: updates replace its own file. */
  portable?: boolean;
}

/** Where a profile's sync chain lives: the server built into Corvus on this computer, or one the person runs. */
export type SyncMode = "local" | "custom";

/** The sync server built into Corvus, as Settings > Sync shows it ("This computer"). */
export interface LocalServerView {
  running: boolean;
  port: number | null;
  /** Why it is not running, if it failed. */
  error: string | null;
  /** The addresses other devices reach it at (this computer's network and Tailscale addresses). */
  addresses: PhoneServerAddress[];
  /** The last other device that reached it since Corvus started (its network address). */
  lastClient: { address: string; at: number } | null;
  /** After the chain moved away: it keeps answering until then, for devices to follow. */
  retiringUntil: number | null;
}

export interface SyncStatus {
  available: boolean;
  enabled: boolean;
  mode: SyncMode;
  /** The last own server address entered (prefills "Your own server"). */
  customServerUrl: string;
  /** The built-in server, while it runs or is meant to (null otherwise). */
  localServer: LocalServerView | null;
  /** process.platform, for platform-specific help (the Windows network prompt). */
  platform: string;
  /** A note about the last move of the chain (e.g. devices that must be paired again). */
  notice: string | null;
  serverUrl: string;
  deviceName: string;
  chainId: string | null;
  lastSyncAt: number | null;
  error: string | null;
  /** This device's id on the chain (null until sync has started on this profile). */
  deviceId: string | null;
  syncing: boolean;
  intervalMinutes: number;
  /** Opt-in: also sync machine-specific service URLs (SearXNG). */
  syncServiceUrls: boolean;
  /** Sync saved workflows (per device, default on). */
  syncWorkflows: boolean;
  /** Sync what Corvus learned about sites (per device, default on). */
  syncSiteMemory: boolean;
  /** Sync what was run from the Command Bar (per device, default on). */
  syncCommandHistory: boolean;
  /** Sync Assist conversations (per device, default on). */
  syncAssistHistory: boolean;
  /** This device's changes a newer change from another device replaced (Settings > Sync). */
  conflicts: number;
}

export const SYNC_INTERVALS_MINUTES = [1, 5, 15, 30, 60] as const;

export interface SyncDeviceView extends DeviceInfo {
  current: boolean;
}

/** Where "Pair a phone" points the phone: the sync server address in the pairing code. */
export interface PairingAddress {
  /** The sync server address in the code. */
  serverUrl: string;
  /** This profile's own sync server setting (unchanged; differs from serverUrl when lanOnly). */
  desktopServerUrl: string;
  /**
   * The setting is a loopback address (the server runs on this computer), so the code carries this
   * computer's network address instead: the phone must be on the same network (or Tailscale).
   */
  lanOnly: boolean;
  /**
   * lanOnly: whether the sync server answered at serverUrl, checked from this computer. Otherwise
   * whether a phone can likely reach the address at all (not localhost or a bare Docker name).
   */
  reachable: boolean;
  /** The address of this computer in the code (lanOnly only). */
  address: PhoneServerAddress | null;
  /** This computer's other addresses the code can carry instead (lanOnly only). */
  alternatives: PhoneServerAddress[];
}

/** "Pair a phone": the pairing code as text and as a QR code (it holds the recovery phrase). */
export interface PairingCodeView extends PairingAddress {
  code: string;
  qrSvg: string;
}

/** Where to sync: this computer, or a sync server the person runs (its address). */
export type SyncTarget = { mode: "local" } | { mode: "custom"; serverUrl: string };

export interface SyncEnableOptions {
  /** Default: "custom" when serverUrl is given (older callers), else "local". A pairing code as the phrase joins its server. */
  mode?: SyncMode;
  serverUrl?: string;
  /** A 24-word recovery phrase, or a pairing code from another computer. */
  phrase: string;
  deviceName: string;
}

/** "Check" next to an own server's address. */
export interface ServerCheck {
  ok: boolean;
  /** The address as it will be used. */
  serverUrl: string | null;
  message: string;
}

/** What may keep other devices from reaching this computer, as far as Corvus can tell without admin rights. */
export interface NetworkHelp {
  platform: string;
  /** Windows: the active network is set as Public (Windows then blocks devices on it); null when unknown. */
  publicNetwork: boolean | null;
  /** Windows: a firewall rule blocks Corvus from incoming connections; null when unknown. */
  firewallBlocks: boolean | null;
}

export interface SyncOptions {
  intervalMinutes?: number;
  syncServiceUrls?: boolean;
  syncWorkflows?: boolean;
  syncSiteMemory?: boolean;
  syncCommandHistory?: boolean;
  syncAssistHistory?: boolean;
}

export interface EngineInfo {
  available: boolean;
  provider: string;
  model: string;
  retriever: string;
  reason: string | null;
  /** General searches also stream an AI answer and result ratings (an AI provider is set up). */
  answers: boolean;
}

/** Result of probing the configured AI provider (Settings "Test connection"). */
export interface ConnectionTestResult {
  ok: boolean;
  /** Human-readable summary for the Settings UI. */
  detail: string;
  /** Local provider: models the server offers. */
  models?: string[];
  /** Local provider: whether the configured model is among them. */
  modelPresent?: boolean;
  /** Local provider: whether the model does native tool calls (agent mode). */
  supportsTools?: boolean;
}

/** A model server found running on this computer (Ollama, LM Studio, llama.cpp). */
export interface LocalServerInfo {
  name: string;
  api: LocalModelApi;
  baseUrl: string;
  models: string[];
}

/** A streamed search event, or the end-of-stream marker sent once the engine is done. */
export type SearchEventMessage = { searchId: string; event: SearchEvent } | { searchId: string; done: true };

export interface InternalRpc extends BrowserInternalRpc, WebScopeRpc, WatchInternalRpc, ScheduleInternalRpc, SiteProfileInternalRpc, AgentRunsInternalRpc, ReadingLibraryRpc, CredentialsRpc, KeePassRpc, PdfRpc, SemanticSearchInternalRpc, FlowInternalRpc, AnnotationLibraryRpc, NewTabRpc, ProfileLockInternalRpc {
  /** `context`: the earlier turns when the query follows up on them (the search is answered in their context). */
  "search.start"(query: string, opts: { depth?: "quick" | "deep"; category?: SearchCategory; context?: SearchTurn[] }): string;
  /** data: URLs of result-site favicons (null when unavailable), fetched cookie-less by the main process. */
  "search.favicons"(domains: string[]): Record<string, string | null>;
  "search.cancel"(searchId: string): void;
  "search.engineInfo"(): EngineInfo;
  "bookmarks.list"(): Bookmark[];
  "bookmarks.create"(node: { parentId: string; kind: Bookmark["kind"]; title: string; url?: string; index?: number }): Bookmark;
  "bookmarks.update"(id: string, patch: { title?: string; url?: string }): void;
  "bookmarks.move"(id: string, parentId: string, index?: number): void;
  "bookmarks.remove"(id: string): void;
  /** A page of the history, with the own icons of the browsers some of its pages come from (by mark, PNG data URLs). */
  "history.query"(query: string, offset: number, limit: number): { entries: HistoryRecord[]; total: number; sourceIcons: Record<string, string> };
  "history.remove"(ids: string[]): void;
  "history.clear"(): void;
  /** How many entries "Clear history" would remove with this filter. */
  "history.countMatching"(filter: HistoryFilter): number;
  /** Removes what the filter covers; returns how many entries went. */
  "history.removeMatching"(filter: HistoryFilter): number;
  "settings.get"(): SettingsView;
  "settings.update"(patch: SettingsPatch): SettingsView;
  "settings.setSecret"(key: SecretKey, value: string): SettingsView;
  /** Probe the configured AI provider (currently the local model server). */
  "settings.testConnection"(): ConnectionTestResult;
  /** Model servers running on this computer on their default ports. */
  "settings.discoverLocal"(): LocalServerInfo[];
  /** The configured local server's models, or null when it does not answer. */
  "settings.localModels"(): string[] | null;
  "mcp.status"(): McpStatus;
  "mcp.regenerateToken"(): McpStatus;
  "mcp.activity"(query?: McpActivityQuery): McpActivityView;
  "mcp.activityClear"(): void;
  /** Saves the log as CSV where the person picks; false when cancelled. */
  "mcp.activityExport"(): boolean;
  "update.status"(): UpdateStatus;
  "update.check"(): UpdateStatus;
  "update.download"(): UpdateStatus;
  "update.install"(): void;
  /** `locked`: the profiles that are locked now. */
  "profiles.list"(): { profiles: Profile[]; current: string; locked: string[] };
  "profiles.create"(name: string, lock?: NewProfileLock | null): Profile;
  "profiles.rename"(id: string, name: string): void;
  "profiles.remove"(id: string): void;
  /** Saves a profile as one password-protected file (asks where); false when cancelled. */
  "profiles.export"(id: string, password: string): boolean;
  /** Opens a profile file (asks which) with its password into a new profile; null when cancelled. */
  "profiles.import"(password: string): Profile | null;
  "profiles.openWindow"(id: string): void;
  "sync.status"(): SyncStatus;
  "sync.generatePhrase"(): string;
  "sync.enable"(opts: SyncEnableOptions): SyncStatus;
  "sync.checkServer"(serverUrl: string): ServerCheck;
  "sync.moveChain"(target: SyncTarget): SyncStatus;
  "sync.networkHelp"(): NetworkHelp;
  "sync.openNetworkSettings"(which: "network" | "firewall"): void;
  "sync.disable"(): SyncStatus;
  "sync.now"(): SyncStatus;
  "sync.setOptions"(opts: SyncOptions): SyncStatus;
  "sync.devices"(): SyncDeviceView[];
  "sync.removeDevice"(deviceId: string): SyncDeviceView[];
  "sync.renameDevice"(name: string): SyncDeviceView[];
  "sync.revealPhrase"(): string;
  /** "Pair a phone": the pairing code as text and QR (it holds the recovery phrase); `address` picks another of this computer's addresses. */
  "sync.pairingCode"(address?: string): PairingCodeView;
  "sync.wipe"(confirmation: string): SyncStatus;
  "sync.remoteTabs"(): RemoteDeviceTabs[];
  /** "Open all" on a device of "Tabs from other devices": its tabs in background tabs of this window. Returns how many opened. */
  "sync.openRemoteTabs"(deviceId: string): number;
  "sync.extensionSuggestions"(): ExtensionSuggestion[];
  "sync.installExtension"(id: string): ExtensionSuggestion[];
  "sync.dismissExtension"(id: string): ExtensionSuggestion[];
  "sync.conflicts"(): SyncConflictView[];
  /** Forget this profile's Command Bar history (synced devices forget it too). */
  "commands.clear"(): void;
  /** What the agent was told to remember about the person (this profile, this device). */
  "userMemory.list"(): UserNote[];
  "userMemory.add"(note: string): { notes: UserNote[]; error: string | null };
  "userMemory.remove"(id: string): UserNote[];
  "userMemory.clear"(): UserNote[];
  /** "mine" brings this device's version back; "theirs" keeps the one in use. */
  "sync.resolveConflict"(id: string, keep: "mine" | "theirs"): SyncConflictView[];
  "extensions.list"(): ExtensionInfo[];
  "extensions.loadUnpacked"(): ExtensionInfo | null;
  "extensions.remove"(id: string): void;
  "extensions.installFromStore"(idOrUrl: string): ExtensionInfo | null;
  "extensions.setEnabled"(id: string, enabled: boolean): void;
  "extensions.setPinned"(id: string, pinned: boolean): void;
  "extensions.openOptions"(id: string): void;
  "extensions.checkUpdates"(): { checked: number; updated: string[] };
  "extensions.clearErrors"(id: string): void;
  "adblock.get"(): AdblockView;
  "adblock.setEnabled"(enabled: boolean): AdblockView;
  "adblock.removeAllowed"(host: string): AdblockView;
  "adblock.removeForgetSite"(site: string): AdblockView;
  /** Answers this site's cookie banners automatically again. */
  "adblock.removeConsentAllowed"(site: string): AdblockView;
  /** "Send to your phone" through the person's own Telegram bot. */
  "phone.status"(): TelegramStatus;
  /** Saves a new bot token (when given) and links the private chat that sent /start to the bot. */
  "phone.connect"(token?: string): TelegramConnectResult;
  "phone.disconnect"(): TelegramStatus;
  /** Proxies and which one the profile, each container and each site rule use (passwords never leave main). */
  "connections.get"(): ConnectionsView;
  "connections.saveProxy"(input: ProxyInputView, id?: string): ConnectionsView;
  "connections.removeProxy"(id: string): ConnectionsView;
  "connections.setProfile"(choice: ConnectionChoice): ConnectionsView;
  "connections.setContainer"(containerId: string, choice: ConnectionChoice | null): ConnectionsView;
  "connections.setRules"(rules: SiteRule[]): ConnectionsView;
  "connections.setWebrtc"(on: boolean): ConnectionsView;
  /** The address sites see from the profile (or a container), from Cloudflare's trace page. */
  "connections.check"(containerId?: string): ConnectionCheck;
  /** Tries one proxy on its own. */
  "connections.test"(proxyId: string): ConnectionCheck;
  "containers.list"(): Container[];
  "containers.add"(name: string, color: GroupColor): Container[];
  "containers.update"(id: string, patch: { name?: string; color?: GroupColor }): Container[];
  /** Removes a container: its tabs close and its cookies and site data are deleted. */
  "containers.remove"(id: string): Container[];
  "adblock.update"(): AdblockView;
  "adblock.setOptions"(patch: Partial<AdblockOptions>): AdblockView;
  /** Replaces the profile's own filter list (one rule per line). */
  "adblock.setUserFilters"(text: string): AdblockView;
  "clipboard.write"(text: string): void;
  /** Reload the page that crashed in the calling tab (the recovery page calls this). */
  "crash.reload"(): void;
  /** The certificate error page: "Proceed to <host> (unsafe)" for the calling tab (refused when not allowed). */
  "certError.proceed"(): boolean;
  /** The certificate error page: "Back to safety". */
  "certError.back"(): void;
  /** "Try again" on the not-available page: loads the site again. */
  "netError.retry"(): void;
  /** Open the local crash-log folder in the OS file manager. Returns an error string or null. */
  "crashReports.openFolder"(): string | null;
  /** Opens the third-party licence notices shipped with the app; returns an error message or null. */
  "app.openThirdPartyNotices"(): string | null;
  /** Absolute path of the local crash-log folder (for display in settings). */
  "crashReports.logPath"(): string;
  /** First-run wizard: whether it has already been completed. */
  "onboarding.state"(): OnboardingState;
  /** First-run wizard: mark it finished (or skipped) so it never opens on startup again. */
  "onboarding.complete"(): OnboardingState;
  /** First-run wizard: pick a bookmarks export file (any browser's HTML, or Chrome/Edge JSON) and import it. */
  "onboarding.importBookmarks"(): BookmarkImportResult;
  /** Other browsers installed for this user, their profiles and what each holds. */
  "import.scan"(): ImportScan;
  /** Imports the chosen kinds of one browser profile into this Corvus profile. */
  "import.run"(sourceId: string, profileDir: string, kinds: ImportKind[]): ImportResult;
  /** Pick a password CSV the user exported from another browser and import the logins (deleted afterwards when `deleteAfter`). */
  "import.passwordCsv"(deleteAfter?: boolean): PasswordImportResult;
  /**
   * Opens a browser at its own password export and waits (a few minutes at most) for the CSV it saves
   * in Downloads, then imports it like a picked file.
   */
  "import.passwordExport"(sourceId: string, deleteAfter: boolean): PasswordExportResult;
  /** Stops waiting for a browser's export. */
  "import.passwordExportCancel"(): void;
  /** Applies the person's Update for undated differences of an earlier password import (by index, or all). */
  "import.passwordReview"(token: string, which: number[] | "all"): { updated: number };
  /** Install an extension found in another browser from the Chrome Web Store (the user confirms). */
  "import.installExtension"(id: string): ExtensionInfo | null;
  /** Live history from other browsers in this profile: on or off, the browser profiles it can follow, and what each brought. */
  "liveHistory.view"(): LiveHistoryView;
  /** Turns it on or off or changes the followed browser profiles, then reads them. */
  "liveHistory.set"(patch: LiveHistoryPatch): LiveHistoryView;
  /** Removes every page this profile knows only from one browser (by its mark, "chrome"). */
  "liveHistory.forget"(mark: string): LiveHistoryView;
  /** Search shortcuts of this profile ("yt cats" in the address bar). */
  "siteSearch.list"(): SiteSearch[];
  /** Add a shortcut, or change the one with the same keyword. */
  "siteSearch.save"(shortcut: SiteSearch): SiteSearch[];
  "siteSearch.remove"(keyword: string): SiteSearch[];
}

/** A password CSV picked by hand: what the import did, and whether Corvus deleted the file. */
export interface PasswordImportResult {
  canceled: boolean;
  summary?: PasswordImportSummary;
  /** The file's name (no folder). */
  file?: string;
  deleted?: boolean;
}

/** A guided export: imported, or no export appeared in time, or the person stopped waiting. */
export interface PasswordExportResult {
  status: "imported" | "timeout" | "canceled";
  /** Corvus could open the browser at its password page (else the person opens it). */
  opened: boolean;
  summary?: PasswordImportSummary;
  file?: string;
  deleted?: boolean;
}

export interface OnboardingState {
  completed: boolean;
}

export interface BookmarkImportResult {
  /** Bookmarks added. */
  imported: number;
  /** Folders created to hold them. */
  folders: number;
  /** User cancelled the file picker. */
  canceled: boolean;
  /** Short label of the chosen file, for the UI. */
  source: string | null;
}

export type InternalEvent =
  | { type: "search"; message: SearchEventMessage }
  | { type: "bookmarks-changed" }
  | { type: "settings-changed" }
  | { type: "update-changed"; status: UpdateStatus }
  | { type: "credentials-changed" }
  | { type: "keepass-changed" }
  | { type: "annotations-changed" }
  /** What a profile reads live from the other browsers changed (Settings shows it again). */
  | { type: "live-history-changed" }
  /** A profile was locked or unlocked, or its lock changed (Settings shows it again). */
  | { type: "profile-lock-changed" }
  | BrowserInternalEvent
  | WatchInternalEvent
  | ScheduleInternalEvent
  | SiteProfileInternalEvent
  | AgentRunsInternalEvent
  | FlowInternalEvent
  | NewTabInternalEvent
  | WebScopeInternalEvent
  | { type: "extensions-changed" };

type Promisify<F> = F extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;

export type RpcClient<T> = <K extends keyof T>(method: K, ...args: Parameters<Promisify<T[K]>>) => ReturnType<Promisify<T[K]>>;

export interface ChromeBridge {
  call: RpcClient<ChromeRpc>;
  onState(listener: (state: WindowState) => void): () => void;
  onCommand(listener: (command: ChromeCommand) => void): () => void;
}

export interface InternalBridge {
  call: RpcClient<InternalRpc>;
  onEvent(listener: (event: InternalEvent) => void): () => void;
}

export type ChromeEventMessage = { kind: "state"; state: WindowState } | { kind: "command"; command: ChromeCommand };

export const GROUP_COLOR_HEX: Record<GroupColor, { light: string; dark: string }> = {
  grey: { light: "#5f6368", dark: "#dadce0" },
  blue: { light: "#1a73e8", dark: "#8ab4f8" },
  red: { light: "#d93025", dark: "#f28b82" },
  yellow: { light: "#f9ab00", dark: "#fdd663" },
  green: { light: "#188038", dark: "#81c995" },
  pink: { light: "#d01884", dark: "#ff8bcb" },
  purple: { light: "#9334e6", dark: "#c58af9" },
  cyan: { light: "#007b83", dark: "#78d9ec" },
  orange: { light: "#fa903e", dark: "#fcad70" },
};

export interface ConnectionsView {
  config: ConnectionsConfig;
  containers: Container[];
  /** Passwords are encrypted with the OS keychain (else kept until Corvus closes). */
  keychain: boolean;
}

/** A proxy as typed in Settings (password: new one, "" to forget, absent to keep). */
export interface ProxyInputView {
  name: string;
  kind: ProxyKind;
  host: string;
  port: number;
  pacUrl?: string;
  username?: string;
  password?: string;
}

export type ConnectionCheck = { ip: string; country?: string } | { error: string };

export interface ConnectionBadge {
  /** The proxy's name. */
  name: string;
  /** A site rule sends this site through it (not the profile's or container's own choice). */
  rule: boolean;
}
