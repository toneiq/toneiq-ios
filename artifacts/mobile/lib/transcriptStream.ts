/**
 * transcriptStream — SSE client for live transcript events from the API server.
 *
 * Opens a Server-Sent Events connection to /api/transcript/stream?sessionId=xxx.
 * Receives transcript events from Deepgram (via the server) in near real time.
 * Closes and cleans up the Deepgram session on the server when stopStream() is called.
 *
 * No audio passes through this path — audio goes via POST /api/audio/chunk.
 * This is receive-only: transcript text arrives here, nothing is sent back.
 */

import EventSource from "react-native-sse";
import type { TranscriptEventPayload } from "./transcriptTypes";

export { TranscriptEventPayload };

export type TranscriptCallback = (event: TranscriptEventPayload) => void;

let es: InstanceType<typeof EventSource> | null = null;
let activeSessionId: string | null = null;
let apiBase: string = "";

export function startStream(
  sessionId: string,
  base: string,
  onEvent: TranscriptCallback
): void {
  if (es) stopStream();

  activeSessionId = sessionId;
  apiBase = base;

  const url = `${base}/api/transcript/stream?sessionId=${encodeURIComponent(sessionId)}`;

  es = new EventSource(url);

  es.addEventListener("message", (e) => {
    if (!e.data) return;
    try {
      const payload = JSON.parse(e.data) as TranscriptEventPayload;
      onEvent(payload);
    } catch {
      // malformed event — ignore
    }
  });

  es.addEventListener("error", () => {
    onEvent({ type: "error", sessionId, message: "SSE connection error" });
  });
}

export function stopStream(): void {
  if (es) {
    es.close();
    es = null;
  }

  // Tell the server to close the Deepgram session and release all state
  if (activeSessionId && apiBase) {
    const sid = activeSessionId;
    const base = apiBase;
    void fetch(`${base}/api/transcript/session?sessionId=${encodeURIComponent(sid)}`, {
      method: "DELETE",
    }).catch(() => {
      // non-fatal — server idle timeout will clean up
    });
  }

  activeSessionId = null;
  apiBase = "";
}
