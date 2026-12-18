# TESTS — coverage matrix (Cue v0.8.10)

Last updated: 2026-12-17 (v0.8.8 pre-push polish: network-drop cooldown, expanded preflight/DOM/G2-fit tests, Worker integration in CI).

## Use case × failure mode

| Use case | Happy | Bad input | Network down | Worker 401 | Mic denied | Mid-utterance lifecycle |
|---|---|---|---|---|---|---|
| Privacy gate accept on first launch | unit:main.dom + e2e:1 | n/a | n/a | n/a | n/a | n/a |
| First-run setup: direct API keys & Worker URL validation (never opens mic during validation) | unit:setup + integration:audio.bridge (valid keys, Worker save) | unit:setup + integration:audio.bridge (invalid 401 key, disallowed Worker origin, key never leaked in error) | integration:audio.bridge (unreachable Worker /healthz fails tap cleanly, mic never opens) | integration:audio.bridge (401 rejected, nothing saved) | n/a | n/a |
| Settings persistence across reload (questions, detail, speaker labels, others-only, cost cap, idle auto-pause, Worker) | integration:audio.bridge (fresh `main.ts` bootstrap over persisted storage) + e2e:speakers (storage round-trip) | integration:audio.bridge (malformed JSON falls back to defaults) | n/a | n/a | n/a | manual:hw (real app kill + reopen on iOS/Android) |
| Tap to start mock session | e2e:2 | n/a | n/a | n/a | n/a | manual:hw |
| Tap to start real (Worker or direct-key) session | integration:audio.bridge + e2e:speakers | integration:audio.bridge | integration:audio.bridge (probe fails cleanly) | integration:audio.bridge + worker-template:test-worker (401) | integration:audio.bridge (`Mic unavailable. Check permissions.`) | integration:audio.bridge (stop mid-transcription) |
| Mode cycle via double-tap | e2e:1 (idle) | n/a | n/a | n/a | n/a | n/a |
| Tap-and-hold menu: SDK validation, ≤10 items, 32-byte labels, unique ids, mode switch in simulator | unit:menu + unit:even.audio + e2e:1b (Sting → Date) | unit:menu (ids 0 / 999 → null) + unit:even.audio (all-invalid list sends no menuObject) | n/a | n/a | n/a | manual:hw (menu mid-session, Calibrate me from glasses, Fresh topics) |
| Direction tag tally: finite numbers keyed as-is, null/garbage folded to `none`, busiest-first summary | unit:audio-role + unit:even.audio | unit:audio-role (NaN, Infinity, strings) | n/a | n/a | n/a | manual:hw (raw direction values in a real two-person room) |
| Wearer attribution (v0.8.0): role spans × utterance window (≥60% self over ≥300ms), untimed fallback, picker fallback | unit:attribution (12) + unit:even.audio + unit:transport + unit:conversation + integration:audio.bridge | unit:attribution (reversed/missing end, empty window) + integration:audio.bridge (setting off) | n/a | n/a | n/a | manual:hw (real Even `speakerRole` accuracy in a two-person room) |
| Deepgram per-request speaker id contract (ids restart at 0 per chunk; never persisted across chunks) | unit:conversation + integration:audio.bridge + KNOWN_QUIRKS | n/a | n/a | n/a | n/a | n/a |
| Speaker labels (`[S1]`/`[S2]`), mid-line speaker change, and others-only word filter (v0.8.8) | unit:speaker-filter + unit:transport-words + integration:audio.bridge + e2e:speakers (18 checks) | unit:speaker-filter (non-question remnant fallback) + e2e:speakers | n/a | n/a | n/a | manual:hw (real diarization + BLE latency on G2) |
| Question detection (questions-only, sensitivity, classifier) | unit:questions + integration:audio.bridge (60-min scripted questions) | unit:questions | n/a | n/a | n/a | n/a |
| Answer detail (short / medium / detailed) and G2 line fit (≤550px, ≤110B/row, ≤9 rows, ≤900B/frame, non-ASCII/emoji) | unit:detail (4) + unit:glyphs | unit:detail (long Unicode, CJK, Cyrillic, emoji, unspaced URLs, control chars) | n/a | n/a | n/a | manual:hw (visual legibility on G2 optics) |
| Live cost display, soft warning cap on both glasses + phone, and reset on new session | unit:cost-cap + unit:metrics + integration:audio.bridge (cap warning + new-session reset) | unit:cost-cap (out-of-range / malformed cap rejected) | n/a | n/a | n/a | n/a |
| Metrics JSON/CSV export and transcript privacy (absent until opted in, removed on clear) | unit:metrics + integration:audio.bridge (JSON + CSV opt-out, opt-in, clear, session history clear) | unit:metrics (CSV formula-injection quoting) | n/a | n/a | n/a | n/a |
| 60-minute continuous session (virtual time): 720 chunks, 60 unique questions answered, zero repeated answers | integration:audio.bridge (30s timeout) | n/a | n/a | n/a | n/a | manual:hw (real 60-min battery + Android screen-lock behavior) |
| Audio capture → chunked POST + trailing flush on stop | unit:transport + integration:audio.bridge | unit:transport (empty/short frames) | integration:audio.bridge | worker-template:test-worker (401) | integration:audio.bridge | integration:audio.bridge (stop while /transcribe in flight) |
| Network drop (`ERR no connection`), exponential retry cooldown (2s→4s→8s→16s→30s cap), and recovery | unit:transport-alert + integration:audio.bridge (backoff ladder + recovery reset) | unit:transport-alert (unknown message fallback) | integration:audio.bridge | integration:audio.bridge | n/a | integration:audio.bridge (session stays alive, banner clears on next good chunk) |
| Mic interruption (`Mic interrupted. Tap to restart.`) and foreground recovery | integration:audio.bridge (14s frame loss → stop → foreground + tap restart) | n/a | n/a | n/a | integration:audio.bridge | manual:hw (real phone call / Android screen-lock WebView freeze) |
| Idle auto-pause after configured quiet minutes | integration:audio.bridge (1-min quiet auto-pause) | unit:storage (0 disables, negative/NaN clamped) | n/a | n/a | n/a | manual:hw |
| Direct Deepgram + Anthropic / OpenAI calls & backend precedence (keys > Worker > mock) | unit:providers + `npm run test:backends` (when keys set) | unit:providers (401/402/429, half-configured keys) | unit:providers | n/a | n/a | n/a |
| Cloudflare Worker integration (healthz, CORS preflight, Bearer 401, empty-body 400, binary /transcribe, WS auth) | `npm run test:worker` (10 checks, wired into CI) | `npm run test:worker` (400/401) | n/a | `npm run test:worker` (401) | n/a | n/a |
| Store listing parity (modes, providers, Even App floor, ≤2000 chars, plain text, 576×288 RGBA screenshots) | unit:store-listing (5) | unit:store-listing (fails on drift) | n/a | n/a | n/a | n/a |
| End-of-utterance trigger (silence + sentence-final) | unit:utterance | unit:utterance | n/a | n/a | n/a | n/a |
| Speaker-role gate & mic source fallback (glasses → phone → both refuse) | unit:even.audio + unit:audio-role | unit:audio-role (garbage role → unknown) | n/a | n/a | unit:even.audio (both refuse) | unit:even.audio (stopMic clears source) |
| Trivia mode & mode-scoped mock pool | unit:modes + unit:mock + unit:glyphs + unit:providers | unit:modes + unit:mock (fallback) | n/a | n/a | n/a | manual:hw (near-field mic over quiz-night PA) |
| SDK floor (pin 0.0.16, `app.json` `min_sdk_version` match) | unit:sdk-floor | unit:sdk-floor | n/a | n/a | n/a | n/a |
| Render loop liveness + tap to stop mic | e2e:4 + e2e:5 | n/a | n/a | n/a | n/a | n/a |
| Glasses firmware font glyph coverage (no missing-glyph 4px boxes) | unit:glyphs (all mode glyphs, status, battery, non-ASCII sweep) | unit:glyphs (pins known-broken glyphs) | n/a | n/a | n/a | n/a |
| Phone panel iPhone viewport layout (320/390/430px, no horizontal overflow) | `npm run test:webkit:layout` (18 checks) | `npm run test:webkit:layout` | n/a | n/a | n/a | n/a |
| Mic permission & privacy disclosure parity | unit:store-listing + integration:audio.bridge (no audio stored, transcript opt-in, clearable) | n/a | n/a | n/a | n/a | manual:review before portal submit |

