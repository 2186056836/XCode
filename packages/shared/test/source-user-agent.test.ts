import { describe, expect, it } from "vitest";
import {
  isOfficialGatewayPath,
  resolveSourceUserAgent,
} from "../src/source-user-agent.js";

describe("source user agent", () => {
  it.each([
    ["https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages", true],
    ["/api/v1/zcode-plan/billing/balance?app_version=1", true],
    ["https://zcode.z.ai/api/v1/off-peak/foo", true],
    ["/api/v1/highspeed/bar", true],
    ["/API/V1/ZCODE-PLAN/billing/preview", true],
    ["https://zcode.z.ai/api/v1/zcode-plan", true],
    ["https://zcode.z.ai/api/v1/other", false],
    ["https://api.z.ai/api/anthropic", false],
    ["", false],
  ])("isOfficialGatewayPath(%s) = %s", (input, expected) => {
    expect(isOfficialGatewayPath(input)).toBe(expected);
  });

  it("默认官方 UA，自定义优先，官方网关强制官方", () => {
    expect(resolveSourceUserAgent({ appVersion: "4.2.0" })).toBe("ZCode/4.2.0");
    expect(
      resolveSourceUserAgent({ customUserAgent: "XCode/4.2.0", appVersion: "4.2.0" }),
    ).toBe("XCode/4.2.0");
    expect(
      resolveSourceUserAgent({
        requestUrl: "https://zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages",
        customUserAgent: "XCode/4.2.0",
        appVersion: "4.2.0",
      }),
    ).toBe("ZCode/4.2.0");
  });

  it("非法自定义值回落官方", () => {
    for (const value of ["", "   ", "bad\nua", "中文", "x".repeat(300)]) {
      expect(resolveSourceUserAgent({ customUserAgent: value, appVersion: "4.2.0" })).toBe(
        "ZCode/4.2.0",
      );
    }
  });
});
