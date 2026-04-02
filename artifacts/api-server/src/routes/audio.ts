import { Router, type IRouter } from "express";
import { ReceiveAudioChunkBody } from "@workspace/api-zod";
import { sendAudio } from "../lib/transcriptSession";

const router: IRouter = Router();

/**
 * Convert a base64-encoded PCM Float32LE buffer to PCM Int16LE.
 * Deepgram's linear16 encoding expects signed 16-bit integers.
 * Raw audio bytes are processed and immediately released — never stored.
 */
function float32Base64ToInt16Buffer(base64Pcm: string): Buffer {
  const raw = Buffer.from(base64Pcm, "base64");
  const float32Array = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const int16Array = new Int16Array(float32Array.length);
  for (let i = 0; i < float32Array.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32Array[i]));
    int16Array[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
  }
  return Buffer.from(int16Array.buffer);
}

router.post("/audio/chunk", (req, res) => {
  const result = ReceiveAudioChunkBody.safeParse(req.body);
  if (!result.success) {
    res.status(400).json({ error: "Invalid request body", issues: result.error.issues });
    return;
  }

  const { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp, base64Pcm } =
    result.data;

  req.log.info(
    { sessionId, sequenceNumber, sampleRate, channels, encoding, durationMs, timestamp },
    "audio chunk received"
  );

  // Decode and convert Float32LE → Int16LE, then forward to Deepgram.
  // The Int16 buffer is sent immediately and not retained after this call.
  // base64Pcm is never logged.
  try {
    const int16Buffer = float32Base64ToInt16Buffer(base64Pcm);
    sendAudio(sessionId, int16Buffer, sampleRate);
  } catch (err) {
    req.log.error({ sessionId, err }, "failed to forward audio to transcription");
  }

  res.json({ received: true, sequenceNumber });
});

export default router;
