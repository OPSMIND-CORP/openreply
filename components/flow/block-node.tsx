"use client";

import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { BlockKind, CanvasNodeData } from "@/lib/flows/canvas";

export type BlockNodeData = CanvasNodeData & {
  selected: boolean;
  onRemove(nodeId: string): void;
};

export type BlockFlowNode = Node<BlockNodeData, "block">;

const ICONS: Record<BlockKind, string> = {
  trigger: "💬",
  opening: "👋",
  followGate: "➕",
  links: "🔗",
  wait: "⏱",
  text: "✉️",
  end: "🏁",
  message: "💬",
  question: "❓",
  condition: "🔀",
  resource: "📎",
  booking: "📅",
  notify: "🔔",
  setResult: "🏷",
};

export default function BlockNode({ data }: NodeProps<BlockFlowNode>) {
  return (
    <div
      className={`relative w-64 rounded-lg border bg-surface px-3 py-2.5 text-left shadow-sm transition-colors ${
        data.selected ? "border-accent ring-1 ring-accent/40" : "border-border hover:border-border-hover"
      }`}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="!opacity-0" />
      <div className="flex items-center gap-2">
        <span aria-hidden className="text-base leading-none">
          {ICONS[data.kind]}
        </span>
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
          {data.title}
        </span>
        {data.removable && (
          <button
            type="button"
            aria-label={`Remove ${data.title}`}
            title="Remove block"
            onClick={(e) => {
              e.stopPropagation();
              data.onRemove(data.nodeId);
            }}
            className="nodrag nopan grid h-5 w-5 shrink-0 place-items-center rounded text-muted hover:bg-surface-hover hover:text-error"
          >
            ×
          </button>
        )}
      </div>
      {data.summary && (
        <p className="mt-1 line-clamp-2 text-xs text-muted">{data.summary}</p>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!opacity-0" />
    </div>
  );
}
