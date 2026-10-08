import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { parseEnv } from "node:util";

const ownedDatabase = "postgresql://flowmind_test:flowmind_test_local_only@127.0.0.1:55321/flowmind_test";

async function verifyMigrationReplay() {
  const env = parseEnv(readFileSync(resolve(__dirname, "../../../e2e/.env.example"), "utf8"));
  if (env.DATABASE_URL !== ownedDatabase) throw new Error("Migration replay requires the exact owned integration database");
  const schema = `flowmind_replay_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(ownedDatabase);
  url.searchParams.set("schema", schema);
  const db = new PrismaClient({ datasources: { db: { url: ownedDatabase } } });
  let created = false;
  try {
    await db.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    created = true;
    for (const args of [
      ["migrate", "deploy"],
      ["migrate", "diff", "--from-url", url.href, "--to-schema-datamodel", "prisma/schema.prisma", "--exit-code"],
    ]) {
      const result = spawnSync(process.execPath, [require.resolve("prisma/build/index.js"), ...args], {
        cwd: resolve(__dirname, ".."), env: { ...process.env, DATABASE_URL: url.href }, stdio: "inherit", timeout: 120_000,
      });
      if (result.error) throw result.error;
      if (result.status !== 0) throw new Error(`Migration verification failed (${result.status ?? result.signal})`);
    }
    console.log("Fresh migration replay and schema parity verified on the owned disposable database");
  } finally {
    try {
      if (created) await db.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await db.$disconnect();
    }
  }
}

verifyMigrationReplay().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
