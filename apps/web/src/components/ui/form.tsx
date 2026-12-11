import * as React from "react";
import { Field as FieldLayout, FieldDescription, FieldError, FieldLabel, FieldSet } from "./field";
import { Alert, AlertDescription } from "./alert";

type FieldErrors = Record<string, string>;
const FormFields = React.createContext({ id: "", errors: {} as FieldErrors });

export function Form({
  children,
  className,
  onSave,
}: {
  children: React.ReactNode;
  className?: string;
  onSave: (form: HTMLFormElement) => Promise<void>;
}) {
  const id = React.useId();
  const [errors, setErrors] = React.useState<FieldErrors>({});
  const [labels, setLabels] = React.useState<Record<string, string>>({});
  const [busy, setBusy] = React.useState(false);
  const pending = React.useRef(false);
  const summary = React.useRef<HTMLDivElement>(null);

  const invalidNames = Object.keys(errors).filter(Boolean);
  const showSummary = Boolean(errors[""]) || invalidNames.length > 1;

  React.useEffect(() => {
    const names = Object.keys(errors);
    if (names.length > 1 || errors[""]) summary.current?.focus();
    else if (names.length) document.getElementById(`${id}-${names[0]}`)?.focus();
  }, [errors, id]);

  async function submit(event: React.SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    const invalid: FieldErrors = {};
    const fieldLabels: Record<string, string> = {};

    for (const field of Array.from(form.elements)) {
      if (!(field instanceof HTMLInputElement || field instanceof HTMLSelectElement || field instanceof HTMLTextAreaElement)) continue;
      if (!field.name || !field.willValidate) continue;
      fieldLabels[field.name] = field.labels?.[0]?.textContent?.trim() || field.name;
      if (field.required && field.type !== "file" && !field.value.trim()) {
        invalid[field.name] = "This field is required.";
      } else if (!field.validity.valid) {
        invalid[field.name] = field.validationMessage;
      }
    }

    setLabels(fieldLabels);
    setErrors(invalid);
    if (Object.keys(invalid).length) return;

    pending.current = true;
    setBusy(true);
    try {
      await onSave(form);
    } catch (error) {
      if (error instanceof FormValidationError) setErrors(error.fields);
      else setErrors({ "": "The request could not be completed. Check your connection and try again." });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return (
    <FormFields.Provider value={{ id, errors }}>
      <form noValidate onSubmit={submit} className={className}>
        {showSummary && (
          <Alert variant="destructive">
            <AlertDescription ref={summary} tabIndex={-1}>
              <p className="font-semibold">{errors[""] ?? "Check the highlighted fields."}</p>
              {invalidNames.length > 1 && (
                <ul className="mt-2 list-disc pl-4">
                  {Object.entries(errors).filter(([name]) => name).map(([name, message]) => (
                    <li key={name}>
                      <a className="underline" href={`#${id}-${name}`} onClick={(event) => {
                        event.preventDefault();
                        document.getElementById(`${id}-${name}`)?.focus();
                      }}>{labels[name] ?? name} — {message}</a>
                    </li>
                  ))}
                </ul>
              )}
            </AlertDescription>
          </Alert>
        )}
        {busy && <p className="text-sm text-muted-foreground" role="status">Working…</p>}
        <FieldSet disabled={busy} aria-busy={busy} className="min-w-0 gap-4">
          {children}
        </FieldSet>
      </form>
    </FormFields.Provider>
  );
}

class FormValidationError extends Error {
  constructor(readonly fields: FieldErrors) {
    super("Invalid form fields");
  }
}

export function validatePayload<T>(result: {
  success: true;
  data: T;
} | {
  success: false;
  error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
}): T {
  if (result.success) return result.data;
  const fields: FieldErrors = {};
  for (const issue of result.error.issues) {
    fields[String(issue.path[0] ?? "")] ??= issue.message;
  }
  throw new FormValidationError(fields);
}

export function Field({
  name,
  label,
  hint,
  children,
}: {
  name: string;
  label: string;
  hint?: string;
  children: React.ReactElement<React.InputHTMLAttributes<HTMLInputElement>>;
}) {
  const { id, errors } = React.useContext(FormFields);
  const fieldId = `${id}-${name}`;
  const error = errors[name];

  return (
    <FieldLayout data-invalid={Boolean(error)} className="gap-1.5">
      <FieldLabel htmlFor={fieldId}>{label}</FieldLabel>
      {React.cloneElement(children, {
        id: fieldId,
        name,
        "aria-invalid": error ? true : undefined,
        "aria-describedby": [hint && `${fieldId}-hint`, error && `${fieldId}-error`].filter(Boolean).join(" ") || undefined,
      })}
      {hint && <FieldDescription id={`${fieldId}-hint`}>{hint}</FieldDescription>}
      {error && <FieldError id={`${fieldId}-error`}>{error}</FieldError>}
    </FieldLayout>
  );
}

export function invalidField(name: string, message: string): never {
  throw new FormValidationError({ [name]: message });
}
