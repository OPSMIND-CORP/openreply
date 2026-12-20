"use client";

/**
 * Audios
 *
 * The voice messages a flow can send. Record or upload them here once, then
 * pick them in the Audio block of any campaign.
 */

import { useState } from "react";
import { AlertCircle, Check, Mic, Pencil, Plus, RefreshCw, Trash2, X } from "lucide-react";
import AudioAdder from "@/components/audio/audio-adder";
import AudioPlayer from "@/components/audio/audio-player";
import TranscribeButton from "@/components/audio/transcribe-button";
import { type AudioItem, formatDuration, formatSize, useAudioLibrary } from "@/components/audio/audio-library";

const FIELD =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none disabled:opacity-60";

function Row({
  audio,
  canManage,
  onStale,
  onChanged,
  onDeleted,
}: {
  audio: AudioItem;
  canManage: boolean;
  onStale(): void;
  onChanged(item: AudioItem): void;
  onDeleted(id: string): void;
}) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(audio.name);
  const [transcript, setTranscript] = useState(audio.transcript ?? "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function saveEdit() {
    if (busy) return;
    if (!name.trim()) {
      setMessage("The name cannot be empty.");
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/audios?id=${encodeURIComponent(audio.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim(), transcript: transcript.trim() || null }),
      });
      const payload = await res.json();
      if (!payload.success) {
        setMessage(payload.error ?? "Could not save the changes");
        return;
      }
      onChanged(payload.data as AudioItem);
      setEditing(false);
    } catch {
      setMessage("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/audios?id=${encodeURIComponent(audio.id)}`, { method: "DELETE" });
      const payload = await res.json();
      if (!payload.success) {
        // A 409 explains which campaigns still use it.
        setMessage(payload.error ?? "Could not delete the audio");
        setConfirming(false);
        return;
      }
      onDeleted(audio.id);
    } catch {
      setMessage("Could not reach the server");
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="space-y-3 px-4 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold text-foreground">{audio.name}</p>
          <p className="text-xs text-muted">
            {formatDuration(audio.durationSec)} long, {formatSize(audio.size)}, added{" "}
            {new Date(audio.createdAt).toLocaleDateString()}
          </p>
        </div>
        {canManage && !editing && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                setName(audio.name);
                setTranscript(audio.transcript ?? "");
                setMessage(null);
                setConfirming(false);
                setEditing(true);
              }}
              aria-label={`Edit ${audio.name}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted hover:text-foreground"
            >
              <Pencil className="h-3.5 w-3.5" />
              Edit
            </button>
            <button
              type="button"
              onClick={() => {
                setMessage(null);
                setConfirming(true);
              }}
              aria-label={`Delete ${audio.name}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-muted hover:border-error/30 hover:text-error"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete
            </button>
          </div>
        )}
      </div>

      <AudioPlayer src={audio.previewUrl} label={`Play ${audio.name}`} onStale={onStale} />

      {editing ? (
        <div className="space-y-3 rounded-lg border border-border p-3">
          <div className="space-y-1.5">
            <label htmlFor={`name-${audio.id}`} className="block text-xs font-semibold text-foreground">
              Name
            </label>
            <input
              id={`name-${audio.id}`}
              value={name}
              maxLength={80}
              disabled={busy}
              onChange={(e) => setName(e.target.value)}
              className={FIELD}
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={`transcript-${audio.id}`} className="block text-xs font-semibold text-foreground">
                Transcript (optional)
              </label>
              <TranscribeButton
                source={{ id: audio.id }}
                hasText={transcript.trim() !== ""}
                disabled={busy}
                onText={setTranscript}
                onBusy={setTranscribing}
                onError={setMessage}
              />
            </div>
            <textarea
              id={`transcript-${audio.id}`}
              value={transcript}
              maxLength={6000}
              rows={4}
              disabled={busy || transcribing}
              onChange={(e) => setTranscript(e.target.value)}
              className={`${FIELD} resize-y`}
            />
            <p className="text-xs text-muted">
              The AI reads this to know what the person already heard. Changing it does not change the audio.
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={() => void saveEdit()}
              disabled={busy || transcribing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-60"
            >
              <Check className="h-4 w-4" />
              {busy ? "Saving..." : "Save"}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditing(false);
                setMessage(null);
              }}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground disabled:opacity-60"
            >
              <X className="h-4 w-4" />
              Cancel
            </button>
          </div>
        </div>
      ) : audio.transcript ? (
        <p className="whitespace-pre-line rounded-lg bg-zinc-500/10 px-3 py-2 text-[13px] leading-[19px] text-foreground">
          {audio.transcript}
        </p>
      ) : (
        <p className="text-xs italic text-muted">No transcript. Press Edit and Transcribe audio so the AI knows what this audio says.</p>
      )}

      <div className="flex flex-wrap items-center gap-1.5 text-xs">
        <span className="text-muted">Used in:</span>
        {audio.campaigns.length > 0 ? (
          audio.campaigns.map((c) => (
            <span key={c} className="rounded-full bg-orange-50 px-2 py-0.5 font-medium text-accent">
              {c}
            </span>
          ))
        ) : (
          <span className="text-muted">no campaign yet</span>
        )}
      </div>

      {confirming && (
        <div role="alertdialog" aria-label={`Delete ${audio.name}`} className="rounded-lg border border-error/30 bg-error/5 p-3">
          <p className="text-sm text-foreground">
            Delete <span className="font-semibold">{audio.name}</span>? This cannot be undone.
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() => void remove()}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-error px-3 py-1.5 text-sm font-semibold text-white hover:opacity-90 disabled:opacity-60"
            >
              <Trash2 className="h-4 w-4" />
              {busy ? "Deleting..." : "Delete audio"}
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy}
              className="rounded-lg border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
            >
              Keep it
            </button>
          </div>
        </div>
      )}

      {message && (
        <p role="alert" className="flex items-start gap-2 rounded-lg border border-error/20 bg-error/10 px-3 py-2 text-sm text-error">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{message}</span>
        </p>
      )}
    </li>
  );
}

