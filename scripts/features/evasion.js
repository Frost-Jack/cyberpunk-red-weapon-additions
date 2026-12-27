/** Ranged Evasion, tied to the attack's targets and its chat visibility. */
import { MODULE_ID, CPR_SYSTEM_ID, FLAGS, getFlag, L } from "../constants.js";
import { getCPRChat, getCPRModifiers, getRolls } from "../system-api.js";
import { pendingAreaTargets } from "./diwako-aoe-dv.js";
import { actionButton } from "./damage-chat.js";

const SOCKET = `module.${MODULE_ID}`;
const ATTACK_CARDS = ["cpr-attack-rollcard.hbs", "cpr-aimed-attack-rollcard.hbs", "cpr-autofire-rollcard.hbs"]
  .map((name) => `systems/${CPR_SYSTEM_ID}/templates/chat/${name}`);
let socketRegistered = false;
const pendingTargetAuthors = new Set();
const resolvingEvasions = new Set();
let targetRefreshQueued = false;

function tokenFromUuid(uuid) {
  const [, sceneId, , tokenId] = uuid.split(".");
  return game.scenes.get(sceneId)?.tokens.get(tokenId);
}

export function attackTargets(message) {
  const root = document.createElement("div");
  root.innerHTML = message.content ?? "";
  const panel = root.querySelector(".cpr-wa-evasion-targets");
  const rows = Array.from(root.querySelectorAll(".cpr-wa-evasion-target"));
  const sceneId = panel?.dataset.sceneId || rows[0]?.dataset.tokenUuid?.split(".")[1];
  const attack = Number(panel?.dataset.attackTotal ?? rows[0]?.dataset.attackTotal);
  const tokens = new Map();
  const add = (uuid) => {
    if (!uuid || uuid.split(".")[1] !== sceneId) return;
    const token = tokenFromUuid(uuid);
    if (token?.actor) tokens.set(uuid, token);
  };
  for (const row of rows) add(row.dataset.tokenUuid);
  // A later selection by the shooter must not authorize a player roll on an older attack.
  const original = new Set(tokens.keys());
  const author = game.users.get(message.author?.id);
  for (const token of author?.targets ?? []) add((token.document ?? token).uuid);
  for (const result of Object.values(message.getFlag(MODULE_ID, "evasionResults") ?? {})) add(result.tokenUuid);
  return { sceneId, attack, original, tokens: Array.from(tokens.values()) };
}

function canEvade(token) {
  return ["character", "mook"].includes(token.actor?.type) && Number(token.actor.getStat("ref")) >= 8;
}

function targetEvasionResult(token, results) {
  return results[token.id] ?? (canEvade(token) ? undefined : { dodged: false, automatic: true });
}

function playerCanRoll(message, token, user, original) {
  return !message.blind && message.isContentVisible && original.has(token.uuid)
    && (!message.whisper.length || message.whisper.includes(user.id) || message.author?.id === user.id)
    && !message.getFlag(MODULE_ID, "evasionResults")?.[token.id]
    && token.actor.testUserPermission(user, "OWNER") && canEvade(token);
}

function applyAttackTargets(message, type, uuid) {
  if (message.author?.id !== game.user.id) return;
  const { sceneId, tokens } = attackTargets(message);
  if (canvas.scene?.id !== sceneId) return;
  let ids = Array.from(game.user.targets).map((token) => token.id);
  if (type === "toggle-target") {
    const token = tokens.find((entry) => entry.uuid === uuid);
    if (!token) return;
    ids = ids.includes(token.id) ? ids.filter((id) => id !== token.id) : [...ids, token.id];
  } else {
    const results = message.getFlag(MODULE_ID, "evasionResults") ?? {};
    if (!tokens.length || tokens.some((token) => !targetEvasionResult(token, results))) return;
    ids = tokens.filter((token) => !targetEvasionResult(token, results).dodged).map((token) => token.id);
  }
  game.user.updateTokenTargets(ids);
  game.user.broadcastActivity({ targets: ids });
}

export async function onEvasionSocket(data, senderId) {
  if (!data || !senderId) return;
  const sender = game.users.get(senderId);
  const message = game.messages.get(data.messageId);
  if (!sender || !message) return;
  if (data.type === "roll-evasion") {
    if (!game.user.isGM || !game.users.activeGM?.isSelf || sender.isGM) return;
    const { tokens, attack, original } = attackTargets(message);
    const token = tokens.find((entry) => entry.uuid === data.tokenUuid);
    if (!token || !Number.isFinite(attack) || !playerCanRoll(message, token, sender, original)) return;
    return resolveEvasion(message, token, attack, { request: data });
  }
  if (!sender.isGM || data.playerId !== game.user.id || !["toggle-target", "select-failed"].includes(data.type)) return;
  if (data.type === "toggle-target" && typeof data.tokenUuid !== "string") return;
  applyAttackTargets(message, data.type, data.tokenUuid);
}

