import { describe, expect, it, vi } from "vitest";
import { guardDrags, leftView, trackStripDrag } from "../src/renderer/chrome/strip-drag";

const fire = (target: EventTarget, type: string, props: object = {}): Event => {
  const event = Object.assign(new Event(type, { cancelable: true }), props);
  target.dispatchEvent(event);
  return event;
};

describe("drags Chromium would refuse", () => {
  const view = () => Object.assign(new EventTarget(), { innerWidth: 1200, innerHeight: 114 });

  it("are those whose mouse is already outside the browser UI's view", () => {
    const size = { innerWidth: 1200, innerHeight: 114 };
    expect(leftView({ x: 300, y: 20 }, size)).toBe(false);
    expect(leftView({ x: 0, y: 0 }, size)).toBe(false);
    for (const mouse of [{ x: 300, y: 420 }, { x: 300, y: 113 }, { x: -1, y: 20 }, { x: 300, y: -1 }, { x: 1199, y: 20 }]) expect(leftView(mouse, size)).toBe(true);
  });

  it("never reach it, while a drag still in the view does", () => {
    const w = view();
    guardDrags(w);
    fire(w, "mousemove", { buttons: 1, clientX: 300, clientY: 420 });
    expect(fire(w, "dragstart", { clientX: 225, clientY: 23 }).defaultPrevented).toBe(true);
    fire(w, "mousemove", { buttons: 1, clientX: 228, clientY: 24 });
    expect(fire(w, "dragstart", { clientX: 225, clientY: 23 }).defaultPrevented).toBe(false);
  });

  it("are not those that start without the mouse (touch), wherever it was last", () => {
    const w = view();
    guardDrags(w);
    fire(w, "mousemove", { buttons: 0, clientX: 300, clientY: 420 });
    expect(fire(w, "dragstart").defaultPrevented).toBe(false);
    fire(w, "mousemove", { buttons: 1, clientX: 300, clientY: 420 });
    fire(w, "mouseup", { buttons: 0, clientX: 300, clientY: 420 });
    expect(fire(w, "dragstart").defaultPrevented).toBe(false);
  });
});

describe("a drag in the strip", () => {
  const begin = (byHand: boolean) => {
    const element = new EventTarget();
    const view = new EventTarget();
    const calls = { start: vi.fn(), end: vi.fn() };
    trackStripDrag({ currentTarget: element, isDefaultPrevented: () => byHand }, view, calls);
    return { element, view, calls };
  };

  it("tells its end from the element itself, in the page or not, once", () => {
    const { element, view, calls } = begin(false);
    expect(calls.start).toHaveBeenCalledWith(false);
    fire(view, "mouseup", { button: 0 });
    expect(calls.end).not.toHaveBeenCalled();
    fire(element, "dragend", { dataTransfer: { dropEffect: "move" } });
    fire(element, "dragend", { dataTransfer: { dropEffect: "none" } });
    expect(calls.end.mock.calls).toEqual([[true]]);
  });

  it("ends with the release of the left button when it is carried by hand, once", () => {
    const { view, calls } = begin(true);
    expect(calls.start).toHaveBeenCalledWith(true);
    fire(view, "mouseup", { button: 2 });
    expect(calls.end).not.toHaveBeenCalled();
    fire(view, "mouseup", { button: 0 });
    fire(view, "mouseup", { button: 0 });
    expect(calls.end.mock.calls).toEqual([[false]]);
  });

  it("is forgotten when the next one starts", () => {
    const first = begin(false);
    const second = begin(false);
    fire(first.element, "dragend", { dataTransfer: { dropEffect: "none" } });
    expect(first.calls.end).not.toHaveBeenCalled();
    fire(second.element, "dragend", { dataTransfer: { dropEffect: "none" } });
    expect(second.calls.end.mock.calls).toEqual([[false]]);
  });
});
