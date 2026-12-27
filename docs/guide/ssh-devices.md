# SSH devices

English | [中文](ssh-devices.zh.md)

New devices are reached over HTTPS or WSS. SSH is used to install the Device Runtime on the target machine. This document also keeps the usage notes for saved desktop SSH devices. Files, commands and background processes use the unified Device protocol.

## Saved desktop devices and the local engine

1. When editing a saved SSH device, you can fill in the target host, SSH port and username. The data root defaults to `~/.anywhere-code/device-ws`; you can also enter an absolute remote path or another subdirectory under the home directory. `~` is expanded against the home directory of the remote SSH login account. After login, connecting or installing creates missing directories with that account's permissions and does not change the permissions of existing directories.
2. For first use, choose "Install and test". Anywhere checks the host identity before sending the password; confirm trust the first time you meet this host. The interface does not ask for or display a fingerprint. Only after you confirm the installation does the App verify the password and upload the Linux x64 glibc Runtime bundled with the packaged build. The archive contains only the Rust `anywhere-device` executable and its manifest, and no npm install is run on the target machine. The target machine MUST be Linux x86_64 with glibc 2.28 or later, OpenSSL, and the common Linux tools: `sh`, coreutils, `tar`, `sha256sum`, `flock`, `setsid` and `getent`.
3. Afterwards, click "Connect" manually. Without "remember password" selected, every explicit connection asks for the password; with it selected, the password is stored encrypted in the product configuration directory and can be forgotten. A changed host identity blocks the connection: the password is not sent and the host is not automatically trusted again. An SSH disconnect does not log in again automatically. "Test connection" uses only an already-established connection and does not deploy or log in automatically.

The Runtime listens only on an ephemeral loopback port of the target machine, owned by the authenticated SSH channel; disconnecting, disabling or deleting the device closes the channel and the local forwarding, and the artifacts already uploaded remain on the target. The Anywhere backend and the embedded engine on the same host use the original Device HTTP protocol through Anywhere's local loopback forwarding. The address validation for ordinary HTTP devices is not relaxed.

The same `@anywhere-x/engine-sdk` provides files, commands, interactive terminals and MCP through the unified device interface. SSH is responsible for connection, deployment and transport; opening a terminal, its input and output, resizing and closing still go through the device protocol, and HTTP and WS use the same set of operations. Ordinary commands and terminals run with the permissions of the remote SSH account; isolation rules are applied only when a request asks for a sandbox, and when the target machine cannot enforce the Bubblewrap (`bwrap`) rules the request is rejected rather than downgraded. An interactive terminal additionally requires a usable PTY on the target machine. The data root holds runtime data and resolves relative paths. The generic file interface follows the operating-system permissions of the remote SSH account. The engine constrains the Agent file tools by session permissions. When installing, choose a data root separate from the Runtime installation directory.

## Resource preparation before sending

The Anywhere host machine provides global tool configuration, rules, skills and subagents. On every message, `AGENTS.md`, the rules under `.agents/rules/`, the skills under `.agents/skills/`, the subagents under `.agents/agents/` and `.agents/mcp.json` are read from the current working directory. Global resources with the same name take precedence.

When a POSIX device connected directly over HTTPS declares support for command execution, these locations are read preferentially through one Bash call. When Bash is missing, the command fails or the result is incomplete, the product switches to the file interface through the same Device, with at most six file operations in parallel. Reverse WS devices read through the file interface with the bound file permissions. Local devices, devices that only provide file capabilities or devices that use Windows paths also go through the file interface.

Repository MCP on a remote machine is discovered only, never executed automatically. Ordinary local and repository skills take no part in release version management: the product computes no hash and does not send `version` down to the engine. Existing cross-device copies are still reused under the engine's unversioned rule. Newly created devices use a 12-digit short UID; existing device IDs and workspace bindings are preserved.

## stdio MCP

Add and explicitly enable product-managed stdio MCP in Anywhere settings. For cross-machine launch, fill in the absolute command path and arguments on the target device; the launch directory is fixed to the home directory of the SSH login account and does not change with the session workspace. When the Agent discovers tools, the Device Runtime starts the MCP process with the target SSH login account, handshaking and invoking over stdin/stdout, with no need for the user to start it beforehand. As with local stdio MCP, this process is not inside the Agent command sandbox, so only trusted programs should be configured. stdio configurations found by project scanning are not started automatically. After adding, removing or modifying a stdio MCP configuration, disconnect and reconnect the SSH device first, then start tool discovery; the authorization is bound to the Runtime started by this connection.

## New devices

Add an "SSH device" in Anywhere's device settings. Anywhere installs the Runtime over SSH, verifies HTTPS with the current engine, and then adds the device to the catalog. After the Runtime has been stopped manually, click "Start" on the device card. For runtime conditions and certificate configuration, see [HTTPS devices](https-devices.md).

## Saved desktop SSH devices

Existing desktop SSH devices can continue to be used in the embedded engine. When the user-authorized configuration is shared and the desktop connection is online, the original remote session can still use the device through the desktop's reverse WebSocket. When you need to keep running after quitting Anywhere, use a standalone-installed HTTPS device.

## Build verification

Official macOS and Windows releases MUST carry the Rust Linux x64 Device installer paired with the engine, targeting glibc 2.28 or later. For the package format and build entry points, see "Rust Device Linux installer" in the [verification notes](../reference/verification.md).

- Official macOS packaging takes the Linux x64 Device from the installed `@anywhere-x/device-linux-x64` platform package by default; nothing is compiled. Official Windows packaging reads from `release/rust-device-runtime/` by default. Both accept `--rust-device-runtime-dir <directory>` to specify a prebuilt package.
- Packaging checks the archive SHA-256, members, ELF headers, unpacked bytes, and that the package states the protocol identity this build declares (its two version numbers). Standalone verification reads from `release/rust-device-runtime/` by default.
- macOS `--check-app` and Windows `--acceptance-preview` are local acceptance entry points that may omit the installer.

The installer can be verified independently against the protocol the installed packages of this build declare.

```sh
./package-mac.sh --check-rust-device-runtime
npm --prefix desktop run package:win -- --check-rust-device-runtime
```

Kernel isolation from Bubblewrap MUST run the Native Sandbox cases with `ANYWHERE_TEST_REQUIRE_BUBBLEWRAP=1` in the engine repository's Linux environment. File uploads overwrite by default, and the last successful publish wins. Only a newly created file is published atomically through `createNew: true`; when the target already exists, `FILE_CONFLICT` is returned.