export function refreshAttackTargets(userId) {
  if (!game.user.isGM) return;
  pendingTargetAuthors.add(userId);
  if (targetRefreshQueued) return;
  targetRefreshQueued = true;
  requestAnimationFrame(() => {
    targetRefreshQueued = false;
    const authors = new Set(pendingTargetAuthors);
    pendingTargetAuthors.clear();
    for (const panel of document.querySelectorAll(".cpr-wa-evasion-targets")) {
      const root = panel.closest("[data-message-id]");
      const message = game.messages.get(root?.dataset.messageId);
      if (message && authors.has(message.author?.id)) onRenderEvasion(message, root);
    }
  });
}

export function registerEvasionSocket() {
  if (socketRegistered) return;
  game.socket.on(SOCKET, (data, senderId) => onEvasionSocket(data, senderId)
    .catch((error) => console.error(`${MODULE_ID} | evasion socket`, error)));
  Hooks.on("targetToken", (user) => refreshAttackTargets(user.id));
  socketRegistered = true;
}

export function requestAttackTargets(message, type, token) {
  if (!game.user.isGM) return;
  if (message.author?.id === game.user.id) {
    applyAttackTargets(message, type, token?.uuid);
    return;
  }
  if (!game.modules.get(MODULE_ID)?.socket) { ui.notifications.warn(L("evasion.restartWorld")); return; }
  game.socket.emit(SOCKET, { type, userId: game.user.id,
    playerId: message.author?.id, messageId: message.id, tokenUuid: token?.uuid });
}

export async function pingAttackToken(token) {
  if (!game.user.isGM) return;
  const scene = game.scenes.get(token.uuid.split(".")[1]);
  if (canvas.scene?.id !== scene?.id) await scene?.view();
  const object = canvas.tokens.get(token.id) ?? token.object;
  if (!object?.center) return;
  await canvas.animatePan({ x: object.center.x, y: object.center.y });
  await canvas.ping(object.center);
}

export function isExplosiveAttack(item, cprRoll) {
  if (!item) return false;
  const fired = getFlag(item, FLAGS.LAST_FIRED);
  const round = Array.isArray(fired) ? fired[0] : fired;
  const variety = cprRoll.rollCardExtraArgs?.ammoVariety
    ?? (getFlag(item, FLAGS.MIXED_MAGAZINE, false) ? round?.variety : item.system.loadedAmmo?.system?.variety);
  return ["grenade", "rocket"].includes(variety)
    || ["grenadeLauncher", "rocketLauncher"].includes(item.system.weaponType)
    || (item.system.weaponType === "thrownWeapon"
      && /\bgrenade\b|\bmolotov\b|гранат[а-яё]*|молотов[а-яё]*/iu.test(item.name));
}

