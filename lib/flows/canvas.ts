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
  | "audio"
  | "notify"
  | "setResult"
  | "ai";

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
  /** Reply choices shown as pills (message, question). */
  choices?: string[];
  /** Link buttons shown as pills (message, resource, booking). */
  links?: string[];
  /** Condition rules shown as chips. */
  rules?: string[];
  /** Notify block: the note Manuel will read. */
  note?: string;
  /** Set-result block: the tag it applies. */
  tag?: string;
  /** One line under the bubble ("Saves to sector"). */
  caption?: string;
  /** Audio block: which audio it sends, as far as the library says. */
  audio?: { state: "none" | "loading" | "ok" | "missing"; name?: string; durationSec?: number };
  /** Free canvas only: the block's output ports. */
  ports?: PortInfo[];
  /** Free canvas only: publish errors for this block. */
  errors?: string[];
  /** Free canvas only: this resource is the one the video promised. */
  promised?: boolean;
  free?: boolean;
};

/** Values the canvas shows that are not stored in the graph. */
export type CanvasExtras = {
  linkButtons?: string[];
  scopeLabel?: string;
  dmTrigger?: boolean;
  /** The audio library by id (null while it loads), so audio blocks can show names. */
  audios?: Record<string, { name: string; durationSec: number }> | null;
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
  audio: 3,
  notify: 3,
  setResult: 3,
  ai: 3,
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
  | "title"
  | "summary"
  | "chips"
  | "bubble"
  | "buttons"
  | "meta"
  | "extraChip"
  | "variant"
  | "choices"
  | "links"
  | "rules"
  | "note"
  | "tag"
  | "caption"
  | "audio"
>;

/** One output of a block. `inline` ports sit on their own pill in the card body. */
export type PortInfo = { id: string; label: string; inline?: boolean };

const OP_LABEL = { equals: "=", contains: "contains", isSet: "is set", follows: "follows" } as const;

export function ruleLabel(r: { field: string; op: keyof typeof OP_LABEL; value?: string }): string {
  if (r.op === "follows") return "Follows the account";
  if (r.op === "isSet") return `${r.field || "field"} is set`;
  return `${r.field || "field"} ${OP_LABEL[r.op]} ${r.value ?? ""}`.trim();
}

/** The outputs a block offers on the free canvas, in the order they are drawn. */
export function portsOf(node: FlowNode): PortInfo[] {
  switch (node.type) {
    case "end":
      return [];
    case "wait":
      return [
        { id: "next", label: "Then" },
        { id: "windowClosed", label: "Window closed" },
      ];
    case "message":
      return node.data.choices.length > 0
        ? node.data.choices.map((c, i) => ({ id: `choice${i}`, label: c.label || `Choice ${i + 1}`, inline: true }))
        : [{ id: "next", label: "Then" }];
    case "question":
      return [
        ...(node.data.choices.length > 0
          ? [
              ...node.data.choices.map((c, i) => ({
                id: `choice${i}`,
                label: c.label || `Choice ${i + 1}`,
                inline: true,
              })),
              { id: "other", label: "Other answer" },
            ]
          : [{ id: "answer", label: "Answered" }]),
        { id: "noReply", label: "No reply" },
      ];
    case "condition":
      return [
        ...node.data.rules.map((r, i) => ({ id: `rule${i}`, label: ruleLabel(r), inline: true })),
        { id: "else", label: "Otherwise" },
      ];
    case "audio":
      return [
        { id: "next", label: "Then" },
        { id: "error", label: "Error" },
      ];
    case "ai":
      return [
        ...node.data.branches.map((b) => ({ id: b, label: b, inline: true })),
        { id: "error", label: "Error" },
        { id: "noReply", label: "No reply" },
      ];
    default:
      return [{ id: "next", label: "Then" }];
  }
}

/** Drops outputs the block no longer offers (after choices or rules change). */
export function normalizeOut(node: FlowNode): FlowNode {
  const allowed = new Set(portsOf(node).map((p) => p.id));
  const out = Object.fromEntries(
    Object.entries(node.out as Record<string, string>).filter(([k]) => allowed.has(k))
  );
  return { ...node, out } as FlowNode;
}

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
      return {
        title: "Message",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text) ?? "",
        choices: node.data.choices.map((c) => c.label),
        links: node.data.links.map((l) => l.label),
        variant: "card",
      };
    case "question":
      return {
        title: "Question",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text) ?? "",
        choices: node.data.choices.map((c) => c.label),
        caption: node.data.field ? `Saves the answer as "${node.data.field}"` : undefined,
        variant: "card",
      };
    case "condition":
      return {
        title: "Condition",
        summary: `${node.data.rules.length} rule(s)`,
        rules: node.data.rules.map(ruleLabel),
        variant: "card",
      };
    case "resource":
      return {
        title: "Resource",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text) ?? "",
        links: node.data.label ? [node.data.label] : [],
        variant: "card",
      };
    case "booking":
      return {
        title: "Booking",
        summary: clip(node.data.text),
        bubble: bubbleOf(node.data.text) ?? "",
        links: node.data.label ? [node.data.label] : [],
        caption: node.data.setResult ? "Marks the lead as viable" : undefined,
        variant: "card",
      };
    case "audio": {
      const id = node.data.audioId;
      const found = id ? extras.audios?.[id] : undefined;
      const audio: CanvasNodeData["audio"] = !id
        ? { state: "none" }
        : extras.audios == null
          ? { state: "loading" }
          : found
            ? { state: "ok", name: found.name, durationSec: found.durationSec }
            : { state: "missing" };
      return {
        title: "Audio",
        summary: found ? found.name : id ? "Voice note" : "No audio chosen yet",
        audio,
        variant: "card",
      };
    }
    case "notify":
      return {
        title: "Notify me",
        summary: clip(node.data.note),
        note: node.data.note.trim() || undefined,
        variant: "card",
      };
    case "setResult":
      return {
        title: "Set result",
        summary: node.data.result,
        tag: node.data.result === "viable" ? "Viable" : "Not viable",
        variant: "card",
      };
    case "ai":
      return {
        title: "AI (n8n)",
        summary: clip(node.data.instructions),
        caption: `${node.data.mode === "write" ? "Writes the reply and picks a branch" : "Picks a branch"}: ${
          clip(node.data.instructions) || "no instructions yet"
        }`,
        variant: "card",
      };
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


