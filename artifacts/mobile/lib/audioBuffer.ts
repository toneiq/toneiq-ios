/**
 * In-memory rolling audio buffer.
 *
 * Ephemerality guarantee: no writes to disk, no AsyncStorage, no file system.
 * All data lives in RAM only. Chunks beyond the 10-second window are dropped.
 * The buffer is fully cleared on stopCapture().
 *
 * ChunkData contains metering samples (dBFS values at 10 Hz) — no audio files,
 * no file URIs, no raw PCM data written anywhere.
 */

export interface AudioChunkData {
  sessionId: string;
  sequenceNumber: number;
  /** Array of dBFS metering samples (one per ~100 ms, i.e. 10 Hz). */
  meteringDb: number[];
  durationMs: number;
  /** Metering sample rate in Hz (samples per second). */
  sampleRate: number;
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
