import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  marketplaceFindUnique: vi.fn(),
  skillFindFirst: vi.fn(),
  execute: vi.fn(),
}))

vi.mock("@flowmind/db", () => ({
  prisma: {
    marketplaceSkill: { findUnique: mocks.marketplaceFindUnique },
    skill: { findFirst: mocks.skillFindFirst },
    user: { findUnique: vi.fn() },
    orgSubscription: { findUnique: vi.fn() },
    session: { count: vi.fn() },
    pipeline: { count: vi.fn() },
  },
}))
vi.mock("@flowmind/skill-engine", () => ({
  SkillManifestSchema: { parse: (value: unknown) => value },
  SkillEngine: class { execute = mocks.execute },
}))

import { skillsRouter } from "../routers/skills"

const caller = () => skillsRouter.createCaller({ userId: "owner-1", prisma: {}, req: { method: "POST" } } as never)

beforeEach(async () => {
  vi.clearAllMocks()
  mocks.execute.mockResolvedValue({ output: "ok", success: true, durationMs: 1 })
  const db = await import("@flowmind/db")
  vi.mocked(db.prisma.user.findUnique).mockResolvedValue({ tier: "FREE", org: null } as never)
  vi.mocked(db.prisma.orgSubscription.findUnique).mockResolvedValue(null)
  vi.mocked(db.prisma.session.count).mockResolvedValue(0)
  vi.mocked(db.prisma.pipeline.count).mockResolvedValue(0)
})

describe("skills.run", () => {
  it("resolves marketplace ids to the owner-scoped installed skill id", async () => {
    mocks.marketplaceFindUnique.mockResolvedValue({
      id: "marketplace-1",
      name: "Marketplace title",
      manifest: { name: "installed-name", runtime: "sandboxed-js" },
      code: "return input",
    })
    mocks.skillFindFirst.mockResolvedValue({ id: "installed-1", userId: "owner-1", name: "installed-name" })

    await caller().run({ skillId: "marketplace-1", args: { value: 1 } })

    expect(mocks.marketplaceFindUnique).toHaveBeenCalledWith({ where: { id: "marketplace-1" } })
    expect(mocks.skillFindFirst).toHaveBeenCalledWith({
      where: { userId: "owner-1", name: { in: ["installed-name", "Marketplace title"] } },
    })
    expect(mocks.execute).toHaveBeenCalledWith("installed-1", { userId: "owner-1", input: JSON.stringify({ value: 1 }) })
  })

  it("rejects an installed skill owned by another user", async () => {
    mocks.marketplaceFindUnique.mockResolvedValue({
      id: "marketplace-1",
      name: "Marketplace title",
      manifest: { name: "installed-name", runtime: "sandboxed-js" },
      code: "return input",
    })
    mocks.skillFindFirst.mockResolvedValue(null)

    await expect(caller().run({ skillId: "marketplace-1", inputs: {} })).rejects.toMatchObject({ code: "FORBIDDEN" })
    expect(mocks.execute).not.toHaveBeenCalled()
  })
})
