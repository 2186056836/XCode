import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mock } from "node:test";
import { app, BrowserWindow, Menu, session, Tray } from "electron";
import { PlatformChannels as channels } from "@zcode/shared";
import { createDshPetOverlayController } from "../../src/main/dshPetOverlay.ts";

const scenario = process.argv.at(-1);
const profile = app.commandLine.getSwitchValue("user-data-dir");
assert.ok(profile, "launch via the smoke runner with an isolated profile");
app.setPath("userData", profile);
app.setPath("sessionData", profile);
const configPath = join(profile, "dsh-pet-overlay.json");
const hiddenPet = { id: "test-pet", name: "Hidden smoke pet", display: "none" };
const config = { enabled: true, trayEnabled: true, pets: [hiddenPet] };
const writeConfig = (value) => writeFile(configPath, JSON.stringify(value));

async function run() {
  await app.whenReady();
  // Electron exposes no Tray registry or tooltip/menu getters. Record calls after executing
  // the original native methods and use the resulting Electron Tray/Menu objects for assertions.
  const tooltip = mock.method(Tray.prototype, "setToolTip").mock;
  const menus = mock.method(Tray.prototype, "setContextMenu").mock;
  const liveTrays = () =>
    [...new Set(menus.calls.map((call) => call.this))].filter((tray) => !tray.isDestroyed());
  const expectTray = (checked, message) => {
    assert.equal(liveTrays().length, 1, message);
    const [tray] = liveTrays();
    assert.ok(tray instanceof Tray);
    assert.ok(
      tooltip.calls.some((call) => call.this === tray && call.arguments[0] === "XCode 桌面宠物"),
    );
    const menu = menus.calls.findLast((call) => call.this === tray).arguments[0];
    assert.ok(menu instanceof Menu);
    const pet = menu.items.find((item) => item.label === hiddenPet.name);
    assert.equal(pet?.type, "checkbox");
    assert.equal(pet.checked, checked);
    return tray;
  };

  // Only the blank fixture renderer has nodeIntegration. It drives the public IPC channels.
  const main = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  await main.loadURL("about:blank");
  const controller = createDshPetOverlayController({
    preloadPath: join(import.meta.dirname, "preload.cjs"),
    getMainWindow: () => main,
    logger: console,
    generateText: async () => null,
    getLastGenerateError: () => null,
    authorizePackMedia: async () => {
      throw new Error("unexpected asset request");
    },
  });
  const reload = async (value) => {
    await writeConfig(value);
    const applied = await main.webContents.executeJavaScript(`new Promise((resolve) => {
      const { ipcRenderer } = require('electron');
      ipcRenderer.once(${JSON.stringify(channels.DshPetConfigEvent)}, (_event, config) => resolve(config));
      ipcRenderer.send(${JSON.stringify(channels.DshPetReload)});
    })`);
    assert.equal(applied.enabled, value.enabled);
    assert.equal(applied.trayEnabled, value.trayEnabled);
    assert.deepEqual(
      applied.pets.map((pet) => pet.display),
      value.pets.map((pet) => pet.display),
    );
    assert.equal(controller.getWindow(), null, "hidden pets must remain windowless");
  };

  if (scenario === "reload") {
    // Starting enabled + all hidden + tray off would intentionally migrate the pet to desktop.
    await writeConfig({ ...config, enabled: false, trayEnabled: false });
    await controller.initialize();
    await reload({ ...config, trayEnabled: false });
    assert.equal(menus.callCount(), 0);
    for (const off of [{ trayEnabled: false }, { enabled: false }, { pets: [] }]) {
      await reload(config);
      const tray = expectTray(
        false,
        "reload enabling tray must register the hidden pet's native tray",
      );
      await reload({ ...config, ...off });
      assert.ok(tray.isDestroyed(), `reload ${JSON.stringify(off)} must destroy the previous tray`);
      assert.equal(liveTrays().length, 0);
    }
    // Reload immediately after saving through IPC, before the debounced disk write fires.
    const reloadedTrayEnabled = await main.webContents.executeJavaScript(`(async () => {
      const { ipcRenderer } = require('electron');
      await ipcRenderer.invoke(${JSON.stringify(channels.DshPetSetConfig)}, ${JSON.stringify(config)});
      return new Promise((resolve) => {
        ipcRenderer.once(${JSON.stringify(channels.DshPetConfigEvent)}, (_event, next) => resolve(next.trayEnabled && next.pets.length === 1));
        ipcRenderer.send(${JSON.stringify(channels.DshPetReload)});
      });
    })()`);
    assert.equal(reloadedTrayEnabled, true);
    expectTray(false, "immediate reload must retain the saved hidden pet's tray");
  } else {
    assert.ok(scenario === "startup" || scenario === "set-config");
    const visible = { ...config, pets: [{ ...hiddenPet, display: "desktop" }] };
    const startup = scenario === "startup";
    await writeConfig(startup ? visible : { ...visible, enabled: false, trayEnabled: false });
    if (!startup) await controller.initialize();
    // Hold the actual pet navigation until we've inspected the tray. Cancel before the
    // transparent window can be shown; the controller handles a failed renderer load.
    const pending = new Promise((resolve) => {
      session.defaultSession.webRequest.onBeforeRequest(
        { urls: ["file://*/*"] },
        (details, callback) => {
          if (new URL(details.url).pathname.endsWith("/dsh-pet-overlay.html")) resolve(callback);
          else callback({});
        },
      );
    });
    const apply = startup
      ? controller.initialize()
      : main.webContents.executeJavaScript(
          `require('electron').ipcRenderer.invoke(${JSON.stringify(channels.DshPetSetConfig)}, ${JSON.stringify(visible)})`,
        );
    const finish = await pending;
    try {
      expectTray(true, `${scenario} must register the checked pet before its window loads`);
    } finally {
      finish({ cancel: true });
      await apply;
    }
  }
}

run()
  .then(() => {
    console.log(`PASS ${scenario}`);
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
