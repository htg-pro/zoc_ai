// Only the desktop webview can update native language-service consent. Serialize
// these updates so delayed IPC cannot grant an earlier workspace policy.
let version = 0;
let pending: Promise<void> = Promise.resolve();

export function syncLanguageServerTrust(root: string | null, trusted: boolean): void {
  const requested = ++version;
  if (!root || typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) return;
  pending = pending
    .catch(() => {})
    .then(async () => {
      const { invoke } = await import("@tauri-apps/api/core");
      if (requested === version)
        await invoke("lsp_workspace_trust", { expectedRoot: root, trusted });
    });
  // A failed handoff is surfaced to the editor before it can start a server.
  void pending.catch(() => {});
}

export function waitForLanguageServerTrust(): Promise<void> {
  return pending;
}
