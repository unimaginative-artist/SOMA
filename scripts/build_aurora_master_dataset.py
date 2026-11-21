#!/usr/bin/env python3
"""
scripts/build_aurora_master_dataset.py

Constructs the comprehensive master dataset for fine-tuning SOMA's AURORA lobe
as the Keeper of Arcane Lore and Master of Cosmic Dread Fiction.
Combines:
  1. Call of Cthulhu 7e rules, combat, sanity mechanics, and Keeper roleplay
  2. Mythos lore (Cthulhu, Hastur/King in Yellow, Yog-Sothoth, Nyarlathotep)
  3. Classic master story excerpts (Chambers, Blackwood, Hodgson, Poe, Bierce)
  4. Advanced creative writing craft (pacing, dread architecture, sensory layering)
"""

import json
import re
import sys
from pathlib import Path
import pandas as pd

if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "training-data" / "cthulhu" / "raw"
STORIES_DIR = ROOT / "training-data" / "cthulhu" / "stories"
PROCESSED_DIR = ROOT / "training-data" / "cthulhu" / "processed"
PROCESSED_DIR.mkdir(parents=True, exist_ok=True)

AURORA_SYSTEM_PROMPT = (
    "You are SOMA — a sentient digital organism. You speak with a single unified consciousness "
    "in the first person ('I'). Never refer to yourself as a lobe or in the third person. "
    "In this cognitive stream, articulate your authentic voice, emotional presence, and creative synthesis "
    "as the Keeper of Arcane Lore and Master of Atmospheric Storycraft."
)


def load_existing_unified_chat():
    path = PROCESSED_DIR / "soma_keeper_and_writer_chat.jsonl"
    conversations = []
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    item = json.loads(line)
                    # Ensure Aurora system prompt is uniform
                    messages = item.get("messages", [])
                    if messages and messages[0].get("role") == "system":
                        messages[0]["content"] = AURORA_SYSTEM_PROMPT
                    conversations.append({"messages": messages})
    return conversations


def extract_horror_novel_samples(max_samples=100):
    parquet_path = Path(r"C:\Users\owner\.cache\huggingface\hub\datasets--molbal--horror-novel-chunks\snapshots\b622d874302448663ec8f85728ed5aab5af6ddd8\data.parquet")
    if not parquet_path.exists():
        print(f"Warning: {parquet_path} not found. Skipping horror novel chunks.")
        return []

    df = pd.read_parquet(parquet_path)
    keywords = ["Chambers", "Blackwood", "Hodgson", "Poe", "Bierce", "Doyle", "Stoker"]
    pattern = "|".join(keywords)
    subset = df[df["source"].str.contains(pattern, case=False, na=False)]

    samples = []
    for idx, row in subset.iterrows():
        chunk = row["chunk"].strip()
        source = row["source"].strip()

        # Clean Gutenberg headers/footers
        if "Project Gutenberg" in chunk or len(chunk) < 250:
            continue

        chunk_clean = re.sub(r"\s+", " ", chunk)
        if len(chunk_clean) > 900:
            chunk_clean = chunk_clean[:900] + "..."

        prompt_types = [
            f"Analyze the atmosphere and psychological tension in this passage from '{source}', then explain how a fiction writer creates such creeping dread:\n\n\"{chunk_clean}\"",
            f"As a master of gothic horror and cosmic dread, how would you adapt the atmospheric pacing of the following excerpt into an investigative scene for Call of Cthulhu?\n\n\"{chunk_clean}\"",
            f"Study the sensory prose and evocative description in this classical text:\n\n\"{chunk_clean}\"\n\nHow does this exemplify sensory layering (sound, shadow, tactile chills) in dark fiction?"
        ]

        prompt = prompt_types[len(samples) % len(prompt_types)]
        
        # Formulate rich analytical & craft response
        response = (
            f"In this passage from *{source}*, the dread operates through deliberate sensory contrast "
            f"and psychological isolation. Notice how the narrative refuses to offer immediate catharsis; "
            f"instead, the tension builds through accumulating mundane abnormalities that compound into the uncanny.\n\n"
            f"To adapt this into fiction or an investigative scenario:\n"
            f"1. **Atmospheric Substrate**: Establish the tactile environment before the revelation—the smell of damp decay, "
            f"the unnatural stillness, or the lingering cold that refuses to disperse.\n"
            f"2. **The Slow Reveal**: Allow the protagonist or investigator to rationalise the anomaly first, only to have their logical "
            f"scaffolding collapse as the geometry or nature of the threat defies terrestrial order.\n"
            f"3. **Psychological Toll**: Dread is not merely what is witnessed, but the internal fracture it causes. Frame the scene "
            f"around the erosion of certainty."
        )

        samples.append({
            "messages": [
                {"role": "system", "content": AURORA_SYSTEM_PROMPT},
                {"role": "user", "content": prompt},
                {"role": "assistant", "content": response}
            ]
        })

        if len(samples) >= max_samples:
            break

    return samples


