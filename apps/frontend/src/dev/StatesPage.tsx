import { FileCode2, History, Inbox, TrendingDown, TrendingUp, Wrench } from "lucide-react";
import { useState } from "react";

import {
  AsyncBoundary,
  Button,
  EmptyState,
  ErrorState,
  ResultLine,
  Skeleton,
  SkeletonRows,
  SkeletonTile,
  StatTile,
  Toggle,
  WarnStrip,
} from "@/components/ui";

import { Group, Row, Stage } from "./layout";

/* /dev/states — 06-polish.md §6.1's deliverable: "a `/dev/states` route that
 * renders every state of every surface for visual review".
 *
 * `/dev/primitives` shows one control in all of its states. This shows one
 * *region* in all of its states, which is a different defect class: the thing that
 * goes wrong is not a wrong colour, it is a loading state 30px taller than the
 * loaded one, an empty state that draws a second border inside the card it sits
 * in, or an error card that pushes the panel wider than its column. `Stage` puts
 * the four states of a surface in identical boxes so a shift is visible by eye —
 * which is the only way it can be seen here, since `vitest.config.ts` sets
 * `css: false` and no test in this repo can measure a rendered size.
 *
 * The copy is 6.1's own, verbatim where it gives an example ("No runs yet" /
 * "Start a session and the agent's work shows up here."). A placeholder like
 * "Empty" would make the page useless for the thing it is for: reading whether
 * the sentence lands.
 *
 * The reduce-motion switch is real, not a mock. It writes the same
 * `data-reduce-motion` attribute on `<html>` that Settings → Appearance will, so
 * what this page proves is the actual wire — that the shimmer stops.
 */

/** Rows for the loaded state of the table demo, so "loaded" is comparable to "loading". */
const RUNS = [
  { id: "r-8f21", task: "Fix the SSE gap after a re-attach", files: 3, state: "merged" },
  { id: "r-8f20", task: "Add the residency planner test", files: 7, state: "review" },
  {
    id: "r-8f1e",
    task: "Unify the workspace vocabulary across the settings copy",
    files: 12,
    state: "merged",
  },
];

type Which = "loading" | "empty" | "error" | "loaded";

