import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppContext } from "../src/main/context";
import { DialogService } from "../src/main/dialogs";
import { UserActionService } from "../src/main/user-actions";
import type { BrowserWindowCtl } from "../src/main/window";

type FakeWindow = BrowserWindowCtl & { active: string | undefined; idle: boolean; pushes: number; focused: boolean; flashes: boolean[]; win: EventEmitter };

function fakeWindow(focused = true): FakeWindow {
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isMinimized: () => false,
    isFocused: () => w.focused,
    restore: vi.fn(),
    focus: vi.fn(),
    flashFrame: (flag: boolean) => w.flashes.push(flag),
  });
  const w = {
    active: undefined as string | undefined,
    activeTab: () => (w.active ? { id: w.active } : undefined),
    idle: true,
    keyboardIdle: () => w.idle,
    focusContent: vi.fn(),
    askForAttention: vi.fn(),
    pushes: 0,
    focused,
    flashes: [] as boolean[],
    win,
    focusChrome: vi.fn(),
    untuck: vi.fn(),
    pushState() {
      w.pushes++;
    },
  };
  return w as unknown as FakeWindow;
}

/** A service over windows holding the given tabs; `focused` is the window dialogs default to. */
function setup(tabs: Record<string, FakeWindow>, focused: FakeWindow) {
  const ctx = {
    windows: {
      findTab: (id: string) => (tabs[id] ? { window: tabs[id], tab: { id } } : undefined),
      focused: () => focused,
      regular: () => [focused],
    },
    attention: { show: vi.fn(), withdraw: vi.fn() },
  } as unknown as AppContext;
  ctx.dialogs = new DialogService(ctx);
  return { ctx, service: new UserActionService(ctx) };
}

const prompt = { client: "claude-code", message: "Sign in", host: "central.example.com" };

afterEach(() => {
  vi.useRealTimers();
});

