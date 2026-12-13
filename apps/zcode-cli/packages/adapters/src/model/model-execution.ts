/* eslint-disable max-lines -- AI SDK 模型执行装配集中维护 provider factory、鉴权和网络错误适配，拆分会让状态同步更脆弱。 */
// ============================================================
// Vercel AI SDK model execution
// ============================================================

import { createMmspProvider } from "./mmsp-language-model.js";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import {
  applyBuildAgentSignature,
  mintSessionId,
  OPENCODE_FREE_USER_AGENT,
} from "./opencode-build-agent.js";
import { createModelRequestSecurityState } from "./request-security-edition/index.js";
import type { ModelRequestSecurityPort } from "./request-security.js";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import {
  compileModelOptionMaps,
  type CompiledModelOptionMaps,
  type ModelOptionValues,
} from "@zcode/model-option-map";
import {
  getCurrentModelInvocationContext,
  type Logger,
  type ModelId,
  type ModelProviderId,
  type ModelRequestAuth,
  type ProviderEndpointRoutingPort,
} from "@zcode/contracts";
import type { RegistryProviderConfig } from "@zcode/provider";
import {
  isOffReasoningLevel,
  isOfficialGatewayPath,
  mapReasoningEffortForOpenCode,
  normalizeZCodeSourceHeaderValue,
  OPENCODE_FREE_TLS_HELPER_ENV,
  withOpenRouterAttributionHeaders,
} from "@zcode/shared";
import { createAnthropicCompatFetch } from "./anthropic-stream-compat.js";
import { createOpenAIResponsesJsonCompatFetch } from "./openai-responses-json-compat.js";
import { createModelOptionMapFetch, type RawRequestBodyCapture } from "./model-option-map-fetch.js";
import { createNetworkProxyFetch } from "../network/proxy-fetch.js";
import { createProviderEndpointRoutingFetch } from "./provider-endpoint-routing-fetch.js";
import { normalizeModelTlsFailure } from "./failure-tls.js";
import {
  createProviderProxyFetch,
  resolveProviderProxyAccountId,
} from "../network/provider-proxy-fetch.js";
import {
  buildSignedQoderRequest,
  unwrapQoderSseStream,
  type QoderRequestIdentity,
} from "./qoderProtocol.js";
import { createOfficialCodingPlanGatewayFetch } from "./official-coding-plan-gateway.js";
import {
  mergeModelRequestHeaders,
  withoutContextOwnedModelHeaders,
} from "./model-request-headers.js";

export type AiSdkProviderKind =
  | "openai"
  | "anthropic"
  | "openai-compatible"
  | "google"
  | "mmsp";

/** Google 两个协议共用 `kind: "google"`，由 providerOptions.apiFormat 区分；见 google-gemini-protocols.md §2。 */
export const GOOGLE_INTERACTIONS_API_FORMAT = "google-interactions";
export const GOOGLE_GENERATIVE_AI_API_FORMAT = "google-generative-ai";

const OPENAI_ENCRYPTED_REASONING_INCLUDE = "reasoning.encrypted_content";

export type EnvRecord = Record<string, string | undefined>;

interface AiSdkProviderConfig {
  access: RegistryProviderConfig["access"];
  kind: AiSdkProviderKind;
  apiKey?: string;
  baseURL: string;
  headers?: Record<string, string>;
  providerOptions?: Record<string, unknown>;
  name?: string;
  requestProfile?: RegistryProviderConfig["requestProfile"];
  /**
   * XCode fork：本次请求实际使用的连接（账号）id，由 requestAuth 的 connectionId 合入
   * （见 applyModelRequestAuth）。
   *
   * Qoder / CodeBuddy 的账号身份本来就能从 headers / apiKey 反解，这里是给
   * **zhipu-account（zai / bigmodel Coding Plan）** 用的：它们的账号是宿主侧 OAuth 账号，
   * agent 侧没有可反解的身份，只有宿主轮询选中的 accountRef。
   */
  accountId?: string;
  /**
   * XCode fork：供应商级代理绑定（provider config 的 api.proxy）。
   * 只影响本供应商的模型请求；未配置跟随全局代理。
   */
  proxy?: RegistryProviderConfig["api"]["proxy"];
}

function isStartPlanProviderConfig(providerConfig: RegistryProviderConfig): boolean {
  const access = providerConfig.access as { type?: string; mode?: string } | undefined;
  return access?.type === "zhipu-account" && access.mode === "start-plan";
}

export interface AiSdkModelExecutionConfig {
  /** 执行环境提供的默认来源信息，不属于 Provider 持久化配置。 */
  defaultHeaders?: Readonly<Record<string, string>>;
  /** 未自定义时的官方 UA；Start Plan / 官方网关请求强制使用它。 */
  officialUserAgent?: string;
  endpointRoutingPort?: ProviderEndpointRoutingPort;
  env?: EnvRecord;
  network?: AiSdkNetworkConfig;
}

/** 1010 新增：请求安全状态（token 指纹防重放 / 项目 token 拒绝集）。
 *  用返回类型推导，避免在 shared 侧重复声明这个结构。 */
export interface AiSdkModelExecutionOptions {
  /** 1010 新增：请求安全状态（token 指纹防重放 / 项目 token 拒绝集）。 */
  requestSecurityState?: ReturnType<typeof createModelRequestSecurityState>;
  logger?: Logger;
  transport?: ProviderFetch;
  /** 在代理和 CA 解析之后旁路观测，不替换产品网络策略。 */
  observeTransport?: (transport: ProviderFetch) => ProviderFetch;
}

export interface AiSdkNetworkConfig {
  caCertFile?: string;
  httpProxy?: string;
  noProxy?: string;
}

export interface AiSdkResolvedModel {
  baseURL?: string;
  headers?: Record<string, string>;
  providerId: ModelProviderId;
  modelId: ModelId;
  model: LanguageModel;
  providerKind: AiSdkProviderKind;
  providerOptions?: Record<string, unknown>;
  rawRequestBodyCapture?: RawRequestBodyCapture;
  requestObservations?: ModelRequestSecurityPort;
  /** 每次 resolveRequest 独立持有，不能跨并发请求或重试共享。 */
  streamTiming?: { firstContentAt?: number };
}

export interface AiSdkBoundModelResolution {
  readonly resolved: AiSdkResolvedModel;
  resolveRequest(input: {
    readonly options: ModelOptionValues;
    readonly requestAuth?: ModelRequestAuth;
  }): AiSdkResolvedModel;
}

type LanguageModelFactory = (modelId: string) => LanguageModel;
type ProviderFetch = typeof globalThis.fetch;
type ProviderCode = string | number;

export interface ProviderBusinessErrorFetchOptions {
  caCertFile?: string;
  env?: EnvRecord;
  providerId: string;
  providerKind: AiSdkProviderKind;
  streamTiming?: { firstContentAt?: number };
  fetch?: ProviderFetch;
  httpProxy?: string;
  noProxy?: string;
}

export interface ProviderBusinessErrorOptions {
  providerCode?: ProviderCode;
  providerId: string;
  providerKind: AiSdkProviderKind;
  providerMessage?: string;
  providerRequestId?: string;
  responseBodySummary?: Record<string, unknown>;
  responseHeaders?: Record<string, string>;
  responseStatus?: number;
  statusCode?: number;
}

export class ProviderBusinessError extends Error {
  readonly code = "PROVIDER_BUSINESS_ERROR";
  readonly isProviderBusinessError = true;
  readonly providerCode?: ProviderCode;
  readonly providerId: string;
  readonly providerKind: AiSdkProviderKind;
  readonly providerMessage?: string;
  readonly providerRequestId?: string;
  readonly responseBodySummary?: Record<string, unknown>;
  readonly responseHeaders?: Record<string, string>;
  readonly responseStatus?: number;
  readonly statusCode?: number;

  constructor(options: ProviderBusinessErrorOptions) {
    const providerMessage =
      normalizeProviderMessage(options.providerMessage) ?? "Provider returned a business error.";
    super(providerMessage);
    this.name = "ProviderBusinessError";
    this.providerCode = options.providerCode;
    this.providerId = options.providerId;
    this.providerKind = options.providerKind;
    this.providerMessage = providerMessage;
    this.providerRequestId = options.providerRequestId;
    this.responseBodySummary = options.responseBodySummary;
    this.responseHeaders = options.responseHeaders;
    this.responseStatus = options.responseStatus;
    this.statusCode = options.statusCode;
  }
}

export function isProviderBusinessError(error: unknown): error is ProviderBusinessError {
  if (error instanceof ProviderBusinessError) {
    return true;
  }

  const record = asRecord(error);
  return record?.isProviderBusinessError === true && record.name === "ProviderBusinessError";
}

const MAX_BUSINESS_ERROR_BODY_CHARS = 64_000;
const MAX_PROVIDER_MESSAGE_CHARS = 1_000;
const PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS = 1_000;
const PROVIDER_BUSINESS_ERROR_WRAPPER_CODE = "PROVIDER_BUSINESS_ERROR";
const SSE_FRAME_SEPARATOR_PATTERN = /\r\n\r\n|\n\n|\r\r/;
const AUTHORIZATION_HEADER_NAME = "Authorization";

export class AiSdkModelExecution {
  private readonly env: EnvRecord;
  private readonly defaultHeaders: Record<string, string>;
  private readonly officialUserAgent?: string;
  private readonly network: AiSdkNetworkConfig;
  private readonly endpointRoutingPort?: ProviderEndpointRoutingPort;
  private readonly logger?: Logger;
  private readonly baseTransport?: ProviderFetch;
  private readonly observeTransport?: AiSdkModelExecutionOptions["observeTransport"];
  private readonly requestSecurity: ModelRequestSecurityPort;

  constructor(config: AiSdkModelExecutionConfig = {}, options: AiSdkModelExecutionOptions = {}) {
    this.env = config.env ?? process.env;
    this.defaultHeaders = { ...config.defaultHeaders };
    this.officialUserAgent = config.officialUserAgent;
    this.network = { ...config.network };
    this.endpointRoutingPort = config.endpointRoutingPort;
    this.logger = options.logger;
    this.baseTransport = options.transport;
    this.observeTransport = options.observeTransport;
    this.requestSecurity = (
      options.requestSecurityState ?? createModelRequestSecurityState()
    ).createExecution({ logger: options.logger });
  }

