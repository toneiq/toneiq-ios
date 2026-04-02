/**
 * EphemeralMic — JavaScript bridge for in-memory PCM microphone capture.
 *
 * iOS native development build:
 *   EphemeralMicModule.swift (AVAudioEngine.inputNode.installTap) captures raw
 *   PCM Float32 frames in memory. No AVAudioRecorder. No disk I/O.
 *
 * Web / Expo Go web preview:
 *   Web Audio API (ScriptProcessorNode) — also in-memory, no file I/O.
 *   NOT suitable for native iOS runtime — see ios hard-fail guard below.
 *
 * Nothing is written to device storage in either path.
 */

import { Platform } from "react-native";
import { EventSubscription } from "expo-modules-core";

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
//
// Expo SDK 52+ (expo-modules-core 2+): the NativeModule proxy returned by
// requireNativeModule IS already an EventEmitter — mod.addListener() is the
// correct and documented API. Wrapping in `new EventEmitter(mod)` is marked
// @deprecated as of SDK 52. See expo-modules-core EventEmitter.d.ts.
//
// Returns null when the compiled module is not available (Expo Go environment).
// ─────────────────────────────────────────────────────────────────────────────
function makeNativeImpl(): EphemeralMicInterface | null {
  if (Platform.OS !== "ios") return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requireNativeModule } = require("expo-modules-core") as typeof import("expo-modules-core");
    const mod = requireNativeModule("EphemeralMic");

    // Track subscriptions so they can be removed on stopCapture().
    // Prevents duplicate event delivery when the user starts/stops multiple times.
    let subs: EventSubscription[] = [];

    return {
      async requestPermission(): Promise<boolean> {
        return mod.requestPermission() as Promise<boolean>;
      },

      async startCapture(onChunk, onMetering, onStatus, onError): Promise<boolean> {
        // Remove leftover subs from any previous session before adding new ones
        subs.forEach((s) => s.remove());
        subs = [];

        subs.push(mod.addListener("onAudioChunk", onChunk) as EventSubscription);
        subs.push(mod.addListener("onMeteringUpdate", (e: MeteringEvent) => onMetering(e)) as EventSubscription);
        subs.push(mod.addListener("onStatusChange", (e: { status: StreamStatus }) => onStatus(e.status)) as EventSubscription);
        subs.push(mod.addListener("onError", (e: { message: string }) => onError(e.message)) as EventSubscription);

        const ok = await (mod.startCapture() as Promise<boolean>);
        if (!ok) {
          subs.forEach((s) => s.remove());
          subs = [];
        }
        return ok;
      },

      async stopCapture(): Promise<void> {
        await (mod.stopCapture() as Promise<boolean>);
        subs.forEach((s) => s.remove());
        subs = [];
      },
    };
  } catch {
    // Native module not compiled in (e.g. Expo Go). Caller decides fallback.
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Web Audio API implementation (Expo Go web / browser only)
// Browser APIs (navigator.mediaDevices, AudioContext, ScriptProcessorNode) do
// NOT exist in the React Native iOS runtime. This path is valid only when
// Platform.OS === "web".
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
    async requestPermission(): Promise<boolean> {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());
        return true;
      } catch {
        return false;
      }
    },

    async startCapture(onChunk, onMetering, onStatus, onError): Promise<boolean> {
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
          onMetering({ db: 20 * Math.log10(Math.max(rms, 1e-7)) });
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

    async stopCapture(): Promise<void> {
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
// ─────────────────────────────────────────────────────────────────────────────
function buildImpl(): EphemeralMicInterface {
  const native = makeNativeImpl();
  if (native) return native;

  // On iOS without the compiled native module: fail explicitly.
  // Web Audio (AudioContext, navigator.mediaDevices) is not available in the
  // React Native iOS runtime, so silently falling back would cause errors anyway.
  if (Platform.OS === "ios") {
    const err = (label: string) => {
      throw new Error(
        `EphemeralMic: native module not available on iOS. ` +
        `Use a development build to enable PCM capture. (called: ${label})`
      );
    };
    return {
      requestPermission: () => { err("requestPermission"); return Promise.resolve(false); },
      startCapture: () => { err("startCapture"); return Promise.resolve(false); },
      stopCapture: () => { err("stopCapture"); return Promise.resolve(); },
    };
  }

  // Web / Expo Go web preview
  return makeWebImpl();
}

export const EphemeralMic: EphemeralMicInterface = buildImpl();
export default EphemeralMic;
