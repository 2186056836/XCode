// 运行中轮次的工作区分组验收 fixture：真实的 ConversationAssistantWorkContent + 真实行 renderer。
// ?running=1（默认）模拟轮次进行中；?running=0 模拟轮次已结束。行序与用户反馈的截图一致：
// 思考 → 正文 → Agent 工具行（配对 subagent 行）。
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import { SummaryGroupBoundaryContext } from "@/v4/conversationRowContext.js";
import { buildAssistantWorkRenderItems } from "@/v4/conversationAssistantWorkItems.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnRenderUnits.js";
import { ConversationAssistantWorkContent } from "@/v4/ConversationTurnGroup.js";
import { ToolPresentationCapabilitiesProvider } from "@/ToolCallBlocks/presentationCapabilities.js";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { createRoot } from "react-dom/client";
import "@/styles.css";

const params = new URLSearchParams(location.search);
const running = params.get("running") !== "0";
const theme = params.get("theme") === "dark" ? "dark" : "light";
document.documentElement.className = `${theme} theme-zai-${theme}`;

const base = (rowId: number) => ({
  rowId,
  turnId: "turn-running",
  createdAt: rowId,
  createdAtSeq: rowId,
});
const rows = [
  {
    ...base(1),
    kind: "reasoning",
    text: "先想一下链路。",
    state: running ? "streaming" : "complete",
    durationMs: 1000,
  },
  {
    ...base(2),
    kind: "assistantText",
    text: "先派一个子智能体执行一个简单探针任务，看链路是否正常。",
    state: running ? "streaming" : "complete",
  },
  {
    ...base(3),
    kind: "toolCall",
    toolCallId: "agent-1",
    toolName: "Agent",
    status: running ? "running" : "success",
    inputText: "{}",
    input: { subagent_type: "Explore", description: "Subagent health probe" },
  },
  {
    ...base(4),
    kind: "subagent",
    parentToolCallId: "agent-1",
    subagentType: "Explore",
    status: running ? "running" : "success",
    summaryText: "Subagent health probe",
  },
] as unknown as AssistantWorkRow[];
const items = buildAssistantWorkRenderItems(rows, {
  messageStreamShowReasoning: true,
  messageStreamShowTodos: true,
});
const context = {
  workspacePath: "",
  theme,
  codePreviewSettings: {},
  messageStreamShowReasoning: true,
  messageStreamShowTodos: true,
} as unknown as ConversationRowRenderContext;

createRoot(document.getElementById("root")!).render(
  <ZCodeIntlProvider initialLocale="zh-CN">
    <TooltipProvider>
      <ToolPresentationCapabilitiesProvider value={{ readonly: true }}>
        <SummaryGroupBoundaryContext.Provider
          value={{ taskRunning: running, tailRowId: 4, autoExpandRunning: true }}
        >
          <main className="@container/conversation flex min-h-screen flex-col gap-1 bg-background p-6 text-ui-base text-foreground">
            <ConversationAssistantWorkContent items={items} context={context} />
          </main>
        </SummaryGroupBoundaryContext.Provider>
      </ToolPresentationCapabilitiesProvider>
    </TooltipProvider>
  </ZCodeIntlProvider>,
);
