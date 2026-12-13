import { describe, expect, it } from "vitest";
import { ChannelClient, ChannelServer, ProxyChannel, createQueuePair } from "@zcode/rpc";
import {
  IBroadcastService,
  IFeedbackService,
  IProjectService,
  IProxyPoolService,
  IRemoteProjectService,
  ServiceCollection,
} from "@zcode/services";
import { ServiceChannels } from "@zcode/shared";
import {
  exposeWindowHostAttachmentServices,
  resolveWindowHostServiceExposurePolicy,
} from "../src/host/windowHostAttachmentRpcPolicy.js";

type AttachmentScope = { kind: "local" | "remote" | "source-settings" };
type ClientMode = "desktop-continuous" | "web-remote-replayable";

const POOL_STATE = {
  pools: [{ id: "pool-hk-206", name: "HK-206 香港", proxyUrl: "http://127.0.0.1:8080", isActive: true, type: "http" as const }],
  providers: [],
};
const proxyPool = {
  getState: async () => POOL_STATE,
} as unknown as IProxyPoolService;

/**
 * 建一个 attachment 并经真实内存 RPC 取代理池服务的客户端代理。
 * 未发布的频道在 ChannelServer 里会挂到超时；这里把超时压短，负例才能断言「被挡住」。
 */
function attach(clientMode: ClientMode, scope: AttachmentScope | undefined) {
  const services = new ServiceCollection().register(IProxyPoolService, proxyPool);
  // 远端 scope 的窗口目录与反馈服务归控制端，必须另给一份集合。
  const windowServices = new ServiceCollection()
    .register(IProjectService, {} as IProjectService)
    .register(IRemoteProjectService, {} as IRemoteProjectService)
    .register(IBroadcastService, {} as IBroadcastService)
    .register(IFeedbackService, {} as IFeedbackService);
  const [serverProtocol, clientProtocol] = createQueuePair();
  const server = new ChannelServer(serverProtocol, "test", 150);
  const client = new ChannelClient(clientProtocol);
  exposeWindowHostAttachmentServices({
    server,
    services,
    clientMode,
    windowServices,
    ...(scope ? { attachmentScope: scope } : {}),
  });
  return ProxyChannel.toService<IProxyPoolService>(client.getChannel(ServiceChannels.ProxyPool));
}

describe("手机远控的代理池频道（XCode fork）", () => {
  it("本机 attachment 可以调用，读到的就是 Host 的代理池状态", async () => {
    await expect(attach("web-remote-replayable", { kind: "local" }).getState()).resolves.toEqual(POOL_STATE);
  });

  it.each([
    ["远端工作区", { kind: "remote" }],
    ["远端设置", { kind: "source-settings" }],
    ["未知 scope", undefined],
  ] as const)("%s 上不发布代理池：调用挂到超时", async (_name, scope) => {
    await expect(attach("web-remote-replayable", scope).getState()).rejects.toThrow(
      `Channel name '${ServiceChannels.ProxyPool}' timed out`,
    );
  });

  it("桌面端不受影响", async () => {
    await expect(attach("desktop-continuous", { kind: "local" }).getState()).resolves.toEqual(POOL_STATE);
  });

  it("本机 attachment 只比其它 scope 多出代理池一个频道", () => {
    const local = resolveWindowHostServiceExposurePolicy("web-remote-replayable", { kind: "local" });
    const base = resolveWindowHostServiceExposurePolicy("web-remote-replayable", { kind: "remote" });
    const extra = [...(local?.allowedChannels ?? [])].filter(
      (channel) => base?.allowedChannels?.has(channel) !== true,
    );

    expect(extra).toEqual([ServiceChannels.ProxyPool]);
    expect(base?.allowedChannels?.has(ServiceChannels.ProxyPool)).toBe(false);
    // 桌面没有 allowlist：服务面保持完整。
    expect(resolveWindowHostServiceExposurePolicy("desktop-continuous", { kind: "local" })).toBeUndefined();
  });
});
