# Verified public page fetch: live acceptance, 2026-11-21

A real operator request through Pulse `POST /api/chat` selected a registered tool, made an HTTPS request, and produced independently checked local evidence. This is not a test of Discord, general crawling, browser automation, or the manuscript formatter.

## Before the repair

| File inspected | Operation / finding |
| --- | --- |
| `server/loaders/routes.js` | Ordinary `POST /api/chat` used `reasonGrounded`; generating a reply did not require a page-read receipt. |
| `server/discord/DiscordTopicLookup.js`, `core/DelegatedWebLookup.js`, `core/InteractiveAgenticBridge.js` | Topic and offer resolution (`resolveDiscordTopicLookup`), delegated questions, and `handleDiscordDirective` are separate Discord entry points. |
| `core/SomaAgenticExecutor.js`, `core/ReferenceResearch.js`, `core/WebResearchTools.js` | Research goals call `runReferenceResearch`. `existingWebResearchTools` distinguishes search candidates from page text and feeds observations to the action loop. The old `readResult` could hash backend text but did not prove a fresh page request or a durable save. |
| `core/ToolRegistry.js`, `server/loaders/tools.js` | `ToolRegistry.execute/executeDefinition` checks tool policy and invokes the definition. Legacy `fetch_url.execute` calls Node fetch with a 10-second timeout, strips tags, and returns a string. `web_search` discovers candidates. |
| `server/services/WebUrlCrawler.js`, `server/discord/DiscordConversationAdapter.js` | `autoFetchUrlsInQuery` and `fetchGenericWebpage` enrich conversation through network calls; enrichment is not a durable page receipt. |
| `server/research/ReferenceLibrary.js` | `validatePublicReferenceURL`, `request`, `extract`, and `store` validate public addresses, set time/size limits, validate redirects, and store library documents in a separately configured catalogue. |
| `server/research/MedicalManuscriptStandardizer.js` | `standardize` formats supplied material. The earlier fix to the “Evidence sources were collected” fallback is not evidence of network access. |
| `server/routes/executeRoute.js`, `server/loaders/authMiddleware.js`, `server/loaders/operatorCredential.js` | `authorizeExecution` uses the existing operator credential. Local network origin or text in a prompt is not authority. |
| `core/LocalChatOllamaSidecar.js`, `core/LargeModelResourceGate.js` | Existing local planner configuration and resource gate reused. |

## Changed files and execution

- `server/research/VerifiedPageFetch.js`: `classifyPageRequest` identifies an explicit fetch with one URL. `proposePageCall` requests structured JSON from the configured local model. Only `web.fetch` with the exact URL is accepted. The host binds the extraction mode and strict limits before dispatch.
- `server/loaders/tools.js`: registers `pageTool()` as `web.fetch`. It requires a host-only permit. It uses Node fetch for robots and page GETs, manually checks each redirect, then Cheerio to extract static text. No browser, credentials, search results, or report generator stand in for a page.
- `server/loaders/routes.js`: operator-gated fetch and evidence-summary branches on the existing chat route. The ordinary reply branch rejects the specified unsupported web-completion phrases.
- `executePageRequest` receives the dispatched tool result, supplies extracted sentences to the model, and permits only selection from actual text. Writes extracted text and execution records separately, reads back and hashes the text. `readCompletedEvidence` binds follow-up responses to a completed execution. Summaries are extractive; they are not independent validation of claims on the page.
- `tests/verified-page-fetch.test.mjs`: real controlled HTTP server behind an injected test transport; tests response parsing, redirects, robots restrictions, missing/invalid URLs, disallowed scheme/host, timeout, DNS failure, HTTP 404/500, empty/script-dependent content, byte limit, duplicate input, unavailable/denied tools, missing model call, false dispatch, failed persistence, altered evidence, and unsupported completion language.
- This report: `docs/verified-page-fetch-acceptance.md`.

## Live receipt

| Field | Observed |
| --- | --- |
| Request | Fetch https://example.com and summarize the page. |
| Request / execution IDs | `97a7a37a-569d-4323-aae7-40f855e166c0` / `2d5b752f-6656-47f9-983e-a781a390ca1f` |
| Runtime | Supervisor restarted SOMA; service healthy and chat-ready. Process 24276. Working-tree module SHA-256 `e2f92980d0c58f8cab5f0eff4582e64fdd33d3cdfdaca45d83d4fe17cb0b7b06` matched the revision reported by that process. HEAD at test time: `30b512407c66701984953a724d1f7b82bca5b38c`; HEAD alone does not identify the uncommitted build. |
| Tool / operation | `web.fetch`, static HTTPS retrieval plus main-text extraction; tool dispatched and network attempted |
| Requested / final URL | Both `https://example.com/`; no redirect |
| Network | Robots 404; page HTTP 200, `text/html; charset=utf-8`, retrieved 2026-11-21T20:28:40.271Z |
| Page | Example Domain; 156 extracted characters |
| Evidence | `ev_2d5b752f-6656-47f9-983e-a781a390ca1f` |
| Text SHA-256 | `0a080719be9fbb82a86a45b80dc8c2a430fbe17dc93d23758debac092864d00f` |
| Final status | `evidence_persisted`; model selected an actual sentence from the tool result |

The persisted text begins: “This domain is for use in documentation examples without needing permission.” The model selected the following sentence about not relying on that site for testing. A separate process checked the complete text length, SHA-256, execution file against the HTTP receipt, and loaded workflow revision against the file on disk. A second chat request, `Summarize evidence ev_2d5b752f-6656-47f9-983e-a781a390ca1f`, returned HTTP 200 with the same ID, hash, and selected sentence. Runtime files reside in `data/web-fetch-receipts/{executionId,evidenceId}.json`; they need not be published.

Additional live negatives: missing credential returned 401 before execution; a missing URL and a disallowed host produced `needs_url` and `scrape_blocked` with no tool dispatch, no page network attempt, and no evidence ID. A nonexistent evidence ID returned 404.

## Verification and limits

`node --test --test-reporter=tap tests/verified-page-fetch.test.mjs tests/reference-library.test.mjs tests/delegated-web-lookup.test.mjs tests/discord-topic-lookup.test.mjs`: **62 passed, 0 failed, 0 skipped**. The controlled HTTP fixture, not example.com, is the repeatable network regression.

This release approves only HTTPS example.com and www.example.com, with no credentials, query, or fragment. Page budget: 262,144 bytes, 10 seconds, at most three followed redirects, no automatic retry. Robots policy is deliberately conservative; dynamic or restricted pages are not pursued through a browser. The normal HTTP auth gate rejects unauthorized ingress before creating a disk record. False-claim handling is scoped to this Pulse route, not all model output everywhere. This test does not establish equivalent receipts on older Discord, search, or library paths.
