/** Feature: zoc-agent-chat-rebuild, task 21. Bound workspace identities for run admission. */
export async function workspaceGenerationForRoot(root: string): Promise<string> {
  if (root.length <= 256) return root;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(root));
  return `sha256:${Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
