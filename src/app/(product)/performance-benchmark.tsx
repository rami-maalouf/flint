import { Redirect } from 'expo-router';

export default function PerformanceBenchmarkRoute() {
  if (process.env.EXPO_PUBLIC_PERFORMANCE_BENCHMARK !== '1') return <Redirect href="/" />;
  // instrumentation is evaluated only in explicitly opted-in builds.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const Screen = require('@/testing/performance/screen').default as typeof import('@/testing/performance/screen').default;
  return <Screen />;
}
