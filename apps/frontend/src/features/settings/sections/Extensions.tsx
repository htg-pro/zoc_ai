import { useEffect, useState } from "react";
import { AlertTriangle, Blocks, Plus, Trash2 } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  clearPluginLogs,
  contributionStatuses,
  getPluginLogs,
  getPlugins,
  installPlugin,
  setPluginEnabled,
  subscribePlugins,
  uninstallPlugin,
  type InstalledPlugin,
} from "@/lib/plugins";
import { cn } from "@/lib/utils";

const EXAMPLE = `{
  "id": "hello-world",
  "name": "Hello World",
  "version": "1.0.0",
  "description": "A sample extension.",
  "activationEvents": ["onStartup"],
  "contributes": {
    "commands": [{ "id": "hello.say", "title": "Hello: Say Hi" }],
    "views": [{ "id": "hello.view", "name": "Hello", "location": "sidebar" }]
  }
}`;

/**
 * The name the pasted manifest gives itself, for the install button's label — UR6.8 (task 8.5).
 *
 * `JSON.parse` rather than the host's validator, because the label has to survive a half-typed
 * paste: `installPlugin` answers with errors, not with a name, and the button is live as soon as the
 * box is non-empty. Returns `null` on anything that is not an object with a non-empty string `name`,
 * and the button falls back to the bare verb — the manifest is on screen, so there is nothing to
 * state yet.
 *
 * A *count* of contributions is the other magnitude UR6.8 would accept, and it is deliberately not
 * used: 7.5 deleted exactly that badge ("1 commands 1 views") because a declared command is live
 * only once a worker registers a handler, and the label would make the same claim on the way in.
 */
