/**
 * scripts/soma-autonomous-curator.mjs
 * 
 * SOMA Autonomous 5-Day Photo Curator.
 * Slowly and safely categorizes the remaining 1,000+ images from Z:\training-photos
 * into organized datasets:
 *   - data/curated/dogs/
 *   - data/curated/people/
 *   - data/curated/landscapes/
 *   - data/curated/art/
 * 
 * Throttled to 1 image every 5 seconds to keep the RTX 5070 cool (35-40C)
 * and leave plenty of VRAM/compute free for SOMA's other background loops.
 */

import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const SOURCE_DIR = 'Z:\\training-photos';
const CURATED_BASE = path.join(process.cwd(), 'data', 'curated');
const MANIFEST_FILE = path.join(CURATED_BASE, 'curation_manifest.json');
const OLLAMA_URL = 'http://127.0.0.1:11434/api/generate';
const VISION_MODEL = 'qwen2.5vl:7b';
const SLEEP_MS = 5000; // 5-second rest between images

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

async function main() {
    console.log('🛰️ [SOMA Curator] Starting 5-Day Autonomous Background Photo Curator...');

    if (!fs.existsSync(SOURCE_DIR)) {
        console.error(`[SOMA Curator] Source directory ${SOURCE_DIR} not found. Ensure Z: NAS drive is mounted.`);
        process.exit(1);
    }

    const categories = ['dogs', 'people', 'landscapes', 'art', 'misc'];
    for (const cat of categories) {
        fs.mkdirSync(path.join(CURATED_BASE, cat), { recursive: true });
    }

    let manifest = {};
    if (fs.existsSync(MANIFEST_FILE)) {
        try {
            manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
        } catch {}
    }

    // Also include art-style manifest so we don't re-classify art
    const artManifestFile = path.join(process.cwd(), 'data', 'art-style', 'manifest.json');
    if (fs.existsSync(artManifestFile)) {
        try {
            const artList = JSON.parse(fs.readFileSync(artManifestFile, 'utf8'));
            for (const item of artList) {
                manifest[item.filename] = { category: 'art', description: item.description };
            }
        } catch {}
    }

    const imageExts = ['.jpg', '.jpeg', '.png', '.webp'];
    const candidates = fs.readdirSync(SOURCE_DIR)
        .filter(f => imageExts.includes(path.extname(f).toLowerCase()))
        .filter(f => !manifest[f]);

    console.log(`📷 Found ${candidates.length} unclassified photos on NAS waiting for curation.`);

    let count = 0;
    for (const file of candidates) {
        const filePath = path.join(SOURCE_DIR, file);

        try {
            // Resize with sharp to 512px for sub-second, low-memory inference
            const thumbBuffer = await sharp(filePath)
                .resize(512, 512, { fit: 'inside' })
                .jpeg({ quality: 75 })
                .toBuffer();

            const prompt = 
                'Categorize the primary subject of this image into EXACTLY ONE of these categories: ' +
                'DOG (dog, puppy, canine, pet dog), ' +
                'PEOPLE (person, portrait, selfie, face, group of people), ' +
                'LANDSCAPE (nature, mountains, trees, sky, cityscape, beach, outdoors), ' +
                'ART (drawing, illustration, 3D render, cartoon, digital art), ' +
                'or MISC (food, receipts, screenshot, object, vehicle). ' +
                'Reply with: CATEGORY: <category> | DESCRIPTION: <1-sentence description>';

            const response = await fetch(OLLAMA_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: VISION_MODEL,
                    prompt,
                    images: [thumbBuffer.toString('base64')],
                    stream: false,
                    options: { temperature: 0.1, num_predict: 60 }
                })
            }).then(r => r.json());

            const text = String(response.response || '').trim();
            let cat = 'misc';
            if (/\b(?:DOG|PUPPY|CANINE)\b/i.test(text)) cat = 'dogs';
            else if (/\b(?:PEOPLE|PERSON|PORTRAIT|SELFIE)\b/i.test(text)) cat = 'people';
            else if (/\b(?:LANDSCAPE|NATURE|OUTDOORS)\b/i.test(text)) cat = 'landscapes';
            else if (/\b(?:ART|ILLUSTRATION|DRAWING|RENDER)\b/i.test(text)) cat = 'art';

            // Copy to curated folder
            const destPath = path.join(CURATED_BASE, cat, file);
            fs.copyFileSync(filePath, destPath);

            // Save sidecar description
            const desc = text.replace(/CATEGORY:\s*\w+\s*\|?\s*/i, '').replace(/DESCRIPTION:\s*/i, '').trim();
            const txtPath = path.join(CURATED_BASE, cat, `${path.parse(file).name}.txt`);
            fs.writeFileSync(txtPath, desc, 'utf8');

            manifest[file] = {
                category: cat,
                description: desc,
                curatedAt: new Date().toISOString()
            };

            count++;
            if (count % 5 === 0) {
                fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2), 'utf8');
                console.log(`[SOMA Curator] Progress: ${count}/${candidates.length} | Last: [${cat.toUpperCase()}] ${file}`);
            }

            await sleep(SLEEP_MS);

        } catch (err) {
            // Wait extra if error (e.g. temporary network hiccup)
            await sleep(10000);
        }
    }

    fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2), 'utf8');
    console.log(`🏁 [SOMA Curator] All ${count} photos curated into organized datasets!`);
}

main().catch(console.error);
