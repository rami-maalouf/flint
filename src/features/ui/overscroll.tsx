// overscroll makes the app feel alive: pulling a list past its top or bottom
// edge lights a moving aurora in the flame colors behind the content, makes the accent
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
import Svg, { Defs, Ellipse, LinearGradient, Mask, RadialGradient, Rect, Stop } from 'react-native-svg';
import { HeaderHeightContext } from 'expo-router/react-navigation';

import { useReducedMotion } from '@/foundation/accessibility/use-reduced-motion';

import { brandFlameColors } from './brand-colors';
import { auroraMotion, overscrollDistances, overscrollIntensity, overscrollSpread } from './overscroll-math';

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

// how far the light runs on behind the content before it fades out, so the
// pulled edge shows no hard line
const glowBleed = 120;
// curtains of uneven width, reach, lean and spacing, so the aurora looks
// loose rather than lined up; some overlap and blend, some leave a gap.
// x is the center as a fraction of the width, width is the half width in
// hundredths of the screen width, reach scales how far out the light goes,
// lean is a resting tilt in degrees, and tone picks the near flame color.
const curtains = [
  { x: 0.06, width: 26, reach: 0.6, lean: -9, tone: 0 },
  { x: 0.3, width: 38, reach: 0.95, lean: 5, tone: 1 },
  { x: 0.44, width: 16, reach: 0.45, lean: -14, tone: 3 },
  { x: 0.69, width: 32, reach: 0.8, lean: 11, tone: 2 },
  { x: 0.83, width: 18, reach: 1, lean: -4, tone: 0 },
  { x: 1.0, width: 28, reach: 0.55, lean: 16, tone: 1 },
] as const;
// one full aurora loop
const auroraLoopMs = 12000;

// an aurora in the flame colors that sits at the content edge, inside the
// scroll view, so it shows in the gap a pull opens. it must stay inside the
// scroll content: ios scroll edge effects find the scroll view through the
// first child chain of the screen. the curtains move only while the list is
// pulled, and stand still under reduce motion.
export function OverscrollGlow({ edge, contentPadding, contentGap, maxOpacity = 1 }: OverscrollGlowProps) {
  const overscroll = useOverscrollContext();
  // as tall as the window, so even a long "rope climb" pull opens no gap
  // the light does not fill; a small pull shows only the core near the content
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const glowHeight = windowHeight + glowBleed;
  const isTop = edge === 'top';
  // the content edge inside the light, as a fraction of its height
  const edgeAt = isTop ? windowHeight / glowHeight : glowBleed / glowHeight;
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
          withTiming(time.value + 1, { duration: auroraLoopMs, easing: Easing.linear }), -1, false,
        );
      } else {
        cancelAnimation(time);
      }
    },
  );

  const containerStyle = useAnimatedStyle(() => {
    if (!overscroll) return { opacity: 0 };
    const intensity = overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    const grow = overscroll.reduceMotion ? 1 : 0.7 + 0.5 * intensity;
    // faint at a small pull, full well before the pull ends
    return { opacity: Math.min(1, 1.5 * intensity) * maxOpacity, transform: [{ scaleY: grow }] };
  });

  if (!overscroll) return null;
  return (
    <View pointerEvents="none" style={[overscrollGlowLayer, { height: 0, [isTop ? 'marginBottom' : 'marginTop']: -contentGap }]}>
      <Animated.View
        testID={`overscroll-glow-${edge}`}
        style={[{
          position: 'absolute', left: -contentPadding, right: -contentPadding, height: glowHeight,
          // the light grows away from the content edge
          transformOrigin: ['50%', edgeAt * glowHeight, 0],
          ...(isTop ? { bottom: contentPadding - glowBleed } : { top: contentPadding - glowBleed }),
        }, containerStyle]}
      >
        {curtains.map((curtain, index) => (
          <AuroraCurtain key={index} index={index} curtain={curtain} isTop={isTop} edgeAt={edgeAt}
            width={windowWidth + 2 * contentPadding} height={glowHeight} time={time} />
        ))}
      </Animated.View>
    </View>
  );
}