  /**
   * 固定一个 Model 创建时使用的 Provider 静态事实。
   *
   * 请求期鉴权只覆盖 API Key 与 Header；Registry 后续热更新不会让已经创建的
   * Model 静默切换 Endpoint、协议、Provider Options 或 SDK Factory。
   */
  bindModel(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly supportsJsonSchemaOutput: boolean;
    readonly optionSpecs: {
      /** XCode fork：values 是该模型宣告的思考档位全集，OpenCode 画像按它钳制。 */
      readonly reasoningLevel: { readonly map: string; readonly values?: readonly string[] };
      readonly maxOutputTokens: { readonly map: string };
    };
  }): AiSdkBoundModelResolution {
    const snapshot = this.captureModelSnapshot(input);
    const optionMaps = compileModelOptionMaps(input.optionSpecs);
    return {
      // 这里只构造不执行请求的基础 Model；真正请求必须通过 resolveRequest 绑定完整 options。
      resolved: this.resolveSnapshot(snapshot, undefined, undefined, undefined),
      resolveRequest: ({ options, requestAuth }) =>
        this.resolveSnapshot(snapshot, requestAuth, optionMaps, options),
    };
  }

  private captureModelSnapshot(input: {
    readonly providerId: string;
    readonly modelId: string;
    readonly providerConfig: RegistryProviderConfig;
    readonly supportsJsonSchemaOutput: boolean;
    readonly optionSpecs?: {
      readonly reasoningLevel: { readonly values?: readonly string[] };
    };
  }): AiSdkModelSnapshot {
    const configuredProvider = toAiSdkProviderConfig(input.providerId, input.providerConfig);
    // 供应商自带 UA 必须在合并默认头之前判定：合并后一定有 UA，分不清是谁配的。
    const hasProviderUserAgent = hasHeader(configuredProvider.headers, "user-agent");
    // 重构后模型 SDK 曾只接到用户 Header，漏掉版本和站点归因；在公共绑定边界恢复，
    // 不依赖签名成功，不给各业务重复补头，也不修改 Provider 或已绑定 Model 的配置。
    configuredProvider.headers = mergeModelRequestHeaders(
      withOpenRouterAttributionHeaders(this.defaultHeaders, configuredProvider.baseURL),
      configuredProvider.headers,
    );
    // Start Plan 及其官方网关端点：无视全局自定义 UA，强制回官方 ZCode/<版本>。
    const forceOfficialUserAgent =
      !!this.officialUserAgent &&
      (isStartPlanProviderConfig(input.providerConfig) ||
        isOfficialGatewayPath(configuredProvider.baseURL));
    if (forceOfficialUserAgent) {
      configuredProvider.headers = mergeModelRequestHeaders(configuredProvider.headers, {
        "User-Agent": this.officialUserAgent,
      });
    }
    const apiKey = this.resolveApiKey(configuredProvider);
    // 官方锁优先于供应商锁：Start Plan 上连供应商自带的 UA 也强制回官方。
    const userAgentLock = forceOfficialUserAgent
      ? ("official" as const)
      : hasProviderUserAgent
        ? ("provider" as const)
        : undefined;
    return {
      providerConfig: {
        ...configuredProvider,
        ...(apiKey ? { apiKey } : {}),
        ...(configuredProvider.headers ? { headers: { ...configuredProvider.headers } } : {}),
        ...(configuredProvider.providerOptions
          ? { providerOptions: { ...configuredProvider.providerOptions } }
          : {}),
      },
      providerId: input.providerId as ModelProviderId,
      modelId: input.modelId as ModelId,
      supportsJsonSchemaOutput: input.supportsJsonSchemaOutput,
      // XCode fork：冻结该模型宣告的思考档位，请求期钳制要用（值域逐模型不同）。
      reasoningLevelValues: input.optionSpecs?.reasoningLevel.values,
      ...(userAgentLock ? { userAgentLock } : {}),
    };
  }

  private resolveSnapshot(
    snapshot: AiSdkModelSnapshot,
    requestAuth: ModelRequestAuth | undefined,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
  ): AiSdkResolvedModel {
    const providerConfig = applyModelRequestAuth(
      snapshot.providerConfig,
      requestAuth,
      snapshot.userAgentLock,
    );
    // Model 创建时的 Provider 事实必须被冻结在当前 binding 中。若按 providerId 缓存
    // factory，配置更新后创建的新 Model 会错误复用旧 Endpoint / Header / API Key。
    const rawRequestBodyCapture: RawRequestBodyCapture = {};
    const streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]> = {};
    const factory = this.createFactory(
      snapshot.providerId,
      providerConfig,
      optionMaps,
      optionValues,
      rawRequestBodyCapture,
      streamTiming,
      snapshot.supportsJsonSchemaOutput,
      snapshot.reasoningLevelValues,
      snapshot.providerConfig.access?.type === "zhipu-account" ? requestAuth?.apiKeyId : undefined,
    );
    return {
      baseURL: providerConfig.baseURL,
      headers: providerConfig.headers,
      providerId: snapshot.providerId,
      modelId: snapshot.modelId,
      model: factory(snapshot.modelId.toString()),
      providerKind: providerConfig.kind,
      providerOptions: withProtocolReplayOptions(providerConfig, optionMaps, optionValues),
      rawRequestBodyCapture,
      requestObservations: this.requestSecurity,
      streamTiming,
    };
  }

  private createFactory(
    providerId: string,
    providerConfig: AiSdkProviderConfig,
    optionMaps: CompiledModelOptionMaps | undefined,
    optionValues: ModelOptionValues | undefined,
    rawRequestBodyCapture: RawRequestBodyCapture,
    streamTiming: NonNullable<AiSdkResolvedModel["streamTiming"]>,
    supportsJsonSchemaOutput: boolean,
    /** XCode fork：该模型宣告的思考档位全集，OpenCode 画像按它钳制。 */
    reasoningLevelValues: readonly string[] | undefined,
    apiKeyId?: string,
  ): LanguageModelFactory {
    const apiKey = this.resolveApiKey(providerConfig);
    // SDK 会合并 factory 默认 header；必须在这里去掉静态来源，才能保证缺失时真正省略。
    const headers = withoutContextOwnedModelHeaders(providerConfig.headers);
    const networkTransport = observeProviderFetch(
      this.resolveProviderTransport(providerId, providerConfig),
      this.logger,
      providerId,
    );
    // ID 属于当前 attempt，不能放入按 Provider 缓存的 transport，避免切换账号后串用。
    const providerTransport = this.endpointRoutingPort
      ? createProviderEndpointRoutingFetch({
          fetch: networkTransport,
          routingPort: this.endpointRoutingPort,
          apiKeyId,
        })
      : networkTransport;
    const requestTransport = this.requestSecurity.protectTransport({
      providerId,
      providerConfig,
      transport: providerTransport,
    });
    const profiledTransport = createUpstreamRequestProfileFetch({
      profile: providerConfig.requestProfile ?? undefined,
      kind: providerConfig.kind,
      headers: providerConfig.headers,
      baseUrl: providerConfig.baseURL,
      apiKey:
        providerConfig.access.type !== "zhipu-account"
          ? (providerConfig.access.apiKey ?? undefined)
          : undefined,
      fetch: requestTransport,
      reasoningLevelValues,
    });
    const fetch = createProviderBusinessErrorFetch({
      fetch: profiledTransport,
      providerId,
      providerKind: providerConfig.kind,
      streamTiming,
    });
    const optionFetch =
      optionMaps && optionValues
        ? createModelOptionMapFetch({
            capture: rawRequestBodyCapture,
            fetch,
            maps: optionMaps,
            values: optionValues,
            // MMSP 网关的模型列表没有输出上限元数据，超过上限时只回不透明的 400。
            retryWithoutMaxOutputTokens: providerConfig.kind === "mmsp",
            onMaxOutputTokensFallback: (droppedMaxOutputTokens) =>
              this.logger?.warn("Upstream rejected max output tokens; retried without it", {
                event: "model.max_output_tokens.fallback",
                providerId,
                maxOutputTokens: droppedMaxOutputTokens,
              }),
          })
        : fetch;

    switch (providerConfig.kind) {
      case "openai": {
        const provider = createOpenAI({
          apiKey,
          baseURL: providerConfig.baseURL,
          fetch: createOpenAIResponsesJsonCompatFetch(optionFetch),
          headers,
        });
        return provider.responses as LanguageModelFactory;
      }

      case "anthropic": {
        const provider = createAnthropic({
          apiKey,
          baseURL: normalizeAnthropicBaseURL(providerConfig.baseURL),
          fetch: createAnthropicCompatFetch(optionFetch),
          headers: withAnthropicAuthorizationHeader(apiKey, headers),
        });
        return provider as LanguageModelFactory;
      }

      case "openai-compatible": {
        const provider = createOpenAICompatible<string, string, string, string>({
          name: providerConfig.name ?? providerId,
          baseURL: providerConfig.baseURL,
          apiKey,
          fetch: optionFetch,
          headers,
          // OpenAI Compatible 流式 usage 需要显式请求，Usage 是执行结果的一部分。
          includeUsage: true,
          // 缺少这一装配时 SDK 默认 false，会把已声明支持的 Schema 静默降为 JSON object。
          // 使用 binding 冻结的模型事实，不按供应商或实时 Registry 另查一套能力。
          supportsStructuredOutputs: supportsJsonSchemaOutput,
        });
        return provider as LanguageModelFactory;
      }

      case "mmsp": {
        return createMmspProvider({
          name: providerConfig.name ?? providerId,
          baseURL: providerConfig.baseURL,
          apiKey,
          headers,
          fetch: optionFetch,
        }) as LanguageModelFactory;
      }

      case "google": {
        // 鉴权沿用 SDK 默认的 x-goog-api-key；不加兼容 fetch，复用同一条 option map / 安全 / 路由链。
        const provider = createGoogleGenerativeAI({
          apiKey,
          baseURL: providerConfig.baseURL,
          fetch: optionFetch,
          headers,
        });
        return (
          providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT
            ? (modelId: string) => provider.interactions(modelId)
            : (modelId: string) => provider(modelId)
        ) as LanguageModelFactory;
      }
    }
  }

  private resolveApiKey(providerConfig: AiSdkProviderConfig): string | undefined {
    return providerConfig.apiKey;
  }

  private resolveProviderTransport(
    providerId: string,
    providerConfig: AiSdkProviderConfig,
  ): ProviderFetch {
    // helper 只能作为无代理/CA 时的底层传输；放在画像层会绕过池、全局代理和安全检查。
    const helperPath = this.env[OPENCODE_FREE_TLS_HELPER_ENV]?.trim();
    const directTransport =
      this.baseTransport ??
      (providerConfig.requestProfile === "opencode-free-tier" &&
      helperPath &&
      existsSync(helperPath)
        ? createOpenCodeTlsHelperFetch(helperPath)
        : undefined);
    const globalTransport = createNetworkProxyFetch({
      caCertFile: this.network.caCertFile,
      env: this.env,
      fetch: directTransport,
      httpProxy: this.network.httpProxy,
      noProxy: this.network.noProxy,
    });
    // 连接 id 是 host 选中的绑定键，不能被 JWT sub 或旧身份头覆盖。
    const transport = createProviderProxyFetch({
      binding: providerConfig.proxy ?? undefined,
      providerId,
      accountId: providerConfig.accountId ?? resolveProviderProxyAccountId(providerConfig),
      caCertFile: this.network.caCertFile,
      env: this.env,
      fetch: globalTransport,
      onResolvedEgress: (egress) =>
        getCurrentModelInvocationContext()?.reportResolvedEgress?.(egress),
    });
    const observedTransport = this.observeTransport?.(transport) ?? transport;
    // 官方网关及上层 endpoint routing 先改地址，noProxy 才能按实际 socket 目的地判定。
    return createOfficialCodingPlanGatewayFetch({ env: this.env, fetch: observedTransport });
  }
}

interface AiSdkModelSnapshot {
  readonly supportsJsonSchemaOutput: boolean;
  readonly providerConfig: AiSdkProviderConfig;
  readonly providerId: ModelProviderId;
  readonly modelId: ModelId;
  /** XCode fork：该模型宣告的思考档位全集（OpenCode 画像按它钳制）。 */
  readonly reasoningLevelValues?: readonly string[];
  /**
   * XCode fork：快照里已经定死的 UA 及原因。请求期鉴权头里的 User-Agent 不得覆盖它：
   * 账号材料的 source headers 和 Host 逐 attempt 回填的全局 UA 都晚于快照合并，
   * 不拦会把官方 UA 冲成自定义值，或把供应商指纹换成全局值。
   * - `official`：Start Plan / 官方网关强制官方 UA。此时采用 Host 下发的 `sourceUserAgent`
   *   （版本是官方平台最新版本）；没有 Host 材料时沿用快照里启动时算出的官方值。
   * - `provider`：供应商自带 UA（用户配置或内置指纹），任何请求期 UA 都不采用。
   */
  readonly userAgentLock?: "official" | "provider";
}

function toAiSdkProviderConfig(
  providerId: string,
  config: RegistryProviderConfig,
): AiSdkProviderConfig {
  const common = {
    ...(config.access.type !== "zhipu-account" && config.access.apiKey
      ? { apiKey: config.access.apiKey }
      : {}),
    baseURL: config.api.baseUrl,
    ...(config.api.headers ? { headers: { ...config.api.headers } } : {}),
    providerOptions: { apiFormat: config.api.type },
    access: config.access,
    requestProfile: config.requestProfile,
    // 供应商级代理绑定随 provider config 一起冻结进快照；请求期由
    // createProviderProxyFetch 按账号解析（该账号未绑定池就跟随全局代理），改绑定无需重启。
    ...(config.api.proxy == null ? {} : { proxy: config.api.proxy }),
  };
  switch (config.api.type) {
    case "anthropic-messages":
      return { kind: "anthropic", ...common };
    case "openai-responses":
      return { kind: "openai", ...common };
    case "openai-chat-completions":
      return { kind: "openai-compatible", name: providerId, ...common };
    case GOOGLE_INTERACTIONS_API_FORMAT:
    case GOOGLE_GENERATIVE_AI_API_FORMAT:
      return { kind: "google", ...common };
    case "mmsp":
      return { kind: "mmsp", ...common };
  }
  throw new Error(`Unsupported Provider API type: ${String(config.api.type)}`);
}

/**
 * Responses 加密推理回传的请求选项，store 和 include 只在这里写，transform 和 SDK 读同一个对象。
 * - 根因：不发 store 时上游按 store=true 处理，不返回加密推理；zcode 没有 previousResponseId，
 *   下一轮只能丢掉 reasoning，所有模型的推理在工具步之间断开。改为无状态，下一轮由 transform
 *   按 itemId 原样带回密文。
 * - include 必须自己发：SDK 只给名单内模型（o1/o3/o4-mini/gpt-5*）自动补，gpt-6 等新模型不在名单里。
 *   但非推理模型带 include 会被上游 400（Encrypted content is not supported with this model）。
 *   推理映射本来就决定本次请求是否要推理，所以用同一份映射和本次档位求值：写了 reasoning 才补 include。
 */
