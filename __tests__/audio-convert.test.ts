import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock("node:child_process", () => ({ execFile: h.execFile }));

import { sniffAudioFormat } from "@/lib/audio/sniff";
import { AudioError, convertToM4a } from "@/lib/audio/convert";

const pad = (b: number[]) => Buffer.concat([Buffer.from(b), Buffer.alloc(64)]);
const ascii = (s: string) => Buffer.from(s, "latin1");

const samples = {
  mp3: pad([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0]),
  mp3frame: pad([0xff, 0xfb, 0x90, 0x00]),
  aac: pad([0xff, 0xf1, 0x50, 0x80]),
  m4a: Buffer.concat([Buffer.from([0, 0, 0, 0x20]), ascii("ftypM4A "), Buffer.alloc(64)]),
  wav: Buffer.concat([ascii("RIFF"), Buffer.from([0, 0, 0, 0]), ascii("WAVEfmt "), Buffer.alloc(64)]),
  ogg: Buffer.concat([ascii("OggS"), Buffer.alloc(64)]),
  webm: pad([0x1a, 0x45, 0xdf, 0xa3]),
};

describe("audio type by bytes", () => {
  it("recognises the accepted formats and picks the ffmpeg demuxer from them", () => {
    expect(sniffAudioFormat(samples.mp3)?.demuxer).toBe("mp3");
    expect(sniffAudioFormat(samples.mp3frame)?.demuxer).toBe("mp3");
    expect(sniffAudioFormat(samples.aac)?.demuxer).toBe("aac");
    expect(sniffAudioFormat(samples.m4a)?.demuxer).toBe("mov");
    expect(sniffAudioFormat(samples.wav)?.demuxer).toBe("wav");
    expect(sniffAudioFormat(samples.ogg)?.demuxer).toBe("ogg");
    expect(sniffAudioFormat(samples.webm)?.demuxer).toBe("matroska");
  });

  it("rejects text, HLS playlists, concat scripts, SVG, and anything else", () => {
    for (const s of [
      "hola, esto no es un audio",
      "#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/passwd\n",
      "ffconcat version 1.0\nfile '/etc/passwd'\n",
      "<svg xmlns='http://www.w3.org/2000/svg'></svg>",
      "#!/bin/sh\nrm -rf /\n",
    ]) {
      expect(sniffAudioFormat(Buffer.from(s))).toBeNull();
    }
    expect(sniffAudioFormat(Buffer.alloc(0))).toBeNull();
  });
});

describe("convertToM4a never runs ffmpeg on the wrong thing", () => {
  beforeEach(() => vi.clearAllMocks());

  it("a fake .mp3 and a playlist are rejected before ffmpeg is called", async () => {
    await expect(convertToM4a(Buffer.from("not audio at all"))).rejects.toBeInstanceOf(AudioError);
    await expect(convertToM4a(Buffer.from("#EXTM3U\nhttp://169.254.169.254/\n"))).rejects.toBeInstanceOf(AudioError);
    expect(h.execFile).not.toHaveBeenCalled();
  });

  it("a real header runs ffprobe and ffmpeg with the demuxer forced, protocols limited and args as an array", async () => {
    const calls: { cmd: string; args: string[]; opts: Record<string, unknown> }[] = [];
    h.execFile.mockImplementation((cmd: string, args: string[], opts: Record<string, unknown>, cb: (e: Error | null, r?: unknown) => void) => {
      calls.push({ cmd, args, opts });
      cb(new Error("stop here"));
    });
    await expect(convertToM4a(samples.mp3)).rejects.toBeInstanceOf(AudioError);
    const first = calls[0];
    expect(first.cmd).toMatch(/ffprobe/);
    expect(Array.isArray(first.args)).toBe(true);
    const f = first.args.indexOf("-f");
    expect(first.args[f + 1]).toBe("mp3");
    expect(first.args[first.args.indexOf("-protocol_whitelist") + 1]).toBe("file");
    expect(first.opts.shell).toBeFalsy();
    expect(first.opts.timeout).toBeGreaterThan(0);
  });
});

describe("recordings without a duration in the header (browser MediaRecorder)", () => {
  type Cb = (e: Error | null, r?: unknown) => void;
  // ffprobe: input has audio but no duration; the converted output reports `outSeconds`.
  function scriptTools(outSeconds: number) {
    const ffmpegArgs: string[][] = [];
    h.execFile.mockImplementation(async (cmd: string, args: string[], opts: { cwd: string }, cb: Cb) => {
      const { writeFile } = await import("node:fs/promises");
      if (cmd === "ffmpeg") {
        ffmpegArgs.push(args);
        await writeFile(`${opts.cwd}/${args.at(-1)}`, Buffer.from("converted"));
        return cb(null, "");
      }
      const isOutput = args.includes("mov");
      cb(null, JSON.stringify({
        streams: [{ codec_type: "audio" }],
        format: isOutput ? { duration: String(outSeconds) } : {},
      }));
    });
    return ffmpegArgs;
  }
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(64)]);

  beforeEach(() => vi.clearAllMocks());

  it("is converted with a cap just over the limit and takes its duration from the output", async () => {
    const calls = scriptTools(42.2);
    const res = await convertToM4a(webm);
    expect(res.durationSec).toBe(43);
    const cap = Number(calls[0][calls[0].indexOf("-t") + 1]);
    expect(cap).toBeGreaterThan(300);
    expect(cap).toBeLessThan(330);
  });

  it("a longer recording is rejected, not silently cut", async () => {
    scriptTools(305);
    await expect(convertToM4a(webm)).rejects.toThrow("The audio is longer than 5 minutes");
  });

  it("a missing ffmpeg is our problem (500), not a damaged file", async () => {
    h.execFile.mockImplementation((_c: string, _a: string[], _o: unknown, cb: Cb) =>
      cb(Object.assign(new Error("spawn ffprobe ENOENT"), { code: "ENOENT" }))
    );
    await expect(convertToM4a(samples.mp3)).rejects.toMatchObject({ status: 500, message: "The audio could not be processed" });
  });
});
