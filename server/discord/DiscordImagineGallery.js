import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';
import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle } from 'discord.js';
import imageEngine from '../social/SomaImageGenerationEngine.js';
import { inspectGeneratedImage, persistImageReceipt, verifyDiscordImageDelivery } from './DiscordImageArtifact.js';

const PREFIX = 'soma-imagine';
const MAX_PENDING = 2;

export function imagineButtons(id) {
    return ['u', 'v'].map(action => new ActionRowBuilder().addComponents(
        ...[1, 2, 3, 4].map(index => new ButtonBuilder()
            .setCustomId(`${PREFIX}:${action}:${id}:${index}`)
            .setLabel(`${action.toUpperCase()}${index}`)
            .setStyle(action === 'u' ? ButtonStyle.Primary : ButtonStyle.Secondary))
    ));
}

async function writeJson(target, value) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value, null, 2));
    await fs.rename(temporary, target);
}

function sanitizePrompt(raw = '') {
    return String(raw || '')
        .replace(/--(?:ar|aspect|v|version|style|stylize|s|weird|w|chaos|c|seed|repeat|stop|tile|niji)\s+\S+/gi, '')
        .replace(/--no\s+[^-\n]+/gi, '')
        .replace(/--\w+/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

async function recordDpoPair(gallery, winningIndex, root = process.cwd()) {
    try {
        const prefDir = path.join(root, 'data', 'preferences');
        await fs.mkdir(prefDir, { recursive: true });
        const prefFile = path.join(prefDir, 'dpo_pairs.jsonl');
        const chosen = gallery.images?.[winningIndex];
        const rejected = (gallery.images || []).filter((_, i) => i !== winningIndex);
        if (!chosen) return;
        const entry = {
            id: crypto.randomUUID(),
            timestamp: new Date().toISOString(),
            prompt: gallery.prompt,
            galleryId: gallery.id,
            ownerId: gallery.ownerId,
            chosenIndex: winningIndex + 1,
            chosen: {
                seed: chosen.seed,
                path: chosen.artifact?.path,
                provider: chosen.provider
            },
            rejected: rejected.map(r => ({
                seed: r.seed,
                path: r.artifact?.path,
                provider: r.provider
            }))
        };
        await fs.appendFile(prefFile, JSON.stringify(entry) + '\n', 'utf8');

        // Automatically preserve the winning image & prompt sidecar in a curated training dataset
        const favoritesDir = path.join(root, 'data', 'curated', 'user-favorites');
        await fs.mkdir(favoritesDir, { recursive: true });
        if (chosen.artifact?.path && (await fs.stat(chosen.artifact.path).catch(() => null))) {
            const baseName = `fav-${gallery.id.slice(0, 8)}-${chosen.seed}`;
            const ext = path.extname(chosen.artifact.path) || '.png';
            await fs.copyFile(chosen.artifact.path, path.join(favoritesDir, `${baseName}${ext}`));
            await fs.writeFile(path.join(favoritesDir, `${baseName}.txt`), gallery.prompt, 'utf8');
        }
    } catch (e) {
        console.warn('[DiscordImagineGallery] Could not record DPO preference pair:', e.message);
    }
}

export class DiscordImagineGallery {
    constructor({ root = process.cwd(), engine = imageEngine } = {}) {
        this.root = root;
        this.engine = engine;
        this.directory = path.join(root, 'data', 'discord', 'imagine-galleries');
        this.pending = 0;
        this.tail = Promise.resolve();
    }

    _path(id) { return path.join(this.directory, `${id}.json`); }

    enqueue(work) {
        if (this.pending >= MAX_PENDING) throw new Error('Image queue is full. Try again after the current gallery finishes.');
        this.pending++;
        const run = this.tail.then(work);
        this.tail = run.catch(() => {}).finally(() => { this.pending--; });
        return run;
    }

    async _render(prompt, seed, size) {
        const renderPrompt = sanitizePrompt(prompt) || prompt;
        const result = await this.engine.generate({
            prompt: renderPrompt, seed, width: size, height: size, purpose: 'discord', provider: 'auto',
            requireRealRenderer: true, creativeCouncil: true, maxCreativeRetries: 0,
            requestTimeoutMs: 600000,
            title: `discord-imagine-${seed}`
        });
        if (!result || result.provider === 'fallback-soma-card') throw new Error('Real image renderer is unavailable.');
        if (result.creativeCouncil?.approved === false || result.creativeCouncil?.subjectPresent === false) {
            console.warn(`[DiscordImagineGallery] Creative council advisory for seed ${seed}: subjectPresent=${result.creativeCouncil?.subjectPresent}, approved=${result.creativeCouncil?.approved}`);
        }
        return { seed, provider: result.provider, artifact: await inspectGeneratedImage(result.image?.path), creativeCouncil: result.creativeCouncil };
    }

    async _grid(id, images) {
        const tile = 512;
        const composites = [];
        for (let i = 0; i < images.length; i++) {
            const left = (i % 2) * tile;
            const top = Math.floor(i / 2) * tile;
            composites.push({ input: await sharp(images[i].artifact.path).resize(tile, tile, { fit: 'cover' }).toBuffer(), left, top });
        }
        const labels = `<svg width="1024" height="1024" xmlns="http://www.w3.org/2000/svg">${images.map((_, i) => {
            const x = (i % 2) * tile + 18;
            const y = Math.floor(i / 2) * tile + 18;
            return `<rect x="${x}" y="${y}" width="52" height="52" rx="8" fill="#111" fill-opacity="0.8"/><text x="${x + 26}" y="${y + 37}" text-anchor="middle" font-family="sans-serif" font-size="35" font-weight="bold" fill="white">${i + 1}</text>`;
        }).join('')}</svg>`;
        composites.push({ input: Buffer.from(labels), left: 0, top: 0 });
        const target = path.join(this.directory, `${id}-grid.jpg`);
        await fs.mkdir(this.directory, { recursive: true });
        await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#111111' } })
            .composite(composites).jpeg({ quality: 85 }).toFile(target);
        return inspectGeneratedImage(target);
    }

    async create({ prompt, userId, channelId, send, onProgress,
        parentId = null, selectedIndex = null, requestId = crypto.randomUUID() }) {
        const cleanPrompt = String(prompt || '').trim();
        if (cleanPrompt.length < 4 || cleanPrompt.length > 1000) throw new Error('Prompt must be 4–1000 characters.');
        if (!userId || !channelId || typeof send !== 'function') throw new Error('Discord channel or requester is unavailable.');
        const id = crypto.randomUUID();
        try {
            const images = [];
            const firstSeed = crypto.randomInt(1, 2 ** 31 - 4);
            for (let i = 0; i < 4; i++) {
                images.push(await this._render(cleanPrompt, firstSeed + i, 768));
                if (typeof onProgress === 'function') {
                    try { await onProgress(i + 1); } catch {}
                }
            }
            const grid = await this._grid(id, images);
            const sent = await send({
                content: `🎨 **SOMA Imagine** · ${cleanPrompt.slice(0, 300)}\nU1–U4: larger re-render of that seed. V1–V4: four fresh seeds from the same prompt (not image-conditioned).`,
                files: [new AttachmentBuilder(grid.path, { name: grid.name })],
                components: imagineButtons(id),
                allowedMentions: { parse: [] }
            });
            const delivery = verifyDiscordImageDelivery(sent, grid);
            const gallery = { id, requestId, status: 'delivered', prompt: cleanPrompt, ownerId: String(userId),
                channelId: String(channelId), messageId: String(sent.id), parentId, selectedIndex,
                images, grid, delivery, createdAt: new Date().toISOString() };
            await writeJson(this._path(id), gallery);
            const receiptPath = await persistImageReceipt({ requestId: `imagine-${id}`, status: 'delivered',
                galleryId: id, prompt: cleanPrompt, ownerId: String(userId), parentId, selectedIndex,
                images, grid, delivery }, this.root);
            return { gallery, receiptPath };
        } catch (error) {
            await persistImageReceipt({ requestId: `imagine-${id}`, status: 'failed',
                prompt: cleanPrompt, ownerId: String(userId), parentId, selectedIndex, error: error.message }, this.root);
            throw error;
        }
    }

    async handleButton({ customId, userId, channelId, messageId, send, onProgress,
        requestId = crypto.randomUUID() }) {
        const match = /^soma-imagine:(u|v):([a-f0-9-]{36}):([1-4])$/.exec(customId || '');
        if (!match) return { handled: false };
        const [, action, id, indexText] = match;
        const gallery = await fs.readFile(this._path(id), 'utf8').then(JSON.parse).catch(() => null);
        if (!gallery || gallery.status !== 'delivered' || gallery.ownerId !== String(userId)
            || gallery.channelId !== String(channelId) || gallery.messageId !== String(messageId)) {
            return { handled: true, accepted: false, reason: 'This gallery is unavailable or belongs to another requester.' };
        }
        const index = Number(indexText) - 1;
        const selected = gallery.images[index];
        const original = await inspectGeneratedImage(selected?.artifact?.path).catch(() => null);
        if (!original || original.sha256 !== selected.artifact.sha256) {
            return { handled: true, accepted: false, reason: 'The selected image has changed or is missing.' };
        }
        return this.enqueue(async () => {
            if (action === 'v') {
                const result = await this.create({ prompt: gallery.prompt, userId, channelId, send,
                    parentId: id, selectedIndex: index + 1, requestId, onProgress });
                return { handled: true, accepted: true, action, ...result };
            }
            try {
                // Record user preference for DPO / RLHF training
                await recordDpoPair(gallery, index, this.root);
                let artifact;
                let content;
                try {
                    const rerender = await this._render(gallery.prompt, selected.seed, 1024);
                    artifact = rerender.artifact;
                    content = `🎨 Larger re-render of #${index + 1} · seed ${selected.seed}. Composition may change at 1024px; this is not AI upscaling.`;
                } catch (renderError) {
                    console.warn(`[DiscordImagineGallery] 1024 re-render failed (${renderError.message}), falling back to direct upscale of seed ${selected.seed}`);
                    const upscaleDir = path.join(this.directory, 'upscales');
                    await fs.mkdir(upscaleDir, { recursive: true });
                    const upscaledPath = path.join(upscaleDir, `upscale-${id}-${index + 1}.png`);
                    await sharp(selected.artifact.path)
                        .resize(1536, 1536, { kernel: sharp.kernel.lanczos3 })
                        .png({ compressionLevel: 6 })
                        .toFile(upscaledPath);
                    artifact = await inspectGeneratedImage(upscaledPath);
                    content = `✨ **Upscaled #${index + 1}** (1536×1536) · seed \`${selected.seed}\`\n*Prompt:* ${gallery.prompt}`;
                }
                const sent = await send({
                    content,
                    files: [new AttachmentBuilder(artifact.path, { name: artifact.name })],
                    allowedMentions: { parse: [] }
                });
                const delivery = verifyDiscordImageDelivery(sent, artifact);
                const receiptPath = await persistImageReceipt({ requestId: `imagine-u-${requestId}`, status: 'delivered',
                    action: 'larger_rerender', parentId: id, selectedIndex: index + 1,
                    seed: selected.seed, artifact, delivery }, this.root);
                return { handled: true, accepted: true, action, receiptPath, delivery };
            } catch (error) {
                await persistImageReceipt({ requestId: `imagine-u-${requestId}`, status: 'failed',
                    action: 'larger_rerender', parentId: id, selectedIndex: index + 1, error: error.message }, this.root);
                throw error;
            }
        });
    }
}
