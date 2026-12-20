export type AudioFormat = {
  /** Label for messages. */
  label: "mp3" | "m4a/mp4" | "aac" | "wav" | "ogg" | "webm";
  /** ffmpeg input demuxer, forced with `-f` so it never guesses (no playlist or concat formats). */
  demuxer: "mp3" | "mov" | "aac" | "wav" | "ogg" | "matroska";
};

/**
 * What the bytes say the file is, ignoring name and declared type. Null for
 * anything that is not one of the accepted audio containers.
 */
export function sniffAudioFormat(buf: Buffer): AudioFormat | null {
  if (buf.length < 12) return null;
  const ascii = (from: number, to: number) => buf.toString("latin1", from, to);

  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { label: "wav", demuxer: "wav" };
  if (ascii(0, 4) === "OggS") return { label: "ogg", demuxer: "ogg" };
  if (ascii(4, 8) === "ftyp") return { label: "m4a/mp4", demuxer: "mov" };
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { label: "webm", demuxer: "matroska" };
  }
  if (ascii(0, 3) === "ID3") return { label: "mp3", demuxer: "mp3" };
  // MPEG frame sync: 11 bits set. Layer bits 00 = ADTS (AAC); 01 = Layer III (mp3).
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    const layer = (buf[1] >> 1) & 0x03;
    const version = (buf[1] >> 3) & 0x03;
    if (layer === 0 && version !== 1) return { label: "aac", demuxer: "aac" };
    const bitrate = (buf[2] >> 4) & 0x0f;
    const rate = (buf[2] >> 2) & 0x03;
    if (layer === 1 && version !== 1 && bitrate !== 0x0f && bitrate !== 0 && rate !== 3) {
      return { label: "mp3", demuxer: "mp3" };
    }
  }
  return null;
}
