import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { performance } from "node:perf_hooks";
import { createRequire } from "node:module";
import path from "node:path";
import { MODULE_ID, CPR_SYSTEM_ID, FLAGS } from "../scripts/constants.js";
import CPRMod from "../../../systems/cyberpunk-red-core/modules/rolls/cpr-modifiers.js";

// A small DOM double, plus the installed Foundry v12 draw() implementation.
// These tests never connect to a world or modify its documents.
class Element {
  constructor(tag = "div") { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.attributes = {}; this.className = ""; this.listeners = {}; }
  get classList() { return { contains: (name) => this.className.split(" ").includes(name), add: (name) => { this.className += ` ${name}`; }, remove: (name) => { this.className = this.className.split(" ").filter((c) => c !== name).join(" "); } }; }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name] ?? null; }
  set innerHTML(html) {
    this.children = [];
    const stack = [this];
    for (const match of html.matchAll(/<(\/?)div\b([^>]*)>/g)) {
      if (match[1]) { if (stack.length > 1) stack.pop(); continue; }
      const child = new Element("div");
      for (const attribute of match[2].matchAll(/([\w-]+)="([^"]*)"/g)) {
        child.setAttribute(attribute[1], attribute[2]);
        if (attribute[1] === "class") child.className = attribute[2];
        if (attribute[1].startsWith("data-")) child.dataset[attribute[1].slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = attribute[2];
      }
      stack.at(-1).append(child);
      stack.push(child);
    }
  }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  after(child) { child.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, child); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  replaceChildren() { this.children = []; }
  addEventListener(name, callback) { this.listeners[name] = callback; }
  matches(selector) {
    if (selector.startsWith("[")) { const name = selector.slice(1, -1); return this.getAttribute(name) !== null; }
    if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
    const match = selector.match(/^(\w+)(?:\[([^=\]]+)(?:="([^"]+)")?\])?$/);
    return match && this.tag === match[1] && (!match[2] || this.getAttribute(match[2]) !== null && (!match[3] || this.getAttribute(match[2]) === match[3]));
  }
  querySelectorAll(selector) { const matches = []; for (const child of this.children) { if (selector.split(",").some((s) => child.matches(s.trim()))) matches.push(child); matches.push(...child.querySelectorAll(selector)); } return matches; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { return this.matches(selector) ? this : this.parent?.closest(selector); }
  get outerHTML() { return `<${this.tag} class="${this.className}">${this.textContent ?? ""}${this.children.map((child) => child.outerHTML).join("")}</${this.tag}>`; }
}
function collection(entries = []) {
  const result = [...entries];
  Object.defineProperties(result, { contents: { get: () => result }, size: { get: () => result.length } });
  result.get = (id) => result.find((entry) => entry.id === id);
  return result;
}
const corePath = process.env.FOUNDRY_JS ?? "C:/Program Files/Foundry Virtual Tabletop/resources/app/public/scripts/foundry.js";
const coreSource = await fs.readFile(corePath, "utf8");
const Handlebars = createRequire(import.meta.url)(path.resolve(path.dirname(corePath), "../../node_modules/handlebars"));
const drawStart = coreSource.indexOf("  async draw({roll, recursive=true, results=[], displayChat=true, rollMode}={})", coreSource.indexOf("class RollTable extends"));
assert.ok(drawStart > 0, "Expected installed Foundry v12 RollTable.draw");
const coreDraw = coreSource.slice(drawStart, coreSource.indexOf("  /* -------------------------------------------- */", drawStart));

async function harness() {
  const state = { messages: [], warnings: [], updates: [], applied: [], emitted: [], targetUpdates: [], activity: [], socketHandlers: new Map(), hooks: new Map(), frames: [], liveRoots: [], pans: [], pings: [], dialogCalls: 0, tableLoads: 0, randomCalls: 0, areaIds: undefined, rolls: [], selected: [], targeted: [] };
  class Roll {
    constructor(formula) { this.formula = this._formula = formula; }
    async evaluate() { state.randomCalls++; this.total = /d/.test(this.formula) ? (state.rolls.shift() ?? 1) : Number(this.formula); this.result = String(this.total); this.terms = [{ faces: Number(this.formula.match(/d(\d+)/)?.[1]), results: [{ result: this.total }] }]; return this; }
  }
  class CPRDamageRoll {}
  class CPRAttackRoll {}
  class CPRSuppressiveFireRoll extends CPRAttackRoll {}
  class CPRTableRoll {
    constructor(name, roll, template) { this.rollTitle = name; this.rollCard = template; this.rollCardExtraArgs = {}; this.resultTotal = roll.total; }
  }
  const game = {
    system: { id: CPR_SYSTEM_ID }, user: { id: "gm", isGM: true, targets: new Set() }, users: { activeGM: { isSelf: true } },
    actors: collection(), packs: collection(), tables: collection(), scenes: collection(), messages: collection(),
    modules: { get: () => ({ socket: state.socketEnabled ?? true }) },
    socket: { on: (channel, callback) => state.socketHandlers.set(channel, callback), emit: (channel, data, options) => state.emitted.push({ channel, data, options }) },
    settings: { get: (scope, key) => key === "rollMode" ? (state.mode ?? "publicroll") : `${CPR_SYSTEM_ID}.internal_critical-injury-tables` },
    i18n: { localize: (key) => key, format: (key, data) => `${key} ${JSON.stringify(data)}` },
  };
  game.users = collection([game.user, { id: "gm2", isGM: true }, { id: "attacker", isGM: false }, { id: "player", isGM: false }]);
  game.users.activeGM = { id: "gm", isSelf: true };
  game.user.updateTokenTargets = (ids) => state.targetUpdates.push(ids);
  game.user.broadcastActivity = (data) => state.activity.push(data);
  game.actors.tokens = {};
  const chat = { RenderRollCard: async (roll) => { state.renderedRoll = roll; return roll; } };
  const context = vm.createContext({
    game, Roll, console, CONFIG: { sounds: { dice: "dice.wav" } },
    foundry: { utils: { duplicate: (data) => structuredClone(data) } },
    Dialog: { prompt: async () => { state.dialogCalls++; return state.cancelPrompt ? undefined : state.choiceActorId ?? game.actors[0]?.id; } },
    canvas: { tokens: collection(), animatePan: async (point) => state.pans.push(point), ping: async (point) => state.pings.push(point) },
    Hooks: { on: (event, callback) => state.hooks.set(event, callback) },
    requestAnimationFrame: (callback) => { state.frames.push(callback); return state.frames.length; },
    document: { querySelectorAll: (selector) => state.liveRoots.flatMap((root) => root.querySelectorAll(selector)), createElement: (tag) => new Element(tag), createTextNode: (text) => Object.assign(new Element("text"), { textContent: text }) },
    ui: { notifications: { warn: (message) => state.warnings.push(message), error: (message) => state.warnings.push(message) } },
    renderTemplate: async (template, roll) => `<div>${roll.rollTitle} ${roll.resultTotal} ${roll.rollCardExtraArgs?.tableName ?? ""}</div>`,
    loadTemplates: async () => {},
    ChatMessage: { getSpeaker: ({ actor } = {}) => ({ actor: actor?.id }), getWhisperRecipients: () => [{ id: "gm" }, { id: "gm2" }], create: async (data) => { state.messages.push(data); return data; } },
  });
  const nativeDraw = vm.runInContext(`({${coreDraw}}).draw`, context);
  const makeTable = (id, name, results, flags = {}) => {
    const table = { id, name, flags, results: collection(results), replacement: false,
      getFlag: (scope, key) => { if (scope === "babele") throw Error("Babele inactive"); return table.flags[scope]?.[key]; },
      async update(data) { Object.assign(table, data); },
      async updateEmbeddedDocuments(type, changes) { for (const change of changes) Object.assign(table.results.get(change._id), change); state.updates.push(changes); },
      getResultsForRoll: (total) => table.results.filter((result) => !result.drawn && result.range[0] <= total && result.range[1] >= total),
      draw: nativeDraw,
      async resetResults() { table.results.forEach((result) => { result.drawn = false; }); state.resets = (state.resets ?? 0) + 1; },
      async toMessage(results, options) { state.messages.push({ tarot: results[0].id, options }); },
      async roll() { state.chosenTable = name; return { roll: await new Roll("2d6").evaluate(), results: [table.results[0]] }; },
    };
    table.results.forEach((result) => { result.parent = table; });
    return table;
  };
  const utils = { getUserTargetedOrSelected: (kind) => state[kind], GetCompendiumDocs: async () => { state.tableLoads++; return state.injuryTables; } };
  const imports = {
    constants: { MODULE_ID, CPR_SYSTEM_ID, FLAGS, getFlag: (item, key, fallback) => item?.getFlag?.(MODULE_ID, key) ?? fallback,
      L: (key, data) => data ? game.i18n.format(key, data) : key },
    api: { getRolls: async () => state.actualRolls ?? ({ CPRDamageRoll, CPRAttackRoll, CPRSuppressiveFireRoll, CPRTableRoll }), getSystemUtils: async () => utils, getCPRChat: async () => chat,
      getCPRModifiers: async () => CPRMod },
    area: { pendingAreaTargets: () => state.areaIds },
  };
  const synthetic = (values) => new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); }, { context });
  const constants = synthetic(imports.constants), api = synthetic(imports.api), area = synthetic(imports.area);
  const damage = new vm.SourceTextModule(await fs.readFile(new URL("../scripts/features/damage-chat.js", import.meta.url), "utf8"), { context });
  await damage.link((name) => name.endsWith("constants.js") ? constants : api); await damage.evaluate();
  const evasion = new vm.SourceTextModule(await fs.readFile(new URL("../scripts/features/evasion.js", import.meta.url), "utf8"), { context });
  await evasion.link((name) => name.endsWith("constants.js") ? constants : name.endsWith("system-api.js") ? api : name.endsWith("damage-chat.js") ? damage : area); await evasion.evaluate();
  const msg = () => {
    const message = { id: `attack${game.messages.length}`, flags: {}, speaker: { alias: "Attacker" }, whisper: [], blind: false, author: { id: "attacker" }, isContentVisible: true,
      getFlag(scope, key) { return this.flags[key]; }, async setFlag(scope, key, value) {
        const parts = key.split("."); let flags = this.flags;
        for (const part of parts.slice(0, -1)) flags = flags[part] ??= {};
        flags[parts.at(-1)] = value;
      } };
    game.messages.push(message); return message;
  };
  return { state, game, context, damage: damage.namespace, evasion: evasion.namespace, chat, msg, makeTable, CPRDamageRoll, CPRAttackRoll, CPRSuppressiveFireRoll };
}
function damageCard(faces, actions = 1) {
  const root = new Element(); root.className = "message";
  const card = new Element(); card.className = "rollcard"; root.append(card);
  const header = new Element(); header.className = "rollcard-top"; card.append(header);
  const global = new Element("a"); global.setAttribute("data-action", "applyDamage");
  global.dataset = { scope: "global", damageLocation: "body" }; header.append(global);
  const dice = new Element(); dice.className = "d6-dice-div"; card.append(dice);
  for (const face of faces) { const img = new Element("img"); img.setAttribute("src", `/systems/cyberpunk-red-core/icons/dice/red/d6_${face}_preem.svg`); dice.append(img); }
  for (let i = 0; i < actions; i++) { const button = new Element("a"); button.setAttribute("data-action", "applyDamage"); button.dataset = { scope: "local", tokenId: `target${i}`, damageLocation: "body" }; card.append(button); }
  return root;
}
function injuries(h) {
  h.game.actors.push(injuryActor(h, "defaultTarget"));
  h.state.injuryTables = [h.makeTable("other", "Other", []), ...["body", "head"].map((location) => h.makeTable(location, `Critical Injuries (${location === "head" ? "Head" : "Body"})`, [{ id: "injury", text: location }]))];
  for (const location of ["body", "head"]) {
    const id = `${CPR_SYSTEM_ID}.core_critical-injuries-${location}`;
    h.game.packs.push({ id, metadata: { id, label: `Critical Injuries (${location === "head" ? "Head" : "Body"})` },
      getIndex: async () => [{ _id: location, name: location }], getDocument: async () => ({ name: location, type: "criticalInjury", img: "injury.svg", system: { location }, effects: [{ name: "Injury penalty", changes: [{ key: "test", value: "-2" }] }], uuid: `Compendium.${id}.Item.${location}` }) });
  }
}
function injuryActor(h, id) {
  return { id, name: id, type: "character", async createEmbeddedDocuments(type, data) {
    h.state.applied.push({ actorId: id, type, data }); return data;
  } };
}

