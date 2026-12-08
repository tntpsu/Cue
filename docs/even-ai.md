# Even AI custom agent spike

[Even's Custom Agent guide](https://support.evenrealities.com/hc/en-us/articles/18505639031055-Custom-Agent-Setup-Guide)
documents bearer-authenticated, phone-reachable JSON routes at
`/v1/models` and `/v1/chat/completions`. Even transcribes the wake-word
question and sends its text, not raw G2 audio or Cue's live session transcript.
This can offer a separate, one-shot conversation coach. It cannot replace Cue's
continuous listening, speaker attribution or in-plugin controls.

The local protocol spike tests the two routes and returns a labeled fixture,
with no LLM, tools, session storage or access to Cue's phone-side keys. Run
`CUE_AGENT_TOKEN=<strong-token> npm run agent:spike` on the host. It listens on
loopback by default. To test from the phone, explicitly set `CUE_AGENT_HOST` to
the host IP on your private LAN or tailnet, then add its full
`/v1/chat/completions` URL and token in Even AI's Custom Agent settings.
Do not expose it to the public Internet. Check Save and one Hey Even round trip
on G2, then switch back to Even Agent to restore its built-in voice commands.

A production adapter would need separately provisioned server-side credentials,
consent for sending questions to a provider, timeouts/rate limits, and a decision
on whether to persist follow-up context. Nothing here enables those behaviors.
