/**
 * Placeholder bar height factor (multiple of the conversation height): at the
 * bottom of the scroll the message top sits at conversation height x
 * (1 - factor) — the message rests in the upper part of the viewport instead of
 * hugging the top. The composer no longer overlays the timeline, so this pin
 * only needs a modest lead rather than the old covered-area compensation.
 */
export const USER_MESSAGE_PIN_OVERFLOW_SCALE = 0.65;

/**
 * Height of the absolutely positioned bar pinned to a user message: it grows
 * down from the bubble top by USER_MESSAGE_PIN_OVERFLOW_SCALE x conversation
 * height. It stays out of the UserMessage document flow and only inflates the
 * scrollHeight of the ancestor scroll container, so the work panels that follow
 * still sit directly under the bubble.
 * At the bottom of the scroll, message top offset = conversation height - this height.
 */
export function userMessagePinOverflowHeight(conversationHeight: number): number {
  if (conversationHeight <= 0) return 0;
  return Math.max(0, Math.floor(conversationHeight * USER_MESSAGE_PIN_OVERFLOW_SCALE));
}