test("damage thresholds, multiple buttons, rerender and no roll/write during render", async () => {
  const h = await harness();
  for (const [faces, buttons, prompt] of [[[6, 5], 0, 0], [[6, 6], 2, 0], [[6, 6, 6], 2, 1]]) {
    const root = damageCard(faces, 2), message = h.msg();
    h.damage.onRenderDamageActions(message, root); h.damage.onRenderDamageActions(message, root);
    assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, buttons + prompt);
    assert.equal(root.querySelectorAll(".cpr-wa-tarot-prompt").length, prompt);
    assert.equal(root.querySelector(".rollcard-top").querySelectorAll(".cpr-wa-damage-action").length, 0);
  }
  assert.equal(h.state.randomCalls, 0); assert.equal(h.state.tableLoads, 0); assert.equal(h.state.updates.length, 0);
});
test("critical injuries are absent from damage headers even without per-target damage actions", async () => {
  const h = await harness(), root = damageCard([6, 6], 0);
  h.damage.onRenderDamageActions(h.msg(), root);
  assert.equal(root.querySelectorAll('a[data-action="applyDamage"]').length, 1, "retain native general Apply Damage");
  assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 0);
  assert.equal(h.state.messages.length + h.state.applied.length + h.state.randomCalls, 0);
});

test("each displayed injury button applies only to its damage target", async () => {
  const h = await harness(), root = damageCard([6, 6], 2), message = h.msg(); injuries(h);
  for (let i = 0; i < 2; i++) h.context.canvas.tokens.push({ id: `target${i}`, actor: injuryActor(h, `actor${i}`) });
  h.state.selected = [{ actor: injuryActor(h, "wrongSelectedActor") }];
  h.damage.onRenderDamageActions(message, root);
  const buttons = root.querySelectorAll(".cpr-wa-damage-action"); assert.equal(buttons.length, 2);
  for (const button of buttons) await button.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(h.state.applied.map((entry) => entry.actorId), ["actor0", "actor1"]);
  assert.equal(h.state.dialogCalls, 0);
});

for (const [name, weaponType, variety, flags, ammoMode, area] of [
  ["Grenade Launcher", "grenadeLauncher", "basic", {}, "auto", true],
  ["Rocket Launcher", "rocketLauncher", "basic", {}, "auto", true],
  ["Коктейль Молотова", "thrownWeapon", "basic", {}, "auto", true],
  ["Hand Grenade", "thrownWeapon", "basic", {}, "auto", true],
  ["Projectile Launch System (Rocket)", "heavyPistol", "rocket", {}, "auto", true],
  ["Grenade Ammo", "pistol", "grenade", {}, "auto", true],
  ["Custom Area Weapon", "pistol", "basic", { [FLAGS.AOE_MODE]: "on" }, "auto", true],
  ["Custom Area Ammo", "pistol", "basic", {}, "on", true],
  ["Fired Area Round", "pistol", "basic", { [FLAGS.MIXED_MAGAZINE]: true, [FLAGS.LAST_FIRED]: [{ variety: "basic", aoeMode: "on" }], [FLAGS.MAGAZINE_STACK]: [{ aoeMode: "off" }] }, "auto", true],
  ["Next Area Round", "pistol", "basic", { [FLAGS.MIXED_MAGAZINE]: true, [FLAGS.LAST_FIRED]: [{ variety: "basic", aoeMode: "off" }], [FLAGS.MAGAZINE_STACK]: [{ aoeMode: "on" }] }, "auto", false],
  ["Ordinary Pistol", "pistol", "basic", {}, "auto", false],
  ["Disabled Area Mode", "pistol", "basic", { [FLAGS.AOE_MODE]: "off" }, "on", false],
]) {
  test(`Tarot area exclusion: ${name}`, async () => {
    const h = await harness(), item = { id: "weapon", name, system: { weaponType, loadedAmmo: {
      system: { variety }, getFlag: (scope, key) => key === FLAGS.AOE_MODE ? ammoMode : undefined,
    } }, getFlag: (scope, key) => flags[key] };
    h.game.actors.push({ id: "attacker", items: collection([item]) });
    await h.evasion.registerChatRollContext();
    const roll = Object.assign(new h.CPRDamageRoll(), { entityData: { actor: "attacker", item: "weapon" },
      rollCardExtraArgs: {}, rollCard: `systems/${CPR_SYSTEM_ID}/templates/chat/cpr-damage-rollcard.hbs` });
    await h.chat.RenderRollCard(roll);
    const hb = Handlebars.create();
    hb.registerPartial(`systems/${CPR_SYSTEM_ID}/templates/chat/cpr-damage-rollcard.hbs`, '<div class="rollcard" data-action="applyDamage"></div>');
    const template = await fs.readFile(new URL("../templates/explosive-damage-rollcard.hbs", import.meta.url), "utf8");
    const message = h.msg();
    message.content = area ? hb.compile(template)({ ...roll }) : '<div data-action="applyDamage"></div>';
    assert.equal(roll.rollCard.includes("explosive-damage-rollcard"), area);
    if (area) assert.match(message.content, /cpr-wa-area-damage/);
    const root = damageCard([6, 6, 6], 2);
    h.damage.onRenderDamageActions(message, root); h.damage.onRenderDamageActions(message, root);
    assert.equal(root.querySelectorAll(".cpr-wa-tarot-prompt").length, Number(!area));
    assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, area ? 2 : 3, "keep injuries on each target");
    if (area) await h.damage.drawTarot(message);
    assert.equal(h.state.randomCalls + h.state.tableLoads + h.state.messages.length + h.state.updates.length, 0);
    h.game.user.isGM = false;
    const playerRoot = damageCard([6, 6, 6], 2); h.damage.onRenderDamageActions(message, playerRoot);
    assert.equal(playerRoot.querySelectorAll(".cpr-wa-tarot-prompt").length, Number(!area));
  });
}

