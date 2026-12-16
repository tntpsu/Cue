# Cue field test

Run the same route and model with the same app/firmware versions when
comparing changes. Use consenting speakers and non-sensitive test text;
leave transcript export off unless you need to investigate a miss.

| Scenario | What to do and verify |
| --- | --- |
| 60-minute meeting | Record time open, scripted answerable questions and observed answers. Include at least two quiet stretches; there should be no repeat answers to the same text. Restart a second session and check that old text does not leak in. |
| Noisy room | Repeat the same questions with alternating speakers and ambient noise. Compare misses, false triggers and incorrect speaker tags against the quiet run. |
| Phone call | Try G2 mic and phone fallback separately. Note input source, whether remote speech is audible to the mic, and untagged turns. Do not assume the OS exposes call audio or stable speaker identity. |
| Network disruption | Turn off connectivity for 20 seconds during capture, restore it, and ask a fresh question. Record notice, missing captions, recovery time and whether manual restart was needed. |
| iOS backgrounding | With consent, switch apps, lock the phone, then return and repeat during cold launch. Check mic just before and after, test BLE reconnect, and ensure exit stops capture. Do not claim uninterrupted operation. |

Compare duration; audio-to-display acknowledgment p50/p95 and sample count;
answer-response p50/p95; detected/answered questions versus manual ground
truth; STT failures and display failures; provider estimate versus dashboard
usage; and whether recovery was automatic. HTTP batch has no client sockets:
zeros for dropped/reconnected sockets are not an uptime claim. Caption latency
starts at the first frame in the chunk, includes batching, and is measured
for acknowledged writes only (no photon-level timestamp).

Repeat the same speaker script with labels on and off. Compare caption
p50/p95, sample counts, missed captions, and cost. Export Session metrics
JSON and run `node scripts/caption-latency.mjs cue-metrics.json` (cohorts
split on `diarizedMinutes`). Unit fixture (mocked streams) shows a +200 ms
p50 when labels are on; replace with your G2 numbers after the paired runs.
In confirmed-other mode, alternate wearer and guest questions and repeat on
phone fallback. Check that the guest's timed, tagged questions get answers
and untagged questions do not. With overlapping speech, confirm self-tagged
words are dropped before detection and that a bad filter falls back to the
full other-lines text. On R1, long-press should open Cue's menu (not Wake
Even AI) while Cue is foreground; double-tap still requests fresh topics.

For the cost warning, set USD 0.0001 before starting a short live session.
Verify the warning on both displays, keep asking questions after it appears,
and start a second session to verify it resets. Compare the export with the
provider dashboards. Costs marked partial are not a safe billing limit.

On G2/R1 also check no mic permission, stop while STT is in flight, full-screen
long/non-ASCII text, short vs long layout, cap warning, and summary. In the
phone app verify JSON/CSV download or use the visible export text; verify
transcript is absent before opting in and that clear removes metrics.
