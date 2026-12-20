"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";

/** The server rejects more than 5 minutes; stop just before, the timer runs a little ahead of the file. */
export const MAX_RECORD_SECONDS = 300;
const AUTO_STOP_SECONDS = MAX_RECORD_SECONDS - 0.4;

/** Safari records mp4 (AAC), Chrome and Firefox webm or ogg (Opus). The server converts all of them. */
const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/webm",
  "audio/ogg;codecs=opus",
];

function pickMime(): string | undefined {
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m));
}

function isSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.MediaRecorder !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getUserMedia === "function"
  );
}
const noop = () => () => {};

export function describeMicError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return "The browser blocked the microphone. Allow it from the lock icon next to the address bar, then press Start recording again.";
  }
  if (name === "NotFoundError" || name === "DevicesNotFoundError") {
    return "No microphone was found. Plug one in or choose a file to upload instead.";
  }
  if (name === "NotReadableError" || name === "AbortError") {
    return "The microphone is busy or not available. Close other apps that use it and try again.";
  }
  return "Could not start the recording. Check that the browser may use the microphone for this site, or upload a file instead.";
}

export type RecorderState = "idle" | "asking" | "recording";

/**
 * Records from the microphone. The microphone is only requested when `start`
 * runs, and every way out (stop, cancel, error, unmount, the 5 minute limit)
 * stops all its tracks so the browser's recording indicator goes off.
 */
export function useRecorder(onDone: (blob: Blob, seconds: number) => void) {
  const supported = useSyncExternalStore(noop, isSupported, () => true);
  const [state, setState] = useState<RecorderState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const timer = useRef<number | null>(null);
  const alive = useRef(true);
  const busy = useRef(false);
  const onDoneRef = useRef(onDone);
  useEffect(() => {
    onDoneRef.current = onDone;
  });

  const release = useCallback(() => {
    if (timer.current !== null) window.clearInterval(timer.current);
    timer.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    stream.current = null;
  }, []);

  const stop = useCallback(() => {
    const rec = recorder.current;
    if (rec && rec.state !== "inactive") rec.stop();
    else release();
  }, [release]);

  const cancel = useCallback(() => {
    const rec = recorder.current;
    recorder.current = null;
    if (rec) {
      rec.ondataavailable = null;
      rec.onstop = null;
      rec.onerror = null;
      if (rec.state !== "inactive") rec.stop();
    }
    release();
    busy.current = false;
    if (alive.current) {
      setState("idle");
      setElapsed(0);
    }
  }, [release]);

  const start = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setElapsed(0);
    setState("asking");
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      busy.current = false;
      if (alive.current) {
        setError(describeMicError(err));
        setState("idle");
      }
      return;
    }
    if (!alive.current) {
      media.getTracks().forEach((t) => t.stop());
      busy.current = false;
      return;
    }
    stream.current = media;

    let rec: MediaRecorder;
    try {
      const mimeType = pickMime();
      rec = new MediaRecorder(media, mimeType ? { mimeType } : undefined);
    } catch {
      release();
      busy.current = false;
      setError("This browser cannot record audio. Upload a file instead.");
      setState("idle");
      return;
    }
    recorder.current = rec;
    const chunks: Blob[] = [];
    const startedAt = performance.now();
    let seconds = 0;
    rec.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    rec.onerror = () => {
      cancel();
      if (alive.current) setError("The recording failed. Try again or upload a file instead.");
    };
    rec.onstop = () => {
      seconds = (performance.now() - startedAt) / 1000;
      release();
      recorder.current = null;
      busy.current = false;
      if (!alive.current) return;
      setState("idle");
      const blob = new Blob(chunks, { type: rec.mimeType || "audio/webm" });
      if (blob.size === 0) setError("Nothing was recorded. Check your microphone and try again.");
      else onDoneRef.current(blob, seconds);
    };
    // The microphone can be unplugged or revoked while recording.
    media.getAudioTracks().forEach((t) => {
      t.onended = () => stop();
    });
    rec.start();
    setState("recording");
    timer.current = window.setInterval(() => {
      const s = (performance.now() - startedAt) / 1000;
      setElapsed(Math.min(s, MAX_RECORD_SECONDS));
      if (s >= AUTO_STOP_SECONDS) stop();
    }, 200);
  }, [cancel, release, stop]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      cancel();
    };
  }, [cancel]);

  return { supported, state, elapsed, error, start, stop, cancel };
}
