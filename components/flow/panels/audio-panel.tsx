"use client";

import { useState } from "react";
import { ExternalLink, Plus, RefreshCw, X } from "lucide-react";
import type { FlowNode } from "@/lib/flows/graph";
import AudioAdder from "@/components/audio/audio-adder";
import AudioPlayer from "@/components/audio/audio-player";
import { type AudioItem, type AudioLibrary, formatDuration } from "@/components/audio/audio-library";
import { Field, INPUT } from "./free-fields";

type AudioNode = Extract<FlowNode, { type: "audio" }>;

/** Side panel of the Audio block: pick one from the library, listen, or add a new one without leaving the flow. */
export default function AudioPanel({
  node,
  library,
  onChange,
}: {
  node: AudioNode;
  library: AudioLibrary;
  onChange(node: AudioNode): void;
}) {
  const [adding, setAdding] = useState(false);
  const { items, canManage } = library;
  const chosen: AudioItem | undefined = items?.find((a) => a.id === node.data.audioId);
  const choose = (audioId: string) => onChange({ ...node, data: { ...node.data, audioId } });

  return (
    <>
      <Field label="Audio" hint="A voice message from your library. It is sent as an audio attachment in the conversation.">
        <select
          value={chosen ? chosen.id : ""}
          disabled={!canManage || items === null}
          onChange={(e) => choose(e.target.value)}
          className={INPUT}
          aria-label="Audio"
        >
          <option value="">{items === null ? "Loading..." : "Choose an audio..."}</option>
          {(items ?? []).map((a) => (
            <option key={a.id} value={a.id}>
              {a.name} ({formatDuration(a.durationSec)})
            </option>
          ))}
        </select>
      </Field>

      {!canManage && items !== null && (
        <p className="text-xs text-muted">You can listen, but only owners and admins can change the audio of a block.</p>
      )}

      {library.error && (
        <p role="alert" className="text-xs text-error">
          {library.error}
        </p>
      )}

      {chosen && (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <AudioPlayer src={chosen.previewUrl} label={`Play ${chosen.name}`} onStale={() => void library.refresh()} />
          {chosen.transcript ? (
            <p className="line-clamp-6 whitespace-pre-line text-xs text-muted">{chosen.transcript}</p>
          ) : (
            <p className="text-xs italic text-muted">No transcript. Add one in the library so the AI knows what this audio says.</p>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void library.refresh()}
          disabled={library.loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted hover:text-foreground disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${library.loading ? "animate-spin" : ""}`} />
          Refresh list
        </button>
        <a
          href="/audios"
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
          Open the library
        </a>
      </div>

      {canManage &&
        (adding ? (
          <div className="space-y-3 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-foreground">Add a new audio</h3>
              <button
                type="button"
                onClick={() => setAdding(false)}
                aria-label="Close"
                className="grid h-7 w-7 place-items-center rounded-md text-muted hover:bg-zinc-100 hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <AudioAdder
              idPrefix="block"
              onSaved={(item) => {
                library.add(item);
                choose(item.id);
                setAdding(false);
              }}
            />
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-border py-2 text-sm text-muted hover:text-foreground"
          >
            <Plus className="h-3.5 w-3.5" />
            Record or upload a new audio
          </button>
        ))}

      <div className="space-y-1.5 rounded-lg bg-zinc-50 p-3 text-xs text-muted">
        <p>This block cannot be the first message of the flow: put a Message or a Question before it.</p>
        <p>
          Error output: if the audio cannot be sent (for example it was deleted, or Instagram rejects it), the flow
          leaves through Error when you connect it, and through Then when you do not.
        </p>
      </div>
    </>
  );
}
