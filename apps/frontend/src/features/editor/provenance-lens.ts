/**
 * "Which Run wrote this line, with which model" — ui-rebuild UR7.5, task 9.4.
 *
 * The Provenance_Ledger is queryable from Rust and reachable from `tauri-bridge`, but until this
 * module nothing in the app asked it a question: the receipt card shows the record an apply
 * returned, which answers only for as long as the transcript is on screen. The question outlives
 * the Run — a line read three days later is the case UR7.5 exists for — so the entry point is an
 * editor action over the current selection.
 *
 * Kept out of `MonacoView` so the answer can be asserted without Monaco: the view contributes the
 * selection and nothing else.
 */
import { provenanceQuery, type ProvenanceRecord } from "@/lib/tauri-bridge";
import { notify as toast } from "@/lib/notify";

/** What a caller shows. `records` empty is a real answer, not an error. */
export interface ProvenanceAnswer {
  title: string;
  description: string;
  /** The record the title names, for a caller that wants the transcript URI. */
  record: ProvenanceRecord | null;
}

function lineSpan(record: ProvenanceRecord, path: string): string {
  const files = record.files.filter((file) => file.path === path);
  if (files.length === 0) return "";
  const start = Math.min(...files.map((file) => file.start_line));
  const end = Math.max(...files.map((file) => file.end_line));
  return start === end ? `L${String(start)}` : `L${String(start)}–L${String(end)}`;
}

/**
 * The ledger's answer for `path` between the two lines, inclusive.
 *
 * The newest record wins the title because the ledger is append-only: an earlier Run that wrote
 * the same lines is still true history, and is counted rather than dropped. `superseded` is
 * recomputed by the query against the bytes on disk, so it is reported rather than derived here.
 */
export function provenanceAnswer(
  records: readonly ProvenanceRecord[],
  path: string,
  startLine: number,
  endLine: number,
): ProvenanceAnswer {
  const range =
    startLine === endLine
      ? `line ${String(startLine)}`
      : `lines ${String(startLine)}–${String(endLine)}`;
  if (records.length === 0) {
    return {
      title: `No recorded Run wrote ${range}`,
      description: `Nothing in this workspace's ledger claims ${path} ${range}.`,
      record: null,
    };
  }
  const newest = records[records.length - 1] as ProvenanceRecord;
  const earlier = records.length - 1;
  const span = lineSpan(newest, path);
  const parts = [
    `${newest.conversation_mode} mode`,
    newest.timestamp,
    span.length > 0 ? span : null,
    newest.superseded ? "edited since, so this record is superseded" : null,
    earlier > 0
      ? `${String(earlier)} earlier record${earlier === 1 ? "" : "s"} for these lines`
      : null,
    // UR7.5 asks for a link to the Run's transcript. It is an app-local `zoc://` locator,
    // so carrying it in the answer's text is what makes the answer followable — a Run id
    // alone is only a name for the transcript, not a way back to it.
    newest.transcript_uri,
  ].filter((part): part is string => part !== null);
  return {
    title: `Run ${newest.run_id} · ${newest.model_id}`,
    description: parts.join(" · "),
    record: newest,
  };
}

/**
 * Ask the ledger about a selection and report the answer.
 *
 * Returns the answer as well as showing it, so a caller — or a test — does not have to read a
 * toast to know what the ledger said. A query that cannot run at all (no workspace open) is an
 * error rather than an empty answer: "nothing wrote this" and "nobody could look" are different
 * facts, and reporting the second as the first is how a provenance UI starts lying.
 */
export async function describeProvenance(
  path: string,
  startLine: number,
  endLine: number,
): Promise<ProvenanceAnswer | null> {
  if (path.length === 0) return null;
  try {
    const records = await provenanceQuery({
      path,
      startLine: Math.min(startLine, endLine),
      endLine: Math.max(startLine, endLine),
    });
    const answer = provenanceAnswer(records, path, startLine, endLine);
    if (answer.record === null) toast.info(answer.title, { description: answer.description });
    else toast.success(answer.title, { description: answer.description });
    return answer;
  } catch (cause) {
    toast.error("The provenance ledger could not be read.", {
      description: cause instanceof Error ? cause.message : String(cause),
    });
    return null;
  }
}
