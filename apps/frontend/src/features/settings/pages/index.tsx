/**
 * Which component draws which settings page — 04-settings-shell.md §"Routing & state".
 *
 * The rail is `settingsNav.ts` and the frame is `SettingsPopup.tsx`; this is the third of the three
 * things a page needs, kept apart from both so the frame does not grow an import per page and the nav
 * stays a plain data module the router can read without pulling 21 screens into its chunk.
 *
 * A page not listed here renders {@link NotBuiltYet}, which says so in the page's own frame rather than
 * drawing controls that persist nothing. 05-settings-pages.md's own first rule is why: "every control
 * is wired to a persisted settings store … no control is decorative", so a page arrives when its
 * producers do, not before.
 */

import type { ReactNode } from "react";

import { EmptyState } from "@/components/ui";

import { SettingsPage } from "../SettingsPage";
import { settingsNavItem, type SettingsPageId } from "../settingsNav";
import { AdvancedPage } from "./AdvancedPage";
import { AppearancePage } from "./AppearancePage";
import { ChatPage } from "./ChatPage";
import { EditorTerminalPage } from "./EditorTerminalPage";
import { DeveloperPage } from "./DeveloperPage";
import { ExtensionsPage } from "./ExtensionsPage";
import { GeneralPage } from "./GeneralPage";
import { GitWorktreesPage } from "./GitWorktreesPage";
import { HardwarePage } from "./HardwarePage";
import { IntegrationsPage } from "./IntegrationsPage";
import { InstructionsPage } from "./InstructionsPage";
import { KeyboardPage } from "./KeyboardPage";
import { AgentsPage } from "./AgentsPage";
import { HooksPage } from "./HooksPage";
import { SkillsPage } from "./SkillsPage";
import { ModelDefaultsPage } from "./ModelDefaultsPage";
import { McpServersPage } from "./McpServersPage";
import { PermissionsPage } from "./PermissionsPage";
import { PrivacyPage } from "./PrivacyPage";
import { RemotePage } from "./RemotePage";
import { RuntimePage } from "./RuntimePage";
import { ToolsPage } from "./ToolsPage";

const PAGES: Partial<Record<SettingsPageId, () => ReactNode>> = {
  advanced: AdvancedPage,
  agents: AgentsPage,
  appearance: AppearancePage,
  chat: ChatPage,
  "editor-terminal": EditorTerminalPage,
  extensions: ExtensionsPage,
  developer: DeveloperPage,
  general: GeneralPage,
  "git-worktrees": GitWorktreesPage,
  hardware: HardwarePage,
  instructions: InstructionsPage,
  integrations: IntegrationsPage,
  keyboard: KeyboardPage,
  hooks: HooksPage,
  "mcp-servers": McpServersPage,
  "model-defaults": ModelDefaultsPage,
  permissions: PermissionsPage,
  privacy: PrivacyPage,
  remote: RemotePage,
  runtime: RuntimePage,
  skills: SkillsPage,
  tools: ToolsPage,
};

export function SettingsPageBody({ page }: { page: SettingsPageId }) {
  const Page = PAGES[page];
  return Page === undefined ? <NotBuiltYet page={page} /> : <Page />;
}

function NotBuiltYet({ page }: { page: SettingsPageId }) {
  const item = settingsNavItem(page);
  return (
    <SettingsPage title={item.label}>
      <EmptyState
        icon={item.icon}
        title={`${item.label} is not built yet`}
        hint="Its controls arrive with the remaining settings pages. Until then nothing here is stored, so nothing is quietly switched off behind this screen."
      />
    </SettingsPage>
  );
}