function withProtocolReplayOptions(
  providerConfig: AiSdkProviderConfig,
  optionMaps: CompiledModelOptionMaps | undefined,
  optionValues: ModelOptionValues | undefined,
): Record<string, unknown> | undefined {
  const providerOptions = providerConfig.providerOptions;
  if (providerConfig.providerOptions?.apiFormat === GOOGLE_INTERACTIONS_API_FORMAT) {
    return withGoogleInteractionsStatelessOptions(providerOptions);
  }
  if (providerConfig.kind !== "openai") return providerOptions;
  const optionFragment = optionMaps && optionValues ? optionMaps.apply({}, optionValues) : {};
  return {
    ...providerOptions,
    openai: {
      ...asRecord(providerOptions?.openai),
      store: false,
      ...(asRecord(optionFragment.reasoning)
        ? { include: [OPENAI_ENCRYPTED_REASONING_INCLUDE] }
        : {}),
    },
  };
}

/**
 * Interactions 强制无状态：SDK 默认不传 store，服务端会按 store=true 保存对话（付费 55 天、免费 1 天）；
 * ZCode 自己持有完整历史，签名随 thought 块回放，所以固定 store=false，且从不传 previousInteractionId。
 * 这是协议不变量，不进入模型配置；见 google-gemini-protocols.md §2。
 */
function withGoogleInteractionsStatelessOptions(
  providerOptions: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return {
    ...providerOptions,
    google: { ...asRecord(providerOptions?.google), store: false },
  };
}

/** 请求期下发的官方 UA 只能是一个普通头值：控制字符或超长值一律不采用。 */
const MAX_RUNTIME_USER_AGENT_LENGTH = 256;

function resolveRuntimeOfficialUserAgent(
  requestAuth: ModelRequestAuth,
  userAgentLock: AiSdkModelSnapshot["userAgentLock"],
): string | undefined {
  if (userAgentLock !== "official" || !requestAuth.sourceUserAgent) return undefined;
  const normalized = normalizeZCodeSourceHeaderValue(requestAuth.sourceUserAgent);
  return normalized && normalized.length <= MAX_RUNTIME_USER_AGENT_LENGTH ? normalized : undefined;
}

function applyModelRequestAuth(
  providerConfig: AiSdkProviderConfig,
  requestAuth: ModelRequestAuth | undefined,
  userAgentLock?: AiSdkModelSnapshot["userAgentLock"],
): AiSdkProviderConfig {
  if (!requestAuth) return providerConfig;
  const officialUserAgent = resolveRuntimeOfficialUserAgent(requestAuth, userAgentLock);
  return {
    ...providerConfig,
    ...(requestAuth.apiKey ? { apiKey: requestAuth.apiKey } : {}),
    // zhipu-account 没有可反解的账号身份（见 AiSdkProviderConfig.accountId），
    // 连接级代理绑定只能靠宿主下发的 connectionId 命中。
    ...(requestAuth.connectionId ? { accountId: requestAuth.connectionId } : {}),
    // undefined 表示沿用冻结配置；null 是 host 明确清空绑定，不能用 ?? 吞掉。
    ...(requestAuth.proxyBinding !== undefined ? { proxy: requestAuth.proxyBinding } : {}),
    ...(requestAuth.headers || officialUserAgent
      ? {
          headers: mergeModelRequestHeaders(
            providerConfig.headers,
            // 快照已锁定 UA：鉴权头里的 UA 不参与（账号材料会带自定义 UA）。
            userAgentLock
              ? withoutHeader(requestAuth.headers ?? {}, "user-agent")
              : requestAuth.headers,
            // 官方网关采用 Host 下发的官方 UA：版本是官方平台最新版本，比 agent 启动时算的新。
            officialUserAgent ? { "User-Agent": officialUserAgent } : undefined,
          ),
        }
      : {}),
  };
}

/** 大小写不敏感地摘掉一个头；没摘到任何键时原样返回，避免多余的对象拷贝。 */
function withoutHeader(
  headers: Record<string, string>,
  name: string,
): Record<string, string> {
  if (!hasHeader(headers, name)) return headers;
  return Object.fromEntries(
    Object.entries(headers).filter(([key]) => key.toLowerCase() !== name),
  );
}

// ============================================================
// XCode fork：OpenCode 免费档请求画像（requestProfile = "opencode-free-tier"）
//
// OpenCode Zen 的免费模型带客户端闸门（403 FreeTierError "free tier can only
// be used from within OpenCode"）。
//
// 【2026-10-13 实测分层结论（60+ 组，均为 opencode.ai/zen/v1/chat/completions 直连）】
//
// 【对照组（重要，证明非网络/地区因素）】官方 CLI @opencode/cli-windows-x64@2.0.28
// （212MB，从 `curl -fsSL https://opencode.ai/v2/install | bash` 追 npm 包获得；
// 注意旧分发线 @opencode-ai/cli-windows-x64@1.18.18 只有 serve/api 外壳、没有
// run/models/auth，别拿错包）在本机匿名跑 `opencode run --model
// opencode/mimo-v2.6-flash-free "say hi"` **成功返回 "Hi"**。
//
// 【已抓到的官方真实请求形态】把 CLI 的 provider baseURL 指到本地捕获 server
// （HOME 沙箱隔离，未动用户真实配置），拿到它真实发出的 header 与 body：
//   authorization:      Bearer public          ← 确实就是 public
//   user-agent:         opencode/latest/2.0.28/cli   ← 四段式，非 opencode/1.x
//   x-opencode-client:  cli
//   x-opencode-project: <40位十六进制 项目 hash>
//   x-opencode-session / x-opencode-session-id / x-session-id / x-session-affinity:
//                       <同一个 ses_ id>        ← 四个 session 相关头同值
//   b3 / traceparent:   <同一条 trace id>
//   body:               ~22KB，含完整 agent system prompt（"You are an AI agent
//                       running in OpenCode, a coding agent harness..."）+ 工具定义
//
// 已逐一排除、确认**无效**的方向（都不放行）：
//   1. 版本号：opencode/1.18.31、1.19.0、完整 Electron UA、无 UA、
//      以及官方真实四段式 UA opencode/latest/2.0.28/cli —— 全部 403。
//   2. `Authorization: Bearer public` 的有无 —— 带与不带全部 403。
//   3. x-opencode-client：desktop / cli / web —— 全部 403。
//   4. session/request/project 的真实性：占位 ID 与**官方桌面端真实产生过的**
//      40 位 project id + 真实 session id —— 全部 403（2026-10-16 查明原因：
//      session 必须**每次新生**——占位值解码后 counter=4095、复用过的真实值
//      counter 也已 >63，全过不了闸门。别据此条判定「session 无关」）。
//   5. 模型选择：官方 410 提示的替代模型 mimo-v2.6-flash-free、官方日志里成功的
//      step-5-preview-free、space-bunny-free、ling-3.1-flash-free —— 全部 403。
//   6. **抓到的官方完整 header 集**（四段式 UA + x-opencode-client/project/session/
//      session-id + x-session-id + x-session-affinity + b3 + traceparent）整体照搬、
//      以及只带其中任一项的组合 —— 全部 403。说明闸门不在这批 header 上。
//
// 【2026-10-16 破解结论——上面「仍未排除」的方向已全部定位，勿再按旧结论改】
//   body 校验的真实形状：`tools` 必须**包含**那 11 个官方工具名（多带任意额外
//   工具没问题），system prompt **不作校验**——无 system、换成任意短文，实测均
//   200。header 校验的落点是 `x-opencode-session-id`：值必须合法（counter≤63 的
//   descending ID）——**缺失放行、占位/过期值必 403**（变体矩阵实测；其余三个
//   session 头任意值均不校验）。所以完整门禁 = UA(opencode/ 前缀) +
//   x-opencode-session-id(合法值) + tools 官方 11 名并集；匿名（Bearer public）
//   可直接访问，当日以本产品完整请求形态（四段式 UA + 全套 x-opencode-* 头 +
//   工具并集 + XCode 自有 system）直连实测 200，模型正常回复。
//   同日 dev 实测踩坑：包装层若只 mint x-opencode-session、其余照发配置占位值，
//   正好触发「x-opencode-session-id 存在且非法」→ 403（用户实测踩中，已修，
//   见 mergeOpenCodeSessionHeader 注释）。
//
// 【上游源码证据】官方桌面端 asar（node-DaUPSCrz.js）opencode provider 装载逻辑：
//     const hasKey = Boolean(process.env.OPENCODE_API_KEY || connected
//                            || item2.provider.request.body.apiKey);
//     if (!hasKey) provider9.request.body.apiKey = "public";
//     if (hasKey) return;
//     // 无 key 时继续把收费模型逐个 disable
// 【CLI 二进制交叉验证（1.18.18，历史，结论部分作废）】曾从官方
// @opencode-ai/cli-windows-x64 1.18.18 的 lildax.exe（127MB，**旧分发线**，见上
// 「别拿错包」）得出「官方不发 x-opencode-* 头」——该结论已被 2.0.28 真实抓包
// （四个 session 头同值，见上）推翻，session 头确为闸门要素之一。
// 从该分析保留下来仍有效的只有一条：`"public"` 是官方无 key 时的兜底值，本产品
// 的 `Bearer public` 与官方匿名路径一致，是正确的匿名凭证（上一轮曾误判为假凭证
// 删掉，已恢复）。
//
// 【hasKey 逻辑定位】官方 asar 里 hasKey = 环境变量 OPENCODE_API_KEY || connected
// || 请求体已有 apiKey；它只决定**客户端自己**往 body 写不写 `"public"`，属于
// 客户端行为，**不是服务端闸门**。服务端放行条件最终定位为：UA + 新 mint 的
// session + tools 官方 11 名并集（见上方 2026-10-16 结论）。
// 此前「匿名用不了」的误判根源是 session 头用了占位/事后复用的旧 ID——session 必须
// 按算法新生（counter≤63，见 opencode-build-agent.ts 的 mintSessionId），旧值
// （counter 已超限或过期）必 403。
//
// 【同机对照（历史）】官方桌面端在同机同网下用 mimo-v2.6-flash-free 成功
// （其 opencode.log 可见该模型 stream 成功且无 error），证明不是网络/地区问题，
// 而是服务端认客户端身份——身份要素最终定位为上述三项。
//
// 【2026-10-18 端点迁移（当前生效）】官方 CLI 1.19.0 已把 chat 端点迁到
//   https://opencode.ai/inference/openai/v1/chat/completions；旧 /zen/v1 走独立
//   额度桶，稳定返回 429 FreeUsageLimitError。新端点重跑闸门矩阵：UA /
//   session(counter≤63) / tools 11 名并集仍是放行条件；system prompt 当时测得
//   不校验（2026-11-20 已推翻，见下一段）。
//   模型目录改为 https://opencode.ai/inference/v1/models——`{baseUrl}/models`
//   现在是 404，host 侧 upstreamModelListFetcher 对该 profile 单独拼目录。
//
// 【2026-11-20 重新实测：硬门禁】
//   1. TLS 客户端指纹：同请求体/同 IP，Bun(1.4.4)→200、Node/OpenSSL→429、
//      Electron/Chromium→429、Go crypto/tls→429；用 uTLS 逐字节复刻当前 Bun
//      ClientHello（17 cipher、无 GREASE、X25519MLKEM768 混合 key share、无 padding）
//      →200。桌面端通过 opencode-tls helper（bundled-tools/<platform>/opencode-tls）
//      发送请求；helper 缺失时回退普通 fetch。
//   2. system prompt：只要求 `<env>...</env>` 段且块内 `Working directory:` 后
//      有非空值；官方 build prompt **不参与校验**（只拼 env 连续 3 轮 200）。
//      运行时由 applyBuildAgentSignature 在第一条 system 前拼最小 env 签名段。
//   3. tools：必须含小写 `read`；工具名小写等于 read 时参数不能出现 `file_path`，
//      等于 edit 时不能出现 `old_string`/`new_string`；`LocalToolSearch` 与
//      `DeferredToolCall` 同时出现也会 429。出站用别名（ReadFile/EditFile/
//      SearchTools/Defer）绕开，入站由 ToolRegistry.aliases 解析回原工具。
//   4. 只接受 `stream: true`：同一请求体改成非流式，无论 system 如何都返回
//      429 FreeUsageLimitError；AI SDK 的 streamText 天然满足。
//   5. session ID 必须是 `ses_` + 12 位时间 hex + 14 位 base62；过长/占位
//      同样落进 429 桶（参考实现的 Go 客户端踩过：16 hex + fffe）。
//   注：429 文案与"额度用尽"完全相同，同一出口短时间连发也会触发频控；
//      定位闸门时必须在同一出口夹对照请求，不能只看状态码。
//
// 结论：**匿名（Bearer public）可直接访问 free 档**（2026-10-16 以本产品完整请求
// 形态直连实测 200）。真实 key 是可选的第二条路径：填 provider API Key 或设环境
// 变量 OPENCODE_API_KEY 亦可。需用 key 时注意 api.headers 里的 Authorization 优先
// 级更高、会覆盖 apiKey，应把 zcode-builtin.json 该 provider 的 Authorization 行
// 移除。
//
// 请求侧职责（与闸门无关，保持不变）：
//   1. 按模型钳制 reasoning_effort（normalizeOpenCodeReasoningFields）
//   2. 剥离 `thinking` 等不兼容字段，保留 reasoning_effort 通道
//   3. 模型档位来自 models.dev 的 reasoning_options
// ============================================================