export async function registerChatRollContext() {
  const Chat = await getCPRChat();
  const Rolls = await getRolls();
  if (Chat._cprWaEvasionPatched) return;
  registerEvasionSocket();
  await loadTemplates([
    ...ATTACK_CARDS,
    `systems/${CPR_SYSTEM_ID}/templates/chat/cpr-damage-rollcard.hbs`,
  ]);
  const original = Chat.RenderRollCard;
  Chat.RenderRollCard = function cprWaChatContext(roll) {
    const entity = roll.entityData;
    const actor = game.actors.tokens[entity?.token] ?? game.actors.get(entity?.actor);
    const item = actor?.items.get(entity?.item);
    if (item) {
      const explosive = isExplosiveAttack(item, roll);
      if (roll instanceof Rolls.CPRDamageRoll && roll.rollCard.endsWith("/cpr-damage-rollcard.hbs")) {
        const mode = getFlag(item, FLAGS.AOE_MODE, "auto");
        const fired = getFlag(item, FLAGS.LAST_FIRED);
        const round = Array.isArray(fired) ? fired[0] : fired;
        // The next chambered round may have a different area mode.
        const ammoMode = getFlag(item, FLAGS.MIXED_MAGAZINE, false) ? round?.aoeMode
          : getFlag(item.system.loadedAmmo, FLAGS.AOE_MODE, "auto");
        if (explosive || mode === "on" || (mode !== "off" && ammoMode === "on")) {
          roll.rollCardExtraArgs.cprWaExplosiveDamage = explosive;
          roll.rollCard = `modules/${MODULE_ID}/templates/explosive-damage-rollcard.hbs`;
        }
      }
      if (roll instanceof Rolls.CPRAttackRoll && (item.system.isRanged || explosive)
        && !(roll instanceof Rolls.CPRSuppressiveFireRoll)
        && ATTACK_CARDS.includes(roll.rollCard)) {
        const areaIds = pendingAreaTargets(entity.actor, entity.item);
        const tokens = areaIds
          ? areaIds.map((id) => canvas.tokens.get(id)).filter(Boolean)
          : entity.tokens ?? Array.from(game.user.targets);
        roll.rollCardExtraArgs.cprWaEvasionTargets = tokens.filter((token) => token.actor).map((token) => ({
          uuid: (token.document ?? token).uuid, name: token.name,
        }));
        roll.rollCardExtraArgs.cprWaAttackScene = canvas.scene?.id ?? tokens[0]?.document?.uuid?.split(".")[1];
        roll.rollCardExtraArgs.cprWaAttackTemplate = roll.rollCard;
        roll.rollCard = `modules/${MODULE_ID}/templates/evasion-attack-rollcard.hbs`;
        // User.targets is transient: send the current selection before the card.
        game.user.broadcastActivity({ sceneId: canvas.scene?.id,
          targets: Array.from(game.user.targets, (token) => token.id) });
      }
    }
    return original.call(this, roll);
  };
  Chat._cprWaEvasionPatched = true;
}

function evasionSkill(actor) {
  return actor.items.find((item) => item.type === "skill" && (
    item.name === "Evasion" || item.flags?.babele?.originalName === "Evasion"
    || item.name === game.i18n.localize("CPR.global.itemType.skill.evasion")
  ));
}

export async function rollEvasion(message, token, attackTotal, event) {
  const actor = token.actor;
  if (!actor?.isOwner || !canEvade(token) || !message.isContentVisible) return;
  const previous = message.getFlag(MODULE_ID, "evasionResults")?.[token.id];
  const original = !game.user.isGM && attackTargets(message).original;
  if (!game.user.isGM) {
    if (!playerCanRoll(message, token, game.user, original)) return;
    if (!game.users.activeGM) return ui.notifications.warn(L("evasion.noGM"));
    if (!game.modules.get(MODULE_ID)?.socket) return ui.notifications.warn(L("evasion.restartWorld"));
  }
  const skill = evasionSkill(actor);
  if (!skill) { ui.notifications.warn(L("evasion.missingSkill")); return; }
  const roll = skill.createRoll("skill", actor);
  const { statValue, skillValue } = roll;
  if (!await roll.handleRollDialog(event, actor, skill)) return;
  if (!previous && message.getFlag(MODULE_ID, "evasionResults")?.[token.id]) return;
  if (game.user.isGM) return resolveEvasion(message, token, attackTotal, { roll, skill });

  if (!playerCanRoll(message, token, game.user, original)) return;
  const gm = game.users.activeGM;
  if (!gm) return ui.notifications.warn(L("evasion.noGM"));
  if (!Number.isInteger(roll.luck) || roll.luck < 0 || roll.luck > actor.system.stats.luck.value) {
    return ui.notifications.warn(L("evasion.invalidLuck"));
  }
  // Forward only the dialog choices. The GM owns the dice, Luck cost and attack message.
  game.socket.emit(SOCKET, {
    type: "roll-evasion", messageId: message.id, tokenUuid: token.uuid,
    luck: roll.luck, additionalMods: roll.additionalMods, calculateCritical: roll.calculateCritical,
    modIds: roll.mods.map((mod) => mod.id).filter(Boolean),
    statOverride: roll.statValue !== statValue ? roll.statValue : undefined,
    skillOverride: roll.skillValue !== skillValue ? roll.skillValue : undefined,
  }, { recipients: [gm.id] });
}