test("old explosive markers and grenade/rocket metadata suppress Tarot while keeping per-target injuries", async () => {
  const h = await harness();
  for (const variety of ["grenade", "rocket"]) {
    const root = damageCard([6, 6, 6], 2);
    root.querySelector('a[data-action="applyDamage"]').dataset.ammoVariety = variety;
    h.damage.onRenderDamageActions(h.msg(), root);
    assert.equal(root.querySelectorAll(".cpr-wa-tarot-prompt").length, 0);
    assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 2);
  }
  const message = h.msg(); message.content = '<div data-action="applyDamage"></div><span class="cpr-wa-explosive-damage" hidden></span>';
  await h.damage.drawTarot(message); assert.equal(h.state.randomCalls + h.state.messages.length, 0);
});

test("players see Tarot prompt but no GM action; blind and secret cards stay hidden", async () => {
  const h = await harness(); h.game.user.isGM = false;
  const root = damageCard([6, 6, 6]), message = h.msg();
  h.damage.onRenderDamageActions(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 0);
  message.flags.secretInjury = true; h.damage.onRenderDamageActions(message, root);
  assert.equal(root.children.length, 0); assert.equal(root.style.display, "none");
  const blind = damageCard([6, 6, 6]); h.damage.onRenderDamageActions({ ...h.msg(), blind: true }, blind);
  assert.equal(blind.querySelectorAll(".cpr-wa-tarot-prompt").length, 0);
});
for (const [location, variety, expected] of [["head", "basic", "Head"], ["body", "basic", "Body"], ["head", "grenade", "Body"], ["head", "rocket", "Body"]]) {
  test(`injury ${location}/${variety}, choose recipient, Babele disabled`, async () => {
    const h = await harness(); injuries(h);
    const button = new Element("a"); button.dataset = { scope: "global", damageLocation: location, ammoVariety: variety };
    await h.damage.rollSecretInjury(h.msg(), button);
    assert.equal(h.state.chosenTable, `Critical Injuries (${expected})`);
    assert.equal(h.state.messages.length, 1);
    const result = h.state.messages[0];
    assert.deepEqual(result.whisper, ["gm", "gm2"]); assert.equal(result.blind, true); assert.equal(result.sound, null);
    assert.equal(result.rolls, undefined); assert.equal(h.state.updates.length, 0);
    assert.equal(h.state.applied.length, 1); assert.equal(h.state.dialogCalls, 1);
    assert.equal(h.state.applied[0].data[0].system.location, expected.toLowerCase());
    assert.equal(result.flags[MODULE_ID].injuries, undefined);
  });
}
test("explosive marker forces body injury even for an aimed head damage card", async () => {
  const h = await harness(); injuries(h);
  const root = damageCard([6, 6]), marker = new Element(); marker.className = "cpr-wa-explosive-damage"; root.append(marker);
  const button = root.querySelector('a[data-action="applyDamage"]'); button.dataset.damageLocation = "head";
  await h.damage.rollSecretInjury(h.msg(), button); assert.match(h.state.chosenTable, /Body/);
});
test("injuries fall back to targeted tokens and serialize double clicks", async () => {
  const h = await harness(); injuries(h);
  h.state.targeted = [{ actor: injuryActor(h, "target") }];
  const button = new Element("a"); button.dataset = { scope: "global", damageLocation: "body" };
  const message = h.msg(); await Promise.all([h.damage.rollSecretInjury(message, button), h.damage.rollSecretInjury(message, button)]);
  assert.equal(h.state.messages.length, 1); assert.equal(h.state.messages[0].speaker.actor, "target");
  assert.equal(h.state.applied.length, 1); assert.equal(h.state.applied[0].actorId, "target"); assert.equal(h.state.dialogCalls, 0);
});
test("per-target injury adds a separate item with effects to that actor only", async () => {
  const h = await harness(); injuries(h);
  const actor = injuryActor(h, "localTarget"); h.context.canvas.tokens.push({ id: "token", actor });
  h.state.selected = [{ actor: injuryActor(h, "wrongActor") }];
  const button = new Element("a"); button.dataset = { scope: "local", tokenId: "token", actorId: "localTarget", damageLocation: "head" };
  await h.damage.rollSecretInjury(h.msg(), button);
  assert.equal(h.state.applied.length, 1); assert.equal(h.state.applied[0].actorId, "localTarget");
  const item = h.state.applied[0].data[0];
  assert.equal(item.type, "criticalInjury"); assert.equal(item.system.location, "head"); assert.equal(item.effects[0].changes[0].value, "-2");
  assert.equal(h.state.dialogCalls, 0); assert.equal(h.state.messages[0].flags[MODULE_ID].injuries, undefined);
});
test("canceling recipient selection does not roll or add an injury", async () => {
  const h = await harness(); injuries(h); h.state.cancelPrompt = true;
  const button = new Element("a"); button.dataset = { scope: "global" };
  await h.damage.rollSecretInjury(h.msg(), button);
  assert.equal(h.state.applied.length + h.state.messages.length + h.state.randomCalls, 0);
});
test("selected recipients each receive their own injury", async () => {
  const h = await harness(); injuries(h);
  h.state.selected = [{ actor: injuryActor(h, "first") }, { actor: injuryActor(h, "second") }];
  const button = new Element("a"); button.dataset = { scope: "global", damageLocation: "body" };
  await h.damage.rollSecretInjury(h.msg(), button);
  assert.deepEqual(h.state.applied.map((entry) => entry.actorId), ["first", "second"]);
  assert.equal(h.state.messages.length, 2);
});
test("old private injury messages no longer render draggable injury chips", async () => {
  const code = await fs.readFile(new URL("../scripts/features/critical-injuries.js", import.meta.url), "utf8");
  const start = code.indexOf("export async function onRenderDamageCardInjuries");
  const context = vm.createContext({ MODULE_ID, game: { user: { isGM: true } }, SETTINGS: {}, getSetting: () => true });
  const render = vm.runInContext(`${code.slice(start).replace(/^export /, "")}; onRenderDamageCardInjuries`, context);
  await render({ getFlag: (scope, key) => key === "secretInjury" ? true : [{ uuid: "oldChip" }] }, {});
  // No DOM/jQuery exists in the context: private cards must return before touching it.
});
test("22-card deck: no replacements, one draw per damage, reset on next draw, concurrent clicks", async () => {
  const h = await harness();
  const table = h.makeTable("tarot", "Tarot", Array.from({ length: 22 }, (_, i) => ({ id: String(i), range: [i + 1, i + 1], drawn: false })), { [MODULE_ID]: { tarotDeck: true } });
  h.game.tables.push(table);
  const first = h.msg(); await Promise.all([h.damage.drawTarot(first), h.damage.drawTarot(first)]);
  await Promise.all(Array.from({ length: 21 }, () => h.damage.drawTarot(h.msg())));
  assert.equal(h.state.messages.length, 22); assert.equal(new Set(h.state.messages.map((m) => m.tarot)).size, 22);
  assert.equal(table.results.filter((result) => !result.drawn).length, 0); assert.equal(h.state.resets, undefined);
  await h.damage.drawTarot(h.msg()); assert.equal(h.state.resets, 1); assert.equal(table.results.filter((result) => !result.drawn).length, 21);
  assert.equal(h.state.randomCalls, 46, "bounded work even for last card");
});
test("Tarot only mutates on active GM, and survives a failed draw", async () => {
  const h = await harness(); h.game.users.activeGM.isSelf = false;
  await h.damage.drawTarot(h.msg()); assert.equal(h.state.randomCalls, 0);
  h.game.users.activeGM.isSelf = true; await assert.rejects(h.damage.drawTarot(h.msg()), /missingTarot/);
  h.game.tables.push(h.makeTable("deck", "Tarot", [{ id: "a", range: [1, 1] }], { [MODULE_ID]: { tarotDeck: true } }));
  await h.damage.drawTarot(h.msg()); assert.equal(h.state.messages.length, 1);
});
test("ranged REF threshold, melee exclusion, suppressed fire, and stable target snapshot", async () => {
  const h = await harness();
  const item = { id: "gun", name: "Gun", system: { isRanged: true, weaponType: "pistol" }, getFlag: () => undefined };
  h.game.actors.push({ id: "attacker", items: collection([item]) });
  const tokens = [7, 8, 9].map((ref) => ({ name: `REF ${ref}`, document: { uuid: `Scene.scene.Token.${ref}` }, actor: { getStat: () => ref } }));
  await h.evasion.registerChatRollContext(); await h.evasion.registerChatRollContext();
  const makeRoll = (Class = h.CPRAttackRoll) => Object.assign(new Class(), { rollCard: "systems/cyberpunk-red-core/templates/chat/cpr-attack-rollcard.hbs", entityData: { actor: "attacker", item: "gun", tokens }, rollCardExtraArgs: {} });
  const ranged = makeRoll(); await h.chat.RenderRollCard(ranged);
  assert.equal(ranged.rollCardExtraArgs.cprWaEvasionTargets.length, 3);
  h.game.user.targets.clear(); assert.equal(ranged.rollCardExtraArgs.cprWaEvasionTargets.length, 3);
  const suppression = makeRoll(h.CPRSuppressiveFireRoll); await h.chat.RenderRollCard(suppression); assert.equal(suppression.rollCardExtraArgs.cprWaEvasionTargets, undefined);
  item.system.isRanged = false; const melee = makeRoll(); await h.chat.RenderRollCard(melee); assert.equal(melee.rollCardExtraArgs.cprWaEvasionTargets, undefined);
});
test("blast targets are captured before delayed AoE targeting", async () => {
  const h = await harness();
  const item = { id: "grenade", name: "Grenade", system: { weaponType: "thrownWeapon" }, getFlag: () => undefined };
  h.game.actors.push({ id: "attacker", items: collection([item]) });
  h.context.canvas.tokens.push({ id: "target", name: "Target", document: { uuid: "Scene.scene.Token.target" }, actor: { getStat: () => 8 } });
  h.state.areaIds = ["target"];
  await h.evasion.registerChatRollContext();
  const roll = Object.assign(new h.CPRAttackRoll(), { entityData: { actor: "attacker", item: "grenade", tokens: [] }, rollCardExtraArgs: {}, rollCard: "systems/cyberpunk-red-core/templates/chat/cpr-attack-rollcard.hbs" });
  await h.chat.RenderRollCard(roll); assert.equal(roll.rollCardExtraArgs.cprWaEvasionTargets[0].name, "Target");
});
test("attack broadcasts the author's initial targets before the GM first renders the card", async () => {
  const h = await harness(), gm = await harness(), { message, token } = evasionFixture(gm);
  const item = { id: "gun", system: { isRanged: true }, getFlag: () => undefined };
  h.game.actors.push({ id: "attacker", items: collection([item]) });
  h.context.canvas.scene = { id: "scene" };
  h.game.user = h.game.users.get("attacker"); h.game.user.targets = new Set([token]);
  h.game.user.broadcastActivity = (data) => h.state.activity.push(data);
  // The GM has not received target activity yet (e.g. after a reload).
  const author = gm.game.users.get("attacker"); author.targets = new Set();
  message.flags = {};
  h.chat.RenderRollCard = async () => {
    assert.equal(h.state.activity.length, 1, "send activity before publishing the attack");
    const activity = h.state.activity[0];
    assert.equal(activity.sceneId, "scene");
    assert.deepEqual(Array.from(activity.targets), ["target"]);
    author.targets = new Set(activity.targets.map((id) => gm.game.scenes.get(activity.sceneId).tokens.get(id)));
    const root = new Element(); root.innerHTML = message.content;
    gm.evasion.onRenderEvasion(message, root);
    assert.ok(root.querySelector(".cpr-wa-evasion-target").classList.contains("is-targeted"));
    assert.equal(root.querySelectorAll(".cpr-wa-evasion-result").length, 0);
    assert.equal(gm.state.emitted.length + gm.state.targetUpdates.length, 0, "no GM target click needed");
  };
  await h.evasion.registerChatRollContext();
  const roll = Object.assign(new h.CPRAttackRoll(), { entityData: { actor: "attacker", item: "gun", tokens: [token] },
    rollCardExtraArgs: {}, rollCard: "systems/cyberpunk-red-core/templates/chat/cpr-attack-rollcard.hbs" });
  await h.chat.RenderRollCard(roll);
});

