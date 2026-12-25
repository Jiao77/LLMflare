import { describe, expect, it, vi } from "vitest";
import { handleAdmin, parseUsageQuery } from "../src/admin";
import type { ClientKey, Env, Provider } from "../src/types";

describe("usage pagination query", () => {
  it("accepts the supported page sizes and page numbers", () => {
    expect(parseUsageQuery("https://example.test/admin/usage?days=7&modelPage=2&modelPageSize=25&logPage=3&logPageSize=50")).toEqual({
      days: 7,
      modelPage: 2,
      modelPageSize: 25,
      logPage: 3,
      logPageSize: 50,
    });
  });

  it("bounds the date range and rejects unsupported pagination values", () => {
    expect(parseUsageQuery("https://example.test/admin/usage?days=365&modelPage=0&modelPageSize=100&logPage=-2&logPageSize=abc")).toEqual({
      days: 90,
      modelPage: 1,
      modelPageSize: 10,
      logPage: 1,
      logPageSize: 10,
    });
  });
});

describe("provider deletion", () => {
  it("removes the provider configuration before deleting its usage history", async () => {
    const provider: Provider = { id: "provider-old", name: "Old Provider", type: "groq", enabled: true, models: [] };
    const put = vi.fn(async (_key: string, _value: string) => undefined);
    const run = vi.fn(async () => ({ success: true }));
    const bind = vi.fn(() => ({ run }));
    const prepare = vi.fn(() => ({ bind }));
    const env = {
      ADMIN_TOKEN: "admin-token-for-test",
      CONFIG: {
        get: vi.fn(async () => [provider]),
        put,
      },
      USAGE: { prepare },
    } as unknown as Env;

    const response = await handleAdmin(new Request("https://example.test/admin/providers/provider-old", {
      method: "DELETE",
      headers: { authorization: "Bearer admin-token-for-test" },
    }), env, "/admin/providers/provider-old");

    expect(response.status).toBe(204);
    expect(JSON.parse(String(put.mock.calls[0][1]))).toEqual([]);
    expect(prepare).toHaveBeenCalledWith(expect.stringMatching(/DELETE FROM usage_events WHERE provider_id = \?/));
    expect(bind).toHaveBeenCalledWith("provider-old");
    expect(run).toHaveBeenCalledOnce();
    expect(put.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });
});

describe("client key controls", () => {
  const clientKey: ClientKey = { id: "key-1", name: "Laptop", hash: "secret-hash", prefix: "llmf_test", enabled: true, createdAt: "2026-08-28T00:00:00Z", requestsPerMinute: 10 };

  function keyEnvironment(row: ClientKey = clientKey) {
    const first = vi.fn(async (): Promise<Record<string, unknown>> => ({ id: 1 }));
    const all = vi.fn(async () => ({ results: [row] }));
    const bind = vi.fn((..._values: unknown[]) => ({ first, all, run: vi.fn(async () => ({})) }));
    const prepare = vi.fn((query: string) => ({ bind: (...values: unknown[]) => {
      if (query.startsWith("UPDATE client_keys")) first.mockImplementation(async () => ({ ...row, enabled: values.includes(0) ? 0 : 1, requestsPerMinute: 5, dailyRequestLimit: 100 }));
      return bind(...values);
    }, first, all }));
    return { env: { ADMIN_TOKEN: "admin-token-for-test", CONFIG: { get: vi.fn(async () => null), delete: vi.fn(async () => undefined) }, USAGE: { prepare, withSession: vi.fn(() => ({ prepare })), batch: vi.fn(async () => []) } } as unknown as Env, prepare };
  }

  it("updates limits and enabled state in D1 without returning the hash", async () => {
    const { env, prepare } = keyEnvironment();
    const response = await handleAdmin(new Request("https://example.test/admin/keys/key-1", {
      method: "PUT", headers: { authorization: "Bearer admin-token-for-test", "content-type": "application/json" },
      body: JSON.stringify({ enabled: false, requestsPerMinute: 5, dailyRequestLimit: 100 }),
    }), env, "/admin/keys/key-1");
    expect(response.status).toBe(200);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("UPDATE client_keys SET"));
    const result = await response.json();
    expect(result).toMatchObject({ id: "key-1", enabled: false, requestsPerMinute: 5, dailyRequestLimit: 100 });
    expect(result).not.toHaveProperty("hash");
  });

  it("returns an API key only in the one-time create response and never from listing", async () => {
    const { env } = keyEnvironment();
    const customKey = "llmf_custom_key_with_at_least_24_chars";
    const response = await handleAdmin(new Request("https://example.test/admin/keys", {
      method: "POST", headers: { authorization: "Bearer admin-token-for-test", "content-type": "application/json" },
      body: JSON.stringify({ key: customKey }),
    }), env, "/admin/keys");
    expect(response.status).toBe(201);
    const issued = await response.json() as Record<string, unknown>;
    expect(issued.key).toBe(customKey);
    expect(issued).not.toHaveProperty("hash");

    const list = await handleAdmin(new Request("https://example.test/admin/keys", { headers: { authorization: "Bearer admin-token-for-test" } }), env, "/admin/keys");
    const json = await list.json() as { data: Record<string, unknown>[] };
    expect(json.data[0]).not.toHaveProperty("key");
    expect(json.data[0]).not.toHaveProperty("hash");
  });
});
