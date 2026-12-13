import { describe, expect, it } from "vitest";
import { modelExecutionSchema } from "../src/model-execution.js";
import { zcodeProviderRuntimeHeadersResponseSchema } from "../src/zcode-protocol/index.js";

/**
 * Host → Agent 的「每次物理请求前取鉴权材料」应答。`accountFailover` 是严格对象：
 * 往策略里加字段必须同步改这里的 schema，否则 Key 池供应商的请求会在协议边界整条被拒
 * （2026-12-12 dev 实测：`Unrecognized key: "transient"`）。
 */
const KEY_POOL_POLICY = {
  enabled: true,
  statusCodes: [429, 401, 402, 403, 404],
  providerCodes: [],
  transient: true,
};

describe("zcodeProviderRuntimeHeadersResponseSchema · accountFailover", () => {
  it("accepts the key-pool policy carrying transient", () => {
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: { apiKey: "sk-x", connectionId: "pool-1", accountFailover: KEY_POOL_POLICY },
    });
    expect(parsed.success).toBe(true);
  });

  it("still accepts the account-family policy without transient", () => {
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: {
        connectionId: "zai:acct",
        accountFailover: { enabled: true, statusCodes: [], providerCodes: ["1005"] },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("keeps the policy object strict: an unknown key is rejected", () => {
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: {
        connectionId: "pool-1",
        accountFailover: { enabled: true, statusCodes: [], surprise: true },
      },
    });
    expect(parsed.success).toBe(false);
  });
});

/**
 * XCode fork：Host 随鉴权材料下发官方 UA（版本为官方平台最新版本）。两处 requestAuth 都是严格对象，
 * 漏改任何一处都会让 Start Plan / 加速 / 闲时的请求在协议边界整条被拒。
 */
describe("sourceUserAgent 的协议契约", () => {
  it("runtime headers 应答接受 sourceUserAgent，并与 headers / accountFailover 并存", () => {
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: {
        apiKey: "sk-x",
        connectionId: "zai:acct",
        headers: { "User-Agent": "XCode/9.9.9" },
        sourceUserAgent: "ZCode/9.9.9",
        accountFailover: { enabled: true, statusCodes: [], providerCodes: ["1005"] },
      },
    });
    expect(parsed.success).toBe(true);
  });

  it("runtime headers 应答在缺省 sourceUserAgent 时仍兼容旧 Host", () => {
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: { apiKey: "sk-x" },
    });
    expect(parsed.success).toBe(true);
  });

  it("执行作用域 requestAuth（加速 / 闲时派发 / 换票）接受 sourceUserAgent", () => {
    const parsed = modelExecutionSchema.safeParse({
      selectionScope: "execution",
      requestAuth: { apiKey: "jwt", headers: { Authorization: "Bearer jwt" }, sourceUserAgent: "ZCode/9.9.9" },
    });
    expect(parsed.success).toBe(true);
  });

  it("空串不被当作有效官方 UA", () => {
    const runtime = zcodeProviderRuntimeHeadersResponseSchema.safeParse({
      headersApplied: true,
      requestAuth: { sourceUserAgent: "" },
    });
    expect(runtime.success).toBe(false);
    const execution = modelExecutionSchema.safeParse({
      selectionScope: "execution",
      requestAuth: { sourceUserAgent: "   " },
    });
    expect(execution.success).toBe(false);
  });
});
