import { describe, expect, it } from "vitest";
import { AuthService } from "../index";

describe("password byte boundaries", () => {
  it("rejects short and bcrypt-truncated credentials before hashing", () => {
    for (const password of ["short", "a".repeat(73), "é".repeat(37)]) {
      expect(() => AuthService.hashPassword(password)).toThrow(/72 UTF-8 bytes/);
    }
  });

  it("does not compare an overlong credential as its truncated prefix", async () => {
    const password = "a".repeat(72);
    const hash = await AuthService.hashPassword(password);
    expect(await AuthService.comparePassword(password, hash)).toBe(true);
    expect(await AuthService.comparePassword(password + "extra", hash)).toBe(false);
    expect(await AuthService.comparePassword("", hash)).toBe(false);
  });
});
