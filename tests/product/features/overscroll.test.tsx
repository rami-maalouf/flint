import { AccessibilityInfo, View } from 'react-native';
import { useSharedValue } from 'react-native-reanimated';
import { act, render, screen } from '@testing-library/react-native';

import {
  overscrollDistances,
  overscrollHalfDistance,
  overscrollIntensity,
  overscrollSpread,
} from '@/features/ui/overscroll-math';
import { OverscrollGlow, OverscrollProvider, OverscrollShine, OverscrollSpread } from '@/features/ui';
import type { Overscroll } from '@/features/ui';

const metrics = { contentHeight: 1000, viewportHeight: 800, insetTop: 100, insetBottom: 34 };

describe('overscroll distances', () => {
  it('stays at zero inside the scroll range', () => {
    expect(overscrollDistances({ ...metrics, offset: -100 })).toEqual({ top: 0, bottom: 0 });
    expect(overscrollDistances({ ...metrics, offset: 100 })).toEqual({ top: 0, bottom: 0 });
    expect(overscrollDistances({ ...metrics, offset: 234 })).toEqual({ top: 0, bottom: 0 });
  });

  it('measures pulls past the adjusted top and bottom edges', () => {
    expect(overscrollDistances({ ...metrics, offset: -180 })).toEqual({ top: 80, bottom: 0 });
    expect(overscrollDistances({ ...metrics, offset: 300 })).toEqual({ top: 0, bottom: 66 });
  });

  it('treats short content as resting at the top for both edges', () => {
    const short = { ...metrics, contentHeight: 200 };
    expect(overscrollDistances({ ...short, offset: -100 })).toEqual({ top: 0, bottom: 0 });
    expect(overscrollDistances({ ...short, offset: -40 })).toEqual({ top: 0, bottom: 60 });
  });
});

describe('overscroll intensity', () => {
  it('starts subtle, grows with the pull, and never passes full strength', () => {
    expect(overscrollIntensity(0)).toBe(0);
    expect(overscrollIntensity(-20)).toBe(0);
    expect(overscrollIntensity(Number.NaN)).toBe(0);
    expect(overscrollIntensity(overscrollHalfDistance)).toBeCloseTo(0.5);
    expect(overscrollIntensity(80, 80)).toBeCloseTo(0.5);
    const small = overscrollIntensity(20);
    const large = overscrollIntensity(600);
    const rope = overscrollIntensity(5000);
    expect(small).toBeLessThan(0.15);
    expect(large).toBeGreaterThan(small);
    expect(rope).toBeGreaterThan(large);
    expect(rope).toBeLessThan(1);
  });

  it('spreads items further from the pulled edge, within a bound', () => {
    expect(overscrollSpread(1, 0)).toBe(0);
    expect(overscrollSpread(0.5, 2)).toBe(10);
    expect(overscrollSpread(1, 40)).toBe(60);
    expect(overscrollSpread(1, -3)).toBe(0);
  });
});

function Harness({ top, bottom, reduceMotion = false, children }: {
  top: number; bottom: number; reduceMotion?: boolean; children: React.ReactNode;
}) {
  const topValue = useSharedValue(top);
  const bottomValue = useSharedValue(bottom);
  const value: Overscroll = { top: topValue, bottom: bottomValue, reduceMotion };
  return <OverscrollProvider value={value}>{children}</OverscrollProvider>;
}

describe('overscroll elements', () => {
  it('renders nothing extra outside an overscroll list', () => {
    render(
      <View>
        <OverscrollGlow edge="top" colors={['#ff0000']} contentPadding={16} contentGap={16} />
        <OverscrollShine color="#ff0000" borderRadius={22}><View testID="button" /></OverscrollShine>
        <OverscrollSpread index={1} count={3}><View testID="item" /></OverscrollSpread>
      </View>,
    );
    expect(screen.queryByTestId('overscroll-glow-top')).toBeNull();
    expect(screen.queryByTestId('overscroll-halo')).toBeNull();
    expect(screen.getByTestId('button')).toBeTruthy();
    expect(screen.getByTestId('item')).toBeTruthy();
  });

  it('lights the pulled edge and the accent controls inside an overscroll list', () => {
    render(
      <Harness top={240} bottom={0}>
        <OverscrollGlow edge="top" colors={['#ff0000', '#00ff00', '#0000ff', '#ffffff']} contentPadding={16} contentGap={16} />
        <OverscrollGlow edge="bottom" colors={['#ff0000']} contentPadding={16} contentGap={16} />
        <OverscrollShine color="#ff0000" borderRadius={22} brighten><View testID="button" /></OverscrollShine>
        <OverscrollShine color="#ff0000" borderRadius={22} hollow><View testID="ring" /></OverscrollShine>
        <OverscrollSpread index={2} count={3}><View testID="item" /></OverscrollSpread>
      </Harness>,
    );
    expect(screen.getByTestId('overscroll-glow-top')).toBeTruthy();
    expect(screen.getByTestId('overscroll-glow-bottom')).toBeTruthy();
    // at most three lights form the mesh
    expect(screen.getAllByTestId('svg-Ellipse')).toHaveLength(4);
    expect(screen.getAllByTestId('overscroll-halo')).toHaveLength(2);
  });

  it('renders no glow when no board color is available', () => {
    render(
      <Harness top={240} bottom={0}>
        <OverscrollGlow edge="top" colors={[]} contentPadding={16} contentGap={16} />
      </Harness>,
    );
    expect(screen.queryByTestId('overscroll-glow-top')).toBeNull();
  });

  it('keeps the light under reduce motion', () => {
    render(
      <Harness top={0} bottom={300} reduceMotion>
        <OverscrollGlow edge="bottom" colors={['#ff0000', '#00ff00']} contentPadding={16} contentGap={16} />
        <OverscrollShine color="#ff0000" borderRadius={22}><View /></OverscrollShine>
        <OverscrollSpread index={0} count={3}><View testID="item" /></OverscrollSpread>
      </Harness>,
    );
    expect(screen.getByTestId('overscroll-glow-bottom')).toBeTruthy();
    expect(screen.getByTestId('overscroll-halo')).toBeTruthy();
  });
});

describe('reduce motion probe', () => {
  it('is read from the system setting', async () => {
    const probe = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    const { useReducedMotion } = jest.requireActual('@/foundation/accessibility/use-reduced-motion');
    let seen = false;
    function Probe() { seen = useReducedMotion(); return null; }
    render(<Probe />);
    await act(async () => { await Promise.resolve(); });
    expect(seen).toBe(true);
    probe.mockRestore();
  });
});
