# browser-env: a pinned environment for browser regression

English | [中文](README.zh.md)

The frontend browser regressions (`frontend/tests/*.browser.mjs`) need an environment where the playwright package and the local Chromium cache both match. This directory pins the fallback combination into the repository so that anyone can produce the same environment, with no per-machine trial and error.

## Selection order

1. **Declared combination**: `frontend`'s own playwright (the version the repository's `npm install` produces, currently 1.56.1 → Chromium 1194). When the local cache holds 1194 you **MUST** use it.
2. **Pinned fallback combination (this directory)**: playwright 1.61.0 → Chromium 1228. It suits machines whose cache holds only 1228. The Chromium binaries are neither downloaded nor committed; they always come from the machine's ms-playwright cache.

## Usage

```sh
cd browser-env && npm install          # 只装 npm 包，不下载浏览器
export PLAYWRIGHT_MODULE="$(node browser-env/resolve-browser-env.mjs)"
node -e 'const {chromium}=require(process.env.PLAYWRIGHT_MODULE);(async()=>{const b=await chromium.launch({headless:true});console.log("ok",b.version());await b.close()})()'
```

The resolver script picks the first usable combination in the order above and prints its path; when none works it prints the setup steps and exits with a non-zero code. **Test runs never download a browser**. When the cache lacks the declared version, a one-off pre-install with that version's `playwright/cli.js install chromium` is permitted (see the root `AGENTS.md`).

## Changing the version

Change the `playwright` version and `//pinned.chromiumRevision` in `package.json`, update the combination description in the root `AGENTS.md` and in `docs/reference/verification.md` to match, then verify one launch on the target machine.
