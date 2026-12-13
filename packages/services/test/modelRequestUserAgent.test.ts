import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getPlatformAppVersion, zcodeProviderRuntimeHeadersResponseSchema } from "@zcode/shared";
import {
  buildZCodeSourceHeaders,
  resolveCurrentCustomUserAgent,
  resolveModelRequestUserAgent,
} from "../src/providers/sourceHeaders.js";

// 只替换路径解析：sourceHeaders 只从 paths 取这两个入口，mock 后测试不触碰真实数据目录。
const paths = vi.hoisted(() => ({ appConfigDir: "", settingsFile: "" }));
vi.mock("../src/paths.js", () => ({
  getAppConfigDir: () => paths.appConfigDir,
  getSettingsFilePath: () => paths.settingsFile,
}));

const TEMP_ROOT = mkdtempSync(join(tmpdir(), "xcode-user-agent-"));
const SETTINGS_FILE = join(TEMP_ROOT, "setting.json");
const MISSING_FILE = join(TEMP_ROOT, "missing", "setting.json");
// 整秒基准：utimes 按 100ns 写入，stat.mtimeMs 回读后与写入值严格相等。
const MTIME_BASE_MS = Date.UTC(2026, 0, 2, 3, 4, 5);

function writeSettings(
  customUserAgent: string | undefined,
  options: { tick?: number; mtimeMs?: number; raw?: string } = {},
): void {
  writeFileSync(
    SETTINGS_FILE,
    options.raw ??
      JSON.stringify(customUserAgent === undefined ? {} : { customUserAgent }),
  );
  const mtimeMs = options.mtimeMs ?? MTIME_BASE_MS + (options.tick ?? 0) * 1000;
  utimesSync(SETTINGS_FILE, mtimeMs / 1000, mtimeMs / 1000);
}

const savedEnv = {
  ZCODE_APP_VERSION: process.env.ZCODE_APP_VERSION,
  ZCODE_USER_AGENT: process.env.ZCODE_USER_AGENT,
};

// 官方 UA 的版本取官方平台版本（联网 manifest 的最新值；测试进程没启动刷新，是内置基线）。
const officialUserAgent = () => `ZCode/${getPlatformAppVersion()}`;

beforeAll(() => {
  paths.appConfigDir = TEMP_ROOT;
  paths.settingsFile = SETTINGS_FILE;
  // 应用自身版本故意设成一个不同的值：官方 UA 不应取它。
  process.env.ZCODE_APP_VERSION = "9.9.9";
  delete process.env.ZCODE_USER_AGENT;
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(TEMP_ROOT, { recursive: true, force: true });
});

