import { describe, expect, it } from "vitest";

import type { ProviderApiKeyEntry } from "@zcode/provider";
import { nextApiKeyPoolSequenceLabel } from "../src/settings/model-provider-section/ApiKeyPoolSequenceLabel.js";

const pool = (...labels: string[]): ProviderApiKeyEntry[] =>
  labels.map((label, index) => ({ id: `k${index + 1}`, label, key: "sk-test" }));

describe("nextApiKeyPoolSequenceLabel", () => {
  it("空池的第一把 Key 写 1", () => {
    expect(nextApiKeyPoolSequenceLabel(pool())).toBe("1");
  });

  it("按行位置顺延", () => {
    expect(nextApiKeyPoolSequenceLabel(pool("1", "2"))).toBe("3");
  });

  it("序号被别的行占用时顺延，不重名", () => {
    expect(nextApiKeyPoolSequenceLabel(pool("1", "3"))).toBe("4");
    expect(nextApiKeyPoolSequenceLabel(pool("2"))).toBe("3");
  });

  it("序号按去掉首尾空白后的备注判重", () => {
    expect(nextApiKeyPoolSequenceLabel(pool(" 3 ", "x"))).toBe("4");
    expect(nextApiKeyPoolSequenceLabel(pool(" 3x ", "x"))).toBe("3");
  });

  it("别的行都是自定义备注时仍按行位置取号", () => {
    expect(nextApiKeyPoolSequenceLabel(pool("主号", "备用"))).toBe("3");
  });
});
