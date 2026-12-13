import { describe, expect, it, vi } from "vitest";
import {
  createRootTraceContext,
  createSessionId,
  runWithModelInvocationContext,
  type Model,
  type ModelInvocationContext,
  type ModelRequestAuth,
  type ModelResult,
  type TraceContext,
} from "@zcode/contracts";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { createRuntimeModel } from "../src/runtime/methods/runtime-model.js";
import { createTurnModel } from "../src/runtime/methods/turn-model.js";
import { recordModelUsageFact } from "../src/runtime/methods/usage-observability.js";
import { createTestModelFactory } from "./test-runtime-model.js";

const ACCOUNT_PROVIDER = "account:zai-start-plan";
const FREE_PROVIDER = "free:opencode";
const MODEL_ID = "test-model";
const result: ModelResult = { text: "ok", finishReason: "stop", usage: { outputTokens: 1 } };
const candidateAuth: ModelRequestAuth = {
  connectionId: "account-test",
  accountDisplayName: "Test account",
  proxyPoolId: "candidate-pool",
  proxyDisplayName: "Candidate pool",
  apiKey: "fake-secret-not-for-usage",
  headers: { authorization: "fake-secret-header" },
};

type Row = { providerMetadata?: unknown; status: string; spanID?: string };
type Behavior = (context: ModelInvocationContext) => Promise<ModelResult>;

function fixture(
  behavior: Behavior,
  auth: ModelRequestAuth | undefined = candidateAuth,
  // 账号族之外还需要走请求级选号的供应商（XCode fork：开了 Key 池的 api-key 供应商）。
  refreshFor: (providerId: string) => boolean = () => false,
) {
  const rows: Row[] = [];
  const refresh = vi.fn(async () => ({ headersApplied: true, requestAuth: auth }));
  const runtime = {
    sessionId: createSessionId("usage-test-session"),
    config: {},
    rootTraceContext: createRootTraceContext(),
    sessionFeatures: new Set(),
    sessionStore: {
      recordModelUsage: async (row: Row) => {
        rows.push(row);
      },
      upsertTurnUsage: async () => {},
      upsertToolUsage: async () => {},
    },
    providerRuntimeHeadersPort: {
      shouldRefreshBeforeModelRequest: ({ providerId }: { providerId: string }) =>
        providerId === ACCOUNT_PROVIDER || refreshFor(providerId),
      refreshBeforeModelRequest: refresh,
    },
    // 旧字段即使残留也不得再成为新请求的归因来源。
    getLastModelRequestAuth: () => candidateAuth,
    getLastResolvedEgress: () => ({ proxyPoolId: "stale-pool", proxyDisplayName: "Stale pool" }),
    modelFactory: createTestModelFactory({
      generateText: async (_request, observation) => behavior(observation.invocationContext!),
    }),
  } as unknown as AgentRuntimeInternal;
  return { runtime, rows, refresh };
}

function turnModel(
  runtime: AgentRuntimeInternal,
  providerId = ACCOUNT_PROVIDER,
  modelId = MODEL_ID,
) {
  return createTurnModel(runtime, { selection: { providerId, modelId } });
}

function trace(spanId: string): TraceContext {
  return { ...createRootTraceContext(), spanId };
}

async function refreshAuth(context: ModelInvocationContext, model: Model, attempt = 1) {
  return context.refreshRuntimeHeadersBeforeAttempt?.({
    attempt,
    providerId: String(model.providerId),
    modelId: String(model.modelId),
  });
}

async function record(
  runtime: AgentRuntimeInternal,
  model: Model,
  traceContext: TraceContext,
  output?: ModelResult,
  status: "completed" | "error" | "cancelled" = "completed",
  error?: unknown,
) {
  await recordModelUsageFact(runtime, {
    events: [],
    model,
    networkEventStartIndex: 0,
    querySource: traceContext.spanId ?? "main_turn",
    startedAt: Date.now(),
    status,
    error,
    result: output,
    traceContext,
  });
}

