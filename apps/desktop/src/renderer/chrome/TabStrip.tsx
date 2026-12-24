import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent } from "react";
import type { TabGroup } from "@corvus/shared";
import { GROUP_DRAG_MIME as GROUP_MIME, TAB_DRAG_MIME as TAB_MIME } from "../../shared/drag-preview";
import { GROUP_COLOR_HEX, type TabView, type WindowState } from "../../shared/ipc";
import { computeDropTarget, type TabStripState } from "../../shared/tab-strip";
import { buildStripRows, closesOnClick, groupsNeedingYou } from "../../shared/tab-strip-view";
import { chromeApi } from "../common/api";
import { IconChevronDown, IconChevronRight, IconClose, IconPlus, IconSparkle, IconVolume } from "../common/icons";
import { Favicon } from "../common/ui";
import { formatMemory } from "../../shared/tab-sleep";

import { t as tx } from "../common/i18n";
/** A tab's hover text: its title, whether an AI agent waits for the person in it, who drives it, whether it sleeps, or what memory it uses. */
function tabTooltip(tab: TabView): string {
  const lines = [tab.title || tab.url];
  if (tab.needsYou) lines.push(tx("An AI agent needs you here"));
  if (tab.container) lines.push(tx("Container: {name}", { name: tab.container.name }));
  if (tab.inSplit) lines.push(tx("In split view: shows with the other tabs of the split"));
  if (tab.agentControlled) lines.push(tx("Controlled by an AI agent"));
  if (tab.sleeping) lines.push(tx("Sleeping to save memory: it wakes up where it was"));
  else if (tab.memoryKB) lines.push(tx("Memory: {memoryKB}", { memoryKB: formatMemory(tab.memoryKB) }));
  return lines.join("\n");
}

/** A container tab's coloured line under its icon. */
function ContainerMark({ tab }: { tab: TabView }) {
  if (!tab.container) return null;
  const hex = GROUP_COLOR_HEX[tab.container.color];
  return <span className="tab-container-mark" style={{ "--c-light": hex.light, "--c-dark": hex.dark } as CSSProperties} />;
}

/**
 * A press on a tab: Ctrl (Cmd) adds or takes it out of the selection, Shift picks a range. A plain
 * press on a tab selected with others keeps them all, so dragging it moves them together.
 */
function selectOnPress(tab: TabView, e: MouseEvent): void {
  void chromeApi().call("tabs.select", tab.id, { toggle: e.ctrlKey || e.metaKey, range: e.shiftKey, keep: tab.selected === true });
}

/** A plain click (no drag) on a tab selected with others picks it alone. */
function selectOnClick(tab: TabView, e: MouseEvent): void {
  if (e.button === 0 && tab.selected && !e.ctrlKey && !e.metaKey && !e.shiftKey) void chromeApi().call("tabs.select", tab.id, {});
}

type DropHint = { id: string; side: "before" | "after" } | null;

/**
 * Where a tab dropped before or after tab `overId` goes. A tab of another window (dragged here) is
 * not in this strip: it lands right there, joining the group it is dropped in.
 */
function dropTarget(state: WindowState, draggedId: string, overId: string, side: "before" | "after"): { toIndex: number; groupId: string | null } | null {
  if (state.tabs.some((t) => t.id === draggedId)) return computeDropTarget(toStrip(state), draggedId, overId, side);
  const over = state.tabs.findIndex((t) => t.id === overId);
  return over === -1 ? null : { toIndex: over + (side === "after" ? 1 : 0), groupId: state.tabs[over]?.groupId ?? null };
}

/** A tab drag started: main shows a preview of the new window wherever a drop would open one. */
function startTabDrag(e: DragEvent<HTMLElement>, tabId: string): void {
  e.dataTransfer.setData(TAB_MIME, tabId);
  e.dataTransfer.effectAllowed = "move";
  void chromeApi().call("tabs.dragStart", tabId);
}

/** A tab drag ended: main hides the preview, and knows whether a strip or the preview took the drop. */
function endTabDrag(e: DragEvent<HTMLElement>, tabId: string): void {
  void chromeApi().call("tabs.dragEnd", tabId, e.dataTransfer.dropEffect !== "none");
}

