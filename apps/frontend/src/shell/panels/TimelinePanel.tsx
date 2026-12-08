import { CheckpointTimeline } from "@/features/checkpoints/CheckpointTimeline";

export function TimelinePanel({ workspaceRoot }: { workspaceRoot: string | null }) {
  return <CheckpointTimeline key={workspaceRoot ?? "no-workspace"} workspaceRoot={workspaceRoot} />;
}
