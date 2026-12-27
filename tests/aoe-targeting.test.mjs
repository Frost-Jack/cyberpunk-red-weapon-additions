// Run: node --experimental-vm-modules --test tests/aoe-targeting.test.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

const root = new URL("../scripts/", import.meta.url);
const moduleId = "cyberpunk-red-weapon-additions";
const registered = new Map();
const events = new Map();
const layer = { activate() {}, preview: { addChild() {} }, _onDragLeftCancel() {} };
let size = undefined;
let preview;
let originalCalls = 0;
let autoTarget = false;
let gridTemplates = false;
let dvArgs;
const targeted = [];
const broadcasts = [];
const context = vm.createContext({
  console, setTimeout, Math, Number, Promise,
  CONST: { GRID_SNAPPING_MODES: { VERTEX: 0xF0 } },
  requestAnimationFrame: (callback) => callback(),
  foundry: { canvas: { placeables: { MeasuredTemplate: class {
    constructor(document) { this.document = document; this.layer = layer; }
    async draw() {}
    refresh() {}
  } } } },
  game: {
    i18n: { localize: (key) => key },
    userId: "user",
    user: { id: "user", color: "#ff0000", targets: new Set(),
      updateTokenTargets(ids) {
        this.targets = new Set(ids.map((id) => ({ id })));
        targeted.push(Array.from(ids));
      },
      broadcastActivity: ({ targets }) => broadcasts.push(Array.from(targets)),
    },
    settings: {
      get: (_module, key) => key === "aoeSizeTiles" ? size : key === "aoeAutoTarget" ? autoTarget
        : key === "gridTemplates" ? gridTemplates : false,
      register: (_module, key, data) => registered.set(key, data),
    },
  },
  canvas: {
    ready: false,
    activeLayer: layer,
    templates: layer,
    stage: { on: (name, handler) => events.set(name, handler), off: (name) => events.delete(name) },
    app: { view: {} },
    grid: { size: 100, distance: 2, isSquare: false,
      measurePath([start, end]) {
        return { distance: Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y)) / this.size * this.distance };
      },
      getTranslatedPoint(point, direction, distance) {
        const dx = Math.cos(direction * Math.PI / 180);
        const dy = Math.sin(direction * Math.PI / 180);
        const scale = distance / this.distance * this.size / Math.max(Math.abs(dx), Math.abs(dy));
        return { x: point.x + dx * scale, y: point.y + dy * scale };
      },
      getSnappedPoint(point, options) {
        assert.equal(options.mode, 0xF0);
        assert.equal(options.resolution, 1);
        return { x: Math.round(point.x / this.size) * this.size, y: Math.round(point.y / this.size) * this.size };
      },
    },
    scene: { grid: { distance: 2 }, createEmbeddedDocuments: async (_type, docs) => docs },
    tokens: { placeables: [] },
  },
  CONFIG: { MeasuredTemplate: { documentClass: class {
    constructor(data) { Object.assign(this, data); preview = this; }
    updateSource(data) { Object.assign(this, data); }
    toObject() { return { ...this }; }
  } } },
});
const cache = new Map();
async function load(url) {
  if (cache.has(url.href)) return cache.get(url.href);
  let mod;
  if (url.pathname.endsWith("/system-api.js")) {
    mod = new vm.SyntheticModule(["getRolls", "getDiwakoUtils", "isDiwakoActive", "getCPRConfig"], function () {
      this.setExport("getRolls", async () => ({ rollTypes: { ATTACK: "attack" } }));
      this.setExport("getDiwakoUtils", async () => null);
      this.setExport("isDiwakoActive", () => false);
      this.setExport("getCPRConfig", async () => ({ ammoTypes: {} }));
    }, { context });
  } else if (url.pathname.endsWith("/features/diwako-aoe-dv.js")) {
    mod = new vm.SyntheticModule(["registerAreaDvCheck", "areaDvAt", "measureToPoint"], function () {
      this.setExport("registerAreaDvCheck", async (args) => { dvArgs = args; });
      this.setExport("areaDvAt", async () => null);
      this.setExport("measureToPoint", () => 1);
    }, { context });
  } else {
    mod = new vm.SourceTextModule(await readFile(url, "utf8"), { context, identifier: url.href });
  }
  cache.set(url.href, mod);
  await mod.link((specifier, referring) => load(new URL(specifier, referring.identifier)));
  return mod;
}
const aoe = await load(new URL("features/aoe-targeting.js", root));
await aoe.evaluate();
const { isAreaWeapon, promptAreaAndTarget, tokensInTemplate, registerAoETargeting } = aoe.namespace;
const settings = cache.get(new URL("settings.js", root).href).namespace;
const item = (type, system, flags = {}, name = "Test") => ({
  type, system, name,
  getFlag: (_module, key) => flags[key],
});

