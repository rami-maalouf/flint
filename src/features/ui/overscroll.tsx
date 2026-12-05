// overscroll makes the app feel alive: pulling a list past its top or bottom
// edge opens a drifting mesh gradient in the flame colors behind the content, makes the accent
// buttons glow, and lets the content spread a little like a stretched rope.
// everything is driven from the scroll offset on the ui thread; react never
// re-renders during a pull.
import type { ReactNode } from 'react';
import { createContext, useContext, useMemo } from 'react';
import type { ColorValue, StyleProp, ViewStyle } from 'react-native';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';
import Animated, {
  cancelAnimation,
  Easing,
  useAnimatedReaction,
  useAnimatedScrollHandler,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withTiming,
  type SharedValue,
} from 'react-native-reanimated';
import Svg, { Circle, Defs, RadialGradient, Stop } from 'react-native-svg';
import { HeaderHeightContext } from 'expo-router/react-navigation';

import { useReducedMotion } from '@/foundation/accessibility/use-reduced-motion';

import { brandFlameColors } from './brand-colors';
import { lightMotion, overscrollDistances, overscrollIntensity, overscrollSpread } from './overscroll-math';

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

// keeps the light behind the content. a list wraps its header and footer in
// its own view, so pass this as ListHeaderComponentStyle and
// ListFooterComponentStyle too; otherwise the bottom light, which renders
// after the items, covers the last cards.
export const overscrollGlowLayer = { zIndex: -1 } as const;

type OverscrollGlowProps = {
  edge: 'top' | 'bottom';
  // the scroll content padding and gap, so the light reaches the screen
  // edges and adds no space between the content items
  contentPadding: number;
  contentGap: number;
  maxOpacity?: number;
};

// one full loop of the drifting lights
const lightLoopMs = 12000;

// a mesh gradient: a few very large, very soft clouds of the flame colors
// that overlap and blend into each other, with no edges or lines. x is the
// center as a fraction of the width, distance is points from the content
// edge, rx and ry are the half width and half height as fractions of the
// width, and tone picks a flame color.
const lights = [
  { x: 0.05, distance: 40, rx: 0.75, ry: 0.85, tone: 0 },
  { x: 0.7, distance: 20, rx: 0.65, ry: 0.7, tone: 2 },
  { x: 1.0, distance: 200, rx: 0.8, ry: 0.95, tone: 1 },
  { x: 0.25, distance: 340, rx: 0.85, ry: 0.9, tone: 3 },
  { x: 0.6, distance: 520, rx: 0.9, ry: 1, tone: 0 },
] as const;

// a mesh gradient in the flame colors in the gap a pull opens. they sit
// inside the scroll content at the content edge, behind the content: ios
// scroll edge effects find the scroll view through the first child chain of
// the screen. the lights drift only while the list is pulled, spread further
// out as the pull grows, and stand still under reduce motion.
export function OverscrollGlow({ edge, contentPadding, contentGap, maxOpacity = 1 }: OverscrollGlowProps) {
  const overscroll = useOverscrollContext();
  const { width: windowWidth } = useWindowDimensions();
  const isTop = edge === 'top';
  const time = useSharedValue(0);

  useAnimatedReaction(
    () => {
      if (!overscroll || overscroll.reduceMotion) return false;
      return (isTop ? overscroll.top.value : overscroll.bottom.value) > 0;
    },
    (pulled, wasPulled) => {
      if (pulled === wasPulled) return;
      if (pulled) {
        // each repeat starts again from here; the waves are whole loops, so
        // the jump back is seamless and a new pull resumes where the last ended
        time.value = withRepeat(
          withTiming(time.value + 1, { duration: lightLoopMs, easing: Easing.linear }), -1, false,
        );
      } else {
        cancelAnimation(time);
      }
    },
  );

  const containerStyle = useAnimatedStyle(() => {
    if (!overscroll) return { opacity: 0 };
    const intensity = overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    // faint at a small pull, full well before the pull ends
    return { opacity: Math.min(1, 1.5 * intensity) * maxOpacity };
  });

  if (!overscroll) return null;
  const width = windowWidth;
  return (
    <View pointerEvents="none" style={[overscrollGlowLayer, { height: 0, [isTop ? 'marginBottom' : 'marginTop']: -contentGap }]}>
      <Animated.View
        testID={`overscroll-glow-${edge}`}
        // a zero-height line at the content edge; the lights hang off it
        style={[{
          position: 'absolute', left: -contentPadding, width, height: 0,
          ...(isTop ? { bottom: contentPadding } : { top: contentPadding }),
        }, containerStyle]}
      >
        {lights.map((light, index) => (
          <ScatteredLight key={index} index={index} light={light} isTop={isTop} width={width} time={time} />
        ))}
      </Animated.View>
    </View>
  );
}

type ScatteredLightProps = {
  index: number;
  light: (typeof lights)[number];
  isTop: boolean;
  width: number;
  time: SharedValue<number>;
};

function ScatteredLight({ index, light, isTop, width, time }: ScatteredLightProps) {
  const overscroll = useOverscrollContext();
  const color = brandFlameColors[light.tone % brandFlameColors.length];
  const rx = light.rx * width;
  const ry = light.ry * width;
  const style = useAnimatedStyle(() => {
    const motion = lightMotion(time.value, index);
    const intensity = !overscroll || overscroll.reduceMotion
      ? 0
      : overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    // the lights climb away from the content as the pull grows. a third of
    // each cloud's height is kept clear, so the clouds stay in the opened
    // gap and do not reach far in behind the cards.
    const away = ry / 3 + light.distance * (0.6 + 0.8 * intensity) + motion.dy * ry;
    return {
      opacity: motion.flicker,
      transform: [
        { translateX: motion.dx * rx },
        { translateY: isTop ? -away : away },
        { scale: motion.scale },
      ],
    };
  });
  const id = `overscroll-light-${isTop ? 't' : 'b'}-${index}`;
  return (
    <Animated.View style={[{
      position: 'absolute', width: rx * 2, height: ry * 2,
      left: light.x * width - rx, top: -ry,
    }, style]}>
      {/* a circle stretched to the cloud's width and height */}
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <RadialGradient id={id} cx="50%" cy="50%" r="50%">
            {/* a long, gentle falloff, so neighbors blend with no edge */}
            <Stop offset="0" stopColor={color} stopOpacity={1} />
            <Stop offset="0.4" stopColor={color} stopOpacity={0.85} />
            <Stop offset="0.75" stopColor={color} stopOpacity={0.35} />
            <Stop offset="1" stopColor={color} stopOpacity={0} />
          </RadialGradient>
        </Defs>
        <Circle cx={50} cy={50} r={50} fill={`url(#${id})`} />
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
