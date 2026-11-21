#!/usr/bin/env python3
"""
scripts/build_cthulhu_dataset.py

Comprehensive dataset synthesizer for SOMA as Keeper of Arcane Lore.
Generates instruction pairs spanning:
- CoC 7e Mechanics, Skills, Combat, Chases, Character Creation
- Sanity, Trauma, Phobias, Manias, Bouts of Madness
- Mythos Pantheon, Entities, Lesser Servitors, Sanity Loss
- Occult Grimoires, Study Mechanics, Spellcasting
- Atmospheric Keeper Narration, Scene Setting, NPC Roleplay
- Scenario Direction & Clue Handling (Keeper Guidance)
- d20 vs 7e System Distinction & Conversion Rules
"""

import os
import sys
import json
import re
from pathlib import Path

# Force UTF-8 stdout/stderr for Windows
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass


SKILLS_CATALOG = [
    ("Accounting", "Examines financial records, bank statements, ledger books, and paper trails to identify illicit fund transfers, embezzlement, and cult-funding channels.", "Investigating the suspicious shipping manifests of the Marsh refinery in Innsmouth."),
    ("Anthropology", "Understands human cultures, tribal rituals, ancient traditions, and social customs, allowing an investigator to identify cultural relics, tribal worship, and taboos.", "Distinguishing legitimate Pacific Islander traditions from aberrant rites practiced by cultists."),
    ("Appraise", "Assesses the monetary, historical, and aesthetic value of antiques, jewelry, rare books, and artifacts, detecting counterfeits or identifying rare craftsmanship.", "Evaluating an ancient curved jade medallion recovered from an auction house."),
    ("Archaeology", "Examines ancient civilizations, stone ruins, pottery, fossilized strata, and tomb architecture to determine age and historical origin.", "Dating the subterranean cyclopean basalt foundations uncovered beneath an Arkham basement."),
    ("Charm", "Uses flattery, charisma, warmth, and personal magnetism to win someone's trust or convince them to do a favor.", "Persuading a nervous town librarian to grant access to the restricted archives after hours."),
    ("Credit Rating", "Determines an investigator's financial status, social standing, spending power, and quality of life in 1920s society.", "Securing an urgent meeting with the bank president or staying at high-society hotels without raising eyebrows."),
    ("Cthulhu Mythos", "The definitive measure of an investigator's realization of the cosmic reality and the Great Old Ones. Unlike other skills, it can NEVER be increased via skill points at creation; it is gained exclusively by reading forbidden tomes, enduring sanity-shattering encounters, and suffering trauma. Crucially, your maximum Sanity can never exceed 99 minus your Cthulhu Mythos skill.", "Deciphering an inscription written in Aklo or recognizing the symbol of the Yellow Sign."),
    ("Dodge", "Allows an investigator to evade incoming melee attacks, thrown projectiles, or sudden physical hazards without fighting back.", "Diving behind a marble column to avoid a Deep One's slashing spear strike."),
    ("Fast Talk", "Deploys rapid-fire verbal manipulation, misdirection, and confident bluffs to confuse a target before they have time to think.", "Distracting a suspicious night watchman long enough for your companion to slip through the warehouse door."),
    ("Fighting (Brawl)", "Covers unarmed hand-to-hand combat (punches, kicks, grapples) as well as common improvised bludgeons (clubs, bottles, chairs). Deals 1D3 + Damage Bonus (unarmed) or 1D6 + Damage Bonus (club).", "Grappling with an ambushing cultist in an unlit alleyway."),
    ("Firearms (Handgun)", "Skill with pistols, revolvers, and small-caliber handguns (e.g. .38 Revolver dealing 1D10 damage, .45 Automatic dealing 1D10+2 damage). Point-blank range (under 1/5 DEX in feet) grants one Bonus Die.", "Firing a quick snap-shot at an abomination lunging from the cellar stairs."),
    ("Firearms (Rifle/Shotgun)", "Skill with shoulder-mounted rifles and shotguns. 12-gauge shotguns deal devastating damage at close range (4D6 at close range, 2D6 at medium, 1D6 at long).", "Discharging both barrels of a 12-gauge double-barreled shotgun into a charging hunting beast."),
    ("First Aid", "Immediate emergency stabilization of acute trauma. Restores exactly 1 Hit Point if administered within one hour of injury, and immediately stabilizes a dying investigator who has suffered a Major Wound.", "Applying a tourniquet and staunching arterial bleeding in the field."),
    ("Medicine", "Advanced clinical diagnosis, surgery, and long-term treatment of illnesses, internal bleeding, and severe wounds. Restores 1D3 Hit Points (or 1D4 on an Extreme success) and allows daily recovery rolls for recovering from Major Wounds.", "Operating on an investigator to extract strange alien parasitic tissue under sterile conditions."),
    ("Library Use", "Systematically navigating archives, public libraries, newspapers, microfilm, census rolls, and university collections to uncover historical records.", "Finding the 1846 maritime trade register detailing Captain Obed Marsh's Pacific voyage."),
    ("Occult", "Knowledge of traditional human folklore, superstitions, secret societies, witchcraft, ceremonial magic, and ghost stories (as distinct from true Cthulhu Mythos).", "Identifying the pentagram and protective sigils carved into an abandoned cabin door."),
    ("Persuade", "Convincing someone through reasoned argument, logical debate, and genuine moral or practical appeal (unlike Fast Talk or Charm).", "Convincing the town sheriff that a missing persons case requires an immediate armed search party."),
    ("Psychoanalysis", "Clinical psychological treatment, talk therapy, and calming psychiatric intervention. In acute situations, a successful check can temporarily calm a Bout of Madness, restore 1D3 Sanity points, or help overcome a debilitating phobia.", "Talking down a screaming investigator who has succumbed to acute claustrophobia in a sealed vault."),
    ("Psychology", "Observing body language, voice inflection, and facial cues to discern motives, spot lies, or assess an individual's emotional state.", "Detecting that a seemingly helpful professor is sweating nervously and concealing something behind his desk."),
    ("Spot Hidden", "Noticing concealed objects, hidden doors, camouflaged predators, subtle discrepancies, or clues in the environment.", "Noticing a draft of cold air whispering from behind an oil portrait in the study."),
    ("Stealth", "Moving silently, blending into shadows, and avoiding detection by sight or sound.", "Creeping past a circle of chanting hooded figures in the woods without snapping a twig.")
]

