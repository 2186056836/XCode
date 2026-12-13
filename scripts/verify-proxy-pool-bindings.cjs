// 可重复运行时场景：实际加载代理池源码，仅注入内存存储与假网络探针。
// 运行 node scripts/verify-proxy-pool-bindings.cjs；不构建、不读取用户配置或凭据、不发网络请求。
// App 业务单测已退役，此脚本不注册进工程 Vitest/pre-push 清单。
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createRequire } = require("node:module");
const root = path.resolve(__dirname, "..");
const repoRequire = createRequire(path.join(root, "package.json"));
const ts = repoRequire("typescript");
const cache = new Map();
let shared;
function load(relative) {
  const filename = path.resolve(root, relative);
  if (cache.has(filename)) return cache.get(filename);
  const module = { exports: {} };
  cache.set(filename, module.exports);
  const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const customRequire = (name) => {
    if (name === "@zcode/shared") return shared;
    if (name.endsWith("/descriptors.js")) return { createServiceDescriptor: (x) => x };
    if (name === "./proxyTest.js")
      return { testProxyUrl: async () => ({ ok: true, fakeProbe: true }) };
    if (name.startsWith("."))
      return load(
        path.relative(root, path.resolve(path.dirname(filename), name.replace(/\.js$/, ".ts"))),
      );
    if (name === "zod") return repoRequire(name);
    throw Error("Unexpected dependency: " + name);
  };
  vm.runInThisContext("(function(require,module,exports){" + output + "\n})", { filename })(
    customRequire,
    module,
    module.exports,
  );
  cache.set(filename, module.exports);
  return module.exports;
}
shared = {
  ...load("packages/shared/src/proxy-pool.ts"),
  ZAI_PROVIDER_ID: "zai",
  BIGMODEL_PROVIDER_ID: "bigmodel",
  ServiceChannels: { ProxyPool: "fake" },
  getModelProviderFamilySpec: (id) => ({ label: id }),
};
const { createProxyPoolService } = load("packages/services/src/proxy-pool/proxyPoolService.ts");
const clone = (x) => structuredClone(x);
const pool = (id, isActive = true) => ({
  id,
  name: id,
  proxyUrl: "http://127.0.0.1:1234/",
  isActive,
  type: "http",
});
const provider = (id, family) => ({
  providerId: id,
  effectiveConfig: {
    api: {},
    ...(family
      ? { access: { type: "zhipu-account", accountType: family } }
      : { requestProfile: "qoder" }),
  },
});
const familyProviders = () => [
  provider("account:zai-start-plan", "zai"),
  provider("account:zai-individual-coding-plan", "zai"),
  provider("account:zai-team-coding-plan", "zai"),
];
function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
function fixture(providers = [provider("other:qoder")], accounts = ["a", "b"]) {
  let settings = { proxyPools: { pools: [pool("p"), pool("q")] } };
  const hooks = {};
  const writes = [];
  const deps = {
    settingService: {
      get: async () => clone(settings),
      update: async (patch) => {
        if (hooks.writeSettings) await hooks.writeSettings(patch);
        settings = { ...settings, ...clone(patch) };
      },
    },
    getProviderSettingsView: async () => ({ providers: clone(providers) }),
    listProviderAccounts: async () =>
      accounts.map((id) => ({ id, displayName: id, active: id === accounts[0] })),
    saveProviderProxy: async (id, value) => {
      if (hooks.save) await hooks.save(id, value);
      writes.push([id, clone(value)]);
      providers.find((p) => p.providerId === id).effectiveConfig.api.proxy = clone(value);
    },
  };
  const state = {
    service: createProxyPoolService(deps),
    providers,
    hooks,
    writes,
    pools: () => settings.proxyPools?.pools || [],
    restart: () => {
      state.service = createProxyPoolService(deps);
    },
  };
  return state;
}
const bindMap = (f) => f.providers[0].effectiveConfig.api.proxy?.bindings || {};
const opts = { timeout: 3000 };

test("concurrent account saves preserve both updates", opts, async () => {
  const f = fixture();
  await Promise.all([
    f.service.saveAccountBinding("other:qoder", "a", "p"),
    f.service.saveAccountBinding("other:qoder", "b", "q"),
  ]);
  assert.deepEqual(Object.fromEntries(Object.entries(bindMap(f)).map(([id, p]) => [id, p.id])), {
    a: "p",
    b: "q",
  });
});