function invoke(model: Model, traceContext: TraceContext, extra: ModelInvocationContext = {}) {
  return runWithModelInvocationContext({ traceContext, ...extra }, () =>
    model.generateText({ messages: [], tools: [] }),
  );
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("request-scoped usage account and proxy attribution", () => {
  it("direct custom-provider request after an account request cannot inherit its account or proxy", async () => {
    const { runtime, rows } = fixture(async (context) => {
      if (context.traceContext?.spanId === "account") {
        await refreshAuth(context, accountModel);
        context.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "actual-pool" });
      } else {
        context.reportResolvedEgress?.({ kind: "direct" });
      }
      return result;
    });
    const accountModel = turnModel(runtime);
    const directModel = turnModel(runtime, "custom:direct");
    const accountTrace = trace("account");
    const directTrace = trace("direct");
    await record(runtime, accountModel, accountTrace, await invoke(accountModel, accountTrace));
    await record(runtime, directModel, directTrace, await invoke(directModel, directTrace));
    expect(rows[0]?.providerMetadata).toEqual({
      accountId: "account-test",
      accountDisplayName: "Test account",
      proxyRoute: "pool",
      proxyPoolId: "actual-pool",
    });
    expect(rows[1]?.providerMetadata).toEqual({ proxyRoute: "direct" });
    expect(JSON.stringify(rows)).not.toContain("fake-secret");
  });

  it.each(["direct", "inherit"] as const)(
    "%s suppresses host candidate labels and stale reserved metadata",
    async (kind) => {
      const original = {
        accountId: "stale-account",
        accountDisplayName: "Stale account",
        proxyRoute: "pool",
        proxyPoolId: "stale-pool",
        proxyDisplayName: "Stale pool",
        finishDetails: { reason: "stop" },
      };
      const { runtime, rows } = fixture(async (context) => {
        await refreshAuth(context, model);
        context.reportResolvedEgress?.({
          kind,
          proxyPoolId: "ignored",
          proxyDisplayName: "Ignored",
        });
        return { ...result, providerMetadata: original };
      });
      const model = turnModel(runtime);
      const requestTrace = trace(kind);
      await record(runtime, model, requestTrace, await invoke(model, requestTrace));
      expect(rows[0]?.providerMetadata).toEqual({
        accountId: "account-test",
        accountDisplayName: "Test account",
        proxyRoute: kind,
        finishDetails: { reason: "stop" },
      });
      expect(original.proxyPoolId).toBe("stale-pool");
    },
  );

  it("account selection alone and legacy adapters without egress callback leave the route unknown", async () => {
    const { runtime, rows } = fixture(async (context) => {
      await refreshAuth(context, model);
      return result;
    });
    const model = turnModel(runtime);
    const requestTrace = trace("legacy");
    await record(runtime, model, requestTrace, await invoke(model, requestTrace));
    expect(rows[0]?.providerMetadata).toEqual({
      accountId: "account-test",
      accountDisplayName: "Test account",
    });
  });

  it("an account provider that never refreshes cannot reuse a previous account", async () => {
    let shouldRefresh = true;
    const { runtime, rows } = fixture(async (context) => {
      if (shouldRefresh) await refreshAuth(context, model);
      return {
        ...result,
        providerMetadata: { accountId: "stale", proxyRoute: "pool", extra: "kept" },
      };
    });
    const model = turnModel(runtime);
    const first = trace("first");
    await record(runtime, model, first, await invoke(model, first));
    shouldRefresh = false;
    const second = trace("second");
    await record(runtime, model, second, await invoke(model, second));
    expect(rows[1]?.providerMetadata).toEqual({ extra: "kept" });
  });

  it("interleaved main/title calls on the same provider/model retain their own account and route", async () => {
    const mainReady = deferred();
    const releaseMain = deferred();
    const { runtime, rows, refresh } = fixture(async (context) => {
      await refreshAuth(context, model);
      if (context.traceContext?.spanId === "main") {
        context.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "main-pool" });
        mainReady.resolve();
        await releaseMain.promise;
      } else {
        context.reportResolvedEgress?.({ kind: "direct" });
      }
      return result;
    });
    refresh.mockResolvedValueOnce({
      headersApplied: true,
      requestAuth: { connectionId: "main-account" },
    });
    refresh.mockResolvedValueOnce({
      headersApplied: true,
      requestAuth: { connectionId: "title-account" },
    });
    const model = turnModel(runtime);
    const mainTrace = trace("main");
    const titleTrace = { ...mainTrace, spanId: "title" };
    const main = invoke(model, mainTrace);
    await mainReady.promise;
    await record(runtime, model, titleTrace, await invoke(model, titleTrace));
    releaseMain.resolve();
    await record(runtime, model, mainTrace, await main);
    expect(rows.map((row) => row.providerMetadata)).toEqual([
      { accountId: "title-account", proxyRoute: "direct" },
      { accountId: "main-account", proxyRoute: "pool", proxyPoolId: "main-pool" },
    ]);
  });

  it("free-provider round-robin records actual per-request pool outcomes without account refresh", async () => {
    const { runtime, rows, refresh } = fixture(async (context) => {
      const pool = context.traceContext!.spanId!;
      context.reportResolvedEgress?.({
        kind: "pool",
        proxyPoolId: pool,
        proxyDisplayName: `Actual ${pool}`,
      });
      return result;
    });
    const model = turnModel(runtime, FREE_PROVIDER);
    for (const pool of ["pool-a", "pool-b"]) {
      const requestTrace = trace(pool);
      await record(runtime, model, requestTrace, await invoke(model, requestTrace));
    }
    expect(rows.map((row) => row.providerMetadata)).toEqual([
      { proxyRoute: "pool", proxyPoolId: "pool-a", proxyDisplayName: "Actual pool-a" },
      { proxyRoute: "pool", proxyPoolId: "pool-b", proxyDisplayName: "Actual pool-b" },
    ]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("preserves explicit refresh and egress observers through turn-model defaults", async () => {
    const suppliedRefresh = vi.fn(async () => ({
      headersApplied: true,
      requestAuth: { connectionId: "override-account" },
    }));
    const suppliedEgress = vi.fn();
    const { runtime, rows, refresh } = fixture(async (context) => {
      await refreshAuth(context, model);
      context.reportResolvedEgress?.({ kind: "inherit" });
      return result;
    });
    const model = turnModel(runtime);
    const requestTrace = trace("override");
    await record(
      runtime,
      model,
      requestTrace,
      await invoke(model, requestTrace, {
        refreshRuntimeHeadersBeforeAttempt: suppliedRefresh,
        reportResolvedEgress: suppliedEgress,
      }),
    );
    expect(suppliedRefresh).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
    expect(suppliedEgress).toHaveBeenCalledWith({ kind: "inherit" });
    expect(rows[0]?.providerMetadata).toEqual({
      accountId: "override-account",
      proxyRoute: "inherit",
    });
  });

  it("nested parent/child runtime handles attribute refresh and usage only to the child owner", async () => {
    const parent = fixture(
      async (context) => {
        await refreshAuth(context, childModel);
        context.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "child-pool" });
        return result;
      },
      { connectionId: "parent-account" },
    );
    const parentModel = turnModel(parent.runtime);
    const child = fixture(async () => result, { connectionId: "child-account" });
    child.runtime.modelFactory = () => parentModel;
    const childModel = turnModel(child.runtime);
    const requestTrace = trace("child");
    const output = await invoke(childModel, requestTrace);
    await record(child.runtime, childModel, requestTrace, output);
    await record(parent.runtime, parentModel, requestTrace, output);
    expect(child.rows[0]?.providerMetadata).toEqual({
      accountId: "child-account",
      proxyRoute: "pool",
      proxyPoolId: "child-pool",
    });
    expect(parent.rows[0]?.providerMetadata).toBeUndefined();
    expect(parent.refresh).not.toHaveBeenCalled();
    expect(child.refresh).toHaveBeenCalledOnce();
  });

  it.each(["error", "cancelled"] as const)(
    "%s before transport cannot claim the host candidate, and late callbacks cannot change settled usage",
    async (status) => {
      let saved!: ModelInvocationContext;
      const failure = new Error("before transport");
      const { runtime, rows } = fixture(async (context) => {
        saved = context;
        await refreshAuth(context, model);
        throw failure;
      });
      const model = turnModel(runtime);
      const requestTrace = trace(status);
      await expect(invoke(model, requestTrace)).rejects.toBe(failure);
      saved.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "late-pool" });
      await record(runtime, model, requestTrace, undefined, status, failure);
      expect(rows[0]?.providerMetadata).toEqual({
        accountId: "account-test",
        accountDisplayName: "Test account",
      });
      await record(runtime, model, requestTrace);
      expect(rows[1]?.providerMetadata).toBeUndefined();
    },
  );

  it("retry auth refresh clears a previous attempt's account and egress before a refresh failure", async () => {
    const { runtime, rows, refresh } = fixture(async (context) => {
      await refreshAuth(context, model);
      context.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "first-pool" });
      await refreshAuth(context, model, 2);
      return result;
    });
    refresh.mockResolvedValueOnce({ headersApplied: true, requestAuth: candidateAuth });
    refresh.mockRejectedValueOnce(new Error("refresh failed"));
    const model = turnModel(runtime);
    const requestTrace = trace("retry");
    await expect(invoke(model, requestTrace)).rejects.toThrow("refresh failed");
    await record(runtime, model, requestTrace, undefined, "error");
    expect(rows[0]?.providerMetadata).toBeUndefined();
  });

  it("compact stream-to-generate fallback replaces prior facts even when it reuses a trace", async () => {
    let first = true;
    const { runtime, rows } = fixture(async (context) => {
      if (first) {
        first = false;
        context.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "stream-pool" });
        throw new Error("stream failed");
      }
      context.reportResolvedEgress?.({ kind: "direct" });
      return result;
    });
    const model = createRuntimeModel(runtime, {
      selection: { providerId: FREE_PROVIDER, modelId: MODEL_ID },
    });
    const requestTrace = trace("compact");
    await expect(
      runWithModelInvocationContext({ traceContext: requestTrace }, async () => {
        for await (const _event of model.streamText({ messages: [] })) {
          /* consume */
        }
      }),
    ).rejects.toThrow("stream failed");
    await record(runtime, model, requestTrace, await invoke(model, requestTrace));
    expect(rows[0]?.providerMetadata).toEqual({ proxyRoute: "direct" });
  });

  it("stream iterator return seals callbacks, and missing usage store still consumes the collector", async () => {
    let saved!: ModelInvocationContext;
    const { runtime, rows } = fixture(async (context) => {
      saved = context;
      context.reportResolvedEgress?.({ kind: "inherit" });
      return result;
    });
    const model = turnModel(runtime, FREE_PROVIDER);
    const requestTrace = trace("stream");
    const stream = runWithModelInvocationContext({ traceContext: requestTrace }, () =>
      model.streamText({ messages: [] }),
    );
    for await (const _event of stream) {
      break;
    }
    saved.reportResolvedEgress?.({ kind: "pool", proxyPoolId: "late" });
    const store = runtime.sessionStore;
    runtime.sessionStore = undefined;
    await record(runtime, model, requestTrace);
    runtime.sessionStore = store;
    await record(runtime, model, requestTrace);
    expect(rows[0]?.providerMetadata).toBeUndefined();
  });
});

