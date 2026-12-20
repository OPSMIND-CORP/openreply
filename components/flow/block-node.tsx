"use client";

import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { ExternalLink, Globe, UserCheck, X } from "lucide-react";
import type { CanvasNodeData } from "@/lib/flows/canvas";
import { BLOCK_META, CATEGORY_LABEL, IconTile } from "./block-meta";
import FreeBlock from "./free-block";

export type BlockNodeData = CanvasNodeData & {
  selected: boolean;
  onRemove(nodeId: string): void;
};

export type BlockFlowNode = Node<BlockNodeData, "block">;

function RemoveButton({ data }: { data: BlockNodeData }) {
  if (!data.removable) return null;
  return (
    <button
      type="button"
      aria-label={`Remove ${data.title}`}
      title="Remove block"
      onClick={(e) => {
        e.stopPropagation();
        data.onRemove(data.nodeId);
      }}
      className={`nodrag nopan grid h-6 w-6 shrink-0 place-items-center rounded-md text-muted transition-opacity hover:bg-zinc-100 hover:text-error group-hover:opacity-100 ${
        data.selected ? "opacity-100" : "opacity-0"
      }`}
    >
      <X className="h-3.5 w-3.5" />
    </button>
  );
}

function Pill({ data }: { data: BlockNodeData }) {
  const { icon: Icon } = BLOCK_META[data.kind];
  return (
    <div
      className={`group relative mx-auto flex h-9 w-[150px] items-center justify-center gap-1.5 rounded-full border bg-white text-xs font-medium text-zinc-600 shadow-sm transition-shadow hover:shadow-md ${
        data.selected ? "border-accent ring-2 ring-accent/30" : "border-border"
      }`}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="!opacity-0" />
      <Icon className="h-3.5 w-3.5 text-zinc-500" />
      <span>{data.title}</span>
      {data.removable && (
        <span className="absolute -right-8 top-1/2 -translate-y-1/2">
          <RemoveButton data={data} />
        </span>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!opacity-0" />
    </div>
  );
}

export default function BlockNode({ data }: NodeProps<BlockFlowNode>) {
  if (data.free) return <FreeBlock data={data} />;
  if (data.variant === "pill") return <Pill data={data} />;
  const { category } = BLOCK_META[data.kind];
  const isTrigger = data.kind === "trigger";
  const hasBubble = data.bubble !== undefined || data.buttons !== undefined;

  return (
    <div
      className={`group relative w-[300px] cursor-pointer rounded-xl border bg-white p-4 text-left shadow-sm transition-shadow hover:shadow-md ${
        data.selected ? "border-accent ring-2 ring-accent/40" : "border-border"
      }`}
    >
      <Handle type="target" position={Position.Top} isConnectable={false} className="!opacity-0" />
      <div className="flex items-center gap-2.5">
        <IconTile kind={data.kind} />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase leading-3 tracking-wider text-muted">
            {CATEGORY_LABEL[category]}
          </p>
          <p className="truncate text-sm font-semibold leading-5 text-foreground">{data.title}</p>
        </div>
        <RemoveButton data={data} />
      </div>

      {isTrigger && (
        <div className="mt-3 space-y-2">
          {data.meta && (
            <p className="flex items-center gap-1.5 text-xs text-zinc-600">
              <Globe className="h-3.5 w-3.5 shrink-0 text-muted" />
              <span className="truncate">{data.meta}</span>
            </p>
          )}
          <div className="flex flex-wrap gap-1.5">
            {data.chips && data.chips.length > 0 ? (
              data.chips.map((c) => (
                <span key={c} className="rounded-full bg-orange-50 px-2 py-0.5 text-xs font-medium text-accent">
                  {c}
                </span>
              ))
            ) : (
              <span className="text-xs italic text-muted">No keywords yet</span>
            )}
            {data.extraChip && (
              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-xs font-medium text-zinc-600">
                {data.extraChip}
              </span>
            )}
          </div>
        </div>
      )}

      {!isTrigger && hasBubble && (
        <div className="mt-3">
          {data.bubble ? (
            <p className="line-clamp-4 whitespace-pre-line rounded-2xl rounded-tl-md bg-zinc-100 px-3 py-2 text-[13px] leading-[19px] text-zinc-800">
              {data.bubble}
            </p>
          ) : (
            <p className="rounded-2xl bg-zinc-50 px-3 py-2 text-[13px] italic text-muted">No message yet</p>
          )}
          {data.buttons && data.buttons.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {data.buttons.map((b) => (
                <span
                  key={b}
                  className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-white px-3 py-1 text-xs font-medium text-zinc-700"
                >
                  {data.kind === "links" ? (
                    <ExternalLink className="h-3 w-3 shrink-0 text-muted" />
                  ) : data.kind === "followGate" ? (
                    <UserCheck className="h-3 w-3 shrink-0 text-muted" />
                  ) : null}
                  <span className="truncate">{b}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
      <Handle type="source" position={Position.Bottom} isConnectable={false} className="!opacity-0" />
    </div>
  );
}