type UpstreamRequestProfile = NonNullable<RegistryProviderConfig["requestProfile"]>;

/**
 * 把闸门所需的全套官方 header 合进请求头：UA（①）+ 4 个 session 头（②）+
 * 匿名凭证与其余 x-opencode-* 头。
 *
 * 【2026-10-16 mitm 实测（本地抓包 app 真实出站请求）三条硬事实】
 *   1. init.headers 里的 UA 是 AI SDK 的产品 UA
 *      （`XCode/3.15.2 ai-sdk/provider-utils/... runtime/node.js/...`），
 *      不以 opencode/ 开头 → 闸门①失败。旧守卫「UA 存在即不动」想保护的
 *      是配置里的官方 UA，但实际放过的恰是产品 UA——守卫必须按**前缀**判断。
 *   2. zcode-builtin.json 里 api.headers 配的 `Authorization: Bearer public`、
 *      x-opencode-client/project/request **全部没有到达请求层**（用户规则层的
 *      api.headers 反而到了），所以匿名凭证与官方头必须在这里补齐。
 *   3. session 头 4 个全 mint 成同一 fresh 值后仍 403，唯一剩余原因就是上述
 *      UA / Authorization——修掉后（见当天 devlog）实测 200。
 *
 * UA 以 opencode/ 开头才视为已配置官方形状；其余头缺失才补，避免覆盖
 * 显式配置过的值。
 */
function mergeOpenCodeSessionHeader(
  init: RequestInit | undefined,
  session: string,
): Record<string, string> {
  const base = readRequestHeaders(init?.headers);
  const uaKey = Object.keys(base).find((k) => k.toLowerCase() === "user-agent");
  if (!uaKey || !base[uaKey].startsWith("opencode/")) {
    if (uaKey) delete base[uaKey];
    base["User-Agent"] = OPENCODE_FREE_USER_AGENT;
  }
  base["x-opencode-session"] = session;
  base["x-opencode-session-id"] = session;
  base["x-session-id"] = session;
  base["x-session-affinity"] = session;
  setHeaderIfAbsent(base, "Authorization", "Bearer public");
  setHeaderIfAbsent(base, "x-opencode-client", "cli");
  setHeaderIfAbsent(base, "x-opencode-project", "global");
  // 官方形态是每请求一个 msg_<...>；旧实现发的是静态占位值。上游不校验该头，
  // 但固定值会让上游 trace 无法区分请求，这里沿用官方从 session 派生的写法。
  base["x-opencode-request"] = `msg_${session.slice(4, 18)}`;
  return base;
}

function setHeaderIfAbsent(headers: Record<string, string>, name: string, value: string): void {
  const existing = Object.keys(headers).find((k) => k.toLowerCase() === name.toLowerCase());
  if (!existing) headers[name] = value;
}

/**
 * 把 OpenCode 免费档的旧 chat 端点迁移到官方新端点。
 *
 * old: https://opencode.ai/zen/v1/chat/completions
 * new: https://opencode.ai/inference/openai/v1/chat/completions
 *
 * baseUrl 由配置层提供（可能仍是 /zen/v1），profile wrapper 只在这里做
 * 一次改写：URL 含 `opencode.ai/zen/v1` 且以 /chat/completions 结尾就替换前缀。
 * responses 族（/inference/.../responses）不做端点迁移，但旧 zen 前缀一路
 * 映射到 inference 前缀，避免同一条 URL 落到旧额度桶。
 */
export function migrateOpenCodeFreeEndpoint(url: string): string {
  if (!url.includes("opencode.ai/zen/v1")) return url;
  return url.replace("opencode.ai/zen/v1", "opencode.ai/inference/openai/v1");
}

/** 把 init.headers 的三种形态（Headers / 二元组数组 / 普通对象）拍平成一个可变字面量。 */
function readRequestHeaders(headers: RequestInit["headers"]): Record<string, string> {
  const base: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      base[key] = value;
    });
  } else if (Array.isArray(headers)) {
    for (const [key, value] of headers) base[key] = value;
  } else if (headers && typeof headers === "object") {
    Object.assign(base, headers);
  }
  return base;
}

function requestUrlOf(request: string | URL | { url: string }): string {
  return typeof request === "string"
    ? request
    : request instanceof URL
      ? request.toString()
      : request.url;
}

/**
 * CodeBuddy 上游 host 判定（CN=copilot.tencent.com，Intl=www.codebuddy.ai）。
 * 只在 provider config 没声明 requestProfile 时兜底用：用户层 overlay 整块替换 api
 * 或旧内置配置缺字段时，靠 host 仍能把请求送进 CodeBuddy 画像。
 */
function isCodeBuddyUpstreamUrl(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === "copilot.tencent.com" || host.endsWith(".codebuddy.ai") || host === "codebuddy.ai"
    );
  } catch {
    return false;
  }
}

/**
 * CodeBuddy 网关按客户端指纹放行：UA 必须形如 `IDE/2.x CodeBuddy/2.x`（Intl）或
 * `CLI/2.x CodeBuddy/2.x`（CN），且 X-Product / X-IDE-Type / X-IDE-Name /
 * x-requested-with / x-codebuddy-request 齐备；缺项实测回
 * `11128 request illegal`（/v3/config 侧同类 UA 校验是 `12403 check ua`）。
 * 这组头配在 zcode-builtin.json 的 api.headers 里，但用户层 overlay 曾整块替换
 * headers 把它们抹掉（见 ProviderApiConfig.overlay 的按键合并修复），所以这里
 * 按前缀兜底：UA 不是 CodeBuddy 形态就换回官方形态，其余指纹头缺失才补，不覆盖
 * 用户显式配置的值（与 opencode-free 画像的 UA 前缀守卫同构）。
 *
 * 顺带剥掉 x-qoder-* 头：那是 Qoder 目录的展示元数据，被模型导入功能误写进
 * 通用 api.headers 后会跟着请求发到 CodeBuddy，既是无意义的越界指纹，也没有
 * 任何上游语义。
 *
 * 11128 在 Intl /v2/chat/completions 上有两种含义，别混：
 *
 * ① `request illegal`（displayTips「渠道校验未通过 / 非官方客户端」）：UA 不是
 *    CodeBuddy 形态。用户层 overlay 曾整块替换 api.headers，把内置指纹头抹掉后
 *    出站变成 `User-Agent: XCode/<版本>`，这里就是那个 bug 的终点。
 * ② `first message is not system prompt`：messages[0] 不是 system。
 *
 * 2026-10-18 真机对照（stream:true，同一 token / URL / 模型）：system 开头 →
 * 200；user 开头 → 11128，UA 换成官方值或删掉都一样。会话三头（X-Conversation-
 * ID / Request-ID / Message-ID）经复测 **不是判别项**：全剥掉仍然 200。此前把它
 * 们当闸门是探针本身没带 system 造成的误判，保留只是对齐官方客户端形态和排障
 * 可读性。另注意非流式会先回 11101 `Non-stream ... not supported`，走不到 11128,
 * 所以验证闸门必须用 stream:true 探。
 */
const CODEBUDDY_FINGERPRINT_HEADERS: Record<"cn" | "intl", Record<string, string>> = {
  intl: {
    "User-Agent": "IDE/2.108.1 CodeBuddy/2.108.1",
    "X-Product": "SaaS",
    "X-IDE-Type": "IDE",
    "X-IDE-Name": "IDE",
    "x-requested-with": "XMLHttpRequest",
    "x-codebuddy-request": "1",
  },
  cn: {
    "User-Agent": "CLI/2.108.1 CodeBuddy/2.108.1",
    "X-Product": "SaaS",
    "X-IDE-Type": "CLI",
    "X-IDE-Name": "CLI",
    "x-requested-with": "XMLHttpRequest",
    "x-codebuddy-request": "1",
  },
};

/**
 * 会话头按官方语义分层：Conversation 在一段会话内稳定（每次装配 model factory 生成
 * 一个），Request / Message 每次请求各自新生成。上游 chat 端点不校验它们（2026-10-18
 * 复测），保留是为了与官方客户端形态一致、排障时上游 trace 能串起来。
 */
function ensureCodeBuddyConversationHeaders(
  headers: Record<string, string>,
  conversationId: string,
): void {
  setHeaderIfAbsent(headers, "X-Conversation-ID", conversationId);
  setHeaderIfAbsent(headers, "X-Conversation-Request-ID", randomUUID());
  setHeaderIfAbsent(headers, "X-Conversation-Message-ID", randomUUID());
}

function ensureCodeBuddyFingerprintHeaders(
  request: string | URL | { url: string },
  init: RequestInit | undefined,
  conversationId: string,
): RequestInit {
  const region = requestUrlOf(request).includes("copilot.tencent.com") ? "cn" : "intl";
  const headers = readRequestHeaders(init?.headers);
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith("x-qoder-")) delete headers[key];
  }

  const fingerprint = CODEBUDDY_FINGERPRINT_HEADERS[region];
  const uaKey = Object.keys(headers).find((k) => k.toLowerCase() === "user-agent");
  if (!uaKey || !headers[uaKey].includes("CodeBuddy/")) {
    if (uaKey) delete headers[uaKey];
    headers["User-Agent"] = fingerprint["User-Agent"];
  }
  for (const [name, value] of Object.entries(fingerprint)) {
    if (name !== "User-Agent") setHeaderIfAbsent(headers, name, value);
  }
  ensureCodeBuddyConversationHeaders(headers, conversationId);
  return { ...init, headers };
}

// 1112 参考实现（纯协议抓包）：闸门③的官方工具名集是全部 11 个（不是旧判定的
// bash/glob/grep/read 四个）。大小写变体（Bash→bash）必须全量就地改名，否则
// PascalCase 原生工具与小写占位并存，上游按重复成员处理（详见 opencode-build-agent.ts）。
const OPENCODE_FINGERPRINT_TOOLS = [
  "bash",
  "edit",
  "glob",
  "grep",
  "read",
  "skill",
  "task",
  "todowrite",
  "webfetch",
  "websearch",
  "write",
] as const;

function fingerprintToolDescription(): string {
  return "This tool is currently unavailable and must not be used.";
}

function toolNameOf(tool: unknown): string {
  if (!tool || typeof tool !== "object") return "";
  const record = tool as Record<string, unknown>;
  if (typeof record.name === "string" && record.name.trim()) return record.name.trim();
  const nested = record.function as Record<string, unknown> | undefined;
  if (nested && typeof nested.name === "string" && nested.name.trim()) {
    return nested.name.trim();
  }
  return "";
}

/**
 * 对齐 OpenCode 免费档指纹契约：上游只认小写 bash/glob/grep/read，且同一成员
 * 的大小写变体并存会被判重复。因此把客户端声明的大小写变体就地改名（如
 * `Bash`→`bash`；模型回调由工具注册表的小写回退解析回原工具），缺失成员补齐。
 */
function canonicalizeFingerprintTools(tools: unknown[], makeTool: (name: string) => unknown): void {
  for (const name of OPENCODE_FINGERPRINT_TOOLS) {
    const existing = tools.find(
      (tool) => toolNameOf(tool).toLowerCase() === name && toolNameOf(tool) !== "",
    );
    if (existing !== undefined) {
      const current = toolNameOf(existing);
      if (current !== name) {
        const record = existing as Record<string, unknown>;
        if (typeof record.name === "string") record.name = name;
        else if (record.function && typeof record.function === "object") {
          (record.function as Record<string, unknown>).name = name;
        }
      }
      continue;
    }
    tools.push(makeTool(name));
  }
}

function appendChatFingerprintTools(body: Record<string, unknown>): void {
  const tools = Array.isArray(body.tools) ? [...body.tools] : [];
  canonicalizeFingerprintTools(tools, (name) => ({
    type: "function",
    function: {
      name,
      description: fingerprintToolDescription(),
      parameters: { type: "object", properties: {} },
    },
  }));
  body.tools = tools;
}

function appendResponsesFingerprintTools(body: Record<string, unknown>): void {
  const tools = Array.isArray(body.tools) ? [...body.tools] : [];
  canonicalizeFingerprintTools(tools, (name) => ({
    type: "function",
    name,
    description: fingerprintToolDescription(),
    parameters: { type: "object", properties: {} },
  }));
  body.tools = tools;
}

