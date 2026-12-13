import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// XCode fork：按显式清单登记，不恢复 services 全量业务单测发现（与 shared 同一约定）。
// 这几个文件锁定模型请求的逐 attempt Host 应答：出口代理快照、换号身份头、热 UA 回填、
// 官方网关的官方 UA 下发。身份模板的派发用例锁住「应用内置模板时全局 PreFill 怎么变」。
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: [
      "test/modelJailbreakDispatch.test.ts",
      "test/modelRequestEgress.test.ts",
      "test/modelRequestUserAgent.test.ts",
      "test/officialSourceUserAgent.test.ts",
      "test/servicesRootBrowserGraph.test.ts",
    ],
  },
});
