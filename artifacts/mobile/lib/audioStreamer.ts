/**
 * Audio capture + ephemeral streaming.
 *
 * Ephemerality guarantee:
 * - Audio is recorded into a short-lived OS temp file.
 * - Immediately after each chunk is harvested:
 *   1. The file is read into memory as base64.
 *   2. The file is DELETED via expo-file-system before any await returns.
 *   3. The base64 payload is sent to the API server and discarded.
 *   4. The rolling buffer holds only the last ~10 s of chunks in RAM.
 * - On stopCapture() the rolling buffer is cleared.
 * - No AsyncStorage, no DB, no user-facing file system writes.
 *
 * The recorder instance is created via the useAudioRecorder hook in the
 * screen component and passed here so the hook rules are satisfied.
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

const CHUNK_INTERVAL_MS = 2000;
const SAMPLE_RATE = 44100;

let activeRecorder: AudioRecorder | null = null;
let sessionId: string | null = null;
let sequenceNumber = 0;
let chunkInterval: ReturnType<typeof setInterval> | null = null;
let meteringInterval: ReturnType<typeof setInterval> | null = null;
let activeCallbacks: StreamerCallbacks | null = null;
let apiBaseUrl = "";
let harvesting = false;

export async function startCapture(
  recorder: AudioRecorder,
  cbs: StreamerCallbacks,
  apiBase: string
): Promise<void> {
  if (activeRecorder) return;

  activeCallbacks = cbs;
  apiBaseUrl = apiBase;
  sequenceNumber = 0;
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

    meteringInterval = setInterval(() => {
      try {
        const state = recorder.getStatus();
        const db = state.metering ?? -60;
        activeCallbacks?.onMeteringUpdate(db);
      } catch {
        // ignore metering read errors
      }
    }, 100);

    cbs.onStatusChange("streaming");

    chunkInterval = setInterval(() => {
      void harvestChunk(recorder);
    }, CHUNK_INTERVAL_MS);
  } catch (err) {
    activeRecorder = null;
    cbs.onStatusChange("error");
    cbs.onError(String(err));
  }
}

async function harvestChunk(recorder: AudioRecorder): Promise<void> {
  if (!activeRecorder || !activeCallbacks || !sessionId) return;
  if (harvesting) return; // guard against overlap
  harvesting = true;

  try {
    // Stop to flush the current segment to its temp file
    await recorder.stop();
    const fileUri = recorder.uri;

    // Immediately restart — minimises the gap in the live stream
    await recorder.prepareToRecordAsync(CAPTURE_RECORDING_OPTIONS);
    recorder.record();

    if (!fileUri) {
      harvesting = false;
      return;
    }

    // ── Ephemerality critical section ───────────────────────────────
    // 1. Read raw bytes as base64 into RAM
    const chunkFile = new File(fileUri);
    const base64Data = await chunkFile.base64();

    // 2. Delete the temp file immediately — nothing persists on-device
    chunkFile.delete();
    // ────────────────────────────────────────────────────────────────

    const chunk: AudioChunkData = {
      sessionId,
      sequenceNumber: sequenceNumber++,
      base64Data,
      durationMs: CHUNK_INTERVAL_MS,
      sampleRate: SAMPLE_RATE,
      timestamp: Date.now(),
    };

    audioBuffer.push(chunk);
    activeCallbacks.onChunkStreamed(chunk);

    // Fire-and-forget — network failures are non-fatal
    void streamChunk(chunk);
  } catch (err) {
    console.warn("[AudioStreamer] chunk harvest error:", err);
  } finally {
    harvesting = false;
  }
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
        base64Data: chunk.base64Data,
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

  if (activeRecorder) {
    try {
      const rec = activeRecorder;
      activeRecorder = null; // clear before await so re-entry is prevented
      await rec.stop();

      // Clean up any final temp file written on stop
      const finalUri = rec.uri;
      if (finalUri) {
        try {
          new File(finalUri).delete();
        } catch {
          // already deleted or doesn't exist
        }
      }
    } catch {
      // ignore stop errors
    }
  }

  // Clear in-memory buffer — ephemeral by design
  audioBuffer.clear();
  sessionId = null;
  sequenceNumber = 0;
  harvesting = false;

  if (activeCallbacks) {
    activeCallbacks.onStatusChange("idle");
    activeCallbacks = null;
  }
}
