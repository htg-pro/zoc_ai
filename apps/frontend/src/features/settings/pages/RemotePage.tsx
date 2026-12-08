/**
 * Settings → Remote — P4 item 24.
 *
 * ## What this page is, and what item 24 actually turned out to be
 *
 * The plan reads "remote access — build the UI as real `.ts`, not a JS app inside a Rust string
 * literal". The transport was already here and already good: `apps/desktop/src/share.rs` is a
 * read-only LAN share with a real security posture — opt-in, token-gated, `GET`/`HEAD` only, an
 * allowlist of exactly two upstream routes, and a loopback-only proxy. `lib/tauri-bridge.ts` wrapped
 * all three commands, `capabilities/default.json` granted them, `lib/viewer-context.ts` reads the
 * viewer's own `?token=&runId=`, and `share.rs` has tests.
 *
 * **Nothing in the app called any of it.** A repo-wide search for `shareSession` found the bridge
 * wrapper and no component. So this page is item 24's missing half: the surface that makes a built,
 * tested feature reachable, written as ordinary TSX — which is the shape the plan asked for, arrived at
 * from the other direction.
 *
 * ## Read-only, and the page says so rather than implying it
 *
 * The posture is enforced in Rust and *restated* here, because a user about to put a URL on their LAN
 * needs to know what a viewer can do before they press the button, not after. Each row below names the
 * mechanism, not a reassurance: methods other than `GET`/`HEAD` are refused before the path is even
 * examined, and `POST /v1/agent/run` is not on the proxy allowlist, so a viewer cannot start a run or
 * answer an approval.
 *
 * ## Why the start control lives here and takes the newest run
 *
 * `share_session` needs a run id: the share exposes one run's event stream and its replay, and nothing
 * else. The newest run of the open session is the only one a user could mean from a settings popup, and
 * a page that could share *any* past run would need a run picker that belongs on the timeline.
 *
 * A session with no runs yet gets an explanation instead of a disabled button with no reason.
 */

import { Copy, RadioTower, Square } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Button, EmptyState, Pill, Section, SettingRow, SettingsCard } from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import { viewerUrl } from "@/lib/share-link";
import { shareSession, shareSessionStatus, shareSessionStop, type ShareInfo } from "@/lib/tauri-bridge";
import { useAgentChat } from "@/screens/agent-chat-store";

import { SettingsPage } from "../SettingsPage";

/** The newest run of the open session, or null when nothing has run yet. */
function newestRunId(turns: readonly { runId: string | null }[]): string | null {
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const runId = turns[index]?.runId;
    if (typeof runId === "string" && runId.length > 0) return runId;
  }
  return null;
}

export function RemotePage() {
  const { turns } = useAgentChat();
  const [share, setShare] = useState<ShareInfo | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const runId = newestRunId(turns);

  const refresh = useCallback(async () => {
    setShare(await shareSessionStatus());
    setLoaded(true);
  }, []);

  useEffect(() => {
    void refresh();
    // Polled while the popup is open, for the viewer count: the share counts viewers in Rust and emits
    // no event for them, so the alternative to a poll is a number that is wrong as soon as it is drawn.
    const timer = setInterval(() => {
      void refresh();
    }, 3_000);
    return () => {
      clearInterval(timer);
    };
  }, [refresh]);

  return (
    <SettingsPage title="Remote">
      <Section title="Read-only share">
        {share === null ? (
          <SettingsCard className="px-0 py-0">
            <EmptyState
              icon={RadioTower}
              title={!loaded ? "Checking…" : "Sharing is off"}
              hint={
                runId === null
                  ? "Nothing has run in this session yet. A share exposes one run's event stream, so there is nothing to share until the agent has started."
                  : "Start a share to let another device on this network watch this run. Viewers can watch and nothing else — no runs, no approvals, no files."
              }
            />
          </SettingsCard>
        ) : (
          <SettingsCard>
            <SettingRow
              title="Viewer link"
              description={viewerUrl(share)}
              control={
                <Button
                  size="sm"
                  variant="secondary"
                  icon={Copy}
                  onClick={() => {
                    void copyText(viewerUrl(share)).then(setCopied);
                  }}
                >
                  {copied ? "Copied" : "Copy"}
                </Button>
              }
            />
            <SettingRow
              title="Address"
              description="Bound to this machine's LAN address. Devices outside this network cannot reach it, and nothing is published to the internet."
              control={
                <span className="font-mono text-[11px] text-text-3">
                  {share.lan_ip}:{String(share.port)}
                </span>
              }
            />
            <SettingRow
              title="Watching now"
              description="Live viewers connected to the event stream."
              control={<span className="font-mono text-[11px] text-text-1">{String(share.viewers)}</span>}
            />
            <SettingRow
              title="Run"
              description="A share carries exactly one run. Stop it to share a different one."
              control={<span className="font-mono text-[10.5px] text-text-3">{share.run_id}</span>}
            />
          </SettingsCard>
        )}

        {error === null ? null : (
          <p role="alert" className="font-ui text-[11px] text-del">
            {error}
          </p>
        )}

        {share === null ? (
          <Button
            size="sm"
            className="self-start"
            disabled={busy || runId === null}
            title={runId === null ? "No run has started in this session yet." : undefined}
            onClick={() => {
              if (runId === null) return;
              setBusy(true);
              setError(null);
              shareSession(runId)
                .then(setShare)
                // The Rust side answers *why* — the sidecar is not up, the port could not be bound — and
                // that sentence is the whole value of the failure path.
                .catch((cause: unknown) => {
                  setError(cause instanceof Error ? cause.message : String(cause));
                })
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            {busy ? "Starting…" : "Start share"}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="danger"
            icon={Square}
            className="self-start"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void shareSessionStop()
                .then(refresh)
                .finally(() => {
                  setBusy(false);
                });
            }}
          >
            Stop sharing
          </Button>
        )}
      </Section>

      <Section title="What a viewer can do">
        <SettingsCard>
          <SettingRow
            title="Watch this run"
            description="The event stream and its replay, proxied from the loopback gateway. That is the entire surface."
            control={
              <Pill size="sm" tone="add">
                allowed
              </Pill>
            }
          />
          <SettingRow
            title="Start a run, or answer an approval"
            description="Refused by construction: only GET and HEAD are dispatched at all, and the proxy allowlist holds the two event routes — POST /v1/agent/run is not reachable from the share at any path."
            control={
              <Pill size="sm" tone="warn">
                refused
              </Pill>
            }
          />
          <SettingRow
            title="Read your files"
            description="No file route is proxied. The workspace is reached only through the app on this machine."
            control={
              <Pill size="sm" tone="warn">
                refused
              </Pill>
            }
          />
          <SettingRow
            title="Watch without the link"
            description="Live data needs the 16-character token from the URL, compared in constant time. Only the static app bundle is public, and it is the same bundle the installer ships."
            control={
              <Pill size="sm" tone="add">
                token
              </Pill>
            }
          />
        </SettingsCard>
      </Section>

      <Section title="Reach">
        <SettingsCard>
          <SettingRow
            title="This network only"
            description="The listener binds the LAN interface while a share is running and closes when you stop it. There is no tunnel, no relay and no account — access from outside this network is not built."
            control={
              <Pill size="sm" tone="add">
                LAN
              </Pill>
            }
          />
          <SettingRow
            title="Plain HTTP"
            description="A LAN viewer's traffic is not encrypted, so treat a share like a screen in the room: fine among people you would show the screen to, not for a public or shared network."
            control={
              <Pill size="sm" tone="warn">
                unencrypted
              </Pill>
            }
          />
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}
