/**
 * zai / bigmodel「账号族」的伪 provider 绑定分支（从 proxyPoolService 拆出，控制单文件行数）。
 *
 * 这两家的账号是 Coding Plan 的 **OAuth 账号**，挂在 oauthCredentialRepo 上，不属于任何单个
 * provider：一个 family 下有 start-plan / individual / team 等多个 provider，共享同一份账号表。
 * 因此 UI 用 family id 作为**伪 providerId** 访问这张表，绑定则整族同步写到每个成员 provider 的
 * `api.proxy`，agent 只会读到它本次实际使用的那一个。
 */
import type { ModelProviderFamilyId, ProviderProxyBinding, ProxyPoolEntry } from "@zcode/shared";
import { getModelProviderFamilySpec, refreshProviderProxyBinding } from "@zcode/shared";
import type { ProviderId, ProviderSettingsProviderView } from "@zcode/provider";
import type { AccountRotationSettings } from "../model-provider/accountRotation.js";
import type {
  ProviderBindingContext,
  ProxyProviderAccountView,
  ProxyProviderBindingView,
} from "./proxyPool.js";

export interface AccountFamilyBindingDeps {
  /** Provider 设置视图读取；「谁属于这个账号族」的权威信息在 provider 的 access 字段里。 */
  getProviderSettingsView: () => Promise<{ providers: readonly ProviderSettingsProviderView[] }>;
  /** 保存某成员 provider 的 api.proxy；传 null 表示清除绑定。 */
  saveProviderProxy: (
    providerId: ProviderId,
    binding: ProviderProxyBinding | null,
  ) => Promise<unknown>;
  /** 读取某 family 的账号（连接）列表。 */
  listProviderAccounts: (
    providerId: string,
    requestProfile: string | undefined,
  ) => Promise<ProxyProviderAccountView[]>;
  accountRotationSettings?: {
    get(providerId: string): Promise<AccountRotationSettings>;
    save(providerId: string, settings: AccountRotationSettings): Promise<void>;
  };
  logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
}

export interface AccountFamilyBinding {
  readBindingContext(family: ModelProviderFamilyId): Promise<ProviderBindingContext>;
  writeBinding(
    family: ModelProviderFamilyId,
    binding: ProviderProxyBinding | undefined,
  ): Promise<void>;
  /** 在服务队列内刷新池快照并补齐全部成员；失败时拒绝，不能返回已同步的假象。 */
  refreshBinding(
    family: ModelProviderFamilyId,
    pools: readonly ProxyPoolEntry[],
  ): Promise<ProviderProxyBinding | undefined>;
  buildView(
    family: ModelProviderFamilyId,
    pools: ProxyPoolEntry[],
  ): Promise<ProxyProviderBindingView>;
}