function toStrip(state: WindowState): TabStripState {
  return {
    tabs: state.tabs.map((t) => ({ id: t.id, pinned: t.pinned, ...(t.groupId ? { groupId: t.groupId } : {}) })),
    groups: state.groups,
    activeId: state.activeTabId,
  };
}

function groupColor(group: TabGroup | undefined, dark: boolean): string | undefined {
  return group ? GROUP_COLOR_HEX[group.color][dark ? "dark" : "light"] : undefined;
}

/** Room kept around the active tab when the strip scrolls to it, so the fade at the edges (chrome.css) stays off it. */
const TAB_MARGIN = 16;

/** Scrolls a strip whose tabs no longer fit as little as it takes to show all of its active tab. */
function showActiveTab(list: HTMLElement): void {
  const tab = list.querySelector(".tab.active")?.getBoundingClientRect();
  if (!tab) return;
  const view = list.getBoundingClientRect();
  if (tab.left - TAB_MARGIN < view.left) list.scrollLeft += tab.left - TAB_MARGIN - view.left;
  else if (tab.right + TAB_MARGIN > view.right) list.scrollLeft += tab.right + TAB_MARGIN - view.right;
}

/** Marks the edges of the strip that have more tabs behind them, for their fade. */
function markMoreTabs(list: HTMLElement): void {
  list.classList.toggle("more-left", list.scrollLeft > 1);
  list.classList.toggle("more-right", list.scrollLeft + list.clientWidth < list.scrollWidth - 1);
}

export function TabStrip(props: {
  state: WindowState;
  orientation?: "horizontal" | "vertical";
  onEditGroup: (groupId: string, rect: DOMRect) => void;
  onOrganize?: () => void;
}) {
  if (props.orientation === "vertical") return <VerticalTabStrip {...props} />;
  return <HorizontalTabStrip {...props} />;
}

