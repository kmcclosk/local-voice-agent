/**
 * End-to-end test without a microphone: joins a room on the local `livekit-server --dev` as a user, waits for the
 * agent's greeting to finish, speaks a question (macOS `say`), and records the agent's spoken reply.
 *
 *   pnpm test ["What should I cook tonight?"]     (NODE_ENV=production quiets the RTC debug log)
 *
 * Needs the servers from scripts/start-servers.sh and the agent running in dev mode (`pnpm dev`).
 * Prints the time from the end of the question to the first sound of the reply, and writes the reply to out/reply.wav.
 */
import {
  AudioFrame, AudioSource, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource,
} from "@livekit/rtc-node";
import type { RemoteTrack } from "@livekit/rtc-node";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const QUESTION = process.argv[2] ?? "Hi! Can you tell me a fun fact about octopuses?";
const URL = process.env.LIVEKIT_URL ?? "ws://127.0.0.1:7880";
const API_KEY = process.env.LIVEKIT_API_KEY ?? "devkey";
const API_SECRET = process.env.LIVEKIT_API_SECRET ?? "secret";
const RATE = 16_000; // what `say` writes and what we publish
const OUT_RATE = 24_000; // what we read the agent's audio at
const FRAME_MS = 10;
const LOUD = 300; // RMS of a 16-bit frame above which we count it as speech
const QUIET_MS = 1500; // this much quiet after speech ends a reply
const TIMEOUT_MS = 90_000;

const startedAt = Date.now();
const elapsed = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
const say = (...parts: unknown[]) => console.log(`[${elapsed()}]`, ...parts);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A room-join token for the dev server, signed here (HS256) so the test needs no extra package. */
function token(room: string, identity: string): string {
  const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({
    iss: API_KEY, sub: identity, nbf: now, exp: now + 600,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true },
  })}`;
  return `${body}.${createHmac("sha256", API_SECRET).update(body).digest("base64url")}`;
}

/** The question as 16 kHz mono 16-bit samples, spoken by macOS. */
function speak(text: string): Int16Array {
  const path = join(mkdtempSync(join(tmpdir(), "lva-")), "question.wav");
  execFileSync("say", ["-o", path, `--data-format=LEI16@${RATE}`, text]);
  const wav = readFileSync(path);
  let at = 12;
  while (at + 8 <= wav.length) {
    const id = wav.toString("ascii", at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === "data") return new Int16Array(wav.buffer.slice(wav.byteOffset + at + 8, wav.byteOffset + at + 8 + size));
    at += 8 + size + (size % 2);
  }
  throw new Error("no data chunk in the WAV from `say`");
}

const rms = (s: Int16Array) => {
  let sum = 0;
  for (const v of s) sum += v * v;
  return s.length ? Math.sqrt(sum / s.length) : 0;
};

function wavFile(samples: Int16Array[], rate: number): Buffer {
  const data = Buffer.concat(samples.map((s) => Buffer.from(s.buffer, s.byteOffset, s.byteLength)));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0); h.writeUInt32LE(36 + data.length, 4); h.write("WAVE", 8);
  h.write("fmt ", 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write("data", 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Everything the agent says, frame by frame, with when it arrived. */
const heard: { at: number; samples: Int16Array; loud: boolean }[] = [];
let lastLoudAt = 0;

async function listen(track: RemoteTrack) {
  for await (const frame of new AudioStream(track, { sampleRate: OUT_RATE, numChannels: 1 })) {
    const loud = rms(frame.data) > LOUD;
    const at = Date.now();
    if (loud) lastLoudAt = at;
    heard.push({ at, samples: new Int16Array(frame.data), loud });
  }
}

/** Waits until the agent has spoken (after `since`) and then been quiet for QUIET_MS. Returns its first loud frame's time. */
async function agentTurn(since: number, limitMs: number): Promise<number> {
  const deadline = Date.now() + limitMs;
  let first: number | undefined;
  while (Date.now() < deadline) {
    first ??= heard.find((f) => f.loud && f.at >= since)?.at;
    if (first !== undefined && Date.now() - lastLoudAt >= QUIET_MS) return first;
    await sleep(50);
  }
  throw new Error(first === undefined ? "the agent didn't speak" : "the agent didn't stop speaking");
}

async function main() {
  const question = speak(QUESTION);
  const roomName = `test-${Date.now()}`;
  const room = new Room();
  let agentTrack: Promise<void> | undefined;
  const subscribed = new Promise<void>((resolve) => {
    room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      say(`hearing ${participant.identity}`);
      agentTrack = listen(track).catch(() => {});
      resolve();
    });
  });

  await room.connect(URL, token(roomName, "tester")); // subscribes to the agent's audio automatically
  say(`joined ${roomName}; waiting for the agent`);
  const source = new AudioSource(RATE, 1, 200);
  await room.localParticipant!.publishTrack(
    LocalAudioTrack.createAudioTrack("mic", source),
    new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
  );

  await Promise.race([subscribed, sleep(30_000).then(() => { throw new Error("no agent joined (is `pnpm dev` running?)"); })]);
  const greetingAt = await agentTurn(0, 30_000);
  say(`greeting took ${((lastLoudAt - greetingAt) / 1000).toFixed(1)}s to say; asking: "${QUESTION}"`);

  // Speak in real time: 0.5 s of silence, the question, then 2 s of silence so the VAD sees the turn end.
  const perFrame = (RATE * FRAME_MS) / 1000;
  const pcm = new Int16Array(RATE / 2 + question.length + RATE * 2);
  pcm.set(question, RATE / 2);
  const questionEndsAt = Date.now() + ((RATE / 2 + question.length) / RATE) * 1000;
  const t0 = Date.now();
  for (let i = 0; i < pcm.length; i += perFrame) {
    const chunk = pcm.subarray(i, i + perFrame);
    const frame = new AudioFrame(new Int16Array(chunk), RATE, 1, chunk.length);
    await source.captureFrame(frame);
    const due = t0 + ((i + perFrame) / RATE) * 1000;
    if (due > Date.now()) await sleep(due - Date.now());
  }

  const replyAt = await agentTurn(questionEndsAt, 45_000);
  const reply = heard.filter((f) => f.at >= replyAt - 100).map((f) => f.samples);
  mkdirSync("out", { recursive: true });
  writeFileSync("out/reply.wav", wavFile(reply, OUT_RATE));
  const replySeconds = reply.reduce((n, s) => n + s.length, 0) / OUT_RATE;
  say(`end of question → first sound of reply: ${((replyAt - questionEndsAt) / 1000).toFixed(2)}s`);
  say(`reply: ${replySeconds.toFixed(1)}s of audio in out/reply.wav (play it with: afplay out/reply.wav)`);

  await source.close();
  await room.disconnect();
  await Promise.race([agentTrack, sleep(1000)]);
}

const timer = setTimeout(() => {
  say(`timed out after ${TIMEOUT_MS / 1000}s`);
  process.exit(1);
}, TIMEOUT_MS);

main().then(
  () => { clearTimeout(timer); process.exit(0); },
  (err: unknown) => { say("failed:", err instanceof Error ? err.message : err); process.exit(1); },
);
