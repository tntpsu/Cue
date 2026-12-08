# Even Hub Submission

Use [store-listing.json](store-listing.json) for the name, tagline, long description,
search tags and six 576 x 288 screenshots. For CLI upload use the 24 x 24
`store-assets/hub-icon.png` or use CUE on the portal's icon canvas.
Run `npm ci && npm run deploy` to create `cue.ehpk`
with Even Hub CLI 0.3.1. This does not upload or publish.

Direct mode sends audio to Deepgram and transcript context to the selected
Anthropic or OpenAI endpoint. Credentials are stored by the phone app and
transmitted only to the selected service as authentication. Testing setup sends
synthetic audio and text. Optional Worker mode sends audio and transcript context
to the configured, allowlisted Worker. Demo mode makes no provider requests.
Cue's mic starts off. Audio is not retained by Cue; recent session transcripts
are kept on the phone and can be cleared in settings.

On G2: review the privacy gate, start with no keys, test and save valid keys for
each provider, try one invalid key and one unavailable Worker, and confirm the
right setup hint appears. Verify no mic capture occurs during setup validation.