function manifestName(text: string): string | null {
  try {
    const name = (JSON.parse(text) as { name?: unknown }).name;
    return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Extensions — ui-rebuild UR5.5 (task 7.4).
 *
 * The host is not the gap. `lib/plugins.ts` already installs a manifest, persists it, enables and
 * disables, uninstalls, and keeps a 200-entry log, and `lib/__tests__/plugins.test.ts` covers all of
 * it. UR5.5 asks that this surface *present* those four operations — so what 7.4 changed is
 * presentation, and each change is something the surface got wrong about work the host does right:
 *
 * * **The log showed the oldest lines.** Entries are appended and the scroller holds about fourteen
 *   rows, so after any activity the user was reading the *first* fourteen of up to two hundred —
 *   never the line describing what just happened. Newest first, over a copy: `getPluginLogs()`
 *   returns the host's live array, so reversing in place would reverse the host's own log on every
 *   render.
 * * **Uninstall could not be undone.** For a pasted manifest the only copy is the record being
 *   removed, so one click on a trash icon was unrecoverable. It is reversible from the notice now —
 *   `installPlugin` takes the manifest object straight back, and the enablement it was removed with
 *   is restored with it, because a fresh install defaults to enabled.
 * * **A disabled plugin was drawn at 60% opacity,** which dims every string on the card below the
 *   contrast its tokens are audited at (UR5.7). The switch already says "off"; a chip says it in
 *   words, and the text stays legible.
 *
 * Executable zip artifacts are installed through the Marketplace and run in dedicated workers. A
 * manifest pasted here is metadata-only, which is what the strip under the header says.
 *
 * ## Per-contribution-point activation (UR5.6, task 7.5)
 *
 * Each card lists every contribution its manifest declares with an Active or Inactive chip and the
 * reason, from `contributionStatuses`. It replaced a count badge ("1 commands 1 views") and a
 * comma-separated list of titles — an inventory that read as a list of working features, when a
 * command is live only if a worker registered a handler for it and the other five points have no
 * consumer in the app at all. The strip under the header said "views remain available", which was
 * the same claim and equally untrue: nothing calls `activeContributedViews()`.
 *
 * Guarded by `features/settings/__tests__/extensions-presentation.test.tsx`.
 */
export function ExtensionsSection() {
  const [, setTick] = useState(0);
  const [installOpen, setInstallOpen] = useState(false);
  const [manifestText, setManifestText] = useState("");
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => subscribePlugins(() => setTick((n) => n + 1)), []);

  const plugins = getPlugins();
  const logs = getPluginLogs();
  /** What the commit button will install, by name, while the box is being filled (UR6.8). */
  const installName = manifestName(manifestText);

  const doInstall = () => {
    const errs = installPlugin(manifestText, "folder");
    setErrors(errs);
    if (errs.length === 0) {
      setManifestText("");
      setInstallOpen(false);
      toast.success("Extension installed");
    } else {
      toast.error("Install failed", { description: errs[0] });
    }
  };

  return (
    <div className="space-y-4">
      <header className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Extensions</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {/* "Extension" everywhere the user reads it (UR6.9, task 8.6). The nav entry, the
                heading and the command palette all say Extensions; `lib/plugins.ts` and the
                `pluginId` on a log line are wire names and stay as they are. */}
            Internal extensions that contribute commands, views, tasks, and more.
          </p>
        </div>
        <Button size="sm" onClick={() => setInstallOpen((v) => !v)}>
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          Install
        </Button>
      </header>

      <div className="flex items-start gap-2 rounded border border-border bg-accent/40 px-3 py-2 text-xs text-muted-foreground">
        <Blocks className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        <span>
          Marketplace zip artifacts run in dedicated worker sandboxes. A manifest pasted here is
          metadata-only: its commands stay inactive until a worker registers a handler, and the
          remaining contribution points have no consumer in the app yet. Each card says which of its
          own contributions is live.
        </span>
      </div>

      {installOpen && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Install from manifest</CardTitle>
            <CardDescription>Paste an extension manifest (package.json-style).</CardDescription>
          </CardHeader>
          <CardContent className="space-y-2">
            <Textarea
              value={manifestText}
              onChange={(e) => setManifestText(e.target.value)}
              rows={10}
              placeholder={EXAMPLE}
              className="font-mono text-xs"
              spellCheck={false}
            />
            {errors.length > 0 && (
              <ul className="space-y-0.5 text-xs text-destructive">
                {errors.map((e, i) => (
                  <li key={i}>• {e}</li>
                ))}
              </ul>
            )}
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="ghost" onClick={() => setManifestText(EXAMPLE)}>
                Use example
              </Button>
              <Button size="sm" disabled={!manifestText.trim()} onClick={doInstall}>
                {installName === null ? "Install" : `Install ${installName}`}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {plugins.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">No extensions installed</CardTitle>
            <CardDescription>Install a manifest to add commands and views.</CardDescription>
          </CardHeader>
        </Card>
      ) : (
        <div className="grid gap-3">
          {plugins.map((p) => (
            <PluginCard key={p.manifest.id} plugin={p} />
          ))}
        </div>
      )}

      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0 pb-2">
          <CardTitle className="text-sm">Extension Host Log</CardTitle>
          {logs.length > 0 && (
            <Button size="sm" variant="ghost" onClick={() => clearPluginLogs()}>
              Clear
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {logs.length === 0 ? (
            <p className="text-xs text-muted-foreground">No host activity yet.</p>
          ) : (
            <ul
              data-zoc-plugin-log=""
              className="max-h-48 space-y-0.5 overflow-y-auto font-mono text-[length:var(--zoc-text-label)]"
            >
              {/* A copy, reversed: `logs` is the host's live array (see the header). */}
              {[...logs].reverse().map((l, i) => (
                <li
                  key={i}
                  className={cn(
                    "flex gap-2",
                    l.level === "error" ? "text-destructive" : "text-muted-foreground",
                  )}
                >
                  <span className="shrink-0 opacity-60">{new Date(l.ts).toLocaleTimeString()}</span>
                  {l.pluginId && <span className="shrink-0 text-foreground">[{l.pluginId}]</span>}
                  <span className="min-w-0">{l.message}</span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function PluginCard({ plugin }: { plugin: InstalledPlugin }) {
  const { manifest, enabled, errored, error } = plugin;
  // Read on every render, not memoised: worker registrations are not part of the plugin record, so
  // there is no dependency that changes when a handler appears or a worker stops.
  const contributions = contributionStatuses(manifest.id);

  /**
   * Uninstall, recoverably. A pasted manifest exists nowhere else — the record being removed *is*
   * the copy — so the destructive click offers the manifest back. A fresh install defaults to
   * enabled, so a plugin removed while switched off is switched off again on the way back in.
   */
  const remove = () => {
    uninstallPlugin(manifest.id);
    toast.success(`${manifest.name} uninstalled`, {
      action: {
        label: "Undo",
        onClick: () => {
          installPlugin(manifest, plugin.source, plugin.code);
          if (!enabled) setPluginEnabled(manifest.id, false);
        },
      },
    });
  };

  return (
    <Card className={cn(errored && "border-destructive/50")} data-zoc-plugin={manifest.id}>
      <CardHeader className="pb-2">
        <CardTitle className="flex items-center justify-between text-sm">
          <span className="flex items-center gap-2">
            <Blocks className="h-3.5 w-3.5 text-muted-foreground" />
            {manifest.name}
            <Badge
              variant="outline"
              data-zoc-plugin-version=""
              className="font-mono text-[length:var(--zoc-text-label)]"
            >
              v{manifest.version}
            </Badge>
            {!enabled && (
              // The switch beside it carries the same fact; this says it in words, and it is where
              // 7.5's per-contribution-point chips will sit.
              <Badge variant="muted" className="text-[length:var(--zoc-text-label)] uppercase">
                Disabled
              </Badge>
            )}
            {errored && (
              <Badge
                variant="destructive"
                className="text-[length:var(--zoc-text-label)] uppercase"
              >
                <AlertTriangle className="mr-0.5 h-2.5 w-2.5" />
                Error
              </Badge>
            )}
          </span>
          <div className="flex items-center gap-2">
            <Switch
              checked={enabled}
              onCheckedChange={(v) => setPluginEnabled(manifest.id, v)}
              aria-label={`Enable ${manifest.name}`}
            />
            <Button
              size="icon"
              variant="ghost"
              className="h-7 w-7 text-muted-foreground hover:text-destructive"
              aria-label={`Uninstall ${manifest.name}`}
              onClick={remove}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          </div>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {manifest.description && (
          <p className="text-xs text-muted-foreground">{manifest.description}</p>
        )}
        {errored && error && <p className="text-xs text-destructive">{error}</p>}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-[length:var(--zoc-text-label)] text-muted-foreground">
            {manifest.id}
          </span>
        </div>
        {contributions.length > 0 && (
          // One row per declared contribution, each carrying whether the host activated it and why
          // (UR5.6). This replaced a "1 commands 1 views" count badge and a comma-separated list of
          // titles, both of which read as an inventory of working features.
          <ul className="space-y-1" data-zoc-contributions="">
            {contributions.map((c) => (
              <li
                key={`${c.point}:${c.id}`}
                data-zoc-contribution={c.id}
                data-zoc-contribution-active={String(c.active)}
                className="flex items-center gap-2 text-[length:var(--zoc-text-label)]"
              >
                <Badge
                  variant={c.active ? "success" : "muted"}
                  className="shrink-0 text-[length:var(--zoc-text-label)] uppercase"
                >
                  {c.active ? "Active" : "Inactive"}
                </Badge>
                <span className="shrink-0 text-muted-foreground">{c.point}</span>
                <span className="min-w-0 shrink-0 truncate">{c.label}</span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">{c.detail}</span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
