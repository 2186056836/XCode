import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import {
  AccountRequestCredentialUnavailableError,
  createAccountProviderRequestAuthService,
  loadAccountRequestOAuthMaterial,
  type AccountRequestAuthInput,
} from "../src/model-provider/accountProviderRequestAuthService.js";
import { createAccountProviderCredentialService } from "../src/model-provider/accountProviderCredentialService.js";
import { resolveAccountTeamPlanRuntimeMaterial } from "../src/model-provider/accountProviderTeamPlanRequestKey.js";
import type { OAuthAccountMaterial } from "../src/oauth/repo/oauthCredentialRepo.js";
import {
  apiKeyPoolFailurePolicy,
  buildApiKeyRotationCandidates,
  createAccountRotationService,
  DEFAULT_ACCOUNT_ROTATION_SETTINGS,
  normalizeAccountRotationSettings,
  normalizeApiKeyRotationSettings,
  type AccountRotationCandidate,
  type AccountRotationProfile,
  type AccountRotationSettings,
} from "../src/model-provider/accountRotation.js";

function makeStore() {
  const map = new Map<string, string>();
  return {
    load: async (key: string) => map.get(key) ?? null,
    save: async (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function makeSource(
  profile: AccountRotationProfile,
  candidates: AccountRotationCandidate[],
): Parameters<typeof createAccountRotationService>[0]["source"] {
  return {
    listCandidates: async () => ({ requestProfile: profile, candidates }),
  };
}

const CANDIDATES: AccountRotationCandidate[] = [
  { id: "conn-a", accessToken: "token-a", active: true },
  { id: "conn-b", accessToken: "token-b", active: false },
];

describe("normalizeAccountRotationSettings", () => {
  it("缺省时业务码为空集合，状态码回落默认 [429]", () => {
    const settings = normalizeAccountRotationSettings(null);
    expect(settings).toEqual({
      strategy: "fill-first",
      stickyLimit: 3,
      failoverOnError: false,
      failoverStatusCodes: [429],
      failoverProviderCodes: [],
    });
  });

  it("业务码去重并丢弃未知码，未知输入不影响既有字段", () => {
    const settings = normalizeAccountRotationSettings({
      failoverOnError: true,
      failoverStatusCodes: [429, 429],
      failoverProviderCodes: ["1005", "9999", "1005", 42],
    });
    expect(settings.failoverOnError).toBe(true);
    expect(settings.failoverStatusCodes).toEqual([429]);
    expect(settings.failoverProviderCodes).toEqual(["1005"]);
  });

  it("显式空业务码集合保持为空（允许只按状态码换号）", () => {
    const settings = normalizeAccountRotationSettings({ failoverProviderCodes: [] });
    expect(settings.failoverProviderCodes).toEqual([]);
    expect(settings.failoverStatusCodes).toEqual([
      ...DEFAULT_ACCOUNT_ROTATION_SETTINGS.failoverStatusCodes,
    ]);
  });
});

describe("createAccountRotationService.select failover 策略下发", () => {
  it("家族画像（zai）不下发状态码触发，只下发业务码", async () => {
    const service = createAccountRotationService({
      source: makeSource("zai", CANDIDATES),
      store: makeStore(),
    });
    await service.saveSettings("account:zai-start-plan", {
      strategy: "fill-first",
      stickyLimit: 3,
      failoverOnError: true,
      failoverStatusCodes: [429],
      failoverProviderCodes: ["1005"],
    });
    const selection = await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
    });
    expect(selection?.failover).toEqual({
      enabled: true,
      statusCodes: [],
      providerCodes: ["1005"],
    });
    // fill-first 选中激活账号：active 标记为真，不触发跟随切换。
    expect(selection?.active).toBe(true);
  });

  it("失败换号重选到非激活账号时 active 为 false（跟随切换的依据）", async () => {
    const service = createAccountRotationService({
      source: makeSource("zai", CANDIDATES),
      store: makeStore(),
    });
    await service.saveSettings("account:zai-start-plan", {
      strategy: "fill-first",
      stickyLimit: 3,
      failoverOnError: true,
      failoverStatusCodes: [429],
      failoverProviderCodes: ["1005"],
    });
    await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
      lastFailure: { connectionId: "conn-a", providerErrorCode: "1005" },
    });
    const next = await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
    });
    expect(next?.connectionId).toBe("conn-b");
    expect(next?.active).toBe(false);
  });

  it("api-key 画像（qoder）继续下发状态码白名单", async () => {
    const service = createAccountRotationService({
      source: makeSource("qoder", CANDIDATES),
      store: makeStore(),
    });
    await service.saveSettings("other:qoder", {
      strategy: "fill-first",
      stickyLimit: 3,
      failoverOnError: true,
      failoverStatusCodes: [429, 401],
      failoverProviderCodes: [],
    });
    const selection = await service.select({
      providerId: "other:qoder",
      modelId: "claude-x",
    });
    expect(selection?.failover).toEqual({
      enabled: true,
      statusCodes: [401, 429],
      providerCodes: [],
    });
  });
});

