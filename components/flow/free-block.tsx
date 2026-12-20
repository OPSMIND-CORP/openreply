"use client";

import { useEffect } from "react";
import { Handle, Position, useUpdateNodeInternals } from "@xyflow/react";
import { AlertCircle, BellRing, ExternalLink, Globe, Star, Tag, TriangleAlert, X } from "lucide-react";
import { formatDuration } from "@/components/audio/audio-library";
import { BLOCK_META, CATEGORY_LABEL, IconTile } from "./block-meta";
import type { BlockNodeData } from "./block-node";

const HANDLE = "!h-3 !w-3 !border-2 !border-white !bg-zinc-400 hover:!bg-accent";

function Remove({ data }: { data: BlockNodeData }) {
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

function PortPill({ id, label }: { id: string; label: string }) {
  return (
    <div className="relative flex w-full items-center rounded-full border border-border bg-white px-3 py-1 text-xs font-medium text-zinc-700">
      <span className="truncate">{label}</span>
      <Handle type="source" position={Position.Right} id={id} className={HANDLE} style={{ right: -16 }} />
    </div>
  );
}

function PortRow({ id, label }: { id: string; label: string }) {
  return (
    <div className="relative flex items-center justify-end text-xs text-muted">
      <span className="pr-1">{label}</span>
      <Handle type="source" position={Position.Right} id={id} className={HANDLE} style={{ right: -16 }} />
    </div>
  );
}

export default function FreeBlock({ data }: { data: BlockNodeData }) {
  const updateInternals = useUpdateNodeInternals();
  const portKey = (data.ports ?? []).map((p) => p.id).join("|");
  useEffect(() => {
    updateInternals(data.nodeId);
  }, [portKey, data.nodeId, updateInternals]);

  const { icon: Icon, category } = BLOCK_META[data.kind];
  const ports = data.ports ?? [];
  const hasErrors = (data.errors?.length ?? 0) > 0;
  const ring = hasErrors
    ? "border-error ring-2 ring-error/25"
    : data.selected
      ? "border-accent ring-2 ring-accent/40"
      : "border-border";
  const isTrigger = data.kind === "trigger";

  if (data.variant === "pill") {
    return (
      <div
        className={`group relative mx-auto flex h-9 w-[150px] items-center justify-center gap-1.5 rounded-full border bg-white text-xs font-medium text-zinc-600 shadow-sm transition-shadow hover:shadow-md ${ring}`}
      >
        <Handle type="target" position={Position.Top} className={HANDLE} />
        <Icon className="h-3.5 w-3.5 text-zinc-500" />
        <span>{data.title}</span>
        {data.removable && (
          <span className="absolute -right-8 top-1/2 -translate-y-1/2">
            <Remove data={data} />
          </span>
        )}
        {ports.map((p) =>
          p.id === "next" ? (
            <Handle key={p.id} type="source" position={Position.Bottom} id="next" className={HANDLE} />
          ) : (
            <Handle
              key={p.id}
              type="source"
              position={Position.Right}
              id={p.id}
              title={p.label}
              className={HANDLE}
            />
          )
        )}
      </div>
    );
  }

  const inline = ports.filter((p) => p.inline);
  const footer = ports.filter((p) => !p.inline);
  const onlyNext = footer.length === 1 && footer[0].id === "next";
  const plainChoices = inline.length === 0 ? data.choices ?? [] : [];

  return (
    <div className={`group relative w-[300px] cursor-pointer rounded-xl border bg-white p-4 text-left shadow-sm transition-shadow hover:shadow-md ${ring}`}>
      {!isTrigger && <Handle type="target" position={Position.Top} className={HANDLE} />}

      <div className="flex items-center gap-2.5">
        <IconTile kind={data.kind} />
        <div className="min-w-0 flex-1">
          <p className="text-[10px] font-semibold uppercase leading-3 tracking-wider text-muted">
            {CATEGORY_LABEL[category]}
          </p>
          <p className="truncate text-sm font-semibold leading-5 text-foreground">{data.title}</p>
        </div>
        {data.promised && (
          <span
            title="The resource the video promised: always delivered once"
            className="inline-flex items-center gap-1 rounded-full bg-green-50 px-2 py-0.5 text-[10px] font-semibold text-[#16a34a]"
          >
            <Star className="h-3 w-3" />
            Promised
          </span>
        )}
        <Remove data={data} />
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

      {!isTrigger && data.bubble !== undefined && (
        <div className="mt-3">
          {data.bubble ? (
            <p className="line-clamp-4 whitespace-pre-line rounded-2xl rounded-tl-md bg-zinc-100 px-3 py-2 text-[13px] leading-[19px] text-zinc-800">
              {data.bubble}
            </p>
          ) : (
            <p className="rounded-2xl bg-zinc-50 px-3 py-2 text-[13px] italic text-muted">No message yet</p>
          )}
        </div>
      )}

      {data.audio && (
        <div className="mt-3">
          {data.audio.state === "ok" ? (
            <p className="flex items-center justify-between gap-2 rounded-2xl rounded-tl-md bg-zinc-100 px-3 py-2 text-[13px] leading-[19px] text-zinc-800">
              <span className="truncate font-medium">{data.audio.name}</span>
              <span className="shrink-0 font-mono text-xs text-zinc-500">{formatDuration(data.audio.durationSec ?? 0)}</span>
            </p>
          ) : data.audio.state === "missing" ? (
            <p className="flex items-start gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-[13px] leading-[19px] text-red-700">
              <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              This audio no longer exists. Choose another one.
            </p>
          ) : data.audio.state === "loading" ? (
            <p className="rounded-2xl bg-zinc-50 px-3 py-2 text-[13px] italic text-muted">Loading the audio...</p>
          ) : (
            <p className="rounded-2xl bg-zinc-50 px-3 py-2 text-[13px] italic text-muted">No audio chosen yet. Select this block to pick one.</p>
          )}
        </div>
      )}

      {data.caption && <p className="mt-2 line-clamp-3 text-xs text-muted">{data.caption}</p>}

      {((data.links?.length ?? 0) > 0 || (data.buttons?.length ?? 0) > 0) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {[...(data.links ?? []), ...(data.buttons ?? [])].map((l, i) => (
            <span
              key={`${l}-${i}`}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-white px-3 py-1 text-xs font-medium text-zinc-700"
            >
              <ExternalLink className="h-3 w-3 shrink-0 text-muted" />
              <span className="truncate">{l}</span>
            </span>
          ))}
        </div>
      )}

      {plainChoices.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {plainChoices.map((c, i) => (
            <span key={i} className="rounded-full border border-border bg-white px-3 py-1 text-xs font-medium text-zinc-700">
              {c}
            </span>
          ))}
        </div>
      )}

      {data.kind === "condition" && inline.length === 0 && (
        <p className="mt-3 rounded-lg bg-violet-50 px-3 py-2 text-xs italic text-violet-700">
          No rules yet: everything goes to Otherwise
        </p>
      )}

      {inline.length > 0 && (
        <div className="mt-2 space-y-1.5">
          {inline.map((p) => (
            <PortPill key={p.id} id={p.id} label={p.label} />
          ))}
        </div>
      )}

      {data.note !== undefined || data.kind === "notify" ? (
        <p className="mt-3 flex items-start gap-2 rounded-lg bg-amber-50 px-3 py-2 text-[13px] leading-[19px] text-amber-800">
          <BellRing className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="line-clamp-4 whitespace-pre-line">{data.note || "No note yet"}</span>
        </p>
      ) : null}

      {data.tag && (
        <span className="mt-3 inline-flex items-center gap-1.5 rounded-full bg-violet-50 px-2.5 py-1 text-xs font-medium text-[#8b5cf6]">
          <Tag className="h-3 w-3" />
          {data.tag}
        </span>
      )}

      {footer.length > 0 && !onlyNext && (
        <div className="mt-3 space-y-2 border-t border-border pt-2.5">
          {footer.map((p) => (
            <PortRow key={p.id} id={p.id} label={p.label} />
          ))}
        </div>
      )}
      {onlyNext && <Handle type="source" position={Position.Bottom} id="next" className={HANDLE} />}

      {hasErrors && (
        <p className="mt-3 flex items-start gap-1.5 text-xs text-error">
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>
            {data.errors![0]}
            {data.errors!.length > 1 ? ` (+${data.errors!.length - 1} more)` : ""}
          </span>
        </p>
      )}
    </div>
  );
}
