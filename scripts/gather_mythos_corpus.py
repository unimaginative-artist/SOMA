#!/usr/bin/env python3
"""
scripts/gather_mythos_corpus.py

Gathers, cleans, and structures an extensive Lovecraftian & Cthulhu Mythos narrative corpus:
1. Complete H.P. Lovecraft Fiction (67 stories from vilmibm/lovecraftcorpus)
2. Robert W. Chambers' "The King in Yellow" (1895, Project Gutenberg)
3. Cthulhu Mythos Pantheon, Grimoires, and Locations (Extracted Wikipedia knowledge substrate)

Output directory: training-data/cthulhu/stories/
Output files:
  - stories/hpl_<story_slug>.txt
  - stories/the_king_in_yellow.txt
  - stories/mythos_pantheon_and_lore.json
  - stories/corpus_manifest.json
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
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) SOMA-Mythos-Harvester/1.0"


def fetch_url(url: str, timeout: int = 15) -> str:
    """Fetch text from a URL with custom user-agent and SSL context."""
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, context=SSL_CTX, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def clean_gutenberg_text(raw_text: str) -> str:
    """Strip Project Gutenberg header and footer licenses."""
    start_match = re.search(r"\*\*\*\s*START OF TH(?:E|IS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", raw_text, re.IGNORECASE)
    end_match = re.search(r"\*\*\*\s*END OF TH(?:E|IS) PROJECT GUTENBERG EBOOK[^\n]*\*\*\*", raw_text, re.IGNORECASE)

    start_idx = start_match.end() if start_match else 0
    end_idx = end_match.start() if end_match else len(raw_text)

    body = raw_text[start_idx:end_idx]
    # Normalize line endings and multiple blank lines
    body = re.sub(r"\r\n|\r", "\n", body)
    body = re.sub(r"\n{3,}", "\n\n", body)
    return body.strip()


def harvest_lovecraft_stories(output_dir: Path) -> list:
    print("\n🐙 [1/3] Harvesting Complete H.P. Lovecraft Fiction Corpus...")
    api_url = "https://api.github.com/repos/vilmibm/lovecraftcorpus/contents"
    
    try:
        content_json = fetch_url(api_url)
        items = json.loads(content_json)
    except Exception as e:
        print(f"[Error] Failed to fetch repository listing from GitHub: {e}")
        return []

    txt_files = [item for item in items if item.get("name", "").endswith(".txt") and item.get("download_url")]
    print(f"   Found {len(txt_files)} stories in catalog.")

    results = []
    hpl_dir = output_dir / "lovecraft"
    hpl_dir.mkdir(parents=True, exist_ok=True)

    for i, item in enumerate(txt_files, 1):
        name = item["name"]
        slug = name.replace(".txt", "")
        download_url = item["download_url"]
        target_path = hpl_dir / f"hpl_{name}"

        try:
            raw = fetch_url(download_url)
            cleaned = raw.replace("\r\n", "\n").strip()
            # Normalize whitespace
            cleaned = re.sub(r"\n{3,}", "\n\n", cleaned)

            with open(target_path, "w", encoding="utf-8") as f:
                f.write(cleaned)

            words = len(cleaned.split())
            chars = len(cleaned)
            results.append({
                "slug": slug,
                "filename": target_path.name,
                "author": "H.P. Lovecraft",
                "words": words,
                "chars": chars
            })

            if i % 10 == 0 or i == len(txt_files):
                print(f"   [{i}/{len(txt_files)}] Ingested {name} ({words:,} words)")

            time.sleep(0.05)
        except Exception as e:
            print(f"   [Error] Failed to download {name}: {e}")

    total_hpl_words = sum(r["words"] for r in results)
    print(f"   ✅ H.P. Lovecraft Collection Complete: {len(results)} stories, {total_hpl_words:,} words.")
    return results


def harvest_king_in_yellow(output_dir: Path) -> dict:
    print("\n👑 [2/3] Harvesting Robert W. Chambers' 'The King in Yellow'...")
    url = "https://www.gutenberg.org/cache/epub/8492/pg8492.txt"
    target_path = output_dir / "robert_w_chambers_the_king_in_yellow.txt"

    try:
        raw = fetch_url(url)
        cleaned = clean_gutenberg_text(raw)
        with open(target_path, "w", encoding="utf-8") as f:
            f.write(cleaned)

        words = len(cleaned.split())
        chars = len(cleaned)
        print(f"   ✅ 'The King in Yellow' Ingested: {words:,} words, {chars:,} characters.")
        return {
            "title": "The King in Yellow",
            "author": "Robert W. Chambers",
            "year": 1895,
            "filename": target_path.name,
            "words": words,
            "chars": chars
        }
    except Exception as e:
        print(f"   [Error] Failed to harvest The King in Yellow: {e}")
        return {}


def compile_mythos_pantheon_and_lore(output_dir: Path) -> dict:
    print("\n📜 [3/3] Compiling Cthulhu Mythos Entities, Tomes & Lore Grounding...")
    
    lore = {
        "pantheon": {
            "Outer Gods": [
                {
                    "name": "Azathoth",
                    "title": "The Blind Idiot God / The Daemon Sultan / Nuclear Chaos",
                    "description": "The supreme, mindless creator deity dwelling at the center of infinity, surrounded by the mindless dancing of servitors to the piping of blasphemous flutes.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Yog-Sothoth",
                    "title": "The Lurker at the Threshold / The Key and the Gate / The Beyond One",
                    "description": "Coterminous with all time and space, locked outside our continuum. Knows where the Old Ones broke through, and where they shall break through again.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Shub-Niggurath",
                    "title": "The Black Goat of the Woods with a Thousand Young",
                    "description": "Perverse fertility deity of cosmic origin, manifesting as an enormous cloud that writhes with tentacles, slavering mouths, and short goat-legs.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Nyarlathotep",
                    "title": "The Crawling Chaos / The God of a Thousand Forms / The Messenger",
                    "description": "The soul and messenger of the Outer Gods. Unlike other deities, Nyarlathotep possesses human-like malice, mocking intelligence, and delights in driving humanity to madness through deceptive avatars (The Black Pharaoh, The Haunter of the Dark, The Bloated Woman).",
                    "san_loss": "1D10/1D100"
                }
            ],
            "Great Old Ones": [
                {
                    "name": "Cthulhu",
                    "title": "High Priest of the Great Old Ones / The Sleeper of R'lyeh",
                    "description": "A gigantic entity of cosmic origin, part octopus, part dragon, part caricature of human form. Lies dead and dreaming in the sunken city of R'lyeh in the South Pacific beneath cyclopean green-stone monoliths.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Hastur",
                    "title": "The Unspeakable / Him Who Is Not To Be Named / The King in Yellow",
                    "description": "Associated with Aldebaran, the Hyades, and the lake of Hali near ancient Carcosa. Manifests in tattered yellow robes and the Pallid Mask.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Dagon & Hydra",
                    "title": "Father Dagon & Mother Hydra",
                    "description": "Gigantic, ancient progenitors of the Deep Ones, venerated by the Esoteric Order of Dagon in Innsmouth.",
                    "san_loss": "1/1D10"
                },
                {
                    "name": "Tsathoggua",
                    "title": "The Sleeper of N'kai / The Toad-God",
                    "description": "A furry, bat-like toad entity residing in the black abyss of N'kai beneath the earth.",
                    "san_loss": "1D10/1D100"
                },
                {
                    "name": "Ithaqua",
                    "title": "The Wind-Walker / The Wendigo",
                    "description": "Entity of the frozen Arctic wastes and blizzards, sweeping victims into the sky only to drop them half-frozen thousands of miles away.",
                    "san_loss": "1D10/1D100"
                }
            ],
            "Lesser Servitor & Independent Races": [
                {
                    "name": "Deep Ones",
                    "description": "Amphibious, immortal humanoids inhabiting undersea cities like Y'ha-nthlei off Innsmouth. Mate with humans to produce hybrids that undergo fish-like transformation.",
                    "san_loss": "0/1D6"
                },
                {
                    "name": "Mi-Go",
                    "description": "The Fungi from Yuggoth (Pluto). Crustacean-like winged beings capable of interstellar flight and surgical extraction of human brains into metal storage cylinders.",
                    "san_loss": "0/1D6"
                },
                {
                    "name": "Elder Things / Old Ones",
                    "description": "Barrel-shaped, winged crinoid entities who arrived on Earth a billion years ago, built titanic basalt cities across Antarctica, and engineered Shoggoths as servitors.",
                    "san_loss": "0/1D6"
                },
                {
                    "name": "Shoggoths",
                    "description": "Protoplasmic, amoebic masses of shifting eyes, mouths, and pseudopods engineered by the Elder Things. Utter the piping cry 'Tekeli-li! Tekeli-li!'",
                    "san_loss": "1D6/1D20"
                },
                {
                    "name": "Byakhee",
                    "description": "Interstellar winged predators composed of crow, bat, mole, and decaying humanoid parts, often summoned as steeds for worshippers of Hastur.",
                    "san_loss": "1/1D6"
                },
                {
                    "name": "Ghouls",
                    "description": "Canine-featured, rubbery-skinned subterranean necrophages dwelling in graveyard tunnels connected to the Dreamlands.",
                    "san_loss": "0/1D6"
                },
                {
                    "name": "Hunting Horrors",
                    "description": "Viperine, winged serpentine abominations serving Nyarlathotep, vulnerable only to intense light.",
                    "san_loss": "0/1D10"
                }
            ]
        },
        "occult_tomes": [
            {
                "title": "Necronomicon (Al Azif)",
                "author": "Abdul Alhazred (The Mad Arab of Damascus, c. 730 AD)",
                "editions": ["Kitab al-Azif (Original Arabic)", "Greek translation (Olaus Wormius, 950 AD)", "Latin translation (1228 AD)", "English translation (John Dee, 1586)"],
                "san_loss": "2D10",
                "cthulhu_mythos_rating": "+16%",
                "spells": ["Call/Dismiss Azathoth", "Call/Dismiss Yog-Sothoth", "Summon/Bind Servitor", "Resurrection", "Voorish Sign", "Contact Deep Ones"]
            },
            {
                "title": "De Vermis Mysteriis (Mysteries of the Worm)",
                "author": "Ludvig Prinn (1542, Brussels)",
                "san_loss": "1D10",
                "cthulhu_mythos_rating": "+10%",
                "spells": ["Summon Byakhee", "Shriveling", "Create Zombie", "Contact Father Dagon"]
            },
            {
                "title": "Unaussprechlichen Kulten (Nameless Cults / The Black Book)",
                "author": "Friedrich Wilhelm von Junzt (1839, Düsseldorf)",
                "san_loss": "1D8",
                "cthulhu_mythos_rating": "+9%",
                "spells": ["Contact Tsathoggua", "Banishment of Y'golonac", "Call Shub-Niggurath"]
            },
            {
                "title": "Cultes des Goules",
                "author": "François-Honoré Balfour, Comte d'Erlette (1702, France)",
                "san_loss": "1D10",
                "cthulhu_mythos_rating": "+8%",
                "spells": ["Call Ghoul", "Black Binding", "Shriveling"]
            },
            {
                "title": "The King in Yellow (The Play)",
                "author": "Anonymous / Forbidden Drama (Banned in Paris 1895)",
                "san_loss": "1D6 / 2D6",
                "cthulhu_mythos_rating": "+5%",
                "description": "A poetic drama in two acts. Reading the first act seems ordinary, but reading Act II drives the reader into irrevocable madness and despair."
            },
            {
                "title": "Book of Eibon (Liber Ivonis)",
                "author": "Eibon of Hyperborea",
                "san_loss": "2D4",
                "cthulhu_mythos_rating": "+11%",
                "spells": ["Contact Tsathoggua", "Deflect Harm", "Summon Zhothaqquah"]
            }
        ],
        "key_locations": [
            {
                "name": "Arkham, Massachusetts",
                "description": "Decaying colonial town bisected by the Miskatonic River. Home of Miskatonic University and its library containing the Latin Necronomicon, as well as Arkham Sanitarium."
            },
            {
                "name": "Innsmouth, Massachusetts",
                "description": "A secluded, rotting seaport town north of Salem, inhabited by secretive families tainted with the 'Innsmouth Look' who worship Father Dagon and consort with Deep Ones at Devil Reef."
            },
            {
                "name": "Dunwich, Massachusetts",
                "description": "An isolated, deeply decayed rural village in north-central Massachusetts, nestled amidst steep gorge hills and ancient stone circles on Sentinel Hill."
            },
            {
                "name": "Kingsport, Massachusetts",
                "description": "Mist-shrouded coastal town of high cliffs and salt-stained gambrel roofs, known for archaic yuletide festivals and doorways to the Dreamlands."
            },
            {
                "name": "R'lyeh",
                "description": "Sunken nightmare-city in the South Pacific constructed with non-Euclidean geometry and repulsive greenish-black stone, where Cthulhu lies dreaming until the stars are right."
            },
            {
                "name": "Carcosa",
                "description": "Ancient, shadow-haunted city on the shores of Lake Hali in the Hyades, under twin suns and black stars, ruled by the King in Yellow."
            }
        ]
    }

    target_path = output_dir / "mythos_pantheon_and_lore.json"
    with open(target_path, "w", encoding="utf-8") as f:
        json.dump(lore, f, indent=2, ensure_ascii=False)

    print(f"   ✅ Mythos Pantheon & Lore Grounding compiled to {target_path.name}")
    return lore


def main():
    project_root = Path(__file__).resolve().parent.parent
    output_dir = project_root / "training-data" / "cthulhu" / "stories"
    output_dir.mkdir(parents=True, exist_ok=True)

    print("=" * 70)
    print("🌌 SOMA LOVECRAFTIAN & MYTHOS CORPUS HARVESTER")
    print("=" * 70)
    print(f"Output Directory: {output_dir}")

    start_time = time.time()
    hpl_stories = harvest_lovecraft_stories(output_dir)
    kiy_story = harvest_king_in_yellow(output_dir)
    lore = compile_mythos_pantheon_and_lore(output_dir)

    manifest = {
        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
        "lovecraft_stories_count": len(hpl_stories),
        "lovecraft_total_words": sum(s["words"] for s in hpl_stories),
        "king_in_yellow_words": kiy_story.get("words", 0),
        "total_story_words": sum(s["words"] for s in hpl_stories) + kiy_story.get("words", 0),
        "stories": hpl_stories,
        "additional_works": [kiy_story] if kiy_story else []
    }

    manifest_path = output_dir / "corpus_manifest.json"
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)

    elapsed = time.time() - start_time
    print("\n" + "=" * 70)
    print("🎉 HARVEST COMPLETE")
    print(f"   Lovecraft Stories:   {len(hpl_stories)}")
    print(f"   Lovecraft Words:     {manifest['lovecraft_total_words']:,}")
    print(f"   King in Yellow:      {kiy_story.get('words', 0):,} words")
    print(f"   Total Story Corpus:  {manifest['total_story_words']:,} words")
    print(f"   Lore Grounding:      Pantheon, Tomes, and Key Locations compiled")
    print(f"   Elapsed:             {elapsed:.2f}s")
    print(f"   Manifest:            {manifest_path}")
    print("=" * 70)


if __name__ == "__main__":
    main()
