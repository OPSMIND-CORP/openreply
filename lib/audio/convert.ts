import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { sniffAudioFormat } from "./sniff";

export const MAX_AUDIO_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 5 * 60;
const PROBE_TIMEOUT_MS = 15_000;
const CONVERT_TIMEOUT_MS = 90_000;
const MAX_CONCURRENT = 2;

/** An error whose message is safe to show to the person who uploaded the file. */
export class AudioError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message);
  }
}

// At most two conversions at once in this process; the rest wait their turn.
let active = 0;
const waiting: (() => void)[] = [];
async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_CONCURRENT) await new Promise<void>((r) => waiting.push(r));
  else active++;
  try {
    return await fn();
  } finally {
    const nextInLine = waiting.shift();
    if (nextInLine) nextInLine();
    else active--;
  }
}

/** ffmpeg missing, killed by the timeout or out of memory: our problem, not the file's. */
function isToolFailure(err: unknown): boolean {
  const e = err as { code?: unknown; killed?: boolean; signal?: unknown };
  return typeof e.code === "string" || e.killed === true || e.signal != null;
}

function toolFailure(what: string, err: unknown): AudioError {
  console.error(`[Audio] ${what} failed:`, err instanceof Error ? err.message : err);
  return new AudioError("The audio could not be processed", 500);
}

function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { cwd, timeout, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout)))
    );
  });
}

type Probe = { audioStreams: number; durationSec: number };

async function probe(file: string, dir: string, demuxer?: string): Promise<Probe> {
  const out = await run(
    "ffprobe",
    [
      "-v", "error",
      "-protocol_whitelist", "file",
      ...(demuxer ? ["-f", demuxer] : []),
      "-print_format", "json",
      "-show_streams",
      "-show_format",
      "-i", file,
    ],
    dir,
    PROBE_TIMEOUT_MS
  );
  const info = JSON.parse(out) as {
    streams?: { codec_type?: string; duration?: string }[];
    format?: { duration?: string };
  };
  const audio = (info.streams ?? []).filter((s) => s.codec_type === "audio");
  const seconds = Number(info.format?.duration ?? audio[0]?.duration ?? NaN);
  return { audioStreams: audio.length, durationSec: seconds };
}

export type ConvertedAudio = { data: Buffer; mime: "audio/mp4"; size: number; durationSec: number };

/**
 * Turns an uploaded file into m4a (AAC, mono, 64-96 kbps, no metadata, faststart):
 * the one audio format Meta documents besides aac, wav and mp4.
 *
 * The input is trusted for nothing: the type comes from its bytes and is forced
 * as ffmpeg's input demuxer (so playlist and concat formats can't be read), only
 * the `file` protocol is allowed, arguments go as an array (no shell), and the
 * work happens in a fresh temp directory with generated names that is always removed.
 */
export async function convertToM4a(input: Buffer): Promise<ConvertedAudio> {
  if (input.length === 0) throw new AudioError("The file is empty");
  if (input.length > MAX_AUDIO_UPLOAD_BYTES) {
    throw new AudioError("The file is larger than 25 MB", 413);
  }
  const format = sniffAudioFormat(input);
  if (!format) {
    throw new AudioError(
      "That file is not a supported audio. Use mp3, m4a, aac, wav, ogg/opus or webm"
    );
  }

  return withSlot(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), `openreply-audio-${randomBytes(4).toString("hex")}-`));
    const inFile = "in-" + randomBytes(8).toString("hex") + ".bin";
    const outFile = "out-" + randomBytes(8).toString("hex") + ".m4a";
    try {
      await writeFile(path.join(dir, inFile), input, { mode: 0o600 });

      let info: Probe;
      try {
        info = await probe(inFile, dir, format.demuxer);
      } catch (err) {
        if (isToolFailure(err)) throw toolFailure("ffprobe", err);
        throw new AudioError("The file could not be read as audio. It may be damaged");
      }
      if (info.audioStreams === 0) throw new AudioError("The file has no audio track");
      // A browser recording (MediaRecorder webm, fragmented mp4) has no duration in
      // its header. Then the length is only known after converting: cut a little past
      // the limit and reject if the result is longer than the limit (never keep a cut).
      const knownDuration = Number.isFinite(info.durationSec) && info.durationSec > 0;
      if (Number.isFinite(info.durationSec) && info.durationSec <= 0) {
        throw new AudioError("The file could not be read as audio. It may be damaged");
      }
      if (knownDuration && info.durationSec > MAX_AUDIO_SECONDS + 0.5) {
        throw new AudioError("The audio is longer than 5 minutes");
      }

      try {
        await run(
          "ffmpeg",
          [
            "-nostdin", "-hide_banner", "-loglevel", "error", "-y",
            "-protocol_whitelist", "file",
            "-f", format.demuxer,
            "-i", inFile,
            "-map", "0:a:0", "-vn", "-sn", "-dn",
            "-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact",
            "-ac", "1", "-ar", "44100",
            "-c:a", "aac", "-b:a", "80k",
            "-t", String(knownDuration ? MAX_AUDIO_SECONDS : MAX_AUDIO_SECONDS + 10),
            "-movflags", "+faststart",
            "-f", "ipod",
            outFile,
          ],
          dir,
          CONVERT_TIMEOUT_MS
        );
      } catch (err) {
        if (isToolFailure(err)) throw toolFailure("ffmpeg", err);
        throw new AudioError("The audio could not be converted. Try another file");
      }

      const data = await readFile(path.join(dir, outFile));
      if (data.length === 0 || data.length > MAX_AUDIO_UPLOAD_BYTES) {
        throw new AudioError("The converted audio is not valid");
      }
      let durationSec = knownDuration ? Math.ceil(info.durationSec) : NaN;
      try {
        const out = await probe(outFile, dir, "mov");
        if (Number.isFinite(out.durationSec) && out.durationSec > 0) durationSec = Math.ceil(out.durationSec);
      } catch (err) {
        if (!knownDuration) throw isToolFailure(err) ? toolFailure("ffprobe", err) : new AudioError("The file could not be read as audio. It may be damaged");
        // the input's duration is close enough
      }
      if (!Number.isFinite(durationSec) || durationSec <= 0) {
        throw new AudioError("The file could not be read as audio. It may be damaged");
      }
      if (durationSec > MAX_AUDIO_SECONDS + 1) throw new AudioError("The audio is longer than 5 minutes");
      return { data, mime: "audio/mp4" as const, size: data.length, durationSec };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });
}
