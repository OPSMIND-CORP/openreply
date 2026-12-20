-- AlterTable
ALTER TABLE "Automation" ADD COLUMN "officeKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Automation_officeKey_key" ON "Automation"("officeKey");
