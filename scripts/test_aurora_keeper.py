#!/usr/bin/env python3
"""
Test inference of soma-aurora-keeper:latest via Ollama API.
"""
import json
import urllib.request
import urllib.error

OLLAMA_API = "http://127.0.0.1:11434/api/chat"

PROMPTS = [
    {
        "title": "Keeper Scenario Test",
        "prompt": "You are the Keeper running a Call of Cthulhu scenario. The investigator enters the damp cellar beneath the ruined church in Innsmouth. What do they discover, and what roll should they make?"
    },
    {
        "title": "Cosmic Dread Storycraft Test",
        "prompt": "Describe an antique astrolabe found in an abandoned observatory that displays constellations that do not belong to our night sky. Emphasize sensory dread and creeping cosmic realization."
    }
]

def query_model(prompt: str, model: str = "soma-aurora-keeper:latest") -> str:
    payload = json.dumps({
        "model": model,
        "messages": [
            {"role": "user", "content": prompt}
        ],
        "stream": False,
        "options": {
            "temperature": 0.7,
            "top_p": 0.9,
            "num_predict": 350
        }
    }).encode("utf-8")

    req = urllib.request.Request(
        OLLAMA_API,
        data=payload,
        headers={"Content-Type": "application/json"}
    )
    
    try:
        with urllib.request.urlopen(req, timeout=90) as response:
            res_data = json.loads(response.read().decode("utf-8"))
            return res_data.get("message", {}).get("content", "")
    except urllib.error.URLError as e:
        return f"Error contacting Ollama: {e}"

def main():
    print("=== Testing soma-aurora-keeper:latest ===")
    for item in PROMPTS:
        print(f"\n--- {item['title']} ---")
        print(f"PROMPT: {item['prompt']}\n")
        reply = query_model(item["prompt"])
        print(f"RESPONSE:\n{reply}\n")
        print("-" * 50)

if __name__ == "__main__":
    main()