## By dimension (status)

- **Static:** `npm run build` (`tsc && vite build`) ✓, `npm run lint:app-json` ✓, `bash scripts/check-quirks.sh` ✓, `tests/sdk-floor.test.ts` ✓
- **Unit & Integration (Vitest / JSDOM):** `npm test` — 30 test files (29 active + 1 live-key-gated `backends.live.test.ts`) covering transport, providers, attribution, speaker filtering, question detection, answer detail / G2 pixel+byte fit, cost cap, metrics/privacy export, setup validation, reload hydration, network-drop backoff, mic denial/interruption/mid-flight stop, idle auto-pause, and 60-minute session stability
- **Worker integration (Workerd):** `npm run test:worker` (`worker-template/scripts/test-worker.mjs`, 10 checks via `wrangler dev --local`) — wired into GitHub Actions CI (`.github/workflows/test.yml`)
- **Simulator E2E:** `npm run test:e2e:ci` (`scripts/simulator-ci.sh`) — Phase 1 mock UX (`scripts/regression.mjs`, 7 checks) + Phase 2 speaker features (`scripts/regression-speakers.mjs`, 18 checks) — wired into GitHub Actions CI
- **WebKit parity:** `scripts/test-webkit.mjs` (Playwright WebKit against live Worker) and `npm run test:webkit:layout` (320/390/430px iPhone layout checks)
- **Hardware-only remaining checks:** real G2/R1 optics & gestures, real Even app `speakerRole` / direction-tag accuracy, real iOS WKWebView & Android screen-lock audio behavior, real Deepgram/LLM live latency over BLE + cellular, and real app kill/reopen persistence (the simulator stores `setLocalStorage` in memory per process and hangs `createStartUpPageContainer` on `location.reload()`).
