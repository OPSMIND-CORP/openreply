"use client";

import { useState } from "react";
import Link from "next/link";
import type { FlowNode } from "@/lib/flows/graph";
import { normalizeBranchName, RESERVED_BRANCHES, type OutShift } from "@/lib/flows/edit";
import { Radio } from "./ui";
import { AddButton, Field, Line, RemoveRow, Text } from "./free-fields";

type AiNode = Extract<FlowNode, { type: "ai" }>;

const MAX_BRANCHES = 6;

/**
 * One branch name. What is typed lives in a local draft, normalised as it goes;
 * it only reaches the graph once it is a usable name, and then the arrow of the
 * old name moves with it. While it is not usable the block keeps the old name
 * (and its connection) and the field says why.
 */
function BranchRow({
  name,
  others,
  onCommit,
  onRemove,
}: {
  name: string;
  others: string[];
  onCommit(next: string): void;
  onRemove(): void;
}) {
  const [draft, setDraft] = useState<{ of: string; text: string } | null>(null);
  const shown = draft && draft.of === name ? draft.text : name;

  const problem = (text: string): string | null => {
    if (!text) return "Type a name";
    if (RESERVED_BRANCHES.has(text)) return "This name is reserved";
    if (others.includes(text)) return "Another branch already has this name";
    return null;
  };
  const issue = shown === name ? null : problem(shown);

  return (
    <div className="space-y-1">
      <div className="flex gap-2">
        <Line
          value={shown}
          max={30}
          placeholder="viable"
          onBlur={() => {
            // A half-typed name goes back to the saved one; a trailing underscore is dropped.
            setDraft(null);
            const clean = name.replace(/_+$/, "");
            if (clean !== name && !problem(clean)) onCommit(clean);
          }}
          onChange={(raw) => {
            const text = normalizeBranchName(raw);
            setDraft({ of: name, text });
            if (text !== name && !problem(text)) onCommit(text);
          }}
        />
        <RemoveRow label="Remove branch" onClick={onRemove} />
      </div>
      {issue && <p className="text-xs text-error">{issue}</p>}
    </div>
  );
}

function newBranchName(existing: string[]): string {
  if (!existing.includes("branch")) return "branch";
  for (const c of "bcdefghijklmnop") if (!existing.includes(`branch_${c}`)) return `branch_${c}`;
  return "branch_z";
}

export default function AiPanel({
  node,
  onChange,
}: {
  node: AiNode;
  onChange(node: FlowNode, shift?: OutShift): void;
}) {
  const d = node.data;
  const patch = (data: Partial<AiNode["data"]>, shift?: OutShift) =>
    onChange({ ...node, data: { ...d, ...data } } as FlowNode, shift);
  const optionalNumber = (v: string): number | undefined => {
    if (v.trim() === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  return (
    <>
      <Field
        label="n8n webhook URL"
        hint="The Production URL of your n8n workflow. Must start with https://. Needed to publish."
      >
        <Line value={d.webhookUrl} placeholder="https://n8n.example.com/webhook/openreply-ai" onChange={(webhookUrl) => patch({ webhookUrl })} />
      </Field>

      <Field label="Mode">
        <div className="space-y-2">
          <Radio checked={d.mode === "decide"} onSelect={() => patch({ mode: "decide" })}>
            <span className="font-medium">Decide</span>
            <span className="block text-xs text-muted">
              The AI reads the conversation and only picks a branch. It never sends a message.
            </span>
          </Radio>
          <Radio checked={d.mode === "write"} onSelect={() => patch({ mode: "write" })}>
            <span className="font-medium">Write</span>
            <span className="block text-xs text-muted">
              The AI writes the replies, waits for each answer and picks a branch when it is done.
            </span>
          </Radio>
        </div>
      </Field>

      <Field
        label="Instructions"
        hint="Tell the AI what to find out and when to choose each branch. Keep it short and concrete."
      >
        <Text
          rows={10}
          max={4000}
          value={d.instructions}
          onChange={(instructions) => patch({ instructions })}
          placeholder="Find out the person's sector and situation, one question at a time..."
        />
      </Field>

      <Field
        label="Branches"
        hint={`Between 1 and ${MAX_BRANCHES}. Lowercase letters and underscores; typing "No viable" saves no_viable. Each branch is an output on the canvas, and renaming one keeps its arrow.`}
      >
        <div className="space-y-2">
          {d.branches.map((b, i) => (
            <BranchRow
              key={i}
              name={b}
              others={d.branches.filter((_, j) => j !== i)}
              onCommit={(next) =>
                patch({ branches: d.branches.map((x, j) => (j === i ? next : x)) }, { renamed: { [b]: next } })
              }
              onRemove={() => patch({ branches: d.branches.filter((_, j) => j !== i) })}
            />
          ))}
          <AddButton
            disabled={d.branches.length >= MAX_BRANCHES}
            onClick={() => patch({ branches: [...d.branches, newBranchName(d.branches)] })}
          >
            Add a branch
          </AddButton>
        </div>
      </Field>

      <div className="space-y-1.5 rounded-lg border border-border p-3 text-xs text-muted">
        <p>
          <span className="font-semibold text-foreground">Error</span> is taken when n8n fails, answers something
          unusable, writes a price or a link, or the monthly AI limit is reached.{" "}
          <span className="font-semibold text-foreground">No reply</span> is taken when the person stops
          answering or the turns run out. Connect both so nobody is left without an exit.
        </p>
        <p>
          Prices and links written by the AI are blocked: a message that contains an amount or a link is never
          sent and the block leaves through Error. Use a Resource block to send links.
        </p>
        <p>If the person asks for the promised resource, the AI block delivers it and keeps talking.</p>
      </div>

      {d.mode === "write" && (
        <Field label="Wait for a reply (minutes)" hint="Per turn. After this the flow leaves through No reply. Between 1 and 1380.">
          <Line
            type="number"
            value={d.timeoutMinutes}
            onChange={(v) => patch({ timeoutMinutes: Number(v) || 0 })}
          />
        </Field>
      )}

      <details className="rounded-lg border border-border p-3">
        <summary className="cursor-pointer text-xs font-semibold text-foreground">Advanced</summary>
        <div className="mt-3 space-y-4">
          {d.mode === "write" && (
            <Field label="Maximum characters per message" hint="Between 1 and 1000. Empty uses 400.">
              <Line
                type="number"
                value={d.maxChars ?? ""}
                placeholder="400"
                onChange={(v) => patch({ maxChars: optionalNumber(v) })}
              />
            </Field>
          )}
          <Field label="Maximum turns" hint="How many times the AI talks in this block. After the last one it still reads the final reply and picks a branch, without writing. Between 1 and 10. Empty uses 4.">
            <Line
              type="number"
              value={d.maxTurns ?? ""}
              placeholder="4"
              onChange={(v) => patch({ maxTurns: optionalNumber(v) })}
            />
          </Field>
        </div>
      </details>

      <p className="text-xs text-muted">
        The signing secret and the monthly spending limit are in{" "}
        <Link href="/settings" className="font-medium text-accent hover:underline">
          Settings
        </Link>
        .
      </p>
    </>
  );
}