describe("createAccountRotationService.select 失败冷却锁", () => {
  const settings: AccountRotationSettings = {
    strategy: "fill-first",
    stickyLimit: 3,
    failoverOnError: true,
    failoverStatusCodes: [429],
    failoverProviderCodes: ["1005"],
  };

  it("额度耗尽（业务码 1005）写 10 分钟模型锁，下次选择跳过该账号", async () => {
    const service = createAccountRotationService({
      source: makeSource("zai", CANDIDATES),
      store: makeStore(),
    });
    await service.saveSettings("account:zai-start-plan", settings);
    await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
      lastFailure: { connectionId: "conn-a", providerErrorCode: "1005" },
    });
    const next = await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
    });
    expect(next?.connectionId).toBe("conn-b");
  });

  it("非额度业务码（如并发 3008）不写锁", async () => {
    const service = createAccountRotationService({
      source: makeSource("zai", CANDIDATES),
      store: makeStore(),
    });
    await service.saveSettings("account:zai-start-plan", settings);
    await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
      lastFailure: { connectionId: "conn-a", providerErrorCode: "3008" },
    });
    const next = await service.select({
      providerId: "account:zai-start-plan",
      modelId: "GLM-5.3",
    });
    expect(next?.connectionId).toBe("conn-a");
  });
});

// 只执行 node.ts 的生产鉴权装配片段；所有 IO 都注入假数据，不启动 Host 或访问真实配置。
const hostSource = ts.createSourceFile(
  "node.ts",
  readFileSync(new URL("../src/node.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
function hostAuthExpression(name: string): string {
  let result: string | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(hostSource) === name)
      result = node.initializer?.getText(hostSource);
    if (
      name === "options" &&
      ts.isCallExpression(node) &&
      node.expression.getText(hostSource) === "createAccountProviderRequestAuthService"
    )
      result = node.arguments[0]?.getText(hostSource);
    ts.forEachChild(node, visit);
  };
  visit(hostSource);
  if (!result) throw new Error(`Missing host auth wiring: ${name}`);
  return result;
}
const hostAuthAssembly = ts.transpileModule(
  `
  const loadRequestOAuthAccountMaterial = ${hostAuthExpression("loadRequestOAuthAccountMaterial")};
  const loadOAuthFamilyTokenSet = ${hostAuthExpression("loadOAuthFamilyTokenSet")};
  const resolveProviderMaterial = ${hostAuthExpression("resolveProviderMaterial")};
  const accountProviderCredentialService = ${hostAuthExpression("accountProviderCredentialService")};
  (${hostAuthExpression("options")});
`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } },
).outputText;

