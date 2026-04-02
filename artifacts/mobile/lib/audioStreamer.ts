/**
 * Audio capture + ephemeral streaming.
 *
 * Delegates to EphemeralMic which provides two file-free capture paths:
 *   iOS native build: AVAudioEngine.inputNode.installTap() — raw PCM frames
 *     delivered in memory via a callback. No AVAudioRecorder. No file I/O.
 *   Web / Expo Go preview: Web Audio API (ScriptProcessorNode) — PCM frames
 *     captured in-browser memory. No file I/O.
 *
 * Streams base64-encoded PCM Float32LE audio chunks (~2 s) to the API server.
 * Rolling in-memory buffer holds at most ~10 s of chunks in RAM.
 * On stopCapture() the buffer is cleared immediately.
 * No files written. No AsyncStorage. No DB.
 */

import { EphemeralMic, AudioChunkEvent, StreamStatus } from "@/modules/ephemeral-mic";
import { audioBuffer, AudioChunkData } from "./audioBuffer";

// Re-export StreamStatus as StreamingStatus for backwards-compat with screen components
export type StreamingStatus = StreamStatus;

export interface StreamerCallbacks {
  onStatusChange: (status: StreamingStatus) => void;
  /** Fired once when the first chunk arrives — provides the ephemeral session ID.
   *  Open any per-session connections (e.g. SSE transcript stream) here. */
  onSessionStart?: (sessionId: string) => void;
  onChunkStreamed: (chunk: AudioChunkData) => void;
  onError: (error: string) => void;
  onMeteringUpdate: (db: number) => void;
}

let sessionActive = false;
let activeCallbacks: StreamerCallbacks | null = null;
let apiBaseUrl = "";
let sessionStartFired = false;

export async function startCapture(
  cbs: StreamerCallbacks,
  apiBase: string
): Promise<void> {
  if (sessionActive) return;

  activeCallbacks = cbs;
  apiBaseUrl = apiBase;
  sessionActive = true;
  sessionStartFired = false;

  const granted = await EphemeralMic.requestPermission();
  if (!granted) {
    sessionActive = false;
    cbs.onStatusChange("error");
    cbs.onError("Microphone permission denied");
    return;
  }

  const started = await EphemeralMic.startCapture(
    (chunkEvent: AudioChunkEvent) => {
      // Fire onSessionStart exactly once with the session's ephemeral ID
      if (!sessionStartFired) {
        sessionStartFired = true;
        activeCallbacks?.onSessionStart?.(chunkEvent.sessionId);
      }

      const chunk: AudioChunkData = {
        sessionId: chunkEvent.sessionId,
        sequenceNumber: chunkEvent.sequenceNumber,
        base64Pcm: chunkEvent.base64Pcm,
        sampleRate: chunkEvent.sampleRate,
        channels: chunkEvent.channels,
        encoding: chunkEvent.encoding,
        durationMs: chunkEvent.durationMs,
        timestamp: chunkEvent.timestamp,
      };
      audioBuffer.push(chunk);
      activeCallbacks?.onChunkStreamed(chunk);
      void streamChunk(chunk);
    },
    ({ db }) => {
      activeCallbacks?.onMeteringUpdate(db);
    },
    (status) => {
      // status is StreamStatus which equals StreamingStatus — no cast needed
      activeCallbacks?.onStatusChange(status);
    },
    (msg) => {
      activeCallbacks?.onError(msg);
      activeCallbacks?.onStatusChange("error");
    }
  );

  if (!started) {
    sessionActive = false;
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
        base64Pcm: chunk.base64Pcm,
        sampleRate: chunk.sampleRate,
        channels: chunk.channels,
        encoding: chunk.encoding,
        durationMs: chunk.durationMs,
        timestamp: chunk.timestamp,
      }),
    });
  } catch {
    // Non-fatal — chunk is in rolling buffer
  }
}

export async function stopCapture(): Promise<void> {
  sessionActive = false;
  sessionStartFired = false;

  await EphemeralMic.stopCapture();

  // Clear the in-memory rolling buffer
  audioBuffer.clear();

  if (activeCallbacks) {
    activeCallbacks.onStatusChange("idle");
    activeCallbacks = null;
  }
}
