import fs from "node:fs";
import path from "node:path";
import { app, nativeTheme } from "electron";
import { brandLogo } from "./paths";
import { PRODUCT_NAME } from "./profile";

type LoadingPageStorage = { get(key: unknown): string | null };

export function resolveLoadingTheme(storage: LoadingPageStorage): "light" | "dark" {
  const saved = storage.get("anywhere.theme");
  if (saved === "light" || saved === "dark") return saved;
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

export function resolveLoadingAppearance(storage: LoadingPageStorage) {
  const theme = resolveLoadingTheme(storage);
  return { theme, backgroundColor: theme === "dark" ? "#1b1b1e" : "#f9fafb",
    symbolColor: theme === "dark" ? "#e7e7eb" : "#0f1115" };
}

export function resolveLoadingLocale(storage: LoadingPageStorage): "zh-CN" | "en" {
  const saved = storage.get("app.locale");
  if (saved === "zh-CN" || saved === "en") return saved;

  // Match renderer locale negotiation, using Electron's ordered OS language list.
  for (const language of app.getPreferredSystemLanguages()) {
    const tag = language.trim().toLowerCase();
    if (tag === "zh" || tag.startsWith("zh-")) return "zh-CN";
    if (tag === "en" || tag.startsWith("en-")) return "en";
  }
  return "en";
}

/** Generate the splash in userData after app.whenReady(), so loadFile can use the local logo. */
export function writeLoadingPage(userDataDir: string, storage: LoadingPageStorage): string {
  const logoSrc = brandLogo();
  const hasLogo = fs.existsSync(logoSrc);
  if (hasLogo) {
    fs.copyFileSync(logoSrc, path.join(userDataDir, "loading-logo.png"));
  }
  const appearance = resolveLoadingAppearance(storage);
  const theme = appearance.theme;
  const locale = resolveLoadingLocale(storage);
  const message = locale === "zh-CN" ? "正在启动，请稍候…" : "Starting up, please wait…";

  const html = `<!doctype html><html lang="${locale}" data-theme="${theme}"><head><meta charset="utf-8"><style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,'PingFang SC',sans-serif;background:${appearance.backgroundColor};color:${appearance.symbolColor};
--scan-base:#7c8088;--scan-highlight:#0f1115;
display:flex;justify-content:center;align-items:center;height:100vh;-webkit-font-smoothing:antialiased}
/* Top drag hot zone: the window can be dragged during startup. The right edge avoids
   the Win WCO system caption buttons (without an overlay the env fallback makes the calc
   subtract 0, i.e. the whole strip is draggable — same on mac). */
.drag{position:fixed;top:0;left:0;height:40px;-webkit-app-region:drag;
right:max(0px,calc(100vw - env(titlebar-area-x,0px) - env(titlebar-area-width,100vw)))}
html[data-theme="dark"] body{
--scan-base:#6f737b;--scan-highlight:#fff}
/* Vertically centered layout: icon + name on one line → sweep highlight */
.wrap{display:flex;flex-direction:column;align-items:center;gap:0}
.brand{display:flex;align-items:center;gap:14px}
.logo{width:52px;height:52px;object-fit:contain;
filter:drop-shadow(0 6px 22px rgba(15,17,21,.12))}
.title{font-size:34px;font-weight:700;letter-spacing:.4px;line-height:1}
/* Sweep toward the strongest text contrast: dark on light, bright on dark. */
.sub{margin-top:22px;font-size:15px;font-weight:500;letter-spacing:.3px;
background:linear-gradient(90deg,var(--scan-base) 0%,var(--scan-base) 18%,var(--scan-highlight) 38%,var(--scan-highlight) 62%,var(--scan-base) 82%,var(--scan-base) 100%);
background-size:180% 100%;-webkit-background-clip:text;background-clip:text;
color:transparent;animation:shine 1.8s ease-in-out infinite}
@keyframes shine{0%{background-position:100% 0}100%{background-position:-100% 0}}
</style></head><body><div class="drag"></div><div class="wrap">
<div class="brand">
${hasLogo ? `<img class="logo" src="loading-logo.png" alt="${PRODUCT_NAME}">` : ""}
<div class="title">${PRODUCT_NAME}</div>
</div>
<div class="sub">${message}</div>
</div></body></html>`;

  const target = path.join(userDataDir, "loading.html");
  fs.writeFileSync(target, html, "utf-8");
  return target;
}
