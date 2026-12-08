import { useId } from "react";

import { cn } from "@/lib/utils";

/* The settings layout family. 00-foundation.md §"Primitives" + 04-settings-shell.md
 * §"Row"/"Section"/"TwoCol". One file because the four always ship together and a
 * page reads better when the nesting is visible in one place:
 *
 *   <Section title="Startup">
 *     <SettingsCard>
 *       <SettingRow title="Launch ZOC at login" description="…"
 *                   control={(ids) => <Toggle checked={v} onCheckedChange={set}
 *                                             aria-labelledby={ids.titleId} />} />
 *       <SettingRow title="Default workspace" control={<Select … />} />
 *     </SettingsCard>
 *   </Section>
 */

/** 12.5px/600 title above a card. */
export function Section({
  title,
  action,
  className,
  children,
}: {
  title: string;
  /** Right-aligned link or button in the title row. */
  action?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={cn("flex flex-col gap-2", className)}>
      <div className="flex h-[18px] items-center justify-between">
        <h2 className="font-ui text-[12.5px] font-semibold text-text-0">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Two equal columns, 16px gap. */
export function TwoCol({ className, children }: { className?: string; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex flex-col items-stretch gap-4 sm:flex-row sm:items-start [&>*]:min-w-0 [&>*]:flex-1",
        className,
      )}
    >
      {children}
    </div>
  );
}

/* bg-2 card, border, `padding: 2px 16px`, rows stacked inside.
 *
 * `divide-y` draws the border between rows, which is the same pixels as the
 * brief's "bottom border on all but the last row" without every row needing to
 * know whether it is last. */
export function SettingsCard({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-col divide-y divide-border rounded-card border border-border bg-bg-2 px-4 py-[2px]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface SettingRowIds {
  titleId: string;
  descriptionId: string;
}

export interface SettingRowProps {
  title: string;
  /** 10.5px text-3 line under the title. Adds ~10px of row height. */
  description?: React.ReactNode;
  /** Right-aligned control. Pass a function to wire aria-labelledby to the title. */
  control?: React.ReactNode | ((ids: SettingRowIds) => React.ReactNode);
  /** Inline result line under the row — the "Check now" add/warn/del feedback. */
  status?: React.ReactNode;
  /** Full-width slot below the title block: sliders, priority lists, key fields. */
  children?: React.ReactNode;
  disabled?: boolean;
  className?: string;
}

export function SettingRow({
  title,
  description,
  control,
  status,
  children,
  disabled = false,
  className,
}: SettingRowProps) {
  const base = useId();
  const ids: SettingRowIds = { titleId: `${base}-t`, descriptionId: `${base}-d` };
  return (
    <div
      className={cn(
        // 46px title-only / 54–59px with a description: the padding does it, so a
        // long title wraps instead of being clipped by a fixed height.
        "flex flex-col gap-1.5 py-[13px]",
        disabled && "opacity-40",
        className,
      )}
    >
      <div className="flex min-h-[20px] flex-col items-stretch gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="flex min-w-0 flex-1 flex-col gap-[3px]">
          <span id={ids.titleId} className="font-ui text-[12px] leading-none text-text-1">
            {title}
          </span>
          {description ? (
            <span
              id={ids.descriptionId}
              className="font-ui text-[10.5px] leading-[1.35] text-text-3"
            >
              {description}
            </span>
          ) : null}
        </div>
        {control ? (
          <div className="flex shrink-0 items-center justify-end gap-2">
            {typeof control === "function" ? control(ids) : control}
          </div>
        ) : null}
      </div>
      {children}
      {status}
    </div>
  );
}
