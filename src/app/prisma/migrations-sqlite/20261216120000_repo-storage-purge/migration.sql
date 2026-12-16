-- When a deleted repo's stored content was purged, and by whom. Deleting a
-- repo no longer removes its content; an instance admin purges it later.

-- AlterTable
ALTER TABLE "Repo" ADD COLUMN "storagePurgedAt" DATETIME;
ALTER TABLE "Repo" ADD COLUMN "storagePurgedBy" TEXT;