export default function AudiosPage() {
  const lib = useAudioLibrary();
  const [adding, setAdding] = useState(false);
  const items = lib.items;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted">
          Voice messages your flows can send to the people who write to you. Record or upload them once, then choose
          one in the Audio block of any campaign.
        </p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void lib.refresh()}
            disabled={lib.loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm font-medium text-muted hover:text-foreground disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${lib.loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          {lib.canManage && !adding && (
            <button
              type="button"
              onClick={() => setAdding(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover"
            >
              <Plus className="h-4 w-4" />
              Add audio
            </button>
          )}
        </div>
      </div>

      {items !== null && !lib.canManage && (
        <p className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-muted">
          You can listen to the audios. Only owners and admins can add, edit or delete them.
        </p>
      )}

      {lib.canManage && adding && (
        <section className="panel space-y-4 rounded p-4" aria-label="Add an audio">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">Add an audio</h2>
            <button
              type="button"
              onClick={() => setAdding(false)}
              aria-label="Close"
              className="grid h-8 w-8 place-items-center rounded-lg text-muted hover:bg-zinc-100 hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <AudioAdder
            idPrefix="page"
            onSaved={(item) => {
              lib.add(item);
              setAdding(false);
            }}
          />
        </section>
      )}

      {lib.error && (
        <p role="alert" className="rounded-lg border border-error/20 bg-error/10 px-3 py-2 text-sm text-error">
          {lib.error}
        </p>
      )}

      <div className="panel overflow-hidden rounded">
        {items === null ? (
          <p className="px-4 py-8 text-center text-sm text-muted">{lib.loading ? "Loading..." : "Nothing to show."}</p>
        ) : items.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-6 py-12 text-center">
            <Mic className="h-8 w-8 text-muted" />
            <p className="text-sm font-semibold text-foreground">No audios yet</p>
            <p className="max-w-md text-sm text-muted">
              An audio is a short voice message from you that a flow sends inside the conversation, for example a
              welcome or an answer to a common question.
              {lib.canManage ? " Add your first one with Add audio." : ""}
            </p>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {items.map((a) => (
              <Row
                key={a.id}
                audio={a}
                canManage={lib.canManage}
                onStale={() => void lib.refresh()}
                onChanged={lib.replace}
                onDeleted={lib.remove}
              />
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
