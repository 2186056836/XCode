import { describe, expect, it } from "vitest";
import { APICallError } from "ai";
import { AccountRotationRetry } from "../src/model/account-rotation-retry.js";
import { AiSdkModelAdapterError } from "../src/model/errors.js";
import { ProviderBusinessError } from "../src/model/model-execution.js";
import { TerminalStreamChunkError } from "../src/model/runner-retry.js";

type Failover = {
  enabled: boolean;
  statusCodes: number[];
  providerCodes?: string[];
  /** XCode fork（Key 池）：5xx 与网络类瞬时失败也换号。 */
  transient?: boolean;
};

async function makeRetryWithFailover(failover: Failover): Promise<AccountRotationRetry> {
  const request = {
    refreshRuntimeHeadersBeforeAttempt: async () => ({
      headersApplied: true,
      requestAuth: { connectionId: "conn-1", accountFailover: failover },
    }),
  } as never;
  const model = {
    providerId: "account:zai-start-plan",
    modelId: "GLM-5.3",
  } as never;
  const retry = new AccountRotationRetry(request, model);
  const prepared = retry.prepareRequest(request);
  const refresh = (prepared as {
    refreshRuntimeHeadersBeforeAttempt: (input: unknown) => Promise<unknown>;
  }).refreshRuntimeHeadersBeforeAttempt;
  await refresh({ attempt: 1, providerId: "account:zai-start-plan", modelId: "GLM-5.3" });
  return retry;
}

function quotaError(): ProviderBusinessError {
  // 家族上游的真实形态：HTTP 200 + 响应体业务码 1005（额度耗尽）。
  return new ProviderBusinessError({
    providerCode: 1005,
    providerId: "account:zai-start-plan",
    providerKind: "openai-compatible",
    providerMessage: "exceed quota limit",
  });
}

/**
 * SSE 流内业务错误的真实形态：TerminalStreamChunkError 只复制 message，
 * 业务码在链底 APICallError 的 data/responseBody 里（dev 实测的错误形状）。
 */
function streamTerminalQuotaError(code: number | string): TerminalStreamChunkError {
  const apiError = new APICallError({
    message: "exceed quota limit",
    url: "https://api.z.ai/api/coding/paas/v4/chat/completions",
    requestBodyValues: {},
    statusCode: 200,
    responseBody: JSON.stringify({ error: { code, message: "exceed quota limit" } }),
    data: { error: { code, message: "exceed quota limit" } },
    isRetryable: false,
  });
  const adapterError = new AiSdkModelAdapterError("model_request_failed", "exceed quota limit", {
    cause: apiError,
    context: {},
  });
  return new TerminalStreamChunkError(adapterError);
}

describe("AccountRotationRetry.claim", () => {
  it("策略开启且业务码 1005 命中 → 换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    expect(retry.claim(quotaError())).toBe(true);
    expect(retry.extraAttempts).toBe(1);
  });

  it("流内业务错误（TerminalStreamChunkError 包装链）也能提取业务码 1005 → 换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    expect(retry.claim(streamTerminalQuotaError(1005))).toBe(true);
    expect(retry.extraAttempts).toBe(1);
  });

  it("流内业务错误但业务码不在策略集合（3008）→ 不换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    expect(retry.claim(streamTerminalQuotaError(3008))).toBe(false);
    expect(retry.extraAttempts).toBe(0);
  });

  it("策略开启但业务码未命中（如并发 3008）→ 不换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    const busy = new ProviderBusinessError({
      providerCode: 3008,
      providerId: "account:zai-start-plan",
      providerKind: "openai-compatible",
    });
    expect(retry.claim(busy)).toBe(false);
    expect(retry.extraAttempts).toBe(0);
  });

  it("策略关闭 → 永不换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: false,
      statusCodes: [429],
      providerCodes: ["1005"],
    });
    expect(retry.claim(quotaError())).toBe(false);
  });

  it("状态码命中仍然生效（api-key 型供应商路径不变）", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [429],
    });
    const limited = new ProviderBusinessError({
      statusCode: 429,
      responseStatus: 429,
      providerId: "other:qoder",
      providerKind: "openai-compatible",
    });
    expect(retry.claim(limited)).toBe(true);
  });

  it("blocked（轮次已中止）→ 不换号", async () => {
    const retry = await makeRetryWithFailover({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    expect(retry.claim(quotaError(), true)).toBe(false);
  });
});

/** Host 随 Key 池选号下发的策略（对齐 9router 的状态码规则 + 瞬时失败）。 */
const KEY_POOL_FAILOVER: Failover = {
  enabled: true,
  statusCodes: [429, 401, 402, 403, 404],
  transient: true,
};

function httpError(statusCode?: number): APICallError {
  return new APICallError({
    message: "upstream error",
    url: "https://example.test/v1/stream",
    requestBodyValues: {},
    ...(statusCode === undefined ? {} : { statusCode }),
  });
}

/** 没有 HTTP 状态码的网络类失败：code 挂在 cause 上（undici / Node 的真实形态）。 */
function networkError(code: string): APICallError {
  return new APICallError({
    message: "fetch failed",
    url: "https://example.test/v1/stream",
    requestBodyValues: {},
    cause: Object.assign(new Error("fetch failed"), { code }),
  });
}

describe("AccountRotationRetry.claim · Key 池 transient 策略", () => {
  it.each([500, 502, 503, 504])("5xx（%i）→ 换号", async (statusCode) => {
    const retry = await makeRetryWithFailover(KEY_POOL_FAILOVER);
    expect(retry.claim(httpError(statusCode))).toBe(true);
  });

  it.each(["ECONNRESET", "ECONNREFUSED", "UND_ERR_CONNECT_TIMEOUT", "E_PROXY_CONNECTION_FAILED"])(
    "没有状态码的网络 / 超时 / 代理类失败（%s）→ 换号",
    async (code) => {
      const retry = await makeRetryWithFailover(KEY_POOL_FAILOVER);
      expect(retry.claim(networkError(code))).toBe(true);
    },
  );

  it("没有状态码的流内协议错误 → 不换号（请求自身的问题，换 Key 只会重演）", async () => {
    const retry = await makeRetryWithFailover(KEY_POOL_FAILOVER);
    expect(retry.claim(httpError())).toBe(false);
  });

  it("凭据类状态码换号，其余 4xx 不换", async () => {
    for (const statusCode of [401, 402, 403, 404, 429]) {
      expect((await makeRetryWithFailover(KEY_POOL_FAILOVER)).claim(httpError(statusCode))).toBe(true);
    }
    expect((await makeRetryWithFailover(KEY_POOL_FAILOVER)).claim(httpError(400))).toBe(false);
    expect((await makeRetryWithFailover(KEY_POOL_FAILOVER)).claim(httpError(422))).toBe(false);
  });

  it("账号族策略（没有 transient）不受影响：5xx 与网络失败都不换号", async () => {
    const family: Failover = { enabled: true, statusCodes: [], providerCodes: ["1005"] };
    expect((await makeRetryWithFailover(family)).claim(httpError(503))).toBe(false);
    expect((await makeRetryWithFailover(family)).claim(networkError("ECONNRESET"))).toBe(false);
  });
});
