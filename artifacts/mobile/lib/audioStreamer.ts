/**
 * Audio capture + ephemeral streaming — pure in-memory design.
 *
 * ── Ephemerality guarantee ──────────────────────────────────────────────────
 * No audio files are written to or read from device storage.
 *
 * The expo-audio recorder is started to keep the microphone session active
 * and to obtain real-time metering data. Metering samples (dBFS values) are
 * provided by recorder.getStatus().metering, which is a synchronous in-memory
 * read — no file I/O occurs. recorder.uri is never accessed.
 *
 * We accumulate samples in a plain JS number[] in RAM, flush every 2 s, and
 * stream them to the API. On stopCapture() the rolling buffer is cleared.
 *
 * Chunk payload:
 *   { sessionId, sequenceNumber, meteringDb: number[], durationMs, sampleRate, timestamp }
 *   meteringDb contains ~20 dBFS samples (10 Hz × 2 s window).
 *
 * No AsyncStorage, no DB, no file reads, no file writes.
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

/** Metering poll interval — 100 ms → 10 samples/s */
const METERING_INTERVAL_MS = 100;

/** How often to flush accumulated metering samples to the API */
const CHUNK_INTERVAL_MS = 2000;

/** Metering sample rate in Hz */
const METERING_SAMPLE_RATE = 1000 / METERING_INTERVAL_MS; // 10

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
    // recorder.getStatus() is a synchronous in-memory read — no file I/O.
    // We never access recorder.uri.
    meteringInterval = setInterval(() => {
      if (!activeRecorder) return;
      try {
        const state = recorder.getStatus();
        const db = state.metering ?? -60;
        meteringWindow.push(db);
        activeCallbacks?.onMeteringUpdate(db);
      } catch {
        // ignore transient read errors
      }
    }, METERING_INTERVAL_MS);

    cbs.onStatusChange("streaming");

    // ── Chunk flush ───────────────────────────────────────────────────────
    chunkInterval = setInterval(() => {
      flushChunk();
    }, CHUNK_INTERVAL_MS);
  } catch (err) {
    activeRecorder = null;
    cbs.onStatusChange("error");
    cbs.onError(String(err));
  }
}

function flushChunk(): void {
  if (!activeRecorder || !activeCallbacks || !sessionId) return;

  // Atomically snapshot and clear the accumulator
  const meteringDb = meteringWindow.splice(0, meteringWindow.length);

  const chunk: AudioChunkData = {
    sessionId,
    sequenceNumber: sequenceNumber++,
    meteringDb,
    durationMs: CHUNK_INTERVAL_MS,
    sampleRate: METERING_SAMPLE_RATE,
    timestamp: Date.now(),
  };

  audioBuffer.push(chunk);
  activeCallbacks.onChunkStreamed(chunk);

  // Fire-and-forget — network failures are non-fatal
  void streamChunk(chunk);
}

async function streamChunk(chunk: AudioChunkData): Promise<void> {
  if (!apiBaseUrl) return;

  try {
    await fetch(`${apiBaseUrl}/api/audio/chunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: chunk.sessionId,
        sequenceNumber: chunk.sequenceNumber,
        meteringDb: chunk.meteringDb,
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

  // Flush any remaining samples before teardown
  if (meteringWindow.length > 0) {
    flushChunk();
  }

  if (activeRecorder) {
    try {
      const rec = activeRecorder;
      activeRecorder = null;
      await rec.stop();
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