for (const autoTarget of [true, false]) {
  test(`blast auto-target ${autoTarget} synchronizes selection without a GM click and preserves deferred timing`, async () => {
    const h = await harness(), gm = await harness(), { message, token } = evasionFixture(gm);
    h.game.user = h.game.users.get("attacker"); h.game.userId = h.game.user.id;
    h.game.user.targets = new Set();
    h.game.user.broadcastActivity = (data) => h.state.activity.push(data);
    h.game.user.updateTokenTargets = (ids) => {
      h.state.targetUpdates.push(ids); h.game.user.targets = new Set(ids.map(() => token));
    };
    h.context.document = { createElement: () => ({ set innerHTML(value) {},
      querySelector: () => ({ dataset: { actorId: "attacker", itemId: "grenade" } }) }) };
    const constants = { MODULE_ID, L: (key) => key };
    const settings = { SETTINGS: { AOE_AUTO_TARGET: "auto", DIWAKO_AOE_DV: "dv" }, getSetting: (key) => key === "auto" && autoTarget };
    const api = { getDiwakoUtils: async () => null, isDiwakoActive: () => false };
    const area = new vm.SourceTextModule(await fs.readFile(new URL("../scripts/features/diwako-aoe-dv.js", import.meta.url), "utf8"), { context: h.context });
    await area.link((name) => {
      const values = name.endsWith("constants.js") ? constants : name.endsWith("settings.js") ? settings : api;
      return new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); }, { context: h.context });
    });
    await area.evaluate();
    await area.namespace.registerAreaDvCheck({ item: { id: "grenade" }, actor: { id: "attacker" }, attacker: { name: "Attacker" }, targets: [token] });
    message.content = '<div data-action="rollDamage"></div>';
    const done = area.namespace.onAttackCardAreaDv(message);
    assert.equal(h.state.targetUpdates.length + h.state.activity.length, 0, "do not target inside the synchronous chat hook");
    await done;
    assert.equal(h.state.targetUpdates.length, Number(autoTarget)); assert.equal(h.state.activity.length, Number(autoTarget));
    if (autoTarget) {
      assert.deepEqual(Array.from(h.state.activity[0].targets), ["target"]);
      const author = gm.game.users.get("attacker");
      author.targets = new Set(h.state.activity[0].targets.map((id) => gm.game.scenes.get("scene").tokens.get(id)));
      message.content = '<div class="cpr-wa-evasion-targets" data-scene-id="scene" data-attack-total="16"></div>';
      message.flags = {};
      const root = new Element(); root.innerHTML = message.content;
      gm.evasion.onRenderEvasion(message, root);
      assert.ok(root.querySelector(".cpr-wa-evasion-target").classList.contains("is-targeted"));
      assert.equal(gm.state.emitted.length + gm.state.targetUpdates.length, 0);
    }
  });
}

for (const [className, attackType, location] of [["CPRAttackRoll", undefined, "body"], ["CPRAimedAttackRoll", "aimed", "head"], ["CPRAutofireRoll", "autofire", "body"]]) {
  test(`${className} preserves the native template and offers Evasion to the GM and the defender`, async () => {
    const h = await harness(), { message, token } = evasionFixture(h);
    const Rolls = await systemRolls(h); h.state.actualRolls = Rolls;
    const item = { id: "gun", name: "Heavy Long-Barreled Pistol", system: { isRanged: true }, getFlag: () => undefined };
    h.game.actors.push({ id: "attacker", items: collection([item]) });
    h.game.users.get("attacker").targets = new Set([token]); message.flags = {};
    const hb = Handlebars.create();
    hb.registerHelper("localize", (key) => key);
    hb.registerHelper("cprFindConfigValue", (group, value) => value);
    hb.registerHelper("cprGetLocalizedlNameKey", (key) => key);
    hb.registerHelper("cprCompare", () => false);
    h.context.loadTemplates = async (paths) => {
      for (const template of paths) hb.registerPartial(template, await fs.readFile(new URL(`../../../${template}`, import.meta.url), "utf8"));
    };
    const wrapper = hb.compile(await fs.readFile(new URL("../templates/evasion-attack-rollcard.hbs", import.meta.url), "utf8"));
    h.chat.RenderRollCard = async (roll) => wrapper({ ...roll });
    await h.evasion.registerChatRollContext();
    const roll = new Rolls[className](item.name, "REF", 8, "Handgun", 6, "pistol");
    const nativeTemplate = roll.rollCard;
    roll.entityData = { actor: "attacker", item: "gun", tokens: [token] };
    roll.initialRoll = 6; roll.resultTotal = 30;
    const content = await h.chat.RenderRollCard(roll);
    assert.equal(roll.rollCardExtraArgs.cprWaAttackTemplate, nativeTemplate);
    assert.match(content, new RegExp(`data-damage-location="${location}"`));
    if (attackType) assert.match(content, new RegExp(`data-attack-type="${attackType}"`));
    assert.match(content, /cpr-wa-evasion-targets/); assert.match(content, /data-attack-total="30"/);
    assert.match(content, /Heavy Long-Barreled Pistol/);
    message.content = content;
    const root = new Element(); root.innerHTML = content;
    h.evasion.onRenderEvasion(message, root);
    assert.equal(root.querySelectorAll('a[aria-label="evasion.roll"]').length, 1);
    assert.ok(root.querySelector(".cpr-wa-evasion-target").classList.contains("is-targeted"));
    h.game.user = h.game.users.get("player");
    const playerRoot = new Element(); playerRoot.innerHTML = content;
    h.evasion.onRenderEvasion(message, playerRoot);
    assert.equal(playerRoot.querySelectorAll('a[aria-label="evasion.roll"]').length, 1);
    assert.equal(playerRoot.querySelectorAll(".cpr-wa-damage-action").length, 1);
    assert.equal(playerRoot.querySelectorAll(".is-targeted").length, 0);
    assert.equal(h.state.messages.length + h.state.randomCalls, 0);
  });
}