test("concurrent pool create preserves both pools", opts, async () => {
  const f = fixture();
  await Promise.all(
    ["new-1", "new-2"].map((name) =>
      f.service.savePool({ name, proxyUrl: "http://127.0.0.1:8888" }),
    ),
  );
  assert.deepEqual(
    f
      .pools()
      .map((p) => p.name)
      .sort(),
    ["new-1", "new-2", "p", "q"],
  );
});

for (const change of ["delete", "disable", "edit"]) {
  test(`${change} admitted behind pending binding cannot leave old snapshot`, opts, async () => {
    const f = fixture();
    const blocked = deferred(),
      entered = deferred();
    let once = true;
    f.hooks.save = async () => {
      if (once) {
        once = false;
        entered.resolve();
        await blocked.promise;
      }
    };
    const saving = f.service.saveAccountBinding("other:qoder", "a", "p");
    await entered.promise;
    let completed = false;
    const changing = (
      change === "delete"
        ? f.service.deletePool("p")
        : change === "disable"
          ? f.service.setPoolActive("p", false)
          : f.service.savePool({ ...pool("p"), proxyUrl: "http://127.0.0.1:9999/" })
    ).then(() => {
      completed = true;
    });
    await tick();
    assert.equal(completed, false);
    blocked.resolve();
    await Promise.all([saving, changing]);
    if (change === "edit") assert.equal(bindMap(f).a.proxyUrl, "http://127.0.0.1:9999/");
    else assert.equal(bindMap(f).a, undefined);
  });
  test(`binding admitted behind ${change} reads new pool state`, opts, async () => {
    const f = fixture();
    const blocked = deferred(),
      entered = deferred();
    f.hooks.writeSettings = async () => {
      entered.resolve();
      await blocked.promise;
    };
    const changing =
      change === "delete"
        ? f.service.deletePool("p")
        : change === "disable"
          ? f.service.setPoolActive("p", false)
          : f.service.savePool({ ...pool("p"), proxyUrl: "http://127.0.0.1:9999/" });
    await entered.promise;
    const saving = f.service.saveAccountBinding("other:qoder", "a", "p");
    blocked.resolve();
    await Promise.all([changing, saving]);
    if (change === "edit") assert.equal(bindMap(f).a.proxyUrl, "http://127.0.0.1:9999/");
    else assert.equal(bindMap(f).a, undefined);
  });
}

test(
  "read-repair cannot overwrite an overlapping binding save; raw read waits too",
  opts,
  async () => {
    const f = fixture();
    const old = pool("p");
    old.name = "old name";
    f.providers[0].effectiveConfig.api.proxy = { bindings: { a: old } };
    const blocked = deferred(),
      entered = deferred();
    let once = true;
    f.hooks.save = async () => {
      if (once) {
        once = false;
        entered.resolve();
        await blocked.promise;
      }
    };
    const reading = f.service.getProviderBinding("other:qoder");
    await entered.promise;
    const saving = f.service.saveAccountBinding("other:qoder", "b", "q");
    let rawDone = false;
    const rawRead = f.service.getProviderProxyBinding("other:qoder").then((value) => {
      rawDone = true;
      return value;
    });
    await tick();
    assert.equal(rawDone, false);
    blocked.resolve();
    const [, , value] = await Promise.all([reading, saving, rawRead]);
    assert.equal(value.bindings.a.name, "p");
    assert.equal(value.bindings.b.id, "q");
  },
);

test(
  "failed operation releases queue; fake network probe does not wait for mutation",
  opts,
  async () => {
    const f = fixture();
    await assert.rejects(f.service.savePool({ name: "", proxyUrl: "invalid" }));
    const blocked = deferred(),
      entered = deferred();
    f.hooks.save = async () => {
      entered.resolve();
      await blocked.promise;
      throw Error("fake disk failure");
    };
    const saving = f.service.saveAccountBinding("other:qoder", "a", "p");
    const failed = assert.rejects(saving, /fake disk failure/);
    await entered.promise;
    assert.equal((await f.service.testPool({ proxyUrl: "http://127.0.0.1:1" })).fakeProbe, true);
    blocked.resolve();
    await failed;
    delete f.hooks.save;
    await f.service.saveAccountBinding("other:qoder", "b", "q");
    assert.equal(bindMap(f).b.id, "q");
  },
);

