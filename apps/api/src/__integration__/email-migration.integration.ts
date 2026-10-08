import { readFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { prisma, Prisma } from "@flowmind/db"

const migration = readFileSync(new URL("../../../../packages/db/prisma/migrations/20261004030000_canonical_user_email/migration.sql", import.meta.url), "utf8")
let schema: string
let users: Prisma.Sql

beforeEach(async () => {
  schema = `email_migration_${randomUUID().replaceAll("-", "")}`
  users = Prisma.raw(`"${schema}"."users"`)
  await prisma.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`)
  await prisma.$executeRaw`CREATE TABLE ${users} (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, "passwordHash" TEXT, "authVersion" INTEGER NOT NULL DEFAULT 0)`
})
afterEach(async () => { await prisma.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`) })
afterAll(async () => { await prisma.$disconnect() })

function migrate() {
  return prisma.$transaction(async (db) => {
    await db.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}"`)
    await db.$executeRawUnsafe(migration)
  })
}

describe("canonical email forward migration", () => {
  it("normalizes legacy case/ASCII whitespace without changing identity or security fields", async () => {
    await prisma.$executeRaw`INSERT INTO ${users} (id, email, "passwordHash", "authVersion") VALUES ('legacy', ${" \tLegacy.Name+Tag@Example.COM\r\n\v\f"}, 'unchanged-hash', 7)`
    await migrate()
    expect(await prisma.$queryRaw`SELECT * FROM ${users}`).toEqual([{ id: "legacy", email: "legacy.name+tag@example.com", passwordHash: "unchanged-hash", authVersion: 7 }])
    await expect(prisma.$executeRaw`INSERT INTO ${users} (id, email) VALUES ('duplicate', 'legacy.name+tag@example.com')`).rejects.toThrow()
    await expect(prisma.$executeRaw`INSERT INTO ${users} (id, email) VALUES ('mixed', 'Other@Example.COM')`).rejects.toThrow()
    await expect(prisma.$executeRaw`UPDATE ${users} SET email = ' legacy.name+tag@example.com' WHERE id = 'legacy'`).rejects.toThrow()
  })

  it("aborts colliding legacy identities without partial updates or account merging", async () => {
    await prisma.$executeRaw`INSERT INTO ${users} (id, email) VALUES ('one', 'DUPLICATE@example.com'), ('two', ' duplicate@EXAMPLE.com '), ('three', 'Safe@Example.com')`
    const before = await prisma.$queryRaw`SELECT * FROM ${users} ORDER BY id`
    await expect(migrate()).rejects.toThrow(/colliding accounts/)
    expect(await prisma.$queryRaw`SELECT * FROM ${users} ORDER BY id`).toEqual(before)
    const constraints = await prisma.$queryRaw<Array<{ conname: string }>>`SELECT conname FROM pg_constraint WHERE connamespace = ${schema}::regnamespace AND conname = 'users_email_canonical_check'`
    expect(constraints).toEqual([])
  })

  it.each(["  ", "é@example.com", "has space@example.com", "a".repeat(255)])("blocks unsupported legacy address %j before touching any rows", async (email) => {
    await prisma.$executeRaw`INSERT INTO ${users} (id, email) VALUES ('invalid', ${email}), ('valid', 'VALID@Example.com')`
    const before = await prisma.$queryRaw`SELECT * FROM ${users} ORDER BY id`
    await expect(migrate()).rejects.toThrow(/unsupported stored address/)
    expect(await prisma.$queryRaw`SELECT * FROM ${users} ORDER BY id`).toEqual(before)
  })
})
