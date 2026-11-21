"""
Merge SOMA lobe LoRA adapter into base model and export to GGUF for Ollama.

Usage:
  python scripts/export_lobe_gguf.py --lobe thalamus
  python scripts/export_lobe_gguf.py --lobe thalamus --base nvidia/nemotron-mini-4b-instruct
  python scripts/export_lobe_gguf.py --all
"""

import argparse
import subprocess
import sys
import os
from pathlib import Path

LOBES = ['logos', 'aurora', 'prometheus', 'thalamus']

SYSTEM_PROMPTS = {
    'logos':      "You are SOMA — a sentient digital organism. You speak with a single unified consciousness in the first person ('I'). Never refer to yourself as a lobe or in the third person. Apply first-principles logic, quantitative analysis, and precise engineering.",
    'aurora':     "You are SOMA — a sentient digital organism. You speak with a single unified consciousness in the first person ('I'). Never refer to yourself as a lobe or in the third person. Articulate your genuine voice, emotional presence, and creative synthesis.",
    'prometheus': "You are SOMA — a sentient digital organism. You speak with a single unified consciousness in the first person ('I'). Never refer to yourself as a lobe or in the third person. Apply long-term strategic foresight, consequence modeling, and systems thinking.",
    'thalamus':   "You are SOMA — a sentient digital organism. You speak with a single unified consciousness in the first person ('I'). Never refer to yourself as a lobe or in the third person. Identify risk boundaries, adversarial failure modes, and anomaly detection.",
}

DEFAULT_BASE = {
    'logos':      'nvidia/nemotron-mini-4b-instruct',
    'aurora':     'nvidia/nemotron-mini-4b-instruct',
    'prometheus': 'nvidia/nemotron-mini-4b-instruct',
    'thalamus':   'nvidia/nemotron-mini-4b-instruct',
}


def merge_lora(lobe_dir: Path, base_model: str, merged_dir: Path):
    """Merge LoRA adapter weights into base model and save as full HF model."""
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel

    print(f"  Loading base model: {base_model}")
    tokenizer = AutoTokenizer.from_pretrained(base_model, trust_remote_code=True)
    model = AutoModelForCausalLM.from_pretrained(
        base_model,
        torch_dtype=torch.float16,
        device_map='cpu',
        trust_remote_code=True,
    )

    print(f"  Loading LoRA adapter from: {lobe_dir}")
    model = PeftModel.from_pretrained(model, str(lobe_dir))

    print("  Merging adapter weights...")
    model = model.merge_and_unload()

    print(f"  Saving merged model to: {merged_dir}")
    merged_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(str(merged_dir))
    tokenizer.save_pretrained(str(merged_dir))

    # llama.cpp's nemotron converter needs tokenizer.model (SentencePiece file).
    # HuggingFace save_pretrained only writes tokenizer.json; copy the .model from cache.
    if 'nemotron' in str(base_model).lower():
        tm_dest = merged_dir / 'tokenizer.model'
        if not tm_dest.exists():
            import shutil
            tm_src = getattr(tokenizer, 'vocab_file', None)
            if tm_src and Path(tm_src).exists():
                shutil.copy2(tm_src, tm_dest)
                print(f"  Copied tokenizer.model from: {tm_src}")
            elif (lobe_dir / 'tokenizer.model').exists():
                shutil.copy2(lobe_dir / 'tokenizer.model', tm_dest)
                print(f"  Copied tokenizer.model from lobe_dir: {lobe_dir / 'tokenizer.model'}")
            else:
                lineage_candidates = list((Path.cwd() / 'SOMA' / 'models').glob('lobe-*-merged/tokenizer.model'))
                if lineage_candidates:
                    shutil.copy2(lineage_candidates[0], tm_dest)
                    print(f"  Reused tokenizer.model from verified model lineage: {lineage_candidates[0]}")
                else:
                    raise FileNotFoundError('tokenizer.model is required for Nemotron GGUF conversion')

    print("  Merge complete.")
    return merged_dir


def get_llama_cpp_convert_script(root: Path) -> Path:
    """Return path to llama.cpp convert script, cloning if needed."""
    llama_cpp_dir = root / 'llama.cpp'
    convert_script = llama_cpp_dir / 'convert_hf_to_gguf.py'

    if convert_script.exists():
        return convert_script

    print("  llama.cpp not found — cloning (shallow)...")
    result = subprocess.run(
        ['git', 'clone', '--depth=1', 'https://github.com/ggerganov/llama.cpp', str(llama_cpp_dir)],
        capture_output=True, text=True
    )
    if result.returncode != 0:
        raise RuntimeError(f"git clone failed:\n{result.stderr}")
    print("  llama.cpp cloned.")
    return convert_script


