import { useEffect, useState } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  REDUCE_MOTION_KEY,
  effectiveSource,
  getReduceMotion,
  setSetting,
  specFor,
  subscribeSettings,
  type ReduceMotionPreference,
} from "@/lib/settings";

/**
 * Appearance — ui-rebuild UR4.6, UR4.7, UR4.8.
 *
 * This is the section the audit (task 6.1) found with nothing behind it: three controls — theme,
 * density, reduce motion — held in `useState`, so density and motion did nothing at all and the
 * theme was forgotten on reload. Every control here is now a registry setting with a consumer, and
 * the two that had none are gone rather than left decorative.
 *
 * **Why there is no theme control.** One theme ships. The token set is dark-only and its contrast
 * pairs are property-tested against those exact values (`features/chat/tokens.ts`), so a "light"
 * option would render a surface whose label contrast nobody has measured. The requirements put a
 * light theme out of scope for this release (A1); a select offering it would be the control that
 * refuses, which is what UR4.7 forbids. The statement below says so instead.
 *
 * **Why there is no density control.** Density is a spacing system, not a stored value: nothing in
 * the app reads one today, and a setting whose only effect is to be saved is the defect this section
 * is being fixed for.
 */
export function AppearanceSection() {
  const [reduceMotion, setReduceMotion] = useState<ReduceMotionPreference>(getReduceMotion);

  // The registry is the source of truth, not this component: the same value is read by
  // `useReducedMotion` on every animated surface, and a copy here that drifted would show the user
  // a preference the app is not obeying.
  useEffect(() => subscribeSettings(() => setReduceMotion(getReduceMotion())), []);

  const spec = specFor(REDUCE_MOTION_KEY);
  const source = effectiveSource(REDUCE_MOTION_KEY);

  return (
    <div className="space-y-4">
      <header>
        <h1 className="text-lg font-semibold tracking-tight">Appearance</h1>
        <p className="mt-1 text-sm text-muted-foreground">Theme and motion.</p>
      </header>

      <Card>
        <CardHeader>
          <CardTitle>Theme</CardTitle>
          <CardDescription>
            Zoc AI ships one theme. Its colour pairs are contrast-audited against these exact
            values, so a second palette is a measured change rather than a preference.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex items-center gap-3">
            <span
              aria-hidden
              className="size-8 rounded-md border"
              style={{ backgroundColor: "var(--zoc-bg)", borderColor: "var(--zoc-border)" }}
            />
            <span
              aria-hidden
              className="size-8 rounded-md border"
              style={{ backgroundColor: "var(--zoc-panel)", borderColor: "var(--zoc-border)" }}
            />
            <span
              aria-hidden
              className="size-8 rounded-md border"
              style={{
                backgroundColor: "var(--zoc-agent-strong)",
                borderColor: "var(--zoc-border)",
              }}
            />
            <span className="text-sm text-muted-foreground">Zoc Dark · the shipped theme</span>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Motion</CardTitle>
          <CardDescription>{spec?.description}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3">
          <div className="grid grid-cols-[8rem_1fr] items-center gap-3">
            <Label htmlFor="reduce-motion">{spec?.label ?? "Reduce motion"}</Label>
            <div className="flex items-center gap-2">
              <Select
                value={reduceMotion}
                onValueChange={(value) => {
                  setSetting("user", REDUCE_MOTION_KEY, value);
                }}
              >
                <SelectTrigger id="reduce-motion" className="h-8 w-48" data-testid="reduce-motion">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(spec?.options ?? []).map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {option.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {/* Which scope the value comes from, so "why is this not the default?" has an answer. */}
              <span
                className="text-[length:var(--zoc-text-label)] text-muted-foreground"
                data-testid="reduce-motion-source"
              >
                {source === "default" ? "default" : `set in ${source} settings`}
              </span>
            </div>
          </div>
          <p className="text-[length:var(--zoc-text-label)] text-muted-foreground">
            Applies to every animated surface: the run indicator, streaming rows, the caret, and
            entrance transitions.
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
