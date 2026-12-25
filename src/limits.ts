import type { ClientKey, Env, GatewayRequest } from "./types";
import { error } from "./utils";

function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function normalizeClientLimits(input: Partial<ClientKey>): Pick<ClientKey, "requestsPerMinute" | "dailyRequestLimit" | "monthlyTokenLimit" | "maxOutputTokensPerRequest"> {
  return {
    requestsPerMinute: positiveInteger(input.requestsPerMinute),
    dailyRequestLimit: positiveInteger(input.dailyRequestLimit),
    monthlyTokenLimit: positiveInteger(input.monthlyTokenLimit),
    maxOutputTokensPerRequest: positiveInteger(input.maxOutputTokensPerRequest),
  };
}

export function clientLimitsInputError(input: Partial<ClientKey>): string | null {
  const labels: Array<[keyof ReturnType<typeof normalizeClientLimits>, string]> = [
    ["requestsPerMinute", "每分钟请求上限"],
    ["dailyRequestLimit", "过去 24 小时请求上限"],
    ["monthlyTokenLimit", "本月 Token 上限"],
    ["maxOutputTokensPerRequest", "单次最大输出 Token"],
  ];
  for (const [field, label] of labels) {
    const value = input[field];
    if (value !== undefined && value !== null && positiveInteger(value) === undefined) return `${label}必须是正整数`;
  }
  return null;
}

function quotaError(message: string, retryAfter: number): Response {
  const response = error(message, 429, "quota_exceeded");
  const headers = new Headers(response.headers);
  headers.set("retry-after", String(retryAfter));
  return new Response(response.body, { status: response.status, headers });
}

function applyOutputLimit(key: ClientKey, body: GatewayRequest, path: string): Response | null {
  const limit = key.maxOutputTokensPerRequest;
  if (!limit) return null;
  const isChat = path === "/v1/chat/completions";
  if (isChat && body.n !== undefined && body.n !== 1) return error("设有单次输出限制的客户端只能请求一个候选回复");
  const fields = ["max_tokens", "max_output_tokens", "max_completion_tokens"] as const;
  const field = path === "/v1/responses" ? "max_output_tokens" : "max_tokens";
  const present = fields.filter((name) => body[name] !== undefined && body[name] !== null);
  for (const name of present) {
    if (name !== field && !(isChat && name === "max_completion_tokens")) return error(`${name} 不适用于此接口`, 400);
    const requested = positiveInteger(body[name]);
    if (requested === undefined) return error(`${name} 必须是正整数`, 400);
    if (requested > limit) return quotaError(`单次最大输出 Token 为 ${limit}`, 60);
  }
  if (present.length > 1) return error("只能指定一个输出 Token 上限字段", 400);
  for (const name of fields) if (body[name] === null) delete body[name];
  if (!present.length) body[field] = limit;
  return null;
}

function utcMonthStart(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

export async function enforceClientLimits(env: Env, key: ClientKey, body: GatewayRequest, path: string, quotaId: string, now = Date.now()): Promise<Response | null> {
  const outputError = applyOutputLimit(key, body, path);
  if (outputError) return outputError;

  const daily = key.dailyRequestLimit ?? null;
  const monthly = key.monthlyTokenLimit ?? null;
  const includeEstimates: unknown = env.MONTHLY_QUOTA_INCLUDE_ESTIMATES;
  if (monthly && includeEstimates !== undefined && !(["true", "false", true, false] as unknown[]).includes(includeEstimates)) {
    throw new Error("MONTHLY_QUOTA_INCLUDE_ESTIMATES 必须为 true 或 false");
  }
  const tokenColumn = includeEstimates === "false" || includeEstimates === false ? "known_tokens" : "total_tokens";

  if (key.requestsPerMinute) {
    const windowStart = Math.floor(now / 60_000) * 60_000;
    const row = await env.USAGE.prepare(`
      INSERT INTO client_rate_windows (client_key_id, window_start, request_count)
      VALUES (?, ?, 1)
      ON CONFLICT(client_key_id, window_start) DO UPDATE SET request_count = request_count + 1
      WHERE request_count < ?
      RETURNING request_count
    `).bind(key.id, windowStart, key.requestsPerMinute).first<{ request_count: number }>();
    if (!row) return quotaError(`每分钟请求数已达到 ${key.requestsPerMinute} 次`, Math.max(1, Math.ceil((windowStart + 60_000 - now) / 1000)));
  }

  if (!daily && !monthly) return null;
  // Admission and enforcement share a single write statement on the primary.
  // Daily requests count immediately; monthly tokens are only known on settlement.
  const dayStart = now - 86_400_000;
  const monthStart = utcMonthStart(now);
  const admitted = await env.USAGE.prepare(`
    INSERT INTO client_quota_events (id, client_key_id, admitted_at)
    SELECT ?1, ?2, ?3
    WHERE (?4 IS NULL OR (SELECT COUNT(*) FROM client_quota_events WHERE client_key_id = ?2 AND admitted_at > ?5) < ?4)
      AND (?6 IS NULL OR COALESCE((SELECT SUM(${tokenColumn}) FROM client_quota_events WHERE client_key_id = ?2 AND admitted_at >= ?7), 0) < ?6)
    RETURNING id
  `).bind(quotaId, key.id, now, daily, dayStart, monthly, monthStart).first();
  if (admitted) return null;

  const totals = daily && monthly ? await env.USAGE.withSession("first-primary").prepare(`
    SELECT COUNT(*) AS daily_requests FROM client_quota_events WHERE admitted_at > ? AND client_key_id = ?
  `).bind(dayStart, key.id).first<{ daily_requests: number }>() : null;
  if (daily && (!monthly || Number(totals?.daily_requests || 0) >= daily)) {
    return quotaError(`过去 24 小时请求数已达到 ${daily} 次`, 3600);
  }
  return quotaError(`本月 Token 用量已达到 ${monthly}，请稍后重试`, 86_400);
}

export async function pruneClientQuota(env: Env, now: number): Promise<void> {
  await env.USAGE.batch([
    env.USAGE.prepare("DELETE FROM client_quota_events WHERE admitted_at < ?").bind(now - 32 * 86_400_000),
    env.USAGE.prepare("DELETE FROM client_rate_windows WHERE window_start < ?").bind(now - 2 * 86_400_000),
  ]);
}
