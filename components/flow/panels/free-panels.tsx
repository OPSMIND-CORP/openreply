"use client";

import { Plus, Trash2 } from "lucide-react";
import type { FlowNode } from "@/lib/flows/graph";

type Shift = { prefix: "choice" | "rule"; removedIndex: number };

export type FreePanelProps = {
  node: FlowNode;
  isPromised: boolean;
  onPromisedChange(v: boolean): void;
  onChange(node: FlowNode, shift?: Shift): void;
  onRemove(): void;
  /** Phase-1 link blocks keep using the campaign's tracked links. */
  campaignLinks: { label: string; url: string }[];
  /** Errors for this block, from validateForPublish. */
  errors: string[];
};

const INPUT =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none";

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="block text-xs font-semibold text-foreground">{label}</label>
      {children}
      {hint && <p className="text-xs text-muted">{hint}</p>}
    </div>
  );
}

function Text({
  value,
  onChange,
  rows = 3,
  max = 640,
  placeholder,
}: {
  value: string;
  onChange(v: string): void;
  rows?: number;
  max?: number;
  placeholder?: string;
}) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      rows={rows}
      maxLength={max}
      placeholder={placeholder}
      className={`${INPUT} resize-none`}
    />
  );
}

function Line({
  value,
  onChange,
  placeholder,
  max,
  type = "text",
}: {
  value: string | number;
  onChange(v: string): void;
  placeholder?: string;
  max?: number;
  type?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      placeholder={placeholder}
      maxLength={max}
      className={INPUT}
    />
  );
}

function AddButton({ children, onClick, disabled }: { children: React.ReactNode; onClick(): void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground disabled:opacity-40"
    >
      <Plus className="h-3.5 w-3.5" />
      {children}
    </button>
  );
}

function RemoveRow({ onClick, label }: { onClick(): void; label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="grid h-9 w-9 shrink-0 place-items-center rounded-lg text-muted hover:bg-zinc-100 hover:text-error"
    >
      <Trash2 className="h-4 w-4" />
    </button>
  );
}

function Check({ checked, onChange, children }: { checked: boolean; onChange(v: boolean): void; children: React.ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border p-3 text-sm text-foreground">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
      <span>{children}</span>
    </label>
  );
}

function Tokens() {
  return <p className="text-xs text-muted">{"{username}"} personalizes the message.</p>;
}