test("recognizes launcher cyberware and configured secondary weapons", () => {
  assert.equal(isAreaWeapon(item("cyberware", { isWeapon: true, weaponType: "rocketLauncher" })), true);
  assert.equal(isAreaWeapon(item("itemUpgrade", {
    weaponType: "grenadeLauncher", modifiers: { secondaryWeapon: { configured: true } },
  })), true);
  assert.equal(isAreaWeapon(item("cyberware", { isWeapon: false, weaponType: "rocketLauncher" })), false);
});

test("recognizes thrown grenades and Molotov in English and Russian", () => {
  for (const name of ["Frag Grenade", "Осколочная граната", "Molotov Cocktail", "Коктейль Молотова"]) {
    assert.equal(isAreaWeapon(item("weapon", { weaponType: "thrownWeapon" }, {}, name)), true, name);
  }
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "thrownWeapon" }, {}, "Throwing Knife")), false);
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "heavyPistol" }, {}, "Molotov's Pistol")), false);
});

test("uses loaded projectiles, not the list of compatible ammo", () => {
  const weapon = item("weapon", { weaponType: "heavyPistol", ammoVariety: ["rocket"] });
  assert.equal(isAreaWeapon(weapon), false);
  weapon.system.loadedAmmo = item("ammo", { variety: "rocket" });
  assert.equal(isAreaWeapon(weapon), true);
  weapon.system.loadedAmmo = item("ammo", { variety: "heavyPistol" });
  assert.equal(isAreaWeapon(weapon), false);
});

test("explicit weapon and ammunition modes override automatic recognition", () => {
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "heavyPistol" }, { aoeMode: "on" })), true);
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "rocketLauncher" }, { aoeMode: "off" })), false);
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "heavyPistol",
    loadedAmmo: item("ammo", { variety: "heavyPistol" }, { aoeMode: "on" }),
  })), true);
  assert.equal(isAreaWeapon(item("weapon", { weaponType: "rocketLauncher",
    loadedAmmo: item("ammo", { variety: "rocket" }, { aoeMode: "off" }),
  })), false);
  assert.equal(isAreaWeapon(item("ammo", { variety: "rocket" }, { aoeMode: "on" })), false);
  assert.equal(isAreaWeapon(null), false);
});

test("mixed magazine checks the next round even if installed ammo differs", () => {
  const system = { weaponType: "heavyPistol", loadedAmmo: item("ammo", { variety: "rocket" }) };
  assert.equal(isAreaWeapon(item("weapon", system, {
    mixedMagazine: true, magazineStack: [{ variety: "heavyPistol" }, { variety: "rocket" }],
  })), false);
  assert.equal(isAreaWeapon(item("weapon", system, {
    mixedMagazine: true, magazineStack: [{ variety: "rocket" }],
  })), true);
  assert.equal(isAreaWeapon(item("weapon", system, {
    mixedMagazine: true, magazineStack: [{ variety: "heavyPistol", aoeMode: "on" }],
  })), true);
});

test("default blast setting and preview fallback are 5x5", async () => {
  settings.registerSettings();
  assert.equal(registered.get("aoeSizeTiles").default, 5);
  context.canvas.ready = true;
  for (const value of [undefined, 0, 5, 7]) {
    size = value;
    const placement = promptAreaAndTarget(null, null);
    await new Promise(setImmediate);
    assert.equal(preview.distance, Math.hypot((value || 5) * 2, (value || 5) * 2));
    await context.canvas.app.view.oncontextmenu({});
    assert.equal(await placement, false);
    assert.equal(events.size, 0);
  }
  context.canvas.ready = false;
});

