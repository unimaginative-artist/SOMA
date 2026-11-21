"""Shadow score only synthetic candidate lists from probe-minilm-recall.mjs."""
import asyncio
import json
import sys
import time
from pathlib import Path

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "daemons"))
import system1_substrate_daemon as substrate


async def main(rows):
    substrate.load_laya_agent()
    app = web.Application()
    app.router.add_post("/rank", substrate.handle_memory_rerank)
    async with TestClient(TestServer(app, host="127.0.0.1")) as client:
        for row in rows:
            candidates = row["candidates"]
            if not candidates:
                print("No candidates; Laya not scored.")
                continue
            for options in ([candidates, candidates[::-1]] if len(candidates) > 1 and "--compare" not in sys.argv else [candidates]):
                started = time.perf_counter()
                async with client.post("/rank", json={"query": row["query"], "candidates": options}) as response:
                    body = await response.json()
                    if response.status != 200:
                        raise RuntimeError(body.get("error", response.status))
                result = body["results"]
                assert sorted(r["id"] for r in result) == sorted(c["id"] for c in options)
                if "--compare" in sys.argv:
                    print("RANK " + json.dumps(dict(case=row["case"], ids=[r["id"] for r in result],
                                                    ms=(time.perf_counter()-started)*1000, model=substrate.MODEL_NAME)))
                    continue
                print(json.dumps(dict(model=substrate.MODEL_NAME, query=row["query"],
                                      order=[c["id"] for c in options], got=result[0]["id"],
                                      want=row["want"], ms=body["latency_ms"],
                                      scores=[r["system1_relevance"] for r in result])))


if __name__ == "__main__":
    asyncio.run(main(json.load(sys.stdin)))
