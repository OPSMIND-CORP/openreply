import type { Edge, Node } from "@xyflow/react";
import type { FlowGraph, FlowNode } from "./graph";

export type BlockKind =
  | "trigger"
  | "opening"
  | "followGate"
  | "links"
  | "wait"
  | "text"
  | "end"
  | "message"
  | "question"
  | "condition"
  | "resource"
  | "booking"
  | "notify"
  | "setResult";

/** Blocks the user can add or remove. followUp = wait (if delay > 0) + text. */
export type OptionalBlock = "opening" | "followGate" | "followUp";

export type CanvasNodeData = {
  kind: BlockKind;
  nodeId: string;
  title: string;
  summary: string;
  removable: boolean;
  /** Small chips (trigger keywords). */
  chips?: string[];
  /** Chat-bubble preview text. */
  bubble?: string;
  /** Button labels shown under the bubble. */
  buttons?: string[];
  /** One line of context (where the trigger listens). */
  meta?: string;
  /** Extra chip text ("Also on DMs"). */
  extraChip?: string;
  variant?: "card" | "pill";
};

/** Values the canvas shows that are not stored in the graph. */
export type CanvasExtras = {
  linkButtons?: string[];
  scopeLabel?: string;
  dmTrigger?: boolean;
};

export const CARD_WIDTH = 300;
export const PILL_WIDTH = 150;
const NODE_GAP = 56;
const BUBBLE_CHARS_PER_LINE = 34;

/** Optional blocks that can be inserted on this arrow. */
export type CanvasEdgeData = { insertable: OptionalBlock[] };

const SUMMARY_LENGTH = 80;
const BUBBLE_LENGTH = 220;

// Fixed block order (same as the converter). followUp sits where wait/text do.
const RANK: Record<BlockKind, number> = {
  trigger: 0,
  opening: 1,
  followGate: 2,
  links: 3,
  wait: 4,
  text: 5,
  end: 6,
  // Free-canvas blocks never appear in phase-1 graphs; they rank like links.
  message: 3,
  question: 3,
  condition: 3,
  resource: 3,
  booking: 3,
  notify: 3,
  setResult: 3,
};

const OPTIONAL_RANK: Record<OptionalBlock, number> = {
  opening: RANK.opening,
  followGate: RANK.followGate,
  followUp: RANK.wait,
};

const REMOVABLE: ReadonlySet<BlockKind> = new Set(["opening", "followGate", "wait", "text"]);

function clip(text: string | null | undefined): string {
  return (text ?? "").slice(0, SUMMARY_LENGTH);
}

type Described = Pick<
  CanvasNodeData,
  "title" | "summary" | "chips" | "bubble" | "buttons" | "meta" | "extraChip" | "variant"
>;

function bubbleOf(text: string | null | undefined): string | undefined {
  const t = (text ?? "").trim();
  return t ? t.slice(0, BUBBLE_LENGTH) : undefined;
}

function describe(node: FlowNode, extras: CanvasExtras): Described {
  switch (node.type) {
    case "trigger": {
      const d = node.data;
      const scope =
        extras.scopeLabel ??
        (d.pendingNextReel
          ? "Your next reel"
          : d.matchAnyPost
            ? "Any post"
            : d.postId
              ? "A specific reel"
              : "No reel chosen yet");
      const chips = d.matchAnyWord
        ? ["Any word"]
        : d.keywords.length > 0
          ? d.keywords.slice(0, 8)
          : [];
      return {
        title: "When someone comments",
        summary: clip(
          d.matchAnyWord ? "Any word" : d.keywords.length > 0 ? d.keywords.join(", ") : "No keywords yet"
        ),
        meta: scope,
        chips,
        extraChip: (extras.dmTrigger ?? d.dmTriggerEnabled) ? "Also on DMs" : undefined,
        variant: "card",
      };
    }
    case "opening":
      return {
        title: "Opening DM",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text),
        buttons: node.data.buttonLabel.trim() ? [node.data.buttonLabel.trim()] : [],
        variant: "card",
      };
    case "followGate":
      return {
        title: "Follow to unlock",
        summary: clip(node.data.prompt),
        bubble: bubbleOf(node.data.prompt),
        buttons: node.data.buttonLabel?.trim() ? [node.data.buttonLabel.trim()] : [],
        variant: "card",
      };
    case "links": {
      const labels = (extras.linkButtons ?? []).filter((l) => l.trim());
      if (labels.length === 0 && node.data.linkButtonLabel?.trim()) labels.push(node.data.linkButtonLabel.trim());
      return {
        title: "Send link",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text),
        buttons: labels,
        variant: "card",
      };
    }
    case "wait":
      return { title: `Wait ${node.data.minutes} min`, summary: "", variant: "pill" };
    case "text":
      return {
        title: "Follow-up",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text),
        buttons: [],
        variant: "card",
      };
    case "end":
      return { title: "End", summary: "", variant: "pill" };
    case "message":
      return { title: "Message", summary: clip(node.data.text), variant: "card" };
    case "question":
      return { title: "Question", summary: clip(node.data.text), variant: "card" };
    case "condition":
      return { title: "Condition", summary: `${node.data.rules.length} rule(s)`, variant: "card" };
    case "resource":
      return { title: "Resource", summary: clip(node.data.text), variant: "card" };
    case "booking":
      return { title: "Booking", summary: clip(node.data.text), variant: "card" };
    case "notify":
      return { title: "Notify me", summary: clip(node.data.note), variant: "card" };
    case "setResult":
      return { title: "Set result", summary: node.data.result, variant: "card" };
  }
}

