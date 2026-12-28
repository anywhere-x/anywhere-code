import { encodeBrowserCredential } from "@anywhere-code/browser-credential";
import type { BrowserBindingScope } from "../../../contracts/browser-service";

/** The product issues one stable credential per (account, session binding). Its text never changes, so
 *  the header an Engine stored with a Run is still accepted after any restart; assembly seals it once
 *  with `$enc` so no plaintext reaches the journal. */
export function browserOwnerCredential(userId: string, binding?: BrowserBindingScope): string {
  return encodeBrowserCredential(userId, binding);
}
