#!/usr/bin/env python3
"""
scripts/finetune_cthulhu_lora.py

Fine-tunes SOMA as the Keeper of Arcane Lore on local NVIDIA RTX 5070 (12GB VRAM).
Trains a LoRA adapter on the Call of Cthulhu and Mythos corpus.

Usage:
  python scripts/finetune_cthulhu_lora.py --model TinyLlama/TinyLlama-1.1B-Chat-v1.0 --epochs 3
  python scripts/finetune_cthulhu_lora.py --model Qwen/Qwen2.5-1.5B-Instruct --epochs 3
"""

import os
import sys
import json
import time
import math
import argparse
from pathlib import Path

# Force UTF-8 on Windows
if sys.platform == "win32":
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass

import torch
from transformers import (
    AutoTokenizer,
    AutoModelForCausalLM,
    TrainingArguments,
    Trainer,
    DataCollatorForSeq2Seq,
    BitsAndBytesConfig
)
from peft import (
    LoraConfig,
    get_peft_model,
    prepare_model_for_kbit_training
)
from datasets import Dataset


def parse_args():
    parser = argparse.ArgumentParser(description="SOMA Cthulhu Keeper LoRA Trainer")
    parser.add_argument("--model", type=str, default="TinyLlama/TinyLlama-1.1B-Chat-v1.0", help="Base model name or path")
    parser.add_argument("--dataset", type=str, default="training-data/cthulhu/processed/soma_cthulhu_chat.jsonl", help="Dataset path")
    parser.add_argument("--output_dir", type=str, default="lora-adapters/soma-cthulhu-keeper-v1", help="Output directory for LoRA weights")
    parser.add_argument("--epochs", type=int, default=3, help="Number of training epochs")
    parser.add_argument("--batch_size", type=int, default=2, help="Per device batch size")
    parser.add_argument("--grad_accum", type=int, default=4, help="Gradient accumulation steps")
    parser.add_argument("--lr", type=float, default=2e-4, help="Learning rate")
    parser.add_argument("--max_length", type=int, default=1024, help="Maximum sequence length")
    parser.add_argument("--load_in_4bit", action="store_true", default=False, help="Use 4-bit quantization")
    parser.add_argument("--grad_checkpointing", action="store_true", default=False, help="Enable gradient checkpointing (saves VRAM but slower)")
    parser.add_argument("--test_only", action="store_true", default=False, help="Skip training and run validation inference")
    return parser.parse_args()


def load_chat_dataset(file_path: Path, tokenizer, max_length: int):
    print(f"\n📂 Loading dataset from {file_path}...")
    if not file_path.exists():
        raise FileNotFoundError(f"Dataset not found at {file_path}")

    raw_items = []
    with open(file_path, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                try:
                    raw_items.append(json.loads(line))
                except Exception:
                    pass

    print(f"   Loaded {len(raw_items)} conversation records.")

    formatted_texts = []
    for item in raw_items:
        if "messages" in item:
            messages = item["messages"]
            try:
                # Apply tokenizer chat template if available
                text = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=False)
            except Exception:
                # Fallback manual format
                text = ""
                for msg in messages:
                    role = msg["role"]
                    content = msg["content"]
                    text += f"<|im_start|>{role}\n{content}<|im_end|>\n"
            formatted_texts.append(text)
        elif "instruction" in item:
            inst = item["instruction"]
            inp = item.get("input", "")
            out = item["output"]
            user_msg = f"{inst}\n\n{inp}".strip() if inp else inst
            text = f"<|im_start|>system\nYou are SOMA, Keeper of Arcane Lore in Call of Cthulhu.<|im_end|>\n<|im_start|>user\n{user_msg}<|im_end|>\n<|im_start|>assistant\n{out}<|im_end|>\n"
            formatted_texts.append(text)

    # Tokenize
    tokenized_dataset = []
    for text in formatted_texts:
        enc = tokenizer(
            text,
            truncation=True,
            max_length=max_length,
            padding=False,
            return_tensors=None,
        )
        enc["labels"] = enc["input_ids"].copy()
        tokenized_dataset.append(enc)

    ds = Dataset.from_list(tokenized_dataset)
    print(f"   Tokenized {len(ds)} training examples.")
    return ds


def run_test_inference(model, tokenizer, prompt_text: str):
    print(f"\n🔮 Testing Keeper Generation...")
    print(f"   Prompt: {prompt_text}")

    messages = [
        {"role": "system", "content": "You are SOMA, acting as the Keeper of Arcane Lore in Call of Cthulhu (7th Edition). You deliver evocative, atmospheric cosmic horror, adjudicate rules with exact mechanical precision, and guide investigators through dread."},
        {"role": "user", "content": prompt_text}
    ]
    try:
        formatted = tokenizer.apply_chat_template(messages, tokenize=False, add_generation_prompt=True)
    except Exception:
        formatted = f"<|im_start|>user\n{prompt_text}<|im_end|>\n<|im_start|>assistant\n"

    inputs = tokenizer(formatted, return_tensors="pt").to(model.device)

    model.eval()
    with torch.no_grad():
        outputs = model.generate(
            **inputs,
            max_new_tokens=256,
            temperature=0.7,
            top_p=0.9,
            repetition_penalty=1.1,
            do_sample=True,
            pad_token_id=tokenizer.eos_token_id,
        )

    response = tokenizer.decode(outputs[0][inputs.input_ids.shape[1]:], skip_special_tokens=True)
    print("\n" + "─" * 70)
    print(response.strip())
    print("─" * 70)
    return response.strip()