test("fallback containment uses the rectangle corner and its actual dimensions", () => {
  context.canvas.tokens.placeables = [
    { id: "inside", center: { x: 550, y: 650 } },
    { id: "left", center: { x: 50, y: 250 } },
    { id: "right", center: { x: 650, y: 250 } },
  ];
  const doc = { x: 100, y: 200, distance: Math.hypot(10, 10), direction: 45 };
  assert.deepEqual(Array.from(tokensInTemplate(doc), (token) => token.id), ["inside"]);
});

test("precise containment takes precedence over the fallback", () => {
  context.canvas.tokens.placeables = [{ id: "inside", center: { x: 150, y: 250 } }];
  const doc = { x: 100, y: 200, object: { shape: { contains: (x, y) => x === 50 && y === 50 } } };
  assert.equal(tokensInTemplate(doc).length, 1);
});

test("placement stays centered at 5x5 after wheel rotation and targets its tokens", async () => {
  size = 5;
  autoTarget = true;
  context.canvas.ready = true;
  context.canvas.tokens.placeables = [{ id: "target", center: { x: 500, y: 600 } }];
  const sheet = { actor: { id: "actor" }, token: { object: { id: "attacker" } } };
  const weapon = item("weapon", { weaponType: "rocketLauncher" });
  const placement = promptAreaAndTarget(sheet, weapon);
  await new Promise(setImmediate);
  events.get("mousemove")({ stopPropagation() {}, data: { getLocalPosition: () => ({ x: 500, y: 600 }) } });
  context.canvas.app.view.onwheel({ stopPropagation() {}, deltaY: 1 });
  assert.equal(preview.direction, 135);
  assert.ok(Math.abs(preview.x - 750) < 1e-9);
  assert.ok(Math.abs(preview.y - 350) < 1e-9);
  assert.ok(Math.abs(Math.abs(Math.cos(preview.direction * Math.PI / 180) * preview.distance) - 10) < 1e-9);
  await events.get("mouseup")({});
  assert.equal(await placement, true);
  assert.ok(Math.abs(dvArgs.centre.x - 500) < 1e-9);
  assert.ok(Math.abs(dvArgs.centre.y - 600) < 1e-9);
  assert.equal(dvArgs.targets[0].id, "target");
  assert.deepEqual(targeted.at(-1), []);
  assert.deepEqual(broadcasts.at(-1), []);
  assert.equal(events.size, 0);
  autoTarget = false;
  context.canvas.ready = false;
});

test("square previews and placed blasts cover whole cells at odd, even, and fractional sizes", async () => {
  context.canvas.ready = true;
  context.canvas.grid.isSquare = true;
  for (const configured of [5, 4, 2.5]) {
    size = configured;
    const tiles = Math.round(configured);
    context.canvas.tokens.placeables = [];
    // One token per grid cell, including surrounding cells outside the blast.
    for (let x = -550; x <= 1550; x += 100) {
      for (let y = -550; y <= 1550; y += 100) {
        context.canvas.tokens.placeables.push({ id: `${x}:${y}`, center: { x, y } });
      }
    }
    const placement = promptAreaAndTarget(null, null);
    await new Promise(setImmediate);
    events.get("mousemove")({ stopPropagation() {}, data: { getLocalPosition: () => ({ x: 503, y: 617 }) } });
    assert.equal(preview.x % 100, 0);
    assert.equal(preview.y % 100, 0);
    assert.equal(tokensInTemplate(preview).length, tiles * tiles);
    for (let turn = 0; turn < 4; turn += 1) {
      context.canvas.app.view.onwheel({ stopPropagation() {}, deltaY: 1 });
      assert.equal(preview.x % 100, 0);
      assert.equal(preview.y % 100, 0);
      assert.equal(tokensInTemplate(preview).length, tiles * tiles);
    }
    const before = { x: preview.x, y: preview.y };
    // Native template-layer snapping can use half-cell resolution; it must not be called.
    layer.getSnappedPoint = () => { throw new Error("Half-cell layer snapping must not be used"); };
    await events.get("mouseup")({});
    assert.equal(await placement, true);
    assert.equal(preview.x, before.x);
    assert.equal(preview.y, before.y);
    delete layer.getSnappedPoint;
  }
  context.canvas.grid.isSquare = false;
  context.canvas.ready = false;
});

