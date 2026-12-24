import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { UserActionBlock } from "@corvus/shared";
import { formBlocks, formBlockValue, type DialogView, type FormBlock } from "../../shared/dialog";
import { visibleLines, visibleText } from "../../shared/dialog-files";
import { chromeApi } from "../common/api";
import { t } from "../common/i18n";
import { IconCheck, IconCopy, IconMinus, IconSparkle } from "../common/icons";
import { answer, Buttons, DialogCard, Facts, GoToTab } from "./DialogCard";
import { UntrustedLines, UntrustedText, Warning } from "./DialogFiles";

/** A click this soon after the modal opened was meant for what was there before it. */
const ARRIVAL_MS = 500;
const COPIED_MS = 1500;

/** What the person typed in each open request, kept while its modal is not on screen. */
const drafts = new Map<string, string[]>();

/** Forgets what was typed in the requests that are over. */
export function keepDrafts(open: readonly DialogView[]): void {
  for (const id of drafts.keys()) if (!open.some((view) => view.id === id)) drafts.delete(id);
}

function fold(view: DialogView, folded: boolean): void {
  void chromeApi().call("dialog.fold", view.id, folded);
}

const isTextField = (el: Element | null): el is HTMLElement => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

/**
 * The modal's keyboard. It takes the focus when the main process says so (takesKeyboard), except from
 * a text field of Corvus's UI, which keeps it until the person leaves it. Tab stays in the card,
 * Escape folds it, and once it closes the page gets the keyboard back.
 */