test("unrelated chat render does no compendium, random, or document work (benchmark)", async () => {
  const h = await harness(), root = new Element(), message = h.msg();
  const start = performance.now();
  for (let i = 0; i < 10000; i++) { h.damage.onRenderDamageActions(message, root); h.evasion.onRenderEvasion(message, root); }
  console.log(`10,000 unrelated chat renders: ${(performance.now() - start).toFixed(1)} ms (DOM double, not an FPS measurement)`);
  assert.equal(h.state.tableLoads + h.state.randomCalls + h.state.updates.length, 0);
});

async function systemRolls(h) {
  const code = await fs.readFile(new URL("../../../systems/cyberpunk-red-core/modules/rolls/cpr-rolls.js", import.meta.url), "utf8");
  const module = new vm.SourceTextModule(code, { context: h.context });
  await module.link((name) => {
    const values = name.includes("logger") ? { default: console }
      : name.includes("dice-handler") ? { default: { handle3dDice() { throw Error("Private roll must not broadcast dice"); } } }
      : name.includes("systemUtils") ? { default: { Localize: (key) => key, slugify: (name) => name.toLowerCase() } }
      : {};
    return new vm.SyntheticModule(Object.keys(values), function () { for (const [key, value] of Object.entries(values)) this.setExport(key, value); }, { context: h.context });
  });
  await module.evaluate(); return module.namespace;
}
for (const [dice, attack, expected, success] of [[[5], 16, 16, true], [[10, 3], 25, 24, false], [[1, 6], 7, 6, false]]) {
  test(`system Evasion math, including critical dice and defender ties: ${dice}`, async () => {
    const h = await harness(); const { CPRSkillRoll } = await systemRolls(h);
    const skill = { id: "evasion", type: "skill", name: "Evasion", createRoll: () => {
      const roll = new CPRSkillRoll("DEX", 7, "Evasion", 6);
      roll.addMod([{ value: -2, source: "armor" }]);
      roll.handleRollDialog = async () => true;
      return roll;
    }, confirmRoll: (roll) => roll };
    const actor = { id: "defender", type: "character", isOwner: true, getStat: () => 8, items: collection([skill]) };
    h.state.rolls.push(...dice); h.state.mode = "blindroll";
    const message = h.msg(); message.content = "Original attack";
    const result = await h.evasion.rollEvasion(message, { actor, id: "token", name: "Defender" }, attack, {});
    assert.equal(result.total, expected); assert.equal(result.dodged, success);
    assert.equal(message.flags.evasionResults.token.total, expected);
    assert.equal(message.content, "Original attack"); assert.equal(h.state.messages.length, 0);
    assert.match(h.evasion.evasionTooltip(result), /DEX: \+7/);
    assert.match(h.evasion.evasionTooltip(result), /armor: -2/);
  });
}
test("first Tarot draw creates a persistent world deck without changing the compendium", async () => {
  const h = await harness(); const sourceData = { _id: "source", name: "Tarot Cards", replacement: true, results: [{ _id: "card", id: "card", range: [1, 1], drawn: true }] };
  h.game.packs.push({ id: `${CPR_SYSTEM_ID}.dlc_night-city-tarot`, getDocuments: async () => [{ results: { size: 1 }, toObject: () => structuredClone(sourceData) }] });
  h.context.RollTable = { create: async (data) => {
    h.state.createdDeck = data;
    const table = h.makeTable("deck", data.name, data.results, data.flags); h.game.tables.push(table); return table;
  } };
  await h.damage.drawTarot(h.msg());
  assert.equal(h.state.createdDeck.replacement, false); assert.equal(h.state.createdDeck.ownership.default, 0);
  assert.equal(sourceData.results[0].drawn, true); assert.equal(h.state.messages.length, 1);
});

function evasionFixture(h, dodged = true) {
  const actor = { id: "defender", name: "Defender", type: "character", isOwner: true, getStat: () => 8,
    testUserPermission: (user) => user.isGM || user.id === "player" };
  const token = { id: "target", name: "Defender", uuid: "Scene.scene.Token.target", actor, object: { center: { x: 120, y: 240 } } };
  h.game.scenes.push({ id: "scene", tokens: collection([token]) }); h.context.canvas.scene = { id: "scene" };
  const message = h.msg();
  message.content = '<div class="cpr-wa-evasion-target" data-token-uuid="Scene.scene.Token.target" data-attack-total="16"><span>Defender</span></div>';
  const result = { total: dodged ? 16 : 12, attack: 16, dodged, initial: 5, statName: "DEX", stat: 7,
    skillName: "Evasion", skill: 6, mods: [{ source: "Armor", value: -2 }], additional: [], luck: 0 };
  message.flags.evasionResults = { target: result };
  return { message, token, actor, result };
}
test("original attack shows colored result and breakdown only to GM; rendering stays idempotent", async () => {
  const h = await harness(), { message } = evasionFixture(h);
  const root = new Element(); root.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, root); h.evasion.onRenderEvasion(message, root);
  const status = root.querySelector(".cpr-wa-evasion-result");
  assert.ok(status.classList.contains("cpr-wa-evasion-success")); assert.match(status.title, /1d10: 5/); assert.match(status.title, /Armor: -2/);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-result").length, 1); assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 5);
  const controls = root.querySelector(".cpr-wa-evasion-controls");
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-controls").length, 1);
  assert.equal(status.parent, controls);
  assert.ok(controls.querySelectorAll(".cpr-wa-damage-action").every((button) => button.querySelectorAll("text").length === 0));
  assert.equal(h.state.targetUpdates.length + h.state.messages.length + h.state.emitted.length, 0);
  h.game.user.isGM = false; const playerRoot = new Element(); playerRoot.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, playerRoot);
  assert.equal(playerRoot.querySelectorAll(".cpr-wa-evasion-result").length, 0);
  assert.equal(playerRoot.querySelectorAll(".cpr-wa-damage-action").length, 0);
  assert.equal(playerRoot.querySelectorAll(".cpr-wa-evasion-target").length, 0);
});
test("eye appears after the first Evasion and reveals the original card without waiting for every target", async () => {
  const h = await harness(), { message } = evasionFixture(h), pending = anotherAttackTarget(h, "pending");
  h.game.users.get("attacker").targets = new Set([pending]);
  const originalContent = message.content, root = new Element(); root.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, root); h.evasion.onRenderEvasion(message, root);
  const eye = root.querySelector(".cpr-wa-evasion-reveal"); assert.ok(eye);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-reveal").length, 1);
  assert.equal(root.querySelector(".cpr-wa-evasion-footer").children[0], eye);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 0);
  assert.equal(eye.getAttribute("aria-pressed"), "false");
  await eye.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(message.flags.evasionRevealed, true); assert.equal(message.content, originalContent);
  assert.equal(h.state.messages.length + h.state.randomCalls + h.state.targetUpdates.length + h.state.emitted.length, 0);
  const reloaded = new Element(); reloaded.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, reloaded);
  const revealedEye = reloaded.querySelector(".cpr-wa-evasion-reveal");
  assert.equal(revealedEye.getAttribute("aria-pressed"), "true");
  assert.equal(revealedEye.getAttribute("aria-disabled"), null);
  assert.equal(revealedEye.classList.contains("disabled"), false);
  assert.equal(revealedEye.title, "evasion.hide");
  await revealedEye.listeners.click({ preventDefault() {}, stopPropagation() {} });
  assert.equal(message.flags.evasionRevealed, false);
  h.game.user = h.game.users.get("player");
  const hiddenAgain = new Element(); hiddenAgain.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, hiddenAgain);
  assert.equal(hiddenAgain.querySelectorAll(".cpr-wa-evasion-result, .cpr-wa-damage-action").length, 0);
  h.game.user = h.game.users.get("gm");
  h.evasion.onRenderEvasion(message, reloaded);
  assert.equal(reloaded.querySelectorAll(".cpr-wa-evasion-result").length, 1, "GM retains private results");
  assert.equal(reloaded.querySelector(".cpr-wa-evasion-reveal").getAttribute("aria-pressed"), "false");
});

test("revealed player cards show success and failure even for unowned targets, with no actions or skill breakdown", async () => {
  const h = await harness(), { message, token } = evasionFixture(h), failed = anotherAttackTarget(h, "failed");
  const pending = anotherAttackTarget(h, "pending");
  h.game.users.get("attacker").targets = new Set([token, failed, pending]);
  await message.setFlag(MODULE_ID, "evasionResults.failed", { total: 0, dodged: false, tokenUuid: failed.uuid });
  await h.evasion.toggleEvasionVisibility(message);
  token.actor.isOwner = failed.actor.isOwner = false;
  h.game.user = h.game.users.get("player");
  const root = new Element(); root.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, root); h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-target").length, 2, "omit unrolled targets");
  const success = root.querySelector(".cpr-wa-evasion-success"), failure = root.querySelector(".cpr-wa-evasion-failure");
  assert.ok(success); assert.ok(failure);
  assert.equal(success.children[1].textContent, " 16"); assert.equal(failure.children[1].textContent, " 0");
  assert.equal(success.title, "evasion.success"); assert.equal(failure.title, "evasion.failure");
  assert.equal(root.querySelectorAll(".cpr-wa-target-name")[0].textContent, "Defender");
  assert.equal(root.querySelectorAll(".cpr-wa-damage-action, .cpr-wa-evasion-footer, .is-targeted").length, 0);
  assert.equal(h.state.messages.length + h.state.randomCalls + h.state.targetUpdates.length + h.state.emitted.length, 0);
});