test("grid-based template measurement also preserves exactly 5x5 whole cells", async () => {
  size = 5;
  gridTemplates = true;
  context.canvas.ready = true;
  context.canvas.grid.isSquare = true;
  const placement = promptAreaAndTarget(null, null);
  await new Promise(setImmediate);
  assert.equal(preview.distance, 10); // Five equidistant diagonal grid steps, not Euclidean units.
  events.get("mousemove")({ stopPropagation() {}, data: { getLocalPosition: () => ({ x: 503, y: 617 }) } });
  assert.equal(preview.x % 100, 0);
  assert.equal(preview.y % 100, 0);
  assert.equal(tokensInTemplate(preview).length, 25);
  await events.get("mouseup")({});
  assert.equal(await placement, true);
  gridTemplates = false;
  context.canvas.grid.isSquare = false;
  context.canvas.ready = false;
});

test("sheet attacks resolve inherited roll attributes and cancellation aborts", async () => {
  class Sheet {
    actor = { getOwnedItem: () => item("cyberware", { isWeapon: true, weaponType: "rocketLauncher" }) };
    async _onRoll() { originalCalls += 1; return "rolled"; }
  }
  await registerAoETargeting(Sheet);
  const event = { currentTarget: {
    getAttribute: () => null,
    closest: (selector) => ({ getAttribute: () => selector === "[data-roll-type]" ? "attack" : "weapon-id" }),
  } };
  context.canvas.ready = true;
  const attack = new Sheet()._onRoll(event);
  await new Promise(setImmediate);
  await context.canvas.app.view.oncontextmenu({});
  const result = await attack;
  assert.equal(result, undefined);
  assert.equal(originalCalls, 0);
  context.canvas.ready = false;
  assert.equal(await new Sheet()._onRoll(event), "rolled");
  assert.equal(originalCalls, 1);
});

test("an empty blast clears previous targets after the attack card", async () => {
  const url = new URL("features/diwako-aoe-dv.js", root);
  const realDv = new vm.SourceTextModule(await readFile(url, "utf8"), { context, identifier: url.href });
  await realDv.link((specifier, referring) => load(new URL(specifier, referring.identifier)));
  await realDv.evaluate();
  autoTarget = true;
  context.document = { createElement: () => ({ querySelector: () => ({ dataset: { actorId: "actor", itemId: "weapon" } }) }) };
  await realDv.namespace.registerAreaDvCheck({
    item: { id: "weapon" }, actor: { id: "actor" }, attacker: { name: "Attacker" }, targets: [],
  });
  const before = targeted.length;
  const beforeBroadcast = broadcasts.length;
  await realDv.namespace.onAttackCardAreaDv({ author: { id: "user" }, content: "rollDamage" });
  await Promise.resolve();
  assert.equal(targeted.length, before + 1);
  assert.deepEqual(targeted.at(-1), []);
  assert.equal(broadcasts.length, beforeBroadcast + 1);
  assert.deepEqual(broadcasts.at(-1), []);
  autoTarget = false;
});

test("AoE mode is editable on cyberweapons and ammo, without unrelated weapon fields", async () => {
  const sheetModule = await load(new URL("features/weapon-settings.js", root));
  await sheetModule.evaluate();
  let html;
  const list = { length: 1, first() { return this; }, append: (block) => { html = block; } };
  context.jQuery = class { find() { return list; } };
  for (const target of [item("cyberware", { isWeapon: true }), item("ammo", { variety: "rocket" })]) {
    await sheetModule.namespace.onRenderItemSheet({ item: target, isEditable: true }, new context.jQuery());
    assert.ok(html.includes(`name="flags.${moduleId}.aoeMode"`));
    assert.ok(html.includes('value="auto" selected'));
    assert.ok(!html.includes("burstMultiplier"));
  }
});
