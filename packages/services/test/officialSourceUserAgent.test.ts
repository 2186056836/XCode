import { describe, expect, it } from "vitest";
import { getPlatformAppVersion, resolveOfficialSourceUserAgent } from "@zcode/shared";
import { buildHighspeedTurnExecution } from "../src/highspeed/highspeedCardService.js";
import { buildOffPeakRequestAuth } from "../src/session/offPeakRuntimeModel.js";

// 官方 UA 的版本是官方平台最新版本（Host 联网刷新；测试进程没启动刷新，是内置基线）。
const officialUserAgent = () => `ZCode/${getPlatformAppVersion()}`;

describe("官方网关模型请求的官方 UA", () => {
  it("resolveOfficialSourceUserAgent 取官方平台版本", () => {
    expect(resolveOfficialSourceUserAgent()).toBe(officialUserAgent());
  });

  it("高速轮没有逐 attempt 回调：官方 UA 随本轮执行材料一次下发", () => {
    const execution = buildHighspeedTurnExecution({
      card: { cardId: "card-1", model: "glm-5" } as never,
      auth: {
        family: "zai",
        zcodeJwt: "jwt",
        codingPlanAuthorization: "plan",
        targetType: "individual",
      } as never,
      sessionSelection: { providerId: "account:zai-start-plan", modelId: "glm-5" },
    });
    expect(execution.requestAuth.sourceUserAgent).toBe(officialUserAgent());
    // UA 不混进鉴权头：那里只有签名 / 套餐 / 卡身份。
    expect(
      Object.keys(execution.requestAuth.headers).some(
        (name) => name.toLowerCase() === "user-agent",
      ),
    ).toBe(false);
  });

  it("闲时派发材料带官方 UA，且不混进鉴权头", () => {
    const requestAuth = buildOffPeakRequestAuth({
      credentials: { jwt: "jwt", codingPlanApiKey: "plan-key" } as never,
      ticketId: "ticket-1",
    });
    expect(requestAuth.sourceUserAgent).toBe(officialUserAgent());
    expect(
      Object.keys(requestAuth.headers).some((name) => name.toLowerCase() === "user-agent"),
    ).toBe(false);
  });
});
