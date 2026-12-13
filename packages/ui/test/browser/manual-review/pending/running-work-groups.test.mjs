// 运行中轮次的工作区分组（真渲染）：正文与子智能体行在轮次进行中不得被套进摘要分组头。
// 自带 Vite 服务 + 无头 Chrome，不依赖 dev 桌面窗口。
//   node --test packages/ui/test/browser/manual-review/pending/running-work-groups.test.mjs
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry = "/packages/ui/test/browser/manual-review/pending/running-work-groups.fixture.tsx";
let server, browser, origin;
const artifacts = join(root, "packages/desktop/.e2e-artifacts/running-work-groups-browser");

before(async () => {
  await mkdir(artifacts, { recursive: true });
  server = await createServer({
    root,
    configFile: false,
    cacheDir: join(root, "node_modules/.vite-running-work-groups"),
    plugins: [
      react(),
      tailwindcss(),
      {
        name: "running-work-groups-fixture",
        configureServer(vite) {
          vite.middlewares.use(async (req, res, next) => {
            if (!req.url?.startsWith("/fixture?")) return next();
            res.setHeader("Content-Type", "text/html");
            res.end(
              await vite.transformIndexHtml(
                req.url,
                `<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><div id="root"></div><script type="module" src="${entry}"></script></body></html>`,
              ),
            );
          });
        },
      },
    ],
    resolve: { alias: { "@": `${root}packages/ui/src` } },
    optimizeDeps: { entries: [entry.slice(1)] },
    server: { host: "127.0.0.1", port: 0 },
  });
  await server.listen();
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch(
    process.env.CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
      : { channel: "chrome" },
  );
});
after(async () => {
  await browser?.close();
  await server?.close();
});

// 工作区直属子项：直出的行，或带组头的分组。行类型按各自的 DOM 标记识别，不读正文。
async function readStructure(page) {
  return page.evaluate(() => {
    const container = document.querySelector("main > [data-conversation-work-items]");
    if (!container) return null;
    const kindOf = (row) => {
      // Agent 工具行的配对壳把可选标记挂在行根上；RowShell 行只挂在内部的正文容器上。
      if (row.hasAttribute("data-conversation-selectable")) return "agent";
      if (
        row.querySelector(
          "[data-reasoning-content], [data-reasoning-label], [data-testid^='chat-reasoning-trigger']",
        )
      )
        return "reasoning";
      return "text";
    };
    const structure = [];
    for (const child of container.children) {
      if (child.matches("[data-consecutive-summary-group]")) {
        structure.push({
          in: "group",
          header: (child.querySelector("[data-summary-group-statistics]")?.textContent ?? "").trim(),
          rows: [...child.querySelectorAll("[data-row-id]")].map(kindOf),
        });
      } else if (child.matches("[data-row-id]")) {
        structure.push({ in: "direct", row: kindOf(child) });
      } else {
        structure.push({ in: "other", tag: child.tagName });
      }
    }
    return structure;
  });
}

async function openFixture(running, errors) {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  page.setDefaultTimeout(120000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${origin}fixture?running=${running}`, { waitUntil: "domcontentloaded" });
  await page.waitForSelector("main > [data-conversation-work-items] > *");
  return page;
}

test("轮次进行中：正文与子智能体行直出，只有单项思考提前套分组", async () => {
  const errors = [];
  const page = await openFixture(1, errors);
  try {
    assert.deepEqual(await readStructure(page), [
      { in: "group", header: "思考", rows: ["reasoning"] },
      { in: "direct", row: "text" },
      { in: "direct", row: "agent" },
    ]);
    await page.screenshot({ path: join(artifacts, "running-zh-CN.png"), fullPage: true });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});

test("轮次结束后：三项全部直出", async () => {
  const errors = [];
  const page = await openFixture(0, errors);
  try {
    assert.deepEqual(await readStructure(page), [
      { in: "direct", row: "reasoning" },
      { in: "direct", row: "text" },
      { in: "direct", row: "agent" },
    ]);
    assert.equal(await page.locator("[data-consecutive-summary-group]").count(), 0);
    await page.screenshot({ path: join(artifacts, "finished-zh-CN.png"), fullPage: true });
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
});
