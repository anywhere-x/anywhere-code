import type { UserImageRequest } from "./userImages";

/** A confirmed browser annotation. Image bytes stay in the attachment, never in the token. */
export interface BrowserAnnotationInput {
  id: string;
  imageId: string;
  source: { tabId: string; url: string; generation: number };
  descriptor: string;
  comment: string;
  /** id must equal imageId; captures use image/png or image/jpeg. */
  image: UserImageRequest;
}

/** Confirmation is committed only after the left composer has accepted both tag and attachment. */
export interface BrowserAnnotationResult { id: string; accepted: boolean; error?: string }

/**
 * Pending browser-pick binding persisted alongside a draft attachment until send; the send
 * path rewrites the token into the self-describing `browserImage` form.
 */
export interface BrowserAnnotation {
  kind?: "browserElement";
  id: string;
  imageId: string;
  source: BrowserAnnotationInput["source"];
  descriptor: string;
  comment: string;
}

/** Bus payload for a confirmed conversation text annotation (assistant reply selection). */
export interface ConversationAnnotationInput {
  comment: string;
  target: {
    role: "assistant";
    /** Author agent id of the selected text — distinguishes the main agent from a subagent. */
    agentId: string;
    /** Timeline entry key of the answer card the selection was made in. */
    entryKey: string;
    /** Verbatim selected text at confirmation time (never re-derived later). */
    text: string;
  };
}

/**
 * Self-describing annotation token payload — everything the chip, the hover and the model need
 * rides inside the `@annotation[...]` token text itself; no message metadata is written for it.
 *
 * - conversation: text selected in an assistant reply, the user's comment (may be empty) and the
 *   speaking agent id (main agent or a subagent).
 * - browserImage: a sent browser-element comment; `ordinal` is the 1-based image attachment
 *   position the framed screenshot occupies in this message.
 * - browserPending: a freshly picked browser-element comment still bound to its pending
 *   screenshot by UUID; the send path rewrites it into the `browserImage` form.
 */
export type AnnotationTokenPayload =
  | { kind: "conversation"; text: string; comment: string; agentId: string }
  | { kind: "browserImage"; ordinal: number; descriptor: string; comment: string }
  | { kind: "browserPending"; uuid: string; descriptor: string; comment: string };