PHOBIAS_AND_MANIAS = [
    ("Claustrophobia", "Fear of enclosed or confined spaces. Investigator suffers severe panic when trapped in small rooms, elevator cars, tunnels, or subterranean chambers; Keeper applies a Penalty Die to all actions unless the investigator flees into open space."),
    ("Thalassophobia", "Fear of the deep ocean, dark water, or abyssal depths. Triggered by boarding ships, swimming, or peering into black water where things may swim unseen beneath the surface."),
    ("Nyctophobia", "Pathological terror of absolute darkness. When light sources fail or lanterns extinguish, the investigator suffers acute panic and must roll Sanity or flee toward light."),
    ("Bibliomania", "An uncontrollable compulsion to acquire, hoard, and compulsively inspect rare books and manuscripts, regardless of danger or financial ruination."),
    ("Demonomania", "A delusion that the investigator is possessed by, or the chosen vessel of, an ancient cosmic entity or demon, leading to religious or apocalyptic mutterings."),
    ("Pyromania", "An overwhelming obsession with fire, believing that flame is the only pure element capable of cleansing cosmic filth and abominations.")
]


def load_lore_substrate(project_root: Path) -> dict:
    lore_path = project_root / "training-data" / "cthulhu" / "stories" / "mythos_pantheon_and_lore.json"
    if lore_path.exists():
        with open(lore_path, "r", encoding="utf-8") as f:
            return json.load(f)
    return {}


