# SOMA — Your Local-First, Private AI Operating System

**Stop renting your digital life across six cloud subscriptions.**

SOMA is a local-first, privacy-respecting AI operating system and peer-to-peer publishing node that runs directly on your PC. It remembers your work across sessions, builds and publishes real web apps, co-hosts your Twitch stream out loud in OBS, and runs **100% free with local models** — or plugs into DeepSeek, OpenAI, Anthropic, Gemini, and ElevenLabs whenever you want cloud power.

- **Local-First & Anonymous by Default** — Your memory, files, notes, and credentials stay on your machine (DPAPI-encrypted on Windows). No forced cloud account, no data harvesting, no vendor lock-in.
- **Model-Agnostic Runtime** — Works with local [Ollama](https://ollama.com), auto-discovers unregistered `.gguf` model files on your drive (LM Studio, HuggingFace cache, Downloads), or routes to any major cloud LLM. When a better model drops tomorrow, SOMA plugs it straight in.
- **Guided First-Run Setup** — Walks you through personalization, optional Studio identity, Discord Bot, Twitch Co-Host, and OBS Live Voice setup in minutes.

---

## One Install Replaces Six Tools

| What You’re Juggling Today | What SOMA Gives You Locally |
| :--- | :--- |
| **ChatGPT / Claude** *(resets context, owns your chats)* | **SOMA CT** — persistent local memory, multi-brain routing, free Ollama or cloud APIs |
| **Cursor / Replit** *(paid IDE + cloud hosting)* | **Pulse IDE** — watch SOMA build real apps & publish straight to the network in 1 click |
| **Obsidian / Notion** | **Reflections** — living notes + visual knowledge graph that grows with every conversation |
| **StreamElements / AI Stream Bots** | **Twitch Co-Host + Voice-to-OBS** — speaks live on stream, blocks jailbreaks, remembers regulars |
| **Social / Groups / Messaging** | **Studio + Axis** — customizable profiles, 60s clips, live rooms, and moderated communities |
| **Cloud Web Hosting** | **Gray Matter Network (GMN)** — P2P publishing from your PC with security scanning & an ON/OFF switch |

---

## Inside the Command Bridge

SOMA’s packaged workspace brings everything together into one cohesive desktop OS — plus a floating AI assistant that can navigate any module for you on command.

- **Aperture OS** — A full-screen or pop-out desktop environment you can operate by voice or via the classic **SOMA Buddy** chat window. Includes snappable split-screen layouts (`Build`, `Social`, `Mind`), numbered UI targeting, and explicit confirmation gates for sensitive actions.
- **Pulse IDE & Gray Matter Network (GMN)** — A Warp-style AI coding workspace where SOMA writes, tests, and publishes live web apps directly to the shared P2P Gray Matter Network. Every publish passes through **GMN Node Sentinel** security scanning, and every hosted site has a 1-click **Visibility Light Switch (ON/OFF)** plus inline editing.
- **Studio & Axis** — A full creator & community stack with customizable profiles, **Signals** + 60-second **Brainrot** clips (auto-routed by duration), live streaming rooms, a real SQLite ranking engine (`SOMA-Studio-ForYou-v2`), and **Communities** with polls, events, guides, roles, banner uploads, and SOMA auto-moderation.
- **SOMA CT (Cognitive Terminal)** — Deep reasoning, tool execution, durable multi-step task cadence, and 3-tier persistent memory.
- **Reflections & Storage** — Your private knowledge workspace and local/semantic file hub.
- **Twitch Co-Host + Live Voice-to-OBS & Discord Bot** — Drop `http://127.0.0.1:3001/api/social/twitch/overlay` into OBS Studio as a Browser Source and SOMA speaks replies live on stream using a 3-tier voice pipeline (**ElevenLabs → Local GPU Siren → Windows Voice**). Includes prompt-injection defense + roasts, Helix stream context, and DPAPI-encrypted opt-in viewer memory (`!soma memory on` / `!soma forget`).
- **Local `.gguf` Model Discovery** — Automatically scans your PC for `.gguf` weights (SOMA `models/`, LM Studio, HuggingFace cache, Downloads) and registers them into Ollama in one click from **Settings → Local Models**.

---

## Screenshots

<!-- Tip: Replace or add fresh screenshots of Aperture OS, Pulse IDE + GMN, and Studio + OBS Voice Overlay in screenshots/ -->
![SOMA CT — Cognitive Terminal](screenshots/Screenshot%202026-04-14%20201628.png)
![Forecaster Engine](screenshots/Screenshot%202026-04-14%20201732.png)
![Mission Control](screenshots/Screenshot%202026-04-14%20201845.png)

---

## Quick Start

### 1. Clone and set up

```bash
git clone https://github.com/unimaginative-artist/SOMA.git
cd SOMA
node setup.mjs
```

The setup wizard will:
- Install dependencies
- Walk you through optional API keys (or local Ollama setup)
- Let you pick **persona packs** (72 specialist plugins across 9 categories)
- Let you pick **knowledge packs** to seed SOMA’s knowledge graph
- Build the Command Bridge frontend

### 2. Start SOMA

**Windows:**
```bat
start_production.bat
```

**Linux / macOS:**
```bash
chmod +x start.sh
./start.sh
```

**Manual:**
```bash
SOMA_LOAD_HEAVY=true SOMA_LOAD_TRADING=true node --max-old-space-size=4096 launcher_ULTRA.mjs
```

### 3. Open Command Bridge

```
http://localhost:3001
```

On first launch, SOMA’s guided onboarding walks you through personalization, optional Studio account creation, Discord Bot, Twitch Co-Host, and OBS Live Voice setup.

---

## Prerequisites

| Requirement | Version | Notes |
| :--- | :--- | :--- |
| **Node.js** | 18+ (20+ recommended) | Required |
| **npm** | 9+ | Included with Node.js |
| **Ollama** | Any | Optional — enables 100% free local inference |
| **RAM** | 8 GB+ | 4 GB minimum, 16 GB recommended |

---

## API Keys & Models (All Optional With Ollama)

Copy `config/api-keys.env.example` to `config/api-keys.env` (or configure in **Settings**).

| Key | What It Unlocks | Required? |
| :--- | :--- | :--- |
| `OLLAMA_BASE_URL` | 100% free local inference (no API key needed) | Optional |
| `DEEPSEEK_API_KEY` | Fast, low-cost primary cloud reasoning brain | Recommended |
| `OPENAI_API_KEY` | Cloud LLM fallback | Optional |
| `ANTHROPIC_API_KEY` | Cloud LLM fallback | Optional |
| `GEMINI_API_KEY` | Cloud LLM + multimodal fallback | Optional |
| `GROQ_API_KEY` | Ultra-fast inference fallback | Optional |
| `ELEVENLABS_API_KEY` | Custom SOMA voice in chat & OBS Twitch Overlay | Optional |
| `BRAVE_API_KEY` | Live web search (free tier available) | Optional |

**Minimum to run:** Either a local [Ollama](https://ollama.com) instance (completely free, zero keys) or one cloud API key such as `DEEPSEEK_API_KEY`.

---

## Persona & Knowledge Packs

- **72 Specialist Persona Plugins** (`agents_repo/plugins/`, 108 agents total) across Engineering, Code Quality, Architecture, DevOps/Cloud, Security & Reverse Engineering, Finance/Data, Web/SEO, Operations, and Specialized domains.
- **Domain Knowledge Packs** seed SOMA’s knowledge graph on first run (Software Engineering, Finance & Trading, Research & Analysis, DevOps & Cloud, Security, Creative & Content), and SOMA continuously expands her graph from real work.

Run `node setup.mjs` anytime to enable additional packs.

---

## Architecture Overview (For Developers)

```text
launcher_ULTRA.mjs
├── Express + WebSocket + SSE Runtime (:3001 / :7777)
│   ├── Command Bridge & Aperture OS (React + Vite)
│   ├── Studio, Axis & SOMA-Studio-ForYou-v2 (SQLite)
│   ├── Pulse IDE + GMN Site Service & GMNNodeSentinel
│   ├── LocalModelDiscoveryService (.gguf → Ollama)
│   └── Social Co-Hosts (Discord Bot + TwitchArbiter + Voice-to-OBS Overlay)
└── SomaBootstrapV2 (Pub/Sub MessageBroker)
    ├── Core Arbiters (MnemonicArbiter, KnowledgeGraph, GoalPlanner, BeliefSystem, SteveArbiter)
    └── Extended Arbiters (SOMA_LOAD_HEAVY=true — Hippocampus, MetaCortex, Curiosity, Identity, RSI)
```

All subsystems degrade gracefully — if an optional module or provider is offline, the rest of SOMA keeps running cleanly.

---

## Environment Variables

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `SOMA_LOAD_HEAVY` | `false` | Load extended cognitive arbiters |
| `SOMA_LOAD_TRADING` | `false` | Load trading & forecasting pipeline |
| `SOMA_HYBRID_SEARCH` | `false` | Enable semantic Storage search |
| `SOMA_LOAD_VISION` | `false` | Enable VisionProcessingArbiter + CLIP |
| `SOMA_BLUESKY_PAUSED` | `false` | Hard-pause autonomous Bluesky posting |
| `SOMA_TTS_URL` | `http://127.0.0.1:8081/v1/tts` | Local GPU Siren / Fish-Speech TTS endpoint |
| `SOMA_HEAP_CEILING_MB` | `2500` | Heap ceiling before skipping heavy arbiters |
| `NODE_ENV` | `development` | Set to `production` for optimized mode |
| `SOMA_GPU` | `false` | Enable GPU acceleration |

---

## Chat API

```bash
curl -X POST http://localhost:3001/api/soma/chat \
  -H "Content-Type: application/json" \
  -d '{"message": "Hello SOMA", "conversationId": "my-session"}'
```

---

## License

MIT — see [LICENSE](LICENSE).

Persona plugins in `agents_repo/` are MIT licensed by Seth Hobson.
