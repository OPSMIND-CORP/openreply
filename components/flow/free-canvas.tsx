"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MarkerType,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useNodesState,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { FlowGraph } from "@/lib/flows/graph";
import { graphToFreeCanvas, type BlockKind, type CanvasExtras } from "@/lib/flows/canvas";
import { IconTile } from "./block-meta";
import BlockNode, { type BlockNodeData } from "./block-node";

export type PaletteKind = Extract<
  BlockKind,
  "message" | "question" | "condition" | "resource" | "booking" | "audio" | "notify" | "setResult" | "wait" | "ai" | "end"
>;

const PALETTE: { kind: PaletteKind; label: string }[] = [
  { kind: "message", label: "Message" },
  { kind: "question", label: "Question" },
  { kind: "condition", label: "Condition" },
  { kind: "resource", label: "Resource" },
  { kind: "booking", label: "Booking" },
  { kind: "audio", label: "Audio" },
  { kind: "notify", label: "Notify me" },
  { kind: "setResult", label: "Set result" },
  { kind: "wait", label: "Wait" },
  { kind: "ai", label: "AI (n8n)" },
  { kind: "end", label: "End" },
];

export type FreeCanvasProps = {
  graph: FlowGraph;
  errors: Record<string, string[]>;
  selectedNodeId: string | null;
  onSelect(nodeId: string): void;
  onConnect(source: string, port: string, target: string): void;
  onDisconnect(source: string, port: string): void;
  onMove(nodeId: string, position: { x: number; y: number }): void;
  onAdd(kind: PaletteKind, position: { x: number; y: number }): void;
  onRemove(nodeId: string): void;
  extras?: CanvasExtras;
};

// Module level so React Flow does not remount nodes on every render.
const nodeTypes = { block: BlockNode };

// Fits the view when the editor opens (after the cards are measured); later
// additions land in the middle of the current view instead of moving it.
function InitialFit({ ready }: { ready: boolean }) {
  const { fitView } = useReactFlow();
  const done = useRef(false);
  useEffect(() => {
    if (!ready || done.current) return;
    done.current = true;
    const t = setTimeout(() => fitView({ padding: "56px", maxZoom: 1 }), 150);
    return () => clearTimeout(t);
  }, [ready, fitView]);
  return null;
}

function Inner(p: FreeCanvasProps) {
  const { screenToFlowPosition } = useReactFlow();
  const wrapper = useRef<HTMLDivElement>(null);
  const [added, setAdded] = useState(0);

  const base = useMemo(() => {
    const c = graphToFreeCanvas(p.graph, { errors: p.errors, extras: p.extras });
    return {
      nodes: c.nodes.map((n): Node<BlockNodeData> => ({
        ...n,
        data: { ...n.data, selected: n.id === p.selectedNodeId, onRemove: p.onRemove },
      })),
      edges: c.edges.map((e): Edge => ({
        ...e,
        type: "smoothstep",
        markerEnd: { type: MarkerType.ArrowClosed, color: "#a1a1aa", width: 16, height: 16 },
        style: { stroke: "#a1a1aa", strokeWidth: 1.5 },
        labelStyle: { fontSize: 11, fill: "#52525b" },
        labelBgStyle: { fill: "#fafafa" },
      })),
    };
  }, [p.graph, p.errors, p.extras, p.selectedNodeId, p.onRemove]);

  const [nodes, setNodes, onNodesChange] = useNodesState<Node<BlockNodeData>>(base.nodes);
  useEffect(() => {
    // Keep what React Flow measured so cards don't flash while the graph updates.
    setNodes((cur) =>
      base.nodes.map((n) => ({ ...n, measured: cur.find((c) => c.id === n.id)?.measured }))
    );
  }, [base.nodes, setNodes]);

  const onConnect = useCallback(
    (c: Connection) => {
      if (c.source && c.target && c.source !== c.target) {
        p.onConnect(c.source, c.sourceHandle ?? "next", c.target);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [p.onConnect]
  );

  function addBlock(kind: PaletteKind) {
    const box = wrapper.current?.getBoundingClientRect();
    const center = box
      ? screenToFlowPosition({ x: box.left + box.width / 2, y: box.top + box.height / 2 })
      : { x: 0, y: 0 };
    const nudge = (added % 5) * 24;
    setAdded((n) => n + 1);
    p.onAdd(kind, { x: center.x - 150 + nudge, y: center.y - 60 + nudge });
  }

  return (
    <div
      ref={wrapper}
      className="h-[720px] max-h-[calc(100vh-220px)] min-h-[520px] w-full min-w-0 overflow-hidden rounded-xl border border-border bg-[#fafafa]"
    >
      <ReactFlow
        nodes={nodes}
        edges={base.edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onConnect={onConnect}
        onNodeDragStop={(_, node) => p.onMove(node.id, node.position)}
        onEdgesDelete={(edges) => edges.forEach((e) => p.onDisconnect(e.source, e.sourceHandle ?? "next"))}
        onNodesDelete={(ns) => ns.forEach((n) => p.onRemove(n.id))}
        onNodeClick={(_, node) => p.onSelect(node.id)}
        isValidConnection={(c) => c.source !== c.target}
        deleteKeyCode={["Backspace", "Delete"]}
        className="light"
        style={{ colorScheme: "light", background: "#fafafa" }}
        fitView
        fitViewOptions={{ padding: "48px", maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.5}
        panOnDrag
        zoomOnScroll
        connectionLineStyle={{ stroke: "#f97316", strokeWidth: 1.5 }}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.6} color="#c4c4cc" />
        <Controls
          showInteractive={false}
          position="bottom-right"
          className="!overflow-hidden !rounded-lg !border !border-border !bg-white !shadow-sm [&_button]:!border-border [&_button]:!bg-white [&_button:hover]:!bg-zinc-50"
        />
        <InitialFit ready={nodes.length > 0} />
        <Panel position="top-left" className="!m-3">
          <div className="w-44 rounded-xl border border-border bg-white p-1.5 shadow-md">
            <p className="px-2 pb-1 pt-1.5 text-[10px] font-semibold uppercase tracking-wider text-muted">
              Add a block
            </p>
            {PALETTE.map((b) => (
              <button
                key={b.kind}
                type="button"
                onClick={() => addBlock(b.kind)}
                className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[13px] font-medium text-foreground hover:bg-zinc-50"
              >
                <IconTile kind={b.kind} size={24} />
                {b.label}
              </button>
            ))}
          </div>
        </Panel>
      </ReactFlow>
    </div>
  );
}

export default function FreeFlowCanvas(props: FreeCanvasProps) {
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  );
}
