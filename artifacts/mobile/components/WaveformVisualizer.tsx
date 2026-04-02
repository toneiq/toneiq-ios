import React, { useEffect, useRef } from "react";
import { View, StyleSheet, Platform } from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withRepeat,
  withTiming,
  Easing,
  cancelAnimation,
} from "react-native-reanimated";
import { useColors } from "@/hooks/useColors";

interface WaveformVisualizerProps {
  isActive: boolean;
  metering: number;
  barCount?: number;
}

const BAR_COUNT = 24;
const BAR_WIDTH = 3;
const BAR_GAP = 4;
const MIN_HEIGHT = 4;
const MAX_HEIGHT = 56;

interface AnimatedBarProps {
  index: number;
  metering: number;
  isActive: boolean;
  color: string;
  delay: number;
}

function AnimatedBar({ index, metering, isActive, color, delay }: AnimatedBarProps) {
  const height = useSharedValue(MIN_HEIGHT);
  const opacity = useSharedValue(0.3);

  useEffect(() => {
    if (!isActive) {
      cancelAnimation(height);
      cancelAnimation(opacity);
      height.value = withSpring(MIN_HEIGHT, { damping: 20 });
      opacity.value = withTiming(0.2, { duration: 400 });
      return;
    }

    const normalizedDb = Math.max(0, Math.min(1, (metering + 60) / 60));
    const wave = Math.sin((Date.now() / 200) + index * 0.5) * 0.3;
    const targetHeight = MIN_HEIGHT + (MAX_HEIGHT - MIN_HEIGHT) * Math.max(0, normalizedDb + wave);

    height.value = withSpring(targetHeight, {
      damping: 12,
      stiffness: 180,
      mass: 0.6,
    });

    opacity.value = withTiming(0.4 + normalizedDb * 0.6, { duration: 100 });
  }, [isActive, metering, index]);

  useEffect(() => {
    if (!isActive) return;

    if (Platform.OS !== "web") {
      height.value = withRepeat(
        withTiming(
          MIN_HEIGHT + Math.random() * (MAX_HEIGHT - MIN_HEIGHT),
          {
            duration: 300 + Math.random() * 400,
            easing: Easing.inOut(Easing.sine),
          }
        ),
        -1,
        true
      );
    }

    return () => {
      cancelAnimation(height);
    };
  }, [isActive]);

  const animStyle = useAnimatedStyle(() => ({
    height: height.value,
    opacity: opacity.value,
  }));

  return (
    <Animated.View
      style={[
        {
          width: BAR_WIDTH,
          backgroundColor: color,
          borderRadius: BAR_WIDTH / 2,
          marginHorizontal: BAR_GAP / 2,
        },
        animStyle,
      ]}
    />
  );
}

export function WaveformVisualizer({
  isActive,
  metering,
  barCount = BAR_COUNT,
}: WaveformVisualizerProps) {
  const colors = useColors();

  return (
    <View style={styles.container}>
      {Array.from({ length: barCount }).map((_, i) => (
        <AnimatedBar
          key={i}
          index={i}
          metering={metering}
          isActive={isActive}
          color={colors.primary}
          delay={i * 30}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    height: MAX_HEIGHT + 8,
  },
});