/** Rough rendered height of a node, used to space the vertical chain evenly. */
function estimateHeight(d: Described): number {
  if (d.variant === "pill") return 36;
  let h = 16 + 28 + 16; // padding + header + padding
  if (d.meta) h += 10 + 20;
  if (d.chips !== undefined && d.meta) {
    h += 8 + (d.chips.length > 0 || d.extraChip ? 26 * Math.ceil((d.chips.length + (d.extraChip ? 1 : 0)) / 3) : 20);
  }
  if (d.bubble !== undefined || d.buttons !== undefined) {
    const lines = Math.min(4, Math.max(1, Math.ceil((d.bubble ?? "").length / BUBBLE_CHARS_PER_LINE)));
    h += 10 + lines * 19 + 20;
    if (d.buttons && d.buttons.length > 0) h += 8 + 32 * d.buttons.length;
  }
  return h;
}

/** Optional blocks absent from the graph that fit between two blocks in the fixed order. */
function insertableBetween(from: BlockKind, to: BlockKind, present: Set<BlockKind>): OptionalBlock[] {
  const blocks: OptionalBlock[] = ["opening", "followGate", "followUp"];
  return blocks.filter((block) => {
    const rank = OPTIONAL_RANK[block];
    if (rank <= RANK[from] || rank >= RANK[to]) return false;
    if (block === "followUp") return !present.has("wait") && !present.has("text");
    return !present.has(block);
  });
}

/** Walks the graph from `start` and lays its blocks out as a vertical React Flow chain. */
export function graphToCanvas(g: FlowGraph, extras: CanvasExtras = {}): {
  nodes: Node<CanvasNodeData>[];
  edges: Edge<CanvasEdgeData>[];
} {
  const chain: Array<{ id: string; node: FlowNode }> = [];
  const seen = new Set<string>();
  let id: string | undefined = g.start;
  while (id && !seen.has(id) && g.nodes[id]) {
    seen.add(id);
    const node: FlowNode = g.nodes[id];
    chain.push({ id, node });
    id = "next" in node.out ? node.out.next : undefined;
  }

  const present = new Set<BlockKind>(chain.map((c) => c.node.type));

  let y = 0;
  const nodes: Node<CanvasNodeData>[] = chain.map(({ id: nodeId, node }) => {
    const described = describe(node, extras);
    const pill = described.variant === "pill";
    const out: Node<CanvasNodeData> = {
      id: nodeId,
      type: "block",
      position: { x: pill ? (CARD_WIDTH - PILL_WIDTH) / 2 : 0, y },
      data: {
        kind: node.type,
        nodeId,
        ...described,
        removable: REMOVABLE.has(node.type),
      },
    };
    y += estimateHeight(described) + NODE_GAP;
    return out;
  });

  const edges: Edge<CanvasEdgeData>[] = [];
  for (let i = 0; i + 1 < chain.length; i++) {
    const from = chain[i];
    const to = chain[i + 1];
    edges.push({
      id: `${from.id}->${to.id}`,
      source: from.id,
      target: to.id,
      data: { insertable: insertableBetween(from.node.type, to.node.type, present) },
    });
  }

  return { nodes, edges };
}