export default function FreePanel(p: FreePanelProps) {
  const { node } = p;
  const set = (next: FlowNode, shift?: Shift) => p.onChange(next, shift);

  const body = (() => {
    switch (node.type) {
      case "message": {
        const d = node.data;
        const buttons = d.choices.length + d.links.length;
        return (
          <>
            <Field label="Message">
              <Text value={d.text} onChange={(text) => set({ ...node, data: { ...d, text } })} />
              <Tokens />
            </Field>
            <Field
              label="Reply buttons"
              hint="Each button gets its own output on the canvas. Buttons and links share Instagram's limit of 3."
            >
              <div className="space-y-2">
                {d.choices.map((c, i) => (
                  <div key={i} className="flex gap-2">
                    <Line
                      value={c.label}
                      max={20}
                      placeholder="Button label"
                      onChange={(label) =>
                        set({ ...node, data: { ...d, choices: d.choices.map((x, j) => (j === i ? { label } : x)) } })
                      }
                    />
                    <RemoveRow
                      label="Remove button"
                      onClick={() =>
                        set(
                          { ...node, data: { ...d, choices: d.choices.filter((_, j) => j !== i) } },
                          { prefix: "choice", removedIndex: i }
                        )
                      }
                    />
                  </div>
                ))}
                <AddButton
                  disabled={buttons >= 3}
                  onClick={() => set({ ...node, data: { ...d, choices: [...d.choices, { label: "" }] } })}
                >
                  Add a reply button
                </AddButton>
              </div>
            </Field>
            <Field label="Link buttons" hint="Clicks on these links are counted.">
              <div className="space-y-2">
                {d.links.map((l, i) => (
                  <div key={i} className="flex gap-2">
                    <div className="min-w-0 flex-1 space-y-2">
                      <Line
                        value={l.label}
                        max={20}
                        placeholder="Button label"
                        onChange={(label) =>
                          set({ ...node, data: { ...d, links: d.links.map((x, j) => (j === i ? { ...x, label } : x)) } })
                        }
                      />
                      <Line
                        value={l.url}
                        placeholder="https://..."
                        onChange={(url) =>
                          set({ ...node, data: { ...d, links: d.links.map((x, j) => (j === i ? { ...x, url } : x)) } })
                        }
                      />
                    </div>
                    <RemoveRow
                      label="Remove link"
                      onClick={() => set({ ...node, data: { ...d, links: d.links.filter((_, j) => j !== i) } })}
                    />
                  </div>
                ))}
                <AddButton
                  disabled={buttons >= 3}
                  onClick={() => set({ ...node, data: { ...d, links: [...d.links, { label: "", url: "https://" }] } })}
                >
                  Add a link button
                </AddButton>
              </div>
            </Field>
          </>
        );
      }
      case "question": {
        const d = node.data;
        return (
          <>
            <Field label="Question">
              <Text value={d.text} onChange={(text) => set({ ...node, data: { ...d, text } })} />
              <Tokens />
            </Field>
            <Field
              label="Save the answer as"
              hint="Lowercase letters and underscores. It becomes a field on the lead, usable in conditions."
            >
              <Line
                value={d.field}
                max={30}
                placeholder="sector"
                onChange={(field) => set({ ...node, data: { ...d, field: field.toLowerCase().replace(/[^a-z_]/g, "_") } })}
              />
            </Field>
            <Field label="Quick replies" hint="Leave empty to accept free text. Up to 13 options, 20 characters each.">
              <div className="space-y-2">
                {d.choices.map((c, i) => (
                  <div key={i} className="flex gap-2">
                    <Line
                      value={c.label}
                      max={20}
                      placeholder="Option"
                      onChange={(label) =>
                        set({ ...node, data: { ...d, choices: d.choices.map((x, j) => (j === i ? { label } : x)) } })
                      }
                    />
                    <RemoveRow
                      label="Remove option"
                      onClick={() =>
                        set(
                          { ...node, data: { ...d, choices: d.choices.filter((_, j) => j !== i) } },
                          { prefix: "choice", removedIndex: i }
                        )
                      }
                    />
                  </div>
                ))}
                <AddButton
                  disabled={d.choices.length >= 13}
                  onClick={() => set({ ...node, data: { ...d, choices: [...d.choices, { label: "" }] } })}
                >
                  Add an option
                </AddButton>
              </div>
            </Field>
            <Field label="Wait for a reply (minutes)" hint="After this the flow leaves through No reply. Between 1 and 1380.">
              <Line
                type="number"
                value={d.timeoutMinutes}
                onChange={(v) => set({ ...node, data: { ...d, timeoutMinutes: Number(v) || 0 } })}
              />
            </Field>
          </>
        );
      }
      case "condition": {
        const d = node.data;
        return (
          <>
            <p className="text-xs text-muted">
              Rules are checked in order; the first that matches wins. If none do, the flow leaves through Otherwise.
            </p>
            <div className="space-y-3">
              {d.rules.map((r, i) => (
                <div key={i} className="space-y-2 rounded-lg border border-border p-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Rule {i + 1}</span>
                    <RemoveRow
                      label="Remove rule"
                      onClick={() =>
                        set(
                          { ...node, data: { ...d, rules: d.rules.filter((_, j) => j !== i) } },
                          { prefix: "rule", removedIndex: i }
                        )
                      }
                    />
                  </div>
                  <select
                    value={r.op}
                    onChange={(e) =>
                      set({
                        ...node,
                        data: {
                          ...d,
                          rules: d.rules.map((x, j) =>
                            j === i ? { ...x, op: e.target.value as typeof r.op } : x
                          ),
                        },
                      })
                    }
                    className={INPUT}
                  >
                    <option value="equals">Field equals</option>
                    <option value="contains">Field contains</option>
                    <option value="isSet">Field is set</option>
                    <option value="follows">Follows the account</option>
                  </select>
                  {r.op !== "follows" && (
                    <Line
                      value={r.field}
                      placeholder="Field name (e.g. sector)"
                      onChange={(field) =>
                        set({
                          ...node,
                          data: { ...d, rules: d.rules.map((x, j) => (j === i ? { ...x, field } : x)) },
                        })
                      }
                    />
                  )}
                  {(r.op === "equals" || r.op === "contains") && (
                    <Line
                      value={r.value ?? ""}
                      placeholder="Value"
                      onChange={(value) =>
                        set({
                          ...node,
                          data: { ...d, rules: d.rules.map((x, j) => (j === i ? { ...x, value } : x)) },
                        })
                      }
                    />
                  )}
                </div>
              ))}
              <AddButton
                onClick={() => set({ ...node, data: { ...d, rules: [...d.rules, { field: "", op: "equals", value: "" }] } })}
              >
                Add a rule
              </AddButton>
            </div>
          </>
        );
      }
      case "resource":
      case "booking": {
        const d = node.data;
        const patch = (data: Partial<typeof d>) => set({ ...node, data: { ...d, ...data } } as FlowNode);
        return (
          <>
            <Field label="Message">
              <Text value={d.text} onChange={(text) => patch({ text })} />
              <Tokens />
            </Field>
            <Field label="Button label">
              <Line value={d.label} max={20} placeholder="Get the guide" onChange={(label) => patch({ label })} />
            </Field>
            <Field label="Link" hint="Must start with https://. Clicks are counted.">
              <Line value={d.url} placeholder="https://..." onChange={(url) => patch({ url })} />
            </Field>
            {node.type === "resource" ? (
              <Check checked={p.isPromised} onChange={p.onPromisedChange}>
                <span className="font-medium">This is the promised resource.</span>
                <span className="block text-xs text-muted">
                  The engine makes sure whoever asked gets it exactly once, even if they stop answering.
                </span>
              </Check>
            ) : (
              <Check
                checked={Boolean(node.data.setResult)}
                onChange={(on) =>
                  set({ ...node, data: { ...node.data, setResult: on ? "viable" : undefined } })
                }
              >
                Mark the lead as viable when they get this
              </Check>
            )}
          </>
        );
      }
      case "notify":
        return (
          <>
            <Field
              label="Note for you"
              hint="Marks the lead as needing you, sends the conversation to your notify webhook (Settings) and pauses the bot until you resume it."
            >
              <Text value={node.data.note} onChange={(note) => set({ ...node, data: { note } })} />
            </Field>
            <p className="text-xs text-muted">
              Optional: connect the Then output to carry on after you resume the conversation.
            </p>
          </>
        );
      case "setResult":
        return (
          <Field label="Result">
            <select
              value={node.data.result}
              onChange={(e) => set({ ...node, data: { result: e.target.value as "viable" | "no_viable" } })}
              className={INPUT}
            >
              <option value="viable">Viable</option>
              <option value="no_viable">Not viable</option>
            </select>
          </Field>
        );
      case "wait":
        return (
          <Field label="Wait (minutes)" hint="Between 1 and 1380. If the 24 h window is closed afterwards, the flow leaves through Window closed.">
            <Line
              type="number"
              value={node.data.minutes}
              onChange={(v) => set({ ...node, data: { minutes: Number(v) || 0 } })}
            />
          </Field>
        );
      case "end":
        return <p className="text-sm text-muted">The conversation ends here.</p>;
      case "opening":
        return (
          <>
            <Field label="Message">
              <Text value={node.data.text} onChange={(text) => set({ ...node, data: { ...node.data, text } })} />
            </Field>
            <Field label="Button label">
              <Line
                value={node.data.buttonLabel}
                max={64}
                onChange={(buttonLabel) => set({ ...node, data: { ...node.data, buttonLabel } })}
              />
            </Field>
          </>
        );
      case "followGate":
        return (
          <>
            <Field label="Message">
              <Text
                value={node.data.prompt ?? ""}
                onChange={(prompt) => set({ ...node, data: { ...node.data, prompt } })}
              />
            </Field>
            <Field label="Button label">
              <Line
                value={node.data.buttonLabel ?? ""}
                max={20}
                onChange={(buttonLabel) => set({ ...node, data: { ...node.data, buttonLabel } })}
              />
            </Field>
          </>
        );
      case "links":
        return (
          <>
            <Field label="Message" hint="{link} inserts the tracked link.">
              <Text value={node.data.text} onChange={(text) => set({ ...node, data: { ...node.data, text } })} />
            </Field>
            <Field label="Button label">
              <Line
                value={node.data.linkButtonLabel ?? ""}
                max={20}
                onChange={(linkButtonLabel) => set({ ...node, data: { ...node.data, linkButtonLabel } })}
              />
            </Field>
            <div className="rounded-lg border border-border p-3 text-xs text-muted">
              <p className="mb-1 font-semibold text-foreground">Links this block sends</p>
              {p.campaignLinks.length === 0 ? (
                <p>None. Use a Resource or Message block to add links.</p>
              ) : (
                p.campaignLinks.map((l, i) => (
                  <p key={i} className="truncate">
                    {l.label}: {l.url}
                  </p>
                ))
              )}
              <p className="mt-1">These come from the campaign as it was before unlocking.</p>
            </div>
          </>
        );
      case "text":
        return (
          <Field label="Message">
            <Text value={node.data.text} onChange={(text) => set({ ...node, data: { text } })} />
          </Field>
        );
      default:
        return null;
    }
  })();

  return (
    <div className="space-y-4">
      {p.errors.length > 0 && (
        <ul className="space-y-1 rounded-lg border border-error/20 bg-error/10 p-3 text-xs text-error">
          {p.errors.map((e, i) => (
            <li key={i}>{e}</li>
          ))}
        </ul>
      )}
      {body}
      <button
        type="button"
        onClick={p.onRemove}
        className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-error/20 py-2 text-sm font-medium text-error hover:bg-error/10"
      >
        <Trash2 className="h-4 w-4" />
        Remove this block
      </button>
    </div>
  );
}
