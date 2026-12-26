/**
 * Take apart the one shape of exec the product may send for a remote script.
 *
 *   /usr/bin/env -i "HOME=$HOME" ["ANYWHERE_ACCEPT_ROOT_RISK=1"] /bin/sh -c '<script>' anywhere-device-<name> ['<arg>'…]​
 *
 * It is taken apart by structure, not by one regular expression: the script text runs to many lines and
 * carries quotes of its own, and the boundary between it and the script's name is the one place the
 * product writes ` anywhere-device-` outside quotes. Every argument is a single-quoted shell word, in
 * which a literal quote is written `'\''`; that is undone here exactly as a shell would.
 *
 * Anything else is `undefined`: not a request this product made.
 */
export interface RemoteScriptRequest {
  /** The script's name without its `anywhere-device-` prefix. */
  script: string;
  /** The script's whole text, as the product sent it. */
  text: string;
  /** Its positional arguments, in order. */
  args: string[];
  /** Whether the root-risk acknowledgement rode along as the environment variable. */
  rootRisk: boolean;
}

/** Undo the one quoting a shell argument gets: `'` written as `'\''`. */
export function unquote(word: string): string {
  return word.replaceAll("'\\''", "'");
}

/** Split `'a' 'b' 'c'` into its words; undefined if any part is not one quoted word. */
export function splitQuoted(text: string): string[] | undefined {
  const args: string[] = [];
  let rest = text;
  while (rest.length) {
    if (!rest.startsWith("'")) return undefined;
    // A word ends at a quote that is not the start of the `'"'"` escape.
    let end = 1;
    for (;;) {
      end = rest.indexOf("'", end);
      if (end < 0) return undefined;
      if (rest.startsWith("' ", end) || end === rest.length - 1) break;
      end += 4;
    }
    args.push(unquote(rest.slice(1, end)));
    rest = rest.slice(end + 1);
    if (!rest.length) break;
    if (!rest.startsWith(" ")) return undefined;
    rest = rest.slice(1);
  }
  return args;
}

/** The fixed prefix of every remote-script request, before the root-risk variable and the runner. */
export const remoteScriptRequestPrefix = '/usr/bin/env -i "HOME=$HOME"';
/** The environment variable the scripts check, exactly as the product writes it. */
export const remoteScriptRootRisk = ' "ANYWHERE_ACCEPT_ROOT_RISK=1"';
/** The runner between the environment and the script's text. */
export const remoteScriptRunner = " /bin/sh -c '";

export function parseRemoteScriptRequest(command: string): RemoteScriptRequest | undefined {
  if (!command.startsWith(remoteScriptRequestPrefix)) return undefined;
  let rest = command.slice(remoteScriptRequestPrefix.length);
  let rootRisk = false;
  if (rest.startsWith(remoteScriptRootRisk)) { rootRisk = true; rest = rest.slice(remoteScriptRootRisk.length); }
  if (!rest.startsWith(remoteScriptRunner)) return undefined;
  rest = rest.slice(remoteScriptRunner.length);
  const boundary = rest.indexOf("' anywhere-device-");
  if (boundary < 0 || rest.slice(0, boundary).endsWith("'")) return undefined;
  const text = unquote(rest.slice(0, boundary));
  const tail = rest.slice(boundary + "' ".length);
  const space = tail.indexOf(" ");
  const name = space < 0 ? tail : tail.slice(0, space);
  if (!/^anywhere-device-[a-z-]+$/.test(name)) return undefined;
  const args = space < 0 ? [] : splitQuoted(tail.slice(space + 1));
  if (!args) return undefined;
  return { script: name.replace("anywhere-device-", ""), text, args, rootRisk };
}