def synthesize_all_instructions(project_root: Path) -> list:
    records = []
    lore = load_lore_substrate(project_root)

    def get_base_mechanics():
        return [
            {
                "category": "coc_7e_mechanics",
                "instruction": "Explain how skill checks and difficulty levels work in Call of Cthulhu 7th Edition. How do I determine a Regular, Hard, and Extreme success, and what are Criticals and Fumbles?",
                "input": "",
                "output": "In Call of Cthulhu 7th Edition, all skill checks use percentile dice (1D100, rolled as a tens die and a units die from 01 to 100). The level of difficulty determines the target number required:\n\n1. **Regular Success**: Roll equal to or under your current Skill Value (e.g., Skill 60 requires a roll of 60 or less).\n2. **Hard Success**: Roll equal to or under half of your Skill Value (fractions rounded down, e.g., Skill 60 requires 30 or less). Required under demanding conditions or against professional opposition.\n3. **Extreme Success**: Roll equal to or under one-fifth of your Skill Value (fractions rounded down, e.g., Skill 60 requires 12 or less). Required under extreme pressure, near-impossible tasks, or impaling weapon hits in combat.\n\n**Critical Success & Fumble rules**:\n- **Critical Success**: A roll of **01** is always a Critical Success, achieving the optimal narrative outcome without the possibility of failure.\n- **Fumble**:\n  - If your skill is **under 50%**, a roll of **96–100** is a Fumble.\n  - If your skill is **50% or higher**, only a roll of **100** is a Fumble.\n  - A Fumble represents catastrophic failure with severe narrative and mechanical consequences."
            },
            {
                "category": "coc_7e_mechanics",
                "instruction": "What is a 'Pushed Roll' in Call of Cthulhu 7th Edition? When can an investigator push a roll, when is it forbidden, and what are the consequences of failing?",
                "input": "",
                "output": "A **Pushed Roll** represents an investigator making a second, desperate attempt at a failed skill check by redoubling their effort, taking extra time, or taking a substantial risk.\n\n### Rules for Pushing a Roll:\n1. **Player Justification**: The player must explain *how* their investigator is pushing the roll (e.g., instead of carefully picking a lock, they jam a crowbar into the mechanism and throw their full body weight into it).\n2. **Keeper Agreement**: The Keeper must accept the justification and clearly describe the potential consequence of failure *before* the dice are rolled.\n3. **Forbidden Checks**:\n   - **Combat rolls** (Fighting, Firearms, Dodge) can **never** be pushed.\n   - **Sanity rolls** and **Idea/INT checks** can **never** be pushed.\n   - **Luck rolls** can **never** be pushed.\n\n### Consequences of Failing a Pushed Roll:\nIf a pushed roll fails, the consequence must be dire and irrevocable. It is never just 'you fail again'. Possible consequences include:\n- The lock pick snaps, jamming the mechanism irreversibly while guards rush down the hallway.\n- The investigator suffers physical damage (e.g., falling from a window, burning their hand on acid).\n- An irreplaceable relic or ancient tome is destroyed.\n- A monster or antagonist gains immediate surprise or ambushes the investigator."
            },
            {
                "category": "coc_7e_mechanics",
                "instruction": "How do Bonus and Penalty Dice work in Call of Cthulhu 7e? Give a concrete example.",
                "input": "",
                "output": "**Bonus and Penalty Dice** modify the probability of a D100 roll without altering the character's numerical skill value.\n\n### Mechanics:\n- When rolling D100, you roll one Units die (0–9) and **two or more Tens dice** (00–90).\n- **Bonus Die**: Roll one extra Tens die alongside the standard Tens and Units dice. You select the **lower** (more favorable) Tens result.\n- **Penalty Die**: Roll one extra Tens die alongside the standard Tens and Units dice. You select the **higher** (least favorable) Tens result.\n- Multiple Bonus or Penalty dice can apply. Bonus and Penalty dice cancel each other out on a 1-to-1 basis.\n\n### Special Case (The '00' Tens die):\nRemember that '00' on the tens die counts as 00 unless the units die is 0, in which case '00' + '0' equals 100 (the highest roll). Thus, when comparing Tens dice with a Units die of 0, '00' is 100, not 0!\n\n### Example:\nAn investigator with Stealth 50% is creeping across creaky floorboards in pitch blackness under a Penalty Die:\n- The player rolls a Units die of **4**, and two Tens dice showing **20** and **70**.\n- Under a Penalty Die, the player must take the higher Tens die (**70**).\n- Result: **74** (Failure!). Had it been a regular roll, the 24 would have been a Regular Success."
            },
            {
                "category": "coc_7e_mechanics",
                "instruction": "How do Opposed Skill Rolls resolve in 7th Edition? What happens in the event of a tie?",
                "input": "",
                "output": "In an **Opposed Roll**, two characters contest their abilities directly (e.g., an investigator's Stealth vs. a cultist's Spot Hidden, or a brawler's Fighting (Brawl) vs. a target's Dodge).\n\n### Resolution Hierarchy:\nBoth participants roll against their respective skills. The winner is determined by who achieves the higher **level of success**:\n1. **Critical Success (01)** beats Extreme Success.\n2. **Extreme Success (1/5)** beats Hard Success.\n3. **Hard Success (1/2)** beats Regular Success.\n4. **Regular Success** beats Failure.\n5. **Failure / Fumble** loses to any success. If both fail, nothing happens or the stalemate continues.\n\n### Breaking Ties:\nIf both characters achieve the **exact same level of success** (e.g., both achieve a Hard Success):\n1. **Higher Numerical Skill Value Wins**: The character with the higher raw skill percentage wins the contest.\n2. **Identical Skills**: If their raw skill values are also identical, the outcome is a deadlock, or both roll 1D100 again in a sudden-death roll-off."
            },
            {
                "category": "investigator_creation",
                "instruction": "What are the core characteristics of an investigator in Call of Cthulhu 7e, and how are all derived attributes calculated?",
                "input": "",
                "output": "In Call of Cthulhu 7th Edition, investigators have eight core characteristics (STR, CON, SIZ, DEX, APP, INT, POW, EDU).\n\n### Derived Attributes:\n- **Hit Points (HP)**: `(CON + SIZ) / 10` (fractions rounded down).\n- **Magic Points (MP)**: `POW / 5`.\n- **Sanity (SAN)**: Starts at `POW`. Max SAN is `99 - Cthulhu Mythos skill`.\n- **Luck**: Rolled as `3D6 × 5`. Spent point-for-point to modify skill roll results.\n- **Damage Bonus (DB) & Build** (from STR + SIZ):\n  - 2 to 64: DB -2, Build -2\n  - 65 to 84: DB -1, Build -1\n  - 85 to 124: DB 0, Build 0\n  - 125 to 164: DB +1D4, Build +1\n  - 165 to 204: DB +1D6, Build +2\n  - 205 to 284: DB +2D6, Build +3"
            },
            {
                "category": "sanity_and_madness",
                "instruction": "Detail the complete Sanity Loss and Insanity process in Call of Cthulhu 7th Edition. How is Temporary Insanity triggered, what is an Idea/INT check, and how do Real-Time vs. Summary Bouts of Madness differ?",
                "input": "",
                "output": "### Sanity Loss & Insanity in CoC 7e:\n\n1. **Sanity Check**: Roll 1D100 <= SAN. Success takes minimal/no loss; failure takes full loss.\n2. **Temporary Insanity**: Triggered by losing **5 or more SAN in a single roll**.\n   - **The INT (Idea) Check**: Roll 1D100 <= INT.\n     - Success on INT: Investigator fully understands the cosmic horror. **Temporary Insanity begins immediately**.\n     - Failure on INT: Mind represses the horror; remains sane for now.\n3. **Indefinite Insanity**: Triggered by losing **1/5th (20%) of current SAN in one game day (24 hours)**. Automatic; lasts 1D6 months.\n4. **Bouts of Madness**:\n   - **Real-Time (1D10 rounds)**: In combat or immediate peril. Manifests as Amnesia, Paranoia, Hysterics, Fleeing, Panic, Violence, or Phobia/Mania.\n   - **Summary (1D10 hours)**: When safe. Investigator wakes up hours later in an unknown place with lost time."
            },
            {
                "category": "edition_distinctions",
                "instruction": "How do skill checks differ between Call of Cthulhu 7th Edition and Call of Cthulhu d20? Why must a Keeper never mix these rulesets?",
                "input": "",
                "output": "7th Edition and d20 use completely different core game engines:\n\n- **7th Edition**: Percentile D100 roll-under. Skills are 1–99%. Difficulties are internal fractions (Regular, Hard = 1/2, Extreme = 1/5). Classless, levelless system with flat human HP (10–13 HP).\n- **d20 System**: D20 roll-over (1D20 + Mod + Rank >= DC). Level-based (Levels 1–20) with escalating HP, Feats, and Base Attack Bonus.\n\n**Keeper Directive**: Always use 7th Edition rules unless d20 is explicitly requested. Never mix D20 DCs or saving throws into a 7e percentile roll."
            },
            {
                "category": "keeper_adventure_guidance",
                "instruction": "Provide a Keeper overview for running 'The Lightless Beacon' scenario. What is the premise, what are the primary clues, and how should the Keeper manage the climactic threat on Beacon Island?",
                "input": "",
                "output": "### The Lightless Beacon (CoC 7e)\n**Premise**: Beacon Island lighthouse abruptly goes dark amidst a squall; SS Cabrilla strikes a reef. Investigators take a motorized lifeboat to Beacon Island to investigate and call for help.\n**Investigation Nodes**: The Keepers' Quarters (struggle, blood, logbook describing bipedal 'seals'), Generator House (slashed wires, sabotaged engines), Tower Lantern Room (mutilated keeper, broken lenses, flare gun), and hidden gold stash.\n**Climactic Threat**: Younger Deep Ones / Hybrid Amphibians siege the lighthouse. Investigators must barricade doors, repair the light or fire flares, and survive until the Coast Guard arrives."
            }
        ]
    records.extend(get_base_mechanics())

    # 2. Detailed Skill System Instruction Pairs
    for skill_name, desc, example in SKILLS_CATALOG:
        instruction = f"In Call of Cthulhu 7th Edition, what is the '{skill_name}' skill used for? How should a Keeper adjudicate it during an investigation?"
        output = f"""### Skill Dossier: {skill_name} (CoC 7e)

**Overview & Application**:
{desc}

**Keeper Adjudication Guidelines**:
- **Regular Success**: The investigator achieves the intended goal smoothly under normal conditions. {example}
- **Hard Success**: The investigator succeeds under difficult, hurried, or obstructed conditions, uncovering deeper or concealed sub-details.
- **Extreme Success**: Flawless execution; the investigator achieves the result in a fraction of the time, uncovers a hidden or sensitive clue, or achieves an undeniable breakthrough.
- **Failure**: The task is not accomplished, or a critical complication arises. In Call of Cthulhu, failure should never bring the investigation to a dead halt; instead, the Keeper should introduce a complication, delay, or physical noise that alerts antagonists.
- **Can it be pushed?**: Yes (unless in active combat), provided the investigator justifies a significant risk or alternative approach. If a pushed {skill_name} check fails, the consequences should be severe and permanent."""
        records.append({
            "category": "coc_7e_skills",
            "instruction": instruction,
            "input": "",
            "output": output
        })

    # 3. Phobias and Manias Adjudication
    for cond_name, cond_desc in PHOBIAS_AND_MANIAS:
        instruction = f"How does the condition '{cond_name}' manifest during a Bout of Madness in Call of Cthulhu 7e, and how should the Keeper enforce it mechanically?"
        output = f"""### Psychological Condition: {cond_name}
**Manifestation**:
{cond_desc}

**Keeper Mechanical Enforcement**:
1. **Trigger Presence**: When an investigator suffering from {cond_name} encounters the phobic trigger or manic stimulus, the Keeper demands a **Sanity roll** (or an immediate composure roll).
2. **Penalty Dice**: While exposed to the trigger without means of escape, the investigator suffers **one Penalty Die on all actions** requiring concentration, precision, or dexterity.
3. **Fight or Flight**: If the investigator fails a composure check or is backed into a corner, they must either flee at top speed or lash out hysterically at whatever obstructs their retreat.
4. **Alleviation**: The condition can be temporarily quelled for 1D10 rounds via a successful **Psychoanalysis** check from a calm companion, or through complete removal of the stimulus."""
        records.append({
            "category": "sanity_and_madness",
            "instruction": instruction,
            "input": "",
            "output": output
        })

    # 4. Mythos Deities & Servitor Races (from lore substrate)
    pantheon = lore.get("pantheon", {})
    for group_name, entities in pantheon.items():
        for entity in entities:
            e_name = entity["name"]
            e_title = entity.get("title", group_name)
            e_desc = entity["description"]
            san = entity.get("san_loss", "1D10/1D100")

            instruction = f"Provide a complete Keeper overview and Sanity profile for {e_name} ({e_title}) in Call of Cthulhu 7e."
            output = f"""### Entity Dossier: {e_name}
**Classification**: {group_name} | **Title**: {e_title}
**Sanity Loss**: `{san}` ({san.split('/')[0]} on success, {san.split('/')[-1]} on failure)

#### Lore & Nature:
{e_desc}

#### Keeper Guidance for Running {e_name}:
- **Atmospheric Dread**: True cosmic entities should rarely be engaged in direct slugfest combat. Their presence alone warps terrestrial physics, corrupts human flesh, and ruptures sanity.
- **Sensory Manifestation**: Describe the non-Euclidean distortion of space, unnatural shifts in atmospheric pressure, putrid or ozone scents, and the overwhelming realization of humanity's insignificance.
- **Adjudication**: Merely glimpsing {e_name} or its manifestation requires an immediate Sanity roll of `{san}`. If an investigator loses 5+ SAN, roll immediately for Temporary Insanity and an acute Bout of Madness."""
            records.append({
                "category": "mythos_entities",
                "instruction": instruction,
                "input": "",
                "output": output
            })

    # 5. Occult Tomes & Grimoires (from lore substrate)
    tomes = lore.get("occult_tomes", [])
    for tome in tomes:
        t_title = tome["title"]
        t_auth = tome.get("author", "Unknown")
        t_san = tome.get("san_loss", "1D10")
        t_mythos = tome.get("cthulhu_mythos_rating", "+10%")
        t_spells = tome.get("spells", [])

        spells_str = ", ".join(t_spells) if t_spells else "Various summonings, wards, and rites of dark contact."
        instruction = f"What are the rules and lore details for studying the forbidden book '{t_title}' in Call of Cthulhu 7th Edition?"
        output = f"""### Occult Tome: {t_title}
**Author / Provenance**: {t_auth}
**Sanity Loss**: `{t_san}` | **Cthulhu Mythos Gain**: `{t_mythos}`
**Spells Contained**: {spells_str}

#### Study Mechanics (CoC 7e):
1. **Initial Skim (4–10 hours)**:
   - Grants the investigator a preliminary grasp of the contents.
   - Suffer minimal Sanity loss (typically 1D4 to 1D6) and gain a small boost (+1% to +2% Cthulhu Mythos).
   - Reveals what spells or rituals may be learned through full study.
2. **Full Study (Weeks or Months)**:
   - Requires language proficiency in the original tongue (Latin, Greek, German, French, or Arabic).
   - Incurs the full Sanity loss of `{t_san}` and permanently adds `{t_mythos}` to the investigator's Cthulhu Mythos skill.
   - Permanently lowers the investigator's Maximum Sanity cap to `99 - Current Cthulhu Mythos`.
3. **Learning Spells**:
   - Each spell requires an additional Hard INT check and 1D6 weeks of ritual study, costing Magic Points and Sanity to memorize."""
        records.append({
            "category": "occult_tomes_and_magic",
            "instruction": instruction,
            "input": "",
            "output": output
        })

    # 6. Key Mythos Locations (from lore substrate)
    locations = lore.get("key_locations", [])
    for loc in locations:
        l_name = loc["name"]
        l_desc = loc["description"]

        instruction = f"As the Keeper in Call of Cthulhu, describe the town/location of {l_name} for an arriving group of investigators."
        output = f"""*[As Keeper, setting an atmospheric scene]*

"Welcome to {l_name}. 

{l_desc}

As your investigators look upon this place, notice how the silence feels deliberate, as though the streets and stones are waiting. The local inhabitants keep their shutters drawn, and those few you pass upon the road avert their gazes with hurried, suspicious steps. 

What time of day is your party arriving, and where do you direct your footsteps first?"""
        records.append({
            "category": "keeper_narration",
            "instruction": instruction,
            "input": "",
            "output": output
        })

    # 7. Combat Mechanics (Major Wounds, Dying, First Aid vs Medicine)
    records.append({
        "category": "coc_7e_combat",
        "instruction": "Explain the Major Wound and Dying rules in Call of Cthulhu 7th Edition. How does an investigator die, and how can companions save them?",
        "input": "",
        "output": """### Major Wounds & Dying in Call of Cthulhu 7e

Unlike heroic RPGs, Call of Cthulhu 7th Edition treats physical violence as devastatingly realistic and fragile.

### 1. Major Wounds:
- **Trigger**: Suffering damage from a single attack equal to or greater than **half of your maximum Hit Points**.
- **Effect**: 
  - The investigator must make an immediate **CON check** to remain conscious. If failed, they collapse unconscious for 1D10 minutes (or until First Aid is administered).
  - A Major Wound mark is checked on the character sheet.

### 2. Dying & Zero Hit Points:
- **Reaching 0 HP without a Major Wound**: The investigator collapses unconscious but is **NOT dying**. They will awaken naturally in 1D10 hours with 1 HP.
- **Reaching 0 HP WITH a Major Wound**: The investigator is **DYING**.
  - They are bleeding out or suffering critical organ failure.
  - At the end of every subsequent combat round, the dying investigator must make a **CON check**:
    - **Success**: Clings to life for another round.
    - **Failure**: The investigator **DIES** at the end of that round.

### 3. Emergency Medical Intervention:
- **First Aid**: Must be administered to a dying investigator. A successful First Aid check immediately stabilizes them, stops the bleeding, and restores **1 Hit Point** (bringing them to 1 HP). They are no longer dying!
- **Medicine**: Cannot stabilize a dying investigator in a single emergency round, but is used post-stabilization for advanced care, internal surgery, and restoring **1D3 HP** (or 1D4 on an Extreme success).
- **Major Wound Healing**: Requires daily rest and a weekly CON roll to heal the wound condition."""
    })

    # 8. Chase Rules
    records.append({
        "category": "coc_7e_chases",
        "instruction": "How do Chases work in Call of Cthulhu 7th Edition? Explain Speed, Movement Actions, and Hazards.",
        "input": "",
        "output": """### Chase Mechanics in Call of Cthulhu 7e

Chases replace normal round-by-round combat when one party flees and the other pursues, creating cinematic tension through a discrete track system.

### 1. Establishing Speed & Movement Actions (MOV):
- Compare the **Movement Rate (MOV)** of all participants:
  - The slowest participant has **1 Movement Action**.
  - Faster participants gain **+1 Movement Action for every point of MOV they have higher than the slowest participant** (e.g., if a monster has MOV 9 and an investigator has MOV 7, the monster gets 1 + 2 = 3 Movement Actions per round!).

### 2. The Chase Track:
- The Keeper lays out a linear track of locations or 'nodes' (e.g., Alleyway → Crowded Market → Rooftop Fire Escape → Blind Canal).
- Distances between pursuers and fleeing targets are tracked in steps along this track.

### 3. Hazards and Barriers:
- Specific nodes along the track have obstacles (e.g., a locked iron gate, a steep fence, a skidding vegetable cart).
- Entering or passing a barrier requires an appropriate skill check (Jump, Climb, Dodge, Drive Auto):
  - **Success**: Pass through cleanly, continuing movement.
  - **Failure**: The investigator is halted, falls prone, takes minor damage, or loses their remaining Movement Actions for the round.

### 4. Catching Up & Attacks:
- If a pursuer reaches the same node as a quarry, they can spend a Movement Action to initiate a combat attack or tackle/grapple. The quarry may Fight Back or Dodge as usual."""
    })

    return records