type Plan = "start-plan" | "individual-coding-plan" | "team-coding-plan";
function authFixture(family: "zai" | "bigmodel", plan: Plan) {
  const accounts = new Map(
    ["A", "B"].map((id) => [
      id,
      {
        tokens: { accessToken: `oauth-${id}`, zcodeJwtToken: `jwt-${id}` },
        profile: { id, username: id, displayName: `Account ${id}` },
      },
    ]),
  );
  let active = "A";
  const activeMaterial = async (): Promise<OAuthAccountMaterial> => ({
    family,
    loginProvider: family,
    accountIdentity: active,
    zcodeUserId: active,
    accessToken: `oauth-${active}`,
    zcodeJwtToken: `jwt-${active}`,
    sessionRevision: active,
  });
  const repo = {
    loadFamilyMaterial: vi.fn(activeMaterial),
    loadTokenSetForAccount: vi.fn(
      async (ref: string) => accounts.get(ref.slice(family.length + 1))?.tokens ?? null,
    ),
    loadUserProfileForAccount: vi.fn(
      async (ref: string) => accounts.get(ref.slice(family.length + 1))?.profile ?? null,
    ),
  };
  const pat = (id: string) => ({
    token: `pat-${id}`,
    apiKeyId: `key-${id}`,
    organizationId: "org",
    projectId: "project",
  });
  const resolveProviderMaterial = vi.fn(
    async (_provider: string, token: string, identity: string) => {
      expect(token).toBe(`oauth-${identity}`);
      return pat(identity);
    },
  );
  const projectTokenClient = {
    resolve: vi.fn(async (input: { loginToken: string; accountId: string }) => {
      expect(input.loginToken).toBe(`oauth-${input.accountId}`);
      return pat(input.accountId);
    }),
    clear: vi.fn(),
  };
  const resolveAccess = vi.fn(
    async (input: {
      accountIdentity?: string;
      loadAccountIdentity: (family: string) => Promise<string | null>;
    }) =>
      (input.accountIdentity ?? (await input.loadAccountIdentity(family)))
        ? {
            type: "zhipu-account",
            family,
            planKind: plan,
            ...(plan === "team-coding-plan"
              ? { organizationId: "org", projectId: "project", productId: "product" }
              : {}),
          }
        : null,
  );
  const buildHeaders = vi.fn(({ accountRef }: { accountRef: string }) => ({
    "X-Device-Mid": `mid-${accountRef}`,
  }));
  const ensureMid = vi.fn();
  const wiredOptions = runInNewContext(hostAuthAssembly, {
    ZAI_PROVIDER_ID: "zai",
    BIGMODEL_PROVIDER_ID: "bigmodel",
    oauthCredentialRepo: repo,
    loadAccountRequestOAuthMaterial,
    loadOAuthAccountMaterial: repo.loadFamilyMaterial,
    loadStartPlanMaterial: activeMaterial,
    loadAccountIdentity: async () => active,
    accountProviderApiKeyResolver: { resolveProviderMaterial },
    createAccountProviderCredentialService,
    resolveCurrentAccountAccess: resolveAccess,
    readAccountProviderSettings: async () => ({ providerFamilyDomain: family, selections: {} }),
    resolveAccountTeamPlanRuntimeMaterial,
    projectTokenClient,
    apiClient: {},
    ensureDeviceMidForAccountSync: ensureMid,
    buildZCodeSourceHeaders: buildHeaders,
  }) as Parameters<typeof createAccountProviderRequestAuthService>[0];
  return {
    accounts,
    repo,
    resolveProviderMaterial,
    projectTokenClient,
    resolveAccess,
    buildHeaders,
    ensureMid,
    service: createAccountProviderRequestAuthService(wiredOptions),
    switchActive: (identity: string) => {
      active = identity;
    },
    input: {
      providerId: `account:${family}-${plan}`,
      reason: "usage",
      accountAccess: { type: "zhipu-account", accountType: family, mode: plan },
    } as AccountRequestAuthInput,
  };
}

