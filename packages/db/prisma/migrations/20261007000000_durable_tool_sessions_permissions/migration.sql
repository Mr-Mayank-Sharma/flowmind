CREATE TYPE "ToolSessionStatus" AS ENUM ('ACTIVE', 'CLOSED', 'EXPIRED');

CREATE TABLE "tool_sessions" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "status" "ToolSessionStatus" NOT NULL DEFAULT 'ACTIVE',
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "closedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tool_sessions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "tool_permission_policies" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "version" INTEGER NOT NULL DEFAULT 1,
  "rules" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "tool_permission_policies_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "tool_sessions_ownerId_status_idx" ON "tool_sessions"("ownerId", "status");
CREATE INDEX "tool_sessions_expiresAt_idx" ON "tool_sessions"("expiresAt");
CREATE UNIQUE INDEX "tool_permission_policies_ownerId_key" ON "tool_permission_policies"("ownerId");

ALTER TABLE "tool_sessions" ADD CONSTRAINT "tool_sessions_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "tool_permission_policies" ADD CONSTRAINT "tool_permission_policies_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