export function createAccountFamilyBinding(
  dependencies: AccountFamilyBindingDeps,
): AccountFamilyBinding {
  const log = dependencies.logger;

  /**
   * zai / bigmodel 的 family 成员 provider。
   *
   * 判据用 access（type=zhipu-account + accountType=family）而不是 providerId 前缀：同族
   * provider 的 id 会随套餐/模式增删（start-plan / individual / team / off-peak idle 都存在
   * 过），「谁属于这个账号族」的权威信息只在 access 里。
   */
  const resolveFamilyProviders = async (
    family: ModelProviderFamilyId,
  ): Promise<ProviderSettingsProviderView[]> => {
    const view = await dependencies.getProviderSettingsView();
    return view.providers
      .filter((provider) => {
        const access = provider.effectiveConfig.access;
        if (!access || access.type !== "zhipu-account") {
          return false;
        }
        return access.accountType === family;
      })
      .sort((left, right) =>
        left.providerId < right.providerId ? -1 : left.providerId > right.providerId ? 1 : 0,
      );
  };

  /**
   * 成员按稳定顺序写入，首个显式值就是持久化的恢复依据，不能跳过 null。
   * 原来跳过 null 会在部分解绑后从后面的旧成员读回绑定；固定排序也避免 UI 调序改变权威值。
   */
  const readFamilyBinding = (
    providers: readonly ProviderSettingsProviderView[],
  ): ProviderProxyBinding | null | undefined =>
    providers.find((provider) => provider.effectiveConfig.api?.proxy !== undefined)?.effectiveConfig
      .api?.proxy;

  const writeMembers = async (
    providers: readonly ProviderSettingsProviderView[],
    binding: ProviderProxyBinding | null,
  ): Promise<void> => {
    for (const provider of providers) {
      if (JSON.stringify(provider.effectiveConfig.api?.proxy) === JSON.stringify(binding)) continue;
      // 先保存排序靠前的成员；失败即停止，下一次读取/重试从已保存的首个显式值继续。
      await dependencies.saveProviderProxy(provider.providerId as ProviderId, binding);
    }
  };

  const writeBinding = async (
    family: ModelProviderFamilyId,
    binding: ProviderProxyBinding | undefined,
  ): Promise<void> => {
    await writeMembers(await resolveFamilyProviders(family), binding ?? null);
  };

  const refreshBinding = async (
    family: ModelProviderFamilyId,
    pools: readonly ProxyPoolEntry[],
  ): Promise<ProviderProxyBinding | undefined> => {
    const providers = await resolveFamilyProviders(family);
    const stored = readFamilyBinding(providers);
    const binding = refreshProviderProxyBinding(stored ?? undefined, pools);
    // 从未配置时不制造空 overlay；有过显式值后则检查每个成员，包含缺失成员与解绑标记。
    if (stored !== undefined) await writeMembers(providers, binding ?? null);
    return binding;
  };

  const readFamilyAccounts = async (
    family: ModelProviderFamilyId,
  ): Promise<ProxyProviderAccountView[]> =>
    dependencies.listProviderAccounts(family, undefined).catch((error: unknown) => {
      log?.warn(`[proxy-pool] list connections failed for ${family}:`, error);
      return [];
    });

  return {
    async readBindingContext(family) {
      const accounts = await readFamilyAccounts(family);
      return {
        providerId: family,
        connectionIds: accounts.map((account) => account.id),
        binding: readFamilyBinding(await resolveFamilyProviders(family)) ?? undefined,
      };
    },

    writeBinding,
    refreshBinding,

    /**
     * family 视图：账号行按 OAuth 账号表渲染，出口绑定是同族共享的那一份。
     *
     * 不走 buildProviderView：family 不是 provider（没有 providerId 对应的 config），
     * 但它有完整的「多账号 + 轮询 + 连接级出口」语义，所以投影形状与 provider 视图一致，
     * UI 侧可以直接复用 ProviderAccountBinding / ProviderAccountRotationControl。
     */
    async buildView(family, pools) {
      const binding = await refreshBinding(family, pools);
      const accounts = await readFamilyAccounts(family);
      // 单账号没有轮询意义；读取失败按「未配置」处理，不阻断整个视图。
      const accountRotation =
        accounts.length >= 2 && dependencies.accountRotationSettings
          ? await dependencies.accountRotationSettings.get(family).catch(() => undefined)
          : undefined;
      return {
        providerId: family,
        providerName: getModelProviderFamilySpec(family).label,
        // 账号表为空（未登录）时不提供连接级入口。
        supportsConnections: accounts.length > 0,
        // provider 级出口只给「无账号免费档」；family 有账号，走连接级绑定。
        supportsProviderBinding: false,
        accounts: accounts.map((account) => ({
          ...account,
          ...(binding?.bindings[account.id]
            ? { boundEntryId: binding.bindings[account.id]!.id }
            : {}),
        })),
        pools,
        ...(binding ? { binding } : {}),
        ...(accountRotation ? { accountRotation } : {}),
      };
    },
  };
}
