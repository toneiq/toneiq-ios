import { Router, type IRouter } from "express";

const router: IRouter = Router();

router.post("/audio/chunk", (req, res) => {
  const { sessionId, sequenceNumber, timestamp } = req.body as {
    sessionId: string;
    sequenceNumber: number;
    timestamp: number;
  };

  req.log.info(
    { sessionId, sequenceNumber, timestamp },
    "audio chunk received — discarding immediately (ephemeral)"
  );

  res.json({ received: true, sequenceNumber: sequenceNumber ?? 0 });
});

export default router;