describe("api-key pool attribution outside the account whitelist", () => {
  const POOL_PROVIDER = "new-provider-pool";
  const poolAuth = (connectionId: string, label: string): ModelRequestAuth => ({
    connectionId,
    accountDisplayName: label,
    apiKey: "fake-secret-not-for-usage",
  });

  it("records the key selected for each request together with that key's own egress", async () => {
    const { runtime, rows, refresh } = fixture(
      async (context) => {
        await refreshAuth(context, model);
        // 第二把 Key 单独绑了代理池，第一把跟随全局。
        context.reportResolvedEgress?.(
          context.traceContext?.spanId === "second"
            ? { kind: "pool", proxyPoolId: "pool-hk-206", proxyDisplayName: "HK-206 香港" }
            : { kind: "inherit" },
        );
        return result;
      },
      poolAuth("pool-entry-2", "2"),
      (providerId) => providerId === POOL_PROVIDER,
    );
    refresh.mockResolvedValueOnce({
      headersApplied: true,
      requestAuth: poolAuth("pool-entry-1", "1"),
    });
    const model = turnModel(runtime, POOL_PROVIDER);
    const first = trace("first");
    const second = trace("second");
    await record(runtime, model, first, await invoke(model, first));
    await record(runtime, model, second, await invoke(model, second));
    // 白名单外的供应商带 accountSource 标记：读取侧只放行带标记的行，早期串号的残留行没有。
    expect(rows.map((row) => row.providerMetadata)).toEqual([
      {
        accountId: "pool-entry-1",
        accountDisplayName: "1",
        accountSource: "request",
        proxyRoute: "inherit",
      },
      {
        accountId: "pool-entry-2",
        accountDisplayName: "2",
        accountSource: "request",
        proxyRoute: "pool",
        proxyPoolId: "pool-hk-206",
        proxyDisplayName: "HK-206 香港",
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("fake-secret");
  });

  it("keeps no account and no marker when the request itself reported none", async () => {
    const { runtime, rows, refresh } = fixture(
      async (context) => {
        context.reportResolvedEgress?.({ kind: "inherit" });
        return {
          ...result,
          // 上游回包自带的元数据不能冒充账号，也不能带出放行标记。
          providerMetadata: {
            accountId: "forged-account",
            accountDisplayName: "Forged account",
            accountSource: "request",
            extra: "kept",
          },
        };
      },
      poolAuth("pool-entry-1", "1"),
      (providerId) => providerId === POOL_PROVIDER,
    );
    const model = turnModel(runtime, POOL_PROVIDER);
    const requestTrace = trace("unselected");
    await record(runtime, model, requestTrace, await invoke(model, requestTrace));
    expect(refresh).not.toHaveBeenCalled();
    expect(rows[0]?.providerMetadata).toEqual({ proxyRoute: "inherit", extra: "kept" });
  });
});