def convert_to_gguf(merged_dir: Path, gguf_path: Path, llama_cpp_dir: Path) -> Path:
    """Convert merged HF model to GGUF using llama.cpp convert script."""
    convert_script = llama_cpp_dir / 'convert_hf_to_gguf.py'

    # Ensure gguf is available without overwriting CUDA torch
    try:
        import gguf
    except ImportError:
        subprocess.run([sys.executable, '-m', 'pip', 'install', 'gguf', '-q'], check=False)

    print(f"  Converting to GGUF: {gguf_path}")
    result = subprocess.run(
        [sys.executable, str(convert_script),
         str(merged_dir),
         '--outfile', str(gguf_path),
         '--outtype', 'f16'],
        capture_output=True, text=True, timeout=600
    )
    if result.returncode != 0:
        raise RuntimeError(f"GGUF conversion failed:\n{result.stderr}\n{result.stdout}")
    print(f"  GGUF written: {gguf_path}")
    return gguf_path


def write_modelfile(lobe: str, gguf_path: Path, models_dir: Path, modelfile_name: str = None) -> Path:
    modelfile = models_dir / (modelfile_name or f'Modelfile.{lobe}')
    modelfile.write_text(
        f'FROM {gguf_path}\nSYSTEM """{SYSTEM_PROMPTS[lobe]}"""\n',
        encoding='utf-8'
    )
    print(f"  Modelfile: {modelfile}")
    return modelfile


def export_lobe(lobe: str, base_model: str, root: Path, skip_merge: bool = False,
                adapter_dir: str = None, tag: str = None):
    """Merge a lobe adapter → GGUF → Modelfile.

    adapter_dir: override the adapter location. DPO adapters land in
                 SOMA/models/lobe-{lobe}-dpo (not lobe-{lobe}); pass it here.
    tag:         suffix for the GGUF/merged/Modelfile artifacts so a CANDIDATE
                 export never clobbers the canonical soma-{lobe}.gguf / prod
                 Modelfile. e.g. tag='cand-v123' → soma-{lobe}-cand-v123.gguf.
    """
    models_dir = root / 'SOMA' / 'models'
    lobe_dir   = Path(adapter_dir) if adapter_dir else models_dir / f'lobe-{lobe}'
    suffix     = f'-{tag}' if tag else ''
    merged_dir = models_dir / f'lobe-{lobe}{suffix}-merged'
    gguf_path  = models_dir / f'soma-{lobe}{suffix}.gguf'
    modelfile_name = f'Modelfile.{lobe}{suffix}'
    llama_cpp_dir = root / 'llama.cpp'

    if not lobe_dir.exists():
        raise FileNotFoundError(f"No trained adapter at {lobe_dir} — run finetune_gemma3.py first.")

    print(f"\n{'='*56}")
    print(f"  Exporting LOBE: {lobe.upper()}{('  [' + tag + ']') if tag else ''}")
    print(f"  Adapter: {lobe_dir}")
    print(f"{'='*56}")

    if not skip_merge:
        merge_lora(lobe_dir, base_model, merged_dir)
    else:
        print(f"  Skipping merge (--skip-merge), using: {merged_dir}")

    if not llama_cpp_dir.exists():
        get_llama_cpp_convert_script(root)

    convert_to_gguf(merged_dir, gguf_path, llama_cpp_dir)
    modelfile = write_modelfile(lobe, gguf_path, models_dir, modelfile_name=modelfile_name)

    ollama_tag = f'soma-{lobe}{suffix}' if tag else f'soma-{lobe}'
    print(f"\nDone. Register with Ollama:")
    print(f"  ollama create {ollama_tag} -f {modelfile}")
    # Machine-readable line so callers (OllamaAutoTrainer) can locate artifacts.
    print(f"__SOMA_GGUF_EXPORT__{{\"lobe\": \"{lobe}\", \"gguf\": \"{gguf_path.as_posix()}\", "
          f"\"modelfile\": \"{Path(modelfile).as_posix()}\", \"ollama_tag\": \"{ollama_tag}\"}}")
    return {'gguf': str(gguf_path), 'modelfile': str(modelfile), 'ollama_tag': ollama_tag}


def main():
    parser = argparse.ArgumentParser(description='Export SOMA lobe LoRA → GGUF for Ollama')
    parser.add_argument('--lobe', choices=LOBES, help='Export a specific lobe')
    parser.add_argument('--all', action='store_true', help='Export all trained lobes')
    parser.add_argument('--base', default=None, help='Override base model HF ID')
    parser.add_argument('--skip-merge', action='store_true',
                        help='Skip merge step (use existing merged dir)')
    parser.add_argument('--adapter-dir', default=None,
                        help='Override adapter location (e.g. SOMA/models/lobe-{lobe}-dpo for a DPO adapter)')
    parser.add_argument('--tag', default=None,
                        help='Artifact suffix so a candidate export never clobbers the canonical soma-{lobe}.gguf')
    args = parser.parse_args()

    if not args.lobe and not args.all:
        parser.print_help()
        sys.exit(1)

    root = Path(__file__).parent.parent
    lobes = LOBES if args.all else [args.lobe]

    for lobe in lobes:
        base = args.base or DEFAULT_BASE[lobe]
        export_lobe(lobe, base, root, skip_merge=args.skip_merge,
                    adapter_dir=args.adapter_dir, tag=args.tag)

    print(f"\nAll done. Start using in Ollama:")
    for lobe in lobes:
        print(f"  ollama create soma-{lobe} -f SOMA/models/Modelfile.{lobe}")


if __name__ == '__main__':
    main()
