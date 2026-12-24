import crypto from "node:crypto";
import { dialog } from "electron";
import { attentionNotice } from "../shared/attention";
import { cancelAnswer, fieldValues, formBlocks, formValues, toneOf, type DialogAnswer, type DialogSpec, type DialogView } from "../shared/dialog";
import { visibleText } from "../shared/dialog-files";
import type { DialogInfo, TabId } from "@corvus/shared";
import type { WebContents } from "electron";
import type { AppContext } from "./context";
import { tr } from "./menu-i18n";
import type { PageDialogAnswer, PageDialogPresenter } from "./page-dialogs";
import type { BrowserWindowCtl } from "./window";

interface Pending {
  view: DialogView;
  resolve: (answer: DialogAnswer) => void;
  /** The person folded this foldable question, or opened another one instead. */
  folded?: boolean;
  /** While a foldable question is open: stops waiting for the keyboard to be free. */
  stopWaiting?: () => void;
}

/** A question that opened by itself takes the keyboard once the person has typed nothing for this long. */
const QUIET_MS = 1000;
const QUIET_CHECK_MS = 200;

/**
 * Corvus's modal dialogs (shared/dialog.ts). Each window shows its questions one at a time over its
 * UI (WindowState.dialog); the chrome UI answers with "dialog.answer". With no window to show it in,
 * the system's message box stands in.
 */
export class DialogService {
  private readonly queues = new Map<BrowserWindowCtl, Pending[]>();

  constructor(private readonly ctx: AppContext) {}

  /**
   * The modal question a window shows now, if any (one at a time, in order). A foldable one gives way
   * to those that can only be a modal, and shows only over its own tab.
   */
  current(win: BrowserWindowCtl): DialogView | null {
    const queue = this.queues.get(win) ?? [];
    const modal = queue.find((p) => !p.view.bar);
    if (modal) return modal.view;
    return queue.find((p) => p.view.foldable && !p.folded && p.view.tabId === win.activeTab()?.id)?.view ?? null;
  }

  /** The questions shown as bars under the toolbar (they do not wait for each other). */
  bars(win: BrowserWindowCtl): DialogView[] {
    const open = this.current(win)?.id;
    return (this.queues.get(win) ?? []).filter((p) => p.view.bar && p.view.id !== open).map((p) => p.view);
  }

  /** The person folds the open question into its bar, or opens it from there in place of any other of its tab. */
  fold(win: BrowserWindowCtl, id: string, folded: boolean): void {
    const queue = this.queues.get(win) ?? [];
    const pending = queue.find((p) => p.view.id === id);
    if (!pending?.view.foldable) return;
    // Those of the tab that wait behind it stay bars: folding one must not bring up the next.
    for (const p of queue) if (p.view.foldable && p.view.tabId === pending.view.tabId) p.folded = true;
    pending.folded = folded;
    this.follow(win);
    if (!folded) this.giveKeyboard(win, pending);
    win.pushState();
  }

  /** The open foldable question needs the keyboard, or held it and closed: then the page gets it back, unless another question is up. */
  keyboard(win: BrowserWindowCtl, id: string, wanted: boolean): void {
    const open = this.current(win);
    if (wanted ? open?.id === id : !open) {
      if (wanted) win.focusChrome();
      else win.focusContent();
    }
  }

  /** Another tab is on screen: its questions open, and those of the one before fold. */
  tabShown(win: BrowserWindowCtl): void {
    if (this.queues.has(win)) this.follow(win);
  }

  /** Keeps track of which foldable question is open, after anything that may have changed it. */
  private follow(win: BrowserWindowCtl): void {
    const open = this.current(win)?.id;
    for (const p of this.queues.get(win) ?? []) {
      if (!p.view.foldable) continue;
      if (p.view.id !== open) {
        p.stopWaiting?.();
        p.stopWaiting = undefined;
        if (p.view.takesKeyboard) p.view = { ...p.view, takesKeyboard: false };
      } else if (!p.stopWaiting) {
        p.view = { ...p.view, seen: true };
        const since = Date.now();
        const timer = setInterval(() => {
          if (Date.now() - since < QUIET_MS || !win.keyboardIdle(QUIET_MS)) return;
          this.giveKeyboard(win, p);
          win.pushState();
        }, QUIET_CHECK_MS);
        p.stopWaiting = () => clearInterval(timer);
      }
    }
  }

  private giveKeyboard(win: BrowserWindowCtl, pending: Pending): void {
    if (this.current(win)?.id !== pending.view.id) return;
    pending.stopWaiting?.();
    pending.view = { ...pending.view, takesKeyboard: true };
    win.focusChrome();
  }

