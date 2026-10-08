ALTER TABLE "pipeline_runs"
  ADD COLUMN "costCents" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "tokensIn" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "tokensOut" INTEGER NOT NULL DEFAULT 0;

ALTER TABLE "run_logs"
  ADD COLUMN "costCents" INTEGER,
  ADD COLUMN "tokensIn" INTEGER,
  ADD COLUMN "tokensOut" INTEGER;

ALTER TABLE "skills" ADD COLUMN "successCount" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "marketplace_skills" (
  "id" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "author" TEXT NOT NULL,
  "manifest" JSONB NOT NULL,
  "code" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "tags" TEXT[],
  "downloads" INTEGER NOT NULL DEFAULT 0,
  "ratingAvg" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "ratingCount" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "marketplace_skills_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "skill_versions" (
  "id" TEXT NOT NULL,
  "skillId" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "manifest" JSONB NOT NULL,
  "code" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "skill_versions_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "skill_reviews" (
  "id" TEXT NOT NULL,
  "skillId" TEXT NOT NULL,
  "reviewerId" TEXT NOT NULL,
  "stars" INTEGER NOT NULL,
  "body" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "skill_reviews_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "marketplace_skills_name_key" ON "marketplace_skills"("name");
CREATE UNIQUE INDEX "skill_reviews_skillId_reviewerId_key" ON "skill_reviews"("skillId", "reviewerId");

ALTER TABLE "skill_versions" ADD CONSTRAINT "skill_versions_skillId_fkey"
  FOREIGN KEY ("skillId") REFERENCES "marketplace_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_reviews" ADD CONSTRAINT "skill_reviews_skillId_fkey"
  FOREIGN KEY ("skillId") REFERENCES "marketplace_skills"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "skill_reviews" ADD CONSTRAINT "skill_reviews_reviewerId_fkey"
  FOREIGN KEY ("reviewerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