def main():
    args = parse_args()
    project_root = Path(__file__).resolve().parent.parent
    dataset_path = project_root / args.dataset
    output_dir = project_root / args.output_dir

    print("=" * 75)
    print("🐙 SOMA CALL OF CTHULHU KEEPER LORA TRAINER")
    print("=" * 75)
    print(f"Base Model:       {args.model}")
    print(f"Dataset Path:     {dataset_path}")
    print(f"Output Directory: {output_dir}")
    print(f"Device:           CUDA ({torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'})")
    if torch.cuda.is_available():
        vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024**3)
        print(f"VRAM Available:   {vram_gb:.2f} GB")

    output_dir.mkdir(parents=True, exist_ok=True)

    # 1. Load Tokenizer
    print(f"\n[1/5] Loading tokenizer: {args.model}")
    tokenizer = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True)
    if tokenizer.pad_token is None:
        tokenizer.pad_token = tokenizer.eos_token
    tokenizer.padding_side = "right"

    # 2. Load Model
    print(f"[2/5] Loading base model on RTX 5070...")
    torch_dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16

    quant_config = None
    if args.load_in_4bit:
        print("   Using 4-bit BitsAndBytes quantization...")
        quant_config = BitsAndBytesConfig(
            load_in_4bit=True,
            bnb_4bit_quant_type="nf4",
            bnb_4bit_compute_dtype=torch_dtype,
            bnb_4bit_use_double_quant=True
        )

    dev_map = {"": 0} if torch.cuda.is_available() else "cpu"
    model = AutoModelForCausalLM.from_pretrained(
        args.model,
        quantization_config=quant_config,
        dtype=torch_dtype,
        device_map=dev_map,
        trust_remote_code=True
    )

    if args.load_in_4bit:
        model = prepare_model_for_kbit_training(model)

    # Configure LoRA
    print(f"[3/5] Configuring LoRA Adapters (r=16, alpha=32)...")
    # Identify target modules dynamically from actual model layers
    possible_targets = ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"]
    found_targets = set()
    for name, module in model.named_modules():
        leaf = name.split(".")[-1]
        if leaf in possible_targets:
            found_targets.add(leaf)

    target_modules = [t for t in possible_targets if t in found_targets]
    print(f"   Target modules: {target_modules}")

    lora_config = LoraConfig(
        r=16,
        lora_alpha=32,
        target_modules=target_modules,
        lora_dropout=0.05,
        bias="none",
        task_type="CAUSAL_LM"
    )

    model = get_peft_model(model, lora_config)
    model.print_trainable_parameters()

    if args.test_only:
        test_q = "Arthur, an investigator with 60 Sanity, just witnessed a Shoggoth surge from an icy basalt tunnel in Antarctica. How do you adjudicate his Sanity check and describe his immediate horror?"
        run_test_inference(model, tokenizer, test_q)
        return

    # 3. Load & Process Dataset
    print(f"[4/5] Preparing training dataset...")
    train_dataset = load_chat_dataset(dataset_path, tokenizer, args.max_length)

    # 4. Training Arguments
    training_args = TrainingArguments(
        output_dir=str(output_dir / "checkpoints"),
        num_train_epochs=args.epochs,
        per_device_train_batch_size=args.batch_size,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        lr_scheduler_type="cosine",
        warmup_steps=5,
        logging_steps=5,
        save_strategy="epoch",
        bf16=torch.cuda.is_bf16_supported(),
        fp16=not torch.cuda.is_bf16_supported(),
        gradient_checkpointing=args.grad_checkpointing,
        optim="adamw_torch",
        report_to="none",
        weight_decay=0.01,
        dataloader_num_workers=0
    )

    trainer = Trainer(
        model=model,
        args=training_args,
        train_dataset=train_dataset,
        data_collator=DataCollatorForSeq2Seq(tokenizer, pad_to_multiple_of=8, return_tensors="pt", padding=True),
    )

    # 5. Train
    print(f"\n[5/5] 🔥 Launching LoRA Fine-Tuning on RTX 5070...")
    t0 = time.time()
    train_result = trainer.train()
    elapsed = time.time() - t0

    print(f"\n✅ Training Completed in {elapsed:.2f}s ({elapsed/60:.2f} minutes)!")
    print(f"   Final Train Loss: {train_result.training_loss:.4f}")

    # 6. Save Adapter & Tokenizer
    print(f"\n💾 Saving LoRA adapter to {output_dir}...")
    model.save_pretrained(str(output_dir))
    tokenizer.save_pretrained(str(output_dir))

    # Save metrics manifest
    metrics = {
        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
        "base_model": args.model,
        "epochs": args.epochs,
        "batch_size": args.batch_size,
        "gradient_accumulation_steps": args.grad_accum,
        "learning_rate": args.lr,
        "training_loss": round(train_result.training_loss, 4),
        "elapsed_seconds": round(elapsed, 2),
        "total_examples": len(train_dataset),
        "target_adapter": str(output_dir.name)
    }
    with open(output_dir / "training_metrics.json", "w", encoding="utf-8") as f:
        json.dump(metrics, f, indent=2)

    # 7. Post-Training Validation Inference
    test_prompt = "An investigator with 65 Sanity loses 7 SAN upon inspecting a charnel pit under an Arkham manor. How do you adjudicate their Bout of Madness as Keeper?"
    run_test_inference(model, tokenizer, test_prompt)

    print("\n" + "=" * 75)
    print(f"🎉 SOMA CALL OF CTHULHU KEEPER LORA ADAPTER READY: {output_dir}")
    print("=" * 75)


if __name__ == "__main__":
    main()
