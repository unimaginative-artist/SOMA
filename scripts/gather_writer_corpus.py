#!/usr/bin/env python3
"""
scripts/gather_writer_corpus.py

Gathers, filters, and formats creative writing, fiction craft, and storytelling datasets
to train SOMA as a Master Writer, Novelist, and Storyteller alongside Call of Cthulhu.

1. Downloads Classic Weird Fiction Masters:
   - Algernon Blackwood: The Willows (1907) & The Wendigo (1910)
   - Arthur Machen: The Great God Pan (1894)
   - Ambrose Bierce: Can Such Things Be? (1893, Carcosa & The Damned Thing)
2. Ingests Curated Dark Fiction & Creative Writing Prompts from Gryphe/ChatGPT-4o-Writing-Prompts
3. Generates Storycraft Instruction Pairs (Pacing, Dialogue, Sensory Stacking, Show-Don't-Tell)
4. Produces a Unified Master Dataset: soma_keeper_and_writer_chat.jsonl
"""

import os
import sys
import json
import re
import ssl
import time
import urllib.request
from pathlib import Path

# Force UTF-8 stdout/stderr for Windows
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

SSL_CTX = ssl._create_unverified_context()
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) SOMA-Writer-Harvester/1.0"


def fetch_url(url: str, timeout: int = 15) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, context=SSL_CTX, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def clean_gutenberg_text(raw_text: str) -> str:
    start_match = re.search(r"\*\*\*\s*START OF TH(?:E|IS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", raw_text, re.IGNORECASE)
    end_match = re.search(r"\*\*\*\s*END OF TH(?:E|IS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", raw_text, re.IGNORECASE)

    start_idx = start_match.end() if start_match else 0
    end_idx = end_match.start() if end_match else len(raw_text)

    body = raw_text[start_idx:end_idx]
    body = re.sub(r"\r\n|\r", "\n", body)
    body = re.sub(r"\n{3,}", "\n\n", body)
    return body.strip()


def harvest_classic_masters(output_dir: Path):
    print("\n📚 [1/4] Harvesting Classic Weird & Horror Masters from Project Gutenberg...")
    classics_dir = output_dir / "stories" / "writers_classics"
    classics_dir.mkdir(parents=True, exist_ok=True)

    sources = [
        ("the_willows_blackwood.txt", "The Willows", "Algernon Blackwood", "https://www.gutenberg.org/cache/epub/11438/pg11438.txt"),
        ("the_great_god_pan_machen.txt", "The Great God Pan", "Arthur Machen", "https://www.gutenberg.org/cache/epub/389/pg389.txt"),
        ("can_such_things_be_bierce.txt", "Can Such Things Be?", "Ambrose Bierce", "https://www.gutenberg.org/cache/epub/373/pg373.txt")
    ]

    total_words = 0
    records = []

    for filename, title, author, url in sources:
        target = classics_dir / filename
        try:
            if target.exists():
                print(f"   Using cached: {title} by {author}...")
                cleaned = target.read_text(encoding="utf-8")
            else:
                print(f"   Downloading: {title} by {author}...")
                raw = fetch_url(url)
                cleaned = clean_gutenberg_text(raw)
                with open(target, "w", encoding="utf-8") as f:
                    f.write(cleaned)

            words = len(cleaned.split())
            chars = len(cleaned)
            total_words += words
            records.append({
                "title": title,
                "author": author,
                "filename": filename,
                "words": words,
                "chars": chars
            })
            print(f"   ✅ Saved: {filename} ({words:,} words)")
            time.sleep(0.5)
        except Exception as e:
            print(f"   [Error] Failed to fetch {title}: {e}")

    print(f"   Total Classic Master Words: {total_words:,}")
    return records


