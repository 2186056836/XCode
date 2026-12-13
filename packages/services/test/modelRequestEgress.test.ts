import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { zcodeProviderRuntimeHeadersResponseSchema } from "@zcode/shared";
import { resolveConnectionEgress } from "../src/zcode-agent/modelRequestEgress.js";

function makeService(input: {
  accounts?: Array<{ id: string; displayName: string }>;
  binding?: unknown;
}) {
  return {
    getProviderBinding: async () => ({
      providerId: "p",
      providerName: "p",
      accounts: input.accounts ?? [],
      pools: [],
      supportsConnections: true,
      supportsProviderBinding: false,
    }),
    getProviderProxyBinding: async () => input.binding,
  } as never;
}

describe("resolveConnectionEgress", () => {
  it("reads the connection-level binding", async () => {
    const egress = await resolveConnectionEgress(
      makeService({
        accounts: [{ id: "acct-1", displayName: "我的 Qoder 账号" }],
        binding: {
          bindings: {
            "acct-1": { id: "pool-aws2-syd", name: "AWS2 悉尼" },
          },
        },
      }),
      "other:qoder",
      "acct-1",
    );
    expect(egress).toEqual({
      accountDisplayName: "我的 Qoder 账号",
      proxyPoolId: "pool-aws2-syd",
      proxyDisplayName: "AWS2 悉尼",
    });
  });

  it("falls back to the provider-level egress for accountless providers", async () => {
    const egress = await resolveConnectionEgress(
      makeService({
        binding: {
          bindings: {},
          provider: { pools: [{ id: "pool-hk", name: "香港 BGP" }] },
        },
      }),
      "free:kilo-free",
      undefined,
    );
    expect(egress).toEqual({ proxyPoolId: "pool-hk", proxyDisplayName: "香港 BGP" });
  });

  it("does not report a candidate snapshot for multi-pool rotation", async () => {
    const egress = await resolveConnectionEgress(
      makeService({
        binding: {
          bindings: {},
          provider: {
            strategy: "round-robin",
            pools: [
              { id: "pool-aws2-syd", name: "AWS2 悉尼" },
              { id: "pool-hk", name: "香港 BGP" },
              { id: "pool-sg", name: "新加坡" },
            ],
          },
        },
      }),
      "free:opencode-free",
      undefined,
    );
    // 实际出口每个请求在 CLI 侧轮换：写死第一条会永远显示同一个池，
    // 写「轮询 3 个池」也不是节点名。真实命中的节点由 adapter 回报，
    // host 在这里只能保持沉默。「使用详情」据此回落到「跟随全局」而不是编造出口。
    expect(egress).toEqual({});
  });

  it("pins the only pool when rotation has a single candidate", async () => {
    const egress = await resolveConnectionEgress(
      makeService({
        binding: {
          bindings: {},
          provider: {
            strategy: "round-robin",
            pools: [{ id: "pool-aws2-syd", name: "AWS2 悉尼" }],
          },
        },
      }),
      "free:opencode-free",
      undefined,
    );
    expect(egress).toEqual({ proxyPoolId: "pool-aws2-syd", proxyDisplayName: "AWS2 悉尼" });
  });

  it("returns nothing when no binding exists (follows global proxy)", async () => {
    const egress = await resolveConnectionEgress(
      makeService({ binding: undefined }),
      "free:opencode-free",
      undefined,
    );
    expect(egress).toEqual({});
  });
});

// 执行真实 Host 装配函数，fake 依赖不创建窗口、账号存储或网络请求。
function createRequestResolver(
  credentials: Record<string, unknown> | undefined,
  poolService?: unknown,
) {
  const source = ts.createSourceFile(
    "host.ts",
    readFileSync(new URL("../src/zcode-agent/zcodeAgentService.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  let declaration: ts.FunctionDeclaration | undefined;
  function find(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "resolveAccountRequestAuth")
      declaration = node;
    ts.forEachChild(node, find);
  }
  find(source);
  if (!declaration) throw new Error("Host request auth resolver missing");
  const javascript = ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  return new Function(
    "resolveAccountRequestCredentials",
    "options",
    `${javascript}; return resolveAccountRequestAuth;`,
  )(async () => credentials, { resolveProxyPoolService: () => poolService }) as (request: {
    providerId: string;
    accountAccess?: unknown;
  }) => Promise<Record<string, unknown> | undefined>;
}

describe("per-attempt private proxy snapshot", () => {
  const pool = {
    id: "pool-test",
    name: "Test Proxy",
    proxyUrl: "http://user:password@127.0.0.1:8888",
    isActive: true,
    type: "http",
  };
  const binding = { bindings: {}, provider: { strategy: "none", pools: [pool] } };

  it("transmits current binding and explicit clearing through response validation", async () => {
    let current: unknown = binding;
    const resolve = createRequestResolver(undefined, {
      getProviderProxyBinding: async () => current,
    });
    const first = await resolve({ providerId: "free:kilo-free" });
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.parse({
      headersApplied: true,
      requestAuth: first,
    });
    expect(parsed.headersApplied && parsed.requestAuth.proxyBinding).toEqual(binding);
    current = undefined;
    expect(await resolve({ providerId: "free:kilo-free" })).toEqual({ proxyBinding: null });
  });

  it("preserves identity and uses a fresh binding for an account request", async () => {
    const resolve = createRequestResolver(
      { apiKey: "fake-key", connectionId: "zai:B", accountDisplayName: "B" },
      { getProviderProxyBinding: async () => binding },
    );
    expect(await resolve({ providerId: "account:zai-start-plan", accountAccess: {} })).toEqual({
      apiKey: "fake-key",
      connectionId: "zai:B",
      accountDisplayName: "B",
      proxyBinding: binding,
    });
  });

  it("does not convert missing account credentials into proxy-only success", async () => {
    const resolve = createRequestResolver(undefined, {
      getProviderProxyBinding: async () => binding,
    });
    expect(
      await resolve({ providerId: "account:zai-start-plan", accountAccess: {} }),
    ).toBeUndefined();
  });

  it("keeps legacy snapshot semantics without a pool service and fails closed on lookup errors", async () => {
    expect(await createRequestResolver(undefined)({ providerId: "custom-provider" })).toEqual({});
    const resolve = createRequestResolver(
      {},
      {
        getProviderProxyBinding: async () => {
          throw new Error("lookup failed");
        },
      },
    );
    await expect(resolve({ providerId: "free:kilo-free" })).rejects.toThrow("lookup failed");
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.parse({
      headersApplied: true,
      requestAuth: {},
    });
    expect(parsed.headersApplied && parsed.requestAuth.proxyBinding).toBeUndefined();
  });
});