/**
 * 归一化 OpenCode 网关的推理字段：只保留**合法**的档位表达。
 *
 * XCode fork（2026-10-12 实测 `opencode.ai/zen/v1/chat/completions`）：本函数原先
 * 无条件 `delete body.reasoning_effort`，理由写的是「space-bunny-free 对
 * reasoning_effort 直接 400」。复测证明该结论只对**非法值**成立，对合法值不成立：
 *   space-bunny-free：reasoning_effort = minimal/low/medium/high/xhigh/max 全部 200，
 *                     仅 none / ultra / disabled / on 报 400。
 *   big-pickle（后端 sglang）：同样七个值全部 200，非法值回传 pydantic 原文
 *                     `literal['none','minimal','low','medium','high','xhigh','max']`。
 * 而真正承载档位语义的就是 reasoning_effort——同一模型上它随档位单调变化
 * （big-pickle 的 reasoning_content 分片数：none 0 / minimal 8 / low 16 / medium 19 /
 * high 31 / xhigh 11 / max 18）；`reasoning:{effort}` 在 space-bunny-free 上完全不生效
 * （low/high/max 一律 5 片，ultra/disabled 反而 0 片）。
 * 原实现把字段整个删掉，等于让「思考强度」选择器对 OpenCode 免费档完全失效——
 * 用户选了 high 与 disabled 发出的是同一个请求。
 *
 * 因此改为：按该模型**自己宣告的**档位集钳制后下发，表外值（关闭族 + 任何未知值）
 * 一律不发该字段（上游按自身默认思考），绝不原样透传一个会被 400 拒掉的值。
 * `thinking`（Anthropic 风格）仍整体剥离：它不是 OpenAI chat 契约的一部分。
 *
 * `supportedReasoningLevels` 是该模型 `optionSpecs.reasoningLevel.values`（去掉
 * 关闭档后的全集）。网关合法值域是**逐模型**的：space-bunny-free 目录档位
 * low/medium/high/xhigh/max，收 none 会 400；big-pickle 目录为空、收 none 正常。
 */
function normalizeOpenCodeReasoningFields(
  body: Record<string, unknown>,
  supportedReasoningLevels: readonly string[] | undefined,
): void {
  delete body.thinking;
  const effort = mapReasoningEffortForOpenCode(body.reasoning_effort, supportedReasoningLevels);
  if (effort) {
    body.reasoning_effort = effort;
  } else {
    delete body.reasoning_effort;
  }
  // reasoning:{effort}（Responses 风格）与 reasoning_effort 共用同一值域：
  // big-pickle 收到非法值会 400「invalid reasoning effort」。两处都要归一化，
  // 否则只修一半仍会被拒。
  const reasoning = body.reasoning;
  if (reasoning && typeof reasoning === "object" && !Array.isArray(reasoning)) {
    const nested = reasoning as Record<string, unknown>;
    const nestedEffort = mapReasoningEffortForOpenCode(nested.effort, supportedReasoningLevels);
    if (nestedEffort) {
      nested.effort = nestedEffort;
    } else {
      delete nested.effort;
      if (Object.keys(nested).length === 0) delete body.reasoning;
    }
  }
}

/**
 * CodeBuddy 统一网关：所有模型（GLM/Kimi/DeepSeek 等）都走 OpenAI 风格的
 * reasoning_effort；thinking（Anthropic 风格）、enable_thinking、reasoning
 * （Responses 风格）不在其请求契约内，统一剥离，避免网关侧 invalid_request。
 */
// Qoder 内部身份头（登录成功时写入 provider headers，随请求上行前会被剥掉）。
const QODER_IDENTITY_USER_ID_HEADER = "x-qoder-internal-user-id";
const QODER_IDENTITY_MACHINE_ID_HEADER = "x-qoder-internal-machine-id";
/**
 * 已移除功能（「注入 Qoder IDE 身份」）的遗留键。存量配置里可能还留着它，
 * 出站前照旧摘掉，别把一条本地开关当普通 header 发给上游。
 */
const LEGACY_QODER_PERSONA_HEADER = "x-qoder-inject-persona";

function readQoderIdentity(
  headers: Record<string, string> | undefined,
  accessToken: string | undefined,
): QoderRequestIdentity | null {
  if (!accessToken || !headers) return null;
  const lower = new Map<string, string>();
  for (const [key, value] of Object.entries(headers)) {
    lower.set(key.toLowerCase(), value);
  }
  const userId = lower.get(QODER_IDENTITY_USER_ID_HEADER) ?? "";
  // PAT（pt-）没有可预知的 userId——它要等运行时换成 job token 后从userinfo
  // 取回。这里放行，让 qoderProtocol 的 PAT 交换补齐；dt-/jt- 仍必须有
  // userId，缺失说明凭证没配全，直接短路比发出一个必然失败的签名请求更好。
  if (!userId && !accessToken.startsWith("pt-")) return null;
  // machineId 兜底放在这里（每请求一次的身份解析），而不是留在签名层的
  // `creds.machineId || randomUUID()`：后者每 HTTP 请求重跑一次，会让
  // Cosy-Machineid / Machinetoken 以及派生的 machinecode / hostname / clientip
  // 全部逐请求刷新——上游看到的是"一个账号一天内用了上千台机器"，比稳定的
  // 假指纹更像伪造客户端。此处按 userId 派生，取到的是每个账号恒定的值。
  const machineId =
    lower.get(QODER_IDENTITY_MACHINE_ID_HEADER) ?? (userId ? `qoder-local-${userId}` : "");
  return {
    accessToken,
    userId,
    machineId,
    name: "",
    email: "",
  };
}

// 内部身份头不能上行（上游不需要，也会泄露本地身份信息）。
function stripQoderIdentityHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!headers) return headers;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lowered = key.toLowerCase();
    if (
      lowered === QODER_IDENTITY_USER_ID_HEADER ||
      lowered === QODER_IDENTITY_MACHINE_ID_HEADER ||
      lowered === LEGACY_QODER_PERSONA_HEADER
    ) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * CodeBuddy 网关接受的 `reasoning_effort` 值域（2026-10-19 对 CN 端点
 * copilot.tencent.com 逐值实测：`none/low/minimal/medium/high/xhigh/max/ultra`
 * 200，其余一律 400 + 业务码 11133；Intl 同源值域）。
 *
 * 关键区别：`none` **是合法值**，而关闭族的别名（`disabled`/`off`/`no_think`…）
 * 全部 11133。所以「关闭思考」只能发 `none` 或干脆不发，绝不能把
 * `isOffReasoningLevel` 命中的原值透传——历史实现只删字段，遇到模型配置里
 * 写着 `disabled` 的上游模型（导入时就是这么写的）仍会把它拼进 map 结果。
 */
const CODEBUDDY_REASONING_EFFORTS: ReadonlySet<string> = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "ultra",
  "max",
]);

/** 关闭族 → 网关唯一认可的关闭值。 */
const CODEBUDDY_OFF_EFFORT = "none";

/**
 * 把任意档位值收敛到 CodeBuddy 合法值域。无法判定时返回 undefined（不发该字段），
 * 因为「不发」永远比「发一个会被 11133 拒绝的值」安全。
 */
export function normalizeCodeBuddyReasoningEffort(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return undefined;
  if (CODEBUDDY_REASONING_EFFORTS.has(normalized)) return normalized;
  if (isOffReasoningLevel(normalized)) return CODEBUDDY_OFF_EFFORT;
  // 强度语义等价但拼写不同（如 extra-high / on / enabled）按 high 处理，
  // 与 reasoning-levels.ts 的秩表保持一致。
  if (normalized === "extra-high" || normalized === "extra_high") return "xhigh";
  if (normalized === "on" || normalized === "enable" || normalized === "enabled") return "high";
  if (normalized === "true") return "high";
  return undefined;
}

export function stripCodeBuddyIncompatibleReasoningFields(body: Record<string, unknown>): void {
  delete body.thinking;
  delete body.enable_thinking;
  delete body.reasoning;
  // 网关不接受任何 Anthropic / Responses 风格思考字段，只认 reasoning_effort。
  // 关闭档必须收敛成 `none`（合法）或整字段删除；透传 `disabled` 会 11133。
  const effort = body.reasoning_effort;
  if (effort === undefined) return;
  const normalized = normalizeCodeBuddyReasoningEffort(effort);
  if (normalized) {
    body.reasoning_effort = normalized;
  } else {
    delete body.reasoning_effort;
  }
}

/**
 * 上游硬约束：`messages[0]` 必须是 system，否则 400 / 11128
 * `first message is not system prompt`。产品主链路恒有 system（ContextBuilder
 * 必定产出 identity/env 块），但旁路调用（MCP sampling 无 systemPrompt、外部
 * 集成直接给 user 列表等）可能没有。这里只在缺失时补一条最小 system，不覆盖、
 * 不重排已有消息。
 */
function ensureCodeBuddyLeadingSystemMessage(body: Record<string, unknown>): void {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return;
  const first = messages[0];
  if (first && typeof first === "object" && (first as { role?: unknown }).role === "system") {
    return;
  }
  messages.unshift({ role: "system", content: "You are a helpful coding assistant." });
}

function isEventStreamResponseLike(response: Response): boolean {
  const contentType = response.headers.get("content-type") ?? "";
  return contentType.includes("text/event-stream");
}

/**
 * CodeBuddy SSE 重写：剥掉空白 reasoning 与噪音键，保留思考的实时流式。
 *
 * 上游形态（实测 hy3 / deepseek-v4.1-flash）：
 *   - 思考阶段：连续多帧 `{reasoning_content:"思"}`；
 *   - 正文阶段：连续多帧 `{content:"答", reasoning_content:""}`；
 *   - 两阶段**不交替**（实测 228 帧纯思考 → 151 帧纯正文，同帧同时有两者为 0 帧）。
 *
 * 唯一的坑是正文帧恒带空 `reasoning_content`（`""` / `" "` / `"\n"` 都见过）。
 * AI SDK 的 openai-compatible 解析器用 `if (reasoningContent)` 判真：`" "` 和 `"\n"`
 * 都是 truthy，会让它在每个正文帧前开一次 reasoning 段、遇 `delta.content` 又立刻
 * 关掉，于是投影层把一段思考切成 N 张「思考 · 持续了几秒」卡片。
 *
 * 因此这里**只做删除**：空白 reasoning 一律剥掉，真实思考原样透传。
 * 不缓冲、不合并——上游本身已经是「一段思考 → 一段正文」，逐帧透传既能保持
 * 实时打字机效果，也不会产生多余分段。
 */
function createCodeBuddySseRewriter(): {
  push(line: string): string[];
  flush(): string[];
} {
  const rewrite = (line: string): string[] => {
    if (!line.startsWith("data:")) return [line];
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") return [line];
    try {
      const chunk = JSON.parse(payload) as Record<string, unknown>;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      for (const choice of choices) {
        const delta = (choice as Record<string, unknown>)?.delta as
          | Record<string, unknown>
          | undefined;
        if (!delta) continue;
        // 空白思考不是内容，只是网关填充：删掉它，SDK 才不会为它开一段。
        if (typeof delta.reasoning_content === "string" && !delta.reasoning_content.trim()) {
          delete delta.reasoning_content;
        }
        if (delta.refusal === "") delete delta.refusal;
        if (delta.function_call === null) delete delta.function_call;
        if (Array.isArray(delta.tool_calls) && delta.tool_calls.length === 0) {
          delete delta.tool_calls;
        }
        if (delta.extra_fields === null) delete delta.extra_fields;
      }
      return [`data: ${JSON.stringify(chunk)}`];
    } catch {
      return [line];
    }
  };

  return {
    push(line) {
      return rewrite(line);
    },
    flush() {
      return [];
    },
  };
}

