import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import type { SessionId } from "@zcode/contracts";

import { queryModelUsageDetails } from "../src/storage/session-store/repositories/usage-details.js";
import { createSqliteSessionStore } from "../src/storage/session-store/sqlite-session-store.js";

/**
 * provider_metadata_json 是 TEXT 列；SQLite 读出来是字符串。
 * 旧实现只处理对象，字符串被当成「没有元数据」，于是库里有 accountDisplayName /
 * proxyDisplayName 时「使用详情」仍显示「未记录 / 跟随全局」。
 */
function createDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  // 与 migrations.ts 的 0010_usage_observability 保持一致：查询会读 variant 等列，
  // 用裁剪过的表会让测试以「no such column」失败而不是验证语义。
  db.exec(`
    create table model_usage (
      id text primary key,
      logical_request_id text not null,
      attempt_index integer not null default 0,
      session_id text not null,
      turn_id text,
      trace_id text,
      span_id text,
      assistant_message_id text,
      parent_user_message_id text,
      query_source text not null,
      provider_id text not null,
      model_id text not null,
      variant text,
      agent text,
      mode text,
      task_type text,
      status text not null,
      started_at integer not null,
      first_token_at integer,
      completed_at integer,
      duration_ms integer,
      time_to_first_token_ms integer,
      finish_reason text,
      tool_call_count integer not null default 0,
      input_tokens integer not null default 0,
      output_tokens integer not null default 0,
      reasoning_tokens integer not null default 0,
      cache_creation_input_tokens integer not null default 0,
      cache_read_input_tokens integer not null default 0,
      provider_total_tokens integer,
      computed_total_tokens integer not null default 0,
      retry_count integer not null default 0,
      retryable integer not null default 0,
      cancelled_by_user integer not null default 0,
      context_exceeded integer not null default 0,
      error_type text,
      error_code text,
      error_message text,
      raw_usage_json text,
      provider_metadata_json text
    );
  `);
  return db;
}

