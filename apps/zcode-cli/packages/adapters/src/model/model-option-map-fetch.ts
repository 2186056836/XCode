import type {
  CompiledModelOptionMaps,
  JsonObject,
  ModelOptionValues,
} from "@zcode/model-option-map";

type ProviderFetch = typeof globalThis.fetch;

export interface RawRequestBodyCapture {
  body?: JsonObject;
}

export function createModelOptionMapFetch(input: {
  readonly capture?: RawRequestBodyCapture;
  readonly fetch: ProviderFetch;
  readonly maps: CompiledModelOptionMaps;
  readonly values: ModelOptionValues;
  /**
   * 上游返回 400 时，去掉 maxOutputTokens 映射到的字段重发一次。
   *
   * 只给模型未声明输出上限、超限时只回一句不透明 400 的供应商开启（MMSP 网关）：
   * 400 在生成开始前就返回，重发几乎零成本，按默认值导入的模型因此直接可用。
   * 降级也没用时如实返回第一次的响应，错误信息不变。
   */
  readonly retryWithoutMaxOutputTokens?: boolean;
  /** 降级重发成功时的诊断回调。 */
  readonly onMaxOutputTokensFallback?: (droppedMaxOutputTokens: number) => void;
}): ProviderFetch {
  return async (request, init) => {
    const bodyText = await readRequestBody(request, init);
    if (bodyText === undefined) return input.fetch(request, init);
    // Request 的 body 只能被转移一次：重发要从发送前留下的克隆再派生一份。
    const retrySource =
      request instanceof Request && input.retryWithoutMaxOutputTokens ? request.clone() : undefined;
    const send = (source: RequestInfo | URL, body: string) =>
      source instanceof Request
        ? input.fetch(new Request(source, { ...init, body }))
        : input.fetch(source, { ...init, body });

    const body = parseJsonObject(bodyText);
    const patched = input.maps.apply(body, input.values);
    if (input.capture) input.capture.body = patched;
    const patchedBody = JSON.stringify(patched);
    const response = await send(request, patchedBody);
    if (!input.retryWithoutMaxOutputTokens || response.status !== 400) return response;

    const reduced = input.maps.applyWithoutMaxOutputTokens(body, input.values);
    const reducedBody = JSON.stringify(reduced);
    // 请求体本来就没有该字段：降级形态与原请求相同，重发没有意义。
    if (reducedBody === patchedBody) return response;
    const retried = await send(retrySource ?? request, reducedBody);
    if (!retried.ok) return response;
    if (input.capture) input.capture.body = reduced;
    input.onMaxOutputTokensFallback?.(input.values.maxOutputTokens);
    return retried;
  };
}

async function readRequestBody(
  request: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<string | undefined> {
  if (typeof init?.body === "string") return init.body;
  // Option Map 是 reasoning/max-output 的唯一请求字段权威。若 SDK 改成非文本 Body 却静默
  // 跳过 Patch，请求仍会发出但丢失两个 Option；因此有 Body 时必须 fail-closed。
  if (init?.body !== undefined && init.body !== null) {
    throw new Error("Model option maps require a JSON text request body.");
  }
  if (request instanceof Request) return request.clone().text();
  return undefined;
}

function parseJsonObject(body: string): JsonObject {
  const parsed: unknown = JSON.parse(body);
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Model option maps require a JSON object request body.");
  }
  return parsed as JsonObject;
}
