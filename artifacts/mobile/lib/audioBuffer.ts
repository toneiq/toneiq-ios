/**
 * In-memory rolling audio buffer.
 *
 * Ephemerality guarantee: no writes to disk, no AsyncStorage, no file system.
 * All data lives in RAM only. Chunks beyond the 10-second window are dropped.
 * The buffer is fully cleared on stopCapture().
 *
 * ChunkData contains base64-encoded PCM Float32LE audio frames, captured
 * in-memory via AVAudioEngine tap (iOS native) or Web Audio API (web).
 * No file URIs, no file reads, no file writes at any point.
 */

export interface AudioChunkData {
  sessionId: string;
  sequenceNumber: number;
  /** Base64-encoded PCM Float32LE audio samples (raw microphone frames). */
  base64Pcm: string;
  sampleRate: number;
  channels: number;
  encoding: "pcm_f32le";
  durationMs: number;
  timestamp: number;
}

export class RollingAudioBuffer {
  private buffer: AudioChunkData[] = [];
  private readonly maxDurationMs: number;
  private totalDurationMs: number = 0;

  constructor(maxDurationMs: number = 10_000) {
    this.maxDurationMs = maxDurationMs;
  }

  push(chunk: AudioChunkData): void {
    this.buffer.push(chunk);
    this.totalDurationMs += chunk.durationMs;

    while (this.totalDurationMs > this.maxDurationMs && this.buffer.length > 0) {
      const dropped = this.buffer.shift()!;
      this.totalDurationMs -= dropped.durationMs;
    }
  }

  getChunks(): ReadonlyArray<AudioChunkData> {
    return this.buffer;
  }

  getCount(): number {
    return this.buffer.length;
  }

  getTotalDurationMs(): number {
    return this.totalDurationMs;
  }

  clear(): void {
    this.buffer = [];
    this.totalDurationMs = 0;
  }
}

export const audioBuffer = new RollingAudioBuffer(10_000);
