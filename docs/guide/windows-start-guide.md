# Windows start guide

English | [中文](windows-start-guide.zh.md)

This guide applies to source development on Windows x64. `start.ps1` starts the product in the web form (the backend, which starts this machine's engine itself, and the frontend development server) or, with `-App`, the Electron desktop program, which allocates local ports on its own, starts the same backend and then opens the frontend page.

## Preparation

Use PowerShell 5.1 or later, Node.js x64 in version 22.x at 22.13 or later or version 24 or later, and npm. Check out `anywhere-code`. The engine and the Device come from the `@anywhere-x` platform packages that `npm ci` installs; the SDK is installed as `@anywhere-x` packages too, and each lockfile pins the version and integrity. No Rust toolchain is needed, and no sibling checkout: the Rust toolchain is needed only to build the platform packages yourself, which the engine repository's contributing guide describes.

```powershell
npm.cmd ci
```

## Build

In the `anywhere-code` repository root, install the locked dependencies of each package and prepare the Windows Electron program.

Check out `markdown-renderer` under the same parent directory as well. Run these commands from the product root. If the public npm registry cannot serve the locked `@anywhere-x` packages, build the sibling sources first. `cache:packages` verifies package names, versions and integrity before populating the npm cache. It does not publish packages or change lock files.

```powershell
npm.cmd --prefix ../markdown-renderer ci
npm.cmd --prefix ../markdown-renderer run build
npm.cmd run cache:packages
npm.cmd --prefix backend ci --ignore-scripts
npm.cmd --prefix backend rebuild esbuild
npm.cmd --prefix frontend ci
npm.cmd --prefix desktop ci
npm.cmd --prefix desktop run install:electron
```

On a Windows development environment it is recommended to also build the native permission helper:

```powershell
node shared/local-engine-identity/build-windows-private.mjs
```

`cl.exe` is used by default; `CC` may also be used to specify a compatible C compiler. Without the helper, the development build invokes PowerShell to check file permissions when reading engine credentials, which adds latency to every send and history read. After generating the helper, restart the desktop development build to load it; both implementations check file permissions.

The Windows x64 SQLite module bundled with the `better-sqlite3` npm package is used here. After installing, run `rebuild esbuild` separately to complete the backend development tooling installation step. When `npm ci` is run directly against the backend, npm also invokes `node-gyp` to check for Visual Studio C++ Build Tools and the Windows SDK.

Once the dependencies are ready, build the frontend, backend and desktop entry point. The browser manual check requires generated files to use LF line endings, so run the generation script first after a Windows checkout.

```powershell
npm.cmd --prefix backend run build
npm.cmd --prefix frontend run build
node desktop/scripts/sync-browser-manual.cjs --write
npm.cmd --prefix desktop run build
```

## Start

Open PowerShell in the repository root, use `Get-ExecutionPolicy` to see the currently effective script execution policy, and `Get-ExecutionPolicy -List` to see where the policy comes from. For scripts checked out from a trusted Git repository, if the current policy is `Restricted` and your organization allows running local scripts, you can run the following command in the current PowerShell window.

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy RemoteSigned
```

`Process` only affects the current PowerShell session and child processes that inherit the setting. When `MachinePolicy` or `UserPolicy` is configured, organizational policy takes precedence; run scripts the way your organization allows. For more, see [PowerShell execution policies](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_execution_policies?view=powershell-5.1).

`start.ps1` is the Windows spelling of the launcher that `start.sh` is on macOS and Linux; the two take the same options.

```powershell
.\start.ps1
```

Open `http://127.0.0.1:9002`. The supervisor starts the backend, waits until it reports readiness, and only then starts the frontend; Ctrl+C ends both. The backend starts this machine's engine and Device itself, from the `@anywhere-x` platform packages installed under `backend\node_modules`.

The built desktop App instead of the web form:

```powershell
.\start.ps1 -App
```

It needs the three build outputs from the Build section above; a missing one is reported with the command that produces it.

To run the engine and Device currently built in the sibling `..\anywhere-harness`, add `-Engine`; `-Engine build` builds them first, and `-Engine restore` puts the published pair back without starting anything.

Development data lives in `~/.anywhere-code-dev` under the current user's home directory by default. `-Data` or `ANYWHERE_PRODUCT_DATA_ROOT` can select a separate directory; `-Data` takes precedence. Relative paths are resolved from the product repository root.

```powershell
.\start.ps1 -Data .\anywhere-dev\windows-desktop
.\start.ps1 -App -Data .\anywhere-dev\windows-desktop
.\start.ps1 -Help
```

With `-App`, once startup completes you will see the Anywhere window. Clicking × in the upper-right corner hides the window without ending running sessions. Clicking Anywhere in the system tray (possibly in the taskbar's hidden-icons area) or starting Anywhere again restores the window. Only choosing "Quit Anywhere" from the tray menu or the "File" menu stops the services. If the system tray is unavailable, closing the window quits, so that the application is never left hidden and unrecoverable.

## Windows command sandbox

Under "Settings → Devices", choose "Configure sandbox account" and complete the administrator authorization as Windows prompts. After configuration, the desktop runs a live test of commands and terminals. Each Windows login user registers their own sandbox account, and the default application data is likewise located in each user's own directory.

Windows' `windows-acl-write` is a **partial write restriction**: it does not isolate reads, credential reads or the network, and it does not support excluding a further subdirectory inside a writable root. The file read/write tools still follow their own path permissions. When not probed or when probing fails, the device reports `none`; a command that explicitly requires a sandbox will not fall back to running without one.

- Authorize only the NTFS directories the command actually needs to write. When using Windows PowerShell 5.1, if a command needs temporary writes, put the device-declared `directories.tmp` (`{tmp}` in permissions) into this write-allow list rather than authorizing the whole system temp directory. An empty write root receives no implicit temporary write permission.
- An authorized root cannot be a volume root, a share root or a directory junction. Directory ACLs and inheritable Low integrity labels may persist after a command exits, and the first authorization may affect existing subdirectories; directory moves, existing permissions and hard links affect the actual boundary. Do not treat this mechanism as strong isolation, and do not run destructive acceptance against real business directories.
- The Windows built-in local terminal runs PowerShell as the current account by default in both desktop and Web shapes: when the host scope grants the volume holding the target (a volume root) and allows unsandboxed execution, commands and terminals may run unsandboxed under the same rule as a POSIX `/` grant; other volumes remain outside the scope. When a restricted PTY is explicitly requested, the Device verifies the sandbox first, then starts the terminal with this write root. Once the backend is ready it pre-warms one reusable local command device. Project resources and file browsing use a separate file-only connection.
- You can run `anywhere-device.exe sandbox-notice` on the native Windows Device to view the license notes of the sandbox implementation.

## Troubleshooting startup problems

| Symptom | What to check |
| --- | --- |
| `running scripts is disabled on this system` | Check the PowerShell execution policy against the start steps in this guide. |
| `Node.js was not found on PATH` or `Unsupported Node.js version` | Install the Node.js version listed in the Preparation section and reopen PowerShell; confirm with `node --version`. |
| `Missing build output` | Run the build commands in this guide from the product repository root, then start again. |
| `Browser manual is stale` | Run `node desktop/scripts/sync-browser-manual.cjs --write`, then rebuild the desktop entry point. |
| Local Device not found | Check that `anywhere-device.exe` from the same build round is located next to the engine program. |
| `TypeError: fetch failed` when installing Electron | Check whether the Electron download source is reachable. You can also point `ELECTRON_MIRROR` at a trusted Electron mirror in the current PowerShell session, then run `npm.cmd --prefix desktop run install:electron` again. The installer still verifies the archive of the pinned version. |
| Window stuck on the startup page or a startup error appears | Look at `logs/desktop.log` under the selected data directory. The log records each stage of engine, backend and page loading. |

## Glossary

- Electron is Anywhere's desktop host: it opens the application window and manages local services.
- The SDK is the development kit through which the product connects to Anywhere Engine; each product package's lockfile pins its version and integrity.