function HorizontalTabStrip({
  state,
  onEditGroup,
  onOrganize,
}: {
  state: WindowState;
  onEditGroup: (groupId: string, rect: DOMRect) => void;
  onOrganize?: () => void;
}) {
  const [hint, setHint] = useState<DropHint>(null);
  const api = chromeApi();
  const groupsById = new Map(state.groups.map((g) => [g.id, g]));

  // Closing tabs with the mouse keeps the others at their width while the pointer stays on the strip,
  // so the next close button lands under it instead of a tab sliding in (as in Chrome and Brave).
  // They spread out again once the pointer leaves the strip, or when a tab opens.
  const [frozenWidth, setFrozenWidth] = useState<number | null>(null);
  const tabCount = useRef(state.tabs.length);
  useEffect(() => {
    if (state.tabs.length > tabCount.current) setFrozenWidth(null);
    tabCount.current = state.tabs.length;
  }, [state.tabs.length]);
  // The closed tab was under the pointer: with its element gone, Chromium may send no mouseout when
  // the pointer then leaves the strip, only the mouseover of what it reaches.
  const strip = useRef<HTMLDivElement>(null);
  const frozen = frozenWidth !== null;
  useEffect(() => {
    if (!frozen) return;
    const onOver = (e: globalThis.MouseEvent): void => {
      if (!strip.current?.contains(e.target as Node)) setFrozenWidth(null);
    };
    document.addEventListener("mouseover", onOver);
    return () => document.removeEventListener("mouseover", onOver);
  }, [frozen]);
  const onMouseClose = (tabElement: HTMLElement): void => {
    const width = tabElement.getBoundingClientRect().width;
    if (width > 0) setFrozenWidth((current) => current ?? width);
  };
  const mac = state.platform === "darwin";

  // The active tab comes into view when it changes, when tabs open, close or move, and when the strip
  // is resized; anything else (a title, an icon, sound) leaves the strip where the person scrolled it.
  // Nor does it move under a pointer that is closing tabs: it catches up once the pointer leaves.
  const list = useRef<HTMLDivElement>(null);
  const shownActive = useRef<string | null>(null);
  const layout = JSON.stringify([state.tabs.map((t) => [t.id, t.pinned, t.groupId]), state.groups.map((g) => [g.id, g.title, g.collapsed])]);
  useLayoutEffect(() => {
    const switched = shownActive.current !== state.activeTabId;
    shownActive.current = state.activeTabId;
    if (list.current && (switched || !frozen)) showActiveTab(list.current);
  }, [state.activeTabId, layout, frozen]);
  useLayoutEffect(() => {
    if (list.current) markMoreTabs(list.current);
  });
  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      showActiveTab(element);
      markMoreTabs(element);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const sideOf = (e: DragEvent<HTMLElement>): "before" | "after" => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientX < rect.left + rect.width / 2 ? "before" : "after";
  };

  const onTabDragOver = (e: DragEvent<HTMLDivElement>, tab: TabView): void => {
    if (!e.dataTransfer.types.includes(TAB_MIME) && !e.dataTransfer.types.includes(GROUP_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    const side = sideOf(e);
    if (hint?.id !== tab.id || hint.side !== side) setHint({ id: tab.id, side });
  };

  const onTabDrop = (e: DragEvent<HTMLDivElement>, tab: TabView): void => {
    e.preventDefault();
    e.stopPropagation();
    setHint(null);
    const side = sideOf(e);
    const draggedTab = e.dataTransfer.getData(TAB_MIME);
    const draggedGroup = e.dataTransfer.getData(GROUP_MIME);
    if (draggedTab && draggedTab !== tab.id) {
      const target = dropTarget(state, draggedTab, tab.id, side);
      if (target) void api.call("tabs.move", draggedTab, target.toIndex, target.groupId);
    } else if (draggedGroup && tab.groupId !== draggedGroup) {
      const over = state.tabs.findIndex((t) => t.id === tab.id);
      const before = state.tabs.slice(0, over + (side === "after" ? 1 : 0)).filter((t) => t.groupId !== draggedGroup).length;
      void api.call("groups.move", draggedGroup, before);
    }
  };

  const onStripDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault();
    setHint(null);
    const draggedTab = e.dataTransfer.getData(TAB_MIME);
    const draggedGroup = e.dataTransfer.getData(GROUP_MIME);
    if (draggedTab) void api.call("tabs.move", draggedTab, state.tabs.length, null);
    else if (draggedGroup) void api.call("groups.move", draggedGroup, state.tabs.length);
  };

  const onChipDrop = (e: DragEvent<HTMLDivElement>, group: TabGroup): void => {
    e.preventDefault();
    e.stopPropagation();
    setHint(null);
    const draggedTab = e.dataTransfer.getData(TAB_MIME);
    if (!draggedTab) return;
    const from = state.tabs.findIndex((t) => t.id === draggedTab);
    let first = state.tabs.findIndex((t) => t.groupId === group.id);
    if (from !== -1 && from < first) first -= 1;
    void api.call("tabs.move", draggedTab, Math.max(0, first), group.id);
  };

  const working = new Set(state.agentGroups);
  const needYou = groupsNeedingYou(state.tabs, state.groups);
  const items: JSX.Element[] = [];
  let lastGroup: string | undefined;
  for (const tab of state.tabs) {
    const group = tab.groupId ? groupsById.get(tab.groupId) : undefined;
    if (group && group.id !== lastGroup) {
      const color = groupColor(group, state.dark);
      items.push(
        <div
          key={`group-${group.id}`}
          data-group-id={group.id}
          className={`group-chip ${group.collapsed ? "collapsed" : ""} ${group.title ? "" : "untitled"} ${working.has(group.id) ? "agent-working" : ""} ${needYou.has(group.id) ? "needs-you" : ""}`}
          style={{ "--group-color": color } as CSSProperties}
          draggable
          title={
            needYou.has(group.id) ? tx("An AI agent needs you in this group") : working.has(group.id) ? tx("Corvus is working in these tabs") : group.title || tx("Unnamed group")
          }
          onDragStart={(e) => {
            e.dataTransfer.setData(GROUP_MIME, group.id);
            e.dataTransfer.effectAllowed = "move";
            void api.call("groups.dragStart", group.id);
          }}
          onDragEnd={(e) => void api.call("groups.dragEnd", group.id, e.dataTransfer.dropEffect !== "none")}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes(TAB_MIME)) e.preventDefault();
          }}
          onDrop={(e) => onChipDrop(e, group)}
          onClick={() => void api.call("groups.update", group.id, { collapsed: !group.collapsed })}
          onContextMenu={(e) => {
            e.preventDefault();
            onEditGroup(group.id, e.currentTarget.getBoundingClientRect());
          }}
        >
          {group.title || ""}
        </div>,
      );
    }
    lastGroup = group?.id;
    if (group?.collapsed && !tab.active) continue;
    items.push(
      <Tab
        key={tab.id}
        tab={tab}
        color={groupColor(group, state.dark)}
        hint={hint?.id === tab.id ? hint.side : null}
        onDragOver={(e) => onTabDragOver(e, tab)}
        onDrop={(e) => onTabDrop(e, tab)}
        onMouseClose={onMouseClose}
      />,
    );
  }

  return (
    <div
      ref={strip}
      className={`tab-strip ${mac ? "mac" : "wco"} ${frozen ? "frozen" : ""}`}
      style={frozenWidth !== null ? ({ "--frozen-tab-width": `${frozenWidth}px` } as CSSProperties) : undefined}
      onMouseLeave={() => setFrozenWidth(null)}
      onWheel={(e) => {
        // A wheel turns on one axis, a touchpad on both: the longer one counts. Ctrl+wheel is zoom.
        if (list.current && !e.ctrlKey) list.current.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      }}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(TAB_MIME) || e.dataTransfer.types.includes(GROUP_MIME)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHint(null);
      }}
      onDrop={onStripDrop}
      onDoubleClick={(e) => {
        if (e.target === e.currentTarget) void api.call("tabs.create");
      }}
    >
      <div ref={list} className="tabs" role="tablist" onScroll={(e) => markMoreTabs(e.currentTarget)}>
        {items}
      </div>
      <button className="icon-btn new-tab-btn" title={tx("New tab (Ctrl+T)")} onClick={() => void api.call("tabs.create")}>
        <IconPlus size={16} />
      </button>
      <div className="strip-drag" />
      {onOrganize && state.tabs.length > 1 && (
        <button className="icon-btn organize-btn" title={tx("Organize tabs (Ctrl+Shift+O)")} onClick={onOrganize}>
          <IconSparkle size={15} />
        </button>
      )}
    </div>
  );
}

