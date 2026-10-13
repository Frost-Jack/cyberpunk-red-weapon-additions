/** Damage-card actions. Reads the system's displayed d6s; no extra damage roll. */
import { MODULE_ID, CPR_SYSTEM_ID, L } from "../constants.js";
import { getRolls, getSystemUtils } from "../system-api.js";

const TAROT_PACK = `${CPR_SYSTEM_ID}.dlc_night-city-tarot`;
const busyInjuries = new WeakSet();
let tarotQueue = Promise.resolve();

export function damageSixes(html) {
  if (!html.querySelector('a[data-action="applyDamage"]')) return 0;
  const dice = html.querySelector(".d6-dice-div");
  if (!dice) return 0;
  return Array.from(dice.querySelectorAll("img[src]")).filter((img) =>
    /\/d6_6(?:_preem)?\.svg(?:\?.*)?$/.test(img.getAttribute("src"))
  ).length;
}

async function tarotTable() {
  const existing = game.tables.find((table) => table.getFlag(MODULE_ID, "tarotDeck"));
  if (existing) return existing;
  const pack = game.packs.get(TAROT_PACK);
  if (!pack) throw new Error(L("damage.missingTarot"));
  const [source] = await pack.getDocuments();
  if (!source?.results.size) throw new Error(L("damage.missingTarot"));
  const data = source.toObject();
  delete data._id;
  data.name = L("damage.tarotDeck");
  data.folder = null;
  data.replacement = false;
  data.displayRoll = false;
  data.ownership = { default: 0 };
  data.flags = { ...data.flags, [MODULE_ID]: { tarotDeck: true } };
  data.results.forEach((result) => { result.drawn = false; });
  return RollTable.create(data);
}

function isAreaDamage(message, root) {
  if (message.content?.includes("cpr-wa-area-damage") || message.content?.includes("cpr-wa-explosive-damage")) return true;
  if (!root) { root = document.createElement("div"); root.innerHTML = message.content ?? ""; }
  return !!root.querySelector(".cpr-wa-area-damage, .cpr-wa-explosive-damage")
    || Array.from(root.querySelectorAll('a[data-action="applyDamage"]')).some((button) =>
      ["grenade", "rocket"].includes(button.dataset.ammoVariety));
}

export function drawTarot(message) {
  // One GM owns deck mutations, and a queue serializes clicks on different cards.
  if (!game.user.isGM || isAreaDamage(message)) return Promise.resolve();
  if (!game.users.activeGM?.isSelf) {
    ui.notifications.warn(L("damage.activeGM"));
    return Promise.resolve();
  }
  const task = tarotQueue.then(async () => {
    if (message.getFlag(MODULE_ID, "tarotDrawn")) return;
    const table = await tarotTable();
    if (table.replacement) await table.update({ replacement: false });
    if (!table.results.size) throw new Error(L("damage.missingTarot"));
    let remaining = table.results.filter((result) => !result.drawn);
    if (!remaining.length) {
      await table.resetResults();
      remaining = table.results.contents;
    }
    // Pick uniformly from remaining cards. Avoid the core table's rejection loop
    // (up to 10,000 rerolls) when the deck is almost empty.
    const pick = await new Roll(`1d${remaining.length}`).evaluate();
    const result = remaining[pick.total - 1];
    const roll = await new Roll(String(result.range[0])).evaluate();
    await table.draw({ roll, results: [result], displayChat: false, recursive: false });
    await message.setFlag(MODULE_ID, "tarotDrawn", true);
    await table.toMessage([result], {
      messageData: { speaker: message.speaker, sound: null,
        whisper: message.whisper, blind: message.blind },
      messageOptions: { rollMode: message.blind ? "blindroll" : message.whisper.length ? "gmroll" : "publicroll" },
    });
  });
  tarotQueue = task.catch(() => {});
  return task;
}