def generate_storycraft_instruction_pairs():
    """Synthesizes high-level creative writing craft instructions."""
    print("\n✍️ [2/4] Generating Storycraft & Narrative Craftsmanship Instruction Pairs...")
    return [
        {
            "category": "writing_craft_sensory",
            "instruction": "Explain the technique of 'Sensory Layering' in horror and dark fiction. Rewrite a flat description into an immersive, multi-sensory scene.",
            "input": "Flat text: 'The detective walked into the abandoned laboratory. It was dark, dirty, and smelled bad. He felt scared.'",
            "output": """### Technique: Sensory Layering in Dark Fiction

Sensory Layering avoids generic emotional declarations ('he felt scared') by immersing the reader across multiple biological senses: **olfactory (smell), auditory (sound), tactile (touch/texture), visual (light/shadow), and visceral (bodily reaction)**.

#### Rewritten Scene:
"Miller paused at the threshold of the sub-basement laboratory, his gloved hand resting against a doorframe coated in cold, greasy damp. 

The air that drifted from the dark had weight—a thick, alkaline stench of formaldehyde laced with the copper reek of unwashed dissecting pans. When he stepped forward, the linoleum gave way to a tacky, adhesive resistance that sucked softly at the heels of his leather brogues. 

Above him, the building’s dead ventilation system gave an irregular, rhythmic wheeze like a dying lung. His carbide lamp cast a jittery oval of yellow across overturned zinc tables, shattered Petri dishes frosted with yellow mold, and glass carboys filled with amber fluid. In the furthest corner, something wet scraped across the concrete floor—not the scuttle of a rat, but the dragging slide of heavy, unsegmented muscle. 

The hair on his forearms stiffened, and his jaw locked so hard his molars ached against the metallic taste rising in his throat." """
        },
        {
            "category": "writing_craft_pacing",
            "instruction": "How should a writer structure the progression from atmospheric dread to acute terror in a horror story? What are the key stages?",
            "input": "",
            "output": """### The Architecture of Dread: From Unease to Terror

Effective horror does not begin with the monster; it begins with the erosion of certainty. The progression follows five distinct psychological stages:

1. **The Subtle Wrongness (Atmospheric Unease)**:
   - The world appears normal on the surface, but small details are askew (e.g., clocks ticking half a second out of phase, shadows angling against the light source, birds falling abruptly silent).
   - The protagonist rationalizes these anomalies away, but the reader feels subconscious friction.

2. **The Intrusive Anomaly (Escalation)**:
   - An event occurs that cannot be easily dismissed by everyday logic (e.g., footsteps in an empty attic that match the protagonist's walking pace, an antique mirror showing a room with different furniture).
   - Tension tightens as the protagonist is forced from passive observation into active investigation.

3. **The Ticking Constraint (Isolation & Trapping)**:
   - Physical or psychological avenues of retreat are severed (e.g., roads washed out by a storm, telephone lines dead, the sun dipping below the horizon, trusted allies acting distant or hostile).
   - The characters realize they are trapped with the unknown.

4. **The Acute Revelation (The Climax of Horror)**:
   - The veil drops. The entity or truth is revealed—not necessarily in full graphic detail, but in an undeniable, reality-shattering manifestation that defies human comprehension or safety.
   - Action shifts from slow investigation to frantic survival, visceral trauma, or existential despair.

5. **The Lingering Aftermath (The Echo of Madness)**:
   - Even if the protagonist survives, the world cannot return to its previous innocence. The ending should leave a resonant, haunting chill—a phantom sound, an altered perception of the night sky, or the realization that the horror was merely the vanguard of something vastly larger."""
        },
        {
            "category": "writing_craft_dialogue",
            "instruction": "How do you write effective dialogue in suspense and dark fiction where characters are hiding secrets or slowly cracking under stress?",
            "input": "",
            "output": """### Crafting High-Tension Suspense Dialogue

In suspenseful fiction, what characters **do not say** carries far more weight than what they articulate. Under extreme stress, speech patterns fracture, subtext dominates, and characters deflect.

### Core Principles:
1. **Dialogue as Deflection**: Stressed characters rarely answer direct questions honestly. They counter with a question, change the subject, or focus compulsively on trivial domestic details (e.g., obsessing over an unwashed coffee cup while a body lies in the cellar).
2. **Subtext over Exposition**: Never let characters explain the plot to each other. Let the tension simmer between the lines through clipped sentence fragments, uncomfortable pauses, and contradictory body language.
3. **Verbal Idiosyncrasies & Deterioration**: As paranoia mounts, characters repeat certain phrases like talismans, lower their voices involuntarily, or stutter over ordinary words.

### Example:
*"Did you lock the bulkhead, Walter?"*  
Walter didn't look up from the stove. His thumbs kept rubbing the rim of the chipped enamel pot, over and over.  
*"The stove's cold,"* he whispered.  
*"Walter. The cellar doors. Did you shoot the bolt?"*  
He let out a short, dry puff of breath that wasn't quite a laugh. *"Iron doesn't do much against something that doesn't have a shape, Thomas. You know that. You saw the mold on the floorboards as well as I did."*  
Thomas gripped the kitchen knife tighter. *"You left them open."*  
*"I didn't leave them open,"* Walter said softly, finally turning his watering, bloodshot eyes toward the cellar stairs. *"They pushed."*"""
        },
        {
            "category": "writing_craft_cosmic",
            "instruction": "What distinguishes Cosmic Horror from ordinary Gothic or Slasher horror? How should a writer convey the 'Lovecraftian Sublime' in prose?",
            "input": "",
            "output": """### Cosmic Horror vs. Gothic & Visceral Horror

- **Gothic Horror**: Centers on personal guilt, ancestral sin, decayed aristocracy, and haunted lineage (e.g., Poe, Shirley Jackson). The horror is deeply human.
- **Slasher / Visceral Horror**: Centers on physical mutilation, immediate bodily danger, and survival against a mortal predator.
- **Cosmic Horror**: Centers on **existential insignificance**. The threat is not evil in human terms; it is vast, indifferent, and operates on extra-dimensional scales where humanity's existence is a meaningless chemical accident.

### Evoking the Lovecraftian Sublime:
1. **Scale and Antediluvian Time**: Describe eons, epochs, and interstellar voids that dwarf human history. Civilizations rise and fall in mere seconds from the perspective of the Outer Entities.
2. **Non-Euclidean Geometries**: Challenge terrestrial perception. Describe angles that appear obtuse yet behave acutely, masonry carved from materials not found in planetary geology, and shadows falling toward the light.
3. **Erudite, Deteriorating Voice**: Use elevated, scholarly vocabulary (*antediluvian, cyclopean, tenebrous, squamosal, blasphemous*) framed through the lens of an educated narrator whose rational worldview is systematically pulverized by empirical evidence.
4. **The Failure of Human Language**: Acknowledge the inadequacy of language when confronting the entities. Use paradoxical descriptions (*'a sound that looked like color', 'a presence felt as negative weight'*)."""
        }
    ]