function Tab({
  tab,
  color,
  hint,
  onDragOver,
  onDrop,
  onMouseClose,
}: {
  tab: TabView;
  color: string | undefined;
  hint: "before" | "after" | null;
  onDragOver: (e: DragEvent<HTMLDivElement>) => void;
  onDrop: (e: DragEvent<HTMLDivElement>) => void;
  /** Told before a mouse close (close button or middle click), with the closing tab's element. */
  onMouseClose: (tabElement: HTMLElement) => void;
}) {
  const api = chromeApi();
  const close = (e: MouseEvent): void => {
    e.stopPropagation();
    if (!closesOnClick(e.detail)) return;
    const element = (e.currentTarget as HTMLElement).closest<HTMLElement>(".tab");
    if (element && !tab.pinned) onMouseClose(element);
    void api.call("tabs.close", tab.id);
  };
  const classes = [
    "tab",
    tab.active ? "active" : "",
    tab.pinned ? "pinned" : "",
    color ? "grouped" : "",
    tab.agentControlled ? "agent" : "",
    tab.needsYou ? "needs-you" : "",
    tab.sleeping ? "sleeping" : "",
    tab.inSplit ? "in-split" : "",
    tab.selected ? "selected" : "",
    hint ? `drop-${hint}` : "",
  ].join(" ");

  return (
    <div
      className={classes}
      data-tab-id={tab.id}
      role="tab"
      aria-selected={tab.active}
      title={tabTooltip(tab)}
      style={{ "--group-color": color } as CSSProperties}
      draggable
      onDragStart={(e) => startTabDrag(e, tab.id)}
      onDragEnd={(e) => endTabDrag(e, tab.id)}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onMouseDown={(e) => {
        if (e.button === 0) selectOnPress(tab, e);
      }}
      onClick={(e) => selectOnClick(tab, e)}
      onAuxClick={(e) => {
        if (e.button === 1) close(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        void api.call("ui.tabMenu", tab.id, e.clientX, e.clientY);
      }}
    >
      <span className="tab-icon">
        {tab.loading ? <span className="spinner" /> : <Favicon url={tab.url} src={tab.faviconUrl} />}
        <ContainerMark tab={tab} />
      </span>
      {!tab.pinned && <span className="tab-title">{tab.title || tab.url}</span>}
      {tab.audible && <IconVolume size={14} className="tab-audio" />}
      {tab.agentControlled && <span className="ai-badge">{tx("AI")}</span>}
      {!tab.pinned && (
        <button className="tab-close" title={tx("Close tab")} onMouseDown={(e) => e.stopPropagation()} onClick={close}>
          <IconClose size={20} />
        </button>
      )}
    </div>
  );
}

// --------------------------------------------------------------- vertical sidebar

function VerticalTabStrip({
  state,
  onEditGroup,
}: {
  state: WindowState;
  onEditGroup: (groupId: string, rect: DOMRect) => void;
}) {
  const api = chromeApi();
  const [hint, setHint] = useState<DropHint>(null);
  const collapsed = state.sidebarCollapsed;
  const pinned = state.tabs.filter((t) => t.pinned);
  const rows = buildStripRows(
    state.tabs.filter((t) => !t.pinned).map((t) => ({ id: t.id, pinned: t.pinned, ...(t.groupId ? { groupId: t.groupId } : {}), active: t.active })),
    state.groups,
  );
  const tabById = new Map(state.tabs.map((t) => [t.id, t]));
  const needYou = groupsNeedingYou(state.tabs, state.groups);

  // Only when the active tab or the sidebar's shape changes: the person scrolls this list themselves.
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    list.current?.querySelector(".v-tab.active")?.scrollIntoView({ block: "nearest" });
  }, [state.activeTabId, collapsed]);

  const sideOf = (e: DragEvent<HTMLElement>): "before" | "after" => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY < rect.top + rect.height / 2 ? "before" : "after";
  };
  const onTabDragOver = (e: DragEvent<HTMLElement>, id: string): void => {
    if (!e.dataTransfer.types.includes(TAB_MIME)) return;
    e.preventDefault();
    e.stopPropagation();
    const side = sideOf(e);
    if (hint?.id !== id || hint.side !== side) setHint({ id, side });
  };
  const onTabDrop = (e: DragEvent<HTMLElement>, overId: string): void => {
    e.preventDefault();
    e.stopPropagation();
    setHint(null);
    const dragged = e.dataTransfer.getData(TAB_MIME);
    if (!dragged || dragged === overId) return;
    const target = dropTarget(state, dragged, overId, sideOf(e));
    if (target) void api.call("tabs.move", dragged, target.toIndex, target.groupId);
  };

  return (
    <div
      ref={list}
      className={`v-tabs ${collapsed ? "collapsed" : ""}`}
      role="tablist"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes(TAB_MIME)) e.preventDefault();
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHint(null);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setHint(null);
        const dragged = e.dataTransfer.getData(TAB_MIME);
        if (dragged) void api.call("tabs.move", dragged, state.tabs.length, null);
      }}
    >
      {pinned.length > 0 && (
        <div className="v-pinned">
          {pinned.map((tab) => (
            <VTab key={tab.id} tab={tab} dark={state.dark} hint={hint?.id === tab.id ? hint.side : null} onDragOver={onTabDragOver} onDrop={onTabDrop} />
          ))}
        </div>
      )}
      {rows.map((row) => {
        if (row.type === "group") {
          const color = groupColor(row.group, state.dark);
          const count = row.members.length;
          return (
            <div
              key={`g-${row.group.id}`}
              data-group-id={row.group.id}
              className={`v-group ${row.group.collapsed ? "collapsed" : ""} ${needYou.has(row.group.id) ? "needs-you" : ""}`}
              style={{ "--group-color": color } as CSSProperties}
              title={needYou.has(row.group.id) ? tx("An AI agent needs you in this group") : row.group.title || tx("Unnamed group")}
              onClick={() => void api.call("groups.update", row.group.id, { collapsed: !row.group.collapsed })}
              onContextMenu={(e) => {
                e.preventDefault();
                onEditGroup(row.group.id, e.currentTarget.getBoundingClientRect());
              }}
            >
              <span className="v-group-caret">{row.group.collapsed ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}</span>
              <span className="v-group-dot" />
              <span className="v-group-title">{row.group.title || tx("Group")}</span>
              <span className="v-group-count">{count}</span>
            </div>
          );
        }
        const tab = tabById.get(row.tab.id);
        if (!tab) return null;
        return (
          <VTab
            key={tab.id}
            tab={tab}
            dark={state.dark}
            grouped={Boolean(row.group)}
            color={groupColor(row.group, state.dark)}
            hint={hint?.id === tab.id ? hint.side : null}
            onDragOver={onTabDragOver}
            onDrop={onTabDrop}
          />
        );
      })}
      <button className="v-newtab" title={tx("New tab (Ctrl+T)")} onClick={() => void api.call("tabs.create")}>
        <IconPlus size={16} />
        {!collapsed && <span>{tx("New tab")}</span>}
      </button>
    </div>
  );
}

