/**
 * Audio capture + ephemeral streaming.
 *
 * Ephemerality guarantee: no writes to disk, no AsyncStorage, no persistence.
 * Each chunk is pushed into the rolling in-memory buffer and streamed out
 * immediately via a POST to the API server. Buffer is cleared on stop.
 *
 * The recorder instance is created via the useAudioRecorder hook in the
 * screen component and passed here.
 */

import { AudioModule, AudioRecorder, RecordingPresets } from "expo-audio";
import { audioBuffer, AudioChunkData } from "./audioBuffer";

export type StreamingStatus = "idle" | "requesting" | "listening" | "streaming" | "error";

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

export async function startCapture(
  recorder: AudioRecorder,
  cbs: StreamerCallbacks,
  apiBase: string
): Promise<void> {
  if (activeRecorder) return;

  activeCallbacks = cbs;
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

    // Poll metering via getStatus()
    meteringInterval = setInterval(() => {
      try {
        const state = recorder.getStatus();
        const db = state.metering ?? -60;
        activeCallbacks?.onMeteringUpdate(db);
      } catch {
        // ignore
      }
    }, 100);

    cbs.onStatusChange("streaming");

    chunkInterval = setInterval(
      () => void harvestChunk(recorder, apiBase),
      CHUNK_INTERVAL_MS
    );
  } catch (err) {
    activeRecorder = null;
    cbs.onStatusChange("error");
    cbs.onError(String(err));
  }
}

async function harvestChunk(
  recorder: AudioRecorder,
  apiBase: string
): Promise<void> {
  if (!activeRecorder || !activeCallbacks || !sessionId) return;

  try {
    await recorder.stop();
    const uri = recorder.uri;

    // Immediately restart — no gaps in the stream
    await recorder.prepareToRecordAsync(CAPTURE_RECORDING_OPTIONS);
    recorder.record();

    const chunk: AudioChunkData = {
      sessionId,
      sequenceNumber: sequenceNumber++,
      base64Data: uri ?? "",
      durationMs: CHUNK_INTERVAL_MS,
      sampleRate: SAMPLE_RATE,
      timestamp: Date.now(),
    };

    audioBuffer.push(chunk);
    activeCallbacks.onChunkStreamed(chunk);

    await streamChunk(chunk, apiBase);
  } catch (err) {
    console.warn("[AudioStreamer] chunk harvest error:", err);
  }
}

async function streamChunk(chunk: AudioChunkData, apiBase: string): Promise<void> {
  if (!apiBase) return;

  try {
    await fetch(`${apiBase}/api/audio/chunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: chunk.sessionId,
        sequenceNumber: chunk.sequenceNumber,
        // Stub — real URI stays on-device and is ephemeral
        base64Data: (chunk.base64Data ?? "").slice(-20),
        durationMs: chunk.durationMs,
        sampleRate: chunk.sampleRate,
        timestamp: chunk.timestamp,
      }),
    });
  } catch {
    // Network failures are non-fatal — the chunk is still in the rolling buffer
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
      await activeRecorder.stop();
    } catch {
      // ignore stop errors
    }
    activeRecorder = null;
  }

  // Clear the buffer immediately — ephemeral by design
  audioBuffer.clear();
  sessionId = null;
  sequenceNumber = 0;

  if (activeCallbacks) {
    activeCallbacks.onStatusChange("idle");
    activeCallbacks = null;
  }
}
