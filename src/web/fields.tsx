/** @jsxImportSource hono/jsx */
/**
 * Form parts in Gambol markup: a labelled text field with its hint and
 * error, and the hidden fields forms carry.
 */
import { Icon } from "./icons";

/**
 * A Gambol field: label, input, optional hint and error. While the error
 * shows, the input is `aria-invalid` and described by both.
 *
 * @param props - the input's id, name, label, type and attributes
 * @returns the field
 */
export function TextField(props: {
  id: string;
  name: string;
  label: string;
  type: "email" | "password" | "text";
  value?: string;
  hint?: string;
  error?: string | null;
  autocomplete?: string;
  inputmode?: "numeric" | "email" | "text";
  required?: boolean;
  autofocus?: boolean;
}) {
  const hintId = props.hint ? `${props.id}-hint` : null;
  const errorId = props.error ? `${props.id}-error` : null;
  const describedBy = [hintId, errorId].filter(Boolean).join(" ");
  return (
    <div class="gambol-field">
      <label class="gambol-label" for={props.id}>
        {props.label}
      </label>
      <input
        class="gambol-input"
        id={props.id}
        name={props.name}
        type={props.type}
        value={props.value}
        autocomplete={props.autocomplete}
        inputmode={props.inputmode}
        required={props.required}
        autofocus={props.autofocus}
        aria-describedby={describedBy || undefined}
        aria-invalid={props.error ? "true" : undefined}
      />
      {props.hint ? (
        <span class="gambol-hint" id={hintId ?? undefined}>
          {props.hint}
        </span>
      ) : null}
      {props.error ? (
        <span class="gambol-error" id={errorId ?? undefined}>
          <Icon name="circle-alert" />
          {props.error}
        </span>
      ) : null}
    </div>
  );
}

/**
 * The hidden fields of a form: each non-null value becomes an input.
 *
 * @param props - field names and values
 * @returns the hidden inputs
 */
export function HiddenFields(props: { values: Record<string, string | null> }) {
  return (
    <>
      {Object.entries(props.values).map(([name, value]) =>
        value === null ? null : (
          <input type="hidden" name={name} value={value} />
        ),
      )}
    </>
  );
}
