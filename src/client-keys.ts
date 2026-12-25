import type { ClientKey, Env } from "./types";
import { sha256 } from "./utils";

const LEGACY_KEY = "client-keys:v1";
const KEY_COLUMNS = `id, name, hash, prefix, enabled, created_at AS createdAt,
  requests_per_minute AS requestsPerMinute, daily_request_limit AS dailyRequestLimit,
  monthly_token_limit AS monthlyTokenLimit, max_output_tokens_per_request AS maxOutputTokensPerRequest`;

function readKey(row: ClientKey): ClientKey {
  return {
    ...row, enabled: Boolean(row.enabled),
    requestsPerMinute: row.requestsPerMinute ?? undefined,
    dailyRequestLimit: row.dailyRequestLimit ?? undefined,
    monthlyTokenLimit: row.monthlyTokenLimit ?? undefined,
    maxOutputTokensPerRequest: row.maxOutputTokensPerRequest ?? undefined,
  };
}

export function publicClientKey({ hash: _hash, ...key }: ClientKey): Omit<ClientKey, "hash"> {
  return key;
}

// Read legacy data once, never fall back to KV after cutover. The insert and
// marker share one atomic D1 batch so a concurrent import cannot restore a key
// that has since been disabled, rotated or deleted.
export async function migrateClientKeys(env: Env): Promise<void> {
  const primary = env.USAGE.withSession("first-primary");
  if (await primary.prepare("SELECT id FROM client_key_migration WHERE id = 1").first()) return;
  const legacy = (await env.CONFIG.get<ClientKey[]>(LEGACY_KEY, "json")) || [];
  const sanitized = legacy.map((key) => ({
    id: key.id, name: key.name, hash: key.hash, prefix: key.prefix,
    enabled: key.enabled ? 1 : 0, createdAt: key.createdAt,
    requestsPerMinute: key.requestsPerMinute, dailyRequestLimit: key.dailyRequestLimit,
    monthlyTokenLimit: key.monthlyTokenLimit, maxOutputTokensPerRequest: key.maxOutputTokensPerRequest,
  }));
  await env.USAGE.batch([
    env.USAGE.prepare(`INSERT OR IGNORE INTO client_keys
      (id, name, hash, prefix, enabled, created_at, requests_per_minute, daily_request_limit, monthly_token_limit, max_output_tokens_per_request)
      SELECT json_extract(value, '$.id'), json_extract(value, '$.name'), json_extract(value, '$.hash'),
        json_extract(value, '$.prefix'), json_extract(value, '$.enabled'), json_extract(value, '$.createdAt'),
        json_extract(value, '$.requestsPerMinute'), json_extract(value, '$.dailyRequestLimit'),
        json_extract(value, '$.monthlyTokenLimit'), json_extract(value, '$.maxOutputTokensPerRequest')
      FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM client_key_migration WHERE id = 1)
      ORDER BY json_extract(value, '$.enabled') DESC, CAST(key AS INTEGER)`).bind(JSON.stringify(sanitized)),
    env.USAGE.prepare("INSERT OR IGNORE INTO client_key_migration (id) VALUES (1)"),
  ]);
  if (legacy.length) {
    try { await env.CONFIG.delete(LEGACY_KEY); }
    catch { console.warn(JSON.stringify({ event: "legacy_client_keys_cleanup_failed" })); }
  }
}

export async function authenticateClient(env: Env, token: string): Promise<ClientKey | null> {
  if (!token) return null;
  const hash = await sha256(token);
  const lookup = () => env.USAGE.withSession("first-primary").prepare(`SELECT matched.* FROM client_key_migration
    LEFT JOIN (SELECT ${KEY_COLUMNS} FROM client_keys WHERE hash = ? AND enabled = 1) AS matched ON 1 = 1
    WHERE client_key_migration.id = 1`).bind(hash).first<ClientKey>();
  let row = await lookup();
  if (!row) {
    await migrateClientKeys(env);
    row = await lookup();
  }
  return row?.id ? readKey(row) : null;
}

export async function getClientKeys(env: Env): Promise<ClientKey[]> {
  await migrateClientKeys(env);
  const { results } = await env.USAGE.withSession("first-primary")
    .prepare(`SELECT ${KEY_COLUMNS} FROM client_keys ORDER BY created_at, id`).all<ClientKey>();
  return results.map(readKey);
}

export async function createClientKey(env: Env, key: ClientKey): Promise<boolean> {
  await migrateClientKeys(env);
  const row = await env.USAGE.prepare(`INSERT INTO client_keys
    (id, name, hash, prefix, enabled, created_at, requests_per_minute, daily_request_limit, monthly_token_limit, max_output_tokens_per_request)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (hash) DO NOTHING RETURNING id`)
    .bind(key.id, key.name, key.hash, key.prefix, Number(key.enabled), key.createdAt,
      key.requestsPerMinute ?? null, key.dailyRequestLimit ?? null, key.monthlyTokenLimit ?? null, key.maxOutputTokensPerRequest ?? null).first();
  return Boolean(row);
}

const UPDATABLE = {
  name: "name", enabled: "enabled", hash: "hash", prefix: "prefix",
  requestsPerMinute: "requests_per_minute", dailyRequestLimit: "daily_request_limit",
  monthlyTokenLimit: "monthly_token_limit", maxOutputTokensPerRequest: "max_output_tokens_per_request",
} as const;

type KeyPatch = Partial<Pick<ClientKey, keyof typeof UPDATABLE>>;

export async function updateClientKey(env: Env, id: string, patch: KeyPatch): Promise<ClientKey | "duplicate" | null> {
  await migrateClientKeys(env);
  const columns = (Object.keys(UPDATABLE) as (keyof KeyPatch)[]).filter((field) => Object.hasOwn(patch, field));
  const values = columns.map((field) => field === "enabled" ? Number(patch.enabled) : patch[field] ?? null);
  const conditional = patch.hash ? " AND NOT EXISTS (SELECT 1 FROM client_keys AS other WHERE other.hash = ? AND other.id <> ?)" : "";
  const row = await env.USAGE.prepare(`UPDATE client_keys SET ${columns.map((field) => `${UPDATABLE[field]} = ?`).join(", ") || "id = id"}
    WHERE id = ?${conditional} RETURNING ${KEY_COLUMNS}`)
    .bind(...values, id, ...(patch.hash ? [patch.hash, id] : [])).first<ClientKey>();
  if (row) return readKey(row);
  if (patch.hash && await env.USAGE.withSession("first-primary").prepare("SELECT id FROM client_keys WHERE id = ?").bind(id).first()) return "duplicate";
  return null;
}

export async function deleteClientKey(env: Env, id: string): Promise<void> {
  await migrateClientKeys(env);
  await env.USAGE.prepare("DELETE FROM client_keys WHERE id = ?").bind(id).run();
}
