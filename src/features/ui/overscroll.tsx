// overscroll makes the app feel alive: pulling a list past its top or bottom
// edge lights up the board colors behind the content, makes the accent
// buttons glow, and lets the content spread a little like a stretched rope.
// everything is driven from the scroll offset on the ui thread; react never
// re-renders during a pull.
import type { ReactNode } from 'react';
import { createContext, useContext, useMemo } from 'react';
import type { ColorValue, StyleProp, ViewStyle } from 'react-native';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, {
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, { Defs, Ellipse, LinearGradient, Mask, RadialGradient, Rect, Stop } from 'react-native-svg';
import { HeaderHeightContext } from 'expo-router/react-navigation';

import { useReducedMotion } from '@/foundation/accessibility/use-reduced-motion';

import { overscrollDistances, overscrollIntensity, overscrollSpread } from './overscroll-math';

export type Overscroll = {
  // points past the top and bottom edges, written on the ui thread
  top: SharedValue<number>;
  bottom: SharedValue<number>;
  // reduce motion keeps the light and drops every movement
  reduceMotion: boolean;
};

const OverscrollContext = createContext<Overscroll | null>(null);

export function OverscrollProvider({ value, children }: { value: Overscroll; children: ReactNode }) {
  return <OverscrollContext.Provider value={value}>{children}</OverscrollContext.Provider>;
}

export function useOverscrollContext(): Overscroll | null {
  return useContext(OverscrollContext);
}

type UseOverscrollOptions = {
  // true when the scroll view reaches the bottom screen edge, so ios adds
  // the bottom safe area to its content inset
  reachesBottomEdge: boolean;
  bottomSafeArea: number;
};

// the screens using this sit under a transparent ios header, so ios insets
// the content by the header height at the top
export function useOverscroll({ reachesBottomEdge, bottomSafeArea }: UseOverscrollOptions) {
  const headerHeight = useContext(HeaderHeightContext) ?? 0;
  const insetTop = Platform.OS === 'ios' ? headerHeight : 0;
  const insetBottom = Platform.OS === 'ios' && reachesBottomEdge ? bottomSafeArea : 0;
  const top = useSharedValue(0);
  const bottom = useSharedValue(0);
  const reduceMotion = useReducedMotion();

  const onScroll = useAnimatedScrollHandler({
    onScroll: (event) => {
      const distances = overscrollDistances({
        offset: event.contentOffset.y,
        contentHeight: event.contentSize.height,
        viewportHeight: event.layoutMeasurement.height,
        insetTop,
        insetBottom,
      });
      // skip writes inside the range so idle scrolling wakes nothing
      if (top.value !== distances.top) top.value = distances.top;
      if (bottom.value !== distances.bottom) bottom.value = distances.bottom;
    },
  }, [insetTop, insetBottom]);

  const overscroll = useMemo<Overscroll>(() => ({ top, bottom, reduceMotion }), [top, bottom, reduceMotion]);
  return { overscroll, onScroll };
}

type OverscrollGlowProps = {
  edge: 'top' | 'bottom';
  // one soft light per color, spread across the width like a mesh gradient
  colors: readonly string[];
  // the scroll content padding and gap, so the light reaches the screen
  // edges and adds no space between the content items
  contentPadding: number;
  contentGap: number;
  maxOpacity?: number;
};

// how far the light runs on behind the content before it fades out, so the
// pulled edge shows no hard line
const glowBleed = 120;

// a light that sits at the content edge, inside the scroll view, so it shows
// in the gap a pull opens. it must stay inside the scroll content: ios scroll
// edge effects find the scroll view through the first child chain of the screen.
export function OverscrollGlow({ edge, colors, contentPadding, contentGap, maxOpacity = 0.8 }: OverscrollGlowProps) {
  const overscroll = useOverscrollContext();
  // as tall as the window, so even a long "rope climb" pull opens no gap
  // the light does not fill; a small pull shows only the core near the content
  const { height: windowHeight } = useWindowDimensions();
  const glowHeight = windowHeight + glowBleed;
  const lights = colors.length > 0 ? colors.slice(0, 3) : [];
  const isTop = edge === 'top';
  // the content edge inside the light, as a fraction of its height
  const edgeAt = isTop ? windowHeight / glowHeight : glowBleed / glowHeight;

  const containerStyle = useAnimatedStyle(() => {
    if (!overscroll) return { opacity: 0 };
    const intensity = overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    const grow = overscroll.reduceMotion ? 1 : 0.7 + 0.5 * intensity;
    return { opacity: intensity * maxOpacity, transform: [{ scaleY: grow }] };
  });

  if (!overscroll || lights.length === 0) return null;
  return (
    <View pointerEvents="none" style={{ height: 0, [isTop ? 'marginBottom' : 'marginTop']: -contentGap }}>
      <Animated.View
        testID={`overscroll-glow-${edge}`}
        style={[{
          position: 'absolute', left: -contentPadding, right: -contentPadding, height: glowHeight,
          // the light grows away from the content edge
          transformOrigin: ['50%', edgeAt * glowHeight, 0],
          ...(isTop ? { bottom: contentPadding - glowBleed } : { top: contentPadding - glowBleed }),
        }, containerStyle]}
      >
        {lights.map((color, index) => (
          <GlowLight key={`${index}-${color}`} color={color} index={index} count={lights.length}
            isTop={isTop} edgeAt={edgeAt} />
        ))}
      </Animated.View>
    </View>
  );
}

type GlowLightProps = { color: string; index: number; count: number; isTop: boolean; edgeAt: number };

function GlowLight({ color, index, count, isTop, edgeAt }: GlowLightProps) {
  const overscroll = useOverscrollContext();
  // lights sit evenly across the width and drift apart as the pull grows
  const center = count === 1 ? 0.5 : 0.15 + (0.7 * index) / (count - 1);
  const drift = count === 1 ? 0 : (center - 0.5) * 2;
  const style = useAnimatedStyle(() => {
    if (!overscroll || overscroll.reduceMotion) return { transform: [{ translateX: 0 }] };
    const intensity = overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    return { transform: [{ translateX: drift * 28 * intensity }] };
  });
  const id = `overscroll-light-${isTop ? 't' : 'b'}-${index}`;
  return (
    <Animated.View style={[StyleSheet.absoluteFill, style]}>
      <Svg width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 100 100">
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" rx="50%" ry="50%">
            <Stop offset="0" stopColor={color} stopOpacity={1} />
            <Stop offset="0.55" stopColor={color} stopOpacity={0.35} />
            <Stop offset="1" stopColor={color} stopOpacity={0} />
          </RadialGradient>
          {/* full light up to the content edge, then a fade behind the content */}
          <LinearGradient id={`${id}-fade`} x1="0" y1="0" x2="0" y2="1">
            <Stop offset={0} stopColor="#ffffff" stopOpacity={isTop ? 1 : 0} />
            <Stop offset={edgeAt} stopColor="#ffffff" stopOpacity={1} />
            <Stop offset={1} stopColor="#ffffff" stopOpacity={isTop ? 0 : 1} />
          </LinearGradient>
          <Mask id={`${id}-mask`}>
            <Rect x={0} y={0} width={100} height={100} fill={`url(#${id}-fade)`} />
          </Mask>
        </Defs>
        <Ellipse cx={center * 100} cy={edgeAt * 100} rx={count === 1 ? 70 : 42} ry={85}
          fill={`url(#${id})`} mask={`url(#${id}-mask)`} />
      </Svg>
    </Animated.View>
  );
}

type OverscrollSpreadProps = {
  index: number;
  count: number;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
};

// moves a list item a little further than the content while the list is
// pulled, so the gaps between items open up. no movement under reduce motion.
export function OverscrollSpread({ index, count, style, children }: OverscrollSpreadProps) {
  const overscroll = useOverscrollContext();
  const animated = useAnimatedStyle(() => {
    if (!overscroll || overscroll.reduceMotion) return { transform: [{ translateY: 0 }] };
    const down = overscrollSpread(overscrollIntensity(overscroll.top.value), index);
    const up = overscrollSpread(overscrollIntensity(overscroll.bottom.value), count - 1 - index);
    return { transform: [{ translateY: down - up }] };
  });
  return <Animated.View style={[style, animated]}>{children}</Animated.View>;
}

type OverscrollShineProps = {
  color: ColorValue;
  borderRadius: number;
  // 1 for the main accent buttons, lower for large surfaces
  strength?: number;
  // a white wash over a filled accent; off for outlined or empty controls
  brighten?: boolean;
  // an outlined control glows along its ring and keeps its empty center
  hollow?: boolean;
  style?: StyleProp<ViewStyle>;
  children: ReactNode;
};

// a pull from either edge makes the wrapped accent control glow and brighten
export function OverscrollShine({ color, borderRadius, strength = 1, brighten = false, hollow = false, style, children }: OverscrollShineProps) {
  const overscroll = useOverscrollContext();
  const haloStyle = useAnimatedStyle(() => {
    if (!overscroll) return { opacity: 0 };
    const intensity = overscrollIntensity(Math.max(overscroll.top.value, overscroll.bottom.value));
    const scale = overscroll.reduceMotion ? 1 : 1 + 0.08 * intensity * strength;
    return { opacity: Math.min(1, intensity * strength * 1.2), transform: [{ scale }] };
  });
  const washStyle = useAnimatedStyle(() => {
    if (!overscroll) return { opacity: 0 };
    const intensity = overscrollIntensity(Math.max(overscroll.top.value, overscroll.bottom.value));
    return { opacity: intensity * strength * 0.3 };
  });
  if (!overscroll) return <View style={style}>{children}</View>;
  return (
    <View style={style}>
      <Animated.View
        pointerEvents="none"
        testID="overscroll-halo"
        style={[StyleSheet.absoluteFill, {
          borderRadius, borderCurve: 'continuous',
          ...(hollow ? { borderWidth: 2, borderColor: color } : { backgroundColor: color }),
          shadowColor: color, shadowOpacity: 1, shadowRadius: 14, shadowOffset: { width: 0, height: 0 },
        }, haloStyle]}
      />
      {children}
      {brighten ? (
        <Animated.View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { borderRadius, borderCurve: 'continuous', backgroundColor: '#ffffff' }, washStyle]}
        />
      ) : null}
    </View>
  );
}
