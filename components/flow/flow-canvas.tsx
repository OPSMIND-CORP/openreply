"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { FlowGraph } from "@/lib/flows/graph";
import {
  graphToCanvas,
  type CanvasEdgeData,
  type CanvasExtras,
  type OptionalBlock,
} from "@/lib/flows/canvas";
import { Plus } from "lucide-react";
import { IconTile } from "./block-meta";
import BlockNode, { type BlockNodeData } from "./block-node";

export type FlowCanvasProps = {
  graph: FlowGraph;
  selectedNodeId: string | null;
  onSelect(nodeId: string): void;
  onAdd(block: OptionalBlock): void;
  onRemove(nodeId: string): void;
  extras?: CanvasExtras;
};

const BLOCK_INFO: Record<
  OptionalBlock,
  { label: string; description: string; kind: "opening" | "followGate" | "text" }
> = {
  opening: {
    label: "Opening DM",
    description: "A first message with a button, so the conversation can continue",
    kind: "opening",
  },
  followGate: {
    label: "Follow to unlock",
    description: "Only send the link to followers",
    kind: "followGate",
  },
  followUp: {
    label: "Follow-up",
    description: "A message some minutes after the link",
    kind: "text",
  },
};

type InsertEdgeData = CanvasEdgeData & { onAdd(block: OptionalBlock): void };

function InsertEdge({
  sourceX,
  sourceY,
  targetX,
  targetY,
  data,
  markerEnd,
}: EdgeProps<Edge<InsertEdgeData>>) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const [path, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    borderRadius: 12,
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as globalThis.Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  const insertable = data?.insertable ?? [];

  return (
    <>
      <BaseEdge path={path} markerEnd={markerEnd} style={{ stroke: "#d4d4d8", strokeWidth: 1.5 }} />
      {insertable.length > 0 && (
        <EdgeLabelRenderer>
          <div
            ref={ref}
            className="nodrag nopan absolute"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: "all",
              zIndex: open ? 1001 : undefined,
            }}
          >
            <button
              type="button"
              aria-label="Add a block"
              title="Add a block"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
              className={`grid h-6 w-6 place-items-center rounded-full border bg-white shadow-sm transition-colors hover:border-accent hover:text-accent ${
                open ? "border-accent text-accent" : "border-border text-muted"
              }`}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2.25} />
            </button>
            {open && (
              <div
                role="menu"
                className="absolute left-9 top-1/2 z-20 w-64 -translate-y-1/2 rounded-xl border border-border bg-white p-1.5 shadow-lg"
              >
                {insertable.map((block) => {
                  const info = BLOCK_INFO[block];
                  return (
                    <button
                      key={block}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpen(false);
                        data?.onAdd(block);
                      }}
                      className="flex w-full items-start gap-2.5 rounded-lg p-2 text-left hover:bg-zinc-50"
                    >
                      <IconTile kind={info.kind} />
                      <span className="min-w-0">
                        <span className="block text-[13px] font-semibold text-foreground">{info.label}</span>
                        <span className="block text-xs leading-4 text-muted">{info.description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

// Defined at module level so React Flow does not remount nodes on every render.
const nodeTypes = { block: BlockNode };
const edgeTypes = { default: InsertEdge };

// Refits only when blocks are added or removed, without remounting the canvas.
function AutoFit({ ids }: { ids: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const t = setTimeout(() => fitView({ padding: "48px", maxZoom: 1, duration: 200 }), 0);
    return () => clearTimeout(t);
  }, [ids, fitView]);
  return null;
}

export default function FlowCanvas({
  graph,
  selectedNodeId,
  onSelect,
  onAdd,
  onRemove,
  extras,
}: FlowCanvasProps) {
  const { nodes, edges } = useMemo(() => {
    const base = graphToCanvas(graph, extras);
    return {
      nodes: base.nodes.map((n): Node<BlockNodeData> => ({
        ...n,
        draggable: false,
        data: { ...n.data, selected: n.id === selectedNodeId, onRemove },
      })),
      edges: base.edges.map((e): Edge<InsertEdgeData> => ({
        ...e,
        type: "default",
        markerEnd: { type: MarkerType.ArrowClosed, color: "#d4d4d8", width: 16, height: 16 },
        data: { insertable: e.data?.insertable ?? [], onAdd },
      })),
    };
  }, [graph, selectedNodeId, onAdd, onRemove, extras]);

  return (
    <ReactFlowProvider>
      <div className="h-[720px] max-h-[calc(100vh-220px)] min-h-[520px] w-full min-w-0 overflow-hidden rounded-xl border border-border bg-[#fafafa]">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          className="light"
          style={{ colorScheme: "light", background: "#fafafa" }}
          fitView
          minZoom={0.3}
          maxZoom={1.5}
          fitViewOptions={{ padding: "48px", maxZoom: 1 }}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag
          zoomOnScroll
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => onSelect(node.id)}
        >
          <Background variant={BackgroundVariant.Dots} gap={20} size={1.6} color="#c4c4cc" />
          <Controls
            showInteractive={false}
            position="bottom-right"
            className="!overflow-hidden !rounded-lg !border !border-border !bg-white !shadow-sm [&_button]:!border-border [&_button]:!bg-white [&_button:hover]:!bg-zinc-50"
          />
          <AutoFit ids={nodes.map((n) => n.id).join(",")} />
        </ReactFlow>
      </div>
    </ReactFlowProvider>
  );
}
