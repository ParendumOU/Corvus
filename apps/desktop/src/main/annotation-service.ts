import type { TabId } from "@corvus/shared";
import { type AnnotationColor, isAnnotatableUrl } from "../shared/annotations";
import { ANNOTATION_AGENT_CHANNEL, ANNOTATION_APPLY_CHANNEL, ANNOTATION_HIGHLIGHT_CHANNEL, type AnnotationApplyMessage, type AnnotationHighlightRequest, type AnnotationLabels } from "../shared/annotations-ipc";
import type { AppContext } from "./context";
import { tr } from "./menu-i18n";
import type { ProfileRuntime } from "./profiles";
import { pageOf } from "./tab-page";
import type { BrowserWindowCtl, TabRuntime } from "./window";

/**
 * Re-applies saved highlights/notes to web pages and starts new ones from the page's right-click menu,
 * kept in the per-profile AnnotationStore. All DOM work happens in the tab preload (isolated world); this service
 * only reads/writes the store and tells the preload what to render. Nothing is persisted without an
 * explicit user action, re-validated against the sending tab in ipc-annotations.ts.
 */
export class AnnotationService {
  /** Tab -> annotation id to scroll into view once the page loads (set by the manager's "jump to page"). */
  private readonly pendingScroll = new Map<TabId, string>();

  constructor(private readonly ctx: AppContext) {}

  /** A web page finished loading: send it its saved annotations so the preload can re-anchor them. */
  onPageLoad(win: BrowserWindowCtl, tab: TabRuntime): void {
    this.applyTo(win.profile, tab);
  }

  forgetTab(id: TabId): void {
    this.pendingScroll.delete(id);
  }

  /** Re-render every loaded tab of a profile (after a create/edit/delete or a remote sync apply). */
  reapplyProfile(profileId: string): void {
    for (const win of this.ctx.windows.forProfile(profileId)) {
      for (const tab of win.tabRuntimes()) this.applyTo(win.profile, tab);
    }
  }

  /** Open an annotation's page in a new tab and scroll to that highlight once it loads. */
  openAnnotation(win: BrowserWindowCtl, id: string): void {
    const item = win.profile.annotations.get(id);
    if (!item) return;
    const tab = win.createTab(item.url, { activate: true });
    this.pendingScroll.set(tab.id, id);
  }

  private applyTo(profile: ProfileRuntime, tab: TabRuntime): void {
    const wc = pageOf(tab.view);
    if (!wc) return;
    const url = wc.getURL();
    if (!isAnnotatableUrl(url)) return;
    const scrollToId = this.pendingScroll.get(tab.id);
    this.pendingScroll.delete(tab.id);
    const message: AnnotationApplyMessage = {
      annotations: profile.annotations.forUrl(url),
      ...(scrollToId ? { scrollToId } : {}),
      labels: annotationLabels(),
    };
    wc.send(ANNOTATION_APPLY_CHANNEL, message);
  }

  /** Highlights what is selected in the tab's page; `withNote`: once the person wrote its note. */
  highlightSelection(tab: TabRuntime, color: AnnotationColor, withNote = false): void {
    const request: AnnotationHighlightRequest = { color, withNote, labels: annotationLabels() };
    pageOf(tab.view)?.send(ANNOTATION_HIGHLIGHT_CHANNEL, request);
  }

  /** An AI agent acts on the tab: the clicks that follow open no highlight's box. */
  agentActed(tab: TabRuntime): void {
    pageOf(tab.view)?.send(ANNOTATION_AGENT_CHANNEL);
  }
}

/** The highlight colors' names, in Corvus's language. */
export function annotationColorNames(): Record<AnnotationColor, string> {
  return { yellow: tr("Yellow"), green: tr("Green"), blue: tr("Blue"), pink: tr("Pink"), orange: tr("Orange") };
}

function annotationLabels(): AnnotationLabels {
  return {
    highlight: tr("Highlight"),
    colors: annotationColorNames(),
    notePlaceholder: tr("Add a note…"),
    saveHighlight: tr("Save highlight"),
    noNote: tr("No note"),
    editNote: tr("Edit note"),
    save: tr("Save"),
    cancel: tr("Cancel"),
    delete: tr("Delete"),
  };
}
