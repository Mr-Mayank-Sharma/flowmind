CREATE TYPE "ToolMutationLeaseStatus" AS ENUM ('ACTIVE', 'RELEASED', 'EXPIRED');
CREATE TYPE "ToolMutationJournalStatus" AS ENUM ('OPEN', 'COMMITTED', 'ROLLED_BACK', 'FAILED');

CREATE TABLE "tool_session_events" (
  "id" SERIAL NOT NULL,
  "sessionId" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "data" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "tool_session_events_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "tool_mutation_leases" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "scope" TEXT NOT NULL,
  "status" "ToolMutationLeaseStatus" NOT NULL DEFAULT 'RELEASED',
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "releasedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tool_mutation_leases_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "tool_mutation_journals" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "leaseId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "status" "ToolMutationJournalStatus" NOT NULL DEFAULT 'OPEN',
  "existed" BOOLEAN NOT NULL,
  "beforeBytes" BYTEA,
  "beforeHash" TEXT,
  "afterHash" TEXT,
  "error" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tool_mutation_journals_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "tool_session_events_sessionId_id_idx" ON "tool_session_events"("sessionId", "id");
CREATE UNIQUE INDEX "tool_mutation_leases_ownerId_scope_key" ON "tool_mutation_leases"("ownerId", "scope");
CREATE INDEX "tool_mutation_leases_ownerId_status_idx" ON "tool_mutation_leases"("ownerId", "status");
CREATE INDEX "tool_mutation_leases_expiresAt_idx" ON "tool_mutation_leases"("expiresAt");
CREATE INDEX "tool_mutation_journals_ownerId_status_idx" ON "tool_mutation_journals"("ownerId", "status");
CREATE INDEX "tool_mutation_journals_leaseId_idx" ON "tool_mutation_journals"("leaseId");

ALTER TABLE "tool_session_events" ADD CONSTRAINT "tool_session_events_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "tool_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_mutation_leases" ADD CONSTRAINT "tool_mutation_leases_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_mutation_leases" ADD CONSTRAINT "tool_mutation_leases_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "tool_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_mutation_journals" ADD CONSTRAINT "tool_mutation_journals_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_mutation_journals" ADD CONSTRAINT "tool_mutation_journals_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "tool_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_mutation_journals" ADD CONSTRAINT "tool_mutation_journals_leaseId_fkey"
  FOREIGN KEY ("leaseId") REFERENCES "tool_mutation_leases"("id") ON DELETE CASCADE ON UPDATE CASCADE;
