/**
 * 供应商级代理 fetch（agent 侧，Node-only）。
 *
 * 与 `proxy-fetch.ts`（全局 httpProxy）的关系复刻 9router 的优先级规则
 * （`const envProxyUrl = connectionProxyUrl ? null : envProxy`）：**绑定了池的连接独占出口**。
 * 启用中的连接绑定只可能走池或显式直连；noProxy 命中和安全建连回退不使用全局代理。
 * 未绑定或池已停用的连接交给 options.fetch（全局代理链）。
 *
 * 为什么不用 undici 的 ProxyAgent：undici 只支持 http/https CONNECT 隧道，
 * socks5 会直接抛 InvalidArgumentError（undici 6.x：Invalid URL protocol）。本模块复用仓库既有的
 * `proxy-agent`（其 ProxyAgent 按 scheme 自动分派 http-proxy-agent / socks-proxy-agent，
 * 且 adapters 已直接依赖它），从而 http/https/socks4/socks5 全部可用。
 *
 * 连接级绑定：多账号供应商（Qoder / CodeBuddy）的账号身份在绑定模型时由
 * resolveProviderProxyAccountId 解析（Qoder 内部身份头 / CodeBuddy JWT 的 sub），
 * 结果作为 accountId 传入；该身份在 bindings 里有条目就用那一条代理，
 * 没有条目就是「未绑定」—— 出口跟随 XCode 全局代理状态（对齐 9router 连接级
 * proxyPoolId 为空时回落到 envProxy 的语义）。
 */
import http from "node:http";
import https from "node:https";
import { ProxyAgent } from "proxy-agent";
import type { ModelInvocationContext } from "@zcode/contracts";
import {
  proxyNoProxyMatches,
  resolveProviderProxyRoute,
  type ProviderProxyBinding,
} from "@zcode/shared";
import { loadTlsCaCertificates } from "./http-config.js";
import { readIncomingResponse, toWebResponse } from "./incoming-response.js";

export type ProviderProxyFetch = typeof globalThis.fetch;

export interface ProviderProxyFetchOptions {
  binding: ProviderProxyBinding | undefined;
  /** 供应商稳定标识；同时是无账号免费档 provider 级轮询游标的键。 */
  providerId: string;
  /**
   * 本次请求所属的账号 id，由调用方在**绑定模型时**解析。
   *
   * 为什么不在 fetch 里逐请求解析：账号身份来自 providerConfig 的 headers/apiKey，
   * 而 per-account 的 requestAuth 已经在 createFactory 之前合入 providerConfig
   * （applyModelRequestAuth），所以创建 factory 时解析一次就是该账号的准确值；
   * 逐请求再去读 headers 反而会在 Qoder 分支剥离内部身份头之后失效。
   */
  accountId?: string;
  fetch: ProviderProxyFetch;
  /**
   * 自定义 CA 证书来源。供应商级代理走自己的 http/https agent，绕过了
   * proxy-fetch.ts 的 CA 装配，因此这里必须自己加载一次，否则「全局配了自定义 CA +
   * 供应商配了代理」的请求会因为拿不到根证书而 TLS 失败。
   */
  caCertFile?: string;
  env?: Record<string, string | undefined>;
  /** 最终取得响应的出口；未绑定也必须回报 inherit，避免沿用上次请求的池。 */
  onResolvedEgress?: ModelInvocationContext["reportResolvedEgress"];
}

const QODER_IDENTITY_USER_ID_HEADER = "x-qoder-internal-user-id";

/**
 * 解析当前请求所属的账号 id。
 *
 * - Qoder：内部身份头 `x-qoder-internal-user-id`（overlay 注入，见 model-execution 的
 *   readQoderIdentity；PAT 场景该头可能缺失，此时返回 undefined 走策略）。
 * - CodeBuddy：apiKey 是 JWT，`sub` 即账号 id。
 * - zai / bigmodel（Coding Plan 账号族）：headers/apiKey 里没有账号身份，调用方用宿主下发的
 *   `requestAuth.connectionId`（= accountRef）兜底，见 model-execution 的 AiSdkProviderConfig.accountId。
 * - 其他供应商：无账号概念，返回 undefined。
 *
 * 只读不写：这里绝不修改 headers（剥离内部身份头仍由 model-execution 的
 * stripQoderIdentityHeaders 负责，两处职责不重叠）。
 */
export function resolveProviderProxyAccountId(input: {
  headers?: Record<string, string> | undefined;
  apiKey?: string | undefined;
}): string | undefined {
  if (input.headers) {
    for (const [key, value] of Object.entries(input.headers)) {
      if (key.toLowerCase() === QODER_IDENTITY_USER_ID_HEADER) {
        const trimmed = value.trim();
        if (trimmed) {
          return trimmed;
        }
      }
    }
  }
  return readJwtSubject(input.apiKey);
}

