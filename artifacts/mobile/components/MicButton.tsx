import React, { useEffect } from "react";
import { Pressable, StyleSheet, View, Platform } from "react-native";
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withRepeat,
  withTiming,
  cancelAnimation,
  Easing,
} from "react-native-reanimated";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useColors } from "@/hooks/useColors";

interface MicButtonProps {
  isActive: boolean;
  onPress: () => void;
  disabled?: boolean;
}

export function MicButton({ isActive, onPress, disabled = false }: MicButtonProps) {
  const colors = useColors();
  const scale = useSharedValue(1);
  const ringScale = useSharedValue(1);
  const ringOpacity = useSharedValue(0);

  useEffect(() => {
    if (isActive) {
      ringOpacity.value = withRepeat(
        withTiming(0, { duration: 1200, easing: Easing.out(Easing.ease) }),
        -1,
        false
      );
      ringScale.value = withRepeat(
        withTiming(1.8, { duration: 1200, easing: Easing.out(Easing.ease) }),
        -1,
        false
      );
    } else {
      cancelAnimation(ringOpacity);
      cancelAnimation(ringScale);
      ringOpacity.value = withTiming(0, { duration: 300 });
      ringScale.value = withTiming(1, { duration: 300 });
    }
  }, [isActive]);

  const buttonStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));

  const ringStyle = useAnimatedStyle(() => ({
    transform: [{ scale: ringScale.value }],
    opacity: ringOpacity.value,
  }));

  const handlePress = () => {
    if (disabled) return;

    scale.value = withSpring(0.9, { damping: 15 }, () => {
      scale.value = withSpring(1, { damping: 12 });
    });

    if (Platform.OS !== "web") {
      Haptics.impactAsync(
        isActive ? Haptics.ImpactFeedbackStyle.Medium : Haptics.ImpactFeedbackStyle.Heavy
      );
    }

    onPress();
  };

  const bgColor = isActive ? colors.primary : colors.card;
  const iconColor = isActive ? colors.primaryForeground : colors.primary;

  return (
    <View style={styles.wrapper}>
      <Animated.View
        style={[
          styles.ring,
          { borderColor: colors.primary },
          ringStyle,
        ]}
      />
      <Pressable
        testID="mic-button"
        onPress={handlePress}
        disabled={disabled}
        style={[styles.touchable, { opacity: disabled ? 0.4 : 1 }]}
      >
        <Animated.View
          style={[
            styles.button,
            { backgroundColor: bgColor, borderColor: colors.primary + "40" },
            buttonStyle,
          ]}
        >
          <Ionicons
            name={isActive ? "stop" : "mic"}
            size={32}
            color={iconColor}
          />
        </Animated.View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    width: 100,
    height: 100,
    alignItems: "center",
    justifyContent: "center",
  },
  ring: {
    position: "absolute",
    width: 100,
    height: 100,
    borderRadius: 50,
    borderWidth: 1.5,
  },
  touchable: {
    width: 80,
    height: 80,
    alignItems: "center",
    justifyContent: "center",
  },
  button: {
    width: 80,
    height: 80,
    borderRadius: 40,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
  },
});
