import React, { useState, useRef, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  Platform,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useColors } from "@/hooks/useColors";
import { MicButton } from "@/components/MicButton";
import { WaveformVisualizer } from "@/components/WaveformVisualizer";
import { StatusBadge } from "@/components/StatusBadge";
import { TranscriptView } from "@/components/TranscriptView";
import {
  startCapture,
  stopCapture,
  StreamingStatus,
} from "@/lib/audioStreamer";
import { audioBuffer } from "@/lib/audioBuffer";
import { startStream, stopStream } from "@/lib/transcriptStream";
import type { TranscriptSegment } from "@/lib/transcriptTypes";

const API_BASE = process.env.EXPO_PUBLIC_DOMAIN
  ? `https://${process.env.EXPO_PUBLIC_DOMAIN}`
  : "";

export default function HomeScreen() {
  const colors = useColors();
  const insets = useSafeAreaInsets();

  const [status, setStatus] = useState<StreamingStatus>("idle");
  const [metering, setMetering] = useState<number>(-60);
  const [chunksStreamed, setChunksStreamed] = useState(0);
  const [bufferDurationMs, setBufferDurationMs] = useState(0);

  // Transcript state
  const [finalSegments, setFinalSegments] = useState<TranscriptSegment[]>([]);
  const [interimText, setInterimText] = useState("");

  const chunksRef = useRef(0);

  const isActive = status === "listening" || status === "streaming";

  const handlePress = useCallback(async () => {
    if (isActive) {
      // Stop audio capture then close the SSE + Deepgram session
      await stopCapture();
      stopStream();

      chunksRef.current = 0;
      setChunksStreamed(0);
      setBufferDurationMs(0);
      setMetering(-60);
      setInterimText("");
      setFinalSegments([]);
    } else {
      chunksRef.current = 0;
      setFinalSegments([]);
      setInterimText("");

      await startCapture(
        {
          onStatusChange: (s) => setStatus(s),

          // Fires on the first chunk — sessionId is now known → open SSE
          onSessionStart: (sessionId) => {
            startStream(sessionId, API_BASE, (event) => {
              if (event.type === "transcript" && event.text) {
                if (event.isFinal) {
                  setFinalSegments((prev) => [
                    ...prev,
                    { text: event.text!, isFinal: true, timestamp: Date.now() },
                  ]);
                  setInterimText("");
                } else {
                  setInterimText(event.text);
                }
              }
            });
          },

          onChunkStreamed: () => {
            chunksRef.current += 1;
            setChunksStreamed(chunksRef.current);
            setBufferDurationMs(audioBuffer.getTotalDurationMs());
          },
          onError: (err) => {
            console.warn("Audio error:", err);
            setStatus("error");
          },
          onMeteringUpdate: (db) => setMetering(db),
        },
        API_BASE
      );
    }
  }, [isActive]);

  const topPad = Platform.OS === "web" ? 67 : insets.top;
  const botPad = Platform.OS === "web" ? 34 : insets.bottom;

  return (
    <View
      style={[
        styles.container,
        {
          backgroundColor: colors.background,
          paddingTop: topPad,
          paddingBottom: botPad + 24,
        },
      ]}
    >
      <View style={styles.header}>
        <Text style={[styles.wordmark, { color: colors.foreground }]}>EPHEMERAL</Text>
        <Text style={[styles.tagline, { color: colors.mutedForeground }]}>
          nothing is saved
        </Text>
      </View>

      <View style={styles.visualizerContainer}>
        <WaveformVisualizer isActive={isActive} metering={metering} />
      </View>

      <View style={styles.transcriptContainer}>
        <TranscriptView segments={finalSegments} interimText={interimText} />
      </View>

      <View style={styles.center}>
        <MicButton
          isActive={isActive}
          onPress={handlePress}
          disabled={status === "requesting"}
        />
      </View>

      <View style={styles.footer}>
        <StatusBadge
          status={status}
          chunksStreamed={chunksStreamed}
          bufferDurationMs={bufferDurationMs}
        />
        {status === "idle" && (
          <Text style={[styles.hint, { color: colors.mutedForeground }]}>
            tap to begin
          </Text>
        )}
        {status === "error" && (
          <Text style={[styles.errorText, { color: colors.destructive }]}>
            check microphone permissions
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    alignItems: "center",
    justifyContent: "space-between",
  },
  header: {
    alignItems: "center",
    paddingTop: 32,
    gap: 4,
  },
  wordmark: {
    fontSize: 13,
    fontFamily: "Inter_700Bold",
    letterSpacing: 6,
  },
  tagline: {
    fontSize: 11,
    fontFamily: "Inter_400Regular",
    letterSpacing: 2,
    fontStyle: "italic",
  },
  visualizerContainer: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    width: "100%",
    paddingHorizontal: 24,
  },
  transcriptContainer: {
    width: "100%",
    paddingHorizontal: 24,
    paddingBottom: 8,
  },
  center: {
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 24,
  },
  footer: {
    alignItems: "center",
    gap: 16,
    paddingBottom: 8,
  },
  hint: {
    fontSize: 13,
    fontFamily: "Inter_400Regular",
    letterSpacing: 1.5,
    fontStyle: "italic",
  },
  errorText: {
    fontSize: 13,
    fontFamily: "Inter_400Regular",
    textAlign: "center",
  },
});
