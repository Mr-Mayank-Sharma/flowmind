ALTER TYPE "OAuthAttemptPurpose" ADD VALUE 'security';
CREATE TYPE "OAuthSecurityAction" AS ENUM ('mfa_enroll', 'mfa_disable', 'link_google', 'link_github');

ALTER TABLE "oauth_attempts"
  ADD COLUMN "accountId" TEXT,
  ADD COLUMN "securityAction" "OAuthSecurityAction",
  DROP CONSTRAINT "oauth_attempts_purpose_binding_check",
  ADD CONSTRAINT "oauth_attempts_purpose_binding_check" CHECK (
    ("purpose"::text = 'login' AND "sessionId" IS NULL AND "authVersion" IS NULL AND "accountId" IS NULL AND "securityAction" IS NULL)
    OR ("purpose"::text = 'link' AND "sessionId" IS NOT NULL AND "authVersion" IS NOT NULL AND "securityAction" IS NULL)
    OR ("purpose"::text = 'security' AND "sessionId" IS NOT NULL AND "authVersion" IS NOT NULL AND "accountId" IS NOT NULL AND "securityAction" IS NOT NULL)
  ),
  ADD CONSTRAINT "oauth_attempts_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "oauth_attempts_accountId_idx" ON "oauth_attempts"("accountId");

CREATE TABLE "provider_mfa_enrollments" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "authVersion" INTEGER NOT NULL,
  "tokenHash" TEXT NOT NULL,
  "secret" TEXT NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "usedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "provider_mfa_enrollments_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "provider_mfa_enrollments_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "provider_mfa_enrollments_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "provider_mfa_enrollments_tokenHash_key" ON "provider_mfa_enrollments"("tokenHash");
CREATE INDEX "provider_mfa_enrollments_sessionId_idx" ON "provider_mfa_enrollments"("sessionId");
CREATE INDEX "provider_mfa_enrollments_accountId_idx" ON "provider_mfa_enrollments"("accountId");
CREATE INDEX "provider_mfa_enrollments_expiresAt_idx" ON "provider_mfa_enrollments"("expiresAt");
