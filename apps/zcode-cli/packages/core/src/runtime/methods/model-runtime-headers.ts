import type { RequestVerificationReason } from "@zcode/shared";
import { traceContextToLogContext } from "../deps.js";
import type {
  ModelInvocationContext,
  ModelRequestAuth,
  ModelResolvedEgress,
} from "@zcode/contracts";
import type { ZCodeProviderAccountAccess } from "@zcode/shared";
import type { Model, TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

interface ModelRequestAttribution {
  requestAuth?: Pick<ModelRequestAuth, "connectionId" | "accountDisplayName">;
  resolvedEgress?: ModelResolvedEgress;
}

// runtime 是 owner；trace 对象由请求与 usage 写点共同持有，结束后可随调用栈回收。
// 不能按 runtime 保留「最近一次」：标题、主请求、子代理会交错完成，且候选代理并非实际出口。
const requestAttributions = new WeakMap<
  AgentRuntimeInternal,
  WeakMap<TraceContext, Map<string, ModelRequestAttribution>>
>();
const MAX_MODELS_PER_TRACE = 64;

function attributionModelKey(model: Model): string {
  return JSON.stringify([model.providerId, model.modelId]);
}

export function consumeModelRequestAttribution(
  runtime: AgentRuntimeInternal,
  input: { model: Model; traceContext: TraceContext },
): ModelRequestAttribution | undefined {
  const requests = requestAttributions.get(runtime)?.get(input.traceContext);
  const key = attributionModelKey(input.model);
  const attribution = requests?.get(key);
  requests?.delete(key);
  return attribution;
}

export function createModelRequestAttribution(
  runtime: AgentRuntimeInternal,
  input: { model: Model; abortSignal?: AbortSignal },
  current: ModelInvocationContext | undefined,
): {
  context: Pick<
    ModelInvocationContext,
    "refreshRuntimeHeadersBeforeAttempt" | "reportResolvedEgress"
  >;
  close(): void;
} {
  const traceContext = current?.traceContext ?? runtime.rootTraceContext;
  let traces = requestAttributions.get(runtime);
  if (!traces) requestAttributions.set(runtime, (traces = new WeakMap()));
  let requests = traces.get(traceContext);
  if (!requests) traces.set(traceContext, (requests = new Map()));
  const key = attributionModelKey(input.model);
  const attribution: ModelRequestAttribution = {};
  requests.delete(key);
  // 无独立 span 的工具可能复用 root trace；这个分支也不能无限积累不同模型快照。
  if (requests.size >= MAX_MODELS_PER_TRACE) requests.delete(requests.keys().next().value!);
  requests.set(key, attribution);
  let closed = false;
  const refresh =
    current?.refreshRuntimeHeadersBeforeAttempt ??
    createRefreshRuntimeHeadersBeforeModelAttempt(runtime, { ...input, traceContext });
  return {
    context: {
      refreshRuntimeHeadersBeforeAttempt:
        refresh &&
        (async (attempt) => {
          if (!closed) {
            attribution.requestAuth = undefined;
            attribution.resolvedEgress = undefined;
          }
          const refreshed = await refresh(attempt);
          // 只复制可展示身份，不持有 apiKey、headers、proxyBinding 等鉴权材料。
          if (!closed && refreshed.headersApplied) {
            attribution.requestAuth = refreshed.requestAuth && {
              connectionId: refreshed.requestAuth.connectionId,
              accountDisplayName: refreshed.requestAuth.accountDisplayName,
            };
          }
          return refreshed;
        }),
      reportResolvedEgress: (egress) => {
        if (closed) return;
        attribution.resolvedEgress =
          egress.kind === "pool"
            ? {
                kind: "pool",
                proxyPoolId: egress.proxyPoolId,
                proxyDisplayName: egress.proxyDisplayName,
              }
            : { kind: egress.kind };
        current?.reportResolvedEgress?.(attribution.resolvedEgress);
      },
    },
    close() {
      closed = true;
    },
  };
}

export function createRefreshRuntimeHeadersBeforeModelAttempt(
  runtime: AgentRuntimeInternal,
  input: {
    abortSignal?: AbortSignal;
    model: Model;
    traceContext: TraceContext;
  },
):
  | ((attemptInput: {
      accountAccess?: ZCodeProviderAccountAccess;
      expectedAccountScope?: string;
      rejectedProjectTokenFingerprint?: string;
      excludedConnectionIds?: readonly string[];
      lastFailure?: { statusCode?: number; providerErrorCode?: string; connectionId?: string };
      attempt: number;
      reason?: RequestVerificationReason;
      abortSignal?: AbortSignal;
    }) => Promise<{
      headersApplied: boolean;
      requestAuth?: ModelRequestAuth;
    }>)
  | undefined {
  const runtimeHeadersPort = runtime.providerRuntimeHeadersPort;
  if (
    !runtimeHeadersPort ||
    !(
      runtimeHeadersPort.shouldRefreshBeforeModelRequest?.({
        providerId: String(input.model.providerId),
        modelId: String(input.model.modelId),
      }) ?? true
    )
  ) {
    return undefined;
  }

  return async (attemptInput) => {
    // Start Plan 的账号鉴权材料按请求刷新，adapter 内部 retry、WebSearch/native tool
    // 请求和标题/compact 等单独模型请求都必须在每个真实请求 attempt 发送前刷新，
    // 不能复用进入 adapter 前的旧材料。
    // 路由身份：主 runtime 报自己的会话；child runtime 拿到的端口由父 runtime 派生
    // （helpers/child-client-ports.ts），把 sessionId 改写成客户端认识的根会话。
    const refreshResult = await runtimeHeadersPort.refreshBeforeModelRequest({
      accountAccess: attemptInput.accountAccess,
      expectedAccountScope: attemptInput.expectedAccountScope,
      rejectedProjectTokenFingerprint: attemptInput.rejectedProjectTokenFingerprint,
      ...(attemptInput.excludedConnectionIds && attemptInput.excludedConnectionIds.length > 0
        ? { excludedConnectionIds: attemptInput.excludedConnectionIds }
        : {}),
      ...(attemptInput.lastFailure ? { lastFailure: attemptInput.lastFailure } : {}),
      abortSignal: attemptInput.abortSignal ?? input.abortSignal,
      modelId: String(input.model.modelId),
      providerId: String(input.model.providerId),
      reason: attemptInput.reason ?? "model-request",
      sessionId: runtime.sessionId,
      traceContext: input.traceContext,
      turnId: input.traceContext.turnId,
    });
    if (!refreshResult.headersApplied) {
      throw new Error("Provider runtime headers were not applied before model request attempt.");
    }
    runtime.logger?.debug("Provider runtime headers refreshed before model request attempt", {
      ...traceContextToLogContext(input.traceContext),
      attempt: attemptInput.attempt,
      event: "model.request.runtime_headers_refreshed",
      headersApplied: refreshResult.headersApplied,
      module: "core.runtime",
      providerId: String(input.model.providerId),
    });
    return refreshResult;
  };
}
