import fs from "node:fs";
import path from "node:path";

export const PRODUCT_NAME = "Anywhere";
// Electron's native application name is part of the existing safeStorage identity.
const STORAGE_APP_NAME = "Anywhere";

/** Keep development and packaged data in separate hidden profiles under the current account's home. */
export function configureDesktopProfile(app: {
  isPackaged?: boolean;
  getPath(name: "appData" | "home"): string;
  setPath(name: "userData" | "sessionData", value: string): void;
  setName(value: string): void;
}, options: { repositoryRoot?: string; env?: NodeJS.ProcessEnv } = {}): void {
  app.setName(STORAGE_APP_NAME);
  const repositoryRoot = options.repositoryRoot ?? path.resolve(__dirname, "..", "..");
  const env = options.env ?? process.env;
  const override = env.ANYWHERE_PRODUCT_DATA_ROOT;
  const home = app.getPath("home");
  const expanded = override === "~" ? home : override?.startsWith("~/") ? path.join(home, override.slice(2)) : override;
  const directory = expanded
    ? path.resolve(repositoryRoot, expanded)
    : path.join(home, app.isPackaged ? ".anywhere-code" : ".anywhere-code-dev");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  app.setPath("userData", directory);
  app.setPath("sessionData", directory);
}
