import type { Automation } from "@/app/generated/prisma/client";
import { FLOW_SCHEMA, parseFlowGraph, type FlowGraph, type FlowNode } from "./graph";

export type ConvertibleAutomation = Pick<
  Automation,
  | "keywords"
  | "wholeWordMatch"
  | "matchAnyWord"
  | "postId"
  | "matchAnyPost"
  | "pendingNextReel"
  | "dmTriggerEnabled"
  | "dmMessage"
  | "openingDmEnabled"
  | "openingDmMessage"
  | "openingDmButtonLabel"
  | "linkButtonLabel"
  | "requireFollow"
  | "followPromptMessage"
  | "followPromptButtonLabel"
  | "followUpEnabled"
  | "followUpMessage"
  | "followUpDelayMinutes"
  | "publicReplyEnabled"
  | "publicReplyMessage"
  | "publicReplyMessages"
>;

/**
 * Converts a campaign's form columns into its flow graph. Missing fields (old
 * rows, partial mocks) count as disabled, like the current worker code treats
 * them. Texts stay unrendered ({username} is filled in at send time).
 */
export function automationToGraph(a: Partial<ConvertibleAutomation>): FlowGraph {
  const steps: Array<[string, Omit<FlowNode, "out">]> = [];

  const publicList = a.publicReplyMessages ?? [];
  const publicMessages =
    publicList.length > 0 ? publicList : a.publicReplyMessage ? [a.publicReplyMessage] : [];

  steps.push([
    "trigger",
    {
      type: "trigger",
      data: {
        keywords: a.keywords ?? [],
        wholeWordMatch: a.wholeWordMatch ?? false,
        matchAnyWord: a.matchAnyWord ?? false,
        postId: a.postId ?? null,
        matchAnyPost: a.matchAnyPost ?? false,
        pendingNextReel: a.pendingNextReel ?? false,
        dmTriggerEnabled: a.dmTriggerEnabled ?? false,
        publicReply: { enabled: a.publicReplyEnabled ?? false, messages: publicMessages },
      },
    },
  ]);

  if (a.openingDmEnabled && a.openingDmMessage && a.openingDmButtonLabel) {
    steps.push([
      "opening",
      {
        type: "opening",
        data: { text: a.openingDmMessage, buttonLabel: a.openingDmButtonLabel },
      },
    ]);
  }

  if (a.requireFollow) {
    steps.push([
      "follow",
      {
        type: "followGate",
        data: {
          prompt: a.followPromptMessage || null,
          buttonLabel: a.followPromptButtonLabel || null,
        },
      },
    ]);
  }

  steps.push([
    "links",
    {
      type: "links",
      data: { text: a.dmMessage ?? "", linkButtonLabel: a.linkButtonLabel ?? null },
    },
  ]);

  const followUpText = a.followUpEnabled && a.followUpMessage?.trim() ? a.followUpMessage : null;
  if (followUpText !== null) {
    const minutes = Math.max(0, a.followUpDelayMinutes ?? 0);
    if (minutes > 0) steps.push(["wait", { type: "wait", data: { minutes } }]);
    steps.push(["followup", { type: "text", data: { text: followUpText } }]);
  }

  const nodes: Record<string, unknown> = {};
  steps.forEach(([id, node], i) => {
    const target = i + 1 < steps.length ? steps[i + 1][0] : "end";
    nodes[id] = { ...node, out: { next: target } };
  });
  nodes.end = { type: "end", data: {}, out: {} };

  return parseFlowGraph({ schema: FLOW_SCHEMA, start: "trigger", nodes });
}
