let observations = 0;

// counts opening observations too, until cancellation has actually closed them.
export function beginBenchmarkObservation(): () => void {
  observations++;
  let finished = false;
  return () => { if (!finished) { finished = true; observations--; } };
}
export const benchmarkObservationCount = () => observations;
