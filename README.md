# Cue

> **Helps you say the right thing.**

A multi-mode conversation coach for Even Realities G2 smart glasses. Listens to the conversation, surfaces 2-3 suggested responses on the display in real time. Pick a mode (Date / Argue calm / Sales close / Sting / Listen well / Interview / Trivia / Custom) to shape the suggestions. The app never speaks for you — it offers cues you say in your own voice.

## Status: v0.8.10 (Calibrate me guidance + Me:/Them: rolling summary)

Deepgram speaker labels (S1/S2) are **off by default** (enable in Question
detection). Labels are short, chunk-local, and start a new caption turn on
speaker change so mid-line switches stay readable. **Only answer questions
from confirmed other speakers** still requires timed G2 `other` evidence;
when word timings are available it also drops self-tagged words before
question detection and falls back to the full other-lines text if the
remnant does not parse (HandsFree v0.5.0 approach, direction flipped for
Cue). Redeploy the Worker template for word timings + labels-off; older
Workers may still charge for diarization and skip the word filter.

Compare caption p50/p95 with labels on vs off via Session metrics export
and `node scripts/caption-latency.mjs`, or see [FIELD_TEST.md](docs/FIELD_TEST.md).

Show an estimated running session cost and optional warning on the phone and glasses.

Choose Short, Medium or Detailed answer output in phone settings, or keep the existing coach defaults.

Use Question detection on the phone to enable question-only answers, adjust sensitivity, or opt into paid borderline classification.

Measure caption and answer latency and export local session metrics as JSON or CSV. See [the field-test checklist](docs/FIELD_TEST.md).

The phone and glasses show the live estimated USD cost (audio minutes and
reported model tokens). Set an optional per-session cost warning in **Session
metrics**, or leave it blank. Cue keeps listening and billing can continue
after the warning. Rates are in [src/rates.ts](src/rates.ts); provider
dashboards are authoritative. A partial estimate may be missing billable usage.

Cue limits retries against slow transcription services and won't repeatedly
answer the same transcript during silence. A lost mic stream prompts you to
restart capture; Cue does not promise to keep listening in the background.
See the [baseline audit](docs/AUDIT.md).

In phone settings, select Anthropic or OpenAI and choose **Test and save keys**.
Cue sends a silent audio sample and canned setup text to check both keys without
opening the mic. Provider charges may apply. Both empty fields clear the keys;
demo mode does not need keys. Only the Worker origin baked into the build is allowed.

See [submission and privacy notes](SUBMISSION.md), [the Even AI spike](docs/even-ai.md),
and [the changelog](CHANGELOG.md).

> **v0.8.0 (2026-11-09):** Cue now decides **who said each line from the Even app's per-frame speaker tag**, not from Deepgram's speaker ids. The transport records every frame's `self` / `other` / `unknown` tag as ms spans within the 2.5 s chunk; Deepgram's utterance `start`/`end` places each utterance on those spans; an utterance whose tagged audio is at least 60 % self is yours, shown as "(you)" and kept out of the suggestion prompt. No calibration, no dropdown, no dropped audio. Why this replaces the picker: every chunk is its own Deepgram request, so speaker numbering restarts at 0 each chunk and "Speaker A" only ever meant "whoever spoke first in this chunk". The picker and Calibrate me remain as the fallback for utterances the tag cannot place (phone mic, older hosts, mixed short utterances); the new "Spot my voice with the glasses' speaker tag" setting (default on) turns the tag off. Overlay gains a `who you=N other=M untagged=K` line. Worker users: redeploy `worker-template/` to get utterance timing; without it each utterance is judged against the whole chunk. 178 unit + 7 e2e green.
>
> **v0.7.0 (2026-11-08):** New **Trivia** mode (◈): the LLM answers the most recent question in the transcript, best answer first and runner-up second, instead of coaching a reply. Answers are shown as written (no first-word emphasis) and the do-not-repeat note is skipped, so a repeated question gets the same answer. Mock mode has two quiz questions of its own; the store listing gains a sixth screenshot. Untested against a host on a PA in a loud room; the glasses mic is near-field. Also new: the SDK 0.0.14 **tap-and-hold menu** with one "Switch to …" item per mode plus Calibrate me and Fresh topics (ten items, the firmware cap), so a mode is one gesture away instead of up to seven double-taps and topics no longer need a ring. The diagnostic overlay gains a `dir` line tallying each frame's raw glasses direction tag against the self/other role, field data for judging the speaker heuristic. 160 unit + 7 e2e green.
>
> **v0.6.0 (2026-11-03):** SDK 0.0.10 → **0.0.16**, simulator 0.9.5, CLI 0.2.0; the install floor is now Even app 2.2.10. The glasses mic opens via `AudioInputSource.Glasses` and falls back to the phone mic if the glasses refuse. Each audio frame's `speakerRole` tag is counted on the diagnostic overlay, and a new default-off setting ("Skip my own voice at the glasses") drops frames tagged as you before transcription. It stays off until the overlay shows the tag is trustworthy; the Deepgram speaker picker remains the fallback. `tests/sdk-floor.test.ts` refuses a pin below 0.0.16. 146 unit + 5 e2e green.