type AuroraCurtainProps = {
  index: number;
  curtain: (typeof curtains)[number];
  isTop: boolean;
  edgeAt: number;
  width: number;
  height: number;
  time: SharedValue<number>;
};

// one soft curtain: one flame color at the content edge that turns into the
// next flame color further out, faded at its sides and behind the content
function AuroraCurtain({ index, curtain, isTop, edgeAt, width, height, time }: AuroraCurtainProps) {
  const overscroll = useOverscrollContext();
  const near = brandFlameColors[curtain.tone % brandFlameColors.length];
  const far = brandFlameColors[(curtain.tone + 1) % brandFlameColors.length];
  const center = curtain.x;
  const { lean, reach } = curtain;
  // the curtains also drift apart a little as the pull grows
  const drift = (center - 0.5) * 2;
  const style = useAnimatedStyle(() => {
    const motion = auroraMotion(time.value, index);
    const intensity = !overscroll || overscroll.reduceMotion
      ? 0
      : overscrollIntensity(isTop ? overscroll.top.value : overscroll.bottom.value);
    return {
      opacity: motion.flicker,
      transform: [
        { translateX: motion.sway * width + drift * 28 * intensity },
        { skewX: `${lean + motion.bend}deg` },
        { scaleX: motion.breathe },
      ],
    };
  });
  const id = `overscroll-aurora-${isTop ? 't' : 'b'}-${index}`;
  // stops along the height: full near color at the content edge, the far
  // color further out, and a fade behind the content
  const out = isTop ? -1 : 1;
  const stops = [
    { offset: edgeAt + out * 0.85 * reach * (isTop ? edgeAt : 1 - edgeAt), color: far, opacity: 0 },
    { offset: edgeAt + out * 0.55 * reach * (isTop ? edgeAt : 1 - edgeAt), color: far, opacity: 0.75 },
    { offset: edgeAt + out * 0.12 * reach * (isTop ? edgeAt : 1 - edgeAt), color: near, opacity: 1 },
    { offset: edgeAt, color: near, opacity: 1 },
    { offset: isTop ? 1 : 0, color: near, opacity: 0 },
  ].sort((a, b) => a.offset - b.offset);
  return (
    // twice the light's width, so a curtain that sways, leans or stretches
    // never shows the edge of its own view
    <Animated.View style={[{
      position: 'absolute', top: 0, bottom: 0, left: -width / 2, width: width * 2,
      transformOrigin: ['50%', edgeAt * height, 0],
    }, style]}>
      <Svg width="100%" height="100%" preserveAspectRatio="none" viewBox="0 0 200 100">
        <Defs>
          <LinearGradient id={`${id}-fill`} x1="0" y1="0" x2="0" y2="1">
            {stops.map((stop, at) => (
              <Stop key={at} offset={stop.offset} stopColor={stop.color} stopOpacity={stop.opacity} />
            ))}
          </LinearGradient>
          <RadialGradient id={`${id}-side`} cx="50%" cy="50%" rx="50%" ry="50%">
            <Stop offset="0" stopColor="#ffffff" stopOpacity={1} />
            <Stop offset="0.5" stopColor="#ffffff" stopOpacity={0.5} />
            <Stop offset="1" stopColor="#ffffff" stopOpacity={0} />
          </RadialGradient>
          <Mask id={`${id}-mask`}>
            {/* wide enough that neighbors overlap and their colors mix */}
            <Ellipse cx={50 + center * 100} cy={edgeAt * 100} rx={curtain.width} ry={100} fill={`url(#${id}-side)`} />
          </Mask>
        </Defs>
        <Rect x={0} y={0} width={200} height={100} fill={`url(#${id}-fill)`} mask={`url(#${id}-mask)`} />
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