describe("热 UA 取值", () => {
  it("读取设置文件里的自定义值", () => {
    writeSettings("XCode/1.0", { tick: 1 });
    expect(resolveCurrentCustomUserAgent()).toBe("XCode/1.0");
    expect(resolveModelRequestUserAgent()).toBe("XCode/1.0");
  });

  it("文件变化后下一次调用即生效，无需重启", () => {
    writeSettings("HotUA/2.0", { tick: 2 });
    expect(resolveModelRequestUserAgent()).toBe("HotUA/2.0");
  });

  it("env 里固化了旧值时以设置文件为准：清空即无自定义，回落官方 UA", () => {
    process.env.ZCODE_USER_AGENT = "StaleUA/9.9";
    try {
      writeSettings(undefined, { tick: 3 });
      // 回归点：清空后曾经返回上一份有效值 / env 的固化值，用户清不掉。
      expect(resolveCurrentCustomUserAgent()).toBeUndefined();
      expect(resolveModelRequestUserAgent()).toBe(officialUserAgent());
    } finally {
      delete process.env.ZCODE_USER_AGENT;
    }
  });

  it("清空后回落的官方 UA 取官方平台版本，不取应用自身版本", () => {
    writeSettings("   ", { tick: 4 });
    expect(resolveModelRequestUserAgent()).toBe(officialUserAgent());
    expect(resolveModelRequestUserAgent()).not.toBe("ZCode/9.9.9");
  });

  it("文件暂时不可读时沿用上一份有效值，不回落 env", () => {
    process.env.ZCODE_USER_AGENT = "StaleUA/9.9";
    try {
      writeSettings("KeptUA/3.0", { tick: 5 });
      expect(resolveModelRequestUserAgent()).toBe("KeptUA/3.0");
      rmSync(SETTINGS_FILE);
      expect(resolveModelRequestUserAgent()).toBe("KeptUA/3.0");

      writeSettings(undefined, { tick: 6 });
      expect(resolveCurrentCustomUserAgent()).toBeUndefined();
      rmSync(SETTINGS_FILE);
      // 「已清空」同样是读到过的事实：文件短暂消失不能让 env 里的旧值复活。
      expect(resolveCurrentCustomUserAgent()).toBeUndefined();
    } finally {
      delete process.env.ZCODE_USER_AGENT;
    }
  });

  it("从未读到过设置文件时才回落 spawn 时下发的 env", () => {
    process.env.ZCODE_USER_AGENT = "EnvUA/1.0";
    try {
      paths.settingsFile = MISSING_FILE;
      expect(resolveCurrentCustomUserAgent()).toBe("EnvUA/1.0");
      expect(resolveModelRequestUserAgent()).toBe("EnvUA/1.0");
    } finally {
      delete process.env.ZCODE_USER_AGENT;
      paths.settingsFile = SETTINGS_FILE;
    }
    // 没有缓存也没有 env：官方 UA。
    paths.settingsFile = `${MISSING_FILE}.other`;
    expect(resolveModelRequestUserAgent()).toBe(officialUserAgent());
    paths.settingsFile = SETTINGS_FILE;
  });

  it("读到半截 JSON 时沿用上一份有效值", () => {
    writeSettings("ValidUA/4.0", { tick: 8 });
    expect(resolveModelRequestUserAgent()).toBe("ValidUA/4.0");
    writeSettings(undefined, { tick: 9, raw: '{"customUserAgent": "Bro' });
    expect(resolveModelRequestUserAgent()).toBe("ValidUA/4.0");
  });

  it("mtime 与 size 都没变时 1 秒内沿用缓存，超过后重读", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(MTIME_BASE_MS + 500_000);
      writeSettings("AAAA/1.0", { mtimeMs: MTIME_BASE_MS + 100_000 });
      expect(resolveCurrentCustomUserAgent()).toBe("AAAA/1.0");
      // 同长度改值 + 同 mtime：只有时间下限能发现。
      writeSettings("BBBB/1.0", { mtimeMs: MTIME_BASE_MS + 100_000 });
      expect(resolveCurrentCustomUserAgent()).toBe("AAAA/1.0");
      vi.advanceTimersByTime(1_000);
      expect(resolveCurrentCustomUserAgent()).toBe("BBBB/1.0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("非法值（超长 / 控制字符）退回官方 UA", () => {
    writeSettings(`A`.repeat(300), { tick: 10 });
    expect(resolveModelRequestUserAgent()).toBe(officialUserAgent());
    writeSettings("Bad\nUA", { tick: 11 });
    expect(resolveModelRequestUserAgent()).toBe(officialUserAgent());
  });
});

describe("平台请求出口", () => {
  it("非官方网关端点跟随热值，官方网关端点始终官方", () => {
    writeSettings("XCode/1.0", { tick: 12 });
    expect(buildZCodeSourceHeaders()["User-Agent"]).toBe("XCode/1.0");
    const official = buildZCodeSourceHeaders({ requestUrl: "/api/v1/zcode-plan/" })[
      "User-Agent"
    ];
    expect(official).toMatch(/^ZCode\//u);
    expect(official).not.toBe("XCode/1.0");
  });
});

// 执行真实 Host 装配函数，fake 依赖不创建窗口、账号存储或网络请求（与 modelRequestEgress 同一手法）。
function createRequestResolver(input: {
  credentials?: Record<string, unknown>;
  userAgent?: () => string;
  officialUserAgent?: () => string;
}) {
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
  )(async () => input.credentials, {
    resolveModelRequestUserAgent: input.userAgent,
    resolveOfficialUserAgent: input.officialUserAgent,
  }) as (request: { providerId: string; accountAccess?: unknown }) => Promise<
    Record<string, unknown> | undefined
  >;
}

