import { useState } from "react";

import type { Sep12Field } from "../api/types";

export interface Sep12IdentityFormProps {
  fields: Sep12Field[];
  existing: Record<string, unknown>;
  disabled?: boolean;
  onSave: (values: Record<string, string>) => Promise<void>;
}

function fieldInput(
  field: Sep12Field,
  value: string,
  onChange: (value: string) => void,
  disabled: boolean,
) {
  switch (field.type) {
    case "text":
      return (
        <label key={field.id} className="sep12-field">
          <span>
            {field.description}
            {field.required ? " (required)" : ""}
          </span>
          <input
            id={`sep12-${field.id}`}
            name={field.id}
            type="text"
            value={value}
            disabled={disabled}
            required={field.required}
            minLength={field.minLength}
            maxLength={field.maxLength}
            aria-invalid={field.required && value.trim() === ""}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
      );
    case "date":
      return (
        <label key={field.id} className="sep12-field">
          <span>
            {field.description}
            {field.required ? " (required)" : ""}
          </span>
          <input
            id={`sep12-${field.id}`}
            name={field.id}
            type="date"
            value={value}
            disabled={disabled}
            required={field.required}
            aria-invalid={field.required && value.trim() === ""}
            onChange={(event) => onChange(event.target.value)}
          />
        </label>
      );
    case "choice":
      return (
        <label key={field.id} className="sep12-field">
          <span>
            {field.description}
            {field.required ? " (required)" : ""}
          </span>
          <select
            id={`sep12-${field.id}`}
            name={field.id}
            value={value}
            disabled={disabled}
            required={field.required}
            aria-invalid={field.required && value.trim() === ""}
            onChange={(event) => onChange(event.target.value)}
          >
            <option value="">Select an option</option>
            {(field.options ?? []).map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      );
    case "binary":
      return (
        <div key={field.id} className="sep12-field sep12-field--binary">
          <span>
            {field.description || field.id}
            {field.required ? " (required)" : ""}
          </span>
          <span className="sep12-field__hint">
            Upload this document directly with the anchor. Pactly does not receive or store it.
          </span>
        </div>
      );
    default:
      return (
        <div key={field.id} className="sep12-field sep12-field--unsupported">
          <span>
            {field.description || field.id}
            {field.required ? " (required)" : ""}
          </span>
          <span className="sep12-field__hint">This field type is not supported here.</span>
        </div>
      );
  }
}

export function Sep12IdentityForm({
  fields,
  existing,
  disabled = false,
  onSave,
}: Sep12IdentityFormProps) {
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((field) => [field.id, String(existing[field.id] ?? "")])),
  );
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; isError: boolean } | undefined>();

  const answerableFields = fields.filter((field) => field.type === "text" || field.type === "date" || field.type === "choice");
  const missingRequired = answerableFields.filter(
    (field) => field.required && (draft[field.id] ?? "").trim() === "",
  );

  async function handleSave(): Promise<void> {
    if (!onSave) return;
    if (missingRequired.length > 0) {
      setNotice({
        text: `Answer ${missingRequired.map((field) => `"${field.description}"`).join(", ")} first.`,
        isError: true,
      });
      return;
    }
    setSaving(true);
    setNotice(undefined);
    try {
      const submitted = Object.fromEntries(answerableFields.map((field) => [field.id, draft[field.id] ?? ""]));
      await onSave(submitted);
      setNotice({ text: "Saved. Verifying your information\u2026", isError: false });
    } catch (error) {
      setNotice({
        text: error instanceof Error && error.message ? error.message : "Couldn't save. Try again.",
        isError: true,
      });
    } finally {
      setSaving(false);
    }
  }

  if (fields.length === 0) return null;

  const dirty = answerableFields.some((field) => (draft[field.id] ?? "") !== String(existing[field.id] ?? ""));
  const disabledFlag = saving || !dirty || missingRequired.length > 0;
  const fieldElements = fields.map((field) =>
    fieldInput(field, draft[field.id] ?? "", (value) => setDraft({ ...draft, [field.id]: value }), disabled),
  );

  return (
    <div className="booking-summary-note sep12-identity">
      <b>Information the anchor needs</b>
      <p>
        Before this deposit can proceed, the anchor needs to confirm your
        identity. Fill in the fields below -- Pactly never sees your
        documents or uploads, only whether the anchor accepts them.
      </p>
      <form onSubmit={(event) => { event.preventDefault(); void handleSave(); }}>
        {fieldElements}
        <button type="submit" className="button-secondary" disabled={disabledFlag}>
          {saving ? "Submitting\u2026" : "Submit information"}
        </button>
      </form>
      {notice && (
        <p className={notice.isError ? "escrow-lane__notice escrow-lane__notice--alert" : "escrow-lane__notice"} aria-live="polite">
          {notice.text}
        </p>
      )}
    </div>
  );
}

function isBlankAnswer(value: string): boolean {
  return value.trim() === "";
}

function dirtyCheck(fields: Sep12Field[], draft: Record<string, string>, existing: Record<string, unknown>): boolean {
  return fields.some((field) => (draft[field.id] ?? "") !== String(existing[field.id] ?? ""));
}
