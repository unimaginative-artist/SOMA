#!/usr/bin/env python3
"""
scripts/extract_cthulhu_corpus.py

Extracts, cleans, and structures text from Call of Cthulhu PDFs and supplementary assets.
Recursively processes Z:\\Call of Cthulhu (or local fallback), including:
  - 7e Core & Quick-Start Rulebooks
  - d20 Core Rulebook
  - 7e Keeper Adventures (Alone Against the Flames, The Dead Boarder, The Lightless Beacon)
  - 7e Character Sheets & Conversion Guidelines
  - Forbidden Books Lore, Guides, and SOMA Original Adventure Seeds
  - Original Mythos Fiction texts

Output directory: training-data/cthulhu/raw/
Output files:
  - raw/coc_pages.jsonl (page-level chunks with complete metadata)
  - raw/supplementary_texts.jsonl (ingested markdown & text references)
  - raw/extraction_manifest.json (audit stats: page counts, word counts, character counts)
  - raw/<asset_slug>.txt (clean full text per book/scenario)
"""

import os
import sys
import json
import re
import time
from pathlib import Path

# Force UTF-8 encoding for Windows
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

try:
    import pypdfium2 as pdfium
except ImportError:
    print("[Error] pypdfium2 is required. Install via pip install pypdfium2")
    sys.exit(1)


def clean_page_text(raw_text: str) -> str:
    """
    Cleans raw PDF text extraction:
    - Strips spaced-out vertical margin text/watermarks (e.g. 's  h  o  o  t  i  n  g  d  e  e  p  o  n  e  s')
    - Reconnects hyphenated words broken across lines
    - Fixes unicode quotation and replacement characters
    - Removes repetitive running headers and footers
    - Normalizes excessive whitespace
    """
    if not raw_text:
        return ""

    text = raw_text

    # 1. Strip spaced-out vertical watermark/margin text (4+ single letters separated by 1-3 spaces)
    text = re.sub(r"(?:[a-zA-Z]\s{1,3}){4,}[a-zA-Z]", " ", text)

    # 2. Fix replacement characters and typography
    text = text.replace("\ufffd", "'")
    text = text.replace("\u2018", "'").replace("\u2019", "'")
    text = text.replace("\u201c", '"').replace("\u201d", '"')
    text = text.replace("\u2014", " — ").replace("\u2013", " – ")
    text = text.replace("\u00a0", " ")

    # 3. Rejoin words hyphenated at line ends (e.g. 'inves-\ntigator' -> 'investigator')
    text = re.sub(r"(\b[a-zA-Z]{2,})-\s*\n\s*([a-zA-Z]{2,}\b)", r"\1\2", text)

    # 4. Remove standalone header/footer page number patterns
    lines = text.split("\n")
    cleaned_lines = []
    header_footer_pattern = re.compile(
        r"^(?:\d+\s+)?(?:call of cthulhu|investigator handbook|core rulebook|quick-start rules|chapter\s+\d+[:\s\w]*|alone against the flames|the lightless beacon|the dead boarder)(?:\s+\d+)?$",
        re.IGNORECASE,
    )
    page_num_only = re.compile(r"^\s*\d{1,4}\s*$")

    for line in lines:
        stripped = line.strip()
        if not stripped:
            cleaned_lines.append("")
            continue
        if page_num_only.match(stripped):
            continue
        if header_footer_pattern.match(stripped):
            continue
        cleaned_lines.append(stripped)

    text = "\n".join(cleaned_lines)

    # 5. Clean excessive linebreaks and whitespace
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)

    return text.strip()