async function resolveEvasion(message, token, attackTotal, { roll, skill, request }) {
  const key = `${message.id}:${token.uuid}`;
  if (resolvingEvasions.has(key)) return;
  resolvingEvasions.add(key);
  try {
    const actor = token.actor;
    if (request) {
      const { luck, additionalMods, calculateCritical, modIds, statOverride, skillOverride } = request;
      if (!Number.isInteger(luck) || luck < 0 || luck > actor.system.stats.luck.value
        || !Array.isArray(additionalMods) || !additionalMods.every(Number.isFinite)
        || !Array.isArray(modIds) || typeof calculateCritical !== "boolean"
        || (statOverride !== undefined && !Number.isFinite(statOverride))
        || (skillOverride !== undefined && !Number.isFinite(skillOverride))) return;
      skill = evasionSkill(actor);
      if (!skill) return;
      roll = skill.createRoll("skill", actor);
      roll.statValue = statOverride ?? roll.statValue;
      roll.skillValue = skillOverride ?? roll.skillValue;
      roll.luck = luck;
      roll.additionalMods = additionalMods;
      roll.calculateCritical = calculateCritical;
      const CPRMod = await getCPRModifiers();
      const optional = CPRMod.getSituationalRollMods(roll, Array.from(actor.allApplicableEffects()), skill, actor)
        .concat(CPRMod.getDefaultSituationalMods());
      roll.mods = roll.mods.filter((mod) => !mod.isSituational);
      roll.addMod(optional.filter((mod) => modIds.includes(mod.id)));
    }
    const confirmed = await skill.confirmRoll(roll);
    return await saveEvasion(message, token, attackTotal, confirmed);
  } finally {
    resolvingEvasions.delete(key);
  }
}

async function saveEvasion(message, token, attackTotal, roll) {
  const actor = token.actor;
  // CPRRoll.roll() broadcasts 3D dice using only the global mode. Evaluate locally
  // so a defense against a private attack cannot leak through dice animations.
  roll._roll = await new Roll(roll.formula).evaluate();
  roll.initialRoll = roll._roll.total;
  roll.faces = roll._roll.terms[0].results.map((result) => result.result);
  roll.resultTotal = roll.initialRoll + roll.totalMods();
  if (roll.wasCritical() && roll.calculateCritical) {
    roll._critRoll = await new Roll(roll.formula).evaluate();
    roll.criticalRoll = roll._critRoll.total;
  }
  roll._computeResult();
  if (Number.isInteger(roll.luck) && roll.luck > 0) {
    await actor.update({ "system.stats.luck.value": Math.max(0, actor.system.stats.luck.value - roll.luck) });
  }
  // Ties go to the defender in an opposed attack.
  const result = {
    tokenUuid: token.uuid,
    total: roll.resultTotal, attack: attackTotal, dodged: roll.resultTotal >= attackTotal,
    initial: roll.initialRoll, critical: roll.wasCritFail() ? -roll.criticalRoll : roll.criticalRoll,
    statName: roll.statName, stat: roll.statValue, skillName: roll.skillName, skill: roll.skillValue,
    mods: roll.mods.map((mod) => ({ source: mod.source, value: mod.value })),
    additional: roll.additionalMods, luck: roll.luck,
  };
  await message.setFlag(MODULE_ID, `evasionResults.${token.id}`, result);
  return result;
}

export function evasionTooltip(result) {
  if (result.automatic) return L("evasion.cannotEvade");
  const signed = (value) => Number(value) >= 0 ? `+${Number(value)}` : String(Number(value));
  const lines = [`1d10: ${result.initial}`, `${result.statName}: ${signed(result.stat)}`,
    `${result.skillName}: ${signed(result.skill)}`];
  if (result.critical) lines.push(`${L("evasion.critical")}: ${signed(result.critical)}`);
  for (const mod of result.mods ?? []) lines.push(`${mod.source}: ${signed(mod.value)}`);
  for (const mod of result.additional ?? []) if (Number(mod)) lines.push(`${L("evasion.modifier")}: ${signed(mod)}`);
  if (result.luck) lines.push(`${L("evasion.luck")}: ${signed(result.luck)}`);
  lines.push(`${L("evasion.total")}: ${result.total}`, `${L("evasion.attack")}: ${result.attack}`);
  return lines.join("\n");
}

export async function toggleEvasionVisibility(message) {
  if (!game.user.isGM || !message.isContentVisible) return;
  const results = message.getFlag(MODULE_ID, "evasionResults") ?? {};
  if (!attackTargets(message).tokens.some((token) => targetEvasionResult(token, results))) return;
  await message.setFlag(MODULE_ID, "evasionRevealed", message.getFlag(MODULE_ID, "evasionRevealed") !== true);
}

