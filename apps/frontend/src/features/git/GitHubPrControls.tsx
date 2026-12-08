import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { runCapability } from "@/features/capabilities";
import { copyText } from "@/lib/clipboard";
import { isTauri } from "@/lib/tauri-bridge";
import { getTrustConfig, subscribeTrust } from "@/lib/trust";

interface Draft {
  repository: string;
  head: string;
  base: string;
  title: string;
  body: string;
}

interface Review {
  id: string;
  destination: string;
  draft: Draft;
}

interface Availability {
  configured: boolean;
  reason: string | null;
}

interface Receipt {
  number: number;
  url: string;
}

const ACTION = "git.github-pr";
const CAPABILITY_PROOF = "native-github-pr/v1";
const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11px] text-text-1 disabled:opacity-40";
const INPUT = "w-full rounded-chip border border-border bg-bg-1 px-2 py-1 text-text-1";
const UNAVAILABLE = "GitHub pull requests require the installed desktop app.";
const NETWORK_BLOCKED = "Network access is off in Settings → Permissions.";
const UNCERTAIN =
  "Check the GitHub repository before trying again. The request may have been received.";
const DRAFT_FIELDS = [
  { name: "repository", label: "GitHub repository", placeholder: "owner/repository", length: 140 },
  { name: "head", label: "Published head branch", length: 255 },
  { name: "base", label: "Published base branch", length: 255 },
  { name: "title", label: "Pull request title", length: 256 },
] as const;

function reason(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return value.message;
  return fallback;
}

const INVISIBLE_REF_CHARACTER = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{White_Space}]/gu;
const NON_ASCII_REF_CHARACTER = /[^!-~]/gu;

function escapeCodePoint(character: string): string {
  return `\\u{${character.codePointAt(0)!.toString(16).toUpperCase()}}`;
}

function BranchIdentity({ label, name }: { label: string; name: string }) {
  const quoted = name.replaceAll("\\", "\\\\");
  const visible = quoted.replace(INVISIBLE_REF_CHARACTER, escapeCodePoint);
  const identity = quoted.replace(NON_ASCII_REF_CHARACTER, escapeCodePoint);
  return (
    <div className="break-all">
      <dt>{label}</dt>
      <dd>
        <bdi className="font-mono">{visible}</bdi>
        {identity !== visible ? (
          <code className="block" dir="ltr" aria-label={`Exact ${label.toLowerCase()} spelling`}>
            {identity}
          </code>
        ) : null}
      </dd>
    </div>
  );
}

