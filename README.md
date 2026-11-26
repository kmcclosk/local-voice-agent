# Local voice agent

A [LiveKit Agents](https://docs.livekit.io/agents/) voice agent (Node, TypeScript) that runs entirely on one Mac. Every model
runs locally and nothing is sent to a cloud service: no LiveKit Cloud, no LiveKit Inference, no hosted speech or language
model.

```
mic ─► Silero VAD ─► whisper.cpp (speech to text) ─► Inkling 2 Mini on Ollama ─► Kokoro (text to speech) ─► speaker
                 └─► LiveKit turn detector v1-mini (end of turn, on the CPU)
```

| Part | What runs it | Where |
|---|---|---|
| Voice activity | Silero VAD (`@livekit/agents-plugin-silero`) | in the agent |
| End of turn | LiveKit turn detector `v1-mini` | in the agent (a shared CPU process) |
| Speech to text | [whisper.cpp](https://github.com/ggml-org/whisper.cpp) `whisper-server`, `large-v3-turbo` | `127.0.0.1:8080` |
| Language model | [Inkling 2 Mini](https://thinkingmachines.ai/news/inkling-2-mini/) (`inkling-2-mini:26b-a5b-nvfp4`, MLX) on [Ollama](https://ollama.com/library/inkling-2-mini) | `127.0.0.1:11434` |
| Text to speech | [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) (CPU image, in Docker) | `127.0.0.1:8880` |
| Media server | `livekit-server --dev` (only for `dev` and the headless test) | `127.0.0.1:7880` |

The agent reaches all three models through OpenAI-compatible HTTP APIs, using LiveKit's OpenAI plugin with a local `baseURL`
([src/main.ts](src/main.ts)). Three settings keep it local and fast:

- **`TurnDetector({ version: "v1-mini" })`**. The full `v1` model is served by LiveKit Inference.
- **`interruption: { mode: "vad" }`**. In dev mode the SDK otherwise turns on adaptive interruption handling, which also
  calls LiveKit Inference.
- **`reasoningEffort: "none"`** on the language model. Inkling reasons before every answer by default: a five-word
  reply took 313 tokens by default and 75 with `"none"`. Even at `"none"` it does some hidden reasoning (the model card
  says the lowest setting "does not fully disable reasoning").

## Requirements

- An Apple Silicon Mac with at least 32 GB of memory (Inkling alone needs about 22 GB). Built and tested on an M5 Max with 128 GB.
- Node 24+ and pnpm. Node runs the TypeScript directly.
- `brew install ollama whisper-cpp livekit livekit-cli`, plus Docker Desktop for Kokoro.
- Ollama 0.40.17 or later (the Inkling model requires it).
- About 22 GB of downloads: the Inkling model (20 GB), the whisper model (1.6 GB) and the Kokoro image.

## Run it

```bash
pnpm install
pnpm download-files   # the VAD and turn-detector weights
pnpm servers          # starts Ollama, whisper-server, Kokoro and livekit-server (downloading models the first time)
pnpm console          # talk to it with your microphone and speakers (lk agent console src/main.ts)
```

In the console: `m` mutes the microphone, `ctrl+t` switches to typing, `q` quits. macOS asks for microphone access
the first time.

`pnpm servers` only starts what isn't already answering, and writes logs to `.logs/`. `scripts/stop-servers.sh`
stops them again (add `--all` to stop Ollama too).

### Without a microphone

```bash
pnpm dev                                   # the agent, serving rooms on the local livekit-server
pnpm test "What is a good name for a black cat?"
```

[scripts/headless-test.ts](scripts/headless-test.ts) joins a room as a user and waits for the agent's greeting to end.
It then speaks the question with macOS `say`, records the spoken reply to `out/reply.wav` (`afplay out/reply.wav`), and
prints how long the reply took to start. The agent's log has the transcript, the reply and per-step timings
(`[local-agent]` lines).

## Configuration

Everything has a local default. Override any of these in the environment (see [.env.example](.env.example)):
`STT_BASE_URL`, `STT_MODEL`, `TTS_BASE_URL`, `TTS_VOICE` (a [Kokoro voice](https://github.com/remsky/Kokoro-FastAPI),
for example `af_heart` or `am_adam`), `LLM_BASE_URL` and `LLM_MODEL`. Any server with the same OpenAI-compatible API
can stand in for one of the defaults.

## How fast it is

Measured with `pnpm test` on an M5 Max (128 GB), from the end of the user's question to the first sound of the reply:

| Run | Question | Reply starts after |
|---|---|---|
| 1 | "Hi! Can you tell me a fun fact about octopuses?" | 5.4 s |
| 2 | "What is a good name for a black cat?" | 4.7 s |

Where the time goes, from the agent's log:

| Step | Time |
|---|---|
| Silence before the turn detector ends the turn | ~0.75 s |
| whisper.cpp transcribing the question | 0.16–0.19 s |
| Inkling's first token | 1.8–1.9 s |
| Kokoro's first audio (it makes a whole sentence at a time) | 1.8–2.5 s |

The language model and text to speech are most of the wait. Ideas for making it faster:

- **Faster text to speech.** Docker on macOS can't use the GPU, so Kokoro runs on the CPU inside a Linux VM.
  [MLX-Audio](https://github.com/Blaizzy/mlx-audio) runs Kokoro on the Apple GPU. Point `TTS_BASE_URL` at it if its
  server returns raw 24 kHz PCM (`response_format: "pcm"`), which the plugin requests.
- **Shorter first sentences.** Text to speech starts once the first sentence is complete, so a short opening sentence
  starts the voice sooner.
- **A smaller or non-reasoning language model** for the voice turn.

## Files

| File | What it does |
|---|---|
| [src/main.ts](src/main.ts) | The agent: the session's VAD, speech to text, language model, text to speech and turn handling, plus a log line per step |
| [scripts/start-servers.sh](scripts/start-servers.sh) | Starts the four local servers; the Kokoro image is pinned by digest |
| [scripts/stop-servers.sh](scripts/stop-servers.sh) | Stops them |
| [scripts/headless-test.ts](scripts/headless-test.ts) | The end-to-end test without a microphone |

## Notes

- The first version of this project was written by Inkling 2 Mini itself, running locally in the [pi](https://pi.dev)
  coding agent. It set up all the servers and found the `reasoningEffort` option, then got stuck debugging the test
  harness. The code here is a cleaned-up rewrite.
- `node src/main.ts dev` warns that dev mode is deprecated in favour of `lk agent dev`. Both work.

## License

[MIT](LICENSE). The models have their own licenses: Inkling 2 Mini and Kokoro are Apache 2.0, the whisper
model is MIT, and the LiveKit turn detector uses the [LiveKit Model License](https://huggingface.co/livekit/turn-detector/blob/main/LICENSE).