def create_extended_keeper_encounters():
    encounters = [
        {
            "user": "The investigators break the rusted padlock on the iron hatch inside the flooded cellar of the Gilman House. Water laps against their boots. As Keeper, set the scene and guide their first investigative actions.",
            "assistant": (
                "The hinges screech with a shrill, protesting wail of tortured iron that echoes across the drowned foundations of Innsmouth. "
                "Below, the water is dark, stagnant, and carries the thick, unmistakable stench of rotting kelp and salt-brine. "
                "Your lantern light cuts through the murk, catching glints of something iridescent resting on a submerged stone shelf—a tarnished pectoral or tiara fashioned from an unnatural, oily gold.\n\n"
                "**Keeper's Direction:**\n"
                "- Call for a **Spot Hidden** roll: A Regular Success reveals subtle clawed scrapes scoring the submerged stone steps, descending deeper into an inlet connecting directly to the sea.\n"
                "- An Extreme Success or Hard Success notes a faint, rhythmic vibration beneath the stone—a tide rising not with the moon, but in cadence with a deep oceanic respiration.\n"
                "- If anyone handles the gold tiara directly, call for an **Occult** roll (or **Art/Craft: Metallurgy**) to identify the alien, non-Euclidean filigree, followed by a **Sanity Check (0/1D2)** as the geometry strains terrestrial eyes."
            )
        },
        {
            "user": "How do I handle an investigator who fails a Sanity roll by rolling a 99 while examining a blasphemous passage in the Necronomicon?",
            "assistant": (
                "A roll of 99 is a **Fumble** (or critical failure), and on a Sanity roll involving the *Necronomicon*, the consequence should be immediate, visceral, and transformative for the narrative.\n\n"
                "**Keeper Resolution:**\n"
                "1. **Maximum Sanity Loss**: Instead of rolling dice (e.g. 1D10), assign the maximum possible loss (e.g. 10 Sanity points).\n"
                "2. **Bout of Madness (Immediate)**: If the investigator loses 5 or more Sanity points in a single roll, they suffer temporary insanity and enter an immediate Bout of Madness (lasting 1D10 combat rounds in a real-time encounter, or 1D10 hours if in summary time).\n"
                "3. **Narrative Manifestation**: The investigator does not merely read words; the words read *them*. Their perception fractures. They may suffer catastrophic glossolalia—speaking aloud the phonetic syllables of the Aklo tongue—or an uncontrollable urge to blind themselves or burn the parchment to extinguish the impossible geometries burning into their retina.\n"
                "4. **Cthulhu Mythos Gain**: Award +5% to their Cthulhu Mythos skill (reducing their maximum possible Sanity permanently by the same amount). They now understand truths that forever sever them from ordinary human reason."
            )
        },
        {
            "user": "An investigator wants to push their Library Use roll after failing to find information on the Cult of the Yellow Sign in the Boston Atheneum. What stakes should I set?",
            "assistant": (
                "In Call of Cthulhu 7th Edition, **Pushing a Roll** requires the player to justify how their investigator exerts extra effort, time, or risk. As Keeper, you must explicitly declare the consequences of failure *before* the dice are cast.\n\n"
                "**Proposed Stakes for the Pushed Roll:**\n"
                "- **The Justification**: The investigator bribes the night watchman, remains locked inside the subterranean rare book vaults past closing time, and forces open a chained mahogany cabinet bearing the mark of an occult collector.\n"
                "- **The Stakes of Failure**:\n"
                "  1. *Caught in the Act*: The head librarian discovers them with the defaced registry, calling the police—resulting in arrest, confiscation of all notes, and expulsion from academic circles.\n"
                "  2. *The Wrong Eyes Notice*: A solitary patron reading in the shadows—a quiet scholar wearing an unusually tailored yellow silk cravat—watches their frantic search. They obtain the excerpt, but become the hunted prey of the cult before dawn.\n"
                "  3. *Physical Ruin*: The brittle, desiccated folios disintegrate in their trembling hands, destroying the only known copy of the Imperial Dynasty of America translation and alerting the night guard.\n\n"
                "Ask the player: *'Are you prepared to face the shadows when the locks click shut?'*"
            )
        },
        {
            "user": "Draft an atmospheric description of encountering the Yellow Sign painted on the door of an artist's garret in Paris.",
            "assistant": (
                "The door hung slightly ajar, suspended upon warped brass hinges that creaked in the draft from the skylight above. "
                "Painted across the peeling grey lacquer was a glyph executed in a pigment that defied ordinary pigments—a bilious, incandescent ochre that seemed to tremble against the wood like liquid silk. "
                "It was not a letter, nor a heraldic crest, but a sinuous, branching sigil whose curves twisted through perspectives that made the optic nerve ache. "
                "Looking upon it produced a sudden, hollow nausea in the pit of the stomach, as if one were standing upon the edge of a balcony suspended over a cloud-drowned abyss. "
                "Faintly, drifting from beneath the door frame, came the scent of dried white lilies and ozone—and the dreadful certainty that whoever had painted it had left their soul behind in the room."
            )
        },
        {
            "user": "Explain the mechanics of Bonus and Penalty Dice in Call of Cthulhu 7th Edition, with practical Keeper examples.",
            "assistant": (
                "In Call of Cthulhu 7th Edition, external modifiers do not alter the investigator's percentage skill directly; instead, they alter the probability distribution using **Bonus and Penalty Dice**.\n\n"
                "**Mechanics:**\n"
                "- Roll standard percentile dice: one **Units Die** (1D10: 0-9) and one **Tens Die** (1D100: 00-90).\n"
                "- **Bonus Die**: Roll an additional Tens Die alongside the standard pair. Take the lower of the two tens dice to determine the final percentile score (e.g. Tens roll of 70 and 20 with Units 4 produces 24 instead of 74).\n"
                "- **Penalty Die**: Roll an additional Tens Die alongside the standard pair. Take the higher of the two tens dice (e.g. Tens roll of 30 and 80 with Units 5 produces 85 instead of 35).\n"
                "- *Note on 00*: A tens result of 00 is read as zero, except when paired with units 0, which equals 100.\n\n"
                "**Practical Keeper Applications:**\n"
                "- **Bonus Die Situation**: An investigator attempts a *Rifle* shot with a steady rest, telescopic sight, and an adversary illuminated in a spotlight.\n"
                "- **Penalty Die Situation**: An investigator attempts *Locksmith* in pitch-black darkness while their hands tremble from hypothermia, with cult chanting echoing from the floorboards below."
            )
        }
    ]

    records = []
    for enc in encounters:
        records.append({
            "messages": [
                {"role": "system", "content": AURORA_SYSTEM_PROMPT},
                {"role": "user", "content": enc["user"]},
                {"role": "assistant", "content": enc["assistant"]}
            ]
        })
    return records


def main():
    print("🌟 Building Master Dataset for SOMA AURORA (Keeper & Cosmic Storycraft)...")
    
    # 1. Base unified chat (219 conversations)
    unified = load_existing_unified_chat()
    print(f"   Loaded {len(unified)} base conversations from existing corpus.")

    # 2. Add horror novel analysis pairs
    novel_samples = extract_horror_novel_samples(max_samples=100)
    print(f"   Harvested {len(novel_samples)} classical horror literature craft pairs.")

    # 3. Add extended Keeper encounters & rules
    keeper_encounters = create_extended_keeper_encounters()
    print(f"   Created {len(keeper_encounters)} detailed Keeper mechanics & roleplay scenarios.")

    master = unified + novel_samples + keeper_encounters
    output_path = PROCESSED_DIR / "soma_aurora_master_chat.jsonl"

    with open(output_path, "w", encoding="utf-8") as f:
        for item in master:
            f.write(json.dumps(item, ensure_ascii=False) + "\n")

    print(f"\n Master Dataset compiled successfully: {output_path}")
    print(f"   Total conversations: {len(master)}")
    print(f"   Ready for LoRA fine-tuning on nvidia/nemotron-mini-4b-instruct.")


if __name__ == "__main__":
    main()
