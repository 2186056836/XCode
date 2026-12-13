import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { generateText } from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  runWithModelInvocationContext,
  type ModelRequestAuth,
  type ModelResolvedEgress,
} from "@zcode/contracts";
import type { RegistryProviderConfig } from "@zcode/provider";
import {
  OPENCODE_FREE_TLS_HELPER_ENV,
  type ProviderProxyBinding,
  type ProxyPoolEntry,
} from "@zcode/shared";
import {
  AiSdkModelExecution,
  type AiSdkBoundModelResolution,
  type AiSdkModelExecutionConfig,
  type AiSdkModelExecutionOptions,
} from "../src/model/model-execution.js";
import { createProviderProxyFetch } from "../src/network/provider-proxy-fetch.js";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";

const REQUEST_TIMEOUT_MS = 3_000;
const servers: Server[] = [];
const sockets = new Set<Socket>();
interface Hit {
  url: string;
  body: string;
  headers: http.IncomingHttpHeaders;
}
interface Endpoint {
  url: string;
  hits: Hit[];
  server: Server;
}
type Handler = (
  request: IncomingMessage,
  response: ServerResponse,
  hit: Hit,
) => void | Promise<void>;

async function endpoint(name: string, handler?: Handler): Promise<Endpoint> {
  const hits: Hit[] = [];
  const server = http.createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk.toString();
    const hit = { url: request.url ?? "", body, headers: request.headers };
    hits.push(hit);
    if (handler) {
      await handler(request, response, hit);
      return;
    }
    response.writeHead(200, { "content-type": "application/json", connection: "close" });
    response.end(
      JSON.stringify({
        id: "audit-completion",
        object: "chat.completion",
        created: 0,
        model: "audit-model",
        choices: [
          { index: 0, message: { role: "assistant", content: name }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits, server };
}

function pool(
  id: string,
  target: Endpoint,
  overrides: Partial<ProxyPoolEntry> = {},
): ProxyPoolEntry {
  return {
    id,
    name: id,
    proxyUrl: target.url,
    isActive: true,
    type: "http",
    strictProxy: true,
    ...overrides,
  };
}

function providerBinding(...pools: ProxyPoolEntry[]): ProviderProxyBinding {
  return { bindings: {}, provider: { strategy: "round-robin", pools } };
}

function boundModel(
  target: Endpoint,
  binding?: ProviderProxyBinding,
  config: AiSdkModelExecutionConfig = {},
  options: AiSdkModelExecutionOptions = {},
  profile?: RegistryProviderConfig["requestProfile"],
): AiSdkBoundModelResolution {
  const execution = new AiSdkModelExecution({ env: {}, ...config }, options);
  return execution.bindModel({
    providerId: `audit-${target.url}`,
    modelId: "audit-model",
    providerConfig: {
      access: { type: "api-key", apiKey: "fake-static" },
      api: { type: "openai-chat-completions", baseUrl: target.url, proxy: binding },
      requestProfile: profile,
    } as RegistryProviderConfig,
    supportsJsonSchemaOutput: false,
    optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
  });
}

async function generate(
  bound: AiSdkBoundModelResolution,
  reports: ModelResolvedEgress[],
  requestAuth?: ModelRequestAuth,
): Promise<string> {
  return runWithModelInvocationContext(
    { reportResolvedEgress: (value) => reports.push(value) },
    async () => {
      const resolved = bound.resolveRequest({
        options: { reasoningLevel: "none", maxOutputTokens: 16 },
        requestAuth,
      });
      const result = await generateText({
        model: resolved.model,
        prompt: "local routing probe",
        maxRetries: 0,
        abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      return result.text;
    },
  );
}

function wrapper(
  binding: ProviderProxyBinding | undefined,
  reports: ModelResolvedEgress[],
  global: Endpoint,
) {
  return createProviderProxyFetch({
    binding,
    providerId: "audit-wrapper",
    accountId: "selected",
    env: {},
    fetch: createNetworkProxyFetch({ env: {}, httpProxy: global.url }),
    onResolvedEgress: (value) => reports.push(value),
  });
}

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  vi.restoreAllMocks();
});

describe("model proxy binding reaches actual sockets", () => {
  it("host connectionId wins over JWT identity, and each account uses its own pool", async () => {
    const [origin, a, b, global] = await Promise.all([
      endpoint("origin"),
      endpoint("a"),
      endpoint("b"),
      endpoint("global"),
    ]);
    const reports: ModelResolvedEgress[] = [];
    const bound = boundModel(
      origin,
      { bindings: { "host-a": pool("a", a), "host-b": pool("b", b) } },
      { network: { httpProxy: global.url } },
    );
    const token = `fake.${Buffer.from(JSON.stringify({ sub: "different-token-sub" })).toString("base64url")}.fake`;
    expect(await generate(bound, reports, { connectionId: "host-a", apiKey: token })).toBe("a");
    expect(await generate(bound, reports, { connectionId: "host-b", apiKey: "fake-b" })).toBe("b");
    expect([origin.hits.length, global.hits.length, a.hits.length, b.hits.length]).toEqual([
      0, 0, 1, 1,
    ]);
    expect(a.hits[0].headers.authorization).toBe(`Bearer ${token}`);
    expect(b.hits[0].headers.authorization).toBe("Bearer fake-b");
    expect(reports).toEqual([
      { kind: "pool", proxyPoolId: "a", proxyDisplayName: "a" },
      { kind: "pool", proxyPoolId: "b", proxyDisplayName: "b" },
    ]);
  });

  it("provider rotation uses A/B/A with actual pool reports and preserves profile/security/observation", async () => {
    const [origin, a, b, global] = await Promise.all([
      endpoint("origin"),
      endpoint("a"),
      endpoint("b"),
      endpoint("global"),
    ]);
    const reports: ModelResolvedEgress[] = [];
    const observed: string[] = [];
    const bound = boundModel(
      origin,
      providerBinding(pool("a", a), pool("b", b)),
      { network: { httpProxy: global.url } },
      {
        observeTransport: (fetch) => async (input, init) => {
          observed.push(String(input));
          return fetch(input, init);
        },
        requestSecurityState: {
          createExecution: () => ({
            take: () => [],
            protectTransport:
              ({ transport }) =>
              async (input, init) => {
                const headers = new Headers(init?.headers);
                headers.set("x-audit-security", "checked");
                return transport(input, { ...init, headers });
              },
          }),
        },
      },
      "codex-masquerade",
    );
    expect(await generate(bound, reports)).toBe("a");
    expect(await generate(bound, reports)).toBe("b");
    expect(await generate(bound, reports)).toBe("a");
    expect([origin.hits.length, global.hits.length, a.hits.length, b.hits.length]).toEqual([
      0, 0, 2, 1,
    ]);
    expect(reports.map((report) => report.proxyPoolId)).toEqual(["a", "b", "a"]);
    expect(observed).toHaveLength(3);
    expect(a.hits[0].headers["x-audit-security"]).toBe("checked");
    expect(a.hits[0].headers.originator).toBe("codex_cli_rs");
  });

  it("request auth can replace, clear and add bindings on the same bound model", async () => {
    const [origin, a, b, global] = await Promise.all([
      endpoint("origin"),
      endpoint("a"),
      endpoint("b"),
      endpoint("global"),
    ]);
    const reports: ModelResolvedEgress[] = [];
    const bound = boundModel(origin, providerBinding(pool("a", a)), {
      network: { httpProxy: global.url },
    });
    expect(await generate(bound, reports)).toBe("a");
    expect(await generate(bound, reports, { proxyBinding: providerBinding(pool("b", b)) })).toBe(
      "b",
    );
    expect(await generate(bound, reports, { proxyBinding: null })).toBe("global");
    expect(await generate(bound, reports)).toBe("a");
    const initiallyUnbound = boundModel(origin, undefined, { network: { httpProxy: global.url } });
    expect(
      await generate(initiallyUnbound, reports, { proxyBinding: providerBinding(pool("b", b)) }),
    ).toBe("b");
    expect(reports.map((report) => report.kind)).toEqual([
      "pool",
      "pool",
      "inherit",
      "pool",
      "pool",
    ]);
    expect(origin.hits).toHaveLength(0);
  });

  it("OpenCode TLS helper cannot bypass a bound pool or the global proxy", async () => {
    const [origin, proxy, global] = await Promise.all([
      endpoint("origin"),
      endpoint("proxy"),
      endpoint("global"),
    ]);
    const reports: ModelResolvedEgress[] = [];
    // 有效可执行文件仅作为哨兵：正确链路不启动 helper，而是让本地代理提供响应。
    const config = {
      env: { [OPENCODE_FREE_TLS_HELPER_ENV]: process.execPath },
      network: { httpProxy: global.url },
    };
    const bound = boundModel(
      origin,
      providerBinding(pool("pool", proxy)),
      config,
      {},
      "opencode-free-tier",
    );
    expect(await generate(bound, reports)).toBe("proxy");
    expect(await generate(bound, reports, { proxyBinding: null })).toBe("global");
    expect(origin.hits).toHaveLength(0);
    expect(reports.map((report) => report.kind)).toEqual(["pool", "inherit"]);
  });

  it("official endpoint gateway rewrite happens before pool noProxy", async () => {
    const [gateway, proxy, global] = await Promise.all([
      endpoint("gateway"),
      endpoint("proxy"),
      endpoint("global"),
    ]);
    const original = { ...gateway, url: "https://api.z.ai/api/anthropic/v1" };
    const reports: ModelResolvedEgress[] = [];
    const execution = new AiSdkModelExecution({
      env: { ZCODE_BASE_URL: gateway.url },
      network: { httpProxy: global.url },
    });
    const bound = execution.bindModel({
      providerId: "official-local-audit",
      modelId: "test",
      supportsJsonSchemaOutput: false,
      optionSpecs: { reasoningLevel: { map: "{}" }, maxOutputTokens: { map: "{}" } },
      providerConfig: {
        access: { type: "api-key", apiKey: "fake-official" },
        api: {
          type: "anthropic-messages",
          baseUrl: original.url,
          proxy: providerBinding(pool("pool", proxy, { noProxy: "127.0.0.1" })),
        },
      } as RegistryProviderConfig,
    });
    // 本地目标返回 chat JSON，Anthropic SDK 会在解析时拒绝；socket 到达网关才是本例验收点。
    await expect(generate(bound, reports)).rejects.toThrow();
    expect(gateway.hits[0]?.url).toBe("/api/v1/ultra-zai/anthropic/v1/messages");
    expect(proxy.hits).toHaveLength(0);
    expect(global.hits).toHaveLength(0);
    expect(reports).toEqual([{ kind: "direct" }]);
  });

  it("pool noProxy is checked after endpoint routing rewrites the destination", async () => {
    const [original, target, proxy, global] = await Promise.all([
      endpoint("original"),
      endpoint("target"),
      endpoint("proxy"),
      endpoint("global"),
    ]);
    const reports: ModelResolvedEgress[] = [];
    const targetPort = new URL(target.url).port;
    const bound = boundModel(
      original,
      providerBinding(pool("proxy", proxy, { noProxy: `127.0.0.1:${targetPort}` })),
      {
        network: { httpProxy: global.url },
        endpointRoutingPort: {
          resolve: async () => ({
            routed: true,
            url: `${target.url}/routed`,
            headers: { "x-routed": "yes" },
          }),
        },
      },
    );
    expect(await generate(bound, reports)).toBe("target");
    expect([original.hits.length, proxy.hits.length, global.hits.length]).toEqual([0, 0, 0]);
    expect(target.hits[0].url).toBe("/routed");
    expect(target.hits[0].headers["x-routed"]).toBe("yes");
    expect(reports).toEqual([{ kind: "direct" }]);
  });
});

describe("pool bypass and failure boundaries", () => {
  it("explicit direct handles an IPv6 destination without DNS lookup of brackets", async (context) => {
    const [proxy, global] = await Promise.all([endpoint("proxy"), endpoint("global")]);
    const origin = http.createServer((_request, response) => response.end("ipv6"));
    servers.push(origin);
    try {
      await new Promise<void>((resolve, reject) => {
        origin.once("error", reject);
        origin.listen(0, "::1", resolve);
      });
    } catch (error) {
      if (["EADDRNOTAVAIL", "EAFNOSUPPORT"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        context.skip();
        return;
      }
      throw error;
    }
    const reports: ModelResolvedEgress[] = [];
    const fetch = wrapper(
      { bindings: { selected: pool("pool", proxy, { noProxy: "*" }) } },
      reports,
      global,
    );
    const response = await fetch(`http://[::1]:${(origin.address() as AddressInfo).port}/`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    expect(await response.text()).toBe("ipv6");
    expect(reports).toEqual([{ kind: "direct" }]);
    expect([proxy.hits.length, global.hits.length]).toEqual([0, 0]);
  });

  it("failed inherit or direct requests do not confirm an egress route", async () => {
    const [dead, global] = await Promise.all([endpoint("dead"), endpoint("global")]);
    await new Promise<void>((resolve) => dead.server.close(() => resolve()));
    const reports: ModelResolvedEgress[] = [];
    const inherit = createProviderProxyFetch({
      binding: undefined,
      providerId: "failed-inherit",
      fetch: async () => {
        throw new Error("offline");
      },
      onResolvedEgress: (egress) => reports.push(egress),
    });
    await expect(inherit(dead.url)).rejects.toThrow("offline");
    const direct = wrapper(
      { bindings: { selected: pool("dead", dead, { noProxy: "*" }) } },
      reports,
      global,
    );
    await expect(direct(dead.url)).rejects.toThrow();
    expect(reports).toEqual([]);
  });

  it.each(["unbound", "disabled", "noProxy", "invalidUrl"] as const)(
    "%s follows the documented route",
    async (mode) => {
      const [origin, proxy, global] = await Promise.all([
        endpoint("origin"),
        endpoint("proxy"),
        endpoint("global"),
      ]);
      const reports: ModelResolvedEgress[] = [];
      const entry = pool("pool", proxy, {
        ...(mode === "disabled" ? { isActive: false } : {}),
        ...(mode === "noProxy" ? { noProxy: "127.0.0.1" } : {}),
        ...(mode === "invalidUrl" ? { proxyUrl: "invalid://proxy" } : {}),
      });
      const fetch = wrapper(
        mode === "unbound" ? undefined : { bindings: { selected: entry } },
        reports,
        global,
      );
      await (await fetch(origin.url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })).text();
      const inherits = mode === "unbound" || mode === "disabled";
      expect([origin.hits.length, global.hits.length, proxy.hits.length]).toEqual(
        inherits ? [0, 1, 0] : [1, 0, 0],
      );
      expect(reports).toEqual([{ kind: inherits ? "inherit" : "direct" }]);
    },
  );

  it("inherit preserves global noProxy rules", async () => {
    const [origin, global] = await Promise.all([endpoint("origin"), endpoint("global")]);
    const reports: ModelResolvedEgress[] = [];
    const bound = boundModel(origin, undefined, {
      network: { httpProxy: global.url, noProxy: "127.0.0.1" },
    });
    expect(await generate(bound, reports)).toBe("origin");
    expect(global.hits).toHaveLength(0);
    expect(reports).toEqual([{ kind: "inherit" }]);
  });

  it.each([false, true])(
    "connection refused with strict=%s does not invent pool attribution",
    async (strictProxy) => {
      const [origin, dead, global] = await Promise.all([
        endpoint("origin"),
        endpoint("dead"),
        endpoint("global"),
      ]);
      await new Promise<void>((resolve) => dead.server.close(() => resolve()));
      const reports: ModelResolvedEgress[] = [];
      const fetch = wrapper(
        { bindings: { selected: pool("dead", dead, { strictProxy }) } },
        reports,
        global,
      );
      const response = fetch(origin.url, {
        method: "POST",
        body: "fake-generation",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (strictProxy) {
        await expect(response).rejects.toThrow("strictProxy=true");
        expect(origin.hits).toHaveLength(0);
        expect(reports).toEqual([]);
      } else {
        await (await response).text();
        expect(origin.hits.map((hit) => hit.body)).toEqual(["fake-generation"]);
        expect(reports).toEqual([{ kind: "direct" }]);
      }
      expect(global.hits).toHaveLength(0);
    },
  );

  it("a proxy forwarding POST then dropping the response never triggers direct replay", async () => {
    const [origin, global] = await Promise.all([endpoint("origin"), endpoint("global")]);
    const proxy = await endpoint("drop-response", async (_request, response, hit) => {
      await (
        await globalThis.fetch(origin.url, {
          method: "POST",
          body: hit.body,
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
      ).text();
      response.destroy();
    });
    const reports: ModelResolvedEgress[] = [];
    const fetch = wrapper(
      { bindings: { selected: pool("drop", proxy, { strictProxy: false }) } },
      reports,
      global,
    );
    await expect(
      fetch(origin.url, {
        method: "POST",
        body: "one-generation",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }),
    ).rejects.toThrow();
    expect(origin.hits.map((hit) => hit.body)).toEqual(["one-generation"]);
    expect(proxy.hits).toHaveLength(1);
    expect(global.hits).toHaveLength(0);
    expect(reports).toEqual([]);
  });

  it.each([false, true])(
    "cancel before headers preserves reason without uncaught error (strict=%s)",
    async (strictProxy) => {
      const received = Promise.withResolvers<void>();
      const [origin, global] = await Promise.all([endpoint("origin"), endpoint("global")]);
      const proxy = await endpoint("pending", () => received.resolve());
      const reports: ModelResolvedEgress[] = [];
      const controller = new AbortController();
      const fetch = wrapper(
        { bindings: { selected: pool("pending", proxy, { strictProxy }) } },
        reports,
        global,
      );
      const pending = fetch(origin.url, { signal: controller.signal });
      const reason = new Error("local audit cancellation");
      const rejected = expect(pending).rejects.toBe(reason);
      await received.promise;
      controller.abort(reason);
      await rejected;
      // destroy(error) 的事件在 Promise rejection 后才派发；Vitest 会将未捕获错误判为失败。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(origin.hits).toHaveLength(0);
      expect(global.hits).toHaveLength(0);
      expect(reports).toEqual([]);
    },
  );

  it("cancel during a proxy CONNECT handshake closes the pending socket", async () => {
    const [proxy, global] = await Promise.all([endpoint("proxy"), endpoint("global")]);
    const connected = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    proxy.server.on("connect", (_request, socket) => {
      socket.once("close", () => closed.resolve());
      // CONNECT 升级的服务端 socket 允许半关闭；回应客户端 FIN 才触发 close。
      socket.once("end", () => socket.end());
      socket.resume();
      connected.resolve();
    });
    const reports: ModelResolvedEgress[] = [];
    const controller = new AbortController();
    const fetch = wrapper({ bindings: { selected: pool("connect", proxy) } }, reports, global);
    const reason = new Error("cancel CONNECT");
    const pending = expect(
      fetch("https://127.0.0.1:1/local-only", { signal: controller.signal }),
    ).rejects.toBe(reason);
    await connected.promise;
    controller.abort(reason);
    await pending;
    await closed.promise;
    expect(reports).toEqual([]);
  });
});