function useKeyboard(view: DialogView, close: () => void) {
  const card = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const takes = view.takesKeyboard === true;
  const latest = useRef({ takes, close });
  latest.current = { takes, close };

  useEffect(() => {
    const at = document.activeElement;
    if (!takes || card.current?.contains(at)) return;
    if (!isTextField(at)) {
      body.current?.focus({ preventScroll: true });
      return;
    }
    const left = (): void => {
      // Another app took the keyboard: the field gets it back with the window.
      if (document.activeElement === at) return;
      at.removeEventListener("blur", left);
      setTimeout(() => {
        if (isTextField(document.activeElement)) return;
        body.current?.focus({ preventScroll: true });
        void chromeApi().call("dialog.keyboard", view.id, true);
      });
    };
    at.addEventListener("blur", left);
    return () => at.removeEventListener("blur", left);
  }, [view.id, takes]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent): void => {
      const at = document.activeElement;
      const inside = card.current?.contains(at) === true;
      if (e.isComposing || (!inside && !(latest.current.takes && at === document.body))) return;
      if (e.key === "Escape") {
        e.preventDefault();
        latest.current.close();
      } else if (e.key === "Tab") {
        const stops = [...(card.current?.querySelectorAll<HTMLElement>('button, input, select, textarea, [tabindex="0"]') ?? [])];
        const next = !inside ? body.current : e.shiftKey && at === stops[0] ? stops.at(-1) : !e.shiftKey && at === stops.at(-1) ? stops[0] : null;
        if (!next) return;
        e.preventDefault();
        next.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useLayoutEffect(() => {
    const own = card.current;
    return () => {
      const at = document.activeElement;
      if (own?.contains(at) || (latest.current.takes && at === document.body)) void chromeApi().call("dialog.keyboard", view.id, false);
    };
  }, [view.id]);

  return { card, body };
}

/** An AI agent's request with a lot to read or to fill in, over its tab. Only its buttons answer it. */
export function RequestModal({ view }: { view: DialogView }) {
  const blocks = view.blocks ?? [];
  const form = formBlocks(blocks);
  const [values, setValues] = useState(() => drafts.get(view.id) ?? form.map(formBlockValue));
  const [missing, setMissing] = useState<string | null>(null);
  const [openedAt] = useState(() => performance.now());
  const { card, body } = useKeyboard(view, () => fold(view, true));

  const setValue = (block: FormBlock, value: string): void => {
    const next = values.map((v, i) => (form[i] === block ? value : v));
    drafts.set(view.id, next);
    setValues(next);
    if (missing === block.name) setMissing(null);
  };
  const valueOf = (block: FormBlock): string => values[form.indexOf(block)] ?? "";
  const press = (button: number): void => {
    if (performance.now() - openedAt < ARRIVAL_MS) return;
    if (button !== view.cancelId) {
      const empty = form.find((b) => b.kind !== "checkbox" && b.required && !valueOf(b).trim());
      if (empty) {
        setMissing(empty.name);
        card.current?.querySelector<HTMLElement>(`[data-dialog-block="${CSS.escape(empty.name)}"]`)?.focus();
        return;
      }
    }
    answer(view, button, false, "", form.length > 0 ? values : undefined);
  };

  return (
    <DialogCard
      view={view}
      wide={{
        label: t("What the AI agent asks for"),
        className: "request-card",
        cardRef: card,
        bodyRef: body,
        lead: view.facts ? <Facts facts={view.facts} /> : null,
        action: (
          <button type="button" className="btn small dialog-minimize" data-dialog-minimize title={t("Minimize (Esc): it stays open in a bar, without answering")} onClick={() => fold(view, true)}>
            <IconMinus size={14} />
            {t("Minimize")}
          </button>
        ),
      }}
      foot={
        <div className="dialog-buttons">
          <Buttons view={view} focus={false} onPress={press} />
        </div>
      }
    >
      <div className="request-body">
        <span id={`dialog-message-${view.id}`} hidden>
          {view.message}
        </span>
        <Prose text={view.detail ?? ""} />
        {blocks.map((block, i) =>
          "name" in block ? (
            <Field key={i} block={block} value={valueOf(block)} missing={missing === block.name} onChange={(value) => setValue(block, value)} onEnter={() => press(view.defaultId)} />
          ) : (
            <Reading key={i} view={view} block={block} index={i} />
          ),
        )}
      </div>
    </DialogCard>
  );
}

/** Paragraphs as the agent wrote them; spaces left at the end of a line change nothing here. */
function Prose({ text }: { text: string }) {
  const paragraphs = text
    .replace(/[ \t]+(?=\r?\n|$)/g, "")
    .split(/(?:\r?\n){2,}/)
    .filter(Boolean);
  return (
    <div className="request-text">
      {paragraphs.map((paragraph, i) => (
        <p key={i}>
          <UntrustedLines text={paragraph} />
        </p>
      ))}
    </div>
  );
}

function Reading({ view, block, index }: { view: DialogView; block: Exclude<UserActionBlock, FormBlock>; index: number }) {
  switch (block.kind) {
    case "text":
      return <Prose text={block.text} />;
    case "steps":
      return (
        <ol className="request-steps" role="list">
          {block.items.map((item, i) => (
            <li key={i}>
              <span>
                <UntrustedLines text={item} />
              </span>
            </li>
          ))}
        </ol>
      );
    case "copy":
      return <CopyValue view={view} label={block.label} value={block.value} index={index} />;
  }
}

/** A value to paste elsewhere, whole. The main process copies it, exactly as the agent gave it. */
function CopyValue({ view, label, value, index }: { view: DialogView; label: string | undefined; value: string; index: number }) {
  const [copied, setCopied] = useState(false);
  const labelId = useId();
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async (): Promise<void> => {
    await chromeApi().call("dialog.copy", view.id, index);
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), COPIED_MS);
  };
  return (
    <div className="request-copy" role="group" aria-labelledby={labelId}>
      <div className="request-copy-head">
        <span className="dialog-field-label" id={labelId}>
          {label ? <UntrustedText text={label} /> : t("Text to copy")}
        </span>
        <button type="button" className="btn small" data-dialog-copy={index} aria-describedby={labelId} onClick={() => void copy()}>
          {copied ? <IconCheck size={14} /> : <IconCopy size={14} />}
          <span aria-live="polite">{copied ? t("Copied") : t("Copy")}</span>
        </button>
      </div>
      <code>
        <UntrustedLines text={value} />
      </code>
      {hidesLines(value) ? <Warning text={t("Hidden characters or extra spaces, marked in this text, are copied too.")} /> : null}
    </div>
  );
}

