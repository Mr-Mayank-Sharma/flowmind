ALTER TYPE "OAuthSecurityAction" ADD VALUE 'passkey_enroll';
ALTER TYPE "OAuthSecurityAction" ADD VALUE 'passkey_remove';

ALTER TABLE "oauth_attempts" ADD COLUMN "targetCredentialId" TEXT;
ALTER TABLE "oauth_attempts" ADD CONSTRAINT "oauth_attempts_passkey_target_check" CHECK (
  ("securityAction"::text = 'passkey_remove' AND "targetCredentialId" IS NOT NULL)
  OR ("securityAction"::text IS DISTINCT FROM 'passkey_remove' AND "targetCredentialId" IS NULL)
);

ALTER TABLE "webauthn_challenges" ADD COLUMN "accountId" TEXT;
CREATE INDEX "webauthn_challenges_accountId_idx" ON "webauthn_challenges"("accountId");
ALTER TABLE "webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_accountId_fkey"
  FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
