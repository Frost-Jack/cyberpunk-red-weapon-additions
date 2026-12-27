![Foundry v12](https://img.shields.io/badge/Foundry-v12-informational)
![System: Cyberpunk RED CORE](https://img.shields.io/badge/system-cyberpunk--red--core-red)

# Cyberpunk RED — Weapon Additions

A module for **FoundryVTT v12** that extends the
[Cyberpunk RED - CORE](https://gitlab.com/cyberpunk-red-team/fvtt-cyberpunk-red-core)
system with advanced weapon handling. It patches the system at runtime (no core
files are modified) and stores all its configuration in item flags, so it is safe
to enable/disable at any time.

## Features

### 1. Configurable autofire ammo cost
Weapons with an **Autofire Maximum Multiplier > 0** gain an *Autofire / Suppressive
Ammo Cost* field in their settings. Autofire and suppressive bursts consume that
many rounds instead of the hardcoded 10. A world default (also 10) applies to any
weapon that doesn't override it.

### 2. Burst Fire mode
Give a weapon a **Burst Multiplier** (the number of bullets fired in one burst).
A *Burst* toggle then appears in the weapon's fire-mode list on the character
sheet, alongside Aimed / Autofire / Suppressive. Firing in burst mode:
- makes a single attack roll and consumes *Burst Multiplier* rounds,
- rolls a single **Burst Damage Formula** (e.g. `3d6`) in place of the weapon +
  ammo damage,
- optionally substitutes a chosen **ammo type** (dropdown) on the damage card when
  the loaded round is a basic round — affecting armour ablation and lethality
  without changing which physical round is consumed.

### 3. Mixed-type magazines
Toggle **Mixed-type Magazine** on a ranged weapon. Reloading then opens a themed
loading interface showing the magazine as a grid of slots. Drag ammo from your
inventory (or a compendium) into slots, rearrange them freely, and confirm to
load — inventory stacks are debited on confirm and untouched on cancel. Rounds
fire in LIFO order (slot 1 first). Each shot stamps the fired round's type onto
the damage card, so ammo effects are applied per-round. Remaining rounds persist
across reloads.

### 4. Area-of-effect targeting for grenades & rockets
When you initiate an attack with a grenade launcher, rocket launcher, thrown
grenade, or a weapon loaded with grenade/rocket ammo, a **square blast template**
attaches to your cursor (the native Foundry placement flow — it follows the mouse
and can be placed even over a token, rotated with the wheel, cancelled with
right-click). The area is a square measured in grid tiles (default **3×3**,
configurable). On placement, every token inside is set as your target and the
normal attack/damage flow runs against them all.

### 5. Automatic critical-injury linking
Critical-injury names found in item descriptions are turned into clickable
`@UUID` links to the system's critical-injury compendia (case-insensitive,
whole-word) — this also applies to pre-existing items the first time their sheet
is opened. After a damage roll, any critical injuries the firing item references
are shown on the chat card as **draggable chips**: drag a chip onto a token to
apply that injury to its actor, or click it to open the injury.

### Bonus — diwako integration (area DV check)
If [`diwako-cpred-additions`](https://github.com/diwako/diwako-cpred-additions)
is installed, firing an area weapon resolves the ranged **DV at the distance from
the attacker to the blast centre** and posts a hit/miss result to chat. Toggle in
settings.

### 6. Three tiers of Burning
Adds **Mild / Strong / Deadly Burning** status effects to Foundry's token
condition palette (the built-in status-effect toggle on a token). They are
mutually exclusive (a higher tier replaces a lower one) and, at the **end of a
combatant's turn**, deal flat damage (2 / 4 / 6 by default) directly to HP,
ignoring armour. All three amounts are configurable in module settings.

### 7. Damage chat actions
Damage rolls with **two or more sixes** gain a bone icon beside each target's
Apply Damage button, visible only to GMs. The general damage header has no injury
button. It rolls the system's critical-injury table and sends
the result only to GMs, without sound or 3D dice. It uses the head table for head
shots and the body table otherwise; explosive attacks always use the body table.
The injury is automatically added to the recipient's sheet, including its system
data and effects. Each button uses only its own target. The private result card
has no draggable injury chip.
Babele is optional.

**Three or more sixes** also show a Night City Tarot prompt for attacks without
an area of effect. Explosives (grenades, Molotovs, rockets) and custom area weapons
or ammunition never offer or draw Tarot; per-target critical injuries still apply. The active GM can
draw once per damage message. On the first draw the module creates a world
RollTable named **Night City Tarot - Weapon Additions**, copied from the system's
Night City Tarot compendium. Its 22 results act as a shared deck without
replacement. Drawn cards persist across reloads; the next draw after exhaustion
returns every card and starts a fresh random cycle. The compendium stays intact.

Ranged and explosive attack cards, including aimed shots and Autofire, offer **Evasion**
for targets with **REF 8 or higher**. A player with Owner permission can roll once
for each of their original targets on a visible attack, including targets in a blast.
The active GM's client resolves the player's choices and saves the roll automatically.
Once any owner or GM rolls for a target, only a GM can reroll it. Cancelling the
dialog keeps the player's chance to roll. Selecting a new token later does not
grant player rolls on older attacks.

Results stay hidden from players until
the GM uses the eye button at the bottom left of the attack card. Pressing it again
hides the results. When results are shown, players see
each rolled target's name, total, and success/failure. Ping, visibility and
target controls remain GM-only. Revealing results retains the attack's blind/whisper visibility
and persists after reloads. Later result updates are visible on a revealed card.
The card keeps its original targets, including targets inside a blast, and adds
the attacking player's current targets as they change. Selected rows are
highlighted from the first render: the attacker broadcasts their selection when
posting an attack and after automatic blast targeting. Completed Evasion results
remain available after deselection. The roll uses the
system's skill dialog, modifiers, critical dice, and Luck. The result appears
inside the original attack card: a green check for a successful dodge or a
red cross for failure, with the total and a full calculation on hover for GMs. No separate
Evasion message or dice animation is created. Ties favor the defender. Suppressive
fire keeps the system's existing resolution.

Controls are right-aligned icons with hover labels. After an Evasion roll, the
crosshairs indicate whether that target is selected by the attacking player.
Clicking toggles that token for the same player, preserving their other targets.
Targets that cannot roll Evasion (including REF below 8) automatically fail;
their badge shows a red cross with an explanation, without a fabricated dice total.
After every eligible target has rolled, **Select failed targets** appears at the
bottom right and replaces that player's selection with targets that failed
Evasion, including automatic failures. If all targets dodged, it clears the selection. The pin beside each
character's name locates its token and uses Foundry's native ping. The GM stores Evasion results
on the original attack message. The
attack card retains its original visibility. Tarot results inherit the damage
message's visibility.

These actions require no additional settings. Restart the Foundry world after
updating the module to activate its socket channel, then reload connected clients.
Evasion target buttons apply to newly created attack cards.

## Settings
- Default autofire ammo cost
- Blast size (tiles)
- Auto-target tokens in blast (on/off)
- Area DV check via diwako (on/off)
- Auto-link critical injuries (on/off)
- Mild / Strong / Deadly Burning damage

## Optional integrations
- **diwako-cpred-additions** — area DV check (see bonus feature above). The
  module works fully without it; the DV check simply stays inactive.

## Requirements
- FoundryVTT **v12**
- **Cyberpunk RED - CORE** system, active in the world

## Validation
Run `node --experimental-vm-modules --test tests/*.test.mjs` from the
module folder. Tests use the installed Cyberpunk RED roll classes, attack templates,
Foundry's Handlebars library, and v12's `RollTable.draw` method with document and DOM doubles. Set `FOUNDRY_JS` if
Foundry is installed outside `C:/Program Files/Foundry Virtual Tabletop`.

Coverage includes damage thresholds, repeat rendering, Babele disabled, injury
location, empty token selection, 22 unique Tarot draws followed by a reset,
concurrent draws, REF thresholds, blast targets, Evasion critical dice and ties,
one roll per defender, GM rerolls, result visibility, live target highlights, author-specific
target toggling, selection of failed targets, and native token pings. These are regression tests, not an FPS
measurement. The chat actions add no timers, scene scans, or document writes on
ordinary message rendering; compendium documents load only when requested.

## Notes for maintainers / releasing
Keep the installed version in `module.json`. Each push to `master` runs syntax checks
and the standalone area targeting tests, then builds and verifies `module.json` and
`module.zip`. Download both from the **foundry-module** artifact in GitHub Actions.
The chat tests require a local Foundry and Cyberpunk RED installation.

Publishing a GitHub release runs the same build with the release tag and attaches
both files to that release. The generated manifest points to the latest manifest
for updates and to the specific release archive for installation.

## License
See [LICENSE](LICENSE).
