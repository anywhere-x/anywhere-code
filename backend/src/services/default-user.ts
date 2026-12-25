/**
  * The fallback user ID for requests without an identity (the current user in unauthenticated mode).
 *
  * Request identity resolution, /api/auth/me, the engine JWT sub and the namespace user segment must all
  * take this value: hard-coding any one of them makes the product DB and the engine DB read and write
 *
  * Unrelated to the local-user system domain (schema default owner, engine callback token, global switches,
  * default agent template) — those are product-level storage keys and do not follow the fallback user.
 */

import { productConfig } from "../config";

export function defaultUserId(): string {
  const owner = productConfig.auth?.defaultUserId?.trim();
  if (!owner) throw new Error("No OS login user is configured; cannot determine the request identity");
  return owner;
}