export async function rollSecretInjury(message, damageButton) {
  if (!game.user.isGM || busyInjuries.has(message)) return;
  busyInjuries.add(message);
  try {
    const Utils = await getSystemUtils();
    const actors = damageButton.dataset.scope === "local"
      ? [canvas.tokens?.get(damageButton.dataset.tokenId)?.actor
        ?? game.actors.tokens[damageButton.dataset.tokenId]
        ?? game.actors.get(damageButton.dataset.actorId)]
      : (Utils.getUserTargetedOrSelected("selected").length
        ? Utils.getUserTargetedOrSelected("selected")
        : Utils.getUserTargetedOrSelected("targeted")).map((token) => token.actor);
    const targets = [...new Set(actors)].filter((actor) =>
      actor && ["character", "mook"].includes(actor.type)
    );
    if (!targets.length) {
      const select = document.createElement("select");
      select.name = "actorId";
      for (const actor of game.actors.filter((entry) => ["character", "mook"].includes(entry.type))) {
        const option = document.createElement("option");
        option.value = actor.id;
        option.textContent = actor.name;
        select.append(option);
      }
      const actorId = await Dialog.prompt({
        title: L("damage.chooseInjuryTarget"),
        content: select.outerHTML,
        label: L("damage.rollInjury"),
        callback: (html) => html.find('[name="actorId"]').val(),
        rejectClose: false,
      });
      const actor = game.actors.get(actorId);
      if (!actor) return;
      targets.push(actor);
    }
    const packId = game.settings.get(CPR_SYSTEM_ID, "criticalInjuryRollTableCompendium");
    const tables = await Utils.GetCompendiumDocs(packId);
    const explosive = ["grenade", "rocket"].includes(damageButton.dataset.ammoVariety)
      || damageButton.closest(".message")?.querySelector(".cpr-wa-explosive-damage");
    const location = !explosive && ["head", "brain"].includes(damageButton.dataset.damageLocation) ? "head" : "body";
    const injuryPackId = `${CPR_SYSTEM_ID}.core_critical-injuries-${location}`;
    const injuryPack = game.packs.get(injuryPackId);
    if (!injuryPack) throw new Error(L("damage.missingInjury"));
    const tableName = `Critical Injuries (${location === "head" ? "Head" : "Body"})`;
    let table = tables.find((entry) =>
      entry.name === injuryPack.metadata.label || entry.name === tableName
      || entry.flags?.babele?.originalName === tableName
    );
    if (!table) {
      // Keep the system's table chooser for custom injury compendia.
      const Sheet = Object.getPrototypeOf(game.cpr.apps.CPRCharacterActorSheet);
      const name = await Sheet._setCriticalInjuryTable(packId);
      if (name === undefined) return;
      table = tables.find((entry) => entry.name === name);
    }
    if (!table) throw new Error(L("damage.missingInjury"));
    const resultPackId = game.packs.find((pack) => pack.metadata.label === table.name)?.metadata.id
      || injuryPackId;
    const resultPack = game.packs.get(resultPackId);
    const index = await resultPack.getIndex();
    const { CPRTableRoll } = await getRolls();
    for (const actor of targets) {
      // roll() identifies a result without changing the table.
      // No DiceHandler, public table message, or global roll-mode change.
      const { roll, results } = await table.roll({ recursive: false });
      if (results.length !== 1) throw new Error(L("damage.missingInjury"));
      const entry = index.find((item) => item.name === results[0].text);
      if (!entry) throw new Error(L("damage.missingInjury"));
      const injury = await resultPack.getDocument(entry._id);
      await actor.createEmbeddedDocuments("Item", [{
        name: injury.name,
        type: injury.type,
        img: injury.img,
        system: foundry.utils.duplicate(injury.system),
        effects: foundry.utils.duplicate(injury.effects),
      }]);
      const cprRoll = new CPRTableRoll(injury.name, roll,
        `systems/${CPR_SYSTEM_ID}/templates/chat/cpr-critical-injury-rollcard.hbs`);
      cprRoll.rollCardExtraArgs.tableName = table.name;
      cprRoll.rollCardExtraArgs.itemName = injury.name;
      cprRoll.rollCardExtraArgs.itemImg = injury.img;
      cprRoll.entityData = { actor: actor.id, item: injury.name, comp: resultPackId };
      const content = await renderTemplate(cprRoll.rollCard, cprRoll);
      await ChatMessage.create({
        content,
        speaker: ChatMessage.getSpeaker({ actor }),
        whisper: ChatMessage.getWhisperRecipients("GM").map((user) => user.id),
        blind: true,
        sound: null,
        flags: { [MODULE_ID]: { secretInjury: true } },
      });
    }
  } finally {
    busyInjuries.delete(message);
  }
}

export function actionButton(label, icon, action) {
  const button = document.createElement("a");
  button.className = "cpr-wa-damage-action";
  button.setAttribute("role", "button");
  button.tabIndex = 0;
  button.title = label;
  button.innerHTML = `<i class="fas ${icon}"></i>`;
  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (button.classList.contains("disabled")) return;
    button.classList.add("disabled");
    try { await action(event); }
    catch (error) {
      console.error(`${MODULE_ID} | damage action`, error);
      ui.notifications.error(error.message);
    } finally { button.classList.remove("disabled"); }
  });
  button.addEventListener("keydown", (event) => {
    if (["Enter", " "].includes(event.key)) { event.preventDefault(); button.click(); }
  });
  return button;
}

export function onRenderDamageActions(message, html) {
  if (game.system.id !== CPR_SYSTEM_ID) return;
  const root = html[0] ?? html;
  // Hide the entire private message, including its header/timestamp, on players.
  if (message.getFlag(MODULE_ID, "secretInjury") && !game.user.isGM) {
    root.replaceChildren();
    root.style.display = "none";
    return;
  }
  if (!message.isContentVisible || (message.blind && !game.user.isGM)) return;
  if (typeof message.content === "string" && !message.content.includes("applyDamage")) return;
  const sixes = damageSixes(root);
  if (sixes < 2) return;
  root.querySelectorAll(".cpr-wa-damage-action, .cpr-wa-tarot-prompt").forEach((el) => el.remove());
  if (game.user.isGM) {
    root.querySelectorAll('a[data-action="applyDamage"]').forEach((damageButton) => {
      if (damageButton.dataset.scope !== "local") return;
      damageButton.after(actionButton(L("damage.rollInjury"), "fa-bone",
        () => rollSecretInjury(message, damageButton)));
    });
  }
  if (sixes < 3 || isAreaDamage(message, root)) return;
  const prompt = document.createElement("div");
  prompt.className = "cpr-wa-tarot-prompt";
  prompt.textContent = L(message.getFlag(MODULE_ID, "tarotDrawn") ? "damage.tarotDrawn" : "damage.tarotPrompt");
  if (game.user.isGM && !message.getFlag(MODULE_ID, "tarotDrawn")) {
    const button = actionButton(L("damage.drawTarot"), "fa-clone", () => drawTarot(message));
    button.append(document.createTextNode(` ${L("damage.drawTarot")}`));
    prompt.append(button);
  }
  root.querySelector(".rollcard")?.append(prompt);
}
