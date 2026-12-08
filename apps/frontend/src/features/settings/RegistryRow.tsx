/**
 * A `SettingRow` whose title, description, control and validation all come from the registry —
 * 05-settings-pages.md.
 *
 *   <RegistryRow k="general.restoreLastSession" />
 *   <RegistryRow k="runtime.autoUpdateEngines" as="segmented" />
 *   <RegistryRow k="privacy.retention" trailing={<span className="font-mono">…</span>} />
 *
 * ## Why the copy lives in the registry and not here
 *
 * Every row in the export is a label, a 10.5px description and a control, and `SettingSpec` already
 * has the first two plus the type and the option list. Writing them again in the page would mean two
 * copies of the export's sentence — and the one on screen would be the one nobody diffed. So the
 * registry holds the copy, the page holds the *order*, and `searchSettings` gets a searchable
 * description for free.
 *
 * ## Disabled says why
 *
 * `disabledReason` renders the row at 40% with a `title`, which is the house pattern for a control the
 * platform cannot honour yet (`RuntimeStep`'s residency toggles, `ModelStep`'s registry search). The
 * alternative — dropping the row — hides the fact that the design asks for something this build cannot
 * do; the alternative after that — a toggle that flips and changes nothing — is the decorative control
 * 05 forbids in its first paragraph.
 */

import type { ReactNode } from "react";

import { Segmented, Select, SettingRow, Toggle } from "@/components/ui";
import { specFor } from "@/lib/settings";

import { useSetting, writeSetting } from "@/lib/use-setting";

export interface RegistryRowProps {
  /** A key in `SETTINGS_REGISTRY`. */
  k: string;
  /** `toggle`/`select` follow the spec's type; `segmented` draws a boolean as the export's OFF|ON. */
  as?: "toggle" | "segmented" | "select";
  /** Non-empty disables the control and explains itself on hover. */
  disabledReason?: string;
  /** Mono value, Pill or Button between the text and the control. */
  trailing?: ReactNode;
  /** Inline result line under the row. */
  status?: ReactNode;
  /** Full-width slot under the title block — sliders, tables, inline editors. */
  children?: ReactNode;
  /** Overrides the registry description for a row whose sentence depends on live state. */
  description?: ReactNode;
}

const OFF_ON = [
  { value: false, label: "OFF" },
  { value: true, label: "ON" },
] as const;

export function RegistryRow({
  k,
  as,
  disabledReason,
  trailing,
  status,
  children,
  description,
}: RegistryRowProps) {
  const spec = specFor(k);
  const value = useSetting(k);
  // A row for a key nobody registered draws nothing rather than an untitled control: the registry is
  // the source of the copy, so there is no row to draw without it.
  if (spec === undefined) return null;

  const disabled = disabledReason !== undefined && disabledReason.length > 0;
  const shape = as ?? (spec.type === "boolean" ? "toggle" : "select");

  return (
    <SettingRow
      title={spec.label}
      description={description ?? spec.description}
      disabled={disabled}
      status={status}
      control={(ids) => (
        <>
          {trailing}
          {shape === "toggle" ? (
            <Toggle
              checked={value === true}
              onCheckedChange={(next) => {
                writeSetting(k, next);
              }}
              disabled={disabled}
              aria-labelledby={ids.titleId}
              title={disabledReason}
            />
          ) : shape === "segmented" ? (
            <Segmented
              options={[...OFF_ON]}
              value={value === true}
              onChange={(next) => {
                writeSetting(k, next);
              }}
              accentValue
              size="sm"
              label={spec.label}
              className={disabled ? "pointer-events-none" : undefined}
            />
          ) : (
            <Select
              value={typeof value === "string" ? value : String(spec.default)}
              onValueChange={(next) => {
                writeSetting(k, next);
              }}
              options={spec.options ?? []}
              label={spec.label}
              disabled={disabled}
              size="sm"
            />
          )}
        </>
      )}
    >
      {children}
    </SettingRow>
  );
}
