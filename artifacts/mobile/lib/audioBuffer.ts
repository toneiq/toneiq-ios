/**
 * In-memory rolling audio buffer.
 *
 * Ephemerality guarantee: no writes to disk, no AsyncStorage.
 * Chunks beyond the window are dropped immediately.
 */

export interface AudioChunkData {
  sessionId: string;
  sequenceNumber: number;
  base64Data: string;
  durationMs: number;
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
