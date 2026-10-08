import { describe, expect, it } from "vitest";
import { emailSchema } from "@flowmind/shared";

describe("account email parsing", () => {
  it("trims and lowercases without stripping significant plus tags or dots", () => {
    expect(emailSchema.parse(" \tFirst.Last+Tag@Example.COM\r\n")).toBe("first.last+tag@example.com");
    expect(emailSchema.parse("firstlast@example.com")).not.toBe(emailSchema.parse("first.last@example.com"));
    expect(emailSchema.parse("first+one@example.com")).not.toBe(emailSchema.parse("first+two@example.com"));
  });

  it("rejects malformed, non-ASCII, embedded whitespace and oversized values", () => {
    for (const email of ["", " ", "missing-domain", "a@b@c.test", "a b@example.com", "a\nb@example.com", "é@example.com", "K@example.com", "a@exämple.com", `${"a".repeat(243)}@example.com`]) {
      expect(emailSchema.safeParse(email).success, email).toBe(false);
    }
  });
});