function insertUsage(
  db: DatabaseSync,
  metadata: string | null,
  providerId = "other:codebuddy-cn",
): void {
  db.prepare(
    `insert into model_usage
       (id, logical_request_id, session_id, query_source, provider_id, model_id, status, started_at, provider_metadata_json)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "usage-1",
    "req-1",
    "sess-1",
    "main_turn",
    providerId,
    "hy3",
    "completed",
    1_000,
    metadata,
  );
}

async function readRow(db: DatabaseSync) {
  const result = await queryModelUsageDetails(db, { page: 1, pageSize: 20 });
  return result.details[0];
}

describe("使用详情读取账号与出口代理", () => {
  it("从 TEXT 列的 JSON 文本里解出账号", async () => {
    const db = createDb();
    insertUsage(
      db,
      JSON.stringify({
        accountId: "99ab6e50-f737-43e4-8018-0073f2174c65",
        accountDisplayName: "17511880075",
      }),
    );

    const row = await readRow(db);

    expect(row?.accountDisplayName).toBe("17511880075");
    db.close();
  });

  it("从 TEXT 列的 JSON 文本里解出轮询代理", async () => {
    const db = createDb();
    insertUsage(
      db,
      JSON.stringify({ proxyPoolId: "pool-aws2-syd", proxyDisplayName: "轮询 5 个池" }),
    );

    const row = await readRow(db);

    expect(row?.proxyPoolId).toBe("pool-aws2-syd");
    expect(row?.proxyDisplayName).toBe("轮询 5 个池");
    db.close();
  });

  it.each(["pool", "direct", "inherit"] as const)("只投影已回报的出口路由 %s", async (proxyRoute) => {
    const db = createDb();
    try {
      insertUsage(db, JSON.stringify({ proxyRoute }));
      expect((await readRow(db))?.proxyRoute).toBe(proxyRoute);
    } finally {
      db.close();
    }
  });

  it.each([undefined, null, "unknown", "POOL", " direct ", "", 1, {}, []])(
    "缺失或非法出口路由保持未知：%j",
    async (proxyRoute) => {
      const db = createDb();
      try {
        insertUsage(db, JSON.stringify({ proxyRoute }));
        expect(await readRow(db)).not.toHaveProperty("proxyRoute");
      } finally {
        db.close();
      }
    },
  );

  it.each([undefined, "pool"] as const)("保留旧记录和池路由的代理名称：%s", async (proxyRoute) => {
    const db = createDb();
    try {
      insertUsage(db, JSON.stringify({ proxyRoute, proxyPoolId: "pool-example", proxyDisplayName: "Example pool" }));
      expect(await readRow(db)).toMatchObject({ proxyPoolId: "pool-example", proxyDisplayName: "Example pool" });
    } finally {
      db.close();
    }
  });

  it("没有元数据时保持缺省", async () => {
    const db = createDb();
    insertUsage(db, null);

    const row = await readRow(db);

    expect(row?.accountDisplayName).toBeUndefined();
    expect(row?.proxyDisplayName).toBeUndefined();
    db.close();
  });

  it("元数据损坏时不打挂整页", async () => {
    const db = createDb();
    insertUsage(db, "{not json");

    const row = await readRow(db);

    expect(row?.providerId).toBe("other:codebuddy-cn");
    expect(row?.accountDisplayName).toBeUndefined();
    db.close();
  });
  it("自定义 provider 不返回残留的 zai / bigmodel 账号", async () => {
    const db = createDb();
    // 上一轮账号族请求留下了 requestAuth，被粘性地记到了自定义 provider 行上。
    insertUsage(
      db,
      JSON.stringify({
        accountId: "zai:6d83a914-3b7e-4566-98b1-8c9115f9e336",
        accountDisplayName: "旅行者0075",
        proxyPoolId: "pool-aws2-syd",
        proxyDisplayName: "AWS2 悉尼",
      }),
      "new-provider-custom",
    );

    const row = await readRow(db);

    expect(row?.providerId).toBe("new-provider-custom");
    expect(row?.accountId).toBeUndefined();
    expect(row?.accountDisplayName).toBeUndefined();
    // 出口代理是 provider 级事实，与账号归属无关，仍然保留。
    expect(row?.proxyPoolId).toBe("pool-aws2-syd");
    db.close();
  });

  it("Key 池供应商：带写入侧标记的行返回本次选中的 Key", async () => {
    const db = createDb();
    try {
      insertUsage(
        db,
        JSON.stringify({
          accountId: "pool-entry-2",
          accountDisplayName: "2",
          accountSource: "request",
          proxyRoute: "pool",
          proxyPoolId: "pool-hk-206",
          proxyDisplayName: "HK-206 香港",
        }),
        "new-provider-3",
      );
      expect(await readRow(db)).toMatchObject({
        accountId: "pool-entry-2",
        accountDisplayName: "2",
        proxyPoolId: "pool-hk-206",
      });
    } finally {
      db.close();
    }
  });

  it.each([undefined, "", "stale", "REQUEST", " request", true, 1, {}])(
    "Key 池供应商：标记不是 request 时仍然不返回账号：%j",
    async (accountSource) => {
      const db = createDb();
      try {
        insertUsage(
          db,
          JSON.stringify({ accountId: "pool-entry-2", accountDisplayName: "2", accountSource }),
          "new-provider-3",
        );
        const row = await readRow(db);
        expect(row).not.toHaveProperty("accountId");
        expect(row).not.toHaveProperty("accountDisplayName");
      } finally {
        db.close();
      }
    },
  );
});

describe("真实存储往返", () => {
  it("Key 池请求的账号、放行标记与出口写进真实库后原样读回", async () => {
    const root = await mkdtemp(join(tmpdir(), "usage-details-"));
    const store = await createSqliteSessionStore({ dbPath: join(root, "session.sqlite") });
    try {
      // model_usage.session_id 外键指向 session 表，先建一条会话。
      await store.createSession({
        id: "sess-real" as SessionId,
        projectID: "project" as never,
        slug: "usage-details",
        directory: root,
        title: "usage details",
        version: "test",
      });
      const base = {
        id: "usage-real-1",
        logicalRequestId: "req-real-1",
        sessionID: "sess-real" as SessionId,
        querySource: "main_turn",
        providerId: "new-provider-3",
        modelId: "glm-test",
        status: "completed" as const,
        startedAt: 1_000,
      };
      await store.recordModelUsage({
        ...base,
        providerMetadata: {
          accountId: "pool-entry-1",
          accountDisplayName: "1",
          accountSource: "request",
          proxyRoute: "inherit",
        },
      });
      // 同一逻辑请求换 Key 重试：整份元数据被覆盖，不会留下上一次的 Key。
      await store.recordModelUsage({
        ...base,
        attemptIndex: 1,
        providerMetadata: {
          accountId: "pool-entry-2",
          accountDisplayName: "2",
          accountSource: "request",
          proxyRoute: "pool",
          proxyPoolId: "pool-hk-206",
          proxyDisplayName: "HK-206 香港",
        },
      });

      const result = await store.queryModelUsageDetails({
        page: 1,
        pageSize: 20,
        providerId: "new-provider-3",
      });

      expect(result.details).toHaveLength(1);
      expect(result.details[0]).toMatchObject({
        accountId: "pool-entry-2",
        accountDisplayName: "2",
        proxyRoute: "pool",
        proxyPoolId: "pool-hk-206",
        proxyDisplayName: "HK-206 香港",
      });
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
