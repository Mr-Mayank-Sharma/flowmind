import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tRPCQuery, tRPCMutation, tRPCQueryAsHost, ApiError, refreshBrowserSession, authenticateBrowser, confirmProviderBrowser, authenticatedFetch, logoutBrowser, getToken, clearAuth, AUTH_CHANGED_EVENT } from "@/lib/api/core";
import { trpc } from "@/lib/trpc";
import { authApi } from "@/lib/api/auth";

class CookieJar {
  private cookies = new Map<string, string>();

  get cookie(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
      .join("; ");
  }

  set cookie(value: string) {
    const [pair] = value.split(";");
    if (!pair) return;
    const eq = pair.indexOf("=");
    if (eq === -1) return;
    const key = pair.slice(0, eq);
    const val = pair.slice(eq + 1);
    if (val === "") this.cookies.delete(key);
    else this.cookies.set(key, decodeURIComponent(val));
  }

  set(key: string, value: string) {
    this.cookies.set(key, value);
  }
}

const storage = {
  getItem: vi.fn(),
  setItem: vi.fn(),
  removeItem: vi.fn(),
};

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  const stored = new Map<string, string>();
  storage.getItem.mockImplementation((key: string) => stored.get(key) ?? null);
  storage.setItem.mockImplementation((key: string, value: string) => stored.set(key, value));
  storage.removeItem.mockImplementation((key: string) => stored.delete(key));
  const jar = new CookieJar();
  vi.stubGlobal(
    "document",
    {
      get cookie() {
        return jar.cookie;
      },
      set cookie(value: string) {
        jar.cookie = value;
      },
    },
  );
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("tRPC error parsing", () => {
  it("extracts message and code from a nested tRPC error envelope", async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          error: { json: { message: "Skill rejected", code: "BAD_REQUEST", data: { httpStatus: 400 } } },
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );

    const err = await tRPCMutation("skills.block", { skillId: "x" }).catch((e: Error) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe("Skill rejected");
    expect((err as ApiError).code).toBe("BAD_REQUEST");
    expect((err as ApiError).httpStatus).toBe(400);
  });

  it("falls back to a string envelope", async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ error: "boom" }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      }),
    );

    const err = await tRPCQuery("system.metrics").catch((e: Error) => e);

    expect((err as ApiError).message).toBe("boom");
    expect((err as ApiError).code).toBe("ERROR");
    expect((err as ApiError).httpStatus).toBe(500);
  });
});