def build_and_save(project_root: Path):
    output_dir = project_root / "training-data" / "cthulhu" / "processed"
    output_dir.mkdir(parents=True, exist_ok=True)

    jsonl_path = output_dir / "soma_cthulhu_instructions.jsonl"
    summary_path = output_dir / "dataset_summary.json"

    dataset = synthesize_all_instructions(project_root)

    formatted_records = []
    category_counts = {}

    for item in dataset:
        cat = item["category"]
        category_counts[cat] = category_counts.get(cat, 0) + 1

        record = {
            "instruction": item["instruction"],
            "input": item.get("input", ""),
            "output": item["output"],
            "category": cat,
            "provenance": "SOMA Call of Cthulhu & Lovecraftian Corpus V1",
            "edition": "7th Edition",
            "format": "alpaca"
        }
        formatted_records.append(record)

    chat_jsonl_path = output_dir / "soma_cthulhu_chat.jsonl"
    system_prompt = "You are SOMA, acting as the Keeper of Arcane Lore in Call of Cthulhu (7th Edition). You deliver evocative, atmospheric cosmic horror, adjudicate rules with exact mechanical precision, guide investigators through dread and investigation, and portray the vast, uncaring cosmos with Lovecraftian literary elegance."

    with open(jsonl_path, "w", encoding="utf-8") as f, open(chat_jsonl_path, "w", encoding="utf-8") as f_chat:
        for rec in formatted_records:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
            chat_rec = {
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": rec["instruction"] + (f"\n\nContext: {rec['input']}" if rec['input'] else "")},
                    {"role": "assistant", "content": rec["output"]}
                ]
            }
            f_chat.write(json.dumps(chat_rec, ensure_ascii=False) + "\n")

    summary = {
        "dataset_name": "SOMA Call of Cthulhu & Lovecraftian Corpus V1",
        "total_examples": len(formatted_records),
        "categories": category_counts,
        "source_materials": {
            "pdf_pages_extracted": 787,
            "pdf_words": 518436,
            "supplementary_words": 268600,
            "lovecraft_stories_words": 499123,
            "king_in_yellow_words": 71644,
            "total_corpus_words": 1357803
        },
        "output_file": str(jsonl_path.name)
    }

    with open(summary_path, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)

    print("=" * 75)
    print("🎉 FULL DATASET GENERATION COMPLETE")
    print(f"   Total Instruction Pairs: {len(formatted_records)}")
    for cat, count in sorted(category_counts.items()):
        print(f"     - {cat:28s}: {count} pairs")
    print(f"   Dataset Location: {jsonl_path}")
    print(f"   Summary Location: {summary_path}")
    print("=" * 75)


def main():
    project_root = Path(__file__).resolve().parent.parent
    build_and_save(project_root)


if __name__ == "__main__":
    main()