describe("request_user_action", () => {
  it("asks in the tab's window, not the focused one, and marks only that tab until the person answers", async () => {
    const home = fakeWindow();
    const other = fakeWindow();
    const { ctx, service } = setup({ t1: home, t2: home }, other);
    const asked = service.ask("t1", prompt, 60_000);
    expect(service.needsYou("t1")).toBe(true);
    expect(service.needsYou("t2")).toBe(false);
    expect(ctx.dialogs.bars(other)).toEqual([]);
    const [bar] = ctx.dialogs.bars(home);
    expect(bar).toMatchObject({ bar: true, tabId: "t1", buttons: ["Cancel", "Done"] });
    expect(bar!.message).toContain("claude-code");
    // Nothing raises or focuses the window, and a focused one does not flash.
    expect(home.win.focus).not.toHaveBeenCalled();
    expect(home.flashes).toEqual([]);
    const pushes = home.pushes;
    ctx.dialogs.answer(home, bar!.id, { button: 1 });
    expect((await asked).outcome).toBe("done");
    expect(service.needsYou("t1")).toBe(false);
    expect(ctx.dialogs.bars(home)).toEqual([]);
    expect(home.pushes).toBeGreaterThan(pushes);
  });

  it("shows the agent's blocks and buttons, and returns the button and the form by name", async () => {
    const home = fakeWindow();
    const { ctx, service } = setup({ t1: home }, home);
    const asked = service.ask(
      "t1",
      {
        ...prompt,
        actions: ["Approve", "Reject"],
        blocks: [
          { kind: "copy", label: "Reference", value: "INV-42" },
          { kind: "input", name: "note", label: "Note" },
          { kind: "select", name: "team", label: "Team", options: ["Ops", "Sales"] },
          { kind: "checkbox", name: "urgent", label: "Urgent" },
        ],
      },
      60_000,
    );
    const [bar] = ctx.dialogs.bars(home);
    expect(bar!.buttons).toEqual(["Cancel", "Approve", "Reject"]);
    expect(bar!.detail).toBe("Sign in");
    expect(ctx.dialogs.copyable(home, bar!.id, 0)).toBe("INV-42");
    expect(ctx.dialogs.copyable(home, bar!.id, 1)).toBeNull();
    // An option the select does not have falls back to its starting value.
    ctx.dialogs.answer(home, bar!.id, { button: 2, values: ["see attached", "Nowhere", "true"] });
    expect(await asked).toMatchObject({ outcome: "done", action: "Reject", values: { note: "see attached", team: "", urgent: true } });
  });

  it("returns nothing typed when the person cancels", async () => {
    const home = fakeWindow();
    const { ctx, service } = setup({ t1: home }, home);
    const asked = service.ask("t1", { ...prompt, blocks: [{ kind: "input", name: "note", label: "Note" }] }, 60_000);
    const [bar] = ctx.dialogs.bars(home);
    ctx.dialogs.answer(home, bar!.id, { button: 0, values: ["half typed"] });
    const result = await asked;
    expect(result.outcome).toBe("cancelled");
    expect(result.values).toBeUndefined();
  });

  it("ends as closed when the tab closes, and as timeout when time runs out or the client goes away", async () => {
    vi.useFakeTimers();
    const home = fakeWindow();
    const { ctx, service } = setup({ t1: home }, home);
    const closing = service.ask("t1", prompt, 60_000);
    service.forgetTab("t1");
    expect(await closing).toMatchObject({ outcome: "closed" });
    expect(service.needsYou("t1")).toBe(false);
    expect(ctx.dialogs.bars(home)).toEqual([]);

    const late = service.ask("t1", prompt, 5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await late).toMatchObject({ outcome: "timeout" });
    expect(service.needsYou("t1")).toBe(false);

    const client = new AbortController();
    const gone = service.ask("t1", prompt, 60_000, client.signal);
    expect(service.needsYou("t1")).toBe(true);
    client.abort();
    expect(await gone).toMatchObject({ outcome: "timeout" });
    expect(service.needsYou("t1")).toBe(false);
    expect(ctx.dialogs.bars(home)).toEqual([]);
  });

  it("keeps a mark per request: two tabs asking at once each keep theirs until answered", async () => {
    const home = fakeWindow();
    const { ctx, service } = setup({ t1: home, t2: home }, home);
    const first = service.ask("t1", prompt, 60_000);
    const second = service.ask("t2", prompt, 60_000);
    expect(service.needsYou("t1") && service.needsYou("t2")).toBe(true);
    const bar = ctx.dialogs.bars(home).find((b) => b.tabId === "t2")!;
    ctx.dialogs.answer(home, bar.id, { button: 0 });
    expect((await second).outcome).toBe("cancelled");
    expect(service.needsYou("t1")).toBe(true);
    expect(service.needsYou("t2")).toBe(false);
    service.forgetTab("t1");
    expect((await first).outcome).toBe("closed");
  });

  it("flashes a window that is not focused until it gets focus or its last request ends", async () => {
    const home = fakeWindow(false);
    const { ctx, service } = setup({ t1: home, t2: home }, home);
    const first = service.ask("t1", prompt, 60_000);
    const second = service.ask("t2", prompt, 60_000);
    expect(home.flashes).toEqual([true, true]);
    service.forgetTab("t1");
    await first;
    // Another request still waits in the window: it keeps flashing.
    expect(home.flashes).toEqual([true, true]);
    service.forgetTab("t2");
    await second;
    expect(home.flashes).toEqual([true, true, false]);

    home.flashes.length = 0;
    const third = service.ask("t1", prompt, 60_000);
    home.win.emit("focus");
    expect(home.flashes).toEqual([true, false]);
    ctx.dialogs.answer(home, ctx.dialogs.bars(home)[0]!.id, { button: 1 });
    expect((await third).outcome).toBe("done");
    expect(home.flashes).toEqual([true, false]);
    expect(home.win.listenerCount("focus")).toBe(0);
  });

  it("tells a person who is elsewhere with a notification they can answer from, and withdraws it once answered", async () => {
    const away = fakeWindow(false);
    const { ctx, service } = setup({ t1: away }, away);
    const asked = service.ask("t1", prompt, 60_000);
    const show = vi.mocked(ctx.attention.show);
    expect(show).toHaveBeenCalledTimes(1);
    const [id, win, notice, tabId, answer] = show.mock.calls[0]!;
    expect(win).toBe(away);
    expect(tabId).toBe("t1");
    expect(notice.buttons).toEqual(["Cancel", "Done"]);
    expect(notice.body).toContain("claude-code");
    // "Done" in the notification: the agent goes on without Corvus being opened.
    answer(1);
    expect((await asked).outcome).toBe("done");
    expect(ctx.attention.withdraw).toHaveBeenCalledWith(id);

    // In the window, no notification.
    const here = fakeWindow();
    const second = setup({ t1: here }, here);
    const done = second.service.ask("t1", prompt, 60_000);
    expect(second.ctx.attention.show).not.toHaveBeenCalled();
    second.service.forgetTab("t1");
    await done;
  });

  it("keeps a one-line request in the bar over its own tab, with what cannot be seen in it called out", async () => {
    const home = fakeWindow();
    home.active = "t1";
    const { ctx, service } = setup({ t1: home }, home);
    const asked = service.ask("t1", { ...prompt, client: "agent\u200b", message: " Press \u202eyap\u202c \n", actions: ["Pay\u200b"] }, 60_000);
    expect(ctx.dialogs.current(home)).toBeNull();
    const [bar] = ctx.dialogs.bars(home);
    expect(bar).toMatchObject({ detail: "Press [U+202E]yap[U+202C]", buttons: ["Cancel", "Pay[U+200B]"] });
    expect(bar!.message).toContain("agent[U+200B]");
    ctx.dialogs.answer(home, bar!.id, { button: 1 });
    // The agent gets its own words back.
    expect((await asked).action).toBe("Pay\u200b");
    expect(home.focusChrome).not.toHaveBeenCalled();
  });

  it("opens a long request as a modal only over its own tab, and as a bar elsewhere", async () => {
    const home = fakeWindow();
    home.active = "t2";
    const { ctx, service } = setup({ t1: home, t2: home }, home);
    const message = "First paragraph.\n\nSecond paragraph.";
    const asked = service.ask("t1", { ...prompt, message }, 60_000);
    expect(ctx.dialogs.current(home)).toBeNull();
    expect(ctx.dialogs.bars(home)).toHaveLength(1);
    home.active = "t1";
    ctx.dialogs.tabShown(home);
    expect(ctx.dialogs.current(home)).toMatchObject({ detail: message, seen: true, facts: [{ icon: "agent", value: "claude-code" }, { icon: "site", value: "central.example.com" }] });
    expect(ctx.dialogs.bars(home)).toEqual([]);
    home.active = "t2";
    ctx.dialogs.tabShown(home);
    expect(ctx.dialogs.current(home)).toBeNull();
    expect(ctx.dialogs.bars(home)).toHaveLength(1);
    service.forgetTab("t1");
    expect((await asked).outcome).toBe("closed");
  });

  it("takes the keyboard only once the person has stopped typing, or opens it", async () => {
    vi.useFakeTimers();
    const home = fakeWindow();
    home.active = "t1";
    home.idle = false;
    const { ctx, service } = setup({ t1: home }, home);
    const asked = service.ask("t1", { ...prompt, message: "One\nTwo" }, 60_000);
    const open = () => ctx.dialogs.current(home);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(open()?.takesKeyboard).toBeFalsy();
    expect(home.focusChrome).not.toHaveBeenCalled();
    home.idle = true;
    await vi.advanceTimersByTimeAsync(400);
    expect(open()?.takesKeyboard).toBe(true);
    expect(home.focusChrome).toHaveBeenCalledTimes(1);

    const { id } = open()!;
    ctx.dialogs.fold(home, id, true);
    expect(open()).toBeNull();
    expect(ctx.dialogs.bars(home)[0]).toMatchObject({ id, takesKeyboard: false });
    ctx.dialogs.keyboard(home, id, false);
    expect(home.focusContent).toHaveBeenCalledTimes(1);
    ctx.dialogs.fold(home, id, false);
    expect(open()).toMatchObject({ id, takesKeyboard: true });
    expect(home.focusChrome).toHaveBeenCalledTimes(2);

    ctx.dialogs.answer(home, id, { button: 1 });
    expect((await asked).outcome).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows one modal at a time: the rest are bars, and folding one does not bring up the next", async () => {
    const home = fakeWindow();
    home.active = "t1";
    const { ctx, service } = setup({ t1: home }, home);
    const first = service.ask("t1", { ...prompt, message: "First\nrequest" }, 60_000);
    const second = service.ask("t1", { ...prompt, message: "Second\nrequest" }, 60_000);
    const open = () => ctx.dialogs.current(home)?.detail ?? ctx.dialogs.current(home)?.title;
    expect(open()).toBe("First\nrequest");
    const [behind] = ctx.dialogs.bars(home);
    expect(behind).toMatchObject({ detail: "Second\nrequest" });
    expect(behind!.seen).toBeUndefined();

    // A question that can only be a modal comes first; the request comes back after it.
    const upload = ctx.dialogs.ask({ tone: "warning", title: "Upload files?", message: "", buttons: ["No", "Yes"], defaultId: 0, cancelId: 0 }, home);
    expect(open()).toBe("Upload files?");
    expect(ctx.dialogs.bars(home)).toHaveLength(2);
    vi.mocked(home.focusContent).mockClear();
    ctx.dialogs.keyboard(home, "gone", false);
    expect(home.focusContent).not.toHaveBeenCalled();
    ctx.dialogs.answer(home, ctx.dialogs.current(home)!.id, { button: 0 });
    await upload;
    expect(open()).toBe("First\nrequest");

    ctx.dialogs.fold(home, ctx.dialogs.current(home)!.id, true);
    expect(open()).toBeUndefined();
    ctx.dialogs.fold(home, behind!.id, false);
    expect(open()).toBe("Second\nrequest");
    ctx.dialogs.answer(home, behind!.id, { button: 0 });
    expect((await second).outcome).toBe("cancelled");
    expect(open()).toBeUndefined();
    service.forgetTab("t1");
    expect((await first).outcome).toBe("closed");
  });

  it("answers closed at once for a tab that is gone", async () => {
    const home = fakeWindow();
    const { service } = setup({}, home);
    expect(await service.ask("t9", prompt, 60_000)).toEqual({ outcome: "closed", waitedMs: 0 });
    expect(service.needsYou("t9")).toBe(false);
  });
});
