/** Feature: zoc-agent-chat-rebuild, R15.2, R27.1, R27.4 — inspect the owning turn's durable runtime observations. */
import { useState, type ReactNode } from "react";
import type { InferenceReceipt as Receipt } from "@zoc-studio/shared-types";
import type { ZocUIMessage } from "./wire/ui-message";
import {
  inferenceFigures,
  inferenceReceiptsOf,
  nativeInferenceFigures,
} from "./inference-receipts";

const PAGE_SIZE = 20;

function Measurement({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-text-3">{label}</dt>
      <dd className="break-all text-text-1">{children}</dd>
    </div>
  );
}

function RequestReceipt({ receipt }: { receipt: Receipt }) {
  const figures = inferenceFigures(receipt);
  const native = nativeInferenceFigures(receipt);
  const nativeReason =
    typeof receipt.nativeTimingsUnavailableReason === "string"
      ? receipt.nativeTimingsUnavailableReason.slice(0, 256)
      : null;
  return (
    <details
      data-request-id={receipt.requestId}
      data-inference-state={receipt.status}
      className="rounded-chip border border-border bg-bg-1 p-2"
    >
      <summary className="cursor-pointer break-all text-text-1">
        {receipt.providerId} · {receipt.modelId} · {receipt.status}
      </summary>
      <dl className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
        <Measurement label="Runtime-observed first output">{figures.firstOutput}</Measurement>
        <Measurement label="Runtime-observed full-request throughput">
          {figures.throughput}
        </Measurement>
        <Measurement label="Full request duration">{figures.requestDuration}</Measurement>
        <Measurement label="Provider-reported output tokens">{figures.outputTokens}</Measurement>
        {receipt.firstOutputKind ? (
          <Measurement label="First output kind">{receipt.firstOutputKind}</Measurement>
        ) : null}
        {receipt.finishReason ? (
          <Measurement label="Finish reason">{receipt.finishReason}</Measurement>
        ) : null}
      </dl>
      {native ? (
        <dl className="mt-2 grid grid-cols-1 gap-2 border-t border-border pt-2 sm:grid-cols-2">
          <Measurement label="Provider-reported native generation rate">
            {native.generationRate}
          </Measurement>
          <Measurement label="Provider-reported native generation duration">
            {native.generationDuration}
          </Measurement>
          <Measurement label="Provider-reported native input processing duration">
            {native.promptDuration}
          </Measurement>
        </dl>
      ) : nativeReason ||
        receipt.providerId === "llamacpp" ||
        receipt.providerId === "local-llamacpp" ? (
        <p className="mt-2 text-text-3">
          Native generation timing unavailable
          {nativeReason ? `: ${nativeReason}` : " — the provider did not supply validated timings."}
        </p>
      ) : null}
      {receipt.error ? (
        <p className="mt-2 whitespace-pre-wrap break-words text-danger">
          {receipt.error.code}: {receipt.error.message}
        </p>
      ) : null}
      <details className="mt-2">
        <summary className="cursor-pointer text-text-3">Observation details</summary>
        <dl className="mt-2 flex flex-col gap-1 break-all font-mono text-[10.5px]">
          <Measurement label="Request ID">{receipt.requestId}</Measurement>
          {receipt.providerResponseId ? (
            <Measurement label="Provider response ID">{receipt.providerResponseId}</Measurement>
          ) : null}
          <Measurement label="Runtime process">{receipt.runtimePid}</Measurement>
          <Measurement label="Clock">
            {receipt.clock} · {receipt.clockId}
          </Measurement>
          <Measurement label="Request started (ns)">{receipt.requestStartedNs}</Measurement>
          <Measurement label="First output (ns)">
            {receipt.firstOutputNs ?? "Unavailable"}
          </Measurement>
          <Measurement label="Request completed (ns)">{receipt.completedNs}</Measurement>
        </dl>
      </details>
    </details>
  );
}

/** Loaded outside the startup bundle; closed receipts do not mount request detail rows. */
export default function InferenceReceipt({
  message,
  runId,
  sessionId,
  workspaceRoot,
  pending,
}: {
  message: ZocUIMessage | undefined;
  runId: string;
  sessionId: string | null;
  workspaceRoot: string | null;
  pending: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState(0);
  const { receipts, unreadable, omitted } = inferenceReceiptsOf(message, runId);
  const pages = Math.max(1, Math.ceil(receipts.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const start = currentPage * PAGE_SIZE;
  return (
    <section
      aria-label="Inference receipts"
      data-run-id={runId}
      data-session-id={sessionId ?? undefined}
      data-workspace-root={workspaceRoot ?? undefined}
      className="font-ui text-[11px] text-text-2"
    >
      <details
        onToggle={(event) => setOpen(event.currentTarget.open)}
        className="rounded-chip border border-border p-2"
      >
        <summary className="cursor-pointer text-text-3">
          Inference receipts ·{" "}
          {receipts.length
            ? `${receipts.length} model ${receipts.length === 1 ? "request" : "requests"}`
            : pending
              ? "pending"
              : "unavailable"}
        </summary>
        {open ? (
          <div className="mt-2 flex flex-col gap-2">
            <p className="text-text-3">
              Runtime-observed request timing includes input processing and transport. Token counts
              come from the provider.
            </p>
            {pending ? (
              <p>
                Waiting for a completed model request. Measurements appear when each request ends.
              </p>
            ) : null}
            {receipts.length === 0 && !pending ? (
              <p>No inference measurements were saved for this run.</p>
            ) : null}
            {unreadable ? (
              <p className="text-warn">
                {unreadable} saved {unreadable === 1 ? "measurement could" : "measurements could"}{" "}
                not be read.
              </p>
            ) : null}
            {omitted ? (
              <p className="text-warn">{omitted} older saved measurements omitted.</p>
            ) : null}
            {receipts.slice(start, start + PAGE_SIZE).map((receipt) => (
              <RequestReceipt
                key={`${receipt.clockId}:${receipt.runtimePid}:${receipt.requestId}`}
                receipt={receipt}
              />
            ))}
            {pages > 1 ? (
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  disabled={currentPage === 0}
                  onClick={() => setPage(currentPage - 1)}
                  className="text-text-1 disabled:text-text-4"
                >
                  Newer requests
                </button>
                <span className="text-text-3">
                  {start + 1}–{Math.min(start + PAGE_SIZE, receipts.length)} of {receipts.length}
                </span>
                <button
                  type="button"
                  disabled={currentPage === pages - 1}
                  onClick={() => setPage(currentPage + 1)}
                  className="text-text-1 disabled:text-text-4"
                >
                  Older requests
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </details>
    </section>
  );
}