for (const entry of ["family", "all", "member"]) {
  test(
    `partial family save resumes through ${entry} read after service restart`,
    opts,
    async () => {
      const f = fixture(familyProviders(), ["zai:A"]);
      f.hooks.save = async (id) => {
        if (id === "account:zai-start-plan") throw Error("fake member failure");
      };
      await assert.rejects(
        f.service.saveAccountBinding("zai", "zai:A", "p"),
        /fake member failure/,
      );
      await assert.rejects(f.service.getProviderBinding("zai"), /fake member failure/);
      delete f.hooks.save;
      f.providers.reverse();
      f.restart();
      if (entry === "family") await f.service.getProviderBinding("zai");
      else if (entry === "all") await f.service.getState();
      else await f.service.getProviderBinding("account:zai-start-plan");
      assert(f.providers.every((p) => p.effectiveConfig.api.proxy.bindings["zai:A"].id === "p"));
      const count = f.writes.length;
      await f.service.getProviderBinding("zai");
      assert.equal(f.writes.length, count, "consistent read must not write again");
    },
  );
}

test(
  "partial family clear keeps null tombstone across restart; no old binding revival",
  opts,
  async () => {
    const f = fixture(familyProviders(), ["zai:A"]);
    await f.service.saveAccountBinding("zai", "zai:A", "p");
    f.hooks.save = async (id) => {
      if (id === "account:zai-start-plan") throw Error("fake clear failure");
    };
    await assert.rejects(f.service.saveAccountBinding("zai", "zai:A", null), /fake clear failure/);
    delete f.hooks.save;
    f.providers.reverse();
    f.restart();
    const view = await f.service.getProviderBinding("zai");
    assert.equal(view.accounts[0].boundEntryId, undefined);
    assert(f.providers.every((p) => p.effectiveConfig.api.proxy === null));
  },
);

test(
  "retry partial family save preserves prior accounts and repairs new member",
  opts,
  async () => {
    const f = fixture(familyProviders(), ["zai:A", "zai:B"]);
    await f.service.saveAccountBinding("zai", "zai:A", "p");
    f.hooks.save = async (id) => {
      if (id === "account:zai-start-plan") throw Error("fake member failure");
    };
    await assert.rejects(f.service.saveAccountBinding("zai", "zai:B", "q"));
    delete f.hooks.save;
    await f.service.saveAccountBinding("zai", "zai:B", "q");
    f.providers.unshift(provider("account:zai-another-plan", "zai"));
    await f.service.getState();
    for (const p of f.providers) {
      assert.equal(p.effectiveConfig.api.proxy.bindings["zai:A"].id, "p");
      assert.equal(p.effectiveConfig.api.proxy.bindings["zai:B"].id, "q");
    }
  },
);

test(
  "untouched family creates no overlays; first member failure does not accept requested binding",
  opts,
  async () => {
    const f = fixture(familyProviders(), ["zai:A"]);
    await f.service.getProviderBinding("zai");
    assert.equal(f.writes.length, 0);
    f.hooks.save = async () => {
      throw Error("fake first write failure");
    };
    await assert.rejects(f.service.saveAccountBinding("zai", "zai:A", "p"));
    delete f.hooks.save;
    f.restart();
    const view = await f.service.getProviderBinding("zai");
    assert.equal(view.accounts[0].boundEntryId, undefined);
    assert.equal(f.writes.length, 0);
  },
);

test(
  "disabled pool ignored in batch distribution; reenabling never restores removed bindings",
  opts,
  async () => {
    const f = fixture();
    await f.service.applyPoolToAllAccounts("other:qoder", "p");
    await f.service.setPoolActive("p", false);
    await f.service.distributePools("other:qoder", ["p", "q"]);
    assert(Object.values(bindMap(f)).every((p) => p.id === "q"));
    await f.service.setPoolActive("p", true);
    assert(Object.values(bindMap(f)).every((p) => p.id === "q"));
    await f.service.applyPoolToAllAccounts("other:qoder", null);
    assert.deepEqual(bindMap(f), {});
  },
);

