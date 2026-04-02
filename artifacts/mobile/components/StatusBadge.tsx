import React, { useEffect } from "react";
import { View, Text, StyleSheet } from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withRepeat,
  withTiming,
  Easing,
} from "react-native-reanimated";
import { useColors } from "@/hooks/useColors";
import { StreamingStatus } from "@/lib/audioStreamer";

interface StatusBadgeProps {
  status: StreamingStatus;
  chunksStreamed: number;
  bufferDurationMs: number;
}

const STATUS_LABELS: Record<StreamingStatus, string> = {
  idle: "STANDBY",
  requesting: "REQUESTING MIC",
  listening: "LISTENING",
  streaming: "STREAMING",
  error: "ERROR",
};

const STATUS_COLORS: Record<string, string> = {
  idle: "#606060",
  requesting: "#f0a500",
  listening: "#00ff88",
  streaming: "#00ff88",
  error: "#ff3b30",
};

export function StatusBadge({ status, chunksStreamed, bufferDurationMs }: StatusBadgeProps) {
  const colors = useColors();
  const dotOpacity = useSharedValue(1);

  useEffect(() => {
    if (status === "streaming" || status === "listening") {
      dotOpacity.value = withRepeat(
        withTiming(0.2, { duration: 600, easing: Easing.inOut(Easing.ease) }),
        -1,
        true
      );
    } else {
      dotOpacity.value = 1;
    }
  }, [status]);

  const dotStyle = useAnimatedStyle(() => ({
    opacity: dotOpacity.value,
  }));

  const statusColor = STATUS_COLORS[status] ?? "#606060";
  const label = STATUS_LABELS[status];
  const bufferSec = Math.round(bufferDurationMs / 1000);

  return (
    <View style={styles.container}>
      <View style={[styles.badge, { borderColor: statusColor + "40" }]}>
        <Animated.View
          style={[styles.dot, { backgroundColor: statusColor }, dotStyle]}
        />
        <Text style={[styles.label, { color: statusColor }]}>{label}</Text>
      </View>
      {status === "streaming" && (
        <View style={styles.metaRow}>
          <Text style={[styles.meta, { color: colors.mutedForeground }]}>
            {chunksStreamed} chunks · {bufferSec}s buffered
          </Text>
          <Text style={[styles.ephemeralNote, { color: colors.mutedForeground }]}>
            nothing saved
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    alignItems: "center",
    gap: 10,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 100,
    borderWidth: 1,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  label: {
    fontSize: 11,
    fontFamily: "Inter_600SemiBold",
    letterSpacing: 2,
  },
  metaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  meta: {
    fontSize: 12,
    fontFamily: "Inter_400Regular",
  },
  ephemeralNote: {
    fontSize: 11,
    fontFamily: "Inter_400Regular",
    fontStyle: "italic",
  },
});
