import React, { useRef, useEffect } from "react";
import {
  View,
  Text,
  ScrollView,
  StyleSheet,
} from "react-native";
import { useColors } from "@/hooks/useColors";
import type { TranscriptSegment } from "@/lib/transcriptTypes";

interface Props {
  segments: TranscriptSegment[];
  interimText: string;
}

export function TranscriptView({ segments, interimText }: Props) {
  const colors = useColors();
  const scrollRef = useRef<ScrollView>(null);

  useEffect(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, [segments, interimText]);

  const hasContent = segments.length > 0 || interimText.length > 0;

  return (
    <View style={[styles.container, { borderColor: colors.border }]}>
      <ScrollView
        ref={scrollRef}
        style={styles.scroll}
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {!hasContent && (
          <Text style={[styles.placeholder, { color: colors.mutedForeground }]}>
            transcript will appear here
          </Text>
        )}
        {segments.map((seg, i) => (
          <Text key={i} style={[styles.finalText, { color: colors.foreground }]}>
            {seg.text}{" "}
          </Text>
        ))}
        {interimText.length > 0 && (
          <Text style={[styles.interimText, { color: colors.mutedForeground }]}>
            {interimText}
          </Text>
        )}
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    width: "100%",
    height: 140,
    borderWidth: 1,
    borderRadius: 8,
    overflow: "hidden",
  },
  scroll: {
    flex: 1,
  },
  content: {
    padding: 12,
    flexDirection: "row",
    flexWrap: "wrap",
  },
  placeholder: {
    fontSize: 12,
    fontFamily: "Inter_400Regular",
    fontStyle: "italic",
    letterSpacing: 0.5,
  },
  finalText: {
    fontSize: 14,
    fontFamily: "Inter_400Regular",
    lineHeight: 22,
  },
  interimText: {
    fontSize: 14,
    fontFamily: "Inter_400Regular",
    lineHeight: 22,
    fontStyle: "italic",
  },
});
