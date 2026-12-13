import { describe, expect, it } from "vitest";

import type { ProviderApiKeyEntry, ProviderKeyRotation } from "@zcode/provider";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import { resolvePendingProviderDraftSave } from "../src/settings/model-provider-section/ProviderDraftSave.js";

type Access = {
  type: string;
  apiKey?: string;
  apiKeys?: ProviderApiKeyEntry[];
  keyRotation?: ProviderKeyRotation | null;
  [key: string]: unknown;
};

function makeProvider(access: Access, personalAccess: Record<string, unknown> = {}) {
  return {
    providerId: "pool-provider",
    providerName: "Pool Provider",
    config: {
      access,
      api: { type: "openai-chat", baseUrl: "https://example.invalid/v1", headers: { "X-Hidden": "keep" } },
    },
    personalConfig: { access: personalAccess, api: {} },
  } as unknown as ProviderSettingsFormProvider;
}

const POOL: ProviderApiKeyEntry[] = [
  { id: "k1", label: "主 Key", key: "sk-main" },
  { id: "k2", label: "", key: "sk-backup" },
];

const ROTATION: ProviderKeyRotation = {
  strategy: "fill-first",
  stickyLimit: 2,
  failoverOnError: true,
  failoverStatusCodes: [429, 401],
};

function draft(overrides: Partial<Parameters<typeof resolvePendingProviderDraftSave>[0]["draft"]> = {}) {
  return {
    nameValue: "Pool Provider",
    apiFormat: "openai-chat",
    baseUrlValue: "https://example.invalid/v1",
    apiKeyValue: "sk-main",
    apiKeysValue: [],
    keyRotationValue: null,
    ...overrides,
  };
}

function resolve(provider: ProviderSettingsFormProvider, values: ReturnType<typeof draft>) {
  return resolvePendingProviderDraftSave({
    provider,
    draft: values,
    nameConfirmed: true,
    now: () => 0,
  });
}

function accessOf(value: ProviderSettingsFormProvider | null, layer: "config" | "personalConfig") {
  return (value?.[layer] as { access?: Access } | undefined)?.access;
}

describe("resolvePendingProviderDraftSave key pool", () => {
  it("writes added pool entries to both the effective config and the personal overlay", () => {
    const provider = makeProvider({ type: "api-key", apiKey: "sk-main" });

    const next = resolve(provider, draft({ apiKeysValue: POOL }));

    expect(next).not.toBeNull();
    expect(accessOf(next, "config")).toMatchObject({ type: "api-key", apiKey: "sk-main", apiKeys: POOL });
    expect(accessOf(next, "personalConfig")).toMatchObject({ type: "api-key", apiKeys: POOL });
    // 默认 Key 没改：个人层不应把它物化进去。
    expect(accessOf(next, "personalConfig")).not.toHaveProperty("apiKey");
  });

  it("treats a rotation-only change as dirty and keeps the existing pool", () => {
    const provider = makeProvider({ type: "api-key", apiKey: "sk-main", apiKeys: POOL, keyRotation: null });

    const next = resolve(
      provider,
      draft({ apiKeysValue: POOL.map((entry) => ({ ...entry })), keyRotationValue: ROTATION }),
    );

    expect(accessOf(next, "config")).toMatchObject({ apiKeys: POOL, keyRotation: ROTATION });
    expect(accessOf(next, "personalConfig")).toMatchObject({ apiKeys: POOL, keyRotation: ROTATION });
  });

  it("returns null when the pool and rotation are unchanged", () => {
    const provider = makeProvider({ type: "api-key", apiKey: "sk-main", apiKeys: POOL, keyRotation: ROTATION });

    expect(resolve(provider, draft({ apiKeysValue: POOL, keyRotationValue: ROTATION }))).toBeNull();
  });

  it("does not rebuild the api section when only the pool changed", () => {
    const provider = makeProvider({ type: "api-key", apiKey: "sk-main" });

    const next = resolve(provider, draft({ apiKeysValue: POOL }));

    expect(next?.config.api).toBe(provider.config.api);
    expect(next?.personalConfig.api).toBe(provider.personalConfig.api);
  });

  it("ignores pool drafts for providers that are not api-key access", () => {
    const provider = makeProvider({ type: "start-plan" });

    expect(resolve(provider, draft({ apiKeysValue: POOL }))).toBeNull();
  });
});