export function onRenderEvasion(message, html) {
  if (game.system.id !== CPR_SYSTEM_ID || !message.isContentVisible
    || (message.blind && !game.user.isGM)) return;
  if (!message.content?.includes("cpr-wa-evasion-target")) return;
  const root = html[0] ?? html;
  const revealed = message.getFlag(MODULE_ID, "evasionRevealed") === true;
  const { tokens, attack, original } = attackTargets(message);
  let panel = root.querySelector(".cpr-wa-evasion-targets");
  if (!panel) {
    panel = document.createElement("div");
    panel.className = "cpr-wa-evasion-targets";
    root.querySelectorAll(".cpr-wa-evasion-target").forEach((row) => row.remove());
    root.append(panel);
  }
  panel.replaceChildren();
  const author = game.users.get(message.author?.id);
  const selected = game.user.isGM && new Set(Array.from(author?.targets ?? [], (token) => (token.document ?? token).uuid));
  const results = message.getFlag(MODULE_ID, "evasionResults") ?? {};
  for (const token of tokens) {
    const actor = token?.actor;
    const result = (game.user.isGM || revealed) && targetEvasionResult(token, results);
    const mayRoll = game.user.isGM ? canEvade(token) : playerCanRoll(message, token, game.user, original);
    if (game.user.isGM ? !actor?.isOwner : !mayRoll && !result) continue;
    const targeted = game.user.isGM && selected.has(token.uuid);
    const row = document.createElement("div");
    row.className = `cpr-wa-evasion-target${targeted ? " is-targeted" : ""}`;
    row.dataset.tokenUuid = token.uuid;
    const name = document.createElement("span");
    name.className = "cpr-wa-target-name";
    name.textContent = token.name ?? actor.name;
    row.append(name);
    if (game.user.isGM) {
      const ping = actionButton(L("evasion.ping"), "fa-location-dot", () => pingAttackToken(token));
      ping.className += " cpr-wa-evasion-ping";
      ping.setAttribute("aria-label", L("evasion.ping"));
      row.append(ping);
    }
    const controls = document.createElement("span");
    controls.className = "cpr-wa-evasion-controls";
    row.append(controls);
    if (mayRoll) {
      const button = actionButton(L("evasion.roll"), "fa-person-running",
        (event) => rollEvasion(message, token, attack, event));
      button.setAttribute("aria-label", L("evasion.roll"));
      controls.append(button);
    }
    if (result) {
      const status = document.createElement("span");
      status.className = `cpr-wa-evasion-result cpr-wa-evasion-${result.dodged ? "success" : "failure"}`;
      status.title = game.user.isGM ? evasionTooltip(result)
        : L(result.automatic ? "evasion.cannotEvade" : result.dodged ? "evasion.success" : "evasion.failure");
      const icon = document.createElement("i");
      icon.className = `fas ${result.dodged ? "fa-check" : "fa-times"}`;
      status.append(icon);
      if (!result.automatic) status.append(document.createTextNode(` ${result.total}`));
      controls.append(status);
      if (game.user.isGM) {
        const toggle = actionButton(L(targeted ? "evasion.targetSelected" : "evasion.targetUnselected",
          { player: author?.name ?? message.author?.name ?? "" }), "fa-crosshairs",
          () => requestAttackTargets(message, "toggle-target", token));
        toggle.className += " cpr-wa-target-toggle";
        toggle.setAttribute("aria-label", L(targeted ? "evasion.untarget" : "evasion.target"));
        toggle.setAttribute("aria-pressed", String(targeted));
        controls.append(toggle);
      }
    }
    panel.append(row);
  }
  if (!game.user.isGM && !panel.children.length) panel.remove();
  if (game.user.isGM && tokens.some((token) => targetEvasionResult(token, results))) {
    const footer = document.createElement("div");
    footer.className = "cpr-wa-evasion-footer";
    const revealLabel = L(revealed ? "evasion.hide" : "evasion.reveal");
    const reveal = actionButton(revealLabel, revealed ? "fa-eye-slash" : "fa-eye", () => toggleEvasionVisibility(message));
    reveal.className += " cpr-wa-evasion-reveal";
    reveal.setAttribute("aria-label", revealLabel);
    reveal.setAttribute("aria-pressed", String(revealed));
    footer.append(reveal);
    if (tokens.length && tokens.every((token) => targetEvasionResult(token, results))) {
      const failed = actionButton(L("evasion.selectFailed"), "fa-bullseye",
        () => requestAttackTargets(message, "select-failed"));
      failed.className += " cpr-wa-select-failed";
      failed.append(document.createTextNode(` ${L("evasion.selectFailed")}`));
      footer.append(failed);
    }
    panel.append(footer);
  }
}