test("no reveal button or reveal flag before any Evasion result exists", async () => {
  const h = await harness(), { message } = evasionFixture(h); message.flags = {};
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-reveal, .cpr-wa-evasion-footer").length, 0);
  await h.evasion.toggleEvasionVisibility(message); assert.equal(message.flags.evasionRevealed, undefined);
});

test("players cannot reveal Evasion by calling the handler or submitting a socket command", async () => {
  const h = await harness(), { message } = evasionFixture(h); h.game.user = h.game.users.get("player");
  await h.evasion.toggleEvasionVisibility(message);
  await h.evasion.onEvasionSocket({ type: "reveal-evasion", userId: "player", messageId: message.id }, "player");
  assert.equal(message.flags.evasionRevealed, undefined);
  assert.equal(h.state.messages.length + h.state.targetUpdates.length + h.state.emitted.length, 0);
});

test("revealing results preserves blind, whisper, and self-roll visibility", async () => {
  const h = await harness(), { message } = evasionFixture(h);
  for (const [blind, whisper, visible] of [[false, [], true], [false, ["gm"], false], [false, ["attacker"], false], [false, ["player"], true], [true, ["gm"], false]]) {
    h.game.user = h.game.users.get("gm"); message.flags.evasionRevealed = false;
    message.blind = blind; message.whisper = whisper; message.isContentVisible = true;
    await h.evasion.toggleEvasionVisibility(message);
    assert.equal(message.blind, blind); assert.equal(message.whisper, whisper);
    h.game.user = h.game.users.get("player"); message.isContentVisible = visible;
    const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
    assert.equal(root.querySelectorAll(".cpr-wa-evasion-result").length, Number(visible));
    assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 0);
  }
  assert.equal(h.state.messages.length + h.state.emitted.length, 0);
});

test("failed Evasion renders red on the GM attack card", async () => {
  const h = await harness(), { message } = evasionFixture(h, false), root = new Element(); root.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, root);
  assert.ok(root.querySelector(".cpr-wa-evasion-result").classList.contains("cpr-wa-evasion-failure"));
  assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 5);
});
test("remove target icon appears only after Evasion, including a zero result", async () => {
  const h = await harness(), { message } = evasionFixture(h); message.flags = {};
  const before = new Element(); before.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, before);
  assert.equal(before.querySelectorAll(".cpr-wa-damage-action").length, 2);
  assert.equal(before.querySelectorAll(".cpr-wa-evasion-result").length, 0);
  message.flags.evasionResults = { target: { total: 0, attack: 16, dodged: false, initial: 1, stat: 0, skill: 0 } };
  const after = new Element(); after.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, after);
  assert.equal(after.querySelectorAll(".cpr-wa-damage-action").length, 5);
});
for (const dodged of [true, false]) {
  test(`GM can optionally remove attacker target after Evasion ${dodged ? "success" : "failure"}`, async () => {
    const h = await harness(), { message, token } = evasionFixture(h, dodged);
    h.evasion.requestAttackTargets(message, "toggle-target", token);
    assert.equal(h.state.targetUpdates.length, 0); assert.equal(h.state.emitted.length, 1);
    const request = h.state.emitted[0].data;
    const player = h.game.users.get("attacker"); h.game.user = player;
    player.targets = new Set([token, { id: "otherTarget" }]);
    player.updateTokenTargets = (ids) => h.state.targetUpdates.push(ids);
    player.broadcastActivity = (data) => h.state.activity.push(data);
    await h.evasion.onEvasionSocket(request, "gm");
    assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["otherTarget"]); assert.deepEqual(Array.from(h.state.activity[0].targets), ["otherTarget"]);
    assert.equal(h.state.messages.length, 0);
  });
}
test("untarget cannot be requested by a player and does not clear a different scene", async () => {
  const h = await harness(), { message, token } = evasionFixture(h);
  h.game.user.isGM = false; h.evasion.requestAttackTargets(message, "toggle-target", token); assert.equal(h.state.emitted.length, 0);
  h.game.user.isGM = true; message.author = h.game.user; h.context.canvas.scene.id = "anotherScene";
  h.evasion.requestAttackTargets(message, "toggle-target", token); assert.equal(h.state.targetUpdates.length, 0);
});
test("GM can remove its own attack target without a socket round trip", async () => {
  const h = await harness(), { message, token } = evasionFixture(h);
  message.author = h.game.user; h.game.user.targets = new Set([token, { id: "other" }]);
  h.evasion.requestAttackTargets(message, "toggle-target", token);
  assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["other"]); assert.equal(h.state.emitted.length, 0);
});
test("player cannot submit an Evasion result through the socket", async () => {
  const h = await harness(), { message, token } = evasionFixture(h); message.flags = {};
  await h.evasion.onEvasionSocket({ type: "evasion-result", userId: "player", messageId: message.id, tokenUuid: token.uuid,
    result: { total: 16, attack: 100, dodged: false, initial: 5, stat: 7, skill: 6 } }, "player");
  assert.equal(message.flags.evasionResults, undefined);
  assert.equal(h.state.messages.length + h.state.targetUpdates.length, 0);
});
test("socket rejects results for an unowned actor and targets absent from the attack", async () => {
  const h = await harness(), { message, token } = evasionFixture(h); message.flags = {};
  const data = { type: "evasion-result", userId: "attacker", messageId: message.id, tokenUuid: token.uuid, result: { total: 16 } };
  await h.evasion.onEvasionSocket(data, "attacker"); assert.equal(message.flags.evasionResults, undefined);
  data.userId = "player"; data.tokenUuid = "Scene.scene.Token.notTargeted";
  await h.evasion.onEvasionSocket(data, "player"); assert.equal(message.flags.evasionResults, undefined);
});
test("a non-owner cannot roll Evasion even by directly calling the handler", async () => {
  const h = await harness(), { message, token, actor } = evasionFixture(h); message.flags = {};
  const { CPRSkillRoll } = await systemRolls(h);
  actor.items = collection([{ id: "evasion", type: "skill", name: "Evasion", createRoll() {
    const roll = new CPRSkillRoll("DEX", 7, "Evasion", 6); roll.handleRollDialog = async () => true; return roll;
  }, confirmRoll: (roll) => roll }]);
  h.game.user = h.game.users.get("attacker"); actor.isOwner = false; h.state.rolls.push(5);
  const result = await h.evasion.rollEvasion(message, token, 16, {});
  assert.equal(result, undefined); assert.equal(h.state.emitted.length + h.state.randomCalls, 0);
  assert.equal(message.flags.evasionResults, undefined); assert.equal(h.state.messages.length + h.state.targetUpdates.length, 0);
});
async function defenderClient(userId) {
  const h = await harness(), { message, token, actor } = evasionFixture(h);
  const { CPRSkillRoll } = await systemRolls(h);
  h.game.user = h.game.users.get(userId);
  message.author = h.game.users.get("gm"); message.flags = {};
  actor.system = { stats: { luck: { value: 4 } } };
  actor.update = async (change) => {
    h.state.updates.push(change);
    actor.system.stats.luck.value = change["system.stats.luck.value"];
  };
  actor.allApplicableEffects = () => [];
  const defaultMod = { id: "default", source: "Light", value: -1, isSituational: true };
  actor.itemTypes = { role: [{ getRoleMods: () => [defaultMod] }] };
  const extra = CPRMod.getDefaultSituationalMods().find((mod) => mod.id === "extraTime-coreBook");
  actor.items = collection([{ type: "skill", name: "Evasion", createRoll() {
    const roll = new CPRSkillRoll("DEX", 7, "Evasion", 6);
    roll.addMod([{ source: "Armor", value: -2 }, defaultMod]);
    roll.handleRollDialog = async () => {
      h.state.dialogCalls++;
      roll.removeMod(defaultMod.id); roll.addMod([extra]);
      roll.additionalMods = [-1]; roll.luck = 2;
      return h.state.dialog ? h.state.dialog() : true;
    };
    return roll;
  }, confirmRoll: (roll) => roll }]);
  const render = () => {
    const root = new Element(); root.innerHTML = message.content;
    h.evasion.onRenderEvasion(message, root); return root;
  };
  h.evasion.registerEvasionSocket();
  return { ...h, message, token, actor, render };
}

