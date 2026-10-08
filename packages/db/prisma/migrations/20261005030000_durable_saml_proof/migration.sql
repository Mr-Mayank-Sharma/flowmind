CREATE TYPE "SamlAttemptPurpose" AS ENUM ('login', 'link');

CREATE TABLE "saml_identities" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "identityHash" TEXT NOT NULL,
    "issuer" TEXT NOT NULL,
    "nameId" TEXT NOT NULL,
    "nameIdFormat" TEXT NOT NULL,
    "nameQualifier" TEXT NOT NULL,
    "spNameQualifier" TEXT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "saml_identities_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "saml_attempts" (
    "id" TEXT NOT NULL,
    "orgId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "bindingHash" TEXT NOT NULL,
    "configHash" TEXT NOT NULL,
    "acsUrl" TEXT NOT NULL,
    "purpose" "SamlAttemptPurpose" NOT NULL DEFAULT 'login',
    "sessionId" TEXT,
    "authVersion" INTEGER,
    "handoffHash" TEXT,
    "responseCiphertext" TEXT,
    "handoffExpiresAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "saml_attempts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "saml_attempts_purpose_binding_check" CHECK (
      ("purpose" = 'login' AND "sessionId" IS NULL AND "authVersion" IS NULL)
      OR ("purpose" = 'link' AND "sessionId" IS NOT NULL AND "authVersion" IS NOT NULL)
    ),
    CONSTRAINT "saml_attempts_handoff_binding_check" CHECK (
      ("handoffHash" IS NULL AND "responseCiphertext" IS NULL AND "handoffExpiresAt" IS NULL)
      OR ("handoffHash" IS NOT NULL AND "handoffExpiresAt" IS NOT NULL
        AND ("responseCiphertext" IS NOT NULL OR "usedAt" IS NOT NULL))
    )
);

CREATE UNIQUE INDEX "saml_identities_orgId_identityHash_key" ON "saml_identities"("orgId", "identityHash");
CREATE INDEX "saml_identities_userId_idx" ON "saml_identities"("userId");
CREATE UNIQUE INDEX "saml_attempts_requestId_key" ON "saml_attempts"("requestId");
CREATE UNIQUE INDEX "saml_attempts_stateHash_key" ON "saml_attempts"("stateHash");
CREATE UNIQUE INDEX "saml_attempts_handoffHash_key" ON "saml_attempts"("handoffHash");
CREATE INDEX "saml_attempts_expiresAt_idx" ON "saml_attempts"("expiresAt");
CREATE INDEX "saml_attempts_orgId_idx" ON "saml_attempts"("orgId");
CREATE INDEX "saml_attempts_sessionId_idx" ON "saml_attempts"("sessionId");
ALTER TABLE "saml_identities" ADD CONSTRAINT "saml_identities_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "saml_identities" ADD CONSTRAINT "saml_identities_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "saml_attempts" ADD CONSTRAINT "saml_attempts_orgId_fkey" FOREIGN KEY ("orgId") REFERENCES "orgs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "saml_attempts" ADD CONSTRAINT "saml_attempts_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "auth_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
