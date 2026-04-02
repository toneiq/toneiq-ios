/**
 * TranscriptSession — per-session Deepgram WebSocket + SSE client registry.
 *
 * Lifecycle:
 *  1. SSE client connects → session shell created (no Deepgram yet)
 *  2. First audio chunk arrives → Deepgram WS starts, sampleRate known
 *  3. Audio continues streaming → pending queue flushed when WS opens
 *  4. Stop / idle timeout → WS closed, SSE ended, session deleted
 *
 * Ephemeral guarantees:
 *  - Audio is never stored. PCM bytes are forwarded then released.
 *  - mip_opt_out=true: Deepgram discards audio after processing.
 *  - Transcripts held in-memory only; never written to disk or DB.
 */

import { DefaultDeepgramClient } from "@deepgram/sdk";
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

type V1Socket = Awaited<ReturnType<InstanceType<typeof DefaultDeepgramClient>["listen"]["v1"]["connect"]>>;

interface Session {
  sessionId: string;
  sseClients: Set<Response>;
  sampleRate: number;          // 0 = not yet known (no audio received)
  idleTimer: ReturnType<typeof setTimeout> | null;
  chunkCount: number;
  socket: V1Socket | null;
  deepgramStarting: boolean;   // true while connect() is in-flight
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

// ── Deepgram socket ───────────────────────────────────────────────────────────

async function startDeepgramSocket(session: Session): Promise<void> {
  if (!process.env["DEEPGRAM_API_KEY"]) throw new Error("DEEPGRAM_API_KEY is not set");
  if (session.closed || session.socket) return;

  session.deepgramStarting = true;

  // SDK v5 reads DEEPGRAM_API_KEY from env via HeaderAuthProvider
  const dg = new DefaultDeepgramClient();

  const socket = await dg.listen.v1.connect({
    model: "nova-2",
    encoding: "linear16",
    sample_rate: session.sampleRate,
    channels: 1,
    interim_results: true,
    punctuate: true,
    smart_format: true,
    // mip_opt_out=true: Deepgram immediately discards audio after transcription
    mip_opt_out: true,
  });

  session.deepgramStarting = false;

  if (session.closed) {
    try { socket.sendCloseStream({}); } catch {}
    return;
  }

  session.socket = socket;

  socket.on("open", () => {
    logger.info({ sessionId: session.sessionId }, "deepgram websocket open");
    for (const buf of session.pendingAudio) {
      try { socket.sendMedia(buf); } catch {}
    }
    session.pendingAudio = [];
    resetIdleTimer(session);
  });

  socket.on("message", (data: unknown) => {
    const msg = data as {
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
  });

  socket.on("error", (err: unknown) => {
    logger.error({ sessionId: session.sessionId, err }, "deepgram error");
    pushEvent(session, { type: "error", sessionId: session.sessionId, message: String(err) });
  });

  socket.on("close", () => {
    logger.info({ sessionId: session.sessionId }, "deepgram websocket closed");
    pushEvent(session, { type: "end", sessionId: session.sessionId });
  });
}

// ── session lifecycle ─────────────────────────────────────────────────────────

/**
 * Create a bare session shell with no Deepgram connection.
 * Deepgram starts on the first audio chunk (when sampleRate is known).
 */
function createShell(sessionId: string): Session {
  const session: Session = {
    sessionId,
    sseClients: new Set(),
    sampleRate: 0,
    idleTimer: null,
    chunkCount: 0,
    socket: null,
    deepgramStarting: false,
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
 * Creates the session shell if it doesn't exist yet so the client
 * receives all future transcript events even if audio hasn't started.
 */
export function subscribeSSE(sessionId: string, res: Response): void {
  let session = sessions.get(sessionId);
  if (!session) {
    session = createShell(sessionId);
  }

  session.sseClients.add(res);
  logger.info({ sessionId, totalClients: session.sseClients.size }, "SSE client subscribed");

  res.on("close", () => {
    session!.sseClients.delete(res);
    logger.info({ sessionId, totalClients: session!.sseClients.size }, "SSE client disconnected");
  });
}

/**
 * Forward decoded Int16LE PCM bytes to Deepgram for this session.
 * Starts the Deepgram WebSocket on first call (sampleRate now known).
 * Buffers audio while the WebSocket is still connecting.
 */
export function sendAudio(sessionId: string, int16Buffer: Buffer, sampleRate: number): void {
  let session = sessions.get(sessionId);
  if (!session) {
    session = createShell(sessionId);
  }

  // First audio chunk: now we know sampleRate, start Deepgram
  if (!session.socket && !session.deepgramStarting && !session.closed) {
    session.sampleRate = sampleRate;
    startDeepgramSocket(session).catch((err) => {
      logger.error({ sessionId, err }, "failed to connect deepgram websocket");
      pushEvent(session!, { type: "error", sessionId, message: "Transcription connection failed" });
    });
  }

  session.chunkCount += 1;

  if (session.socket) {
    try { session.socket.sendMedia(int16Buffer); } catch (err) {
      logger.warn({ sessionId, err }, "sendMedia failed");
    }
  } else {
    // Buffer until socket opens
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

  try { session.socket?.sendCloseStream({}); } catch {}

  pushEvent(session, { type: "end", sessionId });

  for (const res of session.sseClients) {
    try { res.end(); } catch {}
  }
  session.sseClients.clear();

  sessions.delete(sessionId);
  logger.info({ sessionId, chunks: session.chunkCount }, "transcript session closed");
}
