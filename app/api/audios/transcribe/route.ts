import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db/client";
import { AudioError, MAX_AUDIO_UPLOAD_BYTES, convertToM4a } from "@/lib/audio/convert";
import { transcribe } from "@/lib/audio/transcribe";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

const fail = (error: string, status: number) => NextResponse.json({ success: false, error }, { status });

// The transcriber handles one audio at a time and the office uses it too.
const MAX_IN_FLIGHT = 2;
let inFlight = 0;

/**
 * Writes down what an audio says and returns it; saves nothing. Either a saved
 * audio (`?id=`) or one that is still in the form (multipart `file`).
 */
export async function POST(request: NextRequest) {
  const ctx = await getCurrentWorkspaceContext();
  if (!ctx) return fail("Unauthorized", 401);
  if (!canManageWorkspace(ctx.role)) return fail("Only owners and admins can change the audio library", 403);
  if (inFlight >= MAX_IN_FLIGHT) return fail("Another audio is being transcribed. Try again in a moment", 429);
  inFlight++;
  try {
    const id = request.nextUrl.searchParams.get("id");
    const audio = id ? await saved(id, ctx.workspaceId) : await sent(request);
    return NextResponse.json({ success: true, data: { transcript: await transcribe(audio) } });
  } catch (err) {
    if (err instanceof AudioError) return fail(err.message, err.status);
    console.error("[Audio] Transcription crashed:", err instanceof Error ? err.message : err);
    return fail("The audio could not be transcribed", 500);
  } finally {
    inFlight--;
  }
}

async function saved(id: string, workspaceId: string): Promise<Uint8Array> {
  const audio = await prisma.audioAsset.findFirst({ where: { id, workspaceId }, select: { data: true } });
  if (!audio) throw new AudioError("Audio not found", 404);
  return audio.data;
}

async function sent(request: NextRequest): Promise<Uint8Array> {
  // Refuse before buffering anything.
  const declared = Number(request.headers.get("content-length"));
  if (!Number.isFinite(declared) || declared <= 0) throw new AudioError("Content-Length is required", 411);
  if (declared > MAX_AUDIO_UPLOAD_BYTES + 64 * 1024) throw new AudioError("The file is larger than 25 MB", 413);
  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) throw new AudioError("The audio file is required (field \"file\")", 400);
  // Same checks and limits as saving it.
  return (await convertToM4a(Buffer.from(await file.arrayBuffer()))).data;
}
