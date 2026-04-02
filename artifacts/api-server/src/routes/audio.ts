import { Router, type IRouter } from "express";

const router: IRouter = Router();

router.post("/audio/chunk", (req, res) => {
  const { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp } =
    req.body as {
      sessionId: string;
      sequenceNumber: number;
      base64Pcm: string;
      sampleRate: number;
      channels: number;
      encoding: string;
      durationMs: number;
      timestamp: number;
    };

  req.log.info(
    { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp },
    "audio chunk received — discarding immediately (ephemeral)"
  );

  // base64Pcm is intentionally not logged — it contains audio data
  res.json({ received: true, sequenceNumber: sequenceNumber ?? 0 });
});

export default router;
