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

export type FlowNode =
  | { type: "trigger"; data: TriggerData; out: { next: NodeId } }
  | { type: "opening"; data: { text: string; buttonLabel: string }; out: { next: NodeId } }
  | {
      type: "followGate";
      data: { prompt: string | null; buttonLabel: string | null };
      out: { next: NodeId };
    }
  | {
      type: "links";
      data: { text: string; linkButtonLabel: string | null };
      out: { next: NodeId };
    }
  | { type: "wait"; data: { minutes: number }; out: { next: NodeId } }
  | { type: "text"; data: { text: string }; out: { next: NodeId } }
  | { type: "end"; data: Record<string, never>; out: Record<string, never> };

export type FlowGraph = {
  schema: typeof FLOW_SCHEMA;
  start: NodeId;
  nodes: Record<NodeId, FlowNode>;
};

const next = z.object({ next: z.string() });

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
    data: z.object({ text: z.string(), linkButtonLabel: z.string().nullable() }),
    out: next,
  }),
  z.object({
    type: z.literal("wait"),
    data: z.object({ minutes: z.number().min(0) }),
    out: next,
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
]);

const graphSchema = z.object({
  schema: z.literal(FLOW_SCHEMA),
  start: z.string(),
  nodes: z.record(z.string(), nodeSchema),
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
  return graph;
}
