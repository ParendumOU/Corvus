import type { KeyboardEvent, ReactNode, Ref } from "react";
import type { DialogFact, DialogView } from "../../shared/dialog";
import { chromeApi } from "../common/api";
import { t } from "../common/i18n";
import { IconAgent, IconGlobe, IconShield, IconSparkle } from "../common/icons";
import { UntrustedText } from "./DialogFiles";

export function answer(view: DialogView, button: number, checked: boolean, value: string, values?: string[], choice?: number): void {
  void chromeApi().call("dialog.answer", view.id, button, checked, value, values, choice);
}

/** Buttons in order; the default one is the primary, a destructive one is red. */
export function Buttons({ view, focus, onPress }: { view: DialogView; focus: boolean; onPress: (button: number) => void }) {
  return (
    <>
      {view.buttons.map((label, i) => (
        <button
          key={i}
          type="button"
          autoFocus={focus && i === view.defaultId && !view.input && !view.fields?.length}
          className={`btn ${i === view.dangerId ? "danger-solid" : i === view.defaultId ? "primary" : ""}`}
          data-dialog-button={i}
          onClick={() => onPress(i)}
        >
          {label}
        </button>
      ))}
    </>
  );
}

export interface WideCard {
  /** What the scrolling body holds, for screen readers. */
  label: string;
  /** Stays in view between the title and the body. */
  lead?: ReactNode;
  className?: string;
  /** At the end of the title's row. */
  action?: ReactNode;
  cardRef?: Ref<HTMLDivElement>;
  bodyRef?: Ref<HTMLDivElement>;
}

/**
 * The card of a question over the window. `wide` is for one with a lot to read: a wider card, never
 * taller than the window, whose title, lead and foot stay in view while its body scrolls.
 */
export function DialogCard({ view, wide, onKeyDown, foot, children }: { view: DialogView; wide?: WideCard; onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void; foot: ReactNode; children: ReactNode }) {
  return (
    <div className={`dialog-layer${wide ? " wide" : ""}`} onMouseDown={(e) => e.stopPropagation()}>
      <div
        key={view.id}
        ref={wide?.cardRef}
        className={`dialog-card tone-${view.tone}${wide?.className ? ` ${wide.className}` : ""}`}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={`dialog-title-${view.id}`}
        aria-describedby={`dialog-message-${view.id}`}
        onKeyDown={onKeyDown}
      >
        <div className="dialog-head">
          {view.icon ? (
            <img className="dialog-icon" src={view.icon} alt="" width={32} height={32} />
          ) : (
            <span className="dialog-glyph" aria-hidden>
              {view.tone === "warning" || view.tone === "danger" ? <IconShield size={18} /> : <IconSparkle size={18} />}
            </span>
          )}
          <div className="dialog-titles">
            <h2 id={`dialog-title-${view.id}`}>{view.title}</h2>
            {view.origin ? <div className="dialog-origin">{t("A page asks: {host}", { host: view.origin })}</div> : null}
          </div>
          {wide?.action}
        </div>
        {wide?.lead}
        {wide ? (
          <div ref={wide.bodyRef} className="dialog-body" role="region" aria-label={wide.label} tabIndex={0}>
            {children}
          </div>
        ) : (
          children
        )}
        <div className="dialog-foot">{foot}</div>
      </div>
    </div>
  );
}

/** Who asks and what for, each on a line of its own. */
export function Facts({ facts }: { facts: DialogFact[] }) {
  return (
    <dl className="dialog-facts">
      {facts.map((fact, i) => (
        <div key={i} className="dialog-fact" data-dialog-fact={fact.icon}>
          {fact.icon === "agent" ? <IconAgent size={16} /> : <IconGlobe size={16} />}
          <dt>{fact.label}</dt>
          <dd>
            <UntrustedText text={fact.value} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** In a bar about a tab that is not the active one: goes to it, without answering. */
export function GoToTab({ view, activeTabId }: { view: DialogView; activeTabId: string | null }) {
  if (!view.tabId || view.tabId === activeTabId) return null;
  return (
    <button type="button" className="btn" data-dialog-goto onClick={() => void chromeApi().call("tabs.activate", view.tabId!)}>
      {t("Go to tab")}
    </button>
  );
}
