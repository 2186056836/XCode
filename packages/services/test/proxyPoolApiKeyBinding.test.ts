import { describe, expect, it } from "vitest";
import type { ProviderProxyBinding, ProxyPoolEntry } from "@zcode/shared";
import {
  buildApiKeyRotationCandidates,
} from "../src/model-provider/accountRotation.js";
import { supportsApiKeyPoolBinding } from "../src/proxy-pool/proxyPool.js";
import { createProxyPoolService } from "../src/proxy-pool/proxyPoolService.js";

/**
 * XCode fork：开了 Key 池的 api-key 供应商，池里每把 Key 是一条「连接」，可以逐条绑代理池
 * （对齐 9router 每条 connection 的 proxyPoolId）。绑定写进 provider 的 api.proxy.bindings，
 * 键就是轮询选号下发的 connectionId，agent 侧按它命中出口。
 */
const POOL: ProxyPoolEntry = {
  id: "pool-jp",
  name: "JP",
  proxyUrl: "http://127.0.0.1:8080",
  isActive: true,
  type: "http",
};

function createHarness(input: { withKeyPool: boolean }) {
  const pools = [POOL];
  const saved: Array<{ providerId: string; binding: ProviderProxyBinding | null }> = [];
  const api: { type: string; baseUrl?: string; proxy?: ProviderProxyBinding } = {
    type: "mmsp",
    baseUrl: "https://example.test/api/v1",
  };
  const access = input.withKeyPool
    ? {
        type: "api-key" as const,
        apiKey: "sk-default",
        apiKeys: [
          { id: "pool-1", label: "main", key: "sk-a" },
          { id: "pool-2", label: "", key: "sk-b" },
        ],
      }
    : { type: "api-key" as const, apiKey: "sk-only" };
  const providers = [
    {
      providerId: "custom:mmsp",
      providerName: "MMSP",
      effectiveConfig: { access, api, requestProfile: undefined },
      personalConfig: {},
    },
  ];
  const service = createProxyPoolService({
    settingService: {
      get: async () => ({ proxyPools: { pools } }),
      update: async () => undefined,
    } as never,
    getProviderSettingsView: async () => ({ providers: providers as never[] }),
    saveProviderProxy: async (providerId, binding) => {
      saved.push({ providerId: String(providerId), binding });
      api.proxy = binding ?? undefined;
    },
    // 与 node.ts 的接线同一规则：Key 池供应商的连接 = 轮询候选（id 即 connectionId）。
    listProviderAccounts: async (_providerId: string, _requestProfile: string | undefined) =>
      input.withKeyPool
        ? (buildApiKeyRotationCandidates(access) ?? []).map((candidate) => ({
            id: candidate.id,
            displayName: candidate.displayName ?? "API Key",
            active: candidate.active,
          }))
        : [],
  });
  return { service, saved, pools };
}

describe("supportsApiKeyPoolBinding", () => {
  it("is true only for api-key providers that actually have a key pool", () => {
    expect(
      supportsApiKeyPoolBinding({ type: "api-key", apiKeys: [{ id: "a", key: "k" }] }),
    ).toBe(true);
    expect(supportsApiKeyPoolBinding({ type: "api-key", apiKeys: [] })).toBe(false);
    expect(supportsApiKeyPoolBinding({ type: "api-key" })).toBe(false);
    expect(supportsApiKeyPoolBinding({ type: "zhipu-account", apiKeys: [{ id: "a", key: "k" }] })).toBe(
      false,
    );
    expect(supportsApiKeyPoolBinding(undefined)).toBe(false);
  });
});

describe("key pool proxy binding", () => {
  it("lists every pool key as a bindable connection and offers no account-rotation controls", async () => {
    const { service } = createHarness({ withKeyPool: true });
    const view = await service.getProviderBinding("custom:mmsp");
    expect(view?.supportsConnections).toBe(true);
    // 「API Key」栏那把不在池里，也是轮询候选，同样可绑；其余按行序。
    expect(view?.accounts).toEqual([
      { id: "api-key", displayName: "API Key", active: true },
      { id: "pool-1", displayName: "main", active: false },
      { id: "pool-2", displayName: "Key 2", active: false },
    ]);
    // Key 池的策略走它自己的 overlay，不读独立的账号轮询设置文件。
    expect(view?.accountRotation).toBeUndefined();
    expect(view?.supportsProviderBinding).toBe(false);
  });

  it("binds one key to a pool entry under its connection id and hands the same table to the agent", async () => {
    const { service, saved } = createHarness({ withKeyPool: true });
    const view = await service.saveAccountBinding("custom:mmsp", "pool-2", POOL.id);
    expect(saved).toEqual([
      { providerId: "custom:mmsp", binding: { bindings: { "pool-2": POOL } } },
    ]);
    expect(view?.accounts.find((account) => account.id === "pool-2")?.boundEntryId).toBe(POOL.id);
    // 没绑的 Key 不受影响。
    expect(view?.accounts.find((account) => account.id === "pool-1")?.boundEntryId).toBeUndefined();
    // 请求期快照与视图同源：agent 按 connectionId === "pool-2" 命中这条出口。
    expect(await service.getProviderProxyBinding("custom:mmsp")).toEqual({
      bindings: { "pool-2": POOL },
    });
  });

  it("unbinds with null and drops the binding when the pool is deactivated", async () => {
    const { service } = createHarness({ withKeyPool: true });
    await service.saveAccountBinding("custom:mmsp", "pool-1", POOL.id);
    await service.setPoolActive(POOL.id, false);
    // 停用 = 引用它的连接回到「跟随全局」。
    expect(await service.getProviderProxyBinding("custom:mmsp")).toBeUndefined();

    await service.setPoolActive(POOL.id, true);
    await service.saveAccountBinding("custom:mmsp", "pool-1", POOL.id);
    await service.saveAccountBinding("custom:mmsp", "pool-1", null);
    expect(await service.getProviderProxyBinding("custom:mmsp")).toBeUndefined();
  });

  it("keeps providers without a key pool on the old behaviour", async () => {
    const { service } = createHarness({ withKeyPool: false });
    const view = await service.getProviderBinding("custom:mmsp");
    expect(view?.supportsConnections).toBe(false);
    expect(view?.accounts).toEqual([]);
    expect(view?.binding).toBeUndefined();
  });
});
