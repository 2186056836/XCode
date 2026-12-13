import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// 本次审核明确要求的时序回归；不恢复 shared/App 全量业务单测发现。
// XCode fork：Host → Agent 应答里 accountFailover 的协议契约（严格对象，加字段必须同步改 schema）。
// 身份模板：内置小红不带配套 PreFill（应用/切换身份时不再回落到内置注入轮）。
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  test: {
    include: [
      "test/godmode-templates.test.ts",
      "test/messageTelemetry.test.ts",
      "test/zcodeProtocolAccountFailover.test.ts",
      "test/source-user-agent.test.ts",
    ],
  },
});
