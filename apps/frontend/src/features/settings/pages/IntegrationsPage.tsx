/**
 * Settings → Integrations — 05-settings-pages.md §5.7, frame `png/22-settings-integrations.png`.
 *
 * ## Two of the nine cards are real, and they are the two that matter
 *
 * **Local filesystem** is the workspace grant: Desktop_Core resolves every `fs_*` call against the root
 * on this page and refuses anything outside it, so the card reports the folder and the protections that
 * are actually in force. **Local API** is Agent_Runtime's HTTP endpoint, reported with its real port and
 * process state — the thing an external tool would point at.
 *
 * The Git panel supports manual GitHub pull request publication through the desktop vault.
 * Broader integration cards report the subsystem each would need.
 *
 * The keychain half of that promise *is* real and already used: `lib/secure-store.ts` holds provider keys
 * through `secret_set`, which is where a service token would go too. The card for the store says which
 * backend answered, because "this session only" is a materially weaker promise than "OS keychain".
 */

import { CircleCheck, CircleOff, Plug, RadioTower } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { Pill, Section, SettingRow, SettingsCard } from "@/components/ui";
import { MISSING } from "@/lib/format-elapsed";
import { secureStore, type SecretBackend } from "@/lib/secure-store";
import { agentRuntimeStatus, type RuntimeStatus } from "@/lib/tauri-bridge";
import { getTrustConfig } from "@/lib/trust";
import { useWorkingPage } from "@/screens/working-page-store";

import { SettingsPage } from "../SettingsPage";

const BACKEND_LABEL: Record<SecretBackend, string> = {
  keychain: "OS keychain",
  vault: "encrypted file on this machine",
  degraded: "memory, this session only",
};

/** The services the export offers to connect, and the piece each one is missing. */
const UNAVAILABLE: readonly { name: string; description: string; needs: string }[] = [
  {
    name: "Docker",
    description: "Would list local containers and images.",
    needs: "a Docker socket read in Desktop_Core",
  },
  {
    name: "GitLab",
    description: "Merge requests and pipeline status.",
    needs: "the same OAuth flow, plus a GitLab client",
  },
  {
    name: "Jira",
    description: "Pull issue context into a session.",
    needs: "the same OAuth flow, plus a Jira client",
  },
  {
    name: "Slack",
    description: "Post run summaries to a channel.",
    needs: "an outgoing webhook path, which no code in this build has",
  },
  {
    name: "zoc CLI",
    description: "Would drive a session from a terminal.",
    needs: "a CLI binary; this build ships the desktop app only",
  },
];

export function IntegrationsPage() {
  const workspaceRoot = useWorkingPage().workspaceRoot;
  const [runtime, setRuntime] = useState<RuntimeStatus | null>(null);
  const [backend, setBackend] = useState<SecretBackend | null>(null);

  useEffect(() => {
    let live = true;
    void agentRuntimeStatus().then((next) => {
      if (live) setRuntime(next);
    });
    void secureStore.status().then((status) => {
      if (live) setBackend(status.backend);
    });
    return () => {
      live = false;
    };
  }, []);

  const trust = getTrustConfig();
  const protections = [
    trust.protectDeletions ? "deletions confirmed" : null,
    trust.protectDotfiles ? "dotfiles confirmed" : null,
    trust.protectExternal ? "writes outside the root confirmed" : null,
  ].filter((entry): entry is string => entry !== null);

  return (
    <SettingsPage title="Integrations">
      <Section title="Connected">
        <SettingsCard>
          <Card
            icon={CircleCheck}
            title="Local filesystem"
            description={
              workspaceRoot === null
                ? "No workspace is open, so nothing is granted."
                : `${workspaceRoot} · ${protections.length === 0 ? "no protections enabled" : protections.join(", ")}`
            }
            tone={workspaceRoot === null ? "warn" : "add"}
            state={workspaceRoot === null ? "no grant" : "granted"}
          />
          <Card
            icon={RadioTower}
            title="Local API"
            description={
              runtime === null
                ? "Desktop_Core did not answer, so the runtime's endpoint is unknown."
                : `127.0.0.1:${runtime.port === null ? MISSING : String(runtime.port)} · Agent_Runtime, bearer-token authenticated per launch`
            }
            tone={runtime?.running === true ? "add" : "warn"}
            state={runtime?.status ?? (runtime?.running === true ? "running" : "stopped")}
          />
          <Card
            icon={Plug}
            title="Secret store"
            description={
              backend === null
                ? "Reading the backend…"
                : `Provider keys and service tokens are held in the ${BACKEND_LABEL[backend]}.`
            }
            tone={backend === "keychain" ? "add" : backend === null ? "neutral" : "warn"}
            state={backend ?? "…"}
          />
        </SettingsCard>
      </Section>

      <Section title="External services">
        <SettingsCard>
          <SettingRow
            title="GitHub pull requests"
            description="Save a repository-scoped personal access token and review each request in the Git panel."
            control={<span className="text-text-3">Git panel</span>}
          />
        </SettingsCard>
      </Section>

      <Section title="Not available in this build">
        <SettingsCard>
          {UNAVAILABLE.map((service) => (
            <SettingRow
              key={service.name}
              title={service.name}
              description={`${service.description} Needs ${service.needs}.`}
              disabled
              control={
                <>
                  <CircleOff size={14} strokeWidth={1.9} className="text-text-3" aria-hidden />
                  <span className="font-mono text-[10.5px] text-text-3">not built</span>
                </>
              }
            />
          ))}
        </SettingsCard>
      </Section>
    </SettingsPage>
  );
}

function Card({
  icon: Icon,
  title,
  description,
  tone,
  state,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  tone: "add" | "warn" | "neutral";
  state: string;
}) {
  return (
    <SettingRow
      title={title}
      description={description}
      control={
        <>
          <Icon
            size={14}
            strokeWidth={1.9}
            className={tone === "add" ? "text-accent" : "text-text-3"}
            aria-hidden
          />
          <Pill size="sm" tone={tone}>
            {state}
          </Pill>
        </>
      }
    />
  );
}
