/**
 * A LiveKit voice agent that runs entirely on this machine.
 *
 *   mic ─► Silero VAD ─► whisper.cpp (speech to text) ─► Inkling 2 Mini on Ollama ─► Kokoro (text to speech) ─► speaker
 *                    └─► LiveKit turn detector v1-mini (end of turn, runs on the CPU)
 *
 * Every model is reached over an OpenAI-compatible HTTP API on localhost, through LiveKit's OpenAI plugin.
 * Nothing calls LiveKit Cloud or LiveKit Inference: the turn detector is pinned to the local v1-mini, and
 * interruptions use the VAD (the "adaptive" mode would call LiveKit Inference).
 *
 *   lk agent console src/main.ts          talk to it with this Mac's microphone and speakers
 *   node src/main.ts dev                  serve rooms on a local `livekit-server --dev` (LIVEKIT_URL etc.)
 *   node src/main.ts download-files       fetch the VAD and turn-detector weights ahead of time
 */
import { type JobContext, type JobProcess, ServerOptions, cli, defineAgent, inference, metrics, voice } from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import * as silero from "@livekit/agents-plugin-silero";
import { fileURLToPath } from "node:url";

const env = (name: string, fallback: string) => process.env[name] || fallback;

const STT_BASE_URL = env("STT_BASE_URL", "http://127.0.0.1:8080/v1");
const STT_MODEL = env("STT_MODEL", "large-v3-turbo"); // whisper-server ignores it; the server's loaded model is used
const TTS_BASE_URL = env("TTS_BASE_URL", "http://127.0.0.1:8880/v1");
const TTS_VOICE = env("TTS_VOICE", "af_heart");
const LLM_BASE_URL = env("LLM_BASE_URL", "http://127.0.0.1:11434/v1");
const LLM_MODEL = env("LLM_MODEL", "inkling-2-mini:26b-a5b-nvfp4");

const INSTRUCTIONS = `You are a friendly voice assistant running entirely on the user's own computer.
Your words are spoken aloud, so reply in one or two short sentences of plain speech:
no markdown, lists, emoji or symbols that can't be read aloud.`;

const log = (...parts: unknown[]) => console.log("[local-agent]", ...parts);
const ms = (n: number | undefined) => (n === undefined ? "?" : `${Math.round(n)} ms`);

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },

  entry: async (ctx: JobContext) => {
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      // One request per utterance (the session cuts the audio at the VAD's end of speech) to whisper-server.
      stt: new openai.STT({ useRealtime: false, model: STT_MODEL, baseURL: STT_BASE_URL, apiKey: "local" }),
      llm: new openai.LLM({
        model: LLM_MODEL,
        baseURL: LLM_BASE_URL,
        apiKey: "local",
        // Inkling reasons before answering by default (hundreds of tokens per reply); "none" keeps a turn to about a second.
        reasoningEffort: "none",
      }),
      tts: new openai.TTS({
        model: "kokoro",
        voice: TTS_VOICE as openai.TTSVoices, // Kokoro's voice names (af_heart, am_adam, ...) aren't in OpenAI's list
        baseURL: TTS_BASE_URL,
        apiKey: "local",
      }),
      turnHandling: {
        turnDetection: new inference.TurnDetector({ version: "v1-mini" }),
        interruption: { mode: "vad" },
      },
    });

    session.on(voice.AgentSessionEventTypes.UserInputTranscribed, (ev) => {
      if (ev.isFinal) log(`user: ${ev.transcript.trim()}`);
    });
    session.on(voice.AgentSessionEventTypes.ConversationItemAdded, (ev) => {
      if (ev.item.type === "message" && ev.item.role === "assistant") log(`agent: ${ev.item.textContent ?? ""}`);
    });
    session.on(voice.AgentSessionEventTypes.MetricsCollected, ({ metrics: m }: { metrics: metrics.AgentMetrics }) => {
      switch (m.type) {
        case "eou_metrics":
          log(`turn: end of turn after ${ms(m.endOfUtteranceDelayMs)} of silence, transcript ready after ${ms(m.transcriptionDelayMs)}`);
          break;
        case "stt_metrics":
          if (m.durationMs > 0) log(`stt: ${ms(m.durationMs)} for ${ms(m.audioDurationMs)} of audio`);
          break;
        case "llm_metrics":
          log(`llm: first token ${ms(m.ttftMs)}, ${m.completionTokens} tokens in ${ms(m.durationMs)}`);
          break;
        case "tts_metrics":
          log(`tts: first audio ${ms(m.ttfbMs)}, ${ms(m.audioDurationMs)} of speech`);
          break;
      }
    });
    session.on(voice.AgentSessionEventTypes.Error, (ev) => log("error:", ev.error));

    await session.start({ agent: new voice.Agent({ instructions: INSTRUCTIONS }), room: ctx.room });
    await ctx.connect();
    session.generateReply({ instructions: "Greet the user in one short sentence." });
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
}
