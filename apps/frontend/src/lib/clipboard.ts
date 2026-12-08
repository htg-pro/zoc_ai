/**
 * Copy to clipboard.
 *
 * The whole platform feature is one call, so this file exists for two reasons only: it is the
 * seam a test can mock, and it is the one place that decides what happens when the write is
 * refused. §2.6 draws two copy controls (a code block's head, and the response's feedback row)
 * and both need the same answer to "what if it fails".
 *
 * A refused write returns `false` rather than throwing, because every caller is a click handler
 * whose only sensible response is to not show the confirmation tick. The write is refused in
 * practice on an insecure origin and when the document is not focused — both of which a user
 * can hit without anything being broken.
 *
 * ponytail: no `document.execCommand("copy")` fallback. The Tauri webview and every browser this
 * app supports serve a secure context, where `navigator.clipboard` exists. Add the textarea
 * fallback if the app is ever served over plain http.
 */
export async function copyText(text: string): Promise<boolean> {
  // Optional-chained rather than feature-detected: jsdom has no `navigator.clipboard` at all, so
  // a test that never mocks it gets `false` instead of a TypeError from an unrelated assertion.
  try {
    await navigator.clipboard?.writeText(text);
    return navigator.clipboard !== undefined;
  } catch {
    return false;
  }
}