def classify_pdf(path: Path) -> dict:
    """Classifies a PDF into rules, adventures, character sheets, or references."""
    name = path.name.lower()
    parent = str(path.parent).lower()

    if "investigator handbook" in name:
        return {
            "id": "coc_7e_investigator_handbook",
            "title": "Call of Cthulhu 7th Edition - Investigator Handbook",
            "category": "rules_7e",
            "edition": "7th Edition",
            "role": "core_rules",
            "is_keeper_only": False,
        }
    elif "d20" in name:
        return {
            "id": "coc_d20_core_rulebook",
            "title": "Call of Cthulhu d20 - Core Rulebook",
            "category": "rules_d20",
            "edition": "d20 System",
            "role": "d20_rules",
            "is_keeper_only": False,
        }
    elif "quick-start" in name or "cha23131" in name:
        return {
            "id": "coc_7e_quickstart_rules",
            "title": "Call of Cthulhu 7th Edition - Quick-Start Rules",
            "category": "rules_7e",
            "edition": "7th Edition",
            "role": "quickstart_rules",
            "is_keeper_only": False,
        }
    elif "alone against the flames" in name:
        return {
            "id": "coc_7e_adv_alone_against_the_flames",
            "title": "Alone Against the Flames (Solo Introductory Adventure)",
            "category": "keeper_adventures",
            "edition": "7th Edition",
            "role": "solo_adventure",
            "is_keeper_only": True,
        }
    elif "dead boarder" in name:
        return {
            "id": "coc_7e_adv_the_dead_boarder",
            "title": "The Dead Boarder (Introductory Mystery Scenario)",
            "category": "keeper_adventures",
            "edition": "7th Edition",
            "role": "scenario",
            "is_keeper_only": True,
        }
    elif "handouts" in name:
        return {
            "id": "coc_7e_handouts_lightless_beacon",
            "title": "The Lightless Beacon - Plain Text Handouts",
            "category": "player_handouts",
            "edition": "7th Edition",
            "role": "handouts",
            "is_keeper_only": False,
        }
    elif "lightless beacon" in name:
        return {
            "id": "coc_7e_adv_the_lightless_beacon",
            "title": "The Lightless Beacon (Investigation Scenario)",
            "category": "keeper_adventures",
            "edition": "7th Edition",
            "role": "scenario",
            "is_keeper_only": True,
        }
    elif "conversion" in name:
        return {
            "id": "coc_7e_conversion_guidelines",
            "title": "7th Edition Conversion Guidelines",
            "category": "rules_reference",
            "edition": "7th Edition",
            "role": "conversion_guide",
            "is_keeper_only": False,
        }
    elif "character sheet" in parent or "investigator sheet" in name:
        sheet_type = "Modern" if "modern" in name else "1920s"
        return {
            "id": f"coc_7e_sheet_{sheet_type.lower()}",
            "title": f"Call of Cthulhu 7e AutoCalc Investigator Sheet ({sheet_type})",
            "category": "character_sheets",
            "edition": f"7th Edition {sheet_type}",
            "role": "sheet_template",
            "is_keeper_only": False,
        }
    elif "giger" in name:
        return {
            "id": "ref_hr_giger_bibliography",
            "title": "H.R. Giger - Books and Catalogs Bibliography",
            "category": "forbidden_books_reference",
            "edition": "Reference",
            "role": "bibliography",
            "is_keeper_only": False,
        }
    else:
        slug = re.sub(r"[^\w\-_]+", "_", path.stem).lower()
        return {
            "id": slug,
            "title": path.stem,
            "category": "supplementary",
            "edition": "Unknown",
            "role": "reference",
            "is_keeper_only": False,
        }


