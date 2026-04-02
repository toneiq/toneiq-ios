import { Router, type IRouter } from "express";
import { ReceiveAudioChunkBody } from "@workspace/api-zod";

const router: IRouter = Router();

router.post("/audio/chunk", (req, res) => {
  const result = ReceiveAudioChunkBody.safeParse(req.body);
  if (!result.success) {
    res.status(400).json({ error: "Invalid request body", issues: result.error.issues });
    return;
  }

  const { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp } =
    result.data;

  req.log.info(
    { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp },
    "audio chunk received — discarding immediately (ephemeral)"
  );

  // base64Pcm is intentionally not logged — it contains audio data
  res.json({ received: true, sequenceNumber });
});

export default router;
