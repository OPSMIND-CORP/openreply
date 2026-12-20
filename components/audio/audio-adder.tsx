"use client";

/**
 * Adds one audio to the library: upload a file (button or drag and drop) or
 * record in the browser, listen, name it and save. Used by the Audios page and
 * inside the flow editor, so a new audio never costs the flow being edited.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Mic, RotateCcw, Square, Trash2, Upload, X } from "lucide-react";
import AudioPlayer from "./audio-player";
import TranscribeButton from "./transcribe-button";
import { type AudioItem, formatDuration } from "./audio-library";
import { MAX_RECORD_SECONDS, useRecorder } from "./use-recorder";

const MAX_BYTES = 25 * 1024 * 1024;
const ACCEPT = ".mp3,.m4a,.mp4,.aac,.wav,.ogg,.oga,.opus,.webm,audio/*";
const FIELD =
  "w-full rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-zinc-500 focus:border-accent/40 focus:outline-none disabled:opacity-60";

type Draft = {
  blob: Blob;
  fileName: string;
  url: string;
  from: "upload" | "record";
  seconds?: number;
};

function stamp() {
  return new Date().toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function extensionFor(type: string) {
  if (type.includes("mp4")) return "m4a";
  if (type.includes("ogg")) return "ogg";
  return "webm";
}

export default function AudioAdder({
  onSaved,
  idPrefix = "audio-add",
}: {
  onSaved(item: AudioItem): void;
  /** Keeps ids unique when two adders could be on screen. */
  idPrefix?: string;
}) {
  const [tab, setTab] = useState<"upload" | "record">("upload");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [name, setName] = useState("");
  const [transcript, setTranscript] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [saving, setSaving] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [progress, setProgress] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const urlRef = useRef<string | null>(null);
  const xhr = useRef<XMLHttpRequest | null>(null);

  const dropUrl = useCallback(() => {
    if (urlRef.current) URL.revokeObjectURL(urlRef.current);
    urlRef.current = null;
  }, []);

  useEffect(
    () => () => {
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      xhr.current?.abort();
    },
    []
  );

  const take = useCallback(
    (blob: Blob, fileName: string, from: Draft["from"], seconds?: number) => {
      dropUrl();
      const url = URL.createObjectURL(blob);
      urlRef.current = url;
      setDraft({ blob, fileName, url, from, seconds });
      setName((cur) => cur.trim() || (from === "record" ? `Recording ${stamp()}` : fileName.replace(/\.[^.]*$/, "")));
      setError(null);
    },
    [dropUrl]
  );

  const recorder = useRecorder(
    useCallback(
      (blob: Blob, seconds: number) => take(blob, `recording.${extensionFor(blob.type)}`, "record", seconds),
      [take]
    )
  );

  function pickFile(file: File | undefined) {
    if (!file) return;
    if (file.size > MAX_BYTES) {
      setError("That file is larger than 25 MB. Pick a shorter one.");
      return;
    }
    if (file.size === 0) {
      setError("That file is empty.");
      return;
    }
    take(file, file.name, "upload");
  }

  function discard() {
    dropUrl();
    setDraft(null);
    setName("");
    setTranscript("");
    setError(null);
    setProgress(0);
  }

  function save() {
    if (!draft || submitting.current) return;
    if (!name.trim()) {
      setError("Give the audio a name so you can find it later.");
      return;
    }
    submitting.current = true;
    setSaving(true);
    setProgress(0);
    setError(null);

    const body = new FormData();
    body.append("file", draft.blob, draft.fileName);
    body.append("name", name.trim());
    if (transcript.trim()) body.append("transcript", transcript.trim());

    const req = new XMLHttpRequest();
    xhr.current = req;
    const finish = (message: string | null) => {
      submitting.current = false;
      xhr.current = null;
      setSaving(false);
      if (message) setError(message);
    };
    req.upload.onprogress = (e) => {
      if (e.lengthComputable) setProgress(Math.round((e.loaded / e.total) * 100));
    };
    req.onload = () => {
      let payload: { success?: boolean; data?: AudioItem; error?: string } = {};
      try {
        payload = JSON.parse(req.responseText);
      } catch {
        // Not JSON: fall through to the generic message.
      }
      if (req.status >= 200 && req.status < 300 && payload.success && payload.data) {
        onSaved(payload.data);
        finish(null);
        discard();
        return;
      }
      finish(payload.error ?? "The audio could not be saved. Try again.");
    };
    req.onerror = () => finish("Could not reach the server. Check your connection and try again.");
    req.onabort = () => finish(null);
    req.open("POST", "/api/audios");
    req.send(body);
  }

  const tabClass = (on: boolean) =>
    `inline-flex flex-1 items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${
      on ? "bg-white text-foreground shadow-sm" : "text-muted hover:text-foreground"
    }`;

  return (
    <div className="space-y-4">
      <p className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-muted">
        The same audio goes to everybody who reaches this step, so do not say names, prices or dates in it.
      </p>

      {draft ? (
        <div className="space-y-4">
          <div className="space-y-2 rounded-lg border border-border p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-semibold text-foreground">
                Listen before saving
                {draft.seconds !== undefined && (
                  <span className="ml-2 font-normal text-muted">{formatDuration(draft.seconds)}</span>
                )}
              </p>
              <div className="flex items-center gap-1">
                {draft.from === "record" && (
                  <button
                    type="button"
                    onClick={() => {
                      discard();
                      setTab("record");
                      void recorder.start();
                    }}
                    disabled={saving}
                    className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted hover:bg-zinc-100 hover:text-foreground disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Record again
                  </button>
                )}
                <button
                  type="button"
                  onClick={discard}
                  disabled={saving}
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted hover:bg-zinc-100 hover:text-error disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Discard
                </button>
              </div>
            </div>
            <AudioPlayer src={draft.url} label="Preview of the audio you are about to save" />
          </div>

          <div className="space-y-1.5">
            <label htmlFor={`${idPrefix}-name`} className="block text-xs font-semibold text-foreground">
              Name
            </label>
            <input
              id={`${idPrefix}-name`}
              value={name}
              maxLength={80}
              disabled={saving}
              onChange={(e) => setName(e.target.value)}
              placeholder="Welcome from Manuel"
              className={FIELD}
            />
            <p className="text-xs text-muted">Only you see this name.</p>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor={`${idPrefix}-transcript`} className="block text-xs font-semibold text-foreground">
                Transcript (optional)
              </label>
              <TranscribeButton
                key={draft.url}
                source={draft}
                hasText={transcript.trim() !== ""}
                disabled={saving}
                onText={setTranscript}
                onBusy={setTranscribing}
                onError={setError}
              />
            </div>
            <textarea
              id={`${idPrefix}-transcript`}
              value={transcript}
              maxLength={6000}
              rows={4}
              disabled={saving || transcribing}
              onChange={(e) => setTranscript(e.target.value)}
              placeholder="Press Transcribe audio, or type what you say"
              className={`${FIELD} resize-y`}
            />
            <p className="text-xs text-muted">
              The AI reads this to know what the person already heard, so it does not repeat it or contradict it.
              Check it before saving: names are often misheard.
            </p>
          </div>

          {saving && (
            <div className="space-y-1">
              <div
                role="progressbar"
                aria-label="Saving the audio"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progress}
                className="h-1.5 overflow-hidden rounded-full bg-zinc-200"
              >
                <div className="h-full bg-accent transition-all" style={{ width: `${progress}%` }} />
              </div>
              <p className="text-xs text-muted">
                {progress < 100 ? `Uploading ${progress}%` : "Converting the audio, this takes a few seconds..."}
              </p>
            </div>
          )}

          <button
            type="button"
            onClick={save}
            disabled={saving || transcribing}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-60"
          >
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {saving ? "Saving..." : "Save audio"}
          </button>
        </div>
      ) : (
        <>
          <div role="tablist" aria-label="How to add the audio" className="grid grid-cols-2 gap-1 rounded-lg bg-zinc-100 p-1">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "upload"}
              onClick={() => {
                recorder.cancel();
                setTab("upload");
              }}
              className={tabClass(tab === "upload")}
            >
              <Upload className="h-4 w-4" />
              Upload a file
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "record"}
              onClick={() => setTab("record")}
              className={tabClass(tab === "record")}
            >
              <Mic className="h-4 w-4" />
              Record now
            </button>
          </div>

          {tab === "upload" ? (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                pickFile(e.dataTransfer.files[0]);
              }}
            >
              <input
                ref={input}
                type="file"
                accept={ACCEPT}
                aria-label="Audio file"
                className="sr-only"
                tabIndex={-1}
                onChange={(e) => {
                  pickFile(e.target.files?.[0]);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                onClick={() => input.current?.click()}
                className={`flex w-full flex-col items-center gap-1.5 rounded-lg border-2 border-dashed px-4 py-8 text-center transition-colors ${
                  dragging ? "border-accent bg-accent/5" : "border-border hover:border-border-hover"
                }`}
              >
                <Upload className="h-6 w-6 text-muted" />
                <span className="text-sm font-medium text-foreground">Drop an audio here or choose a file</span>
                <span className="text-xs text-muted">
                  mp3, m4a, aac, wav, WhatsApp voice notes (ogg) or webm. Up to 25 MB and 5 minutes.
                </span>
              </button>
            </div>
          ) : (
            <div className="space-y-3 rounded-lg border border-border p-4">
              {!recorder.supported ? (
                <p role="alert" className="text-sm text-error">
                  This browser cannot record audio. Use the Upload a file tab instead.
                </p>
              ) : recorder.state === "recording" ? (
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    onClick={recorder.stop}
                    className="inline-flex items-center gap-2 rounded-lg bg-error px-4 py-2 text-sm font-semibold text-white hover:opacity-90"
                  >
                    <Square className="h-4 w-4" />
                    Stop recording
                  </button>
                  <p className="text-sm text-foreground" role="timer" aria-label="Recording time">
                    <span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-error align-middle" />
                    <span className="font-mono text-base">{formatDuration(recorder.elapsed)}</span>
                    <span className="ml-2 text-xs text-muted">of {formatDuration(MAX_RECORD_SECONDS)} max</span>
                  </p>
                  <button
                    type="button"
                    onClick={recorder.cancel}
                    className="ml-auto inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted hover:bg-zinc-100 hover:text-foreground"
                  >
                    <X className="h-3.5 w-3.5" />
                    Cancel
                  </button>
                </div>
              ) : (
                <div className="space-y-2">
                  <button
                    type="button"
                    onClick={() => void recorder.start()}
                    disabled={recorder.state === "asking"}
                    className="inline-flex items-center gap-2 rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-60"
                  >
                    {recorder.state === "asking" ? <Loader2 className="h-4 w-4 animate-spin" /> : <Mic className="h-4 w-4" />}
                    {recorder.state === "asking" ? "Waiting for the microphone..." : "Start recording"}
                  </button>
                  <p className="text-xs text-muted">
                    The browser will ask for permission to use your microphone. It is only on while you record. Up to 5
                    minutes.
                  </p>
                </div>
              )}
              {recorder.error && (
                <p role="alert" className="text-sm text-error">
                  {recorder.error}
                </p>
              )}
            </div>
          )}
        </>
      )}

      {error && (
        <p role="alert" className="rounded-lg border border-error/20 bg-error/10 px-3 py-2 text-sm text-error">
          {error}
        </p>
      )}
    </div>
  );
}
