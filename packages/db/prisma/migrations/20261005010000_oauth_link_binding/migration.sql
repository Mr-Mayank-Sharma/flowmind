CREATE TYPE "OAuthAttemptPurpose" AS ENUM ('login', 'link');

ALTER TABLE "oauth_attempts"
  ADD COLUMN "purpose" "OAuthAttemptPurpose" NOT NULL DEFAULT 'login',
  ADD COLUMN "sessionId" TEXT,
  ADD COLUMN "authVersion" INTEGER,
  ADD CONSTRAINT "oauth_attempts_purpose_binding_check" CHECK (
    ("purpose" = 'login' AND "sessionId" IS NULL AND "authVersion" IS NULL)
    OR ("purpose" = 'link' AND "sessionId" IS NOT NULL AND "authVersion" IS NOT NULL)
  ),
  ADD CONSTRAINT "oauth_attempts_sessionId_fkey" FOREIGN KEY ("sessionId")
    REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "oauth_attempts_sessionId_idx" ON "oauth_attempts"("sessionId");