test(
  "provider-level rotation keeps selected subset and current last-candidate fallback semantics",
  opts,
  async () => {
    const p = { providerId: "free:kilo-free", effectiveConfig: { group: "free", api: {} } };
    const f = fixture([p], []);
    await f.service.saveProviderBinding(p.providerId, { strategy: "round-robin", poolIds: ["p"] });
    await f.service.savePool({ name: "unused", proxyUrl: "http://127.0.0.1:2345" });
    assert.deepEqual(
      p.effectiveConfig.api.proxy.provider.pools.map((p) => p.id),
      ["p"],
    );
    await f.service.setPoolActive("p", false);
    assert.equal(p.effectiveConfig.api.proxy.provider.pools.length, 2);
    await f.service.saveProviderBinding(p.providerId, null);
    assert.equal(p.effectiveConfig.api.proxy, null);
  },
);

for (const action of ["save", "clear"]) {
  test(
    `raw request repairs partial family ${action} after restart without UI reads`,
    opts,
    async () => {
      const f = fixture(familyProviders(), ["zai:A"]);
      if (action === "clear") await f.service.saveAccountBinding("zai", "zai:A", "p");
      f.hooks.save = async (id) => {
        if (id === "account:zai-start-plan") throw Error("fake member failure");
      };
      await assert.rejects(
        f.service.saveAccountBinding("zai", "zai:A", action === "save" ? "p" : null),
      );
      f.restart();
      await assert.rejects(
        f.service.getProviderProxyBinding("account:zai-start-plan"),
        /fake member failure/,
      );
      delete f.hooks.save;
      f.providers.reverse();
      f.restart();
      const snapshot = await f.service.getProviderProxyBinding("account:zai-start-plan");
      if (action === "save") {
        assert.equal(snapshot.bindings["zai:A"].id, "p");
        assert(f.providers.every((p) => p.effectiveConfig.api.proxy.bindings["zai:A"].id === "p"));
      } else {
        assert.equal(snapshot, undefined);
        assert(f.providers.every((p) => p.effectiveConfig.api.proxy === null));
      }
    },
  );
}

for (const change of ["delete", "disable", "edit"]) {
  test(
    `raw request reconciles ${change} whose snapshot persistence failed, without UI reads`,
    opts,
    async () => {
      const f = fixture();
      await f.service.saveAccountBinding("other:qoder", "a", "p");
      f.hooks.save = async () => {
        throw Error("fake snapshot failure");
      };
      if (change === "delete") await f.service.deletePool("p");
      else if (change === "disable") await f.service.setPoolActive("p", false);
      else await f.service.savePool({ ...pool("p"), proxyUrl: "http://127.0.0.1:9999/" });
      assert.equal(bindMap(f).a.id, "p", "snapshot remains stale after failed persistence");
      f.restart();
      await assert.rejects(
        f.service.getProviderProxyBinding("other:qoder"),
        /fake snapshot failure/,
      );
      delete f.hooks.save;
      const snapshot = await f.service.getProviderProxyBinding("other:qoder");
      if (change === "edit") {
        assert.equal(snapshot.bindings.a.proxyUrl, "http://127.0.0.1:9999/");
        assert.equal(bindMap(f).a.proxyUrl, "http://127.0.0.1:9999/");
      } else {
        assert.equal(snapshot, undefined);
        assert.equal(f.providers[0].effectiveConfig.api.proxy, null);
      }
    },
  );
}

test(
  "raw request preserves provider-level rotation without UI capability filtering",
  opts,
  async () => {
    const p = {
      providerId: "free:kilo-free",
      effectiveConfig: {
        api: {
          proxy: {
            bindings: {},
            provider: { strategy: "random", pools: [{ ...pool("q"), name: "stale-name" }] },
          },
        },
      },
    };
    const f = fixture([p], []);
    const snapshot = await f.service.getProviderProxyBinding(p.providerId);
    assert.equal(snapshot.provider.strategy, "random");
    assert.deepEqual(
      snapshot.provider.pools.map((p) => [p.id, p.name]),
      [["q", "q"]],
    );
    assert.deepEqual(p.effectiveConfig.api.proxy, snapshot);
  },
);
