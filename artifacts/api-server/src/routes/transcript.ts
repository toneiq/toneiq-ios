/**
 * GET /api/transcript/stream?sessionId=xxx
 *
 * Server-Sent Events endpoint. The mobile client opens this connection when
 * capture starts and receives live transcript events as they arrive from
 * Deepgram. Events are pushed in-memory only — no transcript is written to
 * disk or database.
 *
 * DELETE /api/transcript/session?sessionId=xxx
 *
 * Closes the Deepgram WebSocket and cleans up all session state for the given
 * sessionId. Called by the mobile client on stopCapture().
 */

import { Router, type IRouter } from "express";
import { subscribeSSE, closeSession, getOrCreateSession } from "../lib/transcriptSession";

const router: IRouter = Router();

router.get("/transcript/stream", (req, res) => {
  const sessionId = req.query["sessionId"] as string | undefined;
  if (!sessionId) {
    res.status(400).json({ error: "sessionId query parameter is required" });
    return;
  }

  // SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  // Send a heartbeat immediately so the client knows the connection is live
  res.write(`data: ${JSON.stringify({ type: "connected", sessionId })}\n\n`);

  req.log.info({ sessionId }, "SSE transcript client connected");

  subscribeSSE(sessionId, res);

  // Keep-alive ping every 20s to prevent proxy/load-balancer timeouts
  const ping = setInterval(() => {
    try {
      res.write(": ping\n\n");
    } catch {
      clearInterval(ping);
    }
  }, 20_000);

  req.on("close", () => {
    clearInterval(ping);
    req.log.info({ sessionId }, "SSE transcript client disconnected");
  });
});

router.delete("/transcript/session", (req, res) => {
  const sessionId = req.query["sessionId"] as string | undefined;
  if (!sessionId) {
    res.status(400).json({ error: "sessionId query parameter is required" });
    return;
  }
  closeSession(sessionId);
  req.log.info({ sessionId }, "transcript session closed via client request");
  res.json({ closed: true, sessionId });
});

export default router;