const hidesLines = (text: string): boolean => visibleLines(text).some((parts) => parts.some((part) => !("text" in part)));

interface FieldProps {
  block: FormBlock;
  value: string;
  missing: boolean;
  onChange: (value: string) => void;
  onEnter: () => void;
}

function Field({ block, value, missing, onChange, onEnter }: FieldProps) {
  const common = { "data-dialog-block": block.name, "aria-invalid": missing || undefined };
  if (block.kind === "checkbox") {
    return (
      <label className="dialog-check">
        <input type="checkbox" checked={value === "true"} {...common} onChange={(e) => onChange(String(e.target.checked))} />
        <span>
          <UntrustedText text={block.label} />
        </span>
      </label>
    );
  }
  let control: ReactNode;
  if (block.kind === "select") {
    control = (
      <select className="input" value={value} required={block.required} {...common} onChange={(e) => onChange(e.target.value)}>
        {block.value === undefined ? <option value="">{t("Choose one")}</option> : null}
        {block.options.map((option) => (
          <option key={option} value={option}>
            {visibleText(option)}
          </option>
        ))}
      </select>
    );
  } else {
    const text = { className: "input", value, placeholder: visibleText(block.placeholder ?? ""), required: block.required, spellCheck: false, ...common };
    const onKeyDown = (e: KeyboardEvent<HTMLInputElement>): void => {
      if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
      e.preventDefault();
      onEnter();
    };
    control = block.multiline ? (
      <textarea rows={3} {...text} onChange={(e) => onChange(e.target.value)} />
    ) : (
      <input autoComplete="off" {...text} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} />
    );
  }
  return (
    <label className="dialog-field">
      <span className="dialog-field-label">
        <UntrustedText text={block.label} />
      </span>
      {control}
      {missing ? (
        <span className="dialog-field-error" role="alert">
          {t("Fill this in")}
        </span>
      ) : null}
    </label>
  );
}

/**
 * The request folded into a bar: another tab is on screen, another question is up, or the person
 * minimized it to use the page. Once read, one with nothing to fill in can be finished from here.
 */
export function RequestBar({ view, activeTabId }: { view: DialogView; activeTabId: string | null }) {
  const here = view.tabId === activeTabId;
  const finish = here && view.seen && formBlocks(view.blocks).length === 0 && view.buttons.length === 2;
  return (
    <div className={`dialog-bar request tone-${view.tone}`} role="status" data-dialog-bar={view.id}>
      <span className="dialog-glyph" aria-hidden>
        <IconSparkle size={15} />
      </span>
      <div className="grow dialog-bar-text">
        <strong>{view.message}</strong>
        <span className="dialog-bar-detail folded">
          <UntrustedText text={(view.detail ?? "").split(/\r?\n/)[0]!} />
        </span>
      </div>
      <button type="button" className="btn" data-dialog-button={view.cancelId} onClick={() => answer(view, view.cancelId, false, "")}>
        {view.buttons[view.cancelId]}
      </button>
      <GoToTab view={view} activeTabId={activeTabId} />
      {here ? (
        <button type="button" className={`btn${finish ? "" : " primary"}`} data-dialog-open onClick={() => fold(view, false)}>
          {t("Open")}
        </button>
      ) : null}
      {finish ? (
        <button type="button" className="btn primary" data-dialog-button={view.defaultId} onClick={() => answer(view, view.defaultId, false, "")}>
          {view.buttons[view.defaultId]}
        </button>
      ) : null}
    </div>
  );
}
