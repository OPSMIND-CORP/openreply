import { z } from "zod";

export const FLOW_SCHEMA = 1;

export type NodeId = string;

export type TriggerData = {
  keywords: string[];
  wholeWordMatch: boolean;
  matchAnyWord: boolean;
  postId: string | null;
  matchAnyPost: boolean;
  pendingNextReel: boolean;
  dmTriggerEnabled: boolean;
  /** Already resolved: publicReplyMessages, or [publicReplyMessage] if the list is empty. */
  publicReply: { enabled: boolean; messages: string[] };
};

type NodeBody =
  | { type: "trigger"; data: TriggerData; out: { next: NodeId } }
  | { type: "opening"; data: { text: string; buttonLabel: string }; out: { next: NodeId } }
  | {
      type: "followGate";
      data: { prompt: string | null; buttonLabel: string | null };
      out: { next: NodeId };
    }
  | {
      type: "links";
      data: {
        text: string;
        linkButtonLabel: string | null;
        /** The campaign's original tracked links, in send order (set when unlocked). */
        trackedLinkIds?: string[];
      };
      out: { next: NodeId };
    }
  | {
      type: "wait";
      data: { minutes: number };
      // windowClosed: taken when the 24 h messaging window is closed after the wait.
      out: { next: NodeId; windowClosed?: NodeId };
    }
  | { type: "text"; data: { text: string }; out: { next: NodeId } }
  | { type: "end"; data: Record<string, never>; out: Record<string, never> }
  | {
      type: "message";
      data: {
        text: string;
        links: { label: string; url: string; trackedLinkId?: string }[];
        choices: { label: string }[];
      };
      out: Partial<Record<"next" | `choice${number}`, NodeId>>;
    }
  | {
      type: "question";
      data: {
        text: string;
        field: string;
        choices: { label: string }[];
        timeoutMinutes: number;
      };
      out: Partial<Record<"answer" | "other" | "noReply" | `choice${number}`, NodeId>>;
    }
  | {
      type: "condition";
      data: {
        rules: {
          field: string;
          op: "equals" | "contains" | "isSet" | "follows";
          value?: string;
        }[];
      };
      out: Partial<Record<`rule${number}` | "else", NodeId>>;
    }
  | {
      type: "resource";
      data: { text: string; label: string; url: string; trackedLinkId?: string };
      out: { next: NodeId };
    }
  | {
      type: "booking";
      data: {
        text: string;
        label: string;
        url: string;
        trackedLinkId?: string;
        setResult?: "viable";
      };
      out: { next: NodeId };
    }
  | {
      type: "audio";
      data: { audioId: string };
      // error: taken when the audio can't be sent (missing, rejected by Meta); next if not connected.
      out: { next: NodeId; error?: NodeId };
    }
  | { type: "notify"; data: { note: string }; out: { next?: NodeId } }
  | {
      type: "setResult";
      data: { result: "viable" | "no_viable" };
      out: { next: NodeId };
    }
  | {
      type: "ai";
      data: {
        webhookUrl: string;
        mode: "decide" | "write";
        instructions: string;
        branches: string[];
        maxChars?: number;
        maxTurns?: number;
        timeoutMinutes: number;
      };
      // One output per branch, plus "error" and "noReply".
      out: Record<string, NodeId>;
    };

/** Every node can carry its place on the canvas. */
export type FlowNode = NodeBody & { position?: { x: number; y: number } };

export type FlowGraph = {
  schema: typeof FLOW_SCHEMA;
  start: NodeId;
  nodes: Record<NodeId, FlowNode>;
  /** The resource the flow promised in the comment reply; always delivered once. */
  promisedResourceNodeId?: NodeId;
};

const next = z.object({ next: z.string() });
const ports = z.record(z.string(), z.string());
const position = z.object({ x: z.number(), y: z.number() }).optional();
const choices = z.array(z.object({ label: z.string() }));
const link = z.object({
  label: z.string(),
  url: z.string(),
  trackedLinkId: z.string().optional(),
});

const nodeSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("trigger"),
    data: z.object({
      keywords: z.array(z.string()),
      wholeWordMatch: z.boolean(),
      matchAnyWord: z.boolean(),
      postId: z.string().nullable(),
      matchAnyPost: z.boolean(),
      pendingNextReel: z.boolean(),
      dmTriggerEnabled: z.boolean(),
      publicReply: z.object({
        enabled: z.boolean(),
        messages: z.array(z.string()),
      }),
    }),
    out: next,
  }),
  z.object({
    type: z.literal("opening"),
    data: z.object({ text: z.string(), buttonLabel: z.string() }),
    out: next,
  }),
  z.object({
    type: z.literal("followGate"),
    data: z.object({
      prompt: z.string().nullable(),
      buttonLabel: z.string().nullable(),
    }),
    out: next,
  }),
  z.object({
    type: z.literal("links"),
    data: z.object({
      text: z.string(),
      linkButtonLabel: z.string().nullable(),
      trackedLinkIds: z.array(z.string()).optional(),
    }),
    out: next,
  }),
  z.object({
    type: z.literal("wait"),
    data: z.object({ minutes: z.number().min(0) }),
    out: z.object({ next: z.string(), windowClosed: z.string().optional() }),
  }),
  z.object({
    type: z.literal("text"),
    data: z.object({ text: z.string() }),
    out: next,
  }),
  z.object({
    type: z.literal("end"),
    data: z.object({}),
    out: z.object({}),
  }),
  z.object({
    type: z.literal("message"),
    data: z.object({ text: z.string(), links: z.array(link), choices }),
    out: ports,
  }),
  z.object({
    type: z.literal("question"),
    data: z.object({
      text: z.string(),
      field: z.string(),
      choices,
      timeoutMinutes: z.number(),
    }),
    out: ports,
  }),
  z.object({
    type: z.literal("condition"),
    data: z.object({
      rules: z.array(
        z.object({
          field: z.string(),
          op: z.enum(["equals", "contains", "isSet", "follows"]),
          value: z.string().optional(),
        })
      ),
    }),
    out: ports,
  }),
  z.object({
    type: z.literal("resource"),
    data: link.extend({ text: z.string() }),
    out: next,
  }),
  z.object({
    type: z.literal("booking"),
    data: link.extend({ text: z.string(), setResult: z.literal("viable").optional() }),
    out: next,
  }),
  z.object({
    type: z.literal("audio"),
    data: z.object({ audioId: z.string() }),
    out: z.object({ next: z.string(), error: z.string().optional() }),
  }),
  z.object({
    type: z.literal("notify"),
    data: z.object({ note: z.string() }),
    out: z.object({ next: z.string().optional() }),
  }),
  z.object({
    type: z.literal("setResult"),
    data: z.object({ result: z.enum(["viable", "no_viable"]) }),
    out: next,
  }),
  z.object({
    type: z.literal("ai"),
    data: z.object({
      webhookUrl: z.string(),
      mode: z.enum(["decide", "write"]),
      instructions: z.string(),
      branches: z.array(z.string()),
      maxChars: z.number().optional(),
      maxTurns: z.number().optional(),
      timeoutMinutes: z.number(),
    }),
    out: ports,
  }),
]);

// Every node may carry an optional canvas position.
const nodeWithPosition = nodeSchema.options.map((o) => o.extend({ position }));
const nodeSchemaFinal = z.discriminatedUnion(
  "type",
  nodeWithPosition as unknown as [(typeof nodeWithPosition)[number], ...(typeof nodeWithPosition)[number][]]
);

const graphSchema = z.object({
  schema: z.literal(FLOW_SCHEMA),
  start: z.string(),
  nodes: z.record(z.string(), nodeSchemaFinal),
  promisedResourceNodeId: z.string().optional(),
});

/** Validates a graph; throws if the shape is wrong or any edge dangles. */
export function parseFlowGraph(json: unknown): FlowGraph {
  const graph = graphSchema.parse(json) as FlowGraph;
  if (!graph.nodes[graph.start]) {
    throw new Error(`Flow start "${graph.start}" does not exist`);
  }
  for (const [id, node] of Object.entries(graph.nodes)) {
    for (const [port, target] of Object.entries(node.out as Record<string, string>)) {
      if (!graph.nodes[target]) {
        throw new Error(`Flow node "${id}" output "${port}" points to missing node "${target}"`);
      }
    }
  }
  if (graph.promisedResourceNodeId && !graph.nodes[graph.promisedResourceNodeId]) {
    throw new Error(
      `Flow promised resource "${graph.promisedResourceNodeId}" does not exist`
    );
  }
  return graph;
}

// The editor saves work in progress, where some outputs are not connected yet.
const looseNodes = nodeSchema.options.map((o) => o.extend({ out: ports, position }));
const looseGraphSchema = z.object({
  schema: z.literal(FLOW_SCHEMA),
  start: z.string(),
  nodes: z.record(
    z.string(),
    z.discriminatedUnion(
      "type",
      looseNodes as unknown as [(typeof looseNodes)[number], ...(typeof looseNodes)[number][]]
    )
  ),
  promisedResourceNodeId: z.string().optional(),
});

/**
 * Like parseFlowGraph but accepts blocks with unconnected required outputs
 * (validateForPublish reports those). The result is only safe to run after it
 * passed validateForPublish and parseFlowGraph.
 */
export function parseDraftGraph(json: unknown): FlowGraph {
  const graph = looseGraphSchema.parse(json) as unknown as FlowGraph;
  if (!graph.nodes[graph.start]) {
    throw new Error(`Flow start "${graph.start}" does not exist`);
  }
  for (const [id, node] of Object.entries(graph.nodes)) {
    for (const [port, target] of Object.entries(node.out as Record<string, string>)) {
      if (!graph.nodes[target]) {
        throw new Error(`Flow node "${id}" output "${port}" points to missing node "${target}"`);
      }
    }
  }
  return graph;
}