  /** Converts an Electron message box (options as for dialog.showMessageBox) and asks it. */
  messageBox(options: Electron.MessageBoxOptions, win?: BrowserWindowCtl, notify?: DialogSpec["notify"]): Promise<{ response: number; checkboxChecked: boolean }> {
    const buttons = options.buttons?.length ? options.buttons : ["OK"];
    const spec: DialogSpec = {
      tone: toneOf(options.type),
      title: options.title || "Corvus",
      message: options.message,
      ...(options.detail ? { detail: options.detail } : {}),
      buttons,
      defaultId: options.defaultId ?? 0,
      cancelId: options.cancelId ?? buttons.length - 1,
      ...(options.checkboxLabel ? { checkbox: { label: options.checkboxLabel, checked: options.checkboxChecked === true } } : {}),
      ...(options.icon && typeof options.icon !== "string" && !options.icon.isEmpty() ? { icon: options.icon.resize({ width: 48, height: 48 }).toDataURL() } : {}),
      ...(notify ? { notify } : {}),
    };
    return this.ask(spec, win).then((a) => ({ response: a.button, checkboxChecked: a.checked }));
  }

  /**
   * Asks in `win` (the focused window by default). `signal` withdraws the question (the page that
   * asked went away): it then resolves as cancelled.
   */
  ask(spec: DialogSpec, win?: BrowserWindowCtl, signal?: AbortSignal): Promise<DialogAnswer> {
    const target = win ?? this.ctx.windows.focused() ?? this.ctx.windows.regular()[0];
    if (!target || target.win.isDestroyed()) return this.native(spec);
    if (signal?.aborted) return Promise.resolve(cancelAnswer(spec));
    return new Promise<DialogAnswer>((resolve) => {
      const view: DialogView = { ...spec, id: crypto.randomUUID() };
      const queue = this.queues.get(target) ?? [];
      this.queues.set(target, queue);
      queue.push({ view, resolve });
      signal?.addEventListener("abort", () => this.settle(target, view.id, cancelAnswer(spec)), { once: true });
      if (view.bar || this.current(target)?.id === view.id) this.show(target);
      // A modal notifies once it is the one shown (see show); a bar right away.
      if (view.bar) this.notify(target, view);
    });
  }

  /**
   * Asks about one tab without switching tabs on the person: as the modal when the tab is the one on
   * screen; otherwise first as a bar in its window (`bar`: what it says and its action button), and as
   * the modal once the person picks that action, which brings the tab to the front. Dismissing the
   * bar answers as cancelled.
   */
  async askAboutTab(win: BrowserWindowCtl, tabId: TabId, bar: { message: string; detail?: string; action: string }, spec: DialogSpec, signal?: AbortSignal): Promise<DialogAnswer> {
    if (win.activeTab()?.id !== tabId) {
      const first = await this.ask(
        { tone: spec.tone, title: spec.title, message: bar.message, ...(bar.detail ? { detail: bar.detail } : {}), buttons: [tr("Cancel"), bar.action], defaultId: 1, cancelId: 0, bar: true, tabId },
        win,
        signal,
      );
      if (first.button !== 1 || signal?.aborted || !win.hasTab(tabId)) return cancelAnswer(spec);
      win.activate(tabId);
    }
    return this.ask(spec, win, signal);
  }

  /** The person answered in the window (or closed it: Escape picks the cancel button). */
  answer(win: BrowserWindowCtl, id: string, answer: Partial<DialogAnswer>): void {
    const pending = this.queues.get(win)?.find((p) => p.view.id === id);
    if (!pending) return;
    const button = typeof answer.button === "number" && answer.button >= 0 && answer.button < pending.view.buttons.length ? answer.button : pending.view.cancelId;
    const typed = Array.isArray(answer.values) ? answer.values : [];
    const values = pending.view.fields
      ? pending.view.fields.map((f, i) => {
          const v = typed[i];
          return typeof v === "string" ? v.slice(0, 10_000) : f.value;
        })
      : formBlocks(pending.view.blocks).length
        ? formValues(pending.view.blocks, typed)
        : undefined;
    const choice = answer.choice;
    const picked = typeof choice === "number" && Number.isInteger(choice) && choice >= 0 && choice < (pending.view.choices?.length ?? 0);
    this.settle(win, id, {
      button,
      checked: answer.checked === true,
      value: typeof answer.value === "string" ? answer.value.slice(0, 10_000) : "",
      ...(values ? { values } : {}),
      ...(picked ? { choice } : {}),
    });
  }

  /** The value a question offers to copy (its block `block`), or null when it offers none there. */
  copyable(win: BrowserWindowCtl, id: string, block: number): string | null {
    const found = this.queues.get(win)?.find((p) => p.view.id === id)?.view.blocks?.[block];
    return found?.kind === "copy" ? found.value : null;
  }

