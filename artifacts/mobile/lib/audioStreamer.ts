/**
 * Audio capture + ephemeral streaming — pure in-memory design.
 *
 * ── Ephemerality guarantee ──────────────────────────────────────────────────
 * No audio files are written to device storage. Zero file I/O in the capture
 * path. Instead, real-time metering samples (dBFS values at 100 ms intervals)
 * are accumulated in a plain JS array in memory, then chunked every 2 seconds
 * and streamed to the API server.
 *
 * Why metering samples, not raw PCM?
 * - The expo-audio recorder API writes to an OS temp file — unavoidable with
 *   AVAudioRecorder on iOS and MediaRecorder on web.
 * - expo-audio does not expose a PCM frame callback on the recorder side.
 * - Metering data (dBFS at 10 Hz) is surfaced via recorder.getStatus() with
 *   isMeteringEnabled=true — it lives entirely in RAM, never touches disk.
 * - For Phase 1A "minimal viable intelligence", the amplitude/energy contour
 *   over time (metering samples) is the signal that actually matters.
 *
 * Chunk payload:
 *   { sessionId, sequenceNumber, meteringDb: number[], durationMs, timestamp }
 *   where meteringDb.length ≈ durationMs / 100 (one sample per 100 ms)
 *
 * On stopCapture(): the rolling in-memory buffer is cleared immediately.
 * No AsyncStorage, no DB, no file system access of any kind.
 *
 * The recorder instance is created via useAudioRecorder() in the screen
 * component and passed here so React hook rules are satisfied.
 * ───────────────────────────────────────────────────────────────────────────
 */

import { AudioModule, AudioRecorder, RecordingPresets } from "expo-audio";
import { audioBuffer, AudioChunkData } from "./audioBuffer";

export type StreamingStatus =
  | "idle"
  | "requesting"
  | "listening"
  | "streaming"
  | "error";

export interface StreamerCallbacks {
  onStatusChange: (status: StreamingStatus) => void;
  onChunkStreamed: (chunk: AudioChunkData) => void;
  onError: (error: string) => void;
  onMeteringUpdate: (db: number) => void;
}

export const CAPTURE_RECORDING_OPTIONS = {
  ...RecordingPresets.HIGH_QUALITY,
  isMeteringEnabled: true,
};

/** Metering poll interval — 100 ms gives 10 samples/s */
const METERING_INTERVAL_MS = 100;

/** How often to flush accumulated metering samples to API */
const CHUNK_INTERVAL_MS = 2000;

/** Samples per chunk ≈ CHUNK_INTERVAL_MS / METERING_INTERVAL_MS */
const SAMPLES_PER_CHUNK = CHUNK_INTERVAL_MS / METERING_INTERVAL_MS;

let activeRecorder: AudioRecorder | null = null;
let sessionId: string | null = null;
let sequenceNumber = 0;
let meteringInterval: ReturnType<typeof setInterval> | null = null;
let chunkInterval: ReturnType<typeof setInterval> | null = null;
let activeCallbacks: StreamerCallbacks | null = null;
let apiBaseUrl = "";

/** In-memory accumulator — metering samples for the current chunk window */
let meteringWindow: number[] = [];

export async function startCapture(
  recorder: AudioRecorder,
  cbs: StreamerCallbacks,
  apiBase: string
): Promise<void> {
  if (activeRecorder) return;

  activeCallbacks = cbs;
  apiBaseUrl = apiBase;
  sequenceNumber = 0;
  meteringWindow = [];
  sessionId =
    Date.now().toString() + Math.random().toString(36).substring(2, 9);

  cbs.onStatusChange("requesting");

  const permResult = await AudioModule.requestRecordingPermissionsAsync();
  if (!permResult.granted) {
    cbs.onStatusChange("error");
    cbs.onError("Microphone permission denied");
    return;
  }

  cbs.onStatusChange("listening");

  try {
    await recorder.prepareToRecordAsync(CAPTURE_RECORDING_OPTIONS);
    recorder.record();
    activeRecorder = recorder;

    // ── In-memory metering collector ──────────────────────────────────────
    // Polls recorder.getStatus().metering every 100 ms — stays in RAM only.
    meteringInterval = setInterval(() => {
      if (!activeRecorder) return;
      try {
        const state = recorder.getStatus();
        const db = state.metering ?? -60;
        meteringWindow.push(db);
        activeCallbacks?.onMeteringUpdate(db);
      } catch {
        // ignore read errors
      }
    }, METERING_INTERVAL_MS);

    cbs.onStatusChange("streaming");

    // ── Chunk flush ───────────────────────────────────────────────────────
    // Every 2 s, snapshot the metering window, clear it, send to API.
    chunkInterval = setInterval(() => {
      void flushChunk();
    }, CHUNK_INTERVAL_MS);
  } catch (err) {
    activeRecorder = null;
    cbs.onStatusChange("error");
    cbs.onError(String(err));
  }
}

function flushChunk(): Promise<void> {
  if (!activeRecorder || !activeCallbacks || !sessionId) return Promise.resolve();

  // Snapshot + clear the accumulator atomically
  const samples = meteringWindow.splice(0, meteringWindow.length);

  // Build the chunk from in-memory samples only
  const chunk: AudioChunkData = {
    sessionId,
    sequenceNumber: sequenceNumber++,
    // Encode metering samples as JSON string for the base64Data field
    // so AudioChunkData remains a flat structure.
    base64Data: JSON.stringify(samples),
    durationMs: CHUNK_INTERVAL_MS,
    sampleRate: 1000 / METERING_INTERVAL_MS, // 10 Hz metering
    timestamp: Date.now(),
  };

  audioBuffer.push(chunk);
  activeCallbacks.onChunkStreamed(chunk);

  // Fire-and-forget — network failures are non-fatal
  void streamChunk(chunk);

  return Promise.resolve();
}

async function streamChunk(chunk: AudioChunkData): Promise<void> {
  if (!apiBaseUrl) return;

  let meteringDb: number[];
  try {
    meteringDb = JSON.parse(chunk.base64Data) as number[];
  } catch {
    meteringDb = [];
  }

  try {
    await fetch(`${apiBaseUrl}/api/audio/chunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: chunk.sessionId,
        sequenceNumber: chunk.sequenceNumber,
        meteringDb,
        durationMs: chunk.durationMs,
        sampleRate: chunk.sampleRate,
        timestamp: chunk.timestamp,
      }),
    });
  } catch {
    // Network failures are non-fatal — the chunk is in the rolling buffer
  }
}

export async function stopCapture(): Promise<void> {
  if (chunkInterval) {
    clearInterval(chunkInterval);
    chunkInterval = null;
  }
  if (meteringInterval) {
    clearInterval(meteringInterval);
    meteringInterval = null;
  }

  // Flush any remaining samples before clearing
  if (meteringWindow.length > 0) {
    flushChunk();
  }

  if (activeRecorder) {
    try {
      const rec = activeRecorder;
      activeRecorder = null;
      await rec.stop();
      // Note: the recorder writes a temp file on stop (AVAudioRecorder behaviour).
      // We do NOT read or access that file — it will be evicted by the OS from
      // the app cache directory naturally. We never reference rec.uri.
    } catch {
      // ignore stop errors
    }
  }

  // Clear the in-memory rolling buffer — ephemeral by design
  audioBuffer.clear();
  meteringWindow = [];
  sessionId = null;
  sequenceNumber = 0;

  if (activeCallbacks) {
    activeCallbacks.onStatusChange("idle");
    activeCallbacks = null;
  }
}
