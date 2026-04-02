/**
 * EphemeralMic — JavaScript interface for in-memory PCM microphone capture.
 *
 * iOS native build: delegates to EphemeralMicModule (AVAudioEngine tap).
 *   → File-free: AVAudioEngine.inputNode.installTap() delivers PCM frames
 *     directly in memory. No AVAudioRecorder, no file I/O.
 *
 * Expo Go / web fallback: uses Web Audio API (ScriptProcessorNode).
 *   → Also file-free: Web Audio operates entirely in browser memory.
 *
 * No files are created or read in either path.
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

export type StreamStatus = "idle" | "listening" | "streaming" | "error";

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
// ─────────────────────────────────────────────────────────────────────────────
function makeNativeImpl(): EphemeralMicInterface | null {
  if (Platform.OS !== "ios") return null;
  try {
    // requireNativeModule throws if the module isn't compiled in (e.g. Expo Go)
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { requireNativeModule } = require("expo-modules-core") as typeof import("expo-modules-core");
    const mod = requireNativeModule("EphemeralMic");

    // Active listener subscriptions for the current capture session.
    // Stored so they can be removed on stopCapture() to prevent listener leaks.
    let subs: Array<{ remove(): void }> = [];

    return {
      async requestPermission() {
        return mod.requestPermission() as Promise<boolean>;
      },
      async startCapture(onChunk, onMetering, onStatus, onError) {
        // Remove any leftover subscriptions from a previous session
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
        // Remove all listeners — prevents duplicate callbacks on restart
        subs.forEach((s) => s.remove());
        subs = [];
      },
    };
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Web Audio API fallback (works in Expo Go web preview and browsers)
// ─────────────────────────────────────────────────────────────────────────────
function makeWebImpl(): EphemeralMicInterface {
  let ctx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let analyser: AnalyserNode | null = null;
  let stream: MediaStream | null = null;
  let accumulator: Float32Array[] = [];
  let chunkTimer: ReturnType<typeof setInterval> | null = null;
  let sessionId = "";
  let seq = 0;

  const CHUNK_INTERVAL_MS = 2000;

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
        onStatus("requesting" as StreamStatus);
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        ctx = new AudioContext();
        source = ctx.createMediaStreamSource(stream);
        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        processor = ctx.createScriptProcessor(4096, 1, 1);

        source.connect(analyser);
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
          for (const chunk of accumulator) {
            merged.set(chunk, offset);
            offset += chunk.length;
          }
          accumulator = [];

          const sampleRate = ctx?.sampleRate ?? 44100;
          const durationMs = (totalLength / sampleRate) * 1000;

          const bytes = new Uint8Array(merged.buffer);
          let binary = "";
          for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
          const base64Pcm = btoa(binary);

          onChunk({
            sessionId,
            sequenceNumber: seq++,
            base64Pcm,
            sampleRate,
            channels: 1,
            encoding: "pcm_f32le",
            durationMs,
            timestamp: Date.now(),
          });
        }, CHUNK_INTERVAL_MS);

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
      analyser?.disconnect();
      stream?.getTracks().forEach((t) => t.stop());
      await ctx?.close();
      ctx = null; source = null; processor = null; analyser = null; stream = null;
      accumulator = [];
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Export the best available implementation
// ─────────────────────────────────────────────────────────────────────────────
export const EphemeralMic: EphemeralMicInterface =
  makeNativeImpl() ?? makeWebImpl();

export default EphemeralMic;
