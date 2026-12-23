/**
 * Clipboard writes that also work where the async Clipboard API does not:
 * plain-HTTP origins (e.g. a phone on the venue LAN), some in-app webviews,
 * and browsers that reject `writeText`.
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Permission denied or unfocused document: try the legacy path below.
    }
  }
  return copyWithExecCommand(text);
}

/** Legacy path: select an off-screen textarea and run the `copy` command. */
function copyWithExecCommand(text: string): boolean {
  if (typeof document === 'undefined' || !document.body) return false;

  const previousFocus = document.activeElement as HTMLElement | null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.style.position = 'fixed';
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  textarea.style.fontSize = '16px'; // below 16px iOS zooms on focus

  let copied = false;
  try {
    document.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  } finally {
    textarea.remove();
    previousFocus?.focus?.({ preventScroll: true });
  }
  return copied;
}
