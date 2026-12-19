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
};

/** Optional blocks that can be inserted on this arrow. */
export type CanvasEdgeData = { insertable: OptionalBlock[] };

const ROW_HEIGHT = 140;
const SUMMARY_LENGTH = 80;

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

function describe(node: FlowNode): { title: string; summary: string } {
  switch (node.type) {
    case "trigger":
      return {
        title: "When someone comments",
        summary: clip(
          node.data.matchAnyWord
            ? "Any word"
            : node.data.keywords.length > 0
              ? node.data.keywords.join(", ")
              : "No keywords yet"
        ),
      };
    case "opening":
      return { title: "Opening DM", summary: clip(node.data.text) };
    case "followGate":
      return { title: "Follow to unlock", summary: clip(node.data.prompt) };
    case "links":
      return { title: "Send link", summary: clip(node.data.text) };
    case "wait":
      return { title: `Wait ${node.data.minutes} min`, summary: "" };
    case "text":
      return { title: "Follow-up", summary: clip(node.data.text) };
    case "end":
      return { title: "End", summary: "" };
    case "message":
      return { title: "Message", summary: clip(node.data.text) };
    case "question":
      return { title: "Question", summary: clip(node.data.text) };
    case "condition":
      return { title: "Condition", summary: `${node.data.rules.length} rule(s)` };
    case "resource":
      return { title: "Resource", summary: clip(node.data.text) };
    case "booking":
      return { title: "Booking", summary: clip(node.data.text) };
    case "notify":
      return { title: "Notify me", summary: clip(node.data.note) };
    case "setResult":
      return { title: "Set result", summary: node.data.result };
  }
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
export function graphToCanvas(g: FlowGraph): {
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

  const nodes: Node<CanvasNodeData>[] = chain.map(({ id: nodeId, node }, i) => ({
    id: nodeId,
    type: "block",
    position: { x: 0, y: i * ROW_HEIGHT },
    data: {
      kind: node.type,
      nodeId,
      ...describe(node),
      removable: REMOVABLE.has(node.type),
    },
  }));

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
