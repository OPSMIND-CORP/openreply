"use client";

import { useEffect, useMemo, useState } from "react";
import {
  BaseEdge,
  EdgeLabelRenderer,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  getStraightPath,
  type Edge,
  type EdgeProps,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { FlowGraph } from "@/lib/flows/graph";
import {
  graphToCanvas,
  type CanvasEdgeData,
  type OptionalBlock,
} from "@/lib/flows/canvas";
import BlockNode, { type BlockNodeData } from "./block-node";

export type FlowCanvasProps = {
  graph: FlowGraph;
  selectedNodeId: string | null;
  onSelect(nodeId: string): void;
  onAdd(block: OptionalBlock): void;
  onRemove(nodeId: string): void;
};

const BLOCK_LABELS: Record<OptionalBlock, string> = {
  opening: "Opening DM",
  followGate: "Follow to unlock",
  followUp: "Follow-up",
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
  const [path, labelX, labelY] = getStraightPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
  });
  const insertable = data?.insertable ?? [];

  return (
    <>
      <BaseEdge path={path} markerEnd={markerEnd} />
      {insertable.length > 0 && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan absolute"
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
              pointerEvents: "all",
            }}
          >
            <button
              type="button"
              aria-label="Add a block"
              title="Add a block"
              onClick={() => setOpen((v) => !v)}
              className="grid h-6 w-6 place-items-center rounded-full border border-border bg-background text-sm text-muted hover:border-accent hover:text-accent"
            >
              +
            </button>
            {open && (
              <div className="absolute left-8 top-1/2 z-10 w-40 -translate-y-1/2 rounded-lg border border-border bg-background p-1 shadow-md">
                {insertable.map((block) => (
                  <button
                    key={block}
                    type="button"
                    onClick={() => {
                      setOpen(false);
                      data?.onAdd(block);
                    }}
                    className="block w-full rounded px-2 py-1.5 text-left text-xs text-foreground hover:bg-surface-hover"
                  >
                    {BLOCK_LABELS[block]}
                  </button>
                ))}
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
    const t = setTimeout(() => fitView({ padding: 0.2, duration: 200 }), 0);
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
}: FlowCanvasProps) {
  const { nodes, edges } = useMemo(() => {
    const base = graphToCanvas(graph);
    return {
      nodes: base.nodes.map((n): Node<BlockNodeData> => ({
        ...n,
        draggable: false,
        data: { ...n.data, selected: n.id === selectedNodeId, onRemove },
      })),
      edges: base.edges.map((e): Edge<InsertEdgeData> => ({
        ...e,
        type: "default",
        data: { insertable: e.data?.insertable ?? [], onAdd },
      })),
    };
  }, [graph, selectedNodeId, onAdd, onRemove]);

  return (
    <ReactFlowProvider>
      <div className="h-[640px] w-full min-w-0 overflow-hidden rounded-lg border border-border bg-background">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          fitView
          fitViewOptions={{ padding: 0.2 }}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag
          zoomOnScroll
          proOptions={{ hideAttribution: true }}
          onNodeClick={(_, node) => onSelect(node.id)}
        >
          <AutoFit ids={nodes.map((n) => n.id).join(",")} />
        </ReactFlow>
      </div>
    </ReactFlowProvider>
  );
}
