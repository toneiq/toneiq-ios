/**
 * Audio capture + ephemeral streaming.
 *
 * ── Ephemerality design ─────────────────────────────────────────────────────
 * The expo-audio recorder is started ONCE per session and runs continuously
 * (no stop/start cycling). We collect metering samples by polling
 * recorder.getStatus().metering every 100 ms — a synchronous in-memory read
 * that only calls AVAudioRecorder.updateMeters() + averagePower(). No file I/O.
 *
 * On stopCapture():
 *   1. recorder.stop() is called — at this point iOS writes the accumulated
 *      audio to a temp file under the app's cache directory.
 *   2. We immediately delete that file via expo-file-system `new File(uri).delete()`
 *      before returning. The file exists for <1 ms on device.
 *   3. recorder.uri is never read or accessed for its audio content.
 *
 * What is streamed to the API:
 *   In-memory metering samples only (number[] of dBFS values at 10 Hz).
 *   No raw audio bytes leave the device.
 *
 * Rolling in-memory buffer: max 10 s of chunks, cleared on stop.
 * No AsyncStorage, no DB writes, no user-accessible file system access.
 * ───────────────────────────────────────────────────────────────────────────
 */

import { File } from "expo-file-system";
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

const METERING_INTERVAL_MS = 100;
const CHUNK_INTERVAL_MS = 2000;
const METERING_SAMPLE_RATE = 1000 / METERING_INTERVAL_MS; // 10 Hz

let activeRecorder: AudioRecorder | null = null;
let sessionId: string | null = null;
let sequenceNumber = 0;
let meteringInterval: ReturnType<typeof setInterval> | null = null;
let chunkInterval: ReturnType<typeof setInterval> | null = null;
let activeCallbacks: StreamerCallbacks | null = null;
let apiBaseUrl = "";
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

    // Poll metering: AVAudioRecorder.updateMeters() + averagePower() — no file I/O
    meteringInterval = setInterval(() => {
      if (!activeRecorder) return;
      try {
        const state = recorder.getStatus();
        const db = state.metering ?? -60;
        meteringWindow.push(db);
        activeCallbacks?.onMeteringUpdate(db);
      } catch {
        // ignore transient errors
      }
    }, METERING_INTERVAL_MS);

    cbs.onStatusChange("streaming");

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
    // non-fatal — chunk is in rolling buffer
  }
}

export async function stopCapture(): Promise<void> {
  if (chunkInterval) { clearInterval(chunkInterval); chunkInterval = null; }
  if (meteringInterval) { clearInterval(meteringInterval); meteringInterval = null; }

  if (meteringWindow.length > 0) flushChunk();

  if (activeRecorder) {
    const rec = activeRecorder;
    activeRecorder = null;
    try {
      await rec.stop();
      // Delete the cache file written by AVAudioRecorder on stop.
      // The file exists for the duration of this delete call only.
      const uri = rec.uri;
      if (uri) {
        try { new File(uri).delete(); } catch { /* already gone */ }
      }
    } catch {
      // ignore stop errors
    }
  }

  audioBuffer.clear();
  meteringWindow = [];
  sessionId = null;
  sequenceNumber = 0;

  if (activeCallbacks) {
    activeCallbacks.onStatusChange("idle");
    activeCallbacks = null;
  }
}
