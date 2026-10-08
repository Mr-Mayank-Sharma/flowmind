ALTER TABLE "accounts" ADD COLUMN "verifiedAt" TIMESTAMP(3);

CREATE TABLE "oauth_attempts" (
  "id" TEXT NOT NULL,
  "stateHash" TEXT NOT NULL,
  "bindingHash" TEXT NOT NULL,
  "provider" TEXT NOT NULL,
  "redirectUri" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "oauth_attempts_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "oauth_attempts_stateHash_key" ON "oauth_attempts"("stateHash");
CREATE INDEX "oauth_attempts_expiresAt_idx" ON "oauth_attempts"("expiresAt");