def extract_all(source_dir: Path, output_dir: Path):
    print("=" * 75)
    print("🔮 SOMA CALL OF CTHULHU COMPREHENSIVE RECURSIVE EXTRACTION PIPELINE")
    print("=" * 75)
    print(f"Source Root: {source_dir}")
    print(f"Output Root: {output_dir}")

    output_dir.mkdir(parents=True, exist_ok=True)
    pages_jsonl_path = output_dir / "coc_pages.jsonl"
    supp_jsonl_path = output_dir / "supplementary_texts.jsonl"
    manifest_path = output_dir / "extraction_manifest.json"

    pdf_files = sorted(list(source_dir.rglob("*.pdf")), key=lambda p: str(p))
    print(f"\nDiscovered {len(pdf_files)} PDF documents across all subdirectories.")

    total_pages_all = 0
    total_words_all = 0
    total_chars_all = 0
    start_time = time.time()

    manifest = {
        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
        "source_dir": str(source_dir),
        "pdf_assets": [],
        "supplementary_assets": [],
    }

    # 1. Process all PDFs
    with open(pages_jsonl_path, "w", encoding="utf-8") as jsonl_out:
        for idx, pdf_path in enumerate(pdf_files, 1):
            meta = classify_pdf(pdf_path)
            rel_path = pdf_path.relative_to(source_dir)

            print(f"\n[{idx}/{len(pdf_files)}] 📖 Processing: {meta['title']}")
            print(f"    Relative Path: {rel_path}")
            print(f"    Category: {meta['category']} | Edition: {meta['edition']} | Keeper Only: {meta['is_keeper_only']}")

            try:
                pdf = pdfium.PdfDocument(str(pdf_path))
                num_pages = len(pdf)
            except Exception as e:
                print(f"    [Error] Opening PDF failed: {e}")
                continue

            total_pages_all += num_pages
            book_words = 0
            book_chars = 0
            book_text_path = output_dir / f"{meta['id']}.txt"

            with open(book_text_path, "w", encoding="utf-8") as book_out:
                for p_idx in range(num_pages):
                    raw_text = pdf[p_idx].get_textpage().get_text_range()
                    cleaned = clean_page_text(raw_text)

                    words = len(cleaned.split()) if cleaned else 0
                    chars = len(cleaned)
                    book_words += words
                    book_chars += chars

                    page_record = {
                        "asset_id": meta["id"],
                        "title": meta["title"],
                        "category": meta["category"],
                        "edition": meta["edition"],
                        "role": meta["role"],
                        "is_keeper_only": meta["is_keeper_only"],
                        "relative_path": str(rel_path).replace("\\", "/"),
                        "page_number": p_idx + 1,
                        "total_pages": num_pages,
                        "word_count": words,
                        "char_count": chars,
                        "text": cleaned,
                    }

                    jsonl_out.write(json.dumps(page_record, ensure_ascii=False) + "\n")

                    if cleaned:
                        book_out.write(f"\n--- [PAGE {p_idx + 1} / {num_pages}] ---\n\n")
                        book_out.write(cleaned + "\n")

            total_words_all += book_words
            total_chars_all += book_chars

            meta_record = {
                **meta,
                "relative_path": str(rel_path).replace("\\", "/"),
                "pages": num_pages,
                "words": book_words,
                "chars": book_chars,
                "output_txt": book_text_path.name,
            }
            manifest["pdf_assets"].append(meta_record)
            print(f"    ✅ Extracted: {num_pages} pages, {book_words:,} words, {book_chars:,} chars")

    # 2. Process Supplementary Text & Markdown Assets
    text_extensions = {".txt", ".md"}
    supp_files = [
        p for p in source_dir.rglob("*")
        if p.is_file() and p.suffix.lower() in text_extensions and "node_modules" not in str(p)
    ]
    print(f"\nDiscovered {len(supp_files)} supplementary text & markdown reference documents.")

    supp_words_total = 0
    supp_chars_total = 0

    with open(supp_jsonl_path, "w", encoding="utf-8") as supp_out:
        for p in sorted(supp_files, key=lambda x: str(x)):
            rel_path = p.relative_to(source_dir)
            rel_str = str(rel_path).replace("\\", "/")

            # Categorize text files
            if "mythos fiction" in rel_str.lower():
                cat = "mythos_fiction_original"
            elif "necro" in rel_str.lower():
                cat = "forbidden_books_lore"
            elif "soma originals" in rel_str.lower():
                cat = "soma_original_adventure_seeds"
            else:
                cat = "reference_notes"

            try:
                with open(p, "r", encoding="utf-8", errors="replace") as f:
                    content = f.read().strip()
            except Exception as e:
                print(f"    [Error] Reading {p.name}: {e}")
                continue

            words = len(content.split())
            chars = len(content)
            supp_words_total += words
            supp_chars_total += chars

            doc_record = {
                "filename": p.name,
                "relative_path": rel_str,
                "category": cat,
                "word_count": words,
                "char_count": chars,
                "content": content,
            }
            supp_out.write(json.dumps(doc_record, ensure_ascii=False) + "\n")

            manifest["supplementary_assets"].append({
                "filename": p.name,
                "relative_path": rel_str,
                "category": cat,
                "words": words,
                "chars": chars,
            })

    elapsed = time.time() - start_time
    manifest["total_pdf_assets"] = len(manifest["pdf_assets"])
    manifest["total_pdf_pages"] = total_pages_all
    manifest["total_pdf_words"] = total_words_all
    manifest["total_pdf_chars"] = total_chars_all
    manifest["total_supplementary_assets"] = len(manifest["supplementary_assets"])
    manifest["total_supplementary_words"] = supp_words_total
    manifest["grand_total_words"] = total_words_all + supp_words_total
    manifest["elapsed_seconds"] = round(elapsed, 2)

    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)

    print("\n" + "=" * 75)
    print("🎉 COMPREHENSIVE EXTRACTION COMPLETE")
    print(f"   Total PDF Documents:      {len(manifest['pdf_assets'])}")
    print(f"   Total PDF Pages:          {total_pages_all:,}")
    print(f"   Total PDF Words:          {total_words_all:,}")
    print(f"   Total Supplementary Docs: {len(manifest['supplementary_assets'])}")
    print(f"   Total Supplementary Words:{supp_words_total:,}")
    print(f"   GRAND TOTAL WORDS:        {manifest['grand_total_words']:,}")
    print(f"   Elapsed Time:             {elapsed:.2f}s")
    print(f"   Manifest:                 {manifest_path}")
    print(f"   Pages JSONL:              {pages_jsonl_path}")
    print(f"   Supplementary JSONL:      {supp_jsonl_path}")
    print("=" * 75)


def main():
    source_dir = Path(r"Z:\Call of Cthulhu")
    if not source_dir.exists():
        fallback = Path(r"/volume1/Soma/Call of Cthulhu")
        if fallback.exists():
            source_dir = fallback
        else:
            print(f"[Error] Source directory {source_dir} not accessible.")
            sys.exit(1)

    project_root = Path(__file__).resolve().parent.parent
    output_dir = project_root / "training-data" / "cthulhu" / "raw"

    extract_all(source_dir, output_dir)


if __name__ == "__main__":
    main()
