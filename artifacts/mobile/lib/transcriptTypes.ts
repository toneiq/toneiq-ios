export interface TranscriptEventPayload {
  type: "connected" | "transcript" | "error" | "end";
  sessionId: string;
  text?: string;
  isFinal?: boolean;
  message?: string;
}

export interface TranscriptSegment {
  text: string;
  isFinal: boolean;
  timestamp: number;
}
