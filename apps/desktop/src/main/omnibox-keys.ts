import type { KeyInput } from "../shared/shortcuts";

/** An input event as webContents.sendInputEvent takes it. */
export interface KeyEvent {
  type: "keyDown" | "char" | "keyUp";
  keyCode: string;
}

/** How long keys wait for an address bar that never says it is ready (the chrome UI hangs). */
const HOLD_TIMEOUT_MS = 5000;

/** Keys that edit or send the address, by KeyboardEvent.key, with the name Electron sends them under. */
const EDIT_KEYS: Readonly<Record<string, string>> = {
  Backspace: "Backspace",
  Delete: "Delete",
  Enter: "Return",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Home: "Home",
  End: "End",
};

/**
 * The events that repeat a key press meant for the address bar, or null for any other key: shortcuts,
 * modifiers alone, and dead or IME keys, whose text only the keyboard layout can make.
 */
export function keyEvents(input: KeyInput, platform: string): KeyEvent[] | null {
  if (input.type !== "keyDown") return null;
  // AltGr arrives as Ctrl+Alt on Windows; Option types characters on macOS.
  const types = input.control === input.alt || (platform === "darwin" && !input.control);
  if (input.meta || !types) return null;
  if ([...input.key].length === 1) return [{ type: "keyDown", keyCode: input.key }, { type: "char", keyCode: input.key }, { type: "keyUp", keyCode: input.key }];
  const keyCode = EDIT_KEYS[input.key];
  if (!keyCode || input.shift || input.alt) return null;
  return keyCode === "Return"
    ? [{ type: "keyDown", keyCode }, { type: "char", keyCode: "\r" }, { type: "keyUp", keyCode }]
    : [{ type: "keyDown", keyCode }, { type: "keyUp", keyCode }];
}

/**
 * Keys typed between the moment the address bar is given the keyboard and the moment its field has
 * the caret (the chrome UI still loads, or is busy): they wait here and go to it in order.
 */
export class OmniboxKeys {
  private held: KeyEvent[] | null = null;
  private request = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly send: (event: KeyEvent) => void,
    private readonly loaded: () => boolean,
  ) {}

  /** The address bar was asked to take the caret: keys wait until `ready` answers this request. */
  hold(): number {
    this.held ??= [];
    this.arm();
    return ++this.request;
  }

  /** Keeps the key press for the address bar, if it is waiting and the key is for it. */
  take(input: KeyInput): boolean {
    const events = this.held && keyEvents(input, process.platform);
    if (!events) return false;
    this.held!.push(...events);
    return true;
  }

  /** The field has the caret, for `request` (null: the chrome UI just loaded with the caret in it). */
  ready(request: number | null): void {
    if (request !== null && request !== this.request) return;
    const events = this.held ?? [];
    this.drop();
    for (const event of events) this.send(event);
  }

  /** The keyboard went elsewhere: nothing waits any more. */
  drop(): void {
    this.held = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => (this.loaded() ? this.ready(null) : this.arm()), HOLD_TIMEOUT_MS);
  }
}
