import type { Env, Provider, PublicProvider } from "./types";

const PROVIDERS = "providers:v1";

export async function getProviders(env: Env): Promise<Provider[]> {
  return (await env.CONFIG.get<Provider[]>(PROVIDERS, "json")) || [];
}

export async function saveProviders(env: Env, providers: Provider[]): Promise<void> {
  await env.CONFIG.put(PROVIDERS, JSON.stringify(providers));
}

export function redactProvider(provider: Provider): PublicProvider {
  const { apiKey, ...safe } = provider;
  return { ...safe, hasApiKey: Boolean(apiKey) };
}
