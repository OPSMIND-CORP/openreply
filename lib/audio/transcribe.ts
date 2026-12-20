import { AudioError } from "./convert";

/** The transcript field's limit; a 5-minute audio fits in it. */
export const MAX_TRANSCRIPT = 6000;
/** 5 minutes of audio on the server's CPU, with margin for another one in front. */
const TIMEOUT_MS = 180_000;

/** Whisper marks silence or music as "[música]" or "(risas)": nobody said that. */
function clean(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Speech to text in Spanish with the whisper.cpp server of the office (STT_URL),
 * which runs on our own machine: the audio never goes to a third party.
 */
export async function transcribe(m4a: Uint8Array): Promise<string> {
  const base = process.env.STT_URL;
  if (!base) throw new AudioError("Transcription is not set up on this server", 503);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(m4a)], { type: "audio/mp4" }), "audio.m4a");
  form.append("response_format", "json");
  form.append("temperature", "0");
  let text: string;
  try {
    const res = await fetch(`${base}/inference`, { method: "POST", body: form, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const json = (await res.json()) as { text?: string; error?: string };
    if (!res.ok || json.error) throw new Error(`status ${res.status} ${json.error ?? ""}`);
    text = clean(json.text ?? "");
  } catch (err) {
    console.error("[Audio] Transcription failed:", err instanceof Error ? err.message : err);
    throw new AudioError("Transcription is not available right now. Try again in a moment or type it", 502);
  }
  if (!text) throw new AudioError("No words were understood in this audio", 422);
  return text.slice(0, MAX_TRANSCRIPT);
}