describe("tRPC 401 refresh flow", () => {
  it("refreshes the token once and retries the original request", async () => {
    document.cookie = "flowmind_token=old-token;path=/";
    document.cookie = "flowmind_refresh=refresh-token;path=/";

    let chatCalls = 0;
    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/trpc/auth.refresh")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              result: {
                data: {
                  user: { id: "u1", email: "a@b.c", name: "A", role: "USER", tier: "FREE" },
                  token: "new-token",
                  refreshToken: "new-refresh",
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/trpc/chat.getSessions")) {
        chatCalls++;
        if (chatCalls === 1) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { message: "Expired" } }), {
              status: 401,
              headers: { "Content-Type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ result: { data: { sessions: [], nextCursor: null } } }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "Expired" } }), { status: 401 }));
    });

    const result = await tRPCQuery("chat.getSessions", { limit: 10 });

    expect(result).toEqual({ sessions: [], nextCursor: null });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new Headers(fetchMock.mock.calls[0]![1].headers).get("authorization")).toBe("Bearer old-token");
    expect(new Headers(fetchMock.mock.calls[2]![1].headers).get("authorization")).toBe("Bearer new-token");
    expect(storage.setItem).toHaveBeenCalledWith("flowmind_user", expect.any(String));
    expect(document.cookie).not.toContain("flowmind_refresh=");
    const refreshOptions = fetchMock.mock.calls[1]![1];
    expect(refreshOptions.credentials).toBe("include");
    expect(JSON.parse(refreshOptions.body)).toEqual({});
  });

  it("fails with a session-expired error when refresh also fails", async () => {
    document.cookie = "flowmind_token=old-token;path=/";
    document.cookie = "flowmind_refresh=refresh-token;path=/";

    fetchMock.mockImplementation((url: string) => {
      if (url.includes("/trpc/auth.refresh")) {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { message: "Invalid refresh token" } }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ error: { message: "Expired" } }), { status: 401 }));
    });

    const err = await tRPCQuery("chat.getSessions", { limit: 10 }).catch((e: Error) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toContain("Session expired");
    expect((err as ApiError).code).toBe("UNAUTHORIZED");
    expect((err as ApiError).httpStatus).toBe(401);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

const user = { id: "u1", email: "a@b.c", name: "A", role: "USER", tier: "FREE" };
const success = (data: unknown) => new Response(JSON.stringify({ result: { data } }), { status: 200 });
const expired = () => new Response(JSON.stringify({ error: { message: "Expired", code: -32001, data: { code: "UNAUTHORIZED" } } }), { status: 401 });

describe("concurrent authentication reads", () => {
  it.each(["me", "getMfaStatus", "passkeys", "linkedProviders", "samlOrganizations"] as const)("shares only the in-flight %s request and never caches a settled result", async (method) => {
    document.cookie = "flowmind_token=current-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    let complete!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { complete = resolve; }));
    const first = authApi[method]();
    expect(authApi[method]()).toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    complete(success(user));
    await first;
    fetchMock.mockResolvedValueOnce(success(user));
    const next = authApi[method]();
    expect(next).not.toBe(first);
    await next;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("releases failed reads so the next request can retry", async () => {
    let reject!: (reason: Error) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((_resolve, fail) => { reject = fail; }));
    const first = authApi.me();
    expect(authApi.me()).toBe(first);
    const failure = expect(first).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    reject(new TypeError("offline"));
    await failure;
    fetchMock.mockResolvedValueOnce(success(user));
    await expect(authApi.me()).resolves.toEqual(user);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each(["token", "account", "logout"] as const)("does not join an old read after a %s change or let its settlement clear the new flight", async (change) => {
    document.cookie = "flowmind_token=current-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    const completions: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { completions.push(resolve); }));
    const first = authApi.me();
    const settledFirst = first.catch((error: unknown) => error);
    if (change === "token") document.cookie = "flowmind_token=replacement-token";
    if (change === "account") storage.setItem("flowmind_user", JSON.stringify({ ...user, id: "other" }));
    if (change === "logout") {
      clearAuth();
      document.cookie = "flowmind_token=current-token";
      storage.setItem("flowmind_user", JSON.stringify(user));
    }
    const replacement = authApi.me();
    expect(replacement).not.toBe(first);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    completions[0]!(success(user));
    await settledFirst;
    expect(authApi.me()).toBe(replacement);
    completions[1]!(success(user));
    await replacement;
  });
});

describe("shared browser authentication", () => {
  it("notifies signed-out listeners only once when concurrent failures clear the same session", () => {
    const dispatchEvent = vi.fn();
    vi.stubGlobal("window", { dispatchEvent });
    document.cookie = "flowmind_token=current-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    storage.setItem("flowmind_chat_data", "account-private-cache");
    clearAuth();
    clearAuth();
    expect(dispatchEvent).toHaveBeenCalledTimes(1);
    expect(dispatchEvent.mock.calls[0]![0].type).toBe(AUTH_CHANGED_EVENT);
    expect(getToken()).toBeNull();
    expect(storage.getItem("flowmind_user")).toBeNull();
    expect(storage.getItem("flowmind_chat_data")).toBeNull();
  });

  it.each(["auth.login", "auth.samlCallback", "auth.verifyWebauthnLogin"] as const)("keeps %s MFA challenges only in memory and authenticates only after completing the factor", async (procedure) => {
    const challenge = { mfaRequired: true, challengeToken: "challenge-only", expiresAt: new Date(Date.now() + 300_000).toISOString() };
    fetchMock.mockResolvedValueOnce(success(challenge));
    expect(await authenticateBrowser(procedure, {})).toEqual(challenge);
    expect(getToken()).toBeNull();
    expect(storage.setItem).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(success({ user, token: "verified-token" }));
    await authenticateBrowser("auth.completeMfa", { challengeToken: challenge.challengeToken, code: "123456" });
    expect(getToken()).toBe("verified-token");
    expect(storage.setItem).toHaveBeenCalledWith("flowmind_user", JSON.stringify(user));
  });

  it("rejects malformed MFA challenges and does not refresh a rejected second factor", async () => {
    fetchMock.mockResolvedValueOnce(success({ mfaRequired: true, challengeToken: "x", expiresAt: "not-a-date" }));
    await expect(authenticateBrowser("auth.login", {})).rejects.toMatchObject({ code: "PARSE_ERROR" });
    fetchMock.mockResolvedValueOnce(expired());
    await expect(authenticateBrowser("auth.completeMfa", {})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it.each(["auth.confirmMfa", "auth.confirmProviderMfa"] as const)("replaces the revoked browser session after %s without persisting recovery codes", async (procedure) => {
    const recoveryCodes = Array.from({ length: 10 }, (_, index) => `one-time-recovery-${index}`);
    storage.setItem("flowmind_user", JSON.stringify(user));
    fetchMock.mockResolvedValueOnce(success({ user, token: "reauthenticated-token", recoveryCodes }));
    const result = await authenticateBrowser(procedure, {});
    expect(result.recoveryCodes).toEqual(recoveryCodes);
    expect(getToken()).toBe("reauthenticated-token");
    expect(JSON.stringify(storage.setItem.mock.calls)).not.toContain("one-time-recovery");
  });

  it("refreshes source confirmation under one lock and keeps enrollment secrets only in memory", async () => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    document.cookie = "flowmind_token=expired-token";
    const enrollment = { kind: "mfa_enrollment", enrollmentToken: `${"a".repeat(36)}.${"b".repeat(43)}`, secret: "GEZDGNBVGY3TQOJQ", otpauthUrl: "otpauth://totp/FlowMind", expiresAt: new Date(Date.now() + 600_000).toISOString() };
    let locked = false;
    const request = vi.fn(async (_name: string, operation: () => Promise<unknown>) => {
      if (locked) throw new Error("Nested lock");
      locked = true;
      try { return await operation(); } finally { locked = false; }
    });
    vi.stubGlobal("navigator", { locks: { request } });
    fetchMock.mockResolvedValueOnce(expired()).mockResolvedValueOnce(success({ user, token: "rotated-token" })).mockResolvedValueOnce(success(enrollment));
    expect(await confirmProviderBrowser({ provider: "google", state: "state", code: "code" })).toEqual(enrollment);
    expect(request).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map(([url]) => String(url).split("/").pop())).toEqual(["auth.ssoCallback", "auth.refresh", "auth.ssoCallback"]);
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).purpose).toBe("security");
    expect(getToken()).toBe("rotated-token");
    expect(JSON.stringify(storage.setItem.mock.calls)).not.toContain(enrollment.enrollmentToken);
    expect(JSON.stringify(storage.setItem.mock.calls)).not.toContain(enrollment.secret);
  });

  it("accepts only recognized provider confirmation responses and never retries a consumed proof", async () => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    document.cookie = "flowmind_token=current-token";
    const input = { provider: "google", state: "state", code: "code" };
    for (const data of [{}, { kind: "mfa_enrollment", enrollmentToken: "invalid" }, { kind: "provider_link", provider: "other", url: "https://other.invalid" }]) {
      fetchMock.mockResolvedValueOnce(success(data));
      await expect(confirmProviderBrowser(input)).rejects.toMatchObject({ code: "PARSE_ERROR" });
    }
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Wrong provider identity", data: { code: "FORBIDDEN" } } }), { status: 403 }));
    await expect(confirmProviderBrowser(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(getToken()).toBe("current-token");
    fetchMock.mockResolvedValueOnce(success({ kind: "complete", user, token: "replaced-token" }));
    expect(await confirmProviderBrowser(input)).toMatchObject({ kind: "complete", token: "replaced-token" });
    expect(getToken()).toBe("replaced-token");
  });

  it("keeps provider-authorized passkey options in memory and rejects weakened or malformed ceremonies", async () => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    document.cookie = "flowmind_token=current-token";
    storage.setItem.mockClear();
    const enrollment = { kind: "passkey_enrollment", expiresAt: new Date(Date.now() + 300_000).toISOString(), options: {
      rp: { id: "localhost", name: "FlowMind" }, user: { id: "dTE", name: user.email, displayName: "A" },
      challenge: "b".repeat(43), pubKeyCredParams: [{ type: "public-key", alg: -7 }], excludeCredentials: [],
      attestation: "none", authenticatorSelection: { residentKey: "required", userVerification: "required" }, extensions: { credProps: true },
    } };
    fetchMock.mockResolvedValueOnce(success(enrollment));
    expect(await confirmProviderBrowser({ provider: "google", state: "state" })).toEqual(enrollment);
    expect(getToken()).toBe("current-token");
    expect(storage.setItem).not.toHaveBeenCalled();
    for (const data of [
      { ...enrollment, expiresAt: "not-a-date" },
      { ...enrollment, options: { ...enrollment.options, challenge: "invalid" } },
      { ...enrollment, options: { ...enrollment.options, authenticatorSelection: { residentKey: "required", userVerification: "preferred" } } },
      { ...enrollment, options: { ...enrollment.options, excludeCredentials: [{ type: "public-key", id: "dTE", transports: ["invalid"] }] } },
    ]) {
      fetchMock.mockResolvedValueOnce(success(data));
      await expect(confirmProviderBrowser({ provider: "google", state: "state" })).rejects.toMatchObject({ code: "PARSE_ERROR" });
    }
  });

  it("guards queued provider confirmation against account switching", async () => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, operation: () => Promise<unknown>) => {
      storage.setItem("flowmind_user", JSON.stringify({ ...user, id: "other" }));
      return operation();
    } } });
    await expect(confirmProviderBrowser({ provider: "google", state: "state" })).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["auth.disableMfa", "auth.ssoCallback", "auth.samlCallback"] as const)("refreshes expired access inside the existing %s lock without deadlocking or replaying success", async (procedure) => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    document.cookie = "flowmind_token=expired-token";
    let locked = false;
    const request = vi.fn(async (_name: string, operation: () => Promise<unknown>) => {
      if (locked) throw new Error("Nested auth lock");
      locked = true;
      try { return await operation(); } finally { locked = false; }
    });
    vi.stubGlobal("navigator", { locks: { request } });
    fetchMock.mockResolvedValueOnce(expired())
      .mockResolvedValueOnce(success({ user, token: "rotated-token" }))
      .mockResolvedValueOnce(success({ user, token: "verified-token" }));
    const input = { currentPassword: "password", token: "123456", purpose: "link" };
    await expect(procedure === "auth.disableMfa" ? authenticateBrowser(procedure, input) : authenticateBrowser(procedure, input)).resolves.toMatchObject({ token: "verified-token" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls.map(([url]) => String(url).split("/").pop())).toEqual([procedure, "auth.refresh", procedure]);
    expect(new Headers(fetchMock.mock.calls[2]![1].headers).get("authorization")).toBe("Bearer rotated-token");
  });

  it.each(["auth.disableMfa", "auth.samlCallback"] as const)("does not submit one account's queued %s under another account", async (procedure) => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    vi.stubGlobal("navigator", { locks: { request: async (_name: string, operation: () => Promise<unknown>) => {
      storage.setItem("flowmind_user", JSON.stringify({ ...user, id: "other" }));
      return operation();
    } } });
    fetchMock.mockResolvedValue(success({ user, token: "should-not-be-issued" }));
    await expect(procedure === "auth.disableMfa" ? authenticateBrowser(procedure, { purpose: "link" }) : authenticateBrowser(procedure, { purpose: "link" })).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["auth.ssoCallback", "auth.samlCallback"] as const)("does not refresh or replay a rejected %s link after its one-use attempt was consumed", async (procedure) => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    document.cookie = "flowmind_token=current-token";
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "Provider verification failed", data: { code: "FORBIDDEN" } } }), { status: 403 }));
    await expect(authenticateBrowser(procedure, { purpose: "link" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getToken()).toBe("current-token");
  });

  it("prefers the tRPC semantic error code over its numeric JSON-RPC code", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: "Rejected", code: -32600, data: { code: "BAD_REQUEST" } } }), { status: 400 }));
    await expect(tRPCMutation("skills.block", {})).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("shares one rotation between raw and typed clients and explicit refresh", async () => {
    document.cookie = "flowmind_token=old-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    let resolveRefresh!: (value: Response) => void;
    const refreshed = new Promise<Response>((resolve) => { resolveRefresh = resolve; });
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (String(url).includes("auth.refresh")) return refreshed;
      const token = new Headers(init.headers).get("authorization");
      return Promise.resolve(token === "Bearer new-token" ? success(user) : expired());
    });
    const raw = tRPCQuery("auth.me");
    const typed = trpc.auth.me.query();
    const explicit = refreshBrowserSession();
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("auth.refresh"))).toHaveLength(1));
    resolveRefresh(success({ user, token: "new-token" }));
    expect(await raw).toEqual(user);
    expect(await typed).toEqual(user);
    expect((await explicit).token).toBe("new-token");
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("auth.refresh"))).toHaveLength(1);
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes("batch="))).toBe(true);
  });

  it("reuses a rotated token for a late 401 without rotating again", async () => {
    document.cookie = "flowmind_token=old-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    let resolveOld!: (value: Response) => void;
    const old = new Promise<Response>((resolve) => { resolveOld = resolve; });
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (String(url).includes("auth.refresh")) return Promise.resolve(success({ user, token: "new-token" }));
      return new Headers(init.headers).get("authorization") === "Bearer new-token" ? Promise.resolve(success(user)) : old;
    });
    const pending = tRPCQuery("auth.me");
    await refreshBrowserSession();
    resolveOld(expired());
    expect(await pending).toEqual(user);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("auth.refresh"))).toHaveLength(1);
  });

  it("does not clear a replacement security session when an older retried request returns 401", async () => {
    document.cookie = "flowmind_token=old-token";
    storage.setItem("flowmind_user", JSON.stringify(user));
    let rejectOldSession!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => { rejectOldSession = resolve; });
    fetchMock.mockImplementation((url: string, init: RequestInit) => {
      if (String(url).includes("auth.refresh")) return Promise.resolve(success({ user, token: "rotated-token" }));
      if (String(url).includes("auth.verifyWebauthn")) return Promise.resolve(success({ user, token: "replacement-token" }));
      return new Headers(init.headers).get("authorization") === "Bearer old-token" ? Promise.resolve(expired()) : delayed;
    });
    const pending = tRPCQuery("auth.me");
    const failed = expect(pending).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await authenticateBrowser("auth.verifyWebauthn", {});
    rejectOldSession(expired());
    await failed;
    expect(getToken()).toBe("replacement-token");
    expect(storage.getItem("flowmind_user")).toBe(JSON.stringify(user));
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it("serializes cookie-changing operations with the same cross-tab Web Lock", async () => {
    let queue = Promise.resolve();
    const request = vi.fn((_name: string, operation: () => Promise<unknown>) => {
      const result = queue.then(operation);
      queue = result.then(() => undefined, () => undefined);
      return result;
    });
    vi.stubGlobal("navigator", { locks: { request } });
    fetchMock.mockImplementation((url: string) => Promise.resolve(String(url).includes("logout") ? success({ success: true }) : success({ user, token: "new-token" })));
    await Promise.all([authenticateBrowser("auth.login", {}), logoutBrowser()]);
    expect(request.mock.calls.map(([name]) => name)).toEqual(["flowmind-auth", "flowmind-auth"]);
    expect(fetchMock.mock.calls.map(([url]) => String(url).split("/").pop())).toEqual(["auth.login", "auth.logout"]);
    expect(getToken()).toBeNull();
  });

  it("does not refresh failed login attempts", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(expired()));
    await expect(authenticateBrowser("auth.login", { email: "a@b.c", password: "wrong" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps local authentication on a transient refresh outage", async () => {
    document.cookie = "flowmind_token=old-token";
    fetchMock.mockImplementation((url: string) => String(url).includes("auth.refresh") ? Promise.reject(new TypeError("offline")) : Promise.resolve(expired()));
    await expect(tRPCQuery("auth.me")).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(getToken()).toBe("old-token");
    expect(storage.removeItem).not.toHaveBeenCalled();
  });

  it("does not claim logout succeeded while revocation is unavailable", async () => {
    document.cookie = "flowmind_token=old-token";
    fetchMock.mockRejectedValue(new TypeError("offline"));
    await expect(logoutBrowser()).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(getToken()).toBe("old-token");
  });

  it("never forwards browser cookies or refreshes for an explicit host principal", async () => {
    fetchMock.mockImplementation(() => Promise.resolve(expired()));
    await expect(tRPCQueryAsHost("host.getGroup", "https://host.example", "host-token")).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ credentials: "omit", headers: { Authorization: "Bearer host-token" } });
    await expect(authenticatedFetch("https://host.example/trpc/auth.me")).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects batching so successful mutations cannot be replayed with failed ones", async () => {
    await expect(authenticatedFetch("http://localhost:3001/trpc/auth.me,pipeline.create?batch=1")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry an old account's request as a newly signed-in account", async () => {
    storage.setItem("flowmind_user", JSON.stringify(user));
    let complete!: (value: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { complete = resolve; }));
    const pending = tRPCMutation("pipeline.create", {});
    storage.setItem("flowmind_user", JSON.stringify({ ...user, id: "other" }));
    complete(expired());
    await expect(pending).rejects.toMatchObject({ code: "SESSION_CHANGED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
