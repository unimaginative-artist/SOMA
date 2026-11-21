/**
 * scripts/soma-vision-art-sorter.mjs
 * 
 * SOMA Autonomous Vision Classifier & Dataset Stager.
 * Inspects images on Z:\training-photos using SOMA's local vision model (qwen2.5vl:7b),
 * classifies them into ART vs PHOTO, extracts the art images into Z:\training-photos\art-style\,
 * and generates training captions sidecars (.txt) for LoRA training.
 */

import fs from 'fs';
import path from 'path';
import sharp from 'sharp';

const SOURCE_DIR = 'Z:\\training-photos';
const ART_DIR = path.join(process.cwd(), 'data', 'art-style');
const MANIFEST_FILE = path.join(ART_DIR, 'manifest.json');
const OLLAMA_URL = 'http://127.0.0.1:11434/api/generate';
const VISION_MODEL = 'qwen2.5vl:7b';

async function main() {
    console.log('👁️ [SOMA Vision] Initializing Autonomous Art & Style Classifier...');
    
    // Ensure local destination directory exists
    fs.mkdirSync(ART_DIR, { recursive: true });

    // Step 2: Discover all candidate image files
    const imageExts = ['.jpg', '.jpeg', '.png', '.webp', '.bmp'];
    const candidates = fs.readdirSync(SOURCE_DIR)
        .filter(f => imageExts.includes(path.extname(f).toLowerCase()))
        .filter(f => !fs.statSync(path.join(SOURCE_DIR, f)).isDirectory());

    console.log(`📷 Discovered ${candidates.length} images to inspect.`);

    // Sort candidates: prioritize non-IMG names first (highest likelihood of art/render/illustration)
    candidates.sort((a, b) => {
        const isCamA = /^IMG_\d+/i.test(a);
        const isCamB = /^IMG_\d+/i.test(b);
        if (!isCamA && isCamB) return -1;
        if (isCamA && !isCamB) return 1;
        return 0;
    });

    // Load existing manifest if resuming
    let manifest = [];
    if (fs.existsSync(MANIFEST_FILE)) {
        try {
            manifest = JSON.parse(fs.readFileSync(MANIFEST_FILE, 'utf8'));
        } catch {}
    }
    const processedFiles = new Set(manifest.map(m => m.filename));

    let artCount = manifest.length;
    let photoCount = 0;
    let totalProcessed = 0;

    console.log(`🚀 Starting vision inspection loop with ${VISION_MODEL} on RTX 5070...`);
    console.log(`🎯 Target: Classify and stage artwork into ${ART_DIR}\n`);

    for (let i = 0; i < candidates.length; i++) {
        const file = candidates[i];
        if (processedFiles.has(file)) continue;

        const filePath = path.join(SOURCE_DIR, file);

        try {
            // Resize with sharp to 512px thumbnail buffer for sub-second inference
            const thumbBuffer = await sharp(filePath)
                .resize(512, 512, { fit: 'inside' })
                .jpeg({ quality: 80 })
                .toBuffer();

            const base64Image = thumbBuffer.toString('base64');

            // Pass to SOMA's local vision model
            const classificationPrompt = 
                'Is this image ART (drawing, digital art, illustration, painting, 3D render, cartoon, anime, graphic design, emblem) ' +
                'or PHOTO (real-life camera photo of a person, pet, real world object, or landscape)? ' +
                'Reply strictly with either ART or PHOTO, followed by a brief 1-sentence description.';

            const response = await fetch(OLLAMA_URL, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    model: VISION_MODEL,
                    prompt: classificationPrompt,
                    images: [base64Image],
                    stream: false,
                    options: { temperature: 0.1, num_predict: 80 }
                })
            }).then(r => r.json());

            const text = String(response.response || '').trim();
            const isArt = /^ART\b/i.test(text) || /\b(?:is ART|type: ART|classification: ART)\b/i.test(text);

            totalProcessed++;

            if (isArt) {
                artCount++;
                const desc = text.replace(/^(?:ART|PHOTO)[,:\-\s]*/i, '').trim();
                console.log(`🎨 [ART #${artCount}] ${file}: ${desc}`);

                // Copy original image into art-style folder
                const destPath = path.join(ART_DIR, file);
                fs.copyFileSync(filePath, destPath);

                // Generate LoRA training caption sidecar (.txt)
                const captionPrompt = 
                    'Describe the visual style, mediums, colors, line work, lighting, and artistic techniques in this image. ' +
                    'Format as a clean comma-separated tag list for LoRA training (e.g. digital art, vibrant colors, cell shading, fantasy illustration, intricate linework).';

                let caption = 'digital art, illustration, custom art style';
                try {
                    const captionRes = await fetch(OLLAMA_URL, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            model: VISION_MODEL,
                            prompt: captionPrompt,
                            images: [base64Image],
                            stream: false,
                            options: { temperature: 0.2, num_predict: 100 }
                        })
                    }).then(r => r.json());

                    if (captionRes?.response) {
                        caption = captionRes.response.trim().replace(/^Tags?:?\s*/i, '');
                    }
                } catch {}

                const captionFile = path.join(ART_DIR, `${path.parse(file).name}.txt`);
                fs.writeFileSync(captionFile, caption, 'utf8');

                manifest.push({
                    filename: file,
                    description: desc,
                    caption,
                    classifiedAt: new Date().toISOString()
                });

                fs.writeFileSync(MANIFEST_FILE, JSON.stringify(manifest, null, 2), 'utf8');
            } else {
                photoCount++;
                if (totalProcessed % 10 === 0) {
                    process.stdout.write(`\r⏳ Progress: ${totalProcessed}/${candidates.length} | 🎨 Art: ${artCount} | 📷 Photos: ${photoCount}`);
                }
            }

            // Cap early if we've collected enough for a focused training set (e.g. 50 art pieces)
            if (artCount >= 60) {
                console.log(`\n\n🎉 Reached 60 curated art pieces! Sweet spot for LoRA training reached.`);
                break;
            }

        } catch (err) {
            // Skip corrupted or unreadable images gracefully
        }
    }

    console.log(`\n\n🏁 Vision Sorting Complete!`);
    console.log(`📊 Summary:`);
    console.log(`   - Total Processed: ${totalProcessed}`);
    console.log(`   - 🎨 Curated Art Pieces: ${artCount} (saved in ${ART_DIR})`);
    console.log(`   - 📷 Photos: ${photoCount}`);
    console.log(`   - 📝 Captions generated for all art pieces ready for training.`);
}

main().catch(err => {
    console.error('Fatal error in vision sorter:', err);
    process.exit(1);
});
