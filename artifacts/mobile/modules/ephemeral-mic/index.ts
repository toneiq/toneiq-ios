/**
 * EphemeralMic — JavaScript interface for in-memory PCM microphone capture.
 *
 * iOS native development build:
 *   Uses EphemeralMicModule (AVAudioEngine.inputNode.installTap) for true
 *   file-free PCM capture. No AVAudioRecorder. No disk I/O.
 *
 * Web / Expo Go preview fallback:
 *   Uses Web Audio API (ScriptProcessorNode) when running in a browser context.
 *   NOT valid for native iOS runtime — native iOS will fail explicitly if the
 *   native module is unavailable (see makeNativeImpl guard below).
 *
 * Nothing is written to device storage in either path.
 */

import { Platform } from "react-native";

export interface AudioChunkEvent {
  sessionId: string;
  sequenceNumber: number;
  base64Pcm: string;
  sampleRate: number;
  channels: number;
  encoding: "pcm_f32le";
  durationMs: number;
  timestamp: number;
}

export interface MeteringEvent {
  db: number;
}

export type StreamStatus = "idle" | "requesting" | "listening" | "streaming" | "error";

export interface EphemeralMicInterface {
  requestPermission(): Promise<boolean>;
  startCapture(
    onChunk: (e: AudioChunkEvent) => void,
    onMetering: (e: MeteringEvent) => void,
    onStatus: (status: StreamStatus) => void,
    onError: (msg: string) => void
  ): Promise<boolean>;
  stopCapture(): Promise<void>;
}

// ─────────────────────────────────────────────────────────────────────────────
// Native iOS implementation (development build only)
// Returns the native implementation if the compiled module is available.
// Returns null if running in Expo Go (where requireNativeModule throws).
// ─────────────────────────────────────────────────────────────────────────────
function makeNativeImpl(): EphemeralMicInterface | null {
  if (Platform.OS !== "ios") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requireNativeModule } = require("expo-modules-core") as typeof import("expo-modules-core");
    const mod = requireNativeModule("EphemeralMic");

    // Subscriptions for the active capture session.
    // Stored here and removed on stopCapture() to prevent listener leaks
    // when the user starts and stops capture multiple times.
    let subs: Array<{ remove(): void }> = [];

    return {
      async requestPermission() {
        return mod.requestPermission() as Promise<boolean>;
      },

      async startCapture(onChunk, onMetering, onStatus, onError) {
        // Clean up any leftover subs from the previous session
        subs.forEach((s) => s.remove());
        subs = [];

        subs.push(mod.addListener("onAudioChunk", onChunk));
        subs.push(mod.addListener("onMeteringUpdate", (e: MeteringEvent) => onMetering(e)));
        subs.push(mod.addListener("onStatusChange", (e: { status: StreamStatus }) => onStatus(e.status)));
        subs.push(mod.addListener("onError", (e: { message: string }) => onError(e.message)));

        const ok = await (mod.startCapture() as Promise<boolean>);
        if (!ok) {
          subs.forEach((s) => s.remove());
          subs = [];
        }
        return ok;
      },

      async stopCapture() {
        await (mod.stopCapture() as Promise<boolean>);
        subs.forEach((s) => s.remove());
        subs = [];
      },
    };
  } catch {
    // Native module not compiled in (e.g. Expo Go). Return null so the
    // caller can decide what to do — on native iOS this is a hard failure.
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Web Audio API implementation (Expo Go / browser preview only)
// Browser APIs (navigator.mediaDevices, AudioContext) are not available in
// native React Native iOS runtime. This path is only valid when Platform.OS
// is "web" or when running inside a Chromium-based Expo Go web preview.
// ─────────────────────────────────────────────────────────────────────────────
function makeWebImpl(): EphemeralMicInterface {
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let stream: MediaStream | null = null;
  let accumulator: Float32Array[] = [];
  let chunkTimer: ReturnType<typeof setInterval> | null = null;
  let sessionId = "";
  let seq = 0;

  const CHUNK_MS = 2000;

  return {
    async requestPermission() {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());
        return true;
      } catch {
        return false;
      }
    },

    async startCapture(onChunk, onMetering, onStatus, onError) {
      try {
        onStatus("requesting");
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        ctx = new AudioContext();
        source = ctx.createMediaStreamSource(stream);
        processor = ctx.createScriptProcessor(4096, 1, 1);

        source.connect(processor);
        processor.connect(ctx.destination);

        sessionId = Date.now().toString();
        seq = 0;
        accumulator = [];

        processor.onaudioprocess = (e) => {
          const inputData = e.inputBuffer.getChannelData(0);
          accumulator.push(new Float32Array(inputData));

          let sum = 0;
          for (let i = 0; i < inputData.length; i++) sum += inputData[i] * inputData[i];
          const rms = Math.sqrt(sum / inputData.length);
          const db = 20 * Math.log10(Math.max(rms, 1e-7));
          onMetering({ db });
        };

        onStatus("listening");

        chunkTimer = setInterval(() => {
          if (accumulator.length === 0) return;
          const totalLength = accumulator.reduce((n, a) => n + a.length, 0);
          const merged = new Float32Array(totalLength);
          let offset = 0;
          for (const chunk of accumulator) { merged.set(chunk, offset); offset += chunk.length; }
          accumulator = [];

          const sampleRate = ctx?.sampleRate ?? 44100;
          const durationMs = (totalLength / sampleRate) * 1000;
          const bytes = new Uint8Array(merged.buffer);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);

          onChunk({
            sessionId,
            sequenceNumber: seq++,
            base64Pcm: btoa(binary),
            sampleRate,
            channels: 1,
            encoding: "pcm_f32le",
            durationMs,
            timestamp: Date.now(),
          });
        }, CHUNK_MS);

        onStatus("streaming");
        return true;
      } catch (err) {
        onError(String(err));
        onStatus("error");
        return false;
      }
    },

    async stopCapture() {
      if (chunkTimer) { clearInterval(chunkTimer); chunkTimer = null; }
      processor?.disconnect();
      source?.disconnect();
      stream?.getTracks().forEach((t) => t.stop());
      await ctx?.close();
      ctx = null; source = null; processor = null; stream = null;
      accumulator = [];
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime selection
//
// iOS native dev build → native module (EphemeralMicModule.swift)
// iOS Expo Go / web   → explicit error (native module unavailable on iOS)
// Web (Platform.OS === "web") → Web Audio API fallback
// ─────────────────────────────────────────────────────────────────────────────
function buildImpl(): EphemeralMicInterface {
  const native = makeNativeImpl();
  if (native) return native;

  // On native iOS, fail explicitly rather than silently falling back to
  // Web Audio APIs which are not available in the React Native runtime.
  if (Platform.OS === "ios") {
    const fail = async (label: string): Promise<never> => {
      throw new Error(
        `EphemeralMic: native module unavailable on iOS. ` +
        `Run a development build to enable native PCM capture. (called: ${label})`
      );
    };
    return {
      requestPermission: () => fail("requestPermission"),
      startCapture: () => fail("startCapture"),
      stopCapture: () => fail("stopCapture"),
    };
  }

  // Web / Expo Go web preview
  return makeWebImpl();
}

export const EphemeralMic: EphemeralMicInterface = buildImpl();
export default EphemeralMic;
