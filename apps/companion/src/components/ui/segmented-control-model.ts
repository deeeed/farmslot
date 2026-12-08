export type SegmentedControlIconName = 'chatbubble-outline';

export interface SegmentedControlOption<T extends string = string> {
  value: T;
  label: string;
  icon?: SegmentedControlIconName;
  testID?: string;
  accessibilityLabel?: string;
}

export const SEGMENTED_TRACK_PADDING = 3;

export interface SegmentIndicatorGeometry {
  width: number;
  translateX: number;
  visible: boolean;
}

/** Returns the selected option index, or `-1` when `value` is not present. */
export function resolveSelectedSegmentIndex<T extends string>(
  options: readonly SegmentedControlOption<T>[],
  value: T,
): number {
  return options.findIndex((option) => option.value === value);
}

/** Pure geometry for the sliding active pill inside a segmented control track. */
export function computeSegmentIndicatorGeometry(params: {
  trackWidth: number;
  count: number;
  selectedIndex: number;
  padding?: number;
}): SegmentIndicatorGeometry {
  const padding = params.padding ?? SEGMENTED_TRACK_PADDING;
  const { trackWidth, count, selectedIndex } = params;
  if (
    !Number.isFinite(trackWidth) ||
    trackWidth <= 0 ||
    !Number.isFinite(count) ||
    count <= 0 ||
    !Number.isFinite(selectedIndex) ||
    selectedIndex < 0 ||
    selectedIndex >= count
  ) {
    return { width: 0, translateX: 0, visible: false };
  }
  const innerWidth = Math.max(0, trackWidth - padding * 2);
  if (innerWidth <= 0) {
    return { width: 0, translateX: 0, visible: false };
  }
  const width = innerWidth / count;
  return {
    width,
    translateX: selectedIndex * width,
    visible: true,
  };
}
