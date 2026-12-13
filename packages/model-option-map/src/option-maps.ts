import { compileModelOptionMap } from "./compiler.js";
import { applyOrderedJsonMergePatches, type NamedJsonMergePatch } from "./merge-patch.js";
import {
  ModelOptionMapError,
  type JsonObject,
  type JsonValue,
  type ModelOptionMapProgram,
} from "./types.js";

export interface ModelOptionMapSpecs {
  readonly reasoningLevel: { readonly map: string };
  readonly maxOutputTokens: { readonly map: string };
}

export interface ModelOptionValues {
  readonly reasoningLevel: string;
  readonly maxOutputTokens: number;
}

export interface CompiledModelOptionMaps {
  apply(body: JsonObject, values: ModelOptionValues): JsonObject;
  /**
   * 上游拒绝请求时的降级形态：保留 reasoningLevel，并删掉 maxOutputTokens 映射到的字段。
   *
   * 适用于模型未声明输出上限、超过上限时上游只回一句不透明 400 的供应商（MMSP 网关）：
   * 去掉上限后由模型取自己的默认值。
   */
  applyWithoutMaxOutputTokens(body: JsonObject, values: ModelOptionValues): JsonObject;
}

/** Model 创建时编译一次；每个请求只绑定本轮冻结的 Option value。 */
export function compileModelOptionMaps(specs: ModelOptionMapSpecs): CompiledModelOptionMaps {
  const reasoningLevel = compileModelOptionMap(specs.reasoningLevel.map, "reasoningLevel");
  const maxOutputTokens = compileModelOptionMap(specs.maxOutputTokens.map, "maxOutputTokens");
  const resolvePatches = (
    values: ModelOptionValues,
    maxOutputPatch: NamedJsonMergePatch,
  ): NamedJsonMergePatch[] => {
    if (values.reasoningLevel === undefined) {
      throw new ModelOptionMapError("reasoningLevel requires an effective value");
    }
    return [
      optionPatch("reasoningLevel", reasoningLevel, values.reasoningLevel),
      maxOutputPatch,
    ];
  };
  return Object.freeze({
    apply(body: JsonObject, values: ModelOptionValues): JsonObject {
      const patches = resolvePatches(
        values,
        optionPatch("maxOutputTokens", maxOutputTokens, values.maxOutputTokens),
      );
      return applyOrderedJsonMergePatches(body, patches);
    },
    applyWithoutMaxOutputTokens(body: JsonObject, values: ModelOptionValues): JsonObject {
      const patches = resolvePatches(values, {
        option: "maxOutputTokens",
        patch: removalPatch(
          optionPatch("maxOutputTokens", maxOutputTokens, values.maxOutputTokens).patch,
        ),
      });
      return applyOrderedJsonMergePatches(body, patches);
    },
  });
}

function optionPatch(
  option: string,
  program: ModelOptionMapProgram,
  value: string | number,
): NamedJsonMergePatch {
  return { option, patch: program.evaluate(value) };
}

/**
 * 把补丁的每个叶子换成 null：JSON Merge Patch 用 null 删键，所以同一份补丁结构
 * 取反后就是「撤销这次写入」。非空对象继续下钻，其余（标量 / 数组 / 空对象）
 * 都是整值写入，直接把所在的键删掉。
 */
function removalPatch(value: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      key,
      isNestedObject(child) ? removalPatch(child) : null,
    ]),
  );
}

function isNestedObject(value: JsonValue): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length > 0
  );
}
