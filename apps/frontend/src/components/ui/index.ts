/* Design-system barrel. Screens import from here, never from a file path:
 *
 *   import { Button, Chip, SettingRow } from "@/components/ui";
 *
 * The lowercase files in this directory (button.tsx, badge.tsx, …) are the old
 * shadcn set and are NOT re-exported. They go away with the legacy screens; until
 * then the two sets coexist by case, which only works on a case-sensitive
 * filesystem — do not add a lowercase import to new code.
 */
export { Button, type ButtonProps } from "./Button";
export { IconButton, type IconButtonProps } from "./IconButton";
export { Chip, type ChipProps } from "./Chip";
export { Menu, MenuItem, MenuNote, type MenuProps, type MenuItemProps } from "./Menu";
export { Toggle, type ToggleProps } from "./Toggle";
export { Segmented, type SegmentedOption, type SegmentedProps } from "./Segmented";
export { Select, type SelectOption, type SelectProps } from "./Select";
export { Badge, Pill, type BadgeProps, type BadgeTone } from "./Badge";
export { Kbd, type KbdProps } from "./Kbd";
export { Meter } from "./Meter";
export {
  THRESHOLDS,
  TRACK_WIDTH,
  gpuTempTone,
  memoryTone,
  type MeterKind,
  type MeterProps,
} from "./meter-values";
export { Tooltip, type TooltipProps } from "./Tooltip";
export { Slider, type SliderProps } from "./Slider";
export {
  Section,
  SettingRow,
  SettingsCard,
  TwoCol,
  type SettingRowIds,
  type SettingRowProps,
} from "./SettingsCard";
export { StatTile, type StatTileProps } from "./StatTile";
export { RadioCardGroup, type RadioCardGroupProps, type RadioCardOption } from "./RadioCard";
export {
  Skeleton,
  SkeletonRows,
  SkeletonTile,
  type SkeletonProps,
  type SkeletonRowsProps,
} from "./Skeleton";
export { EmptyState, type EmptyStateProps } from "./EmptyState";
export {
  ErrorState,
  ResultLine,
  WarnStrip,
  type ErrorStateProps,
  type ResultLineProps,
  type WarnStripProps,
} from "./ErrorState";
export { AsyncBoundary, type AsyncBoundaryProps } from "./AsyncBoundary";
export { ErrorBoundary, type ErrorBoundaryProps } from "./ErrorBoundary";
