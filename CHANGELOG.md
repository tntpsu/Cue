# Changelog

## 0.8.10

- Calibrate me (phone button and glasses hold-menu) now checks the active settings first and explains what to change when Deepgram speaker labels are off or confirmed-other mode is on.
- Send recent turns to the LLM labeled Me:/Them: and roll older conversation into a short background summary.

## 0.8.9

- Add a network-drop retry cooldown so repeated failures back off instead of retrying immediately.
- Polish the store listing, KNOWN_QUIRKS.md, and TESTS.md, run Worker tests in CI, and expand pre-push test coverage.

## 0.8.8

- Default Deepgram speaker labels (S1/S2) off; keep confirmed-other answering.
- Drop self-tagged words before question detection in others-only mode (HandsFree-style), with full-text fallback when the remnant does not parse.
- Add caption latency compare helper/script (p50/p95 labels on vs off) and document R1 long-press vs Cue's tap-and-hold menu.
- Add simulator-test speaker e2e (`regression-speakers.mjs` + `simulator-ci.sh` two-phase) with mocked diarized Worker fixtures.

## 0.8.7

- Show an estimated running session cost and optional warning on the phone and glasses.

## 0.8.6

- Add optional S1/S2 captions and a confirmed-other-speaker question filter; compare caption latency with labels on and off using the field checklist.

## 0.8.5

- Choose Short, Medium or Detailed answer output in phone settings, or keep the existing coach defaults.

## 0.8.4

- Use Question detection on the phone to enable question-only answers, adjust sensitivity, or opt into paid borderline classification.

## 0.8.3

- Measure caption and answer latency and export local session metrics as JSON or CSV. See [the field-test checklist](docs/FIELD_TEST.md).

## 0.8.2

- Isolate capture and answers by session, stop capture before exiting, and stop repeated paid calls during silence.
- Bound pending PCM and coalesce display writes. Retry unacknowledged text, and show a restart hint when mic frames stop.
- Keep SDK exactly 0.0.16. No network origin changes.

## 0.8.1

- Validate BYOK connections with synthetic inputs before saving. Show setup and connection errors on glasses and avoid logging provider response bodies or credentials.
- Keep the optional Worker limited to the packaged origin. Prepare Hub listing/privacy notes and add an opt-in Even AI protocol spike.
- Pack with Even Hub CLI 0.3.1. The SDK remains pinned to 0.0.16.
