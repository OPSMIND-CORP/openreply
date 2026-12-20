import { randomBytes } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db/client";
import { decryptToken, encryptToken } from "@/lib/meta/oauth";
import { assertPublicHttpsUrl, UnsafeUrlError } from "@/lib/flows/ssrf";
import { canManageWorkspace, getCurrentWorkspaceContext } from "@/lib/workspace-access";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  url: z.string().max(500).nullable(),
  regenerateSecret: z.boolean().optional(),
});

function readSecret(stored: string | null): string | null {
  if (!stored) return null;
  try {
    return decryptToken(stored);
  } catch {
    return null;
  }
}

export async function GET() {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  const manage = canManageWorkspace(context.role);
  return NextResponse.json({
    success: true,
    data: {
      url: context.workspace.notifyWebhookUrl,
      // The secret is only shown to owners and admins.
      secret: manage ? readSecret(context.workspace.notifySecret) : null,
      canManage: manage,
    },
  });
}

export async function PUT(request: NextRequest) {
  const context = await getCurrentWorkspaceContext();
  if (!context) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }
  if (!canManageWorkspace(context.role)) {
    return NextResponse.json(
      { success: false, error: "Only owners and admins can change this" },
      { status: 403 }
    );
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: "Invalid input" }, { status: 400 });
  }

  const url = parsed.data.url?.trim() || null;
  if (url) {
    try {
      await assertPublicHttpsUrl(url);
    } catch (err) {
      const message = err instanceof UnsafeUrlError ? err.message : "The URL is not valid";
      return NextResponse.json({ success: false, error: message }, { status: 400 });
    }
  }

  const current = context.workspace.notifySecret;
  const secret = url
    ? parsed.data.regenerateSecret || !current
      ? randomBytes(24).toString("hex")
      : readSecret(current) ?? randomBytes(24).toString("hex")
    : null;

  await prisma.workspace.update({
    where: { id: context.workspaceId },
    data: {
      notifyWebhookUrl: url,
      notifySecret: secret ? encryptToken(secret) : null,
    },
  });

  return NextResponse.json({ success: true, data: { url, secret } });
}
