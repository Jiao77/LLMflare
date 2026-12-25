import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleAdmin } from "../src/admin";
import { authenticateClient, deleteClientKey, migrateClientKeys, updateClientKey } from "../src/client-keys";
import { enforceClientLimits, pruneClientQuota } from "../src/limits";
import { deleteProviderUsage, getUsageSummary, instrumentUsageResponse } from "../src/usage";
import type { ClientKey, Env } from "../src/types";
import { sha256 } from "../src/utils";
import { testD1 } from "./d1-fixture";

const token = "llmf_legacy-client-token-for-testing";
const adminToken = "test-admin-token";
const now = Date.now();
const day = 86_400_000;
let fixture: ReturnType<typeof testD1>;
let env: Env;
let legacy: Record<string, unknown>[] | null;
let legacyKey: ClientKey;

beforeEach(async () => {
  fixture = testD1();
  fixture.migrateAll();
  legacyKey = { id: "k", name: "legacy", hash: await sha256(token), prefix: "llmf_…ting", enabled: true, createdAt: new Date(now).toISOString() };
  legacy = [{ ...legacyKey, key: token }];
  env = {
    ADMIN_TOKEN: adminToken, USAGE: fixture.binding,
    CONFIG: { get: vi.fn(async () => legacy), delete: vi.fn(async () => { legacy = null; }) },
  } as unknown as Env;
});

afterEach(() => fixture.db.close());

function request(method: string, suffix = "", body?: object) {
  const path = `/admin/keys${suffix}`;
  return handleAdmin(new Request(`https://gateway.test${path}`, {
    method, headers: { authorization: `Bearer ${adminToken}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env, path);
}

describe("client controls with migrated SQLite schema", () => {
  it("backfills recent exact and mixed usage without copying old history", () => {
    const previous = testD1();
    try {
      for (const name of ["0001_usage.sql", "0002_stream_metrics.sql", "0003_client_limits.sql"]) previous.migrate(name);
      const insert = previous.db.prepare(`INSERT INTO usage_events
        (id, created_at, client_key_id, endpoint, provider_id, provider_name, provider_type, model, status, latency_ms, total_tokens, usage_source)
        VALUES (?, ?, 'k', '/v1/responses', 'p', 'Provider', 'groq', 'm', 200, 1, 10, ?)`);
      insert.run("recent-exact", now, "exact");
      insert.run("recent-mixed", now, "mixed");
      insert.run("old", now - 33 * day, "exact");
      previous.migrate("0004_known_tokens.sql");
      previous.migrate("0005_client_keys_and_quota.sql");
      expect(previous.db.prepare("SELECT id, total_tokens, known_tokens FROM client_quota_events ORDER BY id").all()).toEqual([
        { id: "recent-exact", total_tokens: 10, known_tokens: 10 },
        { id: "recent-mixed", total_tokens: 10, known_tokens: 0 },
      ]);
    } finally {
      previous.db.close();
    }
  });

  it("imports legacy credentials once, purges KV and honors immediate revocation", async () => {
    const [key] = await Promise.all([authenticateClient(env, token), migrateClientKeys(env)]);
    expect(key).toMatchObject({ id: "k", enabled: true });
    expect(JSON.stringify(fixture.db.prepare("SELECT * FROM client_keys").all())).not.toContain(token);
    expect(legacy).toBeNull();
    await expect((await request("GET")).json()).resolves.toEqual({ data: [{ id: "k", name: "legacy", prefix: "llmf_…ting", enabled: true, createdAt: legacyKey.createdAt }] });
    expect(await updateClientKey(env, "k", { enabled: false })).toMatchObject({ enabled: false });
    expect(await authenticateClient(env, token)).toBeNull();
    await deleteClientKey(env, "k");
    legacy = [{ ...legacyKey, key: token }]; // A stale KV result must not restore the deleted key.
    expect(await authenticateClient(env, token)).toBeNull();
    expect(await fixture.binding.prepare("SELECT id FROM client_keys WHERE id = 'k'").first()).toBeNull();
  });

  it("keeps a credential unique and rotates it without resetting its ID or limits", async () => {
    await migrateClientKeys(env);
    expect((await request("POST", "", { key: token })).status).toBe(409);
    const replacement = `${token}-replacement`;
    const issued = await request("POST", "", { key: replacement, dailyRequestLimit: 3 });
    expect(issued.status).toBe(201);
    const newKey = await issued.json<{ id: string; key: string }>();
    expect(newKey.key).toBe(replacement);
    expect((await request("PUT", `/${newKey.id}`, { key: token })).status).toBe(409);
    const rotated = `${replacement}-rotated`;
    await expect((await request("PUT", `/${newKey.id}`, { key: rotated })).json()).resolves.toMatchObject({ id: newKey.id, dailyRequestLimit: 3 });
    expect(await authenticateClient(env, replacement)).toBeNull();
    expect(await authenticateClient(env, rotated)).toMatchObject({ id: newKey.id, dailyRequestLimit: 3 });
  });

  it("admits at most the rolling limit before any responses finish and expires old rows", async () => {
    const key = { ...legacyKey, dailyRequestLimit: 2 };
    const statuses = await Promise.all(Array.from({ length: 5 }, (_, i) => enforceClientLimits(env, key, {}, "/v1/chat/completions", `q${i}`, now)));
    expect(statuses.map((response) => response?.status ?? 200)).toEqual([200, 200, 429, 429, 429]);
    expect(await enforceClientLimits(env, key, {}, "/v1/chat/completions", "tomorrow", now + day)).toBeNull();
    await pruneClientQuota(env, now + 33 * day);
    expect(fixture.db.prepare("SELECT id FROM client_quota_events").all()).toEqual([{ id: "tomorrow" }]);
  });

  it("settles usage even if dashboard history is deleted, and does not count SSE errors as successes", async () => {
    const key = { ...legacyKey, monthlyTokenLimit: 5 };
    const endpoint = "/v1/chat/completions";
    expect(await enforceClientLimits(env, key, {}, endpoint, "q", now)).toBeNull();
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (task: Promise<unknown>) => { pending.push(task); } } as ExecutionContext;
    const body = 'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: {"error":{"message":"upstream failed"}}\n\n';
    const response = new Response(body, { headers: { "content-type": "text/event-stream" } });
    const event = { quotaId: "q", clientKeyId: key.id, endpoint, providerId: "p", providerName: "Provider", providerType: "groq" as const, model: "m", status: 200, startedAt: now, streaming: true, protocolAdapted: false };
    expect(await instrumentUsageResponse(env, ctx, response, event, { stream: true }).text()).toBe(body);
    await Promise.all(pending);
    const usage = await getUsageSummary(env, { days: 7, modelPage: 1, modelPageSize: 10, logPage: 1, logPageSize: 10 });
    expect(usage.summary).toMatchObject({ requests: 1, successes: 0, errors: 1 });
    await deleteProviderUsage(env, "p");
    expect(fixture.db.prepare("SELECT id FROM usage_events").all()).toHaveLength(0);
    expect((await enforceClientLimits(env, key, {}, endpoint, "next", now))?.status).toBe(429);
  });
});