> **Distribution (resolved in v0.5.0):** the Even Hub network whitelist is a static list of exact origins fixed at pack time ([docs](https://hub.evenrealities.com/docs/build/networking)), so each user cannot point Cue at their own Worker. Cue now talks to `api.deepgram.com` and `api.anthropic.com` / `api.openai.com` directly with keys the user pastes in phone settings; those three origins are the same for every install, so they are whitelisted once. The personal Worker remains as an advanced option.

If you've deployed the personal Worker (see `worker-template/README.md`) and pasted its URL + bearer token in phone settings, Cue streams audio over chunked HTTP → Deepgram for transcription, and POSTs your rolling transcript to the Worker's `/suggest` endpoint for LLM suggestions. If those settings are blank or the Worker is unreachable, Cue falls back to the v0.1.0 timer-driven mock suggestions so the app stays demonstrable.

| Version | What's in it |
|---|---|
| v0.1.0 | Scaffold, mode picker, privacy opt-in, mic toggle, glasses UI, mock suggestion driver |
| v0.2.0 | Worker template (Deepgram + LLM bridge), real audio capture via `audioControl`, transport layer, live captions, debounced LLM suggestions. Mock fallback preserved. |
| v0.2.5 | Test infrastructure: chunked HTTP transport, JSDOM tests, worker integration tests, app.json lint, KNOWN_QUIRKS, WebKit harness for iOS WKWebView parity. |
| v0.3.0 | End-of-utterance detection (sentence-final punctuation + silence-gap + max-wait), sentence-aware transcript trimming, battery glyph in glasses header, idle auto-pause after 5 min, word-boundary line wrap on suggestions, per-mode bullet glyphs, first-word emphasis. |
| v0.3.1 | Phone-side `idle-auto-pause-min` setting — was a 5-min hardcode. 0 disables. |
| v0.3.2 | Battery glyph now appears on idle screen (was only visible mid-session). Mock-bridge JSDOM coverage for v0.3 state machine (auto-pause, mode cycle, foreground re-paint). Stale `wss://` whitelist entry removed (chunked HTTP supplanted WebSocket in v0.2.5). |
| v0.3.3 | Mock-mode adds a longer-suggestion entry that exercises the v0.3 word-wrap path + custom-mode coverage (no more silent fallback to date-mode). `lint-app-json.mjs` extended to auto-detect whitelist gaps + stale entries by greping `src/`. Regression script gains a `countStateLogs` render-loop liveness assertion (would catch a silent main-loop death). |
| v0.4.0 | Speaker diarization — Worker requests `diarize=true&utterances=true`; per-speaker turns parsed into the transcript; wearer's own lines excluded from the suggestion context. |
| v0.4.1 | Phone-side speaker selector + `(you)` markers in the transcript view. |
| v0.4.2 | "Calibrate me" — one tap anchors the next speaker heard as the wearer, persisted across reload. |
| v0.4.3 | Per-session transcript persistence: one record per mic-on/mic-off pair (mode, other speakers' transcript, suggestion count), capped at 50 newest-first, reviewable and clearable in phone settings. |
| v0.4.4 | Correctness pass, no new features. Three glyphs were missing from the firmware font and drew as boxes: the battery indicator above 20% charge (so, nearly always), the Sting mode marker, and the `live` indicator that tells you a Worker is configured. Both rejection-class phone-layout bugs fixed (`overflow-x` on the wrapper, `max-width`/`box-sizing` on the speaker selector) and proved at 320/390/430px in WebKit. A failing session now says so on the glasses (`ERR rate limited`, `ERR key rejected`) instead of looking like silence. Mic permission text corrected to match what the app actually stores. 114 tests. |
| v0.5.0 | Bring your own keys. A "Your API keys" section in phone settings (LLM provider + key, Deepgram key) makes Cue call the providers directly from the plugin; keys live in the app's on-device storage and go only to those providers. `src/providers.ts` ports the Worker's WAV wrap, Deepgram batch call, prompt assembly and Anthropic/OpenAI calls; `transport.ts` runs either backend behind one chunking pipeline (keys win, then Worker, then mock). Whitelist carries the three provider origins. Packed with CLI 0.1.14 (`--sdk-ver` pinned to the installed SDK). |
| v0.6.0 | SDK 0.0.16, simulator 0.9.5, CLI 0.2.0; floor Even app 2.2.10. Glasses mic via `AudioInputSource.Glasses` with phone-mic fallback. `speakerRole` tallied on the diagnostic overlay and gated behind the default-off "Skip my own voice" setting; the Deepgram speaker picker stays the fallback. `tests/sdk-floor.test.ts` refuses a pin below 0.0.16. |
| v0.7.0 | Trivia mode: answers the question just asked (best answer, then runner-up). Per-mode `emphasizeFirstWord` / `dedupeSuggestions` flags replace the custom-mode special case; mock mode cycles only a mode's own entries when it has any. Sixth store screenshot. Tap-and-hold contextual menu (`src/menu.ts`): Switch to each mode, Calibrate me, Fresh topics; calibration now also prompts on the glasses. Overlay `dir` line tallies raw direction tag × speaker role. |
| v0.8.0 | Wearer attribution from the Even speaker tag (`src/attribution.ts`): per-frame roles recorded as ms spans per chunk, Deepgram utterance timing mapped onto them, 60 % self over at least 300 ms tagged = you. Default on; picker + Calibrate me become the fallback for untagged utterances. Overlay `who` line. Worker returns utterance `start`/`end`. |

## How it works

1. **One-time** — get a Deepgram API key (console.deepgram.com) and an Anthropic or OpenAI key, and paste them into the "Your API keys" section of phone-side settings. You pay those providers for usage. (Advanced alternative: deploy the personal Cloudflare Worker in [`worker-template/README.md`](worker-template/README.md) and paste its URL + bearer instead.)
2. **Or skip it** — with neither keys nor a Worker, Cue runs in mock mode.
3. Open Cue from the Even Hub launcher.
4. **Privacy notice** appears on first launch — read and accept (or decline) before the mic can be enabled.
5. Pick a mode in the phone-side settings page.
6. Put on the glasses, open Cue. The idle screen shows `◉ live` if a Worker is configured, `◌ mock` otherwise.
7. Tap glasses to start a session. With a Worker, audio streams to Deepgram and you'll see live transcript captions on glasses; suggestions arrive ~6s after each transcript update. Without a Worker, the timer-driven mock fires.
8. Glasses double-tap when not micced = cycle mode. Ring double-tap during a session = "fresh topics" prompt (date / custom modes).
9. Glasses double-tap during a session = exit (also stops mic).

## Privacy is a real feature, not boilerplate

- **Mic OFF by default** every session. No exceptions.
- **Explicit opt-in** required on first launch via a modal.
- **Mic indicator always visible** when listening — never hidden.
- **No persistence** of audio — when real STT lands in v0.2, audio streams through and is dropped. Transcripts buffered ≤3 min in Worker memory.
- **No analytics** that include conversation content.
- **You are responsible** for ensuring it's legal where you are. Recording someone without their knowledge violates two-party-consent laws in CA, FL, IL, MD, MA, MT, NH, PA, WA, and many countries.

## Modes

| Glyph | Mode | Use it for |
|---|---|---|
| ★ | **Date** | Curious, warm. Suggests questions and follow-ups. Ring-tap for fresh topics when stuck. |
| ◇ | **Argue calm** | Validating, deescalating. For tense conversations. |
| ▶ | **Sales close** | Listens for objections, suggests handlers. |
| ▲ | **Sting** | Sharp witty comebacks. Banter mode. |
| ● | **Listen well** | Reflective listening prompts ("what I hear is…", "tell me more"). |
| ▣ | **Interview** | Crisp, structured answers when you are the one being interviewed. |
| ◈ | **Trivia** | Answers the question just asked: best answer first, runner-up second. Pub quizzes; untested against a PA in a loud bar. |
| ◆ | **Custom** | Use your own system prompt (write it in phone settings). |

## Glasses gestures

| Gesture | Action |
|---|---|
| Single tap (mic off) | Start mic session |
| Single tap (mic on) | Stop mic session |
| Tap and hold | Contextual menu: Switch to any mode, Calibrate me, Fresh topics |
| Double tap (mic off) | Cycle to next mode |
| Ring double tap (mic on) | Request fresh topics (proactive — date / custom modes) |
| Glasses double tap (mic on) | Exit app (also stops mic) |

**R1 long-press / Even AI:** Cue does not bind a custom long-press handler.
Tap-and-hold opens the firmware contextual menu (`menuObject` on the page).
While Cue is running, an R1 (or glasses) long-press performs that in-feature
menu action — it does **not** fire a customized "Wake Even AI" long-press
from Even Settings → Gesture Customization. Wake Even AI from the ring still
works on the Dashboard or with the display off (per Even's docs). Cue only
uses ring **double-tap** (fresh topics); it does not collide with that.

## Development

```bash
npm install
npm run dev          # Vite dev server on :5176
npm run build        # tsc + vite build
npm run pack         # evenhub pack → cue.ehpk
npm run deploy       # build + pack
npm test             # Vitest unit tests
npm run test:watch   # Vitest watch mode
npm run sim          # simulator on :9897 against the dev server
npm run test:e2e:ci  # mock UX + speaker e2e via scripts/simulator-ci.sh (macOS)
npm run test:e2e     # mock UX then speakers (needs matching vite mode + sim)
npm run test:e2e:speakers  # speaker fixtures only (`vite --mode simulator-test`)
npm run caption-latency    # p50/p95 labels on vs off from fixture or export
npm run test:coverage      # vitest coverage for speaker modules
```

Test on real glasses via QR:
```bash
npx evenhub qr --url http://<your-mac-lan-ip>:5176
```

Test in simulator (the package is scoped and ships no `.bin`, so `npx evenhub-simulator` 404s; `npm run sim` launches it by path):
```bash
npm run dev & npm run sim
```

Upload a packed build (repo-pinned `@evenrealities/evenhub-cli` 0.3.1, after a one-time `npx evenhub login`):
```bash
npx evenhub upload cue.ehpk -m "<changelog>"
```

## Source files

| File | Purpose |
|---|---|
| `src/main.ts` | Entry, state machine, phone settings UI, glasses render |
| `src/even.ts` | Glasses bridge wrapper (text container, input routing, mic capture with glasses → phone fallback, speaker-role gate, battery) |
| `src/audio-role.ts` | Pure speaker-role mapping, delivery rule and per-session frame tally |
| `src/attribution.ts` | Pure who-spoke-this verdict: role spans × utterance timing → wearer / other / untagged, plus overlay counters |
| `src/speaker-filter.ts` | HandsFree-adapted drop-self word filter + caption S1–S9 tags for others-only question text |
| `src/transport.ts` | Chunked audio transport over the Worker or direct providers; records speaker-role spans per chunk |
| `src/modes.ts` | Mode registry — id, label, glyph, system prompt, behavior flags |
| `src/utterance.ts` | Pure heuristics — end-of-utterance trigger, sentence-aware trim, word wrap, battery glyph |
| `src/mock.ts` | Mock-mode timer-driven canned suggestions (fallback when Worker unset) |
| `src/storage.ts` | Native `setLocalStorage` wrapper for mode + privacy + Worker config |
| `worker-template/` | Cloudflare Worker source — Deepgram + `/suggest` LLM bridge |
| `tests/*.test.ts` | Vitest unit and fake-bridge integration tests |
| `scripts/regression.mjs` | Simulator-driven e2e flow check in demo mode |

## Roadmap

Start with the [field-test checklist](docs/FIELD_TEST.md). BLE reconnect and
iOS lifecycle behavior need real hardware runs. Document retrieval and a
production Even AI custom agent are not part of this release.

## Packaging note

The Worker URL is per-user (each deployer gets their own `*.workers.dev` subdomain). Before running `npm run pack`, replace `https://your-cue-worker.example.workers.dev` in `app.json`'s `permissions[].whitelist` with your own Worker URL — otherwise the WebView in the packaged build will block the request.
