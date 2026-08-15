import { useCallback, useEffect, useState } from "react";
import { CheckCircle2, Loader2, LockKeyhole, ShieldOff, Trash2, WifiOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import {
  desktopConfigGet,
  desktopConfigSet,
  offlineSet,
  offlineStatus,
  telemetryClear,
  telemetryStats,
  type DesktopConfig,
  type OfflineStatus,
  type TelemetryStats,
} from "@/lib/tauri-bridge";
import { TELEMETRY_ENDPOINT, invalidateConsent } from "@/lib/telemetry";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Settings → Privacy (§11.2).
 *
 * The single switch is the authoritative consent flag: turning it off stops
 * collection at the Rust write path, so no further events are recorded and
 * nothing can be uploaded.
 */
export function PrivacySection() {
  const [config, setConfig] = useState<DesktopConfig | null>(null);
  const [stats, setStats] = useState<TelemetryStats | null>(null);
  const [networkPolicy, setNetworkPolicy] = useState<OfflineStatus | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [offlineBusy, setOfflineBusy] = useState(false);

  const refresh = useCallback(async () => {
    const [cfg, current, policy] = await Promise.all([
      desktopConfigGet(),
      telemetryStats(),
      offlineStatus().catch(() => null),
    ]);
    setConfig(cfg);
    setStats(current);
    setNetworkPolicy(policy);
    setPolicyError(
      policy === null ? "Offline policy is unavailable outside the desktop runtime." : null,
    );
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const toggle = async (enabled: boolean) => {
    if (!config) return;
    setBusy(true);
    try {
      const next = await desktopConfigSet({ ...config, telemetry_opt_in: enabled });
      setConfig(next);
      // The cached consent flag would otherwise keep the old answer.
      invalidateConsent();
      await refresh();
      toast.message(enabled ? "Anonymous usage stats enabled" : "Telemetry disabled");
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    await telemetryClear();
    await refresh();
    toast.success("Local telemetry data deleted");
  };

  const toggleOffline = async (enabled: boolean) => {
    if (networkPolicy === null || networkPolicy.enforced_by_env) return;
    setOfflineBusy(true);
    setPolicyError(null);
    try {
      const next = await offlineSet(enabled);
      setNetworkPolicy(next);
      toast.message(enabled ? "Offline mode enforced" : "Normal network operation restored");
    } catch (cause) {
      setPolicyError(cause instanceof Error ? cause.message : "Offline mode could not be changed.");
    } finally {
      setOfflineBusy(false);
    }
  };

  const optedIn = !!config?.telemetry_opt_in;

  return (
    <section className="space-y-6">
      <header className="space-y-1">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          <ShieldOff className="h-4 w-4" /> Privacy
        </h2>
        <p className="text-xs text-muted-foreground">
          Zoc is local-first. Nothing leaves your machine unless you turn the switch below on.
        </p>
      </header>

      <div
        data-zoc-offline-policy={
          networkPolicy?.enforced_by_env === true
            ? "environment"
            : networkPolicy?.enabled === true
              ? "offline"
              : "normal"
        }
        className="rounded-[var(--zoc-radius-card)] border p-3"
        style={{
          borderColor: networkPolicy?.enabled === true ? "var(--zoc-agent)" : "var(--zoc-border)",
          backgroundColor: "var(--zoc-elev-1)",
        }}
      >
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              {networkPolicy?.enforced_by_env === true ? (
                <LockKeyhole className="size-4" style={{ color: "var(--zoc-agent)" }} />
              ) : networkPolicy?.enabled === true ? (
                <WifiOff className="size-4" style={{ color: "var(--zoc-agent)" }} />
              ) : (
                <CheckCircle2 className="size-4" style={{ color: "var(--zoc-success)" }} />
              )}
              <Label htmlFor="offline-toggle" style={{ fontSize: "var(--zoc-text-body)" }}>
                Enforced offline mode
              </Label>
            </div>
            <p style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-meta)" }}>
              {networkPolicy === null
                ? "The effective network policy could not be read."
                : networkPolicy.enforced_by_env
                  ? "Offline mode is required by the environment. The setting is locked for this process."
                  : networkPolicy.enabled
                    ? "Only the effective allow-list below may be reached. Turn this off to restore normal operation immediately."
                    : "Normal operation is active. Turn this on to refuse non-loopback outbound requests without restarting."}
            </p>
          </div>
          <Switch
            id="offline-toggle"
            checked={networkPolicy?.enabled === true}
            disabled={networkPolicy === null || networkPolicy.enforced_by_env || offlineBusy}
            aria-label="Enforced offline mode"
            onCheckedChange={(value) => void toggleOffline(value)}
          />
        </div>

        {networkPolicy === null ? null : (
          <div
            className="mt-3 grid gap-3 border-t pt-3"
            style={{ borderColor: "var(--zoc-border)" }}
          >
            <div>
              <div
                className="mb-1 uppercase tracking-wide"
                style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-label)" }}
              >
                Effective allow-list
              </div>
              {networkPolicy.allow_list.length === 0 ? (
                <p style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-meta)" }}>
                  No destinations are allow-listed.
                </p>
              ) : (
                <ul role="list" className="flex flex-wrap gap-1.5" data-zoc-offline-allow-list="">
                  {networkPolicy.allow_list.map((entry) => (
                    <li
                      key={entry}
                      className="rounded-[var(--zoc-radius-chip)] border px-1.5 py-0.5 font-mono"
                      style={{
                        borderColor: "var(--zoc-border)",
                        color: "var(--zoc-text-secondary)",
                        fontSize: "var(--zoc-text-label)",
                      }}
                    >
                      {entry}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <div
                className="mb-1 uppercase tracking-wide"
                style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-label)" }}
              >
                Blocked while offline
              </div>
              {networkPolicy.blocked_categories.length === 0 ? (
                <p style={{ color: "var(--zoc-text-muted)", fontSize: "var(--zoc-text-meta)" }}>
                  No categories are currently blocked.
                </p>
              ) : (
                <ul role="list" className="flex flex-wrap gap-1.5" data-zoc-offline-blocked="">
                  {networkPolicy.blocked_categories.map((category) => (
                    <li
                      key={category}
                      className="rounded-[var(--zoc-radius-chip)] border px-1.5 py-0.5"
                      style={{
                        borderColor: "var(--zoc-border)",
                        color: "var(--zoc-text-secondary)",
                        fontSize: "var(--zoc-text-label)",
                      }}
                    >
                      {category}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        )}

        {policyError === null ? null : (
          <p
            role="status"
            className="mt-2"
            style={{ color: "var(--zoc-ember)", fontSize: "var(--zoc-text-label)" }}
          >
            {policyError}
          </p>
        )}
      </div>

      <div className="flex items-start justify-between gap-4 rounded-lg border border-border p-3">
        <div className="space-y-1">
          <Label htmlFor="telemetry-toggle" className="text-xs font-medium">
            Share anonymous usage stats
          </Label>
          <p className="text-[11px] text-muted-foreground">
            No code, no file names, no personal data — only counters like run duration, which mode
            you used, and whether a run succeeded.
          </p>
          <p className="text-[10.5px] text-muted-foreground">
            When enabled, batches are sent to{" "}
            <code className="font-mono">{TELEMETRY_ENDPOINT}</code>.
          </p>
        </div>
        <Switch
          id="telemetry-toggle"
          checked={optedIn}
          disabled={busy || !config}
          onCheckedChange={(v) => void toggle(v)}
        />
      </div>

      {stats && (
        <div className="rounded-lg border border-border p-3 text-xs">
          <div className="mb-2 font-medium">Local telemetry store</div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-muted-foreground">
            <dt>Pending events</dt>
            <dd className="font-mono">{stats.events}</dd>
            <dt>Size</dt>
            <dd className="font-mono">{formatBytes(stats.bytes)}</dd>
            <dt>Location</dt>
            <dd className="truncate font-mono" title={stats.path}>
              {stats.path || "—"}
            </dd>
          </dl>
          <Button
            size="sm"
            variant="ghost"
            className="mt-2 text-destructive"
            disabled={stats.events === 0}
            onClick={() => void clear()}
          >
            {busy ? (
              <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="mr-1 h-3.5 w-3.5" />
            )}
            Delete local telemetry data
          </Button>
        </div>
      )}
    </section>
  );
}