// ─── Free canvas ────────────────────────────────────────────────────────────────

/** Rough height of a free-canvas card, only used to space the automatic layout. */
function freeHeight(node: FlowNode): number {
  const d = describe(node, {});
  if (d.variant === "pill") return 36;
  const inline = portsOf(node).filter((p) => p.inline).length;
  const footer = portsOf(node).filter((p) => !p.inline && p.id !== "next").length;
  let h = estimateHeight({ ...d, buttons: undefined }) + 12;
  h += 30 * inline;
  if ((d.links?.length ?? 0) > 0) h += 34;
  if (!inline && (d.choices?.length ?? 0) > 0) h += 34;
  if (d.caption) h += 22;
  if (d.note) h += 64;
  if (d.tag) h += 36;
  if (footer > 0) h += 26 * footer + 16;
  return h;
}

/** Layers the graph by distance from the start; used for nodes with no saved position. */
export function layoutGraph(g: FlowGraph): Record<string, { x: number; y: number }> {
  const depth = new Map<string, number>([[g.start, 0]]);
  const queue = [g.start];
  while (queue.length) {
    const id = queue.shift()!;
    const node = g.nodes[id];
    if (!node) continue;
    for (const target of Object.values(node.out as Record<string, string>)) {
      if (!depth.has(target) && g.nodes[target]) {
        depth.set(target, depth.get(id)! + 1);
        queue.push(target);
      }
    }
  }
  // Blocks not reachable from the trigger go in a last row.
  const last = Math.max(0, ...depth.values()) + 1;
  for (const id of Object.keys(g.nodes)) if (!depth.has(id)) depth.set(id, last);

  const levels = new Map<number, string[]>();
  for (const [id, d] of depth) levels.set(d, [...(levels.get(d) ?? []), id]);

  const out: Record<string, { x: number; y: number }> = {};
  let y = 0;
  for (const d of [...levels.keys()].sort((a, b) => a - b)) {
    const ids = levels.get(d)!;
    const width = ids.length * CARD_WIDTH + (ids.length - 1) * 60;
    let x = -width / 2;
    let tallest = 0;
    for (const id of ids) {
      const node = g.nodes[id];
      const pill = describe(node, {}).variant === "pill";
      out[id] = { x: pill ? x + (CARD_WIDTH - PILL_WIDTH) / 2 : x, y };
      x += CARD_WIDTH + 60;
      tallest = Math.max(tallest, freeHeight(node));
    }
    y += tallest + NODE_GAP + 24;
  }
  return out;
}

/** Fills in the position of every block that has none. */
export function withPositions(g: FlowGraph): FlowGraph {
  if (Object.values(g.nodes).every((n) => n.position)) return g;
  const auto = layoutGraph(g);
  return {
    ...g,
    nodes: Object.fromEntries(
      Object.entries(g.nodes).map(([id, n]) => [id, n.position ? n : { ...n, position: auto[id] }])
    ),
  };
}

/** Every block at its saved position and one arrow per connected output. */
export function graphToFreeCanvas(
  graph: FlowGraph,
  opts: { errors?: Record<string, string[]>; extras?: CanvasExtras } = {}
): { nodes: Node<CanvasNodeData>[]; edges: Edge[] } {
  const g = withPositions(graph);
  const nodes: Node<CanvasNodeData>[] = Object.entries(g.nodes).map(([nodeId, node]) => {
    const described = describe(node, opts.extras ?? {});
    return {
      id: nodeId,
      type: "block",
      position: node.position ?? { x: 0, y: 0 },
      deletable: node.type !== "trigger",
      data: {
        kind: node.type,
        nodeId,
        ...described,
        removable: node.type !== "trigger",
        ports: portsOf(node),
        errors: opts.errors?.[nodeId],
        promised: g.promisedResourceNodeId === nodeId,
        free: true,
      },
    };
  });

  const edges: Edge[] = [];
  for (const [nodeId, node] of Object.entries(g.nodes)) {
    const labels = new Map(portsOf(node).map((p) => [p.id, p]));
    for (const [port, target] of Object.entries(node.out as Record<string, string>)) {
      const info = labels.get(port);
      edges.push({
        id: `${nodeId}:${port}`,
        source: nodeId,
        sourceHandle: port,
        target,
        label: info && port !== "next" && port !== "answer" ? info.label : undefined,
      });
    }
  }
  return { nodes, edges };
}
