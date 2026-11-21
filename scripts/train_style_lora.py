"""
scripts/train_style_lora.py

Trains a Style LoRA adapter on SOMA's local NVIDIA RTX 5070 using PyTorch, Diffusers, and PEFT.
Pulls curated dataset from data/art-style/ (60 images + sidecar .txt captions),
trains cross-attention LoRA layers, saves weights to models/loras/barry_art_style/,
and sends an automated Discord completion DM to Owner via Discord REST.
"""

import os
import sys
import json
import time
import math
import argparse
from pathlib import Path
from PIL import Image

import torch
import torch.nn.functional as F
from torch.utils.data import Dataset, DataLoader
from torchvision import transforms

from diffusers import AutoencoderKL, DDPMScheduler, UNet2DConditionModel
from transformers import CLIPTextModel, CLIPTokenizer
from peft import LoraConfig, get_peft_model

if sys.platform == "win32":
    import io
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8", errors="replace")
    sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding="utf-8", errors="replace")



def send_discord_dm(message: str):
    """Notify Owner directly on Discord when training finishes or fails."""
    try:
        import urllib.request
        creds_path = Path(".soma/discord_creds.json")
        if not creds_path.exists():
            print("[Discord] No credentials found in .soma/discord_creds.json")
            return

        with open(creds_path, "r", encoding="utf-8") as f:
            creds = json.load(f)

        token = creds.get("token")
        master_id = creds.get("masterId")
        if not token or not master_id:
            print("[Discord] Missing token or masterId in creds")
            return

        headers = {
            "Authorization": f"Bot {token}",
            "Content-Type": "application/json",
            "User-Agent": "SOMA-LoRA-Trainer/1.0"
        }

        # Step 1: Open or get DM channel
        req_dm = urllib.request.Request(
            "https://discord.com/api/v10/users/@me/channels",
            data=json.dumps({"recipient_id": str(master_id)}).encode("utf-8"),
            headers=headers,
            method="POST"
        )
        with urllib.request.urlopen(req_dm, timeout=10) as resp:
            dm_channel = json.loads(resp.read().decode("utf-8"))
            channel_id = dm_channel.get("id")

        if not channel_id:
            print("[Discord] Could not resolve DM channel ID")
            return

        # Step 2: Post message to DM channel
        req_msg = urllib.request.Request(
            f"https://discord.com/api/v10/channels/{channel_id}/messages",
            data=json.dumps({"content": message}).encode("utf-8"),
            headers=headers,
            method="POST"
        )
        with urllib.request.urlopen(req_msg, timeout=10) as resp:
            print(f"[Discord] Direct message delivered successfully! Status: {resp.status}")

    except Exception as e:
        print(f"[Discord] Failed to send notification: {e}")


class StyleDataset(Dataset):
    def __init__(self, data_dir: str, tokenizer, size: int = 512):
        self.data_dir = Path(data_dir)
        self.tokenizer = tokenizer
        self.size = size

        extensions = {".jpg", ".jpeg", ".png", ".webp"}
        self.image_paths = [
            p for p in self.data_dir.iterdir()
            if p.is_file() and p.suffix.lower() in extensions
        ]

        # Filter to pairs that have matching .txt
        self.pairs = []
        for img_path in self.image_paths:
            caption_path = img_path.with_suffix(".txt")
            if caption_path.exists():
                caption = caption_path.read_text(encoding="utf-8").strip()
            else:
                caption = "custom art style, digital illustration"
            self.pairs.append((img_path, caption))

        print(f"[Dataset] Loaded {len(self.pairs)} image-caption pairs from {self.data_dir}")

        self.transform = transforms.Compose([
            transforms.Resize(size, interpolation=transforms.InterpolationMode.BILINEAR),
            transforms.CenterCrop(size),
            transforms.ToTensor(),
            transforms.Normalize([0.5], [0.5]),
        ])

    def __len__(self):
        return len(self.pairs)

    def __getitem__(self, idx):
        img_path, caption = self.pairs[idx]
        try:
            image = Image.open(img_path).convert("RGB")
            pixel_values = self.transform(image)
        except Exception:
            # Fallback black image if corrupt
            pixel_values = torch.zeros((3, self.size, self.size))

        input_ids = self.tokenizer(
            caption,
            max_length=self.tokenizer.model_max_length,
            padding="max_length",
            truncation=True,
            return_tensors="pt"
        ).input_ids[0]

        return {"pixel_values": pixel_values, "input_ids": input_ids}


