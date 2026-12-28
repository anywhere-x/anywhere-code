import type { BrowserBindingScope, BrowserServicePrincipal } from "../contracts/browser-service";
export declare const BROWSER_CREDENTIAL_PREFIX: "anywhere-browser.";
export declare const BROWSER_CREDENTIAL_AUDIENCE: "anywhere-browser-service";
/** `binding` omitted yields the account-only catalogue credential. */
export declare function encodeBrowserCredential(userId: string, binding?: BrowserBindingScope): string;
/** Throws when the text is not one this grammar could have issued. */
export declare function browserCredentialPrincipal(authorization: string | undefined): BrowserServicePrincipal;
