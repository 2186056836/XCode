import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { zcodeProviderRuntimeHeadersResponseSchema } from "@zcode/shared";
import { resolveConnectionEgress } from "../src/zcode-agent/modelRequestEgress.js";
import {
  buildApiKeyRotationCandidates,
  createAccountRotationService,
  normalizeApiKeyRotationSettings,
} from "../src/model-provider/accountRotation.js";

/**
 * XCode fork：「使用详情」的账号列靠 host 在每次模型请求前选号，并把选中 Key 的
 * connectionId（池条目 id）与显示名随鉴权材料下发。这里跑真实的 Host 装配函数
 * （从 zcodeAgentService.ts 取出转译）+ 真实轮询服务 + 真实出口解析，只把代理池服务换成假的。
 */
function loadHostFunction(name: string): string {
  const source = ts.createSourceFile(
    "host.ts",
    readFileSync(new URL("../src/zcode-agent/zcodeAgentService.ts", import.meta.url), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  let declaration: ts.FunctionDeclaration | undefined;
  function find(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) declaration = node;
    ts.forEachChild(node, find);
  }
  find(source);
  if (!declaration) throw new Error(`Host function ${name} missing`);
  return ts.transpileModule(declaration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
}

type ResolveRequestAuth = (request: {
  providerId: string;
  modelSelection: { modelId: string };
}) => Promise<Record<string, unknown> | undefined>;

function createRequestResolver(rotation: unknown, poolService: unknown): ResolveRequestAuth {
  const javascript = ["resolveAccountRequestCredentials", "resolveAccountRequestAuth"]
    .map(loadHostFunction)
    .join("\n");
  return new Function(
    "accountRotationService",
    "resolveConnectionEgress",
    "options",
    `${javascript}; return resolveAccountRequestAuth;`,
  )(rotation, resolveConnectionEgress, { resolveProxyPoolService: () => poolService });
}

/** agent 侧读的就是协议校验后的这份材料。 */
function parseRequestAuth(material: Record<string, unknown> | undefined) {
  const parsed = zcodeProviderRuntimeHeadersResponseSchema.parse({
    headersApplied: true,
    requestAuth: material,
  });
  return parsed.headersApplied ? parsed.requestAuth : undefined;
}

function memoryStore() {
  const map = new Map<string, string>();
  return {
    load: async (key: string) => map.get(key) ?? null,
    save: async (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

const PROVIDER_ID = "new-provider-3";
const POOL = {
  id: "pool-hk-206",
  name: "HK-206 香港",
  proxyUrl: "http://127.0.0.1:8080",
  isActive: true,
  type: "http",
};

/** 两把 Key 的池；每次换一把，两次请求能覆盖两把。poolService 传 undefined = 宿主没有代理池服务。 */
function createPoolResolver(poolService: unknown, apiKey?: string): ResolveRequestAuth {
  const access = {
    type: "api-key" as const,
    ...(apiKey ? { apiKey } : {}),
    apiKeys: [
      { id: "pool-1", label: "1", key: "sk-a" },
      { id: "pool-2", label: "2", key: "sk-b" },
    ],
    keyRotation: { strategy: "round-robin" as const, stickyLimit: 1 },
  };
  const candidates = buildApiKeyRotationCandidates(access)!;
  const service = createAccountRotationService({
    source: {
      listCandidates: async () => ({
        requestProfile: "api-key",
        candidates,
        settings: normalizeApiKeyRotationSettings(access.keyRotation),
      }),
    },
    store: memoryStore(),
  });
  return createRequestResolver(service, poolService);
}

/** 第二把 Key 单独绑了代理池；账号显示名走视图（与 node.ts 的 listProviderAccounts 同一规则）。 */
function createPoolService(candidates: ReturnType<typeof buildApiKeyRotationCandidates>) {
  return {
    getProviderBinding: async () => ({
      accounts: (candidates ?? []).map((candidate) => ({
        id: candidate.id,
        displayName: candidate.displayName ?? "API Key",
      })),
    }),
    getProviderProxyBinding: async () => ({ bindings: { "pool-2": POOL } }),
  };
}

const request = () => ({ providerId: PROVIDER_ID, modelSelection: { modelId: "glm-test" } });

describe("key pool request identity for usage details", () => {
  it("hands the selected key, its label and that key's egress to every request", async () => {
    const resolve = createPoolResolver(
      createPoolService(
        buildApiKeyRotationCandidates({
          apiKeys: [
            { id: "pool-1", label: "1", key: "sk-a" },
            { id: "pool-2", label: "2", key: "sk-b" },
          ],
        }),
      ),
    );
    const first = parseRequestAuth(await resolve(request()));
    const second = parseRequestAuth(await resolve(request()));

    expect([first?.connectionId, second?.connectionId]).toEqual(["pool-1", "pool-2"]);
    expect([first?.accountDisplayName, second?.accountDisplayName]).toEqual(["1", "2"]);
    // 第一把没绑出口 = 跟随全局；第二把走自己绑的池。
    expect(first).not.toHaveProperty("proxyPoolId");
    expect(second).toMatchObject({ proxyPoolId: POOL.id, proxyDisplayName: POOL.name });
    // 出口绑定表随材料下发，agent 按 connectionId === "pool-2" 命中这条出口。
    expect(second?.proxyBinding).toEqual({ bindings: { "pool-2": POOL } });
  });

  it("reports the default key outside the pool by name without a proxy pool service", async () => {
    // 没有代理池服务时显示名只能来自选号结果本身，不能露出内部 id（api-key）。
    const parsed = parseRequestAuth(await createPoolResolver(undefined, "sk-field")(request()));

    expect(parsed).toMatchObject({ connectionId: "api-key", accountDisplayName: "API Key" });
  });

  it("sends no account when the provider has no pool", async () => {
    const service = createAccountRotationService({
      // 与 node.ts 一致：池里没有可用 Key 的供应商不支持轮询。
      source: { listCandidates: async () => undefined },
      store: memoryStore(),
    });
    const parsed = parseRequestAuth(await createRequestResolver(service, undefined)(request()));

    expect(parsed).not.toHaveProperty("connectionId");
    expect(parsed).not.toHaveProperty("accountDisplayName");
  });
});
