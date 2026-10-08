import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { clearOllamaModelCache, getInstalledOllamaModels } from "../models"

beforeEach(() => clearOllamaModelCache())
afterEach(() => vi.unstubAllGlobals())

describe("local metadata cache isolation", () => {
  it("keys metadata by normalized local base URL rather than the first server", async () => {
    const network = vi.fn(async (url: string) => new Response(JSON.stringify({
      models: [{ name: url.includes("server-A") ? "model-A:latest" : "model-B:latest" }],
    })))
    vi.stubGlobal("fetch", network)
    expect(await getInstalledOllamaModels("http://server-A/")).toEqual(["model-A:latest"])
    expect(await getInstalledOllamaModels("http://server-B")).toEqual(["model-B:latest"])
    expect(await getInstalledOllamaModels("http://server-A")).toEqual(["model-A:latest"])
    expect(network).toHaveBeenCalledTimes(2)
  })
  it("does not expose the mutable cached model array to callers", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ models: [{ name: "installed:latest" }] }))))
    const models = await getInstalledOllamaModels("http://server-A")
    models.push("not-installed")
    expect(await getInstalledOllamaModels("http://server-A")).toEqual(["installed:latest"])
  })
})
