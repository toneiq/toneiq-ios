/**
 * TranscriptSession — per-session Deepgram WebSocket + SSE client registry.
 *
 * Uses native Node.js WebSocket (v21+) instead of the Deepgram SDK wrapper,
 * which has an auth-header injection bug in SDK v5 ReconnectingWebSocket.
 *
 * Lifecycle:
 *  1. SSE client connects → session shell created (no Deepgram yet)
 *  2. First audio chunk arrives → Deepgram WS starts, sampleRate known
 *  3. Audio continues streaming → pending queue flushed when WS opens
 *  4. Stop / idle timeout → WS closed, SSE ended, session deleted
 *
 * Ephemeral guarantees:
 *  - Audio is never stored. PCM bytes are forwarded then released.
 *  - Transcripts held in-memory only; never written to disk or DB.
 */

import type { Response } from "express";
import { logger } from "./logger";

export interface TranscriptEvent {
  type: "transcript" | "error" | "end";
  sessionId: string;
  text?: string;
  isFinal?: boolean;
  message?: string;
}

const IDLE_TIMEOUT_MS = 15_000;
const AUDIO_QUEUE_MAX = 50;

const DEEPGRAM_WS_BASE = "wss://api.deepgram.com/v1/listen";

interface Session {
  sessionId: string;
  sseClients: Set<Response>;
  sampleRate: number;         // 0 = not yet known
  idleTimer: ReturnType<typeof setTimeout> | null;
  chunkCount: number;
  ws: WebSocket | null;
  wsStarting: boolean;        // true while WS is connecting
  pendingAudio: Buffer[];
  closed: boolean;
}

const sessions = new Map<string, Session>();

// ── helpers ───────────────────────────────────────────────────────────────────

function pushEvent(session: Session, event: TranscriptEvent): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of session.sseClients) {
    try { res.write(payload); } catch { session.sseClients.delete(res); }
  }
}

function resetIdleTimer(session: Session): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    logger.info({ sessionId: session.sessionId }, "transcript session idle timeout — closing");
    closeSession(session.sessionId);
  }, IDLE_TIMEOUT_MS);
}

// ── Deepgram WebSocket ────────────────────────────────────────────────────────

function startDeepgramSocket(session: Session): void {
  const apiKey = process.env["DEEPGRAM_API_KEY"];
  if (!apiKey) {
    pushEvent(session, { type: "error", sessionId: session.sessionId, message: "DEEPGRAM_API_KEY not set" });
    return;
  }
  if (session.closed || session.ws || session.wsStarting) return;

  session.wsStarting = true;

  const params = new URLSearchParams({
    model: "nova-2",
    encoding: "linear16",
    sample_rate: String(session.sampleRate),
    channels: "1",
    interim_results: "true",
    punctuate: "true",
    smart_format: "true",
  });

  const url = `${DEEPGRAM_WS_BASE}?${params.toString()}`;
  logger.info({ sessionId: session.sessionId, url }, "opening deepgram websocket");

  // Use native Node.js WebSocket (available since Node 21)
  const ws = new WebSocket(url, {
    headers: { Authorization: `Token ${apiKey}` },
  } as unknown as string[]);

  ws.addEventListener("open", () => {
    if (session.closed) { ws.close(); return; }
    logger.info({ sessionId: session.sessionId }, "deepgram websocket open");
    session.ws = ws;
    session.wsStarting = false;

    // Flush any audio that arrived while we were connecting
    for (const buf of session.pendingAudio) {
      try { ws.send(buf); } catch {}
    }
    session.pendingAudio = [];
    resetIdleTimer(session);
  });

  ws.addEventListener("message", (event: MessageEvent) => {
    try {
      const msg = JSON.parse(event.data as string) as {
        type?: string;
        is_final?: boolean;
        channel?: { alternatives?: Array<{ transcript?: string }> };
      };

      if (msg.type !== "Results") return;

      const text = msg.channel?.alternatives?.[0]?.transcript ?? "";
      const isFinal = msg.is_final ?? false;

      if (!text) return;

      pushEvent(session, { type: "transcript", sessionId: session.sessionId, text, isFinal });
      logger.info({ sessionId: session.sessionId, isFinal, length: text.length }, "transcript event");
    } catch (err) {
      logger.warn({ sessionId: session.sessionId, err }, "failed to parse deepgram message");
    }
  });

  ws.addEventListener("error", (event: Event) => {
    const msg = (event as ErrorEvent).message ?? "WebSocket error";
    logger.error({ sessionId: session.sessionId, msg }, "deepgram websocket error");
    pushEvent(session, { type: "error", sessionId: session.sessionId, message: msg });
  });

  ws.addEventListener("close", (event: CloseEvent) => {
    logger.info(
      { sessionId: session.sessionId, code: event.code, reason: event.reason },
      "deepgram websocket closed"
    );
    session.ws = null;
    session.wsStarting = false;
    if (!session.closed) {
      pushEvent(session, { type: "end", sessionId: session.sessionId });
    }
  });
}

// ── session lifecycle ─────────────────────────────────────────────────────────

function createShell(sessionId: string): Session {
  const session: Session = {
    sessionId,
    sseClients: new Set(),
    sampleRate: 0,
    idleTimer: null,
    chunkCount: 0,
    ws: null,
    wsStarting: false,
    pendingAudio: [],
    closed: false,
  };
  sessions.set(sessionId, session);
  resetIdleTimer(session);
  logger.info({ sessionId }, "transcript session shell created");
  return session;
}

/**
 * Register an SSE response for this session.
 * Creates the session shell if needed so the client receives all future events.
 */
export function subscribeSSE(sessionId: string, res: Response): void {
  let session = sessions.get(sessionId);
  if (!session) session = createShell(sessionId);

  session.sseClients.add(res);
  logger.info({ sessionId, totalClients: session.sseClients.size }, "SSE client subscribed");

  res.on("close", () => {
    session!.sseClients.delete(res);
    logger.info({ sessionId, totalClients: session!.sseClients.size }, "SSE client disconnected");
  });
}

/**
 * Forward decoded Int16LE PCM bytes to Deepgram.
 * Starts the Deepgram WebSocket on first call (sampleRate now known).
 * Buffers audio while the WebSocket is still connecting.
 */
export function sendAudio(sessionId: string, int16Buffer: Buffer, sampleRate: number): void {
  let session = sessions.get(sessionId);
  if (!session) session = createShell(sessionId);

  if (!session.ws && !session.wsStarting && !session.closed) {
    session.sampleRate = sampleRate;
    startDeepgramSocket(session);
  }

  session.chunkCount += 1;

  if (session.ws && session.ws.readyState === WebSocket.OPEN) {
    try { session.ws.send(int16Buffer); } catch (err) {
      logger.warn({ sessionId, err }, "sendMedia failed");
    }
  } else {
    if (session.pendingAudio.length < AUDIO_QUEUE_MAX) {
      session.pendingAudio.push(int16Buffer);
    }
  }

  resetIdleTimer(session);
}

export function closeSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;

  session.closed = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.pendingAudio = [];

  // Send Deepgram CloseStream and close the WS
  if (session.ws && session.ws.readyState === WebSocket.OPEN) {
    try { session.ws.send(JSON.stringify({ type: "CloseStream" })); } catch {}
    try { session.ws.close(); } catch {}
  }

  pushEvent(session, { type: "end", sessionId });

  for (const res of session.sseClients) {
    try { res.end(); } catch {}
  }
  session.sseClients.clear();

  sessions.delete(sessionId);
  logger.info({ sessionId, chunks: session.chunkCount }, "transcript session closed");
}
