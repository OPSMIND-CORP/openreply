"use client";

/** Fills the transcript field with what the audio says, so it only has to be corrected. */

import { useEffect, useRef, useState } from "react";
import { Captions, Loader2 } from "lucide-react";

export default function TranscribeButton({
  source,
  hasText,
  disabled,
  onText,
  onBusy,
  onError,
}: {
  /** A saved audio, or the one still in the form. */
  source: { id: string } | { blob: Blob; fileName: string };
  hasText: boolean;
  disabled?: boolean;
  onText(text: string): void;
  onBusy(busy: boolean): void;
  onError(message: string | null): void;
}) {
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  // Discarding the audio or closing the form drops an answer that is still on its way.
  useEffect(() => () => request.current?.abort(), []);

  async function run() {
    if (request.current) return;
    const abort = new AbortController();
    request.current = abort;
    setBusy(true);
    onBusy(true);
    onError(null);
    try {
      let url = "/api/audios/transcribe";
      let body: FormData | undefined;
      if ("id" in source) url += `?id=${encodeURIComponent(source.id)}`;
      else {
        body = new FormData();
        body.append("file", source.blob, source.fileName);
      }
      const res = await fetch(url, { method: "POST", body, signal: abort.signal });
      const payload = await res.json();
      if (abort.signal.aborted) return;
      if (payload.success) onText(payload.data.transcript as string);
      else onError(payload.error ?? "The audio could not be transcribed");
    } catch {
      if (!abort.signal.aborted) onError("The audio could not be transcribed. Try again or type it.");
    } finally {
      request.current = null;
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={() => void run()}
      disabled={disabled || busy}
      className="inline-flex items-center gap-1.5 rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:border-border-hover disabled:opacity-60"
    >
      {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Captions className="h-3.5 w-3.5" />}
      {busy ? "Transcribing..." : hasText ? "Replace with transcription" : "Transcribe audio"}
    </button>
  );
}
