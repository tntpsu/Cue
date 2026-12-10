# Cue audit

Reviewed 2026-12-10. Evidence below refers to [the audited
0.8.1 commit](https://github.com/tntpsu/Cue/tree/40e8ff7), the private
build and head of PR #1. The default branch is still 0.8.0; it lacks
that PR's setup validation, exact Worker URL check, and simulator CI.
Code findings are static unless stated otherwise. No paid API,
personal recording or physical G2 was used.

## High

| Location | Assumption and failure | Proposed fix |
| --- | --- | --- |
| `src/utterance.ts:56-69`; `src/main.ts:744-761,896-938` | A silence tick implies a fresh utterance. Once the context is long enough, the same text can trigger a paid call every debounce period until auto-pause; setting the idle timeout to zero removes that stop. No question classifier exists. | Give each eligible revision one attempt, add question detection separately, and report requests vs answered questions. |
| `src/main.ts:687-729,766-814,896-938,980-1000,1105-1149`; `src/transport.ts:304,336-366,387-395` | Async start, stop, config saves and answers cannot overlap. A late capture can start after stop, replies can cross modes or sessions, stopping during an STT call skips the tail, and the exit path skips mic/transport cleanup. Replacing the transport while live can silently stop captioning. | Serialize session transitions, bind callbacks to the owning session and transport, disable capture before draining, cancel or ignore stale work, and use one stop path for exit and idle. |
| `src/even.ts:134-147,220-235`; `src/main.ts:637-642,1228` | Text writes always settle and a fulfilled promise means success. A false result is cached as delivered; a slow write queues stale screens; a rejected write escapes fire-and-forget callers. | Keep one latest pending frame, only cache acknowledged writes, count failures, and force repaint on foreground. Do not send concurrent writes to unstick a stalled native call. |
| `src/even.ts:242-268`; `src/main.ts:791-812,1217-1241` | A failed capture can safely fall back to mock content, and an initialized WebView stays attached. A denied microphone can look like a live session; if the connection silently drops, no watchdog tells the wearer and no explicit re-entry path exists. | Label demo separately; show real mic failures; detect missing callbacks, stop capture on a sustained gap, offer manual restart on recovery, keep background guarantees limited to what hardware verifies. |

## Medium

| Location | Assumption and failure | Proposed fix |
| --- | --- | --- |
| `src/transport.ts:294-351,368-385` | The next request will run faster than audio arrives. Slow responses grow one chunk and copy the entire pending buffer on each frame. 0.8.1's request timeout limits a single normal request, but no independent byte limit or cooldown protects the queue or repeated quota failures. | Bound pending PCM, record dropped duration and apply cooldown for network/429/5xx; don't replay old queued audio after recovery. |
| `src/main.ts:817-889`; `src/attribution.ts:60-70`; `src/utterance.ts:185-212` | A numeric batch speaker ID survives across chunks and a mixed utterance below the self threshold is definitely other. Labels and wearer exclusion can be wrong, especially with phone mic, labels reused across chunks, ambiguous roles or missing timestamps; repeatedly merged turns refresh their age and grow text. | Separate chunk-local labels from wearable role; abstain for ambiguous speech, don't reuse across chunks, bound each turn's text, and make strict other-only answering optional. |
| `src/main.ts:535-634`; `src/utterance.ts:108-151`; `src/even.ts:225-230` | Character counts predict proportional font widths and visible rows. Four captions, three two-line answers and diagnostics exceed a screen; arbitrary Unicode and embedded newlines compound this. All JS writes use the bridge wrapper and there is no list container to reproduce the reported rejection. | Use pixel-aware wrapping, byte/row ceilings and explicit output priority. Reserve separate views for more detail and diagnostics. Verify truncation on G2. |
| `src/providers.ts:34-41,102-151,183-235`; `worker-template/index.ts:36-43,108-139,213-275` | Hardcoded default models, English detection, fixed response shapes and nonstreaming output always work. Empty/changed content can look successful, a model missing from an account is hard to diagnose, and provider usage isn't returned. GPT-4o mini is marked deprecated on its model page (no shutdown date assumed here). | Validate response shape and nonempty output, return usage/status, document language and model, add supported models deliberately, and canary against both backends. |
| `src/main.ts:913-930,1023-1026`; `src/providers.ts:159-170`; `worker-template/index.ts:163-185` | The 1,500-character transcript bounds the whole prompt. Custom prompts and each recent answer are unbounded; sibling Worker independently builds a variant prompt. | Bound/validate all dynamic prompt fields, use one detail instruction contract, and count actual input/output tokens. |
| `src/storage.ts:17-37,195-214,226-252`; `src/main.ts:717-726,1187-1194` | SDK storage succeeds and is secure storage. Provider keys are JSON in Even plug-in storage (browser localStorage in preview); storage failures can be silent, history writes race with clear, and “full transcript” is only the rolling tail. | Don't claim keychain/encryption, keep BYOK in local plug-in storage only, use an explicit persistence result, and bound/export history with separate transcript opt-in. |
| `worker-template/index.ts:102-118,237-239,269-271,290-374` | Legacy WS is harmless and relay errors can be forwarded verbatim. The unused route puts its bearer in the URL and lacks keepalive/retry, potentially exposing it to infrastructure logs. Upstream error payloads can carry sensitive content. Current plug-in sanitizes displayed errors; old deployments may not. | Remove unused WS or make it separately authenticated; sanitize Worker errors, cap request bodies and set timeouts. Never use live credentials to test failures. |
| `src/even.ts:159-171,184-218,274-288`; `src/main.ts:678-682,744-761,1162-1241` | All bridge operations settle, and all foreground events mean the app resumed. Unbound device-status method may disable battery push; unbounded polling can overlap; no teardown/retry for a stalled initial page or storage read. Menu activity also sends foreground events. | Keep bridge-context binding, bound read-only calls, distinguish visibility from menu, and verify reconnect/launch from background on hardware. |
| `.github/workflows/test.yml:17-28`; `tests/sdk-floor.test.ts:5-17` | A green simulator run proves live speech and the SDK is pinned exactly. PR #1 runs the SDK-floor test and simulator; simulator uses mock mode, live providers are opt-in, the standalone Worker/WebKit checks aren't in CI, and the floor test currently strips `^`/`~`. | Assert exact pin, add mocked lifecycle/provider cases and device field tests. Keep paid provider checks opt-in. |

## Low

| Location | Assumption and failure | Proposed fix |
| --- | --- | --- |
| `app.json:15-22`; `src/providers.ts:28-37`; `src/setup.ts:4-13` | Any Worker or region works. Direct HTTPS Deepgram, Anthropic, OpenAI and the one Worker are exact matches; EU/other regional hosts aren't supported. No client WS call exists. Legacy Worker negotiates upstream WS over HTTPS and is not subject to the plug-in manifest. | Keep the exact list; document unsupported origins and require any future change to be explicit in the PR. |
| `scripts/even-ai-spike.mjs:15-38`; `tests/even-ai-spike.test.mjs` | The local fixture route is a real coach. It serves both authenticated routes and ignores the incoming model, but answers with canned text and stores no conversation. | Add an explicit `model: "openclaw"` protocol fixture; keep it separate from the plug-in and do not ship it as a production agent. |
| `src/main.ts:670-682,1010-1019`; `src/utterance.ts:222-234` | Notices, device events and glyphs have constant behavior. Repeated topic requests leave outstanding timers, platform-dependent glyphs can render as boxes, and declining consent only hides the dialog for the current page. | Bound the notice timers, prioritize legible text, keep mic permission explicit, and verify font/visibility on-device. |

## Scope and external contracts

- Reviewed manifest/dependencies, browser entry point, SDK adapter, storage,
  prompt modes, STT/LLM backends, Worker template, local spike,
  release/test scripts, tests, and published privacy text.
- [Even networking](https://hub.evenrealities.com/docs/build/networking),
  [display](https://hub.evenrealities.com/docs/build/display) and
  [lifecycle](https://hub.evenrealities.com/docs/build/background-lifecycle)
  describe different guarantees from a browser simulator. The reported
  startup-in-background and oversized-list failures were not newly
  reproduced on G2. The canonical notes already cover the iOS WebSocket
  workaround, per-request speaker IDs and the timer regression.
- [Deepgram diarization](https://developers.deepgram.com/docs/diarization/)
  distinguishes batch vs streaming fields; [English is the default](https://developers.deepgram.com/docs/language/).
  [GPT-4o mini](https://developers.openai.com/api/docs/models/gpt-4o-mini)
  and [Haiku 4.5](https://platform.claude.com/docs/en/models/haiku-4-5/overview)
  availability must be checked by account. No streaming interface is used on-device.
- The [Even AI agent contract](https://support.evenrealities.com/hc/en-us/articles/18505639031055-Custom-Agent-Setup-Guide)
  is a different surface. It doesn't give Cue access to Even's STT or wake word.
- There is no document ingestion or retrieval implementation to benchmark.
  Treat the Conversate quota and accuracy examples as field-test hypotheses,
  not verified comparisons or marketing claims.