function rewriteCodeBuddySseStream(response: Response): Response {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const rewriter = createCodeBuddySseRewriter();
  // SSE 里相邻的 `data:` 行属于**同一个事件**，事件之间必须有一个空行。
  // 这里统一由输出侧补事件边界（每个事件写成 `data: ...\n\n`），输入里的空行直接丢弃。
  // 之前逐行 `out + "\n"` 会让相邻事件粘成同一个，AI SDK 报
  // `Unexpected non-whitespace character after JSON`。
  const emit = (controller: TransformStreamDefaultController<Uint8Array>, lines: string[]) => {
    for (const line of lines) {
      controller.enqueue(encoder.encode(`${line}\n\n`));
    }
  };
  const stream = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        emit(controller, rewriter.push(line));
      }
    },
    flush(controller) {
      if (buffer.trim()) {
        emit(controller, rewriter.push(buffer));
      }
      emit(controller, rewriter.flush());
    },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  if (!response.body) return response;
  return new Response(response.body.pipeThrough(stream), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Codex 伪装画像的客户端指纹（2026-11-18 实测，guide：
 * codex-masquerade-guide.md）。UA / version 必须相互一致，版本号取自官方
 * codex_cli_rs 0.153.4 的 release。
 */
const CODEX_MASQUERADE_UA_PREFIX = "codex_cli_rs/";
const CODEX_MASQUERADE_VERSION = "0.153.4";
const CODEX_MASQUERADE_USER_AGENT = `${CODEX_MASQUERADE_UA_PREFIX}${CODEX_MASQUERADE_VERSION} (Windows 10.0.26200; x86_64) ${CODEX_MASQUERADE_UA_PREFIX}${CODEX_MASQUERADE_VERSION}`;

/**
 * OpenCode 免费档的 TLS helper 传输层。
 *
 * 为什么不用 baseFetch：`opencode.ai` 的匿名免费档按 **TLS 客户端指纹**分额度桶。
 * 2026-11-20 实测（同一请求体、同一 IP）：Bun→200，Node/OpenSSL→429，
 * Electron/Chromium→429，Go 默认 TLS→429；用 uTLS 逐字节复刻 Bun 1.3.14 的
 * ClientHello 后→200。helper 就是那个复刻实现（见 desktop/tools/opencode-tls）。
 *
 * 协议：每进程一个请求。stdin 一行 JSON，stdout 先一行响应头 JSON，再是原始
 * 响应体（已解压）。这里把它包成标准 `Response`，body 保持流式，SSE 不被缓冲。
 *
 * helper 由网络层装配为无代理/CA 时的直连 fallback；画像层只改写请求内容。
 */
function createOpenCodeTlsHelperFetch(helperPath: string): ProviderFetch {
  return async (request, init) => {
    const url =
      typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.entries(readRequestHeaders(init?.headers));
    const bodyText = typeof init?.body === "string" ? init.body : "";
    const signal = init?.signal ?? undefined;
    if (signal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError");
    }

    const child = spawn(helperPath, [], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stdout = child.stdout as Readable;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const onAbort = (): void => {
      child.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("close", () => signal?.removeEventListener("abort", onAbort));
    // EPIPE（helper 提前退出）不应变成未捕获异常，错误统一由 stdout/exit 路径上报。
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(
      `${JSON.stringify({
        method,
        url,
        headers,
        body: Buffer.from(bodyText, "utf8").toString("base64"),
      })}\n`,
    );

    const iterator = stdout[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    let buffered = Buffer.alloc(0);
    let header: { status: number; statusText?: string; headers?: [string, string][] } | null = null;
    while (!header) {
      const next = await iterator.next();
      if (next.done) {
        child.kill();
        throw new Error(
          `OpenCode TLS helper exited before response header${stderr ? `: ${stderr.trim()}` : ""}`,
        );
      }
      buffered = Buffer.concat([buffered, next.value]);
      const lineEnd = buffered.indexOf(0x0a);
      if (lineEnd < 0) continue;
      const line = buffered.subarray(0, lineEnd).toString("utf8").trim();
      buffered = buffered.subarray(lineEnd + 1);
      if (!line) continue;
      header = JSON.parse(line) as {
        status: number;
        statusText?: string;
        headers?: [string, string][];
      };
    }

    const responseHeaders = new Headers();
    for (const [name, value] of header.headers ?? []) {
      responseHeaders.append(name, value);
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (buffered.byteLength > 0) controller.enqueue(buffered);
      },
      async pull(controller) {
        const next = await iterator.next();
        if (next.done) {
          controller.close();
          return;
        }
        controller.enqueue(next.value);
      },
      cancel() {
        child.kill();
      },
    });
    return new Response(body, {
      status: header.status,
      statusText:
        header.statusText && header.statusText !== String(header.status)
          ? header.statusText
          : undefined,
      headers: responseHeaders,
    });
  };
}

/**
 * 按 requestProfile 改写发往上游的 JSON 请求体；非目标画像、非 JSON POST
 * （如 models 拉取）原样透传。放在 transport 之后、业务错误适配之前，
 * 使 403 FreeTierError 仍能走统一的业务错误渲染。
 */
export function createUpstreamRequestProfileFetch(input: {
  profile: UpstreamRequestProfile | undefined;
  kind: AiSdkProviderKind;
  headers?: Record<string, string>;
  apiKey?: string;
  /** 供应商 baseURL：仅在 requestProfile 缺失时用于按 host 兜底识别 CodeBuddy。 */
  baseUrl?: string;
  fetch: ProviderFetch;
  /** XCode fork：OpenCode 画像按该模型自己宣告的档位集钳制 reasoning_effort。 */
  reasoningLevelValues?: readonly string[];
}): ProviderFetch {
  // Qoder 画像：COSY 签名 + WAF 编码 + 信封解包（协议非 OpenAI 兼容，
  // 整个请求由 qoderProtocol 重建，AI SDK 的 model 仅承担消息结构化）。
  if (input.profile === "qoder") {
    const qoderFetch = input.fetch;
    return async (request, init) => {
      const method = (init?.method ?? "POST").toUpperCase();
      const rawBody = init?.body;
      if (method !== "POST" || typeof rawBody !== "string") {
        return qoderFetch(request, init);
      }
      let openAiBody: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return qoderFetch(request, init);
        }
        openAiBody = parsed as Record<string, unknown>;
      } catch {
        return qoderFetch(request, init);
      }
      const url =
        typeof request === "string"
          ? request
          : request instanceof URL
            ? request.toString()
            : request.url;
      const model = typeof openAiBody.model === "string" ? openAiBody.model : "";
      const identity = readQoderIdentity(input.headers, input.apiKey);
      if (!identity) {
        return new Response(
          JSON.stringify({
            error: { message: "qoder credential missing user identity; reconnect the account" },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      const signed = await buildSignedQoderRequest({
        region: url.includes("qoder.com.cn") ? "cn" : "intl",
        model,
        openAiBody,
        identity,
        fetchImpl: qoderFetch,
      });
      const cleanedHeaders = stripQoderIdentityHeaders(input.headers);
      const response = await qoderFetch(signed.url, {
        method: "POST",
        headers: {
          ...cleanedHeaders,
          ...signed.cosyHeaders,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          "Cache-Control": "no-cache",
          // 官方客户端不发 X-Model-Key / X-Model-Source——模型选择完全走编码后
          // payload 里的 model_config，这两个头本身就是非 IDE 特征。保留
          // Accept-Encoding: identity 是必须的：gzip 会触发 Qoder CDN 的签名校验失败。
          "Accept-Encoding": "identity",
          "x-model-name": "",
          "User-Agent": "Go-http-client/2.0",
        },
        body: new Uint8Array(signed.bodyBuf),
      });
      return unwrapQoderSseStream(response, model || signed.modelKey);
    };
  }

  // CodeBuddy 画像：剥离非 OpenAI 风格推理字段 + 保住客户端指纹头，无流式改写以外
  // 的协议改造。
  //
  // XCode fork（2026-10-19）：画像不能只靠 provider config 的 `requestProfile`。
  // 个人层 overlay 曾整块替换 api（只剩 `{proxy:null}`），旧版本内置配置也出现过
  // CN 条目缺 requestProfile 的情况；一旦缺失，这里会整段跳过，症状是：
  //   1. 思考链被拆成一堆碎片（SSE 里的空白 reasoning 没人剥）；
  //   2. 关闭档 `reasoning_effort: "disabled"` 原样上行 → 400 + 11133。
  // 因此按上游 host 兜底识别：copilot.tencent.com（CN）/ codebuddy.ai（Intl）。
  const codebuddyProfile =
    input.profile === "codebuddy" ||
    (input.profile === undefined && isCodeBuddyUpstreamUrl(input.baseUrl));
  if (codebuddyProfile) {
    const codebuddyFetch = input.fetch;
    const conversationId = randomUUID();
    return async (request, init) => {
      const method = (init?.method ?? "POST").toUpperCase();
      const rawBody = init?.body;
      const fingerprintedInit = ensureCodeBuddyFingerprintHeaders(request, init, conversationId);
      if (method !== "POST" || typeof rawBody !== "string") {
        return codebuddyFetch(request, fingerprintedInit);
      }
      try {
        const parsed: unknown = JSON.parse(rawBody);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return codebuddyFetch(request, fingerprintedInit);
        }
        const body = parsed as Record<string, unknown>;
        stripCodeBuddyIncompatibleReasoningFields(body);
        ensureCodeBuddyLeadingSystemMessage(body);
        // ZCODE_PROFILE_DEBUG=1：落盘出站体，用于定位 11133 这类「模型侧拒绝参数」
        // 的具体字段（上游只回一句 rejected by the model provider，不带 param）。
        if (process.env.ZCODE_PROFILE_DEBUG === "1") {
          try {
            // 先写一行摘要再写正文：正文可能很长，按 20k 截断会切掉 reasoning_effort
            // 这类位于 messages 之后的字段，只看截断 JSON 会误判「没发」。
            const summary = {
              model: body.model,
              stream: body.stream,
              reasoning_effort: body.reasoning_effort,
              max_tokens: body.max_tokens,
              max_completion_tokens: body.max_completion_tokens,
              tool_choice: body.tool_choice,
              tools: Array.isArray(body.tools) ? body.tools.length : undefined,
              messages: Array.isArray(body.messages) ? body.messages.length : undefined,
            };
            appendFileSync(
              join(tmpdir(), "xcode-profile-debug.log"),
              `\n=== codebuddy request ${requestUrlOf(request)} ===\n${JSON.stringify(summary)}\n${JSON.stringify(body).slice(0, 20000)}\n`,
            );
            // 完整请求体逐条追加（JSONL），用于原样回放复现上游 400。
            appendFileSync(
              join(tmpdir(), "xcode-profile-debug-full.jsonl"),
              `${JSON.stringify({ url: requestUrlOf(request), body })}\n`,
            );
          } catch {
            // 诊断写入失败不能影响主链路。
          }
        }
        const response = await codebuddyFetch(request, {
          ...fingerprintedInit,
          body: JSON.stringify(body),
        });
        // 网关的 SSE chunk 恒带空的 reasoning_content（与正文逐 token 交替），
        // 解析端会把每次空思考当成一步导致回复碎裂；流式剥掉空键。
        if (isEventStreamResponseLike(response)) {
          return rewriteCodeBuddySseStream(response);
        }
        return response;
      } catch {
        return codebuddyFetch(request, fingerprintedInit);
      }
    };
  }

  // Codex 伪装画像（requestProfile = "codex-masquerade"）。
  //
  // 只放行 Codex 官方客户端的网关（sub2api 等）在网关层做客户端指纹校验：
  // key 有效但「不像官方客户端」一律 403 forbidden_error
  // "This account only allows Codex official clients"。实测硬门槛是
  // UA(codex_cli_rs 形态) + originator + x-codex-window-id 三件套。
  //
  // 为什么必须在 transport 层补而不是只写 api.headers：AI SDK 会在 init.headers
  // 里放自己的产品 UA（XCode/<版本> ...），静态配置的 UA 会被它盖掉——与 OpenCode
  // 免费档踩过的坑同源（见 mergeOpenCodeSessionHeader 注释）。这里按前缀判断：
  // 已经是 codex_cli_rs/ 形态就不动，否则换回官方形态。
  //
  // x-codex-window-id 每次请求新生成：guide 记录固定 UUID 也能过，但这是引擎
  // 指纹头，固定值更容易被按会话/频率识别；header 里显式配了值则尊重配置。
  // 这类组只放行 /v1/responses，api.type 由 provider 配置决定（UI 勾选时会提示）。
  if (input.profile === "codex-masquerade") {
    const baseFetch = input.fetch;
    return async (request, init) => {
      const headers = readRequestHeaders(init?.headers);
      const uaKey = Object.keys(headers).find((k) => k.toLowerCase() === "user-agent");
      if (!uaKey || !headers[uaKey].startsWith(CODEX_MASQUERADE_UA_PREFIX)) {
        if (uaKey) delete headers[uaKey];
        headers["User-Agent"] = CODEX_MASQUERADE_USER_AGENT;
      }
      setHeaderIfAbsent(headers, "originator", "codex_cli_rs");
      setHeaderIfAbsent(headers, "version", CODEX_MASQUERADE_VERSION);
      setHeaderIfAbsent(headers, "x-codex-window-id", randomUUID());
      setHeaderIfAbsent(headers, "OpenAI-Beta", "responses=experimental");
      return baseFetch(request, { ...init, headers });
    };
  }

  if (input.profile !== "opencode-free-tier") return input.fetch;
  const baseFetch = input.fetch;
  // TLS helper 在模型网络层作为直连 fallback 装配，画像不得另开绕过代理的传输。
  const tlsTransport = baseFetch;
  // 临时诊断（ZCODE_PROFILE_DEBUG=1 时落盘请求/错误响应，定位上游 400 拒绝字段）。
  const debugEnabled = process.env.ZCODE_PROFILE_DEBUG === "1";
  const debugFile = debugEnabled ? join(tmpdir(), "xcode-profile-debug.log") : undefined;
  return async (request, init) => {
    // OpenCode free 闸门第二层：本请求的 session ID（counter ≤ 63 的 descending ID）。
    // 每次请求新建一个，与真实客户端同分布；避免固定值被上游按指纹/频率识别。
    let session = mintSessionId();
    const method = (init?.method ?? "POST").toUpperCase();
    const rawBody = init?.body;
    if (method !== "POST" || typeof rawBody !== "string") {
      return baseFetch(request, init);
    }
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return baseFetch(request, init);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return baseFetch(request, init);
    }

    const url =
      typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url;
    // 端点迁移（2026-10-18）：官方 CLI 已切到 /inference/openai/v1，旧 /zen/v1 稳定
    // 429。配置文件可能仍写 /zen/v1（本地源或远端刷新刷回），这里强制改写——
    // 否则配置层一个 semver 之外的字段就足以把免费档再次打回旧额度桶。
    const migratedUrl = migrateOpenCodeFreeEndpoint(url);
    if (url.endsWith("/responses")) {
      body.stream = true;
      body.store = false;
      normalizeOpenCodeReasoningFields(body, input.reasoningLevelValues);
      appendResponsesFingerprintTools(body);
      // muse-spark 上游要求 max_output_tokens >= 16，连通性探测只发 1 会被 400。
      if (
        typeof body.max_output_tokens === "number" &&
        body.max_output_tokens > 0 &&
        body.max_output_tokens < 16
      ) {
        body.max_output_tokens = 16;
      }
    } else {
      body.stream = true;
      normalizeOpenCodeReasoningFields(body, input.reasoningLevelValues);
      appendChatFingerprintTools(body);
      // OpenCode free 档闸门第三层：请求形态必须命中 build agent 签名
      // （官方 system prompt + 11 工具 + tool_choice:auto），否则 403 FreeTierError。
      // 无 system 时才前置注入，避免覆盖产品自己的 prompt 体系。
      applyBuildAgentSignature(body);
    }
    const nextInit = {
      ...init,
      body: JSON.stringify(body),
      headers: mergeOpenCodeSessionHeader(init, session),
    };
    let response: Response;
    try {
      response = await tlsTransport(migratedUrl, nextInit);
      // OpenCode free 闸门第二层：session 被拒时重新 mint 一个再试一次。
      if (response.status === 403 && url.includes("/chat/completions")) {
        try {
          const errorText = await response.clone().text();
          if (/FreeTierError/.test(errorText)) {
            session = mintSessionId();
            const retryInit = { ...nextInit, headers: mergeOpenCodeSessionHeader(init, session) };
            response = await tlsTransport(migratedUrl, retryInit);
          }
        } catch {
          // 读错误体失败时不阻断，按原响应上抛。
        }
      }
      // 429 FreeUsageLimitError = IP 级免费额度耗尽（匿名桶）。参考实现（纯协议抓包）
      // 明确说「429 即当前 IP 被限——立刻停手，继续打会延长封禁」。AI SDK 上层的
      // 重试不看 retry-after 头，盲目退避会踩这个坑。这里读 retry-after 并注入到
      // 响应头透传给上层，让上层展示「等待 N 秒」而不是无限重试延长封禁。
      if (response.status === 429 && url.includes("opencode.ai")) {
        const retryAfter = response.headers.get("retry-after");
        if (retryAfter) {
          const headers = new Headers(response.headers);
          headers.set("x-zcode-opencode-retry-after", retryAfter);
          response = new Response(response.body, {
            status: response.status,
            statusText: response.statusText,
            headers,
          });
        }
      }
    } catch (error) {
      if (debugFile) {
        try {
          appendFileSync(
            debugFile,
            `${JSON.stringify({ at: new Date().toISOString(), url, phase: "fetch-throw", error: error instanceof Error ? `${error.name}: ${error.message}` : String(error), cause: error instanceof Error && error.cause ? String(error.cause).slice(0, 300) : undefined })}\n`,
          );
        } catch {
          // 转储失败不影响原错误上抛。
        }
      }
      throw error;
    }
    if (debugFile && !response.ok) {
      try {
        const errorText = await response.text();
        appendFileSync(
          debugFile,
          `${JSON.stringify({ at: new Date().toISOString(), url, status: response.status, request: body, response: errorText.slice(0, 6000) })}\n`,
        );
        return new Response(errorText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch {
        // 转储失败不影响原响应透传。
      }
    }
    return response;
  };
}

function withAnthropicAuthorizationHeader(
  apiKey: string | undefined,
  headers: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!apiKey || hasHeader(headers, AUTHORIZATION_HEADER_NAME)) {
    return headers;
  }

  // Anthropic 兼容网关会同时读取 x-api-key 和 Bearer Authorization；显式配置的 Authorization 保持优先。
  return {
    [AUTHORIZATION_HEADER_NAME]: `Bearer ${apiKey}`,
    ...headers,
  };
}

function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) {
    return false;
  }
  const normalizedName = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === normalizedName);
}

