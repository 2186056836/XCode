import { describe, expect, it } from "vitest";
import type { ModelRequestAuthSourceInput } from "@zcode/contracts";
import { refreshOffPeakRequestAuth } from "../src/model/off-peak-request-auth.js";

const accountAccess = { accountType: "zai", mode: "off-peak" } as never;
const scope = "a".repeat(64);

describe("refreshOffPeakRequestAuth · 官方 UA", () => {
  it("每个 attempt 采用 Host 刷新结果里的官方 UA，替换派发时的旧值", async () => {
    const auth = await refreshOffPeakRequestAuth({
      auth: { accountScope: scope, sourceUserAgent: "ZCode/4.2.0" },
      input: { attempt: 1 },
      accountAccess,
      refresh: async () => ({
        headersApplied: true,
        requestAuth: { apiKey: "pat", accountScope: scope, sourceUserAgent: "ZCode/9.9.9" },
      }),
    });
    expect(auth.sourceUserAgent).toBe("ZCode/9.9.9");
    expect(auth.headers?.["X-Coding-Plan-Api-Key"]).toBe("pat");
  });

  it("Host 没下发官方 UA 时沿用派发时的值", async () => {
    const auth = await refreshOffPeakRequestAuth({
      auth: { accountScope: scope, sourceUserAgent: "ZCode/4.2.0" },
      input: { attempt: 1 } as ModelRequestAuthSourceInput,
      accountAccess,
      refresh: async () => ({
        headersApplied: true,
        requestAuth: { apiKey: "pat", accountScope: scope },
      }),
    });
    expect(auth.sourceUserAgent).toBe("ZCode/4.2.0");
  });
});
