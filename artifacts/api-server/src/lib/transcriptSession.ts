/**
 * TranscriptSession — per-session Deepgram WebSocket + SSE client registry.
 *
 * Ephemeral guarantees:
 *  - Audio is never stored. PCM bytes are forwarded to Deepgram then released.
 *  - mip_opt_out=true on every connection: Deepgram discards audio after processing.
 *  - Transcript events are held only in-memory; never written to disk or DB.
 *  - Session is destroyed on idle timeout or explicit close.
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
const AUDIO_QUEUE_MAX = 50; // max buffered chunks before socket is open

interface Session {
  sessionId: string;
  sseClients: Set<Response>;
  sampleRate: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  chunkCount: number;
  // The V1Socket from Deepgram SDK v5 (async connect)
  socket: Awaited<ReturnType<InstanceType<typeof DefaultDeepgramClient>["listen"]["v1"]["connect"]>> | null;
  // Audio buffered while the socket is still connecting
  pendingAudio: Buffer[];
  closed: boolean;
}

const sessions = new Map<string, Session>();

function pushEvent(session: Session, event: TranscriptEvent): void {
  const payload = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of session.sseClients) {
    try {
      res.write(payload);
    } catch {
      session.sseClients.delete(res);
    }
  }
}

function resetIdleTimer(session: Session): void {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    logger.info({ sessionId: session.sessionId }, "transcript session idle timeout — closing");
    closeSession(session.sessionId);
  }, IDLE_TIMEOUT_MS);
}

async function buildDeepgramSocket(session: Session): Promise<void> {
  if (!process.env["DEEPGRAM_API_KEY"]) throw new Error("DEEPGRAM_API_KEY is not set");

  // SDK v5: reads DEEPGRAM_API_KEY from env automatically via HeaderAuthProvider
  const dg = new DefaultDeepgramClient();

  const socket = await dg.listen.v1.connect({
    model: "nova-2",
    encoding: "linear16",
    sample_rate: session.sampleRate,
    channels: 1,
    interim_results: true,
    punctuate: true,
    smart_format: true,
    // Opt out of Deepgram's Model Improvement Partnership Program.
    // Audio is discarded immediately after transcription.
    mip_opt_out: true,
  });

  if (session.closed) {
    // Session was closed while we were connecting
    try { socket.sendCloseStream({}); } catch {}
    return;
  }

  session.socket = socket;

  socket.on("open", () => {
    logger.info({ sessionId: session.sessionId }, "deepgram websocket open");
    // Flush any audio that arrived while connecting
    for (const buf of session.pendingAudio) {
      try { socket.sendMedia(buf); } catch {}
    }
    session.pendingAudio = [];
    resetIdleTimer(session);
  });

  socket.on("message", (data: unknown) => {
    // data is already parsed JSON from the SDK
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

function createSession(sessionId: string, sampleRate: number): Session {
  const session: Session = {
    sessionId,
    sseClients: new Set(),
    sampleRate,
    idleTimer: null,
    chunkCount: 0,
    socket: null,
    pendingAudio: [],
    closed: false,
  };

  sessions.set(sessionId, session);

  buildDeepgramSocket(session).catch((err) => {
    logger.error({ sessionId, err }, "failed to connect deepgram websocket");
    pushEvent(session, { type: "error", sessionId, message: "Transcription connection failed" });
  });

  resetIdleTimer(session);
  logger.info({ sessionId, sampleRate }, "transcript session created");
  return session;
}

export function getOrCreateSession(sessionId: string, sampleRate: number): Session {
  const existing = sessions.get(sessionId);
  if (existing) {
    resetIdleTimer(existing);
    return existing;
  }
  return createSession(sessionId, sampleRate);
}

/**
 * Forward decoded Int16LE PCM bytes to Deepgram for this session.
 * If the WebSocket is not yet open, buffers the chunk until it is.
 * The buffer is sent and immediately released — not retained.
 */
export function sendAudio(sessionId: string, int16Buffer: Buffer, sampleRate: number): void {
  const session = getOrCreateSession(sessionId, sampleRate);
  session.chunkCount += 1;

  if (session.socket) {
    try {
      session.socket.sendMedia(int16Buffer);
    } catch (err) {
      logger.warn({ sessionId, err }, "sendMedia failed");
    }
  } else {
    // Buffer until socket opens (cap to prevent unbounded growth)
    if (session.pendingAudio.length < AUDIO_QUEUE_MAX) {
      session.pendingAudio.push(int16Buffer);
    }
  }

  resetIdleTimer(session);
}

/**
 * Register an SSE response object for this session.
 * Transcript events will be pushed to it until the session closes.
 */
export function subscribeSSE(sessionId: string, res: Response): void {
  const session = sessions.get(sessionId);
  if (!session) {
    res.write(`data: ${JSON.stringify({ type: "error", sessionId, message: "session not found" })}\n\n`);
    return;
  }
  session.sseClients.add(res);
  logger.info({ sessionId, totalClients: session.sseClients.size }, "SSE client subscribed");

  res.on("close", () => {
    session.sseClients.delete(res);
    logger.info({ sessionId, totalClients: session.sseClients.size }, "SSE client disconnected");
  });
}

export function closeSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (!session) return;

  session.closed = true;
  if (session.idleTimer) clearTimeout(session.idleTimer);

  session.pendingAudio = [];

  try {
    session.socket?.sendCloseStream({});
  } catch {}

  pushEvent(session, { type: "end", sessionId });

  for (const res of session.sseClients) {
    try { res.end(); } catch {}
  }
  session.sseClients.clear();

  sessions.delete(sessionId);
  logger.info({ sessionId, chunks: session.chunkCount }, "transcript session closed");
}