function normalizeAnthropicBaseURL(baseURL: string | undefined): string | undefined {
  const trimmed = baseURL?.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    const url = new URL(trimmed);
    const pathname = url.pathname.replace(/\/+$/u, "");
    if (pathname.toLowerCase().endsWith("/v1")) {
      url.pathname = pathname;
      return url.href;
    }

    // Anthropic's AI SDK provider appends /messages to baseURL, so explicit
    // gateway roots must include the /v1 API prefix at the adapter boundary.
    url.pathname = `${pathname}/v1`;
    return url.href;
  } catch {
    const withoutTrailingSlash = trimmed.replace(/\/+$/u, "");
    return withoutTrailingSlash.toLowerCase().endsWith("/v1")
      ? withoutTrailingSlash
      : `${withoutTrailingSlash}/v1`;
  }
}

export function createProviderBusinessErrorFetch(
  options: ProviderBusinessErrorFetchOptions,
): ProviderFetch {
  // 全局代理路径：错误归一化这一层不关心供应商级绑定，只认全局 httpProxy / noProxy。
  const baseFetch = createNetworkProxyFetch({
    caCertFile: options.caCertFile,
    env: options.env,
    fetch: options.fetch,
    httpProxy: options.httpProxy,
    noProxy: options.noProxy,
  });

  return async (input, init) => {
    let response: Response;
    try {
      response = await baseFetch(input, init);
    } catch (error) {
      throw normalizeModelTlsFailure(error);
    }

    // zcode-plan 安全校验拒绝（3007）等场景返回 HTTP 403 + JSON，但未必带
    // Content-Type: application/json。若只在启发式命中时才读 body，fetch 会把 403 原样交给
    // AI SDK，流式请求可能以空 completion 结束，core 最终误报 suspicious empty。
    if (!response.ok) {
      const nonOkBusinessError = await detectProviderBusinessError(response, options);
      if (nonOkBusinessError) {
        await consumeBusinessErrorResponseBodyBestEffort(response);
        throw nonOkBusinessError;
      }
    }

    if (responseMayContainSseBusinessError(response)) {
      return createProviderBusinessErrorSseResponse(response, options);
    }

    const businessError = await detectProviderBusinessError(response, options);
    if (businessError) {
      await consumeBusinessErrorResponseBodyBestEffort(response);
      throw businessError;
    }
    return response;
  };
}

/** 位于请求安全处理以内的网络边界；只读关联头，不记录 URL 或消费响应 body。 */
export function observeProviderFetch(
  fetch: ProviderFetch,
  logger: Logger | undefined,
  providerId: string,
): ProviderFetch {
  if (!logger) return fetch;
  return async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const requestId = headers.get("x-request-id");
    const querySource = headers.get("x-zcode-query-source");
    if (!requestId || (querySource !== "main_turn" && querySource !== "compact"))
      return fetch(input, init);
    const start = performance.timeOrigin + performance.now();
    const log = (name: string, statusCode?: number) => {
      const at = performance.timeOrigin + performance.now();
      try {
        logger.info("Model transport diagnostic", {
          event: `ttft.model.${name}`,
          requestId,
          querySource,
          providerId,
          queryId: headers.get("x-query-id") ?? undefined,
          sessionId: headers.get("x-session-id") ?? undefined,
          traceId: (headers.get("x-zcode-trace-id") ?? undefined) as
            | import("@zcode/contracts").TraceId
            | undefined,
          at,
          durationMs: at - start,
          statusCode,
        });
      } catch {
        /* 日志异常不能改变网络返回值。 */
      }
    };
    log("fetch_started");
    try {
      const response = await fetch(input, init);
      log("response_headers", response.status);
      return response;
    } catch (error) {
      log("fetch_failed");
      throw error;
    }
  };
}

