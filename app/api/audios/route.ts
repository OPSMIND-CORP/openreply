import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import {
  AudioError,
  MAX_AUDIO_SECONDS,
  MAX_AUDIO_UPLOAD_BYTES,
  convertToM4a,
} from "@/lib/audio/convert";
import { signedAudioUrl } from "@/lib/audio/sign";
import { MAX_TRANSCRIPT } from "@/lib/audio/transcribe";
import { campaignsUsingAudios } from "@/lib/audio/usage";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

const MAX_NAME = 80;
// The multipart envelope adds a little to the file itself.
const MAX_BODY_BYTES = MAX_AUDIO_UPLOAD_BYTES + 64 * 1024;

const fail = (error: string, status: number, extra: Record<string, unknown> = {}) =>
  NextResponse.json({ success: false, error, ...extra }, { status });

async function context(write: boolean) {
  const ctx = await getCurrentWorkspaceContext();
  if (!ctx) return { error: fail("Unauthorized", 401) };
  // Same role as campaigns: owners and admins.
  if (write && !canManageWorkspace(ctx.role)) {
    return { error: fail("Only owners and admins can change the audio library", 403) };
  }
  return { ctx };
}

const nameSchema = z.string().trim().min(1).max(MAX_NAME);
const transcriptSchema = z.string().trim().max(MAX_TRANSCRIPT);

/** What the API returns for one audio. Never includes the bytes. */
const LIST_SELECT = {
  id: true,
  name: true,
  transcript: true,
  durationSec: true,
  size: true,
  createdAt: true,
} as const;

function present(
  a: { id: string; name: string; transcript: string | null; durationSec: number; size: number; createdAt: Date },
  campaigns: string[]
) {
  return {
    id: a.id,
    name: a.name,
    transcript: a.transcript,
    durationSec: a.durationSec,
    size: a.size,
    createdAt: a.createdAt,
    previewUrl: signedAudioUrl(a.id),
    campaigns,
  };
}

export async function GET() {
  const { ctx, error } = await context(false);
  if (!ctx) return error;
  const [audios, usage] = await Promise.all([
    prisma.audioAsset.findMany({
      where: { workspaceId: ctx.workspaceId },
      select: LIST_SELECT,
      orderBy: { createdAt: "desc" },
    }),
    campaignsUsingAudios(ctx.workspaceId),
  ]);
  return NextResponse.json({
    success: true,
    data: audios.map((a) => present(a, usage.get(a.id) ?? [])),
    limits: { maxBytes: MAX_AUDIO_UPLOAD_BYTES, maxSeconds: MAX_AUDIO_SECONDS },
  });
}

// Each upload is buffered and converted in memory: only a few at a time per process.
const MAX_UPLOADS_IN_FLIGHT = 3;
let uploadsInFlight = 0;

export async function POST(request: NextRequest) {
  const { ctx, error } = await context(true);
  if (!ctx) return error;
  if (uploadsInFlight >= MAX_UPLOADS_IN_FLIGHT) {
    return fail("Too many audios are being uploaded right now. Try again in a moment", 429);
  }
  uploadsInFlight++;
  try {
    return await upload(request, ctx.workspaceId);
  } finally {
    uploadsInFlight--;
  }
}

async function upload(request: NextRequest, workspaceId: string) {

  // Refuse before buffering anything.
  const declared = Number(request.headers.get("content-length"));
  if (!Number.isFinite(declared) || declared <= 0) return fail("Content-Length is required", 411);
  if (declared > MAX_BODY_BYTES) return fail("The file is larger than 25 MB", 413);

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return fail("Send the audio as multipart form data", 400);
  }
  const file = form.get("file");
  if (!(file instanceof File)) return fail("The audio file is required (field \"file\")", 400);
  if (file.size > MAX_AUDIO_UPLOAD_BYTES) return fail("The file is larger than 25 MB", 413);

  const rawName = form.get("name");
  const name = nameSchema.safeParse(
    typeof rawName === "string" && rawName.trim() ? rawName : file.name.replace(/\.[^.]*$/, "")
  );
  if (!name.success) return fail(`The name is required and can be at most ${MAX_NAME} characters`, 400);
  const rawTranscript = form.get("transcript");
  const transcript = transcriptSchema.safeParse(typeof rawTranscript === "string" ? rawTranscript : "");
  if (!transcript.success) return fail(`The transcript can be at most ${MAX_TRANSCRIPT} characters`, 400);

  let converted;
  try {
    converted = await convertToM4a(Buffer.from(await file.arrayBuffer()));
  } catch (err) {
    if (err instanceof AudioError) return fail(err.message, err.status);
    console.error("[Audio] Conversion crashed:", err instanceof Error ? err.message : err);
    return fail("The audio could not be processed", 500);
  }

  const created = await prisma.audioAsset.create({
    data: {
      workspaceId: workspaceId,
      name: name.data,
      transcript: transcript.data || null,
      mime: converted.mime,
      size: converted.size,
      durationSec: converted.durationSec,
      data: new Uint8Array(converted.data),
    },
    select: LIST_SELECT,
  });
  return NextResponse.json({ success: true, data: present(created, []) }, { status: 201 });
}

const patchSchema = z.object({
  name: nameSchema.optional(),
  transcript: transcriptSchema.nullable().optional(),
});

export async function PATCH(request: NextRequest) {
  const { ctx, error } = await context(true);
  if (!ctx) return error;
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return fail("Audio not found", 404);
  const body = patchSchema.safeParse(await request.json().catch(() => null));
  if (!body.success) {
    return fail(`The name can be 1 to ${MAX_NAME} characters and the transcript up to ${MAX_TRANSCRIPT}`, 400);
  }
  const data = {
    ...(body.data.name !== undefined ? { name: body.data.name } : {}),
    ...(body.data.transcript !== undefined ? { transcript: body.data.transcript?.trim() || null } : {}),
  };
  const updated = await prisma.audioAsset.updateMany({ where: { id, workspaceId: ctx.workspaceId }, data });
  if (updated.count === 0) return fail("Audio not found", 404);
  const audio = await prisma.audioAsset.findFirst({
    where: { id, workspaceId: ctx.workspaceId },
    select: LIST_SELECT,
  });
  if (!audio) return fail("Audio not found", 404);
  const usage = await campaignsUsingAudios(ctx.workspaceId);
  return NextResponse.json({ success: true, data: present(audio, usage.get(id) ?? []) });
}

export async function DELETE(request: NextRequest) {
  const { ctx, error } = await context(true);
  if (!ctx) return error;
  const id = request.nextUrl.searchParams.get("id");
  if (!id) return fail("Audio not found", 404);
  const audio = await prisma.audioAsset.findFirst({
    where: { id, workspaceId: ctx.workspaceId },
    select: { id: true },
  });
  if (!audio) return fail("Audio not found", 404);

  const campaigns = (await campaignsUsingAudios(ctx.workspaceId)).get(id) ?? [];
  if (campaigns.length > 0) {
    return fail(`This audio is used by: ${campaigns.join(", ")}. Remove it from those campaigns first`, 409, {
      campaigns,
    });
  }
  await prisma.audioAsset.deleteMany({ where: { id, workspaceId: ctx.workspaceId } });
  return NextResponse.json({ success: true });
}