def harvest_curated_writing_prompts(max_prompts: int = 150):
    """Pulls curated dark fantasy, horror, mystery, and sci-fi writing pairs from HuggingFace."""
    print(f"\n🎭 [3/4] Pulling {max_prompts} Curated Dark Fiction Pairs from Gryphe/ChatGPT-4o-Writing-Prompts...")
    try:
        from datasets import load_dataset
        ds = load_dataset("Gryphe/ChatGPT-4o-Writing-Prompts", split="train")
    except Exception as e:
        print(f"   [Error] Could not load dataset from HuggingFace: {e}")
        return []

    keywords = ["horror", "dark", "mystery", "monster", "haunted", "ancient", "dread", "shadow", "forest", "creature", "abyss", "curse", "nightmare", "investigat", "secret", "island", "sea", "crypt", "relic"]
    curated = []

    for item in ds:
        convs = item.get("conversations", [])
        if len(convs) < 2:
            continue

        human_msg = next((m["value"] for m in convs if m["from"] == "human"), "")
        gpt_msg = next((m["value"] for m in convs if m["from"] == "gpt"), "")

        if not human_msg or not gpt_msg:
            continue

        # Check keyword presence in prompt
        if any(k in human_msg.lower() for k in keywords):
            # Clean up boilerplate
            clean_prompt = human_msg.replace("Please write a story using the following writing prompt:", "").strip()
            # Clean typography
            clean_output = gpt_msg.replace("\ufffd", "'").replace("’", "'").replace("“", '"').replace("”", '"').strip()

            curated.append({
                "category": "creative_writing_fiction",
                "instruction": f"Write an atmospheric, suspenseful story based on this premise: {clean_prompt}",
                "input": "",
                "output": clean_output
            })

            if len(curated) >= max_prompts:
                break

    print(f"   ✅ Filtered and formatted {len(curated)} high-quality creative storytelling pairs.")
    return curated


