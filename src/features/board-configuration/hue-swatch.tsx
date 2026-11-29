import Svg, { Circle, Defs, LinearGradient, Path, RadialGradient, Stop } from 'react-native-svg';

// a soft hue wheel for the custom color button, same 32pt circle as the palette swatches.
// svg has no conic gradient, so the wheel is many thin wedges with muted, palette-matching hues.
const WEDGES = 72;

function wedgePath(index: number, r: number) {
  const start = (index / WEDGES) * Math.PI * 2 - Math.PI / 2;
  // overlap slightly so no hairline seams show between wedges
  const end = ((index + 1.15) / WEDGES) * Math.PI * 2 - Math.PI / 2;
  const x1 = r + r * Math.cos(start);
  const y1 = r + r * Math.sin(start);
  const x2 = r + r * Math.cos(end);
  const y2 = r + r * Math.sin(end);
  return `M${r},${r} L${x1},${y1} A${r},${r} 0 0 1 ${x2},${y2} Z`;
}

export function HueSwatch({ size = 32 }: { size?: number }) {
  const r = size / 2;
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
      <Defs>
        <RadialGradient id="soften" cx="50%" cy="50%" r="50%">
          <Stop offset="0" stopColor="#FFFFFF" stopOpacity={0.55} />
          <Stop offset="0.6" stopColor="#FFFFFF" stopOpacity={0.12} />
          <Stop offset="1" stopColor="#FFFFFF" stopOpacity={0} />
        </RadialGradient>
        {/* cyber monday: neon teal to magenta rim, anchored on the app teal #008080 */}
        <LinearGradient id="cyberRim" x1="0" y1="0" x2="1" y2="1">
          <Stop offset="0" stopColor="#00E5D4" />
          <Stop offset="0.5" stopColor="#008080" />
          <Stop offset="1" stopColor="#FF3DCB" />
        </LinearGradient>
      </Defs>
      {Array.from({ length: WEDGES }, (_, index) => (
        <Path key={index} d={wedgePath(index, r)} fill={`hsl(${(index / WEDGES) * 360}, 72%, 68%)`} />
      ))}
      <Circle cx={r} cy={r} r={r} fill="url(#soften)" />
      <Circle cx={r} cy={r} r={r - 1} fill="none" stroke="url(#cyberRim)" strokeWidth={2} />
      {/* small sale-day sparkle in the center glow */}
      <Path
        d={`M${r},${r - 5} L${r + 1.3},${r - 1.3} L${r + 5},${r} L${r + 1.3},${r + 1.3} L${r},${r + 5} L${r - 1.3},${r + 1.3} L${r - 5},${r} L${r - 1.3},${r - 1.3} Z`}
        fill="#FFFFFF"
        opacity={0.9}
      />
    </Svg>
  );
}