  /** The window closes: whatever it was asking is cancelled. */
  forget(win: BrowserWindowCtl): void {
    const queue = this.queues.get(win) ?? [];
    this.queues.delete(win);
    for (const p of queue) {
      p.stopWaiting?.();
      if (p.view.notify) this.ctx.attention.withdraw(p.view.id);
      p.resolve(cancelAnswer(p.view));
    }
  }

  private settle(win: BrowserWindowCtl, id: string, answer: DialogAnswer): void {
    const queue = this.queues.get(win);
    const index = queue?.findIndex((p) => p.view.id === id) ?? -1;
    if (!queue || index < 0) return;
    const [pending] = queue.splice(index, 1);
    if (queue.length === 0) this.queues.delete(win);
    pending!.stopWaiting?.();
    if (pending!.view.notify) this.ctx.attention.withdraw(id);
    pending!.resolve(answer);
    this.show(win);
  }

  /**
   * A modal question takes the keyboard. In a window the person is not in (minimized, or behind
   * another app while an AI agent works), it never pulls the window to the front: the taskbar button
   * flashes and the question waits there.
   */
  private show(win: BrowserWindowCtl): void {
    if (win.win.isDestroyed()) return;
    this.follow(win);
    const current = this.current(win);
    if (current && !current.bar) {
      win.askForAttention();
      win.focusChrome();
      this.notify(win, current);
    }
    win.pushState();
  }

  /** An AI agent waits on the answer and the person is not in the window: a system notification says so. */
  private notify(win: BrowserWindowCtl, view: DialogView): void {
    const notice = attentionNotice(view);
    if (!notice || win.win.isFocused()) return;
    this.ctx.attention.show(view.id, win, notice, view.tabId, (button) => this.answer(win, view.id, { button, checked: view.checkbox?.checked === true }));
  }

  private async native(spec: DialogSpec): Promise<DialogAnswer> {
    const detail = [spec.detail, ...(spec.files ?? []).map((f) => visibleText(f.path))].filter(Boolean).join("\n");
    const { response, checkboxChecked } = await dialog.showMessageBox({
      type: spec.tone === "danger" ? "warning" : spec.tone === "question" ? "question" : spec.tone === "warning" ? "warning" : "info",
      title: spec.title,
      message: spec.message,
      ...(detail ? { detail } : {}),
      buttons: spec.buttons,
      defaultId: spec.defaultId,
      cancelId: spec.cancelId,
      ...(spec.checkbox ? { checkboxLabel: spec.checkbox.label, checkboxChecked: spec.checkbox.checked } : {}),
      noLink: true,
    });
    return { button: response, checked: checkboxChecked, value: spec.input?.value ?? "", ...fieldValues(spec) };
  }
}

/** The site a page dialog comes from, as people read it ("shop.example"). */
function pageHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

/**
 * Shows pages' alert(), confirm() and prompt() as Corvus's dialog in the tab's window, bringing the
 * tab to the front. Corvus's own pages ask as "Corvus"; a web page is named, and can be silenced.
 */
export function pageDialogPresenter(ctx: AppContext): PageDialogPresenter {
  return (wc: WebContents, page: DialogInfo, signal: AbortSignal): Promise<PageDialogAnswer> | null => {
    const found = ctx.windows.byTabWebContents(wc);
    if (!found || found.window.win.isDestroyed()) return null;
    // A locked profile's hidden pages say nothing over its lock screen: their dialogs are cancelled.
    if (found.window.profile.locked) return Promise.resolve({ accept: false, text: "", suppress: false });
    if (found.window.activeTab()?.id !== found.tab.id) found.window.activate(found.tab.id);
    const internal = page.url.startsWith("corvus:");
    const host = pageHost(page.url);
    const asks = page.type !== "alert";
    return ctx.dialogs
      .ask(
        {
          tone: asks ? "question" : "info",
          title: internal || !host ? "Corvus" : tr("{host} says", { host }),
          message: page.message,
          buttons: asks ? [tr("Cancel"), tr("OK")] : [tr("OK")],
          defaultId: asks ? 1 : 0,
          cancelId: 0,
          ...(page.type === "prompt" ? { input: { value: page.defaultPrompt ?? "" } } : {}),
          ...(internal ? {} : { checkbox: { label: tr("Don't let this page open more dialogs"), checked: false }, origin: host }),
        },
        found.window,
        signal,
      )
      .then((a) => ({ accept: asks ? a.button === 1 : true, text: a.value, suppress: a.checked }));
  };
}
