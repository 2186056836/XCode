import type { ProviderApiKeyEntry } from "@zcode/provider";

/**
 * 新增 Key 的备注默认写序号：按它落在的行位置取号，序号已被别的行占用就顺延，避免备注重名。
 * 备注是自由文本，调序或删除后不跟着重排。
 */
export function nextApiKeyPoolSequenceLabel(entries: readonly ProviderApiKeyEntry[]): string {
  const taken = new Set(entries.map((entry) => (entry.label ?? "").trim()));
  let sequence = entries.length + 1;
  while (taken.has(String(sequence))) sequence += 1;
  return String(sequence);
}