describe("Host 逐 attempt 回填 UA", () => {
  it("普通供应商：带上当前 UA，且通过协议响应校验", async () => {
    const resolve = createRequestResolver({ userAgent: () => "HotUA/2.0" });
    const requestAuth = await resolve({ providerId: "new-provider-4" });
    expect(requestAuth).toEqual({ headers: { "User-Agent": "HotUA/2.0" } });
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.parse({
      headersApplied: true,
      requestAuth,
    });
    expect(parsed.headersApplied && parsed.requestAuth.headers?.["User-Agent"]).toBe(
      "HotUA/2.0",
    );
  });

  it("未注入热值的 Host 不回填，agent 沿用启动时的默认头", async () => {
    expect(await createRequestResolver({})({ providerId: "custom-provider" })).toEqual({});
  });

  it("账号型供应商不在这里覆盖：材料原样返回", async () => {
    const credentials = { apiKey: "fake-key", connectionId: "zai:B" };
    const resolve = createRequestResolver({ credentials, userAgent: () => "HotUA/2.0" });
    expect(await resolve({ providerId: "account:zai-start-plan", accountAccess: {} })).toEqual(
      credentials,
    );
  });

  it("轮询供应商的身份头保留，材料自带的 UA 优先于回填值且不产生重复键", async () => {
    const resolve = createRequestResolver({
      credentials: {
        apiKey: "fake-key",
        headers: { "X-Qoder-Internal-User-Id": "u1", "user-agent": "AccountUA/1.0" },
      },
      userAgent: () => "HotUA/2.0",
    });
    expect(await resolve({ providerId: "other:qoder" })).toEqual({
      apiKey: "fake-key",
      headers: { "user-agent": "AccountUA/1.0", "X-Qoder-Internal-User-Id": "u1" },
    });
  });

  it("轮询供应商只带身份头时，回填的 UA 与身份头并存", async () => {
    const resolve = createRequestResolver({
      credentials: { apiKey: "fake-key", headers: { "X-Qoder-Internal-User-Id": "u2" } },
      userAgent: () => "HotUA/2.0",
    });
    expect(await resolve({ providerId: "other:qoder" })).toEqual({
      apiKey: "fake-key",
      headers: { "User-Agent": "HotUA/2.0", "X-Qoder-Internal-User-Id": "u2" },
    });
  });

  it("桌面 Host 装配把热值和官方 UA 都接到 agent 服务上", () => {
    const node = readFileSync(new URL("../src/node.ts", import.meta.url), "utf8");
    const call = node.slice(node.indexOf("const zcodeAgentService = createZCodeAgentService({"));
    const wiring = call.slice(0, call.indexOf("\n  });"));
    expect(wiring.includes("resolveModelRequestUserAgent")).toBe(true);
    expect(wiring.includes("resolveOfficialUserAgent: resolveOfficialSourceUserAgent")).toBe(true);
  });
});

describe("Host 随每个 attempt 下发官方 UA", () => {
  it("Start Plan（账号型）：带 sourceUserAgent，账号材料原样保留且通过协议校验", async () => {
    const credentials = { apiKey: "fake-key", connectionId: "zai:B", headers: { "User-Agent": "XCode/9.9.9" } };
    const resolve = createRequestResolver({
      credentials,
      userAgent: () => "HotUA/2.0",
      officialUserAgent: () => "ZCode/9.9.9",
    });
    const requestAuth = await resolve({
      providerId: "account:zai-start-plan",
      accountAccess: {},
    });
    // 全局 UA 不写进账号材料的 headers；官方 UA 走独立字段，由 agent 按端点决定是否采用。
    expect(requestAuth).toEqual({ ...credentials, sourceUserAgent: "ZCode/9.9.9" });
    const parsed = zcodeProviderRuntimeHeadersResponseSchema.parse({
      headersApplied: true,
      requestAuth,
    });
    expect(parsed.headersApplied && parsed.requestAuth.sourceUserAgent).toBe("ZCode/9.9.9");
  });

  it("普通供应商：全局 UA 与官方 UA 同时下发", async () => {
    const resolve = createRequestResolver({
      userAgent: () => "HotUA/2.0",
      officialUserAgent: () => "ZCode/9.9.9",
    });
    expect(await resolve({ providerId: "new-provider-4" })).toEqual({
      headers: { "User-Agent": "HotUA/2.0" },
      sourceUserAgent: "ZCode/9.9.9",
    });
  });
});
