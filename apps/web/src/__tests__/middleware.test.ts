import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { middleware } from "../middleware";

describe("authentication routing hints", () => {
  it("lets an existing browser session reach the client to refresh after access expiry", () => {
    const response = middleware(new NextRequest("https://app.example/chat", { headers: { cookie: "flowmind_session=1" } }));
    expect(response.headers.get("location")).toBeNull();
  });

  it("redirects missing sessions but keeps callback/reset routes public", () => {
    expect(middleware(new NextRequest("https://app.example/chat")).headers.get("location")).toBe("https://app.example/login?redirect=%2Fchat");
    for (const route of ["/auth/callback", "/auth/saml/callback", "/reset-password", "/forgot-password"]) {
      expect(middleware(new NextRequest(`https://app.example${route}`)).headers.get("location")).toBeNull();
    }
    expect(middleware(new NextRequest("https://app.example/loginevil")).headers.get("location")).toContain("/login?");
    expect(middleware(new NextRequest("https://app.example/auth/saml/callbackevil")).headers.get("location")).toContain("/login?");
  });
});
