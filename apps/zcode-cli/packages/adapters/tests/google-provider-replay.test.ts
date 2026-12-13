// Gemini 签名提取只搬运 google 命名空间的签名字段；见 docs/design/v2/model/google-gemini-protocols.md §4.3。
import { describe, expect, it } from "vitest";
import {
  extractGoogleProviderReplay,
  extractProviderReplay,
  withoutGoogleSignature,
} from "../src/model/runner-normalization.js";

describe("extractGoogleProviderReplay", () => {
  it("keeps only Google signature fields", () => {
    expect(
      extractGoogleProviderReplay({
        google: { thoughtSignature: "sig-a", thought: true, groundingMetadata: {} },
        openai: { itemId: "item_1" },
      }),
    ).toEqual({ google: { thoughtSignature: "sig-a" } });
    expect(extractGoogleProviderReplay({ google: { signature: "sig-b" } })).toEqual({
      google: { signature: "sig-b" },
    });
  });

  it("returns undefined for other providers and empty signatures", () => {
    // Responses 的 itemId 若被回放，会改变已有协议请求；这里必须不带出。
    expect(extractGoogleProviderReplay({ openai: { itemId: "item_1" } })).toBeUndefined();
    expect(extractGoogleProviderReplay({ anthropic: { signature: "sig" } })).toBeUndefined();
    expect(extractGoogleProviderReplay({ google: { thoughtSignature: "" } })).toBeUndefined();
    expect(extractGoogleProviderReplay(undefined)).toBeUndefined();
  });
});

describe("withoutGoogleSignature", () => {
  it("removes Google signatures and keeps other namespaces and fields", () => {
    expect(
      withoutGoogleSignature({
        google: { signature: "sig", thought: true },
        anthropic: { signature: "keep" },
      }),
    ).toEqual({ google: { thought: true }, anthropic: { signature: "keep" } });
    expect(withoutGoogleSignature({ google: { thoughtSignature: "sig" } })).toBeUndefined();
  });
});

// 文字块与工具调用的回放数据：Google 签名 + MMSP fidelity。
describe("extractProviderReplay", () => {
  it("keeps Google signatures unchanged and adds MMSP fidelity verbatim", () => {
    expect(
      extractProviderReplay({ google: { thoughtSignature: "sig-a", thought: true } }),
    ).toEqual({ google: { thoughtSignature: "sig-a" } });
    expect(
      extractProviderReplay({
        mmsp: { fidelity: { signature: "opaque", nested: { a: [1, null] } }, other: "dropped" },
      }),
    ).toEqual({ mmsp: { fidelity: { signature: "opaque", nested: { a: [1, null] } } } });
    expect(
      extractProviderReplay({
        google: { signature: "sig-b" },
        mmsp: { fidelity: { signature: "opaque" } },
      }),
    ).toEqual({ google: { signature: "sig-b" }, mmsp: { fidelity: { signature: "opaque" } } });
  });

  it("returns undefined without replayable data so existing protocols stay identical", () => {
    expect(extractProviderReplay({ openai: { itemId: "item_1" } })).toBeUndefined();
    expect(extractProviderReplay({ mmsp: { sessionId: "s" } })).toBeUndefined();
    expect(extractProviderReplay({ mmsp: { fidelity: {} } })).toBeUndefined();
    expect(extractProviderReplay({ mmsp: { fidelity: "not-an-object" } })).toBeUndefined();
    expect(extractProviderReplay(undefined)).toBeUndefined();
  });
});
