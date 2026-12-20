import { createHmac, timingSafeEqual } from "node:crypto";
import { getBaseUrl, getEncryptionKeyHex } from "@/lib/env";

/** How long a download URL works. Meta fetches the file right after the send. */
export const AUDIO_URL_TTL_SECONDS = 60 * 60;

/** The audio URL can't be built in this environment; never worth retrying. */
export class AudioUrlError extends Error {}

/** Removes the signature and expiry of audio URLs from text that will be stored or logged. */
export function scrubSignedUrls(text: string): string {
  return text.replace(/([?&])(exp|sig)=[^&\s"')]*/g, "$1$2=…");
}

/** Ids are cuids: lowercase letters and digits only, never a path. */
const AUDIO_ID = /^[a-z0-9]{20,40}$/;

export function isAudioId(value: unknown): value is string {
  return typeof value === "string" && AUDIO_ID.test(value);
}

/**
 * The signing key is derived from the encryption key with a fixed label
 * (domain separation), so it needs no environment variable of its own and the
 * encryption key itself is never used as a signing key.
 */
function signingKey(): Buffer {
  return createHmac("sha256", Buffer.from(getEncryptionKeyHex(), "hex"))
    .update("openreply:audio-url:v1")
    .digest();
}

export function signAudio(id: string, exp: number): string {
  return createHmac("sha256", signingKey()).update(`${id}.${exp}`).digest("hex");
}

/** Constant-time check. False for anything wrong: expired, malformed, other audio. */
export function verifyAudioSignature(
  id: string,
  exp: string | null,
  sig: string | null,
  now: number = Date.now()
): boolean {
  if (!isAudioId(id) || !exp || !sig) return false;
  if (!/^\d{1,12}$/.test(exp) || !/^[a-f0-9]{64}$/.test(sig)) return false;
  const expSeconds = Number(exp);
  if (expSeconds * 1000 < now) return false;
  const expected = Buffer.from(signAudio(id, expSeconds), "hex");
  const given = Buffer.from(sig, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Absolute, signed, short-lived URL for one audio. Built on the same public base
 * URL as tracked links. The path ends in .m4a so Meta's fetcher sees a media file.
 */
export function signedAudioUrl(id: string, opts: { now?: number } = {}): string {
  const exp = Math.floor((opts.now ?? Date.now()) / 1000) + AUDIO_URL_TTL_SECONDS;
  const base = getBaseUrl().replace(/\/$/, "");
  // Meta can't download from localhost, and a default would hide a missing setting.
  if (process.env.NODE_ENV === "production") {
    const host = (() => {
      try {
        return new URL(base).hostname;
      } catch {
        return "";
      }
    })();
    if (!process.env.NEXTAUTH_URL || !host || /^(localhost|127\.|0\.0\.0\.0|\[?::1)/.test(host)) {
      throw new AudioUrlError("The public base URL (NEXTAUTH_URL) is missing or points to localhost");
    }
  }
  return `${base}/api/audio/${id}.m4a?exp=${exp}&sig=${signAudio(id, exp)}`;
}