function VTab({
  tab,
  dark,
  grouped,
  color,
  hint,
  onDragOver,
  onDrop,
}: {
  tab: TabView;
  dark: boolean;
  grouped?: boolean;
  color?: string | undefined;
  hint: "before" | "after" | null;
  onDragOver: (e: DragEvent<HTMLElement>, id: string) => void;
  onDrop: (e: DragEvent<HTMLElement>, id: string) => void;
}) {
  const api = chromeApi();
  const close = (e: MouseEvent): void => {
    e.stopPropagation();
    if (closesOnClick(e.detail)) void api.call("tabs.close", tab.id);
  };
  const classes = [
    "v-tab",
    tab.active ? "active" : "",
    tab.pinned ? "pinned" : "",
    grouped ? "grouped" : "",
    tab.agentControlled ? "agent" : "",
    tab.needsYou ? "needs-you" : "",
    tab.sleeping ? "sleeping" : "",
    tab.inSplit ? "in-split" : "",
    tab.selected ? "selected" : "",
    hint ? `drop-${hint}` : "",
  ].join(" ");
  return (
    <div
      className={classes}
      data-tab-id={tab.id}
      role="tab"
      aria-selected={tab.active}
      title={tabTooltip(tab)}
      style={{ "--group-color": color } as CSSProperties}
      draggable
      onDragStart={(e) => startTabDrag(e, tab.id)}
      onDragEnd={(e) => endTabDrag(e, tab.id)}
      onDragOver={(e) => onDragOver(e, tab.id)}
      onDrop={(e) => onDrop(e, tab.id)}
      onMouseDown={(e) => {
        if (e.button === 0) selectOnPress(tab, e);
      }}
      onClick={(e) => selectOnClick(tab, e)}
      onAuxClick={(e) => {
        if (e.button === 1) close(e);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        void api.call("ui.tabMenu", tab.id, e.clientX, e.clientY);
      }}
    >
      <span className="tab-icon">
        {tab.loading ? <span className="spinner" /> : <Favicon url={tab.url} src={tab.faviconUrl} />}
        <ContainerMark tab={tab} />
      </span>
      {!tab.pinned && <span className="v-tab-title">{tab.title || tab.url}</span>}
      {tab.audible && <IconVolume size={13} className="tab-audio" />}
      {tab.agentControlled && <span className="ai-badge">{tx("AI")}</span>}
      {!tab.pinned && (
        <button className="tab-close" title={tx("Close tab")} onMouseDown={(e) => e.stopPropagation()} onClick={close}>
          <IconClose size={20} />
        </button>
      )}
    </div>
  );
}
