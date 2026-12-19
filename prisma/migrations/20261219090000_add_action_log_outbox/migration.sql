-- Waiting room for action-log entries made on the public site.
--
-- The log itself lives on the manager box, which is not always on. The site
-- writes here, the box copies rows home and deletes exactly the ones it
-- confirmed. Nothing on the site ever reads this table.
CREATE TABLE "action_log_outbox" (
  "id" TEXT NOT NULL,
  "actionId" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "source" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "store" TEXT NOT NULL,
  "resource" TEXT NOT NULL,
  "resourceId" TEXT NOT NULL,
  "operation" TEXT NOT NULL,
  "changes" JSONB NOT NULL,
  "before" JSONB,
  "after" JSONB,
  "evidence" TEXT,

  CONSTRAINT "action_log_outbox_pkey" PRIMARY KEY ("id")
);

-- The collector takes the oldest rows first.
CREATE INDEX "action_log_outbox_createdAt_idx" ON "action_log_outbox"("createdAt");
