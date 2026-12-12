import { useRef, useCallback } from 'react';
import { Animated, Platform } from 'react-native';
import { motionTokens } from '@repo/design-tokens';

/**
 * Shared horizontal shake micro-interaction using `motionTokens.shakeAnimation`
 * (offset 8px, 3 cycles, 400ms total) for blocked taps, rejections, rollbacks, and alerts.
 */
export function useShakeAnimation() {
  const translateX = useRef(new Animated.Value(0)).current;

  const triggerShake = useCallback(() => {
    const { offset, cycles, durationTotal } = motionTokens.shakeAnimation;
    const stepDuration = Math.max(25, Math.floor(durationTotal / (cycles * 2 + 1)));
    const useNativeDriver = Platform.OS !== 'web';

    translateX.setValue(0);
    const steps: Animated.CompositeAnimation[] = [];
    for (let i = 0; i < cycles; i++) {
      const damping = 1 - i * 0.2;
      steps.push(
        Animated.timing(translateX, {
          toValue: -offset * damping,
          duration: stepDuration,
          useNativeDriver,
        }),
        Animated.timing(translateX, {
          toValue: offset * damping,
          duration: stepDuration,
          useNativeDriver,
        })
      );
    }
    steps.push(
      Animated.timing(translateX, {
        toValue: 0,
        duration: stepDuration,
        useNativeDriver,
      })
    );

    Animated.sequence(steps).start();
  }, [translateX]);

  return { translateX, triggerShake };
}
