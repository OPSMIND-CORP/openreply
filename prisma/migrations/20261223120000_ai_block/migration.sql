-- AlterTable
ALTER TABLE "Workspace" ADD COLUMN     "aiMonthlyCapUsd" DECIMAL(12,6) NOT NULL DEFAULT 50,
ADD COLUMN     "aiMonthlyMaxCalls" INTEGER NOT NULL DEFAULT 30000,
ADD COLUMN     "aiSecret" TEXT;

-- AlterTable
ALTER TABLE "FlowRun" ADD COLUMN     "aiLastReplyMid" TEXT,
ADD COLUMN     "aiTurns" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "AiUsage" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "month" TEXT NOT NULL,
    "calls" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DECIMAL(12,6) NOT NULL DEFAULT 0,
    "warned80" BOOLEAN NOT NULL DEFAULT false,
    "warnedCap" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiUsage_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AiUsage_workspaceId_month_key" ON "AiUsage"("workspaceId", "month");

-- AddForeignKey
ALTER TABLE "AiUsage" ADD CONSTRAINT "AiUsage_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

