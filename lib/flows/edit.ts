import { normalizeOut } from "./canvas";
import type { FlowGraph, FlowNode } from "./graph";

/** Block types the free canvas lets you add. */
export type AddableKind =
  | "message"
  | "question"
  | "condition"
  | "resource"
  | "booking"
  | "audio"
  | "notify"
  | "setResult"
  | "wait"
  | "ai"
  | "end";

/** What moved when a block's indexed or named outputs changed, so the arrows follow. */
export type OutShift =
  | { prefix: "choice" | "rule"; removedIndex: number }
  /** Named outputs that were renamed (AI branches): old name to new name. */
  | { renamed: Record<string, string> };

/** A new block with example text the owner can edit. */
export function newNode(kind: AddableKind): FlowNode {
  return fresh(kind) as FlowNode;
}

// Outputs start unconnected; the editor reports them until the owner draws the arrows.
function fresh(kind: AddableKind): unknown {
  switch (kind) {
    case "message":
      return {
        type: "message",
        data: { text: "¡Hola {username}! ¿Quieres que te lo envíe?", links: [], choices: [{ label: "Sí, envíamelo" }] },
        out: {},
      };
    case "question":
      return {
        type: "question",
        data: { text: "¿A qué te dedicas?", field: "answer", choices: [], timeoutMinutes: 60 },
        out: {},
      };
    case "condition":
      return { type: "condition", data: { rules: [{ field: "answer", op: "isSet" }] }, out: {} };
    case "resource":
      return {
        type: "resource",
        data: { text: "Aquí lo tienes:", label: "Abrir recurso", url: "https://" },
        out: {},
      };
    case "booking":
      return {
        type: "booking",
        data: { text: "Elige el hueco que mejor te venga:", label: "Reservar llamada", url: "https://" },
        out: {},
      };
    case "audio":
      return { type: "audio", data: { audioId: "" }, out: {} };
    case "notify":
      return { type: "notify", data: { note: "This lead needs you" }, out: {} };
    case "setResult":
      return { type: "setResult", data: { result: "viable" }, out: {} };
    case "wait":
      return { type: "wait", data: { minutes: 10 }, out: {} };
    case "ai":
      return {
        type: "ai",
        data: {
          webhookUrl: "",
          mode: "decide",
          instructions:
            "Descubre el sector de la persona y su situación con una pregunta cada vez. Elige viable si es un negocio con clientes y necesita ayuda; elige no_viable si no encaja.",
          branches: ["viable", "no_viable"],
          timeoutMinutes: 60,
        },
        out: {},
      };
    case "end":
      return { type: "end", data: {}, out: {} };
  }
}

export function uniqueId(g: FlowGraph, kind: string): string {
  let n = 1;
  while (g.nodes[`${kind}_${n}`]) n++;
  return `${kind}_${n}`;
}

export function addNode(
  g: FlowGraph,
  kind: AddableKind,
  position: { x: number; y: number }
): { graph: FlowGraph; id: string } {
  const id = uniqueId(g, kind);
  return {
    id,
    graph: { ...g, nodes: { ...g.nodes, [id]: { ...newNode(kind), position } } },
  };
}

/** Removes a block and every arrow that pointed at it. */
export function removeNode(g: FlowGraph, id: string): FlowGraph {
  if (id === g.start) return g;
  const nodes: Record<string, FlowNode> = {};
  for (const [k, node] of Object.entries(g.nodes)) {
    if (k === id) continue;
    const out = Object.fromEntries(
      Object.entries(node.out as Record<string, string>).filter(([, t]) => t !== id)
    );
    nodes[k] = { ...node, out } as FlowNode;
  }
  const next: FlowGraph = { ...g, nodes };
  if (g.promisedResourceNodeId === id) delete next.promisedResourceNodeId;
  return next;
}

export function connect(g: FlowGraph, source: string, port: string, target: string): FlowGraph {
  const node = g.nodes[source];
  if (!node || !g.nodes[target] || target === g.start) return g;
  return {
    ...g,
    nodes: { ...g.nodes, [source]: { ...node, out: { ...node.out, [port]: target } } as FlowNode },
  };
}

export function disconnect(g: FlowGraph, source: string, port: string): FlowGraph {
  const node = g.nodes[source];
  if (!node) return g;
  const out = { ...(node.out as Record<string, string>) };
  delete out[port];
  return { ...g, nodes: { ...g.nodes, [source]: { ...node, out } as FlowNode } };
}

/**
 * Replaces a block. `shift` tells which indexed outputs moved (a choice or rule
 * was removed at that index) so the arrows of the ones after it follow them.
 */
export function updateNode(
  g: FlowGraph,
  id: string,
  node: FlowNode,
  shift?: OutShift
): FlowGraph {
  let out = node.out as Record<string, string>;
  if (shift && "renamed" in shift) {
    out = {};
    for (const [port, target] of Object.entries(node.out as Record<string, string>)) {
      out[shift.renamed[port] ?? port] = target;
    }
  } else if (shift) {
    const re = new RegExp(`^${shift.prefix}(\\d+)$`);
    out = {};
    for (const [port, target] of Object.entries(node.out as Record<string, string>)) {
      const m = port.match(re);
      if (!m) out[port] = target;
      else {
        const i = Number(m[1]);
        if (i < shift.removedIndex) out[port] = target;
        else if (i > shift.removedIndex) out[`${shift.prefix}${i - 1}`] = target;
      }
    }
  }
  const next = normalizeOut({ ...node, out } as FlowNode);
  return { ...g, nodes: { ...g.nodes, [id]: next } };
}

/** Branch names the AI block cannot use: they are its own exits. */
export const RESERVED_BRANCHES: ReadonlySet<string> = new Set(["error", "noReply", "pide_recurso"]);

/**
 * Turns what the owner types into a branch name (`[a-z_]+`): "No viable" becomes
 * `no_viable`. A trailing underscore is kept so typing a space does not lose it.
 */
export function normalizeBranchName(raw: string): string {
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\s-]+/g, "_")
    .replace(/[^a-z_]/g, "")
    .replace(/_+/g, "_")
    .replace(/^_/, "")
    .slice(0, 30);
}
