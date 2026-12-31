import type { NodePressureRatios, NodeSystemMetrics } from '@farmslot/protocol';

export function normalizedPressure(
  metrics: NodeSystemMetrics,
  cpuCores: number,
): NodePressureRatios {
  if (metrics.pressure) return metrics.pressure;
  const rounded = (value: number) => Math.round(value * 1_000) / 1_000;
  return {
    cpu: rounded(metrics.cpuPercent / 100),
    memory: rounded(metrics.memoryPercent / 100),
    disk: rounded(metrics.diskPercent / 100),
    ...(cpuCores > 0
      ? {
          load1: rounded(metrics.loadAvg1 / cpuCores),
          load5: rounded(metrics.loadAvg5 / cpuCores),
        }
      : {}),
  };
}

export function isNormalizedPressure(value: NodePressureRatios): boolean {
  const boundedRatios = [value.cpu, value.memory, value.disk];
  const loadRatios = [value.load1, value.load5];
  return (
    boundedRatios.every((ratio) => Number.isFinite(ratio) && ratio >= 0 && ratio <= 1) &&
    loadRatios.every((ratio) => ratio === undefined || (Number.isFinite(ratio) && ratio >= 0))
  );
}