def main():
    parser = argparse.ArgumentParser(description="SOMA Style LoRA Trainer")
    parser.add_argument("--base_model", type=str, default="runwayml/stable-diffusion-v1-5")
    parser.add_argument("--data_dir", type=str, default="data/art-style")
    parser.add_argument("--output_dir", type=str, default="models/loras/barry_art_style")
    parser.add_argument("--resolution", type=int, default=512)
    parser.add_argument("--batch_size", type=int, default=1)
    parser.add_argument("--gradient_accumulation_steps", type=int, default=4)
    parser.add_argument("--learning_rate", type=float, default=1e-4)
    parser.add_argument("--max_train_steps", type=int, default=800)
    parser.add_argument("--lora_rank", type=int, default=16)
    parser.add_argument("--lora_alpha", type=int, default=32)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"🚀 [SOMA Trainer] Target Device: {device} ({torch.cuda.get_device_name(0)})")
    torch.manual_seed(args.seed)

    output_path = Path(args.output_dir)
    output_path.mkdir(parents=True, exist_ok=True)

    # 1. Load Tokenizer, Noise Scheduler, Text Encoder, VAE, and UNet
    print(f"📦 [SOMA Trainer] Loading base model: {args.base_model}...")
    tokenizer = CLIPTokenizer.from_pretrained(args.base_model, subfolder="tokenizer")
    noise_scheduler = DDPMScheduler.from_pretrained(args.base_model, subfolder="scheduler")
    text_encoder = CLIPTextModel.from_pretrained(args.base_model, subfolder="text_encoder").to(device, dtype=torch.float16)
    vae = AutoencoderKL.from_pretrained(args.base_model, subfolder="vae").to(device, dtype=torch.float16)
    unet = UNet2DConditionModel.from_pretrained(args.base_model, subfolder="unet").to(device, dtype=torch.float16)

    # Freeze base components
    vae.requires_grad_(False)
    text_encoder.requires_grad_(False)
    unet.requires_grad_(False)

    # Enable VAE tiling/slicing for VRAM efficiency
    vae.enable_slicing()

    # 2. Inject LoRA into UNet Attention Layers
    print(f"💉 [SOMA Trainer] Attaching LoRA (rank={args.lora_rank}, alpha={args.lora_alpha})...")
    lora_config = LoraConfig(
        r=args.lora_rank,
        lora_alpha=args.lora_alpha,
        init_lora_weights="gaussian",
        target_modules=["to_k", "to_q", "to_v", "to_out.0"],
    )
    unet = get_peft_model(unet, lora_config)
    unet.print_trainable_parameters()

    # Cast trainable LoRA parameters to fp32 or keep in fp16
    for param in unet.parameters():
        if param.requires_grad:
            param.data = param.data.to(torch.float32)

    # 3. Setup Dataset and DataLoader
    dataset = StyleDataset(args.data_dir, tokenizer, size=args.resolution)
    dataloader = DataLoader(dataset, batch_size=args.batch_size, shuffle=True, drop_last=True)

    # 4. Optimizer and Learning Rate Scheduler
    optimizer = torch.optim.AdamW(
        [p for p in unet.parameters() if p.requires_grad],
        lr=args.learning_rate,
        betas=(0.9, 0.999),
        weight_decay=1e-2,
        eps=1e-8,
    )

    print(f"🔥 [SOMA Trainer] Beginning training: {args.max_train_steps} steps (Effective batch size: {args.batch_size * args.gradient_accumulation_steps})")
    start_time = time.time()
    global_step = 0
    epoch = 0
    running_loss = 0.0

    unet.train()

    while global_step < args.max_train_steps:
        epoch += 1
        for step, batch in enumerate(dataloader):
            with torch.no_grad():
                # Encode images to latents
                pixel_values = batch["pixel_values"].to(device, dtype=torch.float16)
                latents = vae.encode(pixel_values).latent_dist.sample()
                latents = latents * vae.config.scaling_factor

                # Sample noise and timesteps
                noise = torch.randn_like(latents)
                bsz = latents.shape[0]
                timesteps = torch.randint(0, noise_scheduler.config.num_train_timesteps, (bsz,), device=device).long()

                # Add noise to latents (Forward diffusion process)
                noisy_latents = noise_scheduler.add_noise(latents, noise, timesteps)

                # Get text embeddings
                input_ids = batch["input_ids"].to(device)
                encoder_hidden_states = text_encoder(input_ids)[0]

            # Forward pass through UNet with autocast
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                model_pred = unet(noisy_latents, timesteps, encoder_hidden_states).sample

                # Predict noise residual (or v-prediction depending on scheduler)
                if noise_scheduler.config.prediction_type == "epsilon":
                    target = noise
                elif noise_scheduler.config.prediction_type == "v_prediction":
                    target = noise_scheduler.get_velocity(latents, noise, timesteps)
                else:
                    target = noise

                loss = F.mse_loss(model_pred.float(), target.float(), reduction="mean")
                loss = loss / args.gradient_accumulation_steps

            loss.backward()
            running_loss += loss.item() * args.gradient_accumulation_steps

            if (step + 1) % args.gradient_accumulation_steps == 0:
                torch.nn.utils.clip_grad_norm_([p for p in unet.parameters() if p.requires_grad], 1.0)
                optimizer.step()
                optimizer.zero_grad()
                global_step += 1

                if global_step % 20 == 0 or global_step == args.max_train_steps:
                    avg_loss = running_loss / 20.0 if global_step % 20 == 0 else running_loss / (global_step % 20 or 1)
                    elapsed = time.time() - start_time
                    speed = global_step / elapsed
                    eta_sec = (args.max_train_steps - global_step) / (speed or 1)
                    print(f"⚡ [Step {global_step}/{args.max_train_steps}] Loss: {avg_loss:.4f} | {speed:.2f} it/s | Elapsed: {int(elapsed)}s | ETA: {int(eta_sec)}s")
                    running_loss = 0.0

                if global_step >= args.max_train_steps:
                    break

    total_time = time.time() - start_time
    print(f"\n🎉 [SOMA Trainer] Training complete in {total_time:.1f}s ({total_time / 60:.1f} mins)!")

    # 5. Save the trained LoRA adapter
    print(f"💾 Saving LoRA adapter to {args.output_dir}...")
    unet.save_pretrained(args.output_dir)

    metadata = {
        "dataset_size": len(dataset),
        "steps": args.max_train_steps,
        "base_model": args.base_model,
        "rank": args.lora_rank,
        "alpha": args.lora_alpha,
        "duration_seconds": round(total_time, 2),
        "device": torch.cuda.get_device_name(0),
        "completed_at": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
    }
    with open(output_path / "training_meta.json", "w", encoding="utf-8") as f:
        json.dump(metadata, f, indent=2)

    # 6. Send Discord Notification to Owner
    discord_msg = (
        f"🎨 **SOMA LoRA Training Complete!**\n\n"
        f"• **Adapter**: `models/loras/barry_art_style/`\n"
        f"• **Dataset**: {len(dataset)} curated art pieces\n"
        f"• **Steps**: {args.max_train_steps} steps\n"
        f"• **Duration**: {int(total_time // 60)}m {int(total_time % 60)}s on RTX 5070\n"
        f"• **Trigger Tag**: `<lora:barry_art_style:0.8>` / custom art style\n\n"
        f"SOMA is armed and ready with your custom visual style DNA!"
    )
    send_discord_dm(discord_msg)


if __name__ == "__main__":
    from model_resource_lease import ModelResourceLease
    with ModelResourceLease(owner="SOMA style LoRA training", kind="training"):
        main()
