import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import "./dialogs.css";
import type { DialogView } from "../../shared/dialog";
import { chromeApi } from "../common/api";
import { t } from "../common/i18n";
import { IconEye, IconEyeOff, IconLock, IconSettings, IconSparkle } from "../common/icons";
import { answer, Buttons, DialogCard, Facts, GoToTab, type WideCard } from "./DialogCard";
import { DialogFiles, FilesSummary } from "./DialogFiles";
import { RequestBar, RequestModal } from "./RequestDialog";

/**
 * The window's question (main/dialogs.ts) as a modal over everything: Enter presses the default
 * button, Escape the cancel one. Clicking outside does nothing, as with the system's box. A field
 * that may not be empty keeps the dialog open, with its message under it, until it is filled.
 */
function QuestionModal({ view }: { view: DialogView }) {
  const [checked, setChecked] = useState(view.checkbox?.checked ?? false);
  const [value, setValue] = useState(view.input?.value ?? "");
  const [values, setValues] = useState(() => view.fields?.map((f) => f.value) ?? []);
  const [missing, setMissing] = useState<number | null>(null);
  const [revealed, setRevealed] = useState<number[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const fields = useRef<Array<HTMLInputElement | null>>([]);
  // The view is a new object on every state push: focus once per dialog, not on each push.
  const hasInput = Boolean(view.input);
  const fieldCount = view.fields?.length ?? 0;
  useEffect(() => {
    const first = hasInput ? input.current : fieldCount > 0 ? fields.current[0] : null;
    first?.focus();
    first?.select();
  }, [view.id, hasInput, fieldCount]);

  const press = (button: number): void => {
    if (button !== view.cancelId) {
      const empty = view.fields?.findIndex((f, i) => f.required !== undefined && !(values[i] ?? "").trim()) ?? -1;
      if (empty >= 0) {
        setMissing(empty);
        fields.current[empty]?.focus();
        return;
      }
    }
    answer(view, button, checked, value, view.fields ? values : undefined);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      press(view.cancelId);
    } else if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
      e.preventDefault();
      press(view.defaultId);
    }
  };

  const wide: WideCard | undefined =
    view.files?.length || view.facts?.length
      ? {
          label: view.files?.length ? t("Files to upload") : view.title,
          lead: (
            <>
              {view.facts?.length ? <Facts facts={view.facts} /> : null}
              {view.files?.length ? <FilesSummary files={view.files} /> : null}
            </>
          ),
        }
      : undefined;

  return (
    <DialogCard
      view={view}
      {...(wide ? { wide } : {})}
      onKeyDown={onKey}
      foot={
        <>
          {view.checkbox ? (
            <label className="dialog-check">
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              <span>{view.checkbox.label}</span>
            </label>
          ) : (
            <span />
          )}
          <div className="dialog-buttons">
            <Buttons view={view} focus onPress={press} />
          </div>
        </>
      }
    >
      {!view.facts?.length && view.message && view.message !== view.title ? (
        <p className="dialog-message" id={`dialog-message-${view.id}`}>
          {view.message}
        </p>
      ) : (
        <span id={`dialog-message-${view.id}`} hidden>
          {view.message === view.title ? null : view.message}
        </span>
      )}
      {view.detail ? <p className="dialog-detail">{view.detail}</p> : null}
      {view.files?.length ? <DialogFiles files={view.files} /> : null}
      {view.settingsHint ? (
        <p className="dialog-settings-hint">
          <IconSettings size={14} />
          <span>{view.settingsHint.text}</span>
          <button
            type="button"
            className="dialog-settings-link"
            data-dialog-settings={view.settingsHint.section}
            onClick={() => void chromeApi().call("tabs.openUrl", `corvus://settings/#${encodeURIComponent(view.settingsHint?.section ?? "")}`, "new-tab")}
          >
            {t("Open settings")}
          </button>
        </p>
      ) : null}
      {view.input && (
        <input
          ref={input}
          className="input dialog-input"
          value={value}
          placeholder={view.input.placeholder}
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
        />
      )}
      {view.choices?.length ? (
        <div className="dialog-choices" role="list">
          {view.choices.map((choice, i) => (
            <button
              key={i}
              type="button"
              role="listitem"
              className="dialog-choice"
              data-dialog-choice={i}
              onClick={() => answer(view, view.defaultId, checked, value, view.fields ? values : undefined, i)}
            >
              <IconLock size={15} />
              <span className="dialog-choice-label">{choice.label}</span>
              {choice.detail ? <span className="dialog-choice-detail">{choice.detail}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {view.fields?.map((field, i) => (
        <label key={i} className="dialog-field">
          <span className="dialog-field-label">{field.label}</span>
          <span className={field.secret ? "dialog-secret" : "dialog-plain"}>
            <input
              ref={(el) => {
                fields.current[i] = el;
              }}
              className="input"
              type={field.secret && !revealed.includes(i) ? "password" : "text"}
              value={values[i] ?? ""}
              placeholder={field.placeholder}
              spellCheck={false}
              autoComplete="off"
              data-dialog-field={i}
              aria-invalid={missing === i || undefined}
              onChange={(e) => {
                const next = [...values];
                next[i] = e.target.value;
                setValues(next);
                if (missing === i) setMissing(null);
              }}
            />
            {field.secret ? (
              <button
                type="button"
                className="icon-btn dialog-eye"
                data-dialog-reveal={i}
                aria-label={revealed.includes(i) ? t("Hide password") : t("Show password")}
                title={revealed.includes(i) ? t("Hide password") : t("Show password")}
                onClick={(e) => {
                  e.preventDefault();
                  setRevealed((r) => (r.includes(i) ? r.filter((x) => x !== i) : [...r, i]));
                }}
              >
                {revealed.includes(i) ? <IconEyeOff size={16} /> : <IconEye size={16} />}
              </button>
            ) : null}
          </span>
          {missing === i && field.required ? (
            <span className="dialog-field-error" role="alert">
              {field.required}
            </span>
          ) : null}
        </label>
      ))}
    </DialogCard>
  );
}

/** The window's modal: an agent's request that has a lot to read, or any other question. */
export function DialogModal({ view }: { view: DialogView }) {
  return view.foldable ? <RequestModal view={view} /> : <QuestionModal view={view} />;
}

/**
 * Questions that leave the page usable (an AI agent asks for a hand in it), as bars under the toolbar.
 * A bar about a tab that is not the active one offers to go to it, which does not answer it.
 */
export function DialogBars({ bars, activeTabId }: { bars: DialogView[]; activeTabId: string | null }) {
  return (
    <>
      {bars.map((view) => {
        const Bar = view.foldable ? RequestBar : DialogBar;
        return <Bar key={view.id} view={view} activeTabId={activeTabId} />;
      })}
    </>
  );
}

function DialogBar({ view, activeTabId }: { view: DialogView; activeTabId: string | null }) {
  return (
    <div className={`dialog-bar tone-${view.tone}`} role="status" data-dialog-bar={view.id}>
      <span className="dialog-glyph" aria-hidden>
        <IconSparkle size={15} />
      </span>
      <div className="grow dialog-bar-text">
        <strong>{view.message}</strong>
        {view.detail ? <span className="dialog-bar-detail">{view.detail}</span> : null}
      </div>
      <GoToTab view={view} activeTabId={activeTabId} />
      <Buttons view={view} focus={false} onPress={(button) => answer(view, button, false, "")} />
    </div>
  );
}