describe("账号轮询的 Host 凭据装配", () => {
  for (const family of ["zai", "bigmodel"] as const) {
    for (const plan of ["start-plan", "individual-coding-plan", "team-coding-plan"] as const) {
      it(`${family}/${plan}: A 激活、显式 B 只使用 B 的凭据、身份、设备与连接`, async () => {
        const f = authFixture(family, plan);
        const material = await f.service.resolveCurrent({ ...f.input, accountRef: `${family}:B` });
        expect(material).toMatchObject({
          apiKey: plan === "start-plan" ? "jwt-B" : "pat-B",
          connectionId: `${family}:B`,
          accountDisplayName: "Account B",
          headers: { "X-Device-Mid": `mid-${family}:B` },
        });
        expect(f.resolveAccess).toHaveBeenCalledWith(
          expect.objectContaining({ accountIdentity: "B" }),
        );
        expect(f.repo.loadFamilyMaterial).not.toHaveBeenCalled();
        expect(f.repo.loadTokenSetForAccount).toHaveBeenCalledWith(`${family}:B`);
        expect(f.repo.loadUserProfileForAccount).toHaveBeenCalledWith(`${family}:B`);
        expect(f.ensureMid).toHaveBeenCalledWith(`${family}:B`);
      });
      it(`${family}/${plan}: B 缺失时拒绝，不能回落激活 A`, async () => {
        const f = authFixture(family, plan);
        f.accounts.delete("B");
        await expect(
          f.service.resolveCurrent({ ...f.input, accountRef: `${family}:B` }),
        ).rejects.toBeInstanceOf(AccountRequestCredentialUnavailableError);
        expect(f.repo.loadFamilyMaterial).not.toHaveBeenCalled();
        expect(f.resolveProviderMaterial).not.toHaveBeenCalled();
        expect(f.projectTokenClient.resolve).not.toHaveBeenCalled();
      });
      it(`${family}/${plan}: 未选号保持激活 A 可用并返回 A 出口身份`, async () => {
        const f = authFixture(family, plan);
        const material = await f.service.resolveCurrent(f.input);
        expect(material).toMatchObject({
          apiKey: plan === "start-plan" ? "jwt-A" : "pat-A",
          connectionId: `${family}:A`,
          accountDisplayName: "Account A",
          headers: { "X-Device-Mid": `mid-${family}:A` },
        });
      });
    }
  }

  it.each(["missing-token", "missing-profile", "wrong-profile", "missing-jwt"])(
    "Start: B 的 %s 不能借用 A",
    async (missing) => {
      const f = authFixture("zai", "start-plan");
      if (missing === "missing-token") f.repo.loadTokenSetForAccount.mockResolvedValue(null);
      if (missing === "missing-profile") f.repo.loadUserProfileForAccount.mockResolvedValue(null);
      if (missing === "wrong-profile") f.accounts.get("B")!.profile.id = "A";
      if (missing === "missing-jwt") f.accounts.get("B")!.tokens.zcodeJwtToken = "";
      await expect(
        f.service.resolveCurrent({ ...f.input, accountRef: "zai:B" }),
      ).rejects.toBeInstanceOf(AccountRequestCredentialUnavailableError);
      expect(f.repo.loadFamilyMaterial).not.toHaveBeenCalled();
    },
  );

  it.each(["individual-coding-plan", "team-coding-plan"] as const)(
    "%s: 401 指纹与账号身份分别传递",
    async (plan) => {
      const f = authFixture("zai", plan);
      const scoped = { ...f.input, reason: "off-peak" as const, accountRef: "zai:B" };
      const first = await f.service.resolveCurrent(scoped);
      await f.service.resolveCurrent({
        ...scoped,
        expectedAccountScope: first.accountScope,
        rejectedProjectTokenFingerprint: "rejected-B",
      });
      if (plan === "individual-coding-plan") {
        expect(f.resolveProviderMaterial).toHaveBeenLastCalledWith(
          "zai",
          "oauth-B",
          "B",
          "rejected-B",
        );
      } else {
        expect(f.projectTokenClient.resolve).toHaveBeenLastCalledWith(
          expect.objectContaining({
            loginToken: "oauth-B",
            accountId: "B",
            rejectedProjectTokenFingerprint: "rejected-B",
          }),
        );
      }
    },
  );

  it.each(["", " ", "B", "zai:", "bigmodel:B"])(
    "无效显式引用 %j 不触发激活回退",
    async (accountRef) => {
      const f = authFixture("zai", "individual-coding-plan");
      await expect(f.service.resolveCurrent({ ...f.input, accountRef })).rejects.toBeInstanceOf(
        AccountRequestCredentialUnavailableError,
      );
      expect(f.repo.loadFamilyMaterial).not.toHaveBeenCalled();
    },
  );

  it("usage 换证前激活账号改变时拒绝把 B PAT 标为 A 的出口", async () => {
    const f = authFixture("zai", "individual-coding-plan");
    f.buildHeaders.mockImplementationOnce(({ accountRef }) => {
      f.switchActive("B");
      return { "X-Device-Mid": `mid-${accountRef}` };
    });
    await expect(f.service.resolveCurrent(f.input)).rejects.toThrow(
      "project_token_scope_invalidated",
    );
  });

  it("未轮询选号时 Agent 出口仍使用材料中的激活连接 A", async () => {
    const source = ts.createSourceFile(
      "zcodeAgentService.ts",
      readFileSync(new URL("../src/zcode-agent/zcodeAgentService.ts", import.meta.url), "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    let branch: string | undefined;
    const visit = (node: ts.Node) => {
      if (
        ts.isIfStatement(node) &&
        node.expression.getText(source) === "request.accountAccess" &&
        node.thenStatement.getText(source).includes("resolveConnectionEgress")
      )
        branch = node.getText(source);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(branch).toBeDefined();
    const proxyService = {};
    const egress = vi.fn(async () => ({ proxyPoolId: "pool-A" }));
    const resolve = runInNewContext(`(async (request) => { ${branch} })`, {
      accountRequestAuthService: {
        resolveCurrent: async () => ({ apiKey: "jwt-A", connectionId: "zai:A" }),
      },
      resolveRotatedAccountRef: async () => undefined,
      options: { resolveProxyPoolService: () => proxyService },
      resolveConnectionEgress: egress,
    }) as (request: unknown) => Promise<unknown>;
    expect(
      await resolve({
        providerId: "account:zai-start-plan",
        modelSelection: { modelId: "model" },
        accountAccess: {},
      }),
    ).toMatchObject({ connectionId: "zai:A", proxyPoolId: "pool-A" });
    expect(egress).toHaveBeenCalledWith(proxyService, "account:zai-start-plan", "zai:A");
  });

  it("B 请求期间切换激活账号仍保持 B 的 scope", async () => {
    const f = authFixture("zai", "individual-coding-plan");
    const scoped = { ...f.input, reason: "off-peak" as const, accountRef: "zai:B" };
    const first = await f.service.resolveCurrent(scoped);
    f.switchActive("C");
    const second = await f.service.resolveCurrent({
      ...scoped,
      expectedAccountScope: first.accountScope,
    });
    expect(second.accountScope).toBe(first.accountScope);
    expect(second.apiKey).toBe("pat-B");
  });
});

describe("api-key pool rotation", () => {
  it("defaults to round-robin with 429/401/402/403 failover", () => {
    expect(normalizeApiKeyRotationSettings(null)).toEqual({
      strategy: "round-robin",
      stickyLimit: 1,
      failoverOnError: true,
      failoverStatusCodes: [429, 401, 402, 403],
      failoverProviderCodes: [],
    });
  });

  it("uses the overlay settings instead of the standalone rotation store", async () => {
    const written: string[] = [];
    const data = new Map<string, string>();
    const service = createAccountRotationService({
      source: {
        listCandidates: async () => ({
          requestProfile: "api-key",
          candidates: [
            { id: "key-a", accessToken: "sk-a", active: true },
            { id: "key-b", accessToken: "sk-b", active: false },
          ],
          settings: {
            strategy: "round-robin",
            stickyLimit: 1,
            failoverOnError: true,
            failoverStatusCodes: [429, 401],
            failoverProviderCodes: [],
          },
        }),
      },
      store: {
        load: async (key) => data.get(key) ?? null,
        save: async (key, value) => {
          written.push(key);
          data.set(key, value);
        },
      },
    });
    const first = await service.select({ providerId: "custom", modelId: "model" });
    const second = await service.select({ providerId: "custom", modelId: "model" });
    expect(first?.connectionId).toBe("key-a");
    expect(second?.connectionId).toBe("key-b");
    // Key 池的换号规则是固定的（对齐 9router）：策略与粘性次数仍取 overlay 里的设置，
    // 状态码不再读调用方传入的白名单。
    expect(first?.failover).toEqual({
      enabled: true,
      statusCodes: [429, 401, 402, 403, 404],
      providerCodes: [],
      transient: true,
    });
    // 独立设置文件没有被写入：Key 池策略只随 provider overlay，轮询状态仍落盘。
    expect(written.some((key) => key.includes("settings"))).toBe(false);
    expect(written.some((key) => key.includes("state"))).toBe(true);
  });

  it("keeps failover on with the full status list whatever the overlay stored", () => {
    // 失败换 Key 不在界面渲染、不可关闭：早期界面存下的「已关闭 / 只勾 429」不再生效。
    expect(
      normalizeApiKeyRotationSettings({
        strategy: "fill-first",
        stickyLimit: 4,
        failoverOnError: false,
        failoverStatusCodes: [429],
      }),
    ).toEqual({
      strategy: "fill-first",
      stickyLimit: 4,
      failoverOnError: true,
      failoverStatusCodes: [429, 401, 402, 403],
      failoverProviderCodes: [],
    });
  });

  it("adds the API key field as the default candidate when it is not in the pool", () => {
    expect(
      buildApiKeyRotationCandidates({
        apiKey: " sk-field ",
        apiKeys: [
          { id: "pool-1", label: " main ", key: "sk-a" },
          { id: "pool-2", label: "", key: "  " },
          { id: "pool-3", key: "sk-b" },
        ],
      }),
    ).toEqual([
      // 「API Key」栏那把不在池里：没有备注栏，显示名固定，账号列表与「使用详情」都靠它。
      { id: "api-key", displayName: "API Key", accessToken: "sk-field", active: true },
      { id: "pool-1", displayName: "main", accessToken: "sk-a", active: false },
      { id: "pool-3", displayName: "Key 2", accessToken: "sk-b", active: false },
    ]);
  });

  it("does not duplicate a default key that is already in the pool", () => {
    expect(
      buildApiKeyRotationCandidates({
        apiKey: "sk-b",
        apiKeys: [
          { id: "pool-1", key: "sk-a" },
          { id: "pool-2", key: " sk-b " },
        ],
      }),
    ).toEqual([
      { id: "pool-1", displayName: "Key 1", accessToken: "sk-a", active: false },
      { id: "pool-2", displayName: "Key 2", accessToken: "sk-b", active: true },
    ]);
  });

  it("treats the first pool key as default when the API key field is empty", () => {
    expect(
      buildApiKeyRotationCandidates({
        apiKey: "  ",
        apiKeys: [
          { id: "pool-1", key: "sk-a" },
          { id: "pool-2", key: "sk-b" },
        ],
      }),
    ).toEqual([
      { id: "pool-1", displayName: "Key 1", accessToken: "sk-a", active: true },
      { id: "pool-2", displayName: "Key 2", accessToken: "sk-b", active: false },
    ]);
  });

  it("leaves the provider on single-key behaviour when the pool has no usable key", () => {
    // 只填了「API Key」栏、池是空的或全是空行：不走轮询，与单 Key 完全一致。
    expect(buildApiKeyRotationCandidates({ apiKey: "sk-field", apiKeys: [] })).toBeUndefined();
    expect(
      buildApiKeyRotationCandidates({ apiKey: "sk-field", apiKeys: [{ id: "pool-1", key: " " }] }),
    ).toBeUndefined();
    expect(buildApiKeyRotationCandidates({ apiKey: "sk-field" })).toBeUndefined();
  });

  it("avoids an id clash between the API key field candidate and a pool entry", () => {
    const candidates = buildApiKeyRotationCandidates({
      apiKey: "sk-field",
      apiKeys: [
        { id: "api-key", key: "sk-a" },
        { id: "api-key-2", key: "sk-b" },
      ],
    });
    expect(candidates?.map((candidate) => candidate.id)).toEqual(["api-key-3", "api-key", "api-key-2"]);
  });

  it("rotates the API key field together with the pool and fails over", async () => {
    const access = {
      type: "api-key" as const,
      apiKey: "sk-field",
      apiKeys: [
        { id: "pool-1", key: "sk-a" },
        { id: "pool-2", key: "sk-b" },
      ],
      keyRotation: { strategy: "fill-first" as const, failoverOnError: false },
    };
    const service = createAccountRotationService({
      source: {
        listCandidates: async () => ({
          requestProfile: "api-key",
          candidates: buildApiKeyRotationCandidates(access)!,
          settings: normalizeApiKeyRotationSettings(access.keyRotation),
        }),
      },
      // 锁（失败后按模型冷却）落在 store 里，必须带状态，否则第三次选择看不到 401 的锁。
      store: makeStore(),
    });
    // fill-first：默认（API Key 栏）排首位；它失败被排除后轮到池内下一把。
    const first = await service.select({ providerId: "custom", modelId: "model" });
    const second = await service.select({
      providerId: "custom",
      modelId: "model",
      excludedConnectionIds: ["api-key"],
      lastFailure: { statusCode: 401, connectionId: "api-key" },
    });
    expect([first?.connectionId, second?.connectionId]).toEqual(["api-key", "pool-1"]);
    expect([first?.accessToken, second?.accessToken]).toEqual(["sk-field", "sk-a"]);
    // 选号结果带显示名（=「使用详情」账号列）：默认 Key 与池内 Key 都不能露出内部 id。
    expect([first?.displayName, second?.displayName]).toEqual(["API Key", "Key 1"]);
    // 401 冷却 2 分钟：没排除也跳过默认 Key。
    const third = await service.select({ providerId: "custom", modelId: "model" });
    expect(third?.connectionId).toBe("pool-1");
    expect(first?.failover).toEqual({
      enabled: true,
      statusCodes: [429, 401, 402, 403, 404],
      providerCodes: [],
      transient: true,
    });
  });

  it("cools a failed key down by the 9router rules", () => {
    const at = Date.parse("2026-12-12T00:00:00.000Z");
    const policy = apiKeyPoolFailurePolicy;
    // 429：指数退避 2s、4s、8s …，档位随连续失败递增。
    expect(policy({ statusCode: 429 }, undefined, at)).toEqual({ ttl: 2_000, backoffLevel: 1 });
    expect(policy({ statusCode: 429 }, { backoffLevel: 1, lastFailureAt: new Date(at).toISOString() }, at + 1_000)).toEqual({
      ttl: 4_000,
      backoffLevel: 2,
    });
    expect(
      policy(
        { statusCode: 429 },
        { backoffLevel: 9, lastFailureAt: new Date(at).toISOString() },
        at + 1_000,
      ),
    ).toEqual({ ttl: 5 * 60_000, backoffLevel: 10 });
    // 上一次失败早于最长冷却：视为中间成功过，档位从头计。
    expect(
      policy(
        { statusCode: 429 },
        { backoffLevel: 6, lastFailureAt: new Date(at).toISOString() },
        at + 5 * 60_000,
      ),
    ).toEqual({ ttl: 2_000, backoffLevel: 1 });
    // 凭据 / 权限 / 资源问题：2 分钟；5xx 与网络类瞬时故障：30 秒；其余 4xx 不冷却。
    for (const statusCode of [401, 402, 403, 404]) {
      expect(policy({ statusCode }, undefined, at)).toEqual({ ttl: 120_000 });
    }
    expect(policy({ statusCode: 503 }, undefined, at)).toEqual({ ttl: 30_000 });
    expect(policy({}, undefined, at)).toEqual({ ttl: 30_000 });
    expect(policy({ statusCode: 400 }, undefined, at)).toEqual({});
    expect(policy({ statusCode: 422 }, undefined, at)).toEqual({});
  });

  it("locks a key only for failures that are the key's own", async () => {
    let now = Date.parse("2026-12-12T00:00:00.000Z");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const service = createAccountRotationService({
        source: {
          listCandidates: async () => ({
            requestProfile: "api-key",
            candidates: [
              { id: "pool-1", accessToken: "sk-a", active: true },
              { id: "pool-2", accessToken: "sk-b", active: false },
            ],
            settings: { ...DEFAULT_ACCOUNT_ROTATION_SETTINGS, strategy: "fill-first" },
          }),
        },
        store: makeStore(),
      });
      const pick = (statusCode?: number) =>
        service.select({
          providerId: "custom",
          modelId: "model",
          lastFailure: { statusCode, connectionId: "pool-1" },
        });
      // 400 是请求自身的问题：pool-1 不被锁，仍然排第一。
      expect((await pick(400))?.connectionId).toBe("pool-1");
      // 404：冷却 2 分钟，期间让位给 pool-2。
      expect((await pick(404))?.connectionId).toBe("pool-2");
      expect((await service.select({ providerId: "custom", modelId: "model" }))?.connectionId).toBe(
        "pool-2",
      );
      now += 120_001;
      expect((await service.select({ providerId: "custom", modelId: "model" }))?.connectionId).toBe(
        "pool-1",
      );
      // 429：第一次只锁 2 秒，很快回到轮询。
      expect((await pick(429))?.connectionId).toBe("pool-2");
      now += 2_001;
      expect((await service.select({ providerId: "custom", modelId: "model" }))?.connectionId).toBe(
        "pool-1",
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});