/**
 * 取 JWT 的 `sub`（不做签名校验——只用于选代理，不参与任何鉴权判定）。
 *
 * 与 services 的 describeCodeBuddyAccessToken 同一解码路径，但不依赖 services 包
 * （adapters 不能依赖 services，否则 agent 侧会拖进 host 专用模块）。
 */
function readJwtSubject(token: string | undefined): string | undefined {
  const trimmed = token?.trim();
  if (!trimmed) {
    return undefined;
  }
  const parts = trimmed.split(".");
  if (parts.length < 2) {
    return undefined;
  }
  const payload = parts[1];
  if (!payload) {
    return undefined;
  }
  try {
    const normalized = payload.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const decoded = Buffer.from(padded, "base64").toString("utf8");
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object") {
      return undefined;
    }
    const sub = (parsed as { sub?: unknown }).sub;
    return typeof sub === "string" && sub.trim() ? sub.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 包装本次 attempt 的绑定快照：每个物理 fetch 重新选池，宿主更新在下一次 resolveRequest 生效。
 */
export function createProviderProxyFetch(options: ProviderProxyFetchOptions): ProviderProxyFetch {
  const inheritFetch: ProviderProxyFetch = async (input, init) => {
    // 未绑定也必须清掉旧出口；失败时没有取得响应，不确认出口。
    const response = await options.fetch(input, init);
    options.onResolvedEgress?.({ kind: "inherit" });
    return response;
  };
  // 懒加载 CA：只在真的要走代理/直连时才读盘，未配代理的供应商不付这次 IO。
  let caCertificates: Buffer | undefined;
  let caCertificatesLoaded = false;
  const getCaCertificates = (): Buffer | undefined => {
    if (!caCertificatesLoaded) {
      caCertificates = loadTlsCaCertificates({
        caCertFile: options.caCertFile,
        env: options.env,
      });
      caCertificatesLoaded = true;
    }
    return caCertificates;
  };
  const directFetch = async (request: NormalizedRequest): Promise<Response> => {
    const response = await performRequest(request, { ca: getCaCertificates() });
    options.onResolvedEgress?.({ kind: "direct" });
    return response;
  };

  return async (input, init) => {
    const requestUrl = readRequestUrl(input);
    if (!requestUrl || (requestUrl.protocol !== "http:" && requestUrl.protocol !== "https:")) {
      return inheritFetch(input, init);
    }
    const route = resolveProviderProxyRoute({
      binding: options.binding,
      accountId: options.accountId,
      providerId: options.providerId,
    });
    if (route.kind === "inherit") {
      return inheritFetch(input, init);
    }
    const request = await normalizeRequest(input, init);
    if (route.kind !== "pool" || proxyNoProxyMatches(requestUrl.href, route.entry.noProxy)) {
      return directFetch(request);
    }

    const { entry } = route;
    let response: Response;
    try {
      response = await performRequest(request, {
        ca: getCaCertificates(),
        proxyUrl: entry.proxyUrl,
      });
    } catch (error) {
      // 取消必须保留原始原因，不得包装成代理错误或触发第二次请求。
      if (request.signal?.aborted) throw abortReason(request.signal);
      if (entry.strictProxy) {
        throw new Error("[ProviderProxy] Proxy required but failed (strictProxy=true)", {
          cause: error,
        });
      }
      // 响应头未到不代表 POST 没发出。仅代理 agent 尚未交出 socket 的建连失败可安全直连；
      // socket 一旦归属请求，断线可能发生在上游已计费之后，必须交由上层处理。
      if (!(error instanceof ProxyConnectionError)) throw error;
      return directFetch(request);
    }
    options.onResolvedEgress?.({
      kind: "pool",
      proxyPoolId: entry.id,
      ...(entry.name ? { proxyDisplayName: entry.name } : {}),
    });
    return response;
  };
}

class ProxyConnectionError extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = "ProxyConnectionError";
  }
}

function readRequestUrl(input: Parameters<ProviderProxyFetch>[0]): URL | undefined {
  try {
    if (input instanceof URL) return input;
    if (input instanceof Request) return new URL(input.url);
    return new URL(String(input));
  } catch {
    return undefined;
  }
}

interface NormalizedRequest {
  body?: Buffer;
  headers: Headers;
  method: string;
  signal?: AbortSignal | null;
  url: URL;
}