test("one player confirmation reaches only the GM, spends Luck once and leaves rerolls to the GM", async () => {
  const p = await defenderClient("player"), gm = await defenderClient("gm");
  const click = { preventDefault() {}, stopPropagation() {}, type: "click" };
  const button = p.render().querySelector('a[aria-label="evasion.roll"]');
  assert.ok(button);
  await Promise.all([button.listeners.click(click), button.listeners.click(click)]);
  assert.equal(p.state.dialogCalls, 1); assert.equal(p.state.emitted.length, 1);
  assert.equal(p.state.randomCalls + p.state.updates.length + p.state.messages.length, 0);
  const { channel, data, options } = p.state.emitted[0];
  assert.deepEqual(Array.from(options.recipients), ["gm"]);
  assert.equal(data.result, undefined); assert.equal(data.total, undefined);
  const receive = gm.state.socketHandlers.get(channel);
  gm.state.rolls.push(10, 3, 2);
  const request = { ...JSON.parse(JSON.stringify(data)), attack: 90, total: 100, dodged: false };
  await Promise.all([receive(request, "player"), receive(request, "player")]);
  await receive(request, "player");
  const saved = gm.message.flags.evasionResults.target;
  assert.equal(saved.total, 26); assert.equal(saved.attack, 16); assert.equal(saved.dodged, true);
  assert.deepEqual(Array.from(saved.mods, (mod) => mod.source), ["Armor", "CPR.rolls.defaultMods.extraTime"]);
  assert.equal(gm.state.randomCalls, 2); assert.equal(gm.state.updates.length, 1);
  assert.equal(gm.state.dialogCalls + gm.state.messages.length, 0);
  p.message.flags = structuredClone(gm.message.flags);
  assert.equal(p.render().querySelectorAll(".cpr-wa-damage-action, .cpr-wa-evasion-result").length, 0);
  await button.listeners.click(click);
  assert.equal(p.state.dialogCalls, 1); assert.equal(p.state.emitted.length, 1);
  await gm.render().querySelector('a[aria-label="evasion.roll"]').listeners.click(click);
  assert.equal(gm.message.flags.evasionResults.target.total, 15);
  assert.equal(gm.message.flags.evasionResults.target.dodged, false);
  await gm.evasion.toggleEvasionVisibility(gm.message);
  p.message.flags = structuredClone(gm.message.flags);
  assert.ok(p.render().querySelector(".cpr-wa-evasion-failure"));
  assert.equal(p.render().querySelectorAll(".cpr-wa-damage-action").length, 0);
  assert.equal(gm.state.messages.length + p.state.messages.length, 0);
});

test("concurrent GM and player confirmations resolve once per attack, including when two owners share a target", async () => {
  const p = await defenderClient("player"), gm = await defenderClient("gm");
  gm.actor.testUserPermission = () => true;
  await p.evasion.rollEvasion(p.message, p.token, 16, {});
  const { data } = p.state.emitted[0];
  gm.state.rolls.push(4, 8);
  await Promise.all([
    gm.evasion.rollEvasion(gm.message, gm.token, 16, {}),
    gm.evasion.onEvasionSocket(data, "player"),
    gm.evasion.onEvasionSocket(data, "attacker"),
  ]);
  assert.equal(gm.state.randomCalls, 1); assert.equal(gm.state.updates.length, 1);
  const next = gm.msg(); next.content = gm.message.content;
  await gm.evasion.onEvasionSocket({ ...data, messageId: next.id }, "player");
  assert.equal(gm.message.flags.evasionResults.target.initial, 4);
  assert.equal(next.flags.evasionResults.target.initial, 8);
  assert.equal(gm.state.updates.length, 2);
});

test("players can only defend their own eligible attack targets, including on a partially revealed card", async () => {
  const p = await defenderClient("player");
  const other = anotherAttackTarget(p, "other"), low = anotherAttackTarget(p, "low", 7);
  const later = anotherAttackTarget(p, "later");
  later.actor.testUserPermission = low.actor.testUserPermission = () => true;
  p.message.content += [other, low].map((t) => `<div class="cpr-wa-evasion-target" data-token-uuid="${t.uuid}"></div>`).join("");
  p.message.author.targets = new Set([later]);
  p.message.flags.evasionResults = { other: { total: 15, dodged: false, tokenUuid: other.uuid } };
  for (const reveal of [false, true]) {
    p.message.flags.evasionRevealed = reveal;
    const root = p.render();
    assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 1);
    assert.equal(root.querySelector('a[aria-label="evasion.roll"]').closest(".cpr-wa-evasion-target").dataset.tokenUuid, p.token.uuid);
    assert.equal(root.querySelectorAll(".cpr-wa-evasion-result").length, reveal ? 2 : 0);
  }
  p.message.flags = {};
  p.actor.getStat = () => 7;
  assert.equal(p.render().querySelectorAll(".cpr-wa-evasion-targets").length, 0);
  for (const token of [other, low, later, p.token]) await p.evasion.rollEvasion(p.message, token, 16, {});
  assert.equal(p.state.emitted.length + p.state.dialogCalls, 0);
});

test("active GM verifies Foundry sender, visibility, original target, REF and ownership before rolling", async () => {
  const p = await defenderClient("player"), gm = await defenderClient("gm");
  await p.evasion.rollEvasion(p.message, p.token, 16, {});
  const { data } = p.state.emitted[0];
  const send = (id, patch = {}) => gm.evasion.onEvasionSocket({ ...data, userId: "player", ...patch }, id);
  await send("attacker"); await send(undefined); await send("gm");
  const later = anotherAttackTarget(gm, "later");
  later.actor = gm.actor; gm.message.author.targets = new Set([later]);
  await send("player", { tokenUuid: later.uuid });
  await send("player", { luck: 5 }); await send("player", { luck: -1 });
  gm.message.whisper = ["gm"]; await send("player");
  gm.message.whisper = []; gm.message.blind = true; await send("player");
  gm.message.blind = false; gm.message.isContentVisible = false; await send("player");
  gm.message.isContentVisible = true; gm.game.users.activeGM.isSelf = false; await send("player");
  gm.game.users.activeGM.isSelf = true; gm.actor.getStat = () => 7; await send("player");
  assert.equal(gm.state.randomCalls + gm.state.updates.length + gm.state.dialogCalls, 0);
  assert.equal(gm.message.flags.evasionResults, undefined);
});

test("cancel, unavailable GM and a GM roll while the defender's dialog is open never consume a player roll", async () => {
  const p = await defenderClient("player"), gm = await defenderClient("gm");
  const roll = () => p.evasion.rollEvasion(p.message, p.token, 16, {});
  p.message.blind = true; await roll(); p.message.blind = false;
  p.message.isContentVisible = false; await roll(); p.message.isContentVisible = true;
  const active = p.game.users.activeGM; p.game.users.activeGM = null; await roll();
  p.game.users.activeGM = active; p.state.socketEnabled = false; await roll(); p.state.socketEnabled = true;
  assert.equal(p.state.dialogCalls, 0); assert.equal(p.state.warnings.length, 2);
  p.state.dialog = () => false; await roll();
  assert.ok(p.render().querySelector('a[aria-label="evasion.roll"]'));
  p.state.dialog = async () => {
    gm.state.rolls.push(5);
    await gm.evasion.rollEvasion(gm.message, gm.token, 16, {});
    p.message.flags = structuredClone(gm.message.flags);
    return true;
  };
  await roll(); await roll();
  assert.equal(p.state.dialogCalls, 2); assert.equal(p.state.emitted.length + p.state.randomCalls + p.state.updates.length, 0);
  assert.equal(gm.state.randomCalls, 1); assert.equal(gm.state.updates.length, 1);
  assert.equal(p.render().querySelectorAll(".cpr-wa-damage-action").length, 0);
});

test("all chat modes keep Evasion on original attack and never create separate messages", async () => {
  const h = await harness(), { message, token, actor } = evasionFixture(h), { CPRSkillRoll } = await systemRolls(h);
  actor.items = collection([{ id: "evasion", type: "skill", name: "Evasion", createRoll() {
    const roll = new CPRSkillRoll("DEX", 7, "Evasion", 6); roll.handleRollDialog = async () => true; return roll;
  }, confirmRoll: (roll) => roll }]);
  for (const mode of ["publicroll", "gmroll", "blindroll", "selfroll"]) {
    h.state.mode = mode; h.state.rolls.push(5); await h.evasion.rollEvasion(message, token, 16, {});
  }
  assert.equal(h.state.messages.length + h.state.targetUpdates.length, 0); assert.equal(message.flags.evasionResults.target.total, 18);
});

