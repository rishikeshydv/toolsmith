"use client";

import { useMemo, useState } from "react";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "@/shared/tool-definition";
import { lintTool } from "@/shared/tool-lint";
import {
  blankForm,
  blankInput,
  fromForm,
  pathPlaceholders,
  SIMPLE_TYPES,
  toForm,
  type InputLocation,
  type InputRow,
  type InputType,
  type Method,
  type ToolForm,
} from "@/shared/tool-form";

const METHODS: Method[] = [
  "get",
  "post",
  "put",
  "patch",
  "delete",
  "head",
  "options",
  "trace",
];

interface Props {
  /** The tool being edited, or null to build a new one. */
  initial: ToolDefinition | null;
  /** Secrets in the workspace that the tool can use. Only names and types. */
  secrets: { name: string; type: string }[];
  submitLabel: string;
  busy?: boolean;
  /** An error from the server to show next to the form. */
  serverError?: string | null;
  onSubmit: (definition: Record<string, unknown>) => void;
}

/**
 * A form for building or editing a tool without writing JSON. Problems that
 * would stop it saving, and tips about weak spots, update as you type; both
 * come from the same shared rules the server uses.
 */
export function ToolEditor({
  initial,
  secrets,
  submitLabel,
  busy,
  serverError,
  onSubmit,
}: Props) {
  const [form, setForm] = useState<ToolForm>(() =>
    initial ? toForm(initial) : blankForm(),
  );
  const isRest = form.executionType === "rest";

  const patch = (changes: Partial<ToolForm>) =>
    setForm((f) => ({ ...f, ...changes }));
  const patchRow = (key: string, changes: Partial<InputRow>) =>
    setForm((f) => ({
      ...f,
      inputs: f.inputs.map((r) => (r.key === key ? { ...r, ...changes } : r)),
    }));

  const built = useMemo(() => fromForm(form), [form]);
  const checked = useMemo(() => toolDefinitionSchema.safeParse(built), [built]);
  const problems = checked.success
    ? []
    : checked.error.issues.map((i) =>
        i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message,
      );
  const tips = checked.success ? lintTool(checked.data) : [];

  const missingPathInputs = pathPlaceholders(form.path).filter(
    (p) => !form.inputs.some((r) => r.name.trim() === p),
  );

  function addPathInputs() {
    setForm((f) => ({
      ...f,
      inputs: [
        ...f.inputs,
        ...missingPathInputs.map((name) => ({
          ...blankInput("path"),
          name,
          required: true,
        })),
      ],
    }));
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(built);
      }}
    >
      <label>
        Name
        <input
          value={form.name}
          onChange={(e) => patch({ name: e.target.value })}
          placeholder="get_order"
          aria-label="Tool name"
        />
      </label>
      <label>
        Description (what it does, when to use it, what it returns)
        <textarea
          style={{ minHeight: 70 }}
          value={form.description}
          onChange={(e) => patch({ description: e.target.value })}
          aria-label="Tool description"
        />
      </label>

      {isRest ? (
        <fieldset>
          <legend>Request</legend>
          <div className="row">
            <select
              value={form.method}
              onChange={(e) => patch({ method: e.target.value as Method })}
              aria-label="HTTP method"
            >
              {METHODS.map((m) => (
                <option key={m} value={m}>
                  {m.toUpperCase()}
                </option>
              ))}
            </select>
            <input
              style={{ flex: 1 }}
              value={form.serverUrl}
              onChange={(e) => patch({ serverUrl: e.target.value })}
              placeholder="https://api.example.com/v1"
              aria-label="Base URL"
            />
            <input
              style={{ flex: 1 }}
              value={form.path}
              onChange={(e) => patch({ path: e.target.value })}
              placeholder="/orders/{orderId}"
              aria-label="Path"
            />
          </div>
          <label>
            Authentication
            <select
              value={form.authRef ?? ""}
              onChange={(e) =>
                patch({
                  authRef: e.target.value === "" ? null : e.target.value,
                })
              }
              aria-label="Authentication"
            >
              <option value="">None</option>
              {secrets.map((s) => (
                <option key={s.name} value={`secret:${s.name}`}>
                  {s.name} ({s.type})
                </option>
              ))}
            </select>
          </label>
          <span className="muted">
            Credentials are kept in the vault. The tool stores only the
            secret&apos;s name.
          </span>
        </fieldset>
      ) : (
        <p className="muted">
          Python tool
          {form.preservedSource?.kind === "python"
            ? ` (${form.preservedSource.file} → ${form.preservedSource.function})`
            : ""}
          . Name, description and inputs can be edited here; the code comes from
          the imported file.
        </p>
      )}

      <fieldset>
        <legend>Inputs</legend>
        {form.inputs.length === 0 && <p className="muted">No inputs yet.</p>}
        {form.inputs.map((row) => (
          <div className="input-row" key={row.key}>
            <div className="row">
              <input
                value={row.name}
                onChange={(e) => patchRow(row.key, { name: e.target.value })}
                placeholder="name"
                aria-label="Input name"
              />
              <select
                value={row.type}
                onChange={(e) =>
                  patchRow(row.key, { type: e.target.value as InputType })
                }
                aria-label="Input type"
              >
                {SIMPLE_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
                <option value="custom">custom (JSON)</option>
              </select>
              {isRest && (
                <select
                  value={row.location}
                  onChange={(e) =>
                    patchRow(row.key, {
                      location: e.target.value as InputLocation,
                    })
                  }
                  aria-label="Where the input goes"
                >
                  <option value="path">in the path</option>
                  <option value="query">in the query</option>
                  <option value="body">is the body</option>
                </select>
              )}
              <label className="inline">
                <input
                  type="checkbox"
                  checked={row.required || row.location === "path"}
                  disabled={row.location === "path"}
                  onChange={(e) =>
                    patchRow(row.key, { required: e.target.checked })
                  }
                />
                required
              </label>
              <button
                type="button"
                onClick={() =>
                  setForm((f) => ({
                    ...f,
                    inputs: f.inputs.filter((r) => r.key !== row.key),
                  }))
                }
                aria-label="Remove input"
              >
                ✕
              </button>
            </div>
            <input
              value={row.description}
              onChange={(e) =>
                patchRow(row.key, { description: e.target.value })
              }
              placeholder="What this input is, with an example"
              aria-label="Input description"
            />
            {row.type === "custom" && (
              <textarea
                style={{ minHeight: 80 }}
                defaultValue={JSON.stringify(row.schema, null, 2)}
                aria-label="Input schema as JSON"
                onBlur={(e) => {
                  try {
                    const parsed: unknown = JSON.parse(e.target.value);
                    if (
                      typeof parsed === "object" &&
                      parsed !== null &&
                      !Array.isArray(parsed)
                    ) {
                      patchRow(row.key, {
                        schema: parsed as Record<string, unknown>,
                      });
                    }
                  } catch {
                    /* keep the previous schema until the JSON is valid */
                  }
                }}
              />
            )}
          </div>
        ))}
        <div className="row">
          <button
            type="button"
            onClick={() =>
              setForm((f) => ({
                ...f,
                inputs: [...f.inputs, blankInput(isRest ? "query" : "none")],
              }))
            }
          >
            Add input
          </button>
          {isRest && missingPathInputs.length > 0 && (
            <button type="button" onClick={addPathInputs}>
              Add {missingPathInputs.map((p) => `{${p}}`).join(", ")} from the
              path
            </button>
          )}
        </div>
      </fieldset>

      {problems.length > 0 && (
        <div className="error" role="alert" aria-label="Problems">
          <strong>To fix before saving:</strong>
          {problems.map((p, i) => (
            <div key={i}>{p}</div>
          ))}
        </div>
      )}
      {tips.length > 0 && (
        <div className="tips" aria-label="Tips">
          <strong>Tips to make this tool easier for a model to use:</strong>
          {tips.map((t, i) => (
            <div key={i}>
              <code>{t.field}</code> {t.message}
            </div>
          ))}
        </div>
      )}
      {serverError && <p className="error">{serverError}</p>}

      <button type="submit" disabled={busy || problems.length > 0}>
        {busy ? "Saving…" : submitLabel}
      </button>
    </form>
  );
}