export function StatesPage() {
  const [reduceMotion, setReduceMotion] = useState(
    () => document.documentElement.dataset.reduceMotion === "true",
  );
  const [retried, setRetried] = useState(0);

  function setMotion(next: boolean) {
    setReduceMotion(next);
    // Exactly what the Appearance page will do — theme.css keys the opt-out off
    // this attribute, so nothing else has to know.
    document.documentElement.dataset.reduceMotion = next ? "true" : "false";
  }

  return (
    <div className="zoc-scroll h-full overflow-y-auto bg-bg-1">
      <div className="mx-auto flex w-[1000px] flex-col gap-8 px-8 py-10">
        <header className="flex flex-col gap-1">
          <h1 className="font-ui text-[22px] leading-tight text-text-0">States</h1>
          <p className="font-ui text-[14px] text-text-2">
            Every state of every region shape (06-polish §6.1). The four boxes in a row are the same
            size on purpose — a state that changes the height is a layout shift.
          </p>
        </header>

        <Group title="Controls">
          <Row label="reduce motion">
            <Toggle checked={reduceMotion} onCheckedChange={setMotion} label="Reduce motion" />
            <span className="font-ui text-[11px] text-text-3">
              Writes <span className="font-mono text-text-2">data-reduce-motion</span> on
              &lt;html&gt;. Every shimmer below should freeze to a flat bg-3 block.
            </span>
          </Row>
          <Row label="retry counter">
            <span className="font-mono text-[11px] text-text-2">
              Retry pressed {retried} time{retried === 1 ? "" : "s"}
            </span>
            <span className="font-ui text-[11px] text-text-3">
              An error card&apos;s Retry must re-run one query, never reload the window.
            </span>
          </Row>
        </Group>

        <Group title="Table region — Activity / Recent runs">
          <div className="flex items-stretch gap-3">
            {(["loading", "empty", "error", "loaded"] as Which[]).map((which) => (
              <Stage key={which} label={which}>
                <AsyncBoundary
                  loading={which === "loading"}
                  empty={which === "empty"}
                  error={
                    which === "error" && {
                      cause: "Couldn't load recent runs.",
                      detail:
                        "GET /v1/sessions?limit=50 — ECONNREFUSED 127.0.0.1:3011\n  at fetchRuns (src/lib/store.ts:1284)",
                    }
                  }
                  onRetry={() => setRetried((n) => n + 1)}
                  skeleton={<SkeletonRows count={3} />}
                  emptyState={
                    <EmptyState
                      icon={History}
                      title="No runs yet"
                      hint="Start a session and the agent's work shows up here."
                      action={{ label: "Start a session", onClick: () => undefined }}
                    />
                  }
                >
                  <div className="divide-y divide-border">
                    <div className="flex h-[36px] items-center px-3 font-mono text-[10px] uppercase tracking-[0.06em] text-text-3">
                      Run
                    </div>
                    {RUNS.map((run) => (
                      <div key={run.id} className="flex h-[51px] items-center gap-3 px-3">
                        <span className="min-w-0 flex-1 truncate font-ui text-[12px] text-text-1">
                          {run.task}
                        </span>
                        <span className="shrink-0 font-mono text-[10.5px] text-text-3">
                          {run.files} files
                        </span>
                      </div>
                    ))}
                  </div>
                </AsyncBoundary>
              </Stage>
            ))}
          </div>
        </Group>

        <Group title="Tile grid — Overview stats">
          <div className="flex items-stretch gap-3">
            <Stage label="loading" height={131}>
              <div className="flex gap-3 p-3">
                <SkeletonTile />
                <SkeletonTile />
              </div>
            </Stage>
            <Stage label="loaded" height={131}>
              <div className="flex gap-3 p-3">
                <StatTile
                  label="Runs today"
                  value="34"
                  delta="+18% vs yesterday"
                  deltaIcon={TrendingUp}
                />
                <StatTile
                  label="Needs review"
                  value="3"
                  delta="2 failed"
                  deltaIcon={TrendingDown}
                />
              </div>
            </Stage>
          </div>
        </Group>

        <Group title="Panel region — Review queue, Files tab">
          <div className="flex items-stretch gap-3">
            <Stage label="empty — review queue">
              <EmptyState
                icon={Inbox}
                title="Nothing to review"
                hint="Diffs the agent proposes land here before they touch the workspace."
                action={{ label: "Start a session", onClick: () => undefined }}
              />
            </Stage>
            <Stage label="empty — files tab">
              <EmptyState
                icon={FileCode2}
                title="No files opened"
                hint="Open a file from the tree, or let the agent open the ones it reads."
              />
            </Stage>
            <Stage label="error — no detail">
              <ErrorState
                cause="The runtime stopped responding."
                onRetry={() => setRetried((n) => n + 1)}
              />
            </Stage>
          </div>
        </Group>

        <Group title="Degraded screen — no model loaded">
          <Stage label="warn strip over the centre column" height={148}>
            <WarnStrip
              message="No model is loaded."
              action={{ label: "Load qwen3-coder-30b", onClick: () => undefined }}
            />
            <div className="flex flex-1 items-end p-3">
              <div className="flex h-[46px] w-full items-center justify-between rounded-card border border-border bg-bg-2 px-3">
                <span className="font-ui text-[12px] text-text-3">Ask anything…</span>
                {/* 6.1: "The composer's send button stays disabled while it shows." */}
                <Button size="sm" disabled>
                  Send
                </Button>
              </div>
            </div>
          </Stage>
        </Group>

        <Group title="Row-level result — settings rows">
          <Row label="failure">
            <ResultLine tone="del">Error surveying hardware</ResultLine>
          </Row>
          <Row label="caveat">
            <ResultLine tone="warn">Restart required for this to take effect</ResultLine>
          </Row>
          <Row label="confirmation">
            <ResultLine tone="add">Saved</ResultLine>
          </Row>
          <Row label="in flight">
            <Skeleton className="h-[11px] w-[104px]" />
          </Row>
        </Group>

        <Group title="Skeleton shapes">
          <Row label="bar">
            <Skeleton className="h-[11px] w-[220px]" />
          </Row>
          <Row label="mono line">
            <Skeleton className="h-[9px] w-[132px]" />
          </Row>
          <Row label="block">
            <Skeleton className="h-[46px] w-[300px] rounded-card" />
          </Row>
          <Row label="rows, no header">
            <div className="w-full">
              <SkeletonRows count={2} header={false} rowHeight={38} />
            </div>
          </Row>
        </Group>

        <Group title="Precedence">
          <Row label="loading + error">
            <span className="font-ui text-[11px] text-text-3">
              Both set. The error card must win, or a failed refetch shimmers for ever.
            </span>
          </Row>
          <Stage label="loading={true} error={…}" height={196}>
            <AsyncBoundary
              loading
              error={{ cause: "Both flags are set — you should see this card.", detail: "n/a" }}
              onRetry={() => setRetried((n) => n + 1)}
              skeleton={<SkeletonRows count={3} />}
            >
              <span className="p-3 font-ui text-[12px] text-del">children must not render</span>
            </AsyncBoundary>
          </Stage>
        </Group>

        <Group title="Not yet a surface">
          <Row label="owed">
            <ResultLine tone="warn" icon={false}>
              <Wrench size={13} aria-hidden />
              Per-screen skeletons (transcript, diff, registry) land with their screens — 6.1 runs
              after the screens exist.
            </ResultLine>
          </Row>
        </Group>
      </div>
    </div>
  );
}