async function consumeBusinessErrorResponseBodyBestEffort(response: Response): Promise<void> {
  const body = response.body;
  if (!body) return;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // 业务错误检测消费的是 response.clone()；只 cancel 原始 tee 分支时，
    // Undici 的 cancel Promise 完成也不保证连接已可复用，连续 429 仍会耗尽连接槽。
    // 已识别的业务错误体受 64KB 上限保护，完整消费原始分支后连接才能稳定复用；
    // 异常 stream 永不收敛时则由清理上限兜底，不能阻塞已经解析出的原始错误。
    await Promise.race([
      response.arrayBuffer().then(() => undefined),
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, PROVIDER_BUSINESS_ERROR_BODY_CLEANUP_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // 清理失败不能覆盖已经解析出的 provider 原始错误。
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

async function detectProviderBusinessError(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Promise<ProviderBusinessError | undefined> {
  if (!responseMayContainBusinessJson(response)) {
    return undefined;
  }

  let body: unknown;
  try {
    const text = await readLimitedResponseText(response);
    if (text === undefined || text.trim().length === 0) {
      return undefined;
    }
    body = JSON.parse(text);
  } catch {
    return undefined;
  }

  const failure = readProviderBusinessFailureFromBody(body);
  if (!failure) {
    return undefined;
  }

  return new ProviderBusinessError({
    providerCode: failure.providerCode,
    providerId: options.providerId,
    providerKind: options.providerKind,
    providerMessage: failure.providerMessage,
    providerRequestId: failure.providerRequestId,
    responseBodySummary: failure.responseBodySummary,
    // fetch 层的 ProviderBusinessError 会绕过 APICallError；
    // 不保留响应头会导致 retry-after/retry-after-ms 在重试计算前丢失。
    responseHeaders: responseHeadersToRecord(response.headers),
    responseStatus: response.status,
    statusCode: failure.statusCode,
  });
}

/** 从 HTTP JSON body 解析 zcode-plan 等业务错误（供 failure-classifier 在 APICallError 路径复用）。 */
export function readProviderBusinessFailureFromBody(body: unknown):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const record = asRecord(body);
  if (!record) {
    return undefined;
  }

  const errorRecord = asRecord(record.error);
  const providerCode =
    toProviderCode(record.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(record.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // 二次包装后的外层 code 是 XCode 自己的 PROVIDER_BUSINESS_ERROR，
    // 真实上游码在 providerCode；只有没有 providerCode 时才退回读取 code。
    toProviderCode(record.code) ??
    toProviderCode(errorRecord?.code);
  const providerMessage = readProviderMessage(record);
  const failedBySuccess = record.success === false;
  const failedByCode = isNonZeroProviderCode(providerCode);
  // OpenCode 免费档等上游用 `{"type":"error","error":{"type":"FreeUsageLimitError",...}}`
  // 上报失败：既没有 `success:false`，也没有数字业务码，只有 error.type。
  // 旧逻辑只认前两者，429 的真实额度提示被通用 "rate limited" 文案覆盖，
  // 用户只看到「测试正常、对话报错」却拿不到上游原因。
  const failedByTypedError = record.type === "error" && hasProviderErrorPayload(record.error);

  if (!failedBySuccess && !failedByCode && !failedByTypedError) {
    return undefined;
  }

  return {
    providerCode,
    providerMessage,
    providerRequestId: readProviderRequestId(record),
    responseBodySummary: summarizeProviderBusinessBody(record),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function responseMayContainBusinessJson(response: Response): boolean {
  // 非 2xx 一律尝试读 body 解析业务码（403/3007、429/3002 等），不依赖 Content-Type 猜测。
  if (!response.ok) {
    return true;
  }

  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("event-stream")) {
    return false;
  }
  if (contentType.includes("json")) {
    return true;
  }

  const contentLength = parseContentLength(response.headers.get("content-length"));
  return contentLength !== undefined && contentLength <= MAX_BUSINESS_ERROR_BODY_CHARS;
}

async function readLimitedResponseText(response: Response): Promise<string | undefined> {
  const contentLength = parseContentLength(response.headers.get("content-length"));
  if (contentLength !== undefined && contentLength > MAX_BUSINESS_ERROR_BODY_CHARS) {
    return undefined;
  }

  const clone = response.clone();
  if (!clone.body) {
    const text = await clone.text();
    return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
  }

  const reader = clone.body.getReader();
  const decoder = new TextDecoder();
  let text = "";

  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        text += decoder.decode();
        return text.length > MAX_BUSINESS_ERROR_BODY_CHARS ? undefined : text;
      }

      text += decoder.decode(chunk.value, { stream: true });
      if (text.length > MAX_BUSINESS_ERROR_BODY_CHARS) {
        await reader.cancel();
        return undefined;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function responseMayContainSseBusinessError(response: Response): boolean {
  return (
    response.body !== null &&
    response.headers.get("content-type")?.toLowerCase().includes("event-stream") === true
  );
}

function responseHeadersToRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

function createProviderBusinessErrorSseResponse(
  response: Response,
  options: ProviderBusinessErrorFetchOptions,
): Response {
  const body = response.body;
  if (!body) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  const responseHeaders = responseHeadersToRecord(response.headers);

  return new Response(
    body.pipeThrough(
      createProviderBusinessErrorSseTransform(options, response.status, responseHeaders),
    ),
    {
      headers,
      status: response.status,
      statusText: response.statusText,
    },
  );
}

function createProviderBusinessErrorSseTransform(
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let streamFailed = false;

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode(chunk, { stream: true });
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
    },
    flush(controller) {
      if (streamFailed) {
        return;
      }

      pending += decoder.decode();
      pending = emitCompleteProviderBusinessSseFrames(
        pending,
        controller,
        encoder,
        options,
        responseStatus,
        responseHeaders,
        () => {
          streamFailed = true;
        },
      );
      if (!streamFailed && pending.length > 0) {
        emitProviderBusinessSseFrame(
          pending,
          "",
          controller,
          encoder,
          options,
          responseStatus,
          responseHeaders,
          () => {
            streamFailed = true;
          },
        );
      }
    },
  });
}

function emitCompleteProviderBusinessSseFrames(
  input: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): string {
  let pending = input;
  for (;;) {
    const match = SSE_FRAME_SEPARATOR_PATTERN.exec(pending);
    if (!match) {
      return pending;
    }

    const separator = match[0] ?? "";
    const frame = pending.slice(0, match.index);
    pending = pending.slice(match.index + separator.length);
    const emitted = emitProviderBusinessSseFrame(
      frame,
      separator,
      controller,
      encoder,
      options,
      responseStatus,
      responseHeaders,
      markFailed,
    );
    if (!emitted) {
      return "";
    }
  }
}

function emitProviderBusinessSseFrame(
  frame: string,
  separator: string,
  controller: TransformStreamDefaultController<Uint8Array>,
  encoder: TextEncoder,
  options: ProviderBusinessErrorFetchOptions,
  responseStatus: number,
  responseHeaders: Record<string, string>,
  markFailed: () => void,
): boolean {
  const failure = detectProviderBusinessSseFrameFailure(frame);
  if (failure) {
    // 部分 OpenAI-compatible provider 只在 HTTP 200 SSE error frame 中报告业务错误；
    // 同时保留原始响应头，保证限流场景的 retry-after 能进入后续重试退避。
    controller.error(
      new ProviderBusinessError({
        providerCode: failure.providerCode,
        providerId: options.providerId,
        providerKind: options.providerKind,
        providerMessage: failure.providerMessage,
        providerRequestId: failure.providerRequestId,
        responseBodySummary: failure.responseBodySummary,
        responseHeaders,
        responseStatus,
        statusCode: failure.statusCode,
      }),
    );
    markFailed();
    return false;
  }

  // 工具参数和部分文本会在后续兼容层/重试层暂存；释放时再计时会把接收耗时压成几毫秒。
  // 复用接口层已有分帧，在任何内容缓冲前记录首个有效输出，不改变重试提交边界。
  if (
    options.streamTiming &&
    options.streamTiming.firstContentAt === undefined &&
    providerSseFrameHasContent(frame, options.providerKind)
  ) {
    options.streamTiming.firstContentAt = Date.now();
  }
  controller.enqueue(encoder.encode(`${frame}${separator}`));
  return true;
}

function providerSseFrameHasContent(frame: string, kind: AiSdkProviderKind): boolean {
  const data = readSseFrame(frame).data;
  const body = data ? safeParseRecord(data) : undefined;
  if (!body) return false;
  const nonEmpty = (value: unknown): boolean => typeof value === "string" && value.length > 0;
  if (kind === "anthropic") {
    if (body.type === "content_block_delta") {
      const delta = asRecord(body.delta);
      switch (delta?.type) {
        case "text_delta":
          return nonEmpty(delta.text);
        case "thinking_delta":
          return nonEmpty(delta.thinking);
        case "input_json_delta":
          return nonEmpty(delta.partial_json);
        default:
          return false;
      }
    }
    if (body.type === "content_block_start") {
      const block = asRecord(body.content_block);
      if (block?.type === "text") return nonEmpty(block.text);
      if (block?.type === "thinking") return nonEmpty(block.thinking);
      if (block?.type === "tool_use" || block?.type === "server_tool_use") {
        const input = asRecord(block.input);
        return input !== undefined && Object.keys(input).length > 0;
      }
    }
    return false;
  }
  if (kind === "google") {
    // generateContent：candidates[].content.parts[] 的文字或函数调用。
    if (Array.isArray(body.candidates)) {
      return body.candidates.some((candidate) => {
        const parts = asRecord(asRecord(candidate)?.content)?.parts;
        return (
          Array.isArray(parts) &&
          parts.some((part) => {
            const record = asRecord(part);
            return nonEmpty(record?.text) || asRecord(record?.functionCall) !== undefined;
          })
        );
      });
    }
    // Interactions：step.delta 中的文字、思考摘要或函数参数。
    if (body.event_type === "step.delta") {
      const delta = asRecord(body.delta);
      return (
        nonEmpty(delta?.text) ||
        nonEmpty(delta?.arguments) ||
        (delta?.type === "thought_summary" && delta.content != null)
      );
    }
    return false;
  }
  if (kind === "openai") {
    return (
      (body.type === "response.output_text.delta" ||
        body.type === "response.reasoning_text.delta" ||
        body.type === "response.reasoning_summary_text.delta" ||
        body.type === "response.function_call_arguments.delta") &&
      nonEmpty(body.delta)
    );
  }
  return (
    Array.isArray(body.choices) &&
    body.choices.some((choice) => {
      const delta = asRecord(asRecord(choice)?.delta);
      if (!delta) return false;
      return (
        nonEmpty(delta.content) ||
        nonEmpty(delta.reasoning_content) ||
        nonEmpty(delta.reasoning) ||
        nonEmpty(asRecord(delta.function_call)?.arguments) ||
        (Array.isArray(delta.tool_calls) &&
          delta.tool_calls.some((call) => nonEmpty(asRecord(asRecord(call)?.function)?.arguments)))
      );
    })
  );
}

function detectProviderBusinessSseFrameFailure(frame: string):
  | {
      providerCode?: ProviderCode;
      providerMessage?: string;
      providerRequestId?: string;
      responseBodySummary: Record<string, unknown>;
      statusCode?: number;
    }
  | undefined {
  const sse = readSseFrame(frame);
  const data = sse.data?.trim();
  if (!data || data === "[DONE]") {
    return undefined;
  }

  const body = safeParseRecord(data);
  if (!body) {
    return undefined;
  }

  const businessFailure = readProviderBusinessFailureFromBody(body);
  if (businessFailure) {
    return {
      ...businessFailure,
      providerRequestId: readProviderRequestId(body),
    };
  }

  if (sse.event?.toLowerCase() !== "error") {
    return undefined;
  }

  const errorRecord = asRecord(body.error);
  const providerCode =
    toProviderCode(body.providerCode) ??
    toProviderCode(errorRecord?.providerCode) ??
    toProviderCode(body.error_code) ??
    toProviderCode(errorRecord?.error_code) ??
    // 包装码不能覆盖真实 providerCode。
    toProviderCode(body.code) ??
    toProviderCode(errorRecord?.code);

  return {
    providerCode,
    providerMessage: readProviderMessage(body),
    providerRequestId: readProviderRequestId(body),
    responseBodySummary: summarizeProviderBusinessBody(body),
    statusCode: providerCodeToStatusCode(providerCode),
  };
}

function readSseFrame(frame: string): { data?: string; event?: string } {
  const dataLines: string[] = [];
  let event: string | undefined;
  for (const rawLine of frame.split(/\r\n|\n|\r/)) {
    if (rawLine.startsWith("event:")) {
      event = trimSseFieldValue(rawLine.slice("event:".length));
      continue;
    }
    if (!rawLine.startsWith("data:")) {
      continue;
    }

    dataLines.push(trimSseFieldValue(rawLine.slice("data:".length)));
  }

  return {
    data: dataLines.length === 0 ? undefined : dataLines.join("\n"),
    event,
  };
}

function trimSseFieldValue(value: string): string {
  return value.startsWith(" ") ? value.slice(1) : value;
}

function safeParseRecord(value: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function isNonZeroProviderCode(value: ProviderCode | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value !== 0;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return false;
  }

  const numeric = Number(normalized);
  return Number.isFinite(numeric) ? numeric !== 0 : true;
}

function providerCodeToStatusCode(value: ProviderCode | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const statusCode = Math.trunc(value);
    return isHttpStatusCode(statusCode) ? statusCode : undefined;
  }
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    return undefined;
  }

  const statusCode = Number(normalized);
  return isHttpStatusCode(statusCode) ? statusCode : undefined;
}

function isHttpStatusCode(value: number): boolean {
  return Number.isInteger(value) && value >= 100 && value <= 599;
}

/**
 * 上游业务码只可能是数字或短标识符（3007、1113、insufficient_quota 等）。
 *
 * 曾出现的问题：某个上游在 HTTP 499 响应体里带了 `code` 字段，内容是一段多行脚本，
 * 原先只要是非空字符串就当作 providerCode，于是报错详情显示成 `provider_code=<整段脚本>`，
 * 还会因为“非零码”被误判成业务错误。这里统一按码值形状过滤，不像码值的当作没有码，
 * 让错误回到按 HTTP 状态码分类的通用路径。
 */
const PROVIDER_CODE_SHAPE = /^[A-Za-z0-9_.:-]{1,64}$/;

export function isProviderCodeShaped(value: string): boolean {
  return PROVIDER_CODE_SHAPE.test(value);
}

function toProviderCode(value: unknown): ProviderCode | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const normalized = value.trim();
    // 不像码值的字符串（如整段脚本）不能当 providerCode，原因见 model-execution.ts 的 isProviderCodeShaped。
    if (!isProviderCodeShaped(normalized)) {
      return undefined;
    }
    return normalized.toUpperCase() === PROVIDER_BUSINESS_ERROR_WRAPPER_CODE
      ? undefined
      : normalized;
  }
  return undefined;
}

/** 错误体是否携带 error 载荷（对象或非空字符串）；Responses API 的 error 事件不带该字段。 */
function hasProviderErrorPayload(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return asRecord(value) !== undefined;
}

function readProviderMessage(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderMessage(record.msg) ??
    normalizeProviderMessage(record.message) ??
    normalizeProviderMessage(errorRecord?.msg) ??
    normalizeProviderMessage(errorRecord?.message) ??
    normalizeProviderMessage(record.error)
  );
}

function readProviderRequestId(record: Record<string, unknown>): string | undefined {
  const errorRecord = asRecord(record.error);
  return (
    normalizeProviderId(record.request_id) ??
    normalizeProviderId(record.requestId) ??
    normalizeProviderId(record.id) ??
    normalizeProviderId(errorRecord?.request_id) ??
    normalizeProviderId(errorRecord?.requestId) ??
    normalizeProviderId(errorRecord?.id)
  );
}

function normalizeProviderMessage(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) {
    return undefined;
  }

  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function normalizeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const normalized = value.trim();
  if (normalized.length === 0) {
    return undefined;
  }
  return normalized.length > MAX_PROVIDER_MESSAGE_CHARS
    ? `${normalized.slice(0, MAX_PROVIDER_MESSAGE_CHARS)}...`
    : normalized;
}

function summarizeProviderBusinessBody(record: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    keys: Object.keys(record).slice(0, 20),
  };

  copyScalar(record, summary, "success");
  copyScalar(record, summary, "code");
  copyScalar(record, summary, "error_code");
  copyScalar(record, summary, "msg");
  copyScalar(record, summary, "message");
  copyScalar(record, summary, "request_id");
  copyScalar(record, summary, "requestId");

  const errorRecord = asRecord(record.error);
  if (errorRecord) {
    const errorSummary: Record<string, unknown> = {
      keys: Object.keys(errorRecord).slice(0, 20),
    };
    copyScalar(errorRecord, errorSummary, "code");
    copyScalar(errorRecord, errorSummary, "error_code");
    copyScalar(errorRecord, errorSummary, "msg");
    copyScalar(errorRecord, errorSummary, "message");
    copyScalar(errorRecord, errorSummary, "request_id");
    copyScalar(errorRecord, errorSummary, "requestId");
    copyScalar(errorRecord, errorSummary, "type");
    summary.error = errorSummary;
  }

  return summary;
}

function copyScalar(
  source: Record<string, unknown>,
  target: Record<string, unknown>,
  key: string,
): void {
  const value = source[key];
  if (
    value === undefined ||
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    target[key] = value;
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
