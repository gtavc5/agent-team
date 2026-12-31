// A cancelled draft may already contain these formatted selections.
export const SELECTION_CONTEXT =
  "Use our conversation and the quoted context to interpret my annotations as a whole. Selections may be approximate.";

// A forwarded preview is lossy; only an original composer quote can be restored.
// Both the cancellation receipt and the overwrite confirmation use this rule.
export function canRestoreQueuedDraft(message: {
  content: string;
  from?: object;
  forwardRef?: object;
  quote?: object;
  images?: readonly unknown[];
  files?: readonly unknown[];
}): boolean {
  return (
    !message.from &&
    (!message.forwardRef || !!message.quote) &&
    !!(message.content.trim() || message.images?.length || message.files?.length)
  );
}