async function normalizeRequest(
  input: Parameters<ProviderProxyFetch>[0],
  init: Parameters<ProviderProxyFetch>[1],
): Promise<NormalizedRequest> {
  const request = new Request(input, init);
  const method = request.method.toUpperCase();
  // GET/HEAD 没有正文；其余先读成 Buffer，才能交给 http.request 重复发送。
  const arrayBuffer =
    method === "GET" || method === "HEAD" ? undefined : await request.arrayBuffer();
  return {
    body: arrayBuffer && arrayBuffer.byteLength > 0 ? Buffer.from(arrayBuffer) : undefined,
    headers: request.headers,
    method,
    // 临时 Request 的从属 signal 可能被 GC；取消绑定调用方持有的原始 signal。
    signal:
      init?.signal !== undefined
        ? init.signal
        : input instanceof Request
          ? input.signal
          : undefined,
    url: new URL(request.url),
  };
}

/**
 * 用 node http/https + 指定 agent 发请求，并转成 web Response。
 *
 * 状态码表示不了的情况（<200 / >599）交给 toWebResponse 以普通 reject 失败，
 * 与 proxy-fetch.ts 的既有约定一致——不在这里抛同步异常打死 agent 进程。
 */
function performRequest(
  request: NormalizedRequest,
  options: { ca?: Buffer; proxyUrl?: string },
): Promise<Response> {
  const transport = request.url.protocol === "https:" ? https : http;

  return new Promise((resolve, reject) => {
    const signal = request.signal ?? undefined;
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }

    let settled = false;
    let socketAssigned = false;
    let responseMessage: http.IncomingMessage | undefined;
    let clientRequest: http.ClientRequest | undefined;

    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
      clientRequest?.off("close", onRequestClose);
      responseMessage?.off("close", cleanup);
      responseMessage?.off("error", onResponseError);
    };
    const rejectOnce = (error: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onRequestError = (error: Error): void => {
      rejectOnce(options.proxyUrl && !socketAssigned ? new ProxyConnectionError(error) : error);
    };
    const onRequestClose = (): void => {
      if (!responseMessage) cleanup();
    };
    const onResponseError = (): void => {
      // 正文流错误由 Readable.toWeb 传播给消费方；这里只防止 abort destroy 变成 unhandled。
    };
    const onAbort = (): void => {
      const error = abortReason(signal);
      responseMessage?.destroy(error);
      clientRequest?.destroy(error);
      rejectOnce(error);
    };

    // agent 在交出 socket 之前也可能阻塞于 CONNECT/SOCKS 握手，signal 必须到建连层。
    const agent = createAgent(request.url, { ...options, signal });
    signal?.addEventListener("abort", onAbort, { once: true });

    clientRequest = transport.request(
      {
        agent,
        // CONNECT/SOCKS 建立后目标 TLS 仍从 request options 读取 CA，不能只传给代理 agent。
        ca: options.ca,
        headers: headersToOutgoing(request.headers),
        // WHATWG URL 的 IPv6 hostname 带方括号，node socket hostname 只接受裸地址。
        hostname: request.url.hostname.replace(/^\[|\]$/g, ""),
        method: request.method,
        path: `${request.url.pathname}${request.url.search}`,
        port: request.url.port || undefined,
        protocol: request.url.protocol,
      },
      (message) => {
        responseMessage = message;
        responseMessage.once("close", cleanup);
        responseMessage.once("error", onResponseError);
        let response: Response;
        try {
          response = toWebResponse(readIncomingResponse(message));
        } catch (error) {
          message.destroy();
          rejectOnce(error);
          return;
        }
        settled = true;
        resolve(response);
      },
    );

    // destroy(error) 的 error 事件晚于 Promise reject；监听必须随 request 回收，不能提前移除。
    clientRequest.on("error", onRequestError);
    clientRequest.once("close", onRequestClose);
    clientRequest.once("socket", () => {
      socketAssigned = true;
    });
    clientRequest.end(request.body);
  });
}

function abortReason(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

/**
 * 建 agent。proxy-agent 的 ProxyAgent 按代理 URL 的 scheme 分派底层 agent
 * （http/https → http(s)-proxy-agent，socks4/5 → socks-proxy-agent），
 * 因此这里不需要自己判断 scheme。
 */
function createAgent(
  url: URL,
  options: { ca?: Buffer; proxyUrl?: string; signal?: AbortSignal },
): http.Agent | https.Agent | ProxyAgent {
  if (options.proxyUrl) {
    return new ProxyAgent({
      ca: options.ca,
      signal: options.signal,
      getProxyForUrl: () => options.proxyUrl ?? "",
      httpsAgent: options.ca ? new https.Agent({ ca: options.ca }) : undefined,
    }) as unknown as http.Agent;
  }
  if (url.protocol === "https:") {
    return new https.Agent({ ca: options.ca });
  }
  return new http.Agent();
}

function headersToOutgoing(headers: Headers): http.OutgoingHttpHeaders {
  const outgoing: http.OutgoingHttpHeaders = {};
  headers.forEach((value, key) => {
    outgoing[key] = value;
  });
  return outgoing;
}