function anotherAttackTarget(h, id, ref = 8) {
  const token = { id, name: id, uuid: `Scene.scene.Token.${id}`, actor: {
    id: `${id}Actor`, name: id, type: "character", isOwner: true, getStat: () => ref,
  } };
  token.actor.testUserPermission = (user) => user.isGM;
  h.game.scenes.get("scene").tokens.push(token); return token;
}
test("live target changes add new recipients and preserve saved Evasion results", async () => {
  const h = await harness(), { message, token } = evasionFixture(h), author = h.game.users.get("attacker");
  const second = anotherAttackTarget(h, "second"); author.targets = new Set([token]);
  const root = new Element(); root.innerHTML = message.content; root.setAttribute("data-message-id", message.id); root.dataset.messageId = message.id;
  h.state.liveRoots.push(root); h.evasion.onRenderEvasion(message, root); h.evasion.registerEvasionSocket();
  assert.equal(root.querySelector(".cpr-wa-target-toggle").getAttribute("aria-pressed"), "true");
  author.targets = new Set([second]);
  const targetHook = h.state.hooks.get("targetToken");
  targetHook(author, token, false); targetHook(author, second, true); targetHook(author, second, true);
  assert.equal(h.state.frames.length, 1, "batch a burst of target events into one frame");
  h.state.frames.shift()();
  const rows = root.querySelectorAll(".cpr-wa-evasion-target");
  assert.equal(rows.length, 2); assert.equal(rows.find((row) => row.dataset.tokenUuid === second.uuid).classList.contains("is-targeted"), true);
  assert.equal(root.querySelector(".cpr-wa-target-toggle").getAttribute("aria-pressed"), "false");
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-result").length, 1);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 0, "new eligible target has not rolled yet");
  assert.equal(h.state.messages.length + h.state.updates.length + h.state.emitted.length, 0);
  await message.setFlag(MODULE_ID, `evasionResults.${second.id}`, { total: 5, dodged: false, tokenUuid: second.uuid });
  author.targets.clear(); h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-target").length, 2, "new rolled target survives deselection");
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 1);
});
test("cards automatically fail targets below REF 8 without rolling dice or requiring a check", async () => {
  const h = await harness(), { message } = evasionFixture(h), low = anotherAttackTarget(h, "low", 7);
  h.game.users.get("attacker").targets = new Set([low]);
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  const row = root.querySelectorAll(".cpr-wa-evasion-target").find((entry) => entry.dataset.tokenUuid === low.uuid);
  assert.ok(row); assert.ok(row.classList.contains("is-targeted"));
  assert.equal(row.querySelectorAll('a[aria-label="evasion.roll"]').length, 0);
  const status = row.querySelector(".cpr-wa-evasion-result");
  assert.ok(status.classList.contains("cpr-wa-evasion-failure"));
  assert.equal(status.title, "evasion.cannotEvade");
  assert.equal(status.children.length, 1, "do not invent a rolled total");
  assert.equal(row.querySelector(".cpr-wa-target-toggle").getAttribute("aria-pressed"), "true");
  assert.equal(h.state.randomCalls + h.state.messages.length + h.state.targetUpdates.length, 0);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 1);
});

test("select failed includes automatic failures and waits only for targets that can roll Evasion", async () => {
  const h = await harness(), { message, token } = evasionFixture(h, false);
  const low = anotherAttackTarget(h, "low", 7), passed = anotherAttackTarget(h, "passed"), pending = anotherAttackTarget(h, "pending");
  const author = h.game.users.get("attacker"); author.targets = new Set([token, low, passed, pending]);
  await message.setFlag(MODULE_ID, "evasionResults.passed", { total: 20, dodged: true, tokenUuid: passed.uuid });
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 0);
  author.updateTokenTargets = (ids) => h.state.targetUpdates.push(ids); author.broadcastActivity = (data) => h.state.activity.push(data);
  h.evasion.requestAttackTargets(message, "select-failed");
  h.game.user = author; await h.evasion.onEvasionSocket(h.state.emitted[0].data, "gm");
  assert.equal(h.state.targetUpdates.length, 0, "a capable target still needs to roll");
  h.game.user = h.game.users.get("gm");
  await message.setFlag(MODULE_ID, "evasionResults.pending", { total: 20, dodged: true, tokenUuid: pending.uuid });
  h.evasion.onRenderEvasion(message, root); assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 1);
  h.evasion.requestAttackTargets(message, "select-failed");
  h.game.user = author; await h.evasion.onEvasionSocket(h.state.emitted[1].data, "gm");
  assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["target", "low"]);
  assert.equal(message.flags.evasionResults.low, undefined, "automatic failure requires no stored dice roll");
});

test("an attack with only incapable targets can select and reveal their automatic failures", async () => {
  const h = await harness(), { message } = evasionFixture(h), low = anotherAttackTarget(h, "low", 7);
  message.flags = {}; message.author = h.game.user; h.game.user.targets = new Set([low]);
  message.content = '<div class="cpr-wa-evasion-targets" data-scene-id="scene" data-attack-total="16"></div>';
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll('a[aria-label="evasion.roll"]').length, 0);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 1);
  h.evasion.requestAttackTargets(message, "select-failed"); assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["low"]);
  await h.evasion.toggleEvasionVisibility(message); assert.equal(message.flags.evasionRevealed, true);
  h.game.user = h.game.users.get("player"); low.actor.isOwner = false;
  h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-failure").length, 1);
  assert.equal(root.querySelectorAll(".cpr-wa-damage-action").length, 0);
  assert.equal(h.state.randomCalls + h.state.messages.length, 0);
});
test("an attack with no initial targets tracks a newly selected target", async () => {
  const h = await harness(), { message, token } = evasionFixture(h); message.flags = {};
  message.content = '<div class="cpr-wa-evasion-targets" data-scene-id="scene" data-attack-total="16"></div>';
  h.game.users.get("attacker").targets = new Set([token]);
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-evasion-target").length, 1);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 0);
});
test("target toggle reselects a deselected token on the attacking player's client only", async () => {
  const h = await harness(), { message, token } = evasionFixture(h);
  h.game.user.targets = new Set([{ id: "gmOnlyTarget" }]);
  h.evasion.requestAttackTargets(message, "toggle-target", token);
  const request = h.state.emitted[0].data; assert.equal(request.playerId, "attacker");
  const author = h.game.users.get("attacker"); h.game.user = author;
  author.targets = new Set([{ id: "otherTarget" }]); author.updateTokenTargets = (ids) => h.state.targetUpdates.push(ids);
  author.broadcastActivity = (data) => h.state.activity.push(data);
  await h.evasion.onEvasionSocket(request, "gm");
  assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["otherTarget", "target"]);
  assert.equal(h.game.users.get("gm").targets.has(token), false);
});
test("select failed becomes available after all eligible results and selects exactly failures for the author", async () => {
  const h = await harness(), { message, token } = evasionFixture(h, false), passed = anotherAttackTarget(h, "passed");
  const author = h.game.users.get("attacker"); author.targets = new Set([token, passed]);
  const root = new Element(); root.innerHTML = message.content; h.evasion.onRenderEvasion(message, root);
  assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 0);
  await message.setFlag(MODULE_ID, "evasionResults.passed", { total: 20, dodged: true, tokenUuid: passed.uuid });
  h.evasion.onRenderEvasion(message, root); assert.equal(root.querySelectorAll(".cpr-wa-select-failed").length, 1);
  h.evasion.requestAttackTargets(message, "select-failed"); const request = h.state.emitted[0].data;
  assert.equal(request.playerId, "attacker"); h.game.user = author;
  author.updateTokenTargets = (ids) => h.state.targetUpdates.push(ids); author.broadcastActivity = (data) => h.state.activity.push(data);
  await h.evasion.onEvasionSocket(request, "gm"); assert.deepEqual(Array.from(h.state.targetUpdates[0]), ["target"]);
  assert.deepEqual(Array.from(h.state.activity[0].targets), ["target"]);
});
test("select failed refuses incomplete results and clears selection if everybody dodged", async () => {
  const h = await harness(), { message, token } = evasionFixture(h), other = anotherAttackTarget(h, "pending");
  message.author = h.game.user; h.game.user.targets = new Set([token, other]);
  h.evasion.requestAttackTargets(message, "select-failed"); assert.equal(h.state.targetUpdates.length, 0);
  await message.setFlag(MODULE_ID, "evasionResults.pending", { total: 20, dodged: true, tokenUuid: other.uuid });
  h.evasion.requestAttackTargets(message, "select-failed"); assert.equal(h.state.targetUpdates[0].length, 0);
});
test("target commands are ignored by clients other than the author of the attack", async () => {
  const h = await harness(), { message, token } = evasionFixture(h);
  h.evasion.requestAttackTargets(message, "toggle-target", token); const request = h.state.emitted[0].data;
  h.game.user = h.game.users.get("player"); h.game.user.targets = new Set([token]);
  await h.evasion.onEvasionSocket(request, "gm"); assert.equal(h.state.targetUpdates.length, 0);
});
test("ping sits next to name and uses native pan and ping without changing targets", async () => {
  const h = await harness(), { message, token } = evasionFixture(h), root = new Element(); root.innerHTML = message.content;
  h.evasion.onRenderEvasion(message, root); const row = root.querySelector(".cpr-wa-evasion-target");
  assert.ok(row.children[0].classList.contains("cpr-wa-target-name")); assert.ok(row.children[1].classList.contains("cpr-wa-evasion-ping"));
  await h.evasion.pingAttackToken(token);
  assert.equal(h.state.pans[0].x, 120); assert.equal(h.state.pings[0].y, 240); assert.equal(h.state.targetUpdates.length, 0);
});
test("ping can view the token's scene before locating it and remains GM-only", async () => {
  const h = await harness(), { token } = evasionFixture(h), scene = h.game.scenes.get("scene");
  h.context.canvas.scene = { id: "otherScene" }; let views = 0;
  scene.view = async () => { views++; h.context.canvas.scene = scene; };
  await h.evasion.pingAttackToken(token); assert.equal(views, 1); assert.equal(h.state.pings.length, 1);
  h.game.user.isGM = false; await h.evasion.pingAttackToken(token); assert.equal(h.state.pings.length, 1);
});
