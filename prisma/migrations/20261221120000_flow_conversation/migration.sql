-- CreateEnum
CREATE TYPE "FlowMessageDirection" AS ENUM ('IN', 'OUT');

-- AlterEnum
ALTER TYPE "FlowRunStatus" ADD VALUE 'PAUSED';
ALTER TYPE "FlowRunStatus" ADD VALUE 'ABANDONED';

-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "notifySecret" TEXT,
ADD COLUMN     "notifyWebhookUrl" TEXT;

-- AlterTable
ALTER TABLE "Automation" ADD COLUMN     "activeFlowVersionId" TEXT;

-- AlterTable
ALTER TABLE "FlowVersion" ALTER COLUMN "sourceUpdatedAt" DROP NOT NULL;

-- AlterTable
ALTER TABLE "FlowRun" ADD COLUMN     "pausedReason" TEXT,
ADD COLUMN     "resourceSentAt" TIMESTAMP(3),
ADD COLUMN     "result" TEXT,
ADD COLUMN     "stepCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "vars" JSONB NOT NULL DEFAULT '{}',
ADD COLUMN     "waitUntil" TIMESTAMP(3),
ADD COLUMN     "waitingFor" TEXT,
ADD COLUMN     "waitingNodeId" TEXT;

-- CreateTable
CREATE TABLE "FlowMessage" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "direction" "FlowMessageDirection" NOT NULL,
    "nodeId" TEXT,
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "mid" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FlowMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Lead" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "instagramAccountId" TEXT NOT NULL,
    "igUserId" TEXT NOT NULL,
    "username" TEXT,
    "fields" JSONB NOT NULL DEFAULT '{}',
    "lastResult" TEXT,
    "needsManuel" BOOLEAN NOT NULL DEFAULT false,
    "lastRunId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Lead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "FlowMessage_mid_idx" ON "FlowMessage"("mid");

-- CreateIndex
CREATE UNIQUE INDEX "FlowMessage_runId_nodeId_attempt_direction_key" ON "FlowMessage"("runId", "nodeId", "attempt", "direction");

-- CreateIndex
CREATE INDEX "Lead_workspaceId_idx" ON "Lead"("workspaceId");

-- CreateIndex
CREATE UNIQUE INDEX "Lead_instagramAccountId_igUserId_key" ON "Lead"("instagramAccountId", "igUserId");

-- AddForeignKey
ALTER TABLE "Automation" ADD CONSTRAINT "Automation_activeFlowVersionId_fkey" FOREIGN KEY ("activeFlowVersionId") REFERENCES "FlowVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "FlowMessage" ADD CONSTRAINT "FlowMessage_runId_fkey" FOREIGN KEY ("runId") REFERENCES "FlowRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Lead" ADD CONSTRAINT "Lead_instagramAccountId_fkey" FOREIGN KEY ("instagramAccountId") REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

