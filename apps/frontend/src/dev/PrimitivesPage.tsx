import {
  Cpu,
  Folder,
  GitBranch,
  Search,
  Send,
  TrendingDown,
  TrendingUp,
  X,
  Zap,
} from "lucide-react";
import { useState } from "react";

import {
  Badge,
  Button,
  Chip,
  IconButton,
  Kbd,
  Meter,
  RadioCardGroup,
  Section,
  Segmented,
  Select,
  SettingRow,
  SettingsCard,
  Slider,
  StatTile,
  Toggle,
  Tooltip,
  TwoCol,
} from "@/components/ui";

import { Group, Row } from "./layout";

/* /dev/primitives — 00-foundation.md's deliverable: "a `/dev/primitives` route
 * rendering every primitive in every state".
 *
 * This is the visual check the tests cannot do: `vitest.config.ts` sets
 * `css: false`, so no test in this repo can see a colour or a size. Open this
 * page at 100% zoom against `new_disgn/png/` and the numbers either match or
 * they do not.
 */
export function PrimitivesPage() {
  const [toggles, setToggles] = useState({ a: true, b: false, c: true });
  const [gpu, setGpu] = useState<"off" | "on">("on");
  const [view, setView] = useState<"unified" | "split">("unified");
  const [strategy, setStrategy] = useState("even");
  const [context, setContext] = useState(32768);
  const [temperature, setTemperature] = useState(0.7);
  const [posture, setPosture] = useState("default");
  const [chip, setChip] = useState(false);

  return (
    <div className="zoc-scroll h-full overflow-y-auto bg-bg-1">
      <div className="mx-auto flex w-[1000px] flex-col gap-8 px-8 py-10">
        <header className="flex flex-col gap-1">
          <h1 className="font-ui text-[22px] leading-tight text-text-0">Primitives</h1>
          <p className="font-ui text-[14px] text-text-2">
            Every primitive in every state. Compare against{" "}
            <span className="font-mono text-text-1">new_disgn/png/</span> at 100% zoom.
          </p>
        </header>

        <Group title="Button">
          <Row label="variants">
            <Button variant="primary">Start run</Button>
            <Button variant="secondary">Cancel</Button>
            <Button variant="ghost">Skip</Button>
            <Button variant="danger">Delete workspace</Button>
          </Row>
          <Row label="sizes">
            <Button size="sm">sm · 28px</Button>
            <Button size="md">md · 32px</Button>
            <Button size="lg">lg · 42px</Button>
          </Row>
          <Row label="with icons">
            <Button icon={Send}>Send</Button>
            <Button variant="secondary" iconRight={GitBranch}>
              Create worktree
            </Button>
            <Button size="lg" icon={Cpu}>
              Load model
            </Button>
          </Row>
          <Row label="disabled">
            <Button disabled>Primary</Button>
            <Button variant="secondary" disabled>
              Secondary
            </Button>
            <Button variant="ghost" disabled>
              Ghost
            </Button>
            <Button variant="danger" disabled>
              Danger
            </Button>
          </Row>
        </Group>

        <Group title="IconButton">
          <Row label="tones">
            <IconButton icon={Search} label="Search sessions" />
            <IconButton icon={Send} label="Send" tone="accent" />
            <IconButton icon={X} label="Delete" tone="del" />
          </Row>
          <Row label="sizes and frames">
            <IconButton icon={X} label="Close panel" size={20} />
            <IconButton icon={Search} label="Search" size={26} bordered />
            <IconButton icon={Send} label="Send message" size={28} bordered tone="accent" />
            <IconButton icon={Search} label="Active filter" active />
            <IconButton icon={Search} label="Unavailable" disabled />
          </Row>
          <Row label="with tooltip (400ms)">
            <Tooltip content="Review changes  ^⌥R">
              <IconButton icon={GitBranch} label="Review changes" />
            </Tooltip>
          </Row>
        </Group>

        <Group title="Chip">
          <Row label="static label / menu / selectable">
            <Chip icon={Folder}>zoc_canvas</Chip>
            <Chip icon={Cpu} menu onClick={() => undefined}>
              qwen3-coder-30b · Q4_K_M
            </Chip>
            <Chip selected={chip} onClick={() => setChip((v) => !v)}>
              Interactive
            </Chip>
          </Row>
          <Row label="tones and sizes">
            <Chip tone="accent">accent</Chip>
            <Chip tone="add">add</Chip>
            <Chip tone="warn">warn</Chip>
            <Chip tone="del">del</Chip>
            <Chip size="sm">sm · 22px</Chip>
          </Row>
        </Group>

        <Group title="Badge / Pill">
          <Row label="tones">
            <Badge tone="neutral">neutral</Badge>
            <Badge tone="accent">recommended</Badge>
            <Badge tone="add">passing</Badge>
            <Badge tone="warn">slow</Badge>
            <Badge tone="del">failed</Badge>
            <Badge tone="info">unstaged</Badge>
            <Badge tone="violet">reasoning</Badge>
          </Row>
          <Row label="dot / size / flat">
            <Badge tone="add" dot>
              connected
            </Badge>
            <Badge tone="warn" dot size="sm">
              degraded
            </Badge>
            <Badge tone="info" soft={false}>
              3
            </Badge>
          </Row>
        </Group>

        <Group title="Kbd">
          <Row label="caps">
            <Kbd>⌘K</Kbd>
            <Kbd keys={["^", "⌥", "R"]} />
            <Kbd>Esc</Kbd>
            <Kbd>⇧⏎</Kbd>
          </Row>
        </Group>

        <Group title="Toggle">
          <Row label="on / off / disabled">
            <Toggle
              label="Stream responses"
              checked={toggles.a}
              onCheckedChange={(v) => setToggles((t) => ({ ...t, a: v }))}
            />
            <Toggle
              label="Quantize KV cache"
              checked={toggles.b}
              onCheckedChange={(v) => setToggles((t) => ({ ...t, b: v }))}
            />
            <Toggle
              label="Locked by ZOC_OFFLINE"
              checked
              disabled
              onCheckedChange={() => undefined}
            />
          </Row>
        </Group>

        <Group title="Segmented">
          <Row label="OFF | ON (accent on)">
            <Segmented
              label="GPU 0 offload"
              value={gpu}
              onChange={setGpu}
              accentValue="on"
              options={[
                { value: "off", label: "OFF" },
                { value: "on", label: "ON" },
              ]}
            />
          </Row>
          <Row label="neutral pair (no accent slot)">
            <Segmented
              label="Diff view"
              value={view}
              onChange={setView}
              options={[
                { value: "unified", label: "Unified" },
                { value: "split", label: "Split" },
              ]}
            />
          </Row>
          <Row label="with a disabled slot">
            <Segmented
              label="Effort"
              value="balanced"
              onChange={() => undefined}
              options={[
                { value: "fast", label: "Fast" },
                { value: "balanced", label: "Balanced" },
                { value: "thorough", label: "Thorough", disabled: true },
              ]}
            />
          </Row>
        </Group>

        <Group title="Select">
          <Row label="md / sm / disabled">
            <Select
              label="Split strategy"
              value={strategy}
              onValueChange={setStrategy}
              options={[
                { value: "even", label: "Split evenly" },
                { value: "primary", label: "Primary GPU first", hint: "6.0 GB" },
                { value: "manual", label: "Manual per-GPU" },
              ]}
            />
            <Select
              size="sm"
              label="Update channel"
              value="stable"
              onValueChange={() => undefined}
              options={[
                { value: "stable", label: "Stable" },
                { value: "beta", label: "Beta" },
                { value: "nightly", label: "Nightly" },
              ]}
            />
            <Select
              label="Unavailable"
              disabled
              value="none"
              onValueChange={() => undefined}
              options={[{ value: "none", label: "No GPU detected" }]}
            />
          </Row>
        </Group>

        <Group title="Slider">
          <div className="flex w-[420px] flex-col gap-4">
            <LabelledSlider
              label="Context length"
              value={context}
              min={4096}
              max={262144}
              step={4096}
              onChange={setContext}
              valueText={`${Math.round(context / 1024)}k tokens`}
            />
            <LabelledSlider
              label="Temperature"
              value={temperature}
              min={0}
              max={2}
              step={0.05}
              onChange={setTemperature}
              valueText={temperature.toFixed(2)}
            />
            <LabelledSlider
              label="Disabled"
              value={12}
              min={0}
              max={40}
              onChange={() => undefined}
              valueText="12 layers"
              disabled
            />
          </div>
        </Group>

        <Group title="Meter">
          <div className="flex flex-col gap-2 font-mono text-[11px] text-text-2">
            {[0, 0.25, 0.6, 0.85, 0.95, 1].map((v) => (
              <span key={v} className="flex items-center gap-3">
                <Meter value={v} />
                <span className="w-[64px] text-text-3">{Math.round(v * 100)}%</span>
                <Meter value={v} kind="ram" />
                <span className="text-text-3">ram</span>
              </span>
            ))}
          </div>
        </Group>

        <Group title="StatTile">
          <div className="flex w-full gap-4">
            <StatTile label="Active sessions" value="3" delta="+1 today" deltaIcon={TrendingUp} />
            <StatTile label="Models loaded" value="1" delta="qwen3-coder-30b" />
            <StatTile
              label="Median duration"
              value="3m 41s"
              delta="−22s vs last week"
              deltaIcon={TrendingDown}
            />
            {/* Muted: a token count is context, not a change. The only delta in the
                whole export that is not accent. */}
            <StatTile
              label="Spend this month"
              value="$0.00"
              delta="4.8M tokens"
              deltaIcon={Zap}
              deltaTone="muted"
            />
          </div>
        </Group>

        <Group title="RadioCard">
          <RadioCardGroup
            label="Approval posture"
            value={posture}
            onValueChange={setPosture}
            className="w-full"
            options={[
              {
                value: "ask",
                title: "Ask every time",
                description: "Nothing runs or is written without your confirmation.",
                trailing: "low",
                trailingTone: "add",
              },
              {
                value: "default",
                title: "Default approvals",
                description: "Reads and searches run freely; writes and commands ask.",
                badge: "recommended",
                trailing: "medium",
                trailingTone: "warn",
              },
              {
                value: "worktree",
                title: "Auto-approve in worktree",
                description: "Full autonomy inside an isolated git worktree only.",
                trailing: "medium",
                trailingTone: "warn",
              },
              {
                value: "full",
                title: "Full auto",
                description: "Writes, commands and commits run without asking.",
                badge: "risky",
                badgeTone: "warn",
                trailing: "high",
                trailingTone: "del",
              },
            ]}
          />
        </Group>

        <Group title="SettingsCard / SettingRow / Section / TwoCol">
          <TwoCol className="w-full">
            <Section title="Startup">
              <SettingsCard>
                <SettingRow
                  title="Launch ZOC at login"
                  description="Starts minimised in the tray."
                  control={(ids) => (
                    <Toggle
                      checked={toggles.c}
                      onCheckedChange={(v) => setToggles((t) => ({ ...t, c: v }))}
                      aria-labelledby={ids.titleId}
                    />
                  )}
                />
                <SettingRow
                  title="Default workspace"
                  description="Opened when no folder is remembered."
                  control={
                    <Select
                      size="sm"
                      label="Default workspace"
                      value="canvas"
                      onValueChange={() => undefined}
                      options={[{ value: "canvas", label: "~/code/zoc_canvas" }]}
                    />
                  }
                />
                <SettingRow
                  title="Current build"
                  control={
                    <span className="font-mono text-[11px] text-text-2">0.9.2 (a1f2c3d)</span>
                  }
                />
              </SettingsCard>
            </Section>
            <Section title="Data">
              <SettingsCard>
                <SettingRow
                  title="Session history"
                  description="Transcripts, diffs and checkpoints."
                  control={
                    <>
                      <span className="font-mono text-[11px] text-text-2">1.4 GB</span>
                      <Button size="sm" variant="secondary">
                        Manage
                      </Button>
                    </>
                  }
                />
                <SettingRow
                  title="Cached model metadata"
                  description="Registry listings and hardware fit results."
                  control={
                    <>
                      <span className="font-mono text-[11px] text-text-2">82 MB</span>
                      <Button size="sm" variant="danger">
                        Clear
                      </Button>
                    </>
                  }
                  status={<span className="font-ui text-[10.5px] text-add">Cleared 82 MB.</span>}
                />
                <SettingRow
                  title="Unavailable while offline"
                  disabled
                  control={
                    <Toggle
                      checked={false}
                      disabled
                      onCheckedChange={() => undefined}
                      label="Unavailable"
                    />
                  }
                />
              </SettingsCard>
            </Section>
          </TwoCol>
        </Group>
      </div>
    </div>
  );
}

function LabelledSlider({
  label,
  valueText,
  ...props
}: React.ComponentProps<typeof Slider> & { label: string; valueText: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between">
        <span className="font-ui text-[12px] text-text-1">{label}</span>
        <span className="font-mono text-[11px] text-text-2">{valueText}</span>
      </div>
      <Slider label={label} valueText={valueText} {...props} />
    </div>
  );
}
