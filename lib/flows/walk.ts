import type { FlowGraph, FlowNode, NodeId } from "./graph";

/** Where the person came in: a comment (private reply) or a DM/story reply. */
export type EntryPath = "comment" | "message";

export type SendPlan =
  | { kind: "opening"; nodeId: NodeId; text: string; buttonLabel: string; payload: string }
  | { kind: "followPrompt"; nodeId: NodeId; text: string; buttonLabel: string; payload: string }
  | { kind: "links"; nodeId: NodeId; text: string; linkButtonLabel: string | null };

export type FollowUpPlan = { nodeId: NodeId; delayMinutes: number; text: string } | null;

// Copied verbatim from the worker's current defaults; the comment/postback
// paths and the DM-message path use different texts on purpose.
export const DEFAULT_FOLLOW_PROMPT: Record<EntryPath, { text: string; buttonLabel: string }> = {
  comment: {
    text: "quick favor before i send your link. i don't make any money from this, it's free. if you want to support me, just don't unfollow after, and star the repo on github if it helps you. tap the button once you're following and i'll send it over",
    buttonLabel: "i'm following",
  },
  message: {
    text: "Almost there! Follow me and tap the button below to grab your link 💛",
    buttonLabel: "I'm following ✅",
  },
};

/** Nodes in order, following `out.next` from the start (cycle-safe). */
function walkNodes(g: FlowGraph): Array<{ id: NodeId; node: FlowNode }> {
  const result: Array<{ id: NodeId; node: FlowNode }> = [];
  const seen = new Set<NodeId>();
  let id: NodeId | undefined = g.start;
  while (id && !seen.has(id) && g.nodes[id]) {
    seen.add(id);
    const node: FlowNode = g.nodes[id];
    result.push({ id, node });
    id = (node.out as { next?: NodeId }).next;
  }
  return result;
}

function find<T extends FlowNode["type"]>(g: FlowGraph, type: T) {
  const hit = walkNodes(g).find((n) => n.node.type === type);
  return hit as { id: NodeId; node: Extract<FlowNode, { type: T }> } | undefined;
}

function followPrompt(
  g: FlowGraph,
  automationId: string,
  defaults: EntryPath
): Extract<SendPlan, { kind: "followPrompt" }> {
  const gate = find(g, "followGate")!;
  return {
    kind: "followPrompt",
    nodeId: gate.id,
    text: gate.node.data.prompt || DEFAULT_FOLLOW_PROMPT[defaults].text,
    buttonLabel: gate.node.data.buttonLabel || DEFAULT_FOLLOW_PROMPT[defaults].buttonLabel,
    payload: `followcheck:${automationId}`,
  };
}

function linksPlan(g: FlowGraph): Extract<SendPlan, { kind: "links" }> {
  const links = find(g, "links");
  return {
    kind: "links",
    nodeId: links?.id ?? "links",
    text: links?.node.data.text ?? "",
    linkButtonLabel: links?.node.data.linkButtonLabel ?? null,
  };
}

/** Whether the follow status must be fetched before the first send. */
export function needsFollowCheck(g: FlowGraph, path: EntryPath): boolean {
  if (!find(g, "followGate")) return false;
  return path === "message" || !find(g, "opening");
}

/** What to send on first contact (comment private reply, or DM trigger). */
export function entryPlan(
  g: FlowGraph,
  automationId: string,
  path: EntryPath,
  follows: boolean | null
): SendPlan {
  const hasGate = Boolean(find(g, "followGate"));
  const opening = path === "comment" ? find(g, "opening") : undefined;
  if (opening) {
    return {
      kind: "opening",
      nodeId: opening.id,
      text: opening.node.data.text,
      buttonLabel: opening.node.data.buttonLabel,
      payload: hasGate ? `followcheck:${automationId}` : `reveal:${automationId}`,
    };
  }
  // Fail-closed on first contact: anything but a confirmed follower is prompted.
  if (hasGate && follows !== true) return followPrompt(g, automationId, path);
  return linksPlan(g);
}

/** What to send when the person taps a button (or the read fallback fires). */
export function postbackPlan(
  g: FlowGraph,
  automationId: string,
  tap: "reveal" | "followcheck",
  fallback: boolean,
  follows: boolean | null
): SendPlan | "skip" {
  if (find(g, "followGate") && (tap === "followcheck" || fallback) && follows === false) {
    return fallback ? "skip" : followPrompt(g, automationId, "comment");
  }
  // Fail-open after a tap: unverifiable (null) delivers the link.
  return linksPlan(g);
}

/** The follow-up message after the links, with the wait before it. */
export function followUpPlan(g: FlowGraph): FollowUpPlan {
  const nodes = walkNodes(g);
  const linksAt = nodes.findIndex((n) => n.node.type === "links");
  if (linksAt < 0) return null;
  let delayMinutes = 0;
  for (const { id, node } of nodes.slice(linksAt + 1)) {
    if (node.type === "wait") delayMinutes = node.data.minutes;
    else if (node.type === "text") return { nodeId: id, delayMinutes, text: node.data.text };
    else return null;
  }
  return null;
}

/** Public reply variations; empty when the public reply is disabled. */
export function publicReplyPool(g: FlowGraph): string[] {
  const trigger = find(g, "trigger");
  if (!trigger || !trigger.node.data.publicReply.enabled) return [];
  return trigger.node.data.publicReply.messages;
}