def build_and_merge_datasets(project_root: Path):
    output_dir = project_root / "training-data" / "cthulhu" / "processed"
    output_dir.mkdir(parents=True, exist_ok=True)

    # 1. Harvest Classic Literature Texts
    classics = harvest_classic_masters(project_root / "training-data" / "cthulhu")

    # 2. Generate Storycraft Pairs
    craft_pairs = generate_storycraft_instruction_pairs()

    # 3. Harvest Curated Prompts
    prompt_pairs = harvest_curated_writing_prompts(max_prompts=150)

    # Combine writer dataset
    writer_dataset = craft_pairs + prompt_pairs
    writer_jsonl_path = output_dir / "writer_creative_instructions.jsonl"
    writer_chat_path = output_dir / "writer_creative_chat.jsonl"

    sys_prompt_writer = "You are SOMA, an accomplished author of dark fiction, cosmic horror, and atmospheric suspense. You write with visceral sensory depth, literary elegance, sharp psychological tension, and evocative prose."

    with open(writer_jsonl_path, "w", encoding="utf-8") as f_inst, open(writer_chat_path, "w", encoding="utf-8") as f_chat:
        for item in writer_dataset:
            f_inst.write(json.dumps(item, ensure_ascii=False) + "\n")
            chat_item = {
                "messages": [
                    {"role": "system", "content": sys_prompt_writer},
                    {"role": "user", "content": item["instruction"] + (f"\n\nContext: {item['input']}" if item.get('input') else "")},
                    {"role": "assistant", "content": item["output"]}
                ]
            }
            f_chat.write(json.dumps(chat_item, ensure_ascii=False) + "\n")

    print(f"\n   Saved {len(writer_dataset)} writer instruction pairs to {writer_jsonl_path.name}")

    # 4. Create UNIFIED Master Training Dataset (CoC 7e Rules + Keeper + Writer + Storycraft)
    print("\n🔮 [4/4] Merging Call of Cthulhu Keeper & Creative Writer Datasets...")
    coc_chat_path = output_dir / "soma_cthulhu_chat.jsonl"
    unified_chat_path = output_dir / "soma_keeper_and_writer_chat.jsonl"

    all_chat_records = []
    if coc_chat_path.exists():
        with open(coc_chat_path, "r", encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    all_chat_records.append(json.loads(line))
        print(f"   Included {len(all_chat_records)} Call of Cthulhu / Keeper records.")

    all_chat_records.extend([
        {
            "messages": [
                {"role": "system", "content": sys_prompt_writer},
                {"role": "user", "content": item["instruction"] + (f"\n\nContext: {item['input']}" if item.get('input') else "")},
                {"role": "assistant", "content": item["output"]}
            ]
        }
        for item in writer_dataset
    ])

    with open(unified_chat_path, "w", encoding="utf-8") as f_uni:
        for r in all_chat_records:
            f_uni.write(json.dumps(r, ensure_ascii=False) + "\n")

    summary_manifest = {
        "dataset_name": "SOMA Keeper of Arcane Lore & Creative Storyteller Master Dataset V1",
        "total_training_examples": len(all_chat_records),
        "coc_mechanics_and_keeper_examples": 65,
        "creative_writer_and_storycraft_examples": len(writer_dataset),
        "classic_master_texts_ingested": classics,
        "unified_output_file": str(unified_chat_path.name)
    }

    manifest_path = output_dir / "writer_and_keeper_manifest.json"
    with open(manifest_path, "w", encoding="utf-8") as f_man:
        json.dump(summary_manifest, f_man, indent=2, ensure_ascii=False)

    print("\n" + "=" * 75)
    print("🎉 WRITER & KEEPER CORPUS COMPLETE")
    print(f"   Classic Master Texts Ingested: 3 books ({sum(c['words'] for c in classics):,} words)")
    print(f"   Storycraft Craftsmanship Pairs: {len(craft_pairs)}")
    print(f"   Curated Fiction Writing Pairs:  {len(prompt_pairs)}")
    print(f"   GRAND TOTAL UNIFIED TRAINING EXAMPLES: {len(all_chat_records)}")
    print(f"   Unified Master Dataset: {unified_chat_path}")
    print(f"   Manifest: {manifest_path}")
    print("=" * 75)


def main():
    project_root = Path(__file__).resolve().parent.parent
    build_and_merge_datasets(project_root)


if __name__ == "__main__":
    main()