export function GitHubPrControls({
  workspaceRoot,
  currentBranch,
}: {
  workspaceRoot: string;
  currentBranch: string | null;
}) {
  const [availability, setAvailability] = useState<Availability | null>(null);
  const [draft, setDraft] = useState<Draft>(() => ({
    repository: "",
    head: currentBranch ?? "",
    base: "",
    title: "",
    body: "",
  }));
  const [review, setReview] = useState<Review | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const active = useRef(false);
  const opened = useRef(false);
  const working = useRef(false);
  const reviewId = useRef<string | null>(null);
  const credential = useRef<HTMLInputElement>(null);
  const native = isTauri();
  const networkAllowed = useSyncExternalStore(
    subscribeTrust,
    () => getTrustConfig(workspaceRoot).allowNetwork,
  );

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      const id = reviewId.current;
      reviewId.current = null;
      if (id) void invoke("github_pr_discard", { reviewId: id }).catch(() => {});
    };
  }, []);

  async function readAvailability() {
    if (!native) return;
    const next = await invoke<Availability>("github_pr_status", { expectedRoot: workspaceRoot });
    if (active.current) setAvailability(next);
  }

  async function work(handler: () => Promise<void>, fallback: string) {
    if (!native || working.current) return;
    working.current = true;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      await handler();
    } catch (cause) {
      if (active.current) setError(reason(cause, fallback));
    } finally {
      working.current = false;
      if (active.current) setBusy(false);
    }
  }

  function discard() {
    const id = reviewId.current;
    reviewId.current = null;
    setReview(null);
    if (id) void invoke("github_pr_discard", { reviewId: id }).catch(() => {});
  }

  function update(field: keyof Draft, value: string) {
    setDraft((old) => ({ ...old, [field]: value }));
    discard();
  }

  function changeCredential(clear: boolean) {
    const value = clear ? null : (credential.current?.value ?? "").trim();
    if (value === "") {
      setError("Enter your GitHub personal access token.");
      return;
    }
    if (credential.current) credential.current.value = "";
    discard();
    void work(async () => {
      const durable = await invoke<boolean | null>("github_pr_credential", { value });
      await readAvailability();
      if (!active.current) return;
      setNotice(
        clear
          ? "GitHub token removed."
          : durable
            ? "GitHub token saved in the desktop vault."
            : "GitHub token is available for this app session.",
      );
    }, "The GitHub token could not be updated.");
  }

  function preview() {
    discard();
    void work(async () => {
      if (!getTrustConfig(workspaceRoot).allowNetwork) throw new Error(NETWORK_BLOCKED);
      const next = await invoke<Review>("github_pr_preview", {
        expectedRoot: workspaceRoot,
        draft,
      });
      if (active.current && opened.current) {
        reviewId.current = next.id;
        setReview(next);
        setReceipt(null);
      } else {
        await invoke("github_pr_discard", { reviewId: next.id });
      }
    }, "The pull request could not be previewed.");
  }

  function publish(approved: Review) {
    // The backend can consume a review even when the response is lost. A new
    // review is required before any further attempt.
    if (reviewId.current !== approved.id || working.current) return;
    reviewId.current = null;
    setReview(null);
    void work(async () => {
      const result = await runCapability(ACTION, () => ({
        handlers: {
          [ACTION]: async () => {
            try {
              const next = await invoke<Receipt>("github_pr_publish", {
                expectedRoot: workspaceRoot,
                reviewId: approved.id,
              });
              if (active.current) setReceipt(next);
            } catch (cause) {
              throw new Error(reason(cause, UNCERTAIN));
            }
          },
        },
        snapshot: {
          services: {
            git: { status: "ready", verifiedBy: CAPABILITY_PROOF, supportedActions: [ACTION] },
          },
          permissionRequests: {
            [ACTION]: {
              kind: "git",
              name: "Publish a GitHub pull request",
              target: approved.destination,
              network: true,
              host: "api.github.com",
            },
          },
          evaluatePermission: () =>
            getTrustConfig(workspaceRoot).allowNetwork
              ? { effect: "allow", reason: "The user approved this pull request." }
              : { effect: "deny", reason: NETWORK_BLOCKED },
        },
      }));
      if (result.status !== "executed") {
        void invoke("github_pr_discard", { reviewId: approved.id }).catch(() => {});
        throw new Error(result.status === "failed" ? result.reason : result.availability.reason);
      }
    }, UNCERTAIN);
  }

  const unavailable = !native
    ? UNAVAILABLE
    : !networkAllowed
      ? NETWORK_BLOCKED
      : availability?.reason;

  return (
    <details
      className="rounded-chip border border-border p-2"
      onToggle={(event) => {
        opened.current = event.currentTarget.open;
        if (opened.current)
          void work(readAvailability, "GitHub availability could not be checked.");
        else discard();
      }}
    >
      <summary className="cursor-pointer font-semibold text-text-1">GitHub pull request</summary>
      <div className="mt-2 flex flex-col gap-2">
        {unavailable ? <p role="status">{unavailable}</p> : null}
        {error ? (
          <p role="alert" className="text-del">
            {error}
          </p>
        ) : null}
        {notice ? <p role="status">{notice}</p> : null}
        {native ? (
          <>
            <label className="flex flex-col gap-1">
              GitHub personal access token
              <input
                className={INPUT}
                ref={credential}
                type="password"
                autoComplete="off"
                spellCheck={false}
                maxLength={255}
                placeholder={
                  availability?.configured ? "Token saved" : "Pull requests write permission"
                }
                disabled={busy}
              />
            </label>
            <div className="flex flex-wrap gap-1">
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                onClick={() => changeCredential(false)}
              >
                Save token
              </button>
              {availability?.configured ? (
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => changeCredential(true)}
                >
                  Remove token
                </button>
              ) : null}
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                onClick={() =>
                  void work(readAvailability, "GitHub availability could not be checked.")
                }
              >
                Check availability
              </button>
            </div>
            {DRAFT_FIELDS.map(({ name, label, length, ...hint }) => (
              <label key={name} className="flex flex-col gap-1">
                {label}
                <input
                  className={INPUT}
                  {...hint}
                  value={draft[name]}
                  onChange={(event) => update(name, event.target.value)}
                  maxLength={length}
                  disabled={busy}
                />
              </label>
            ))}
            <label className="flex flex-col gap-1">
              Pull request description
              <textarea
                className={INPUT}
                value={draft.body}
                onChange={(event) => update("body", event.target.value)}
                maxLength={65536}
                disabled={busy}
                rows={3}
              />
            </label>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || !!unavailable || !availability?.configured}
              onClick={preview}
            >
              Review pull request
            </button>
          </>
        ) : null}
        {review ? (
          <div className="flex flex-col gap-1 rounded-chip border border-border-2 p-2">
            <p className="font-semibold text-text-1">{review.draft.title}</p>
            <p className="break-all font-mono">{review.draft.repository}</p>
            <dl className="flex flex-col gap-1">
              <BranchIdentity label="Head branch" name={review.draft.head} />
              <BranchIdentity label="Base branch" name={review.draft.base} />
            </dl>
            <pre className="whitespace-pre-wrap break-all font-ui">{review.draft.body}</pre>
            <p className="break-all">
              Send these fields to {review.destination}. Both branches must already exist on GitHub.
            </p>
            <div className="flex gap-1">
              <button
                type="button"
                className={BUTTON}
                disabled={busy || !!unavailable}
                onClick={() => publish(review)}
              >
                Publish pull request
              </button>
              <button type="button" className={BUTTON} onClick={discard}>
                Cancel review
              </button>
            </div>
          </div>
        ) : null}
        {receipt ? (
          <div className="flex flex-col gap-1" role="status">
            <p>GitHub pull request #{receipt.number} was created.</p>
            <code className="break-all">{receipt.url}</code>
            <button
              type="button"
              className={BUTTON}
              onClick={() => {
                void copyText(receipt.url).then((copied) =>
                  setNotice(copied ? "Link copied." : "Copy the link above."),
                );
              }}
            >
              Copy link
            </button>
          </div>
        ) : null}
      </div>
    </details>
  );
}
