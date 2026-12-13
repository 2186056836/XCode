import { describe, expect, it } from "vitest";
import { TestProviderConfigFixture } from "./test-provider-config.js";

function headerValue(headers: Record<string, string> | undefined, name: string) {
  if (!headers) return undefined;
  const key = Object.keys(headers).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : undefined;
}

function createFixture() {
  return new TestProviderConfigFixture({
    env: {},
    officialUserAgent: "ZCode/4.2.0",
    defaultHeaders: { "User-Agent": "XCode/9.9.9" },
    defaultProvider: "generic",
    providers: {
      generic: {
        kind: "openai-compatible",
        apiKey: "fake-key",
        baseURL: "https://provider.example.test/v1",
      },
      "generic-with-ua": {
        kind: "openai-compatible",
        apiKey: "fake-key",
        baseURL: "https://provider.example.test/v1",
        headers: { "User-Agent": "ProviderUA/1.0" },
      },
      "start-plan": {
        kind: "anthropic",
        baseURL: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
        accountMode: "start-plan",
      },
      "start-plan-with-ua": {
        kind: "anthropic",
        baseURL: "https://zcode.z.ai/api/v1/zcode-plan/anthropic",
        accountMode: "start-plan",
        headers: { "User-Agent": "ProviderUA/1.0" },
      },
      // 非账号型供应商也可能指向官方网关端点，按 URL 锁官方。
      "gateway-api-key": {
        kind: "openai",
        apiKey: "fake-key",
        baseURL: "https://zcode.z.ai/api/v1/off-peak/v1",
      },
    },
  });
}

describe("model user agent", () => {
  it("普通供应商使用全局自定义 UA", () => {
    const resolved = createFixture().resolve("generic/model-a");
    expect(headerValue(resolved.headers, "user-agent")).toBe("XCode/9.9.9");
  });

  it("供应商级 UA 保持原样", () => {
    const resolved = createFixture().resolve("generic-with-ua/model-a");
    expect(headerValue(resolved.headers, "user-agent")).toBe("ProviderUA/1.0");
  });

  it("Start Plan 强制官方 UA", () => {
    const resolved = createFixture().resolve("start-plan/model-a");
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/4.2.0");
  });

  it("Start Plan 连 provider 级 UA 也强制回官方", () => {
    const resolved = createFixture().resolve("start-plan-with-ua/model-a");
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/4.2.0");
  });
});

// Host 在每个 attempt 回填的头（热 UA、账号材料的 source headers）晚于快照合并。
// 回归点：Start Plan 的账号材料自带一份自定义 UA 的 source headers，不拦会把官方 UA 冲掉。
describe("请求期 UA 与快照的优先级", () => {
  it("普通供应商：Host 回填的热 UA 覆盖启动时固化的默认值", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic/model-a", {
      headers: { "User-Agent": "HotUA/2.0" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("HotUA/2.0");
  });

  it("普通供应商：回填不含 UA 时原有头照常合并，UA 仍是默认值", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic/model-a", {
      headers: { "X-Account-Id": "acct-1" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("XCode/9.9.9");
    expect(headerValue(resolved.headers, "x-account-id")).toBe("acct-1");
  });

  it("普通供应商：回填用小写键同样生效", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic/model-a", {
      headers: { "user-agent": "HotUA/2.0" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("HotUA/2.0");
  });

  it("Start Plan：账号材料带自定义 UA 也保持官方，其它账号头保留", () => {
    const resolved = createFixture().resolveWithRequestAuth("start-plan/model-a", {
      headers: { "User-Agent": "XCode/9.9.9", "X-Device-Mid": "device-1" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/4.2.0");
    expect(headerValue(resolved.headers, "x-device-mid")).toBe("device-1");
  });

  it("Start Plan：回填用小写键同样被拦", () => {
    const resolved = createFixture().resolveWithRequestAuth("start-plan-with-ua/model-a", {
      headers: { "user-agent": "HotUA/2.0" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/4.2.0");
  });

  it("供应商自带 UA 不被 Host 回填覆盖，回填里的其它头保留", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic-with-ua/model-a", {
      headers: { "User-Agent": "HotUA/2.0", "X-Account-Id": "acct-2" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ProviderUA/1.0");
    expect(headerValue(resolved.headers, "x-account-id")).toBe("acct-2");
  });

  it("指向官方网关端点的 api-key 供应商同样锁官方", () => {
    const resolved = createFixture().resolveWithRequestAuth("gateway-api-key/model-a", {
      headers: { "User-Agent": "HotUA/2.0" },
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/4.2.0");
  });
});

// Host 随每个 attempt 下发官方 UA：版本是官方平台最新版本，只有 Host 联网刷新，
// agent 启动时算出的 ZCode/4.2.0 会随官方发版变旧。
describe("Host 下发的官方 UA", () => {
  it("Start Plan：采用 Host 的官方 UA，账号材料里的自定义 UA 仍被拦下", () => {
    const resolved = createFixture().resolveWithRequestAuth("start-plan/model-a", {
      headers: { "User-Agent": "XCode/9.9.9", "X-Device-Mid": "device-1" },
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/9.9.9");
    expect(headerValue(resolved.headers, "x-device-mid")).toBe("device-1");
  });

  it("Start Plan：没有鉴权头时只凭 sourceUserAgent 也能更新官方 UA", () => {
    const resolved = createFixture().resolveWithRequestAuth("start-plan/model-a", {
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/9.9.9");
  });

  it("Start Plan 连 provider 级 UA 也让位给 Host 的官方 UA", () => {
    const resolved = createFixture().resolveWithRequestAuth("start-plan-with-ua/model-a", {
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/9.9.9");
  });

  it("指向官方网关端点的 api-key 供应商同样采用", () => {
    const resolved = createFixture().resolveWithRequestAuth("gateway-api-key/model-a", {
      headers: { "User-Agent": "HotUA/2.0" },
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ZCode/9.9.9");
  });

  it("Host 下发的值不合法（控制字符 / 超长）时不采用，沿用快照里的官方值", () => {
    const control = createFixture().resolveWithRequestAuth("start-plan/model-a", {
      sourceUserAgent: "ZCode/9.9\n9",
    });
    expect(headerValue(control.headers, "user-agent")).toBe("ZCode/4.2.0");
    const tooLong = createFixture().resolveWithRequestAuth("start-plan/model-a", {
      sourceUserAgent: `ZCode/${"9".repeat(300)}`,
    });
    expect(headerValue(tooLong.headers, "user-agent")).toBe("ZCode/4.2.0");
  });

  it("普通供应商忽略 sourceUserAgent：仍用回填的全局 UA", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic/model-a", {
      headers: { "User-Agent": "HotUA/2.0" },
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("HotUA/2.0");
  });

  it("普通供应商只带 sourceUserAgent 时不改动默认 UA", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic/model-a", {
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("XCode/9.9.9");
  });

  it("供应商自带 UA 不被 Host 的官方 UA 覆盖", () => {
    const resolved = createFixture().resolveWithRequestAuth("generic-with-ua/model-a", {
      headers: { "User-Agent": "HotUA/2.0" },
      sourceUserAgent: "ZCode/9.9.9",
    });
    expect(headerValue(resolved.headers, "user-agent")).toBe("ProviderUA/1.0");
  });
});
