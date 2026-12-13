import { describe, expect, it } from "vitest";

import { shouldAttachProviderEgressRefresh } from "../src/model/runner.js";

describe("shouldAttachProviderEgressRefresh", () => {
  it("普通 API-key 供应商即使创建时无池也刷新，支持运行中新增或清空绑定", () => {
    expect(
      shouldAttachProviderEgressRefresh({ accessType: "api-key", hasRuntimeHeadersPort: true }),
    ).toBe(true);
  });

  it("CLI 无 host 端口时使用冻结配置", () => {
    expect(
      shouldAttachProviderEgressRefresh({ accessType: "api-key", hasRuntimeHeadersPort: false }),
    ).toBe(false);
  });

  it("zhipu-account 继续使用独立鉴权刷新分支", () => {
    expect(
      shouldAttachProviderEgressRefresh({
        accessType: "zhipu-account",
        hasRuntimeHeadersPort: true,
      }),
    ).toBe(false);
  });
});
