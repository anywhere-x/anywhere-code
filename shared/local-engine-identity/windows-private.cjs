'use strict';
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { existsSync } = require("node:fs");

const packagedHelper = path.join(__dirname, "windows-private.exe");
const hasPackagedHelper = process.platform === "win32" && existsSync(packagedHelper);

/** Windows chmod only changes the readonly bit. Establish a protected, real-user DACL instead. */
function secureWindowsStorage(directory, ...files) {
  const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  if (!root || !path.win32.isAbsolute(root) || path.win32.parse(root).root === "\\") throw new Error("Trusted Windows SystemRoot is required for private storage");
  const psHome = path.win32.join(root, "System32/WindowsPowerShell/v1.0");
  const env = { SystemRoot: root, WINDIR: root, PATH: path.win32.join(root, "System32"), PSModulePath: path.win32.join(psHome, "Modules") };
  for (const name of ["TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) if (process.env[name]) env[name] = process.env[name];
  if (hasPackagedHelper) {
    const args = [directory, ...files].map(file => path.toNamespacedPath(file));
    execFileSync(packagedHelper, args, { env, cwd: __dirname, windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
    return;
  }
  const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
  const script = [
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'",
    "$user=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
    "$identities=@($user,[System.Security.Principal.SecurityIdentifier]::new('S-1-5-18'),[System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))",
    "foreach($p in @(" + [directory, ...files].map(quote).join(",") + ")){",
    "$entry=Get-Item -LiteralPath $p -Force",
    "if(($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Private storage cannot be a reparse point'}",
    "$acl=if($entry.PSIsContainer){[System.Security.AccessControl.DirectorySecurity]::new()}else{[System.Security.AccessControl.FileSecurity]::new()}",
    "$owner=$entry.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Owner).GetOwner([System.Security.Principal.SecurityIdentifier])",
    "if($owner -ne $user){throw 'Private storage must be owned by the current user'}",
    "$acl.SetAccessRuleProtection($true,$false)",
    "$inherit=if($entry.PSIsContainer){[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}else{[System.Security.AccessControl.InheritanceFlags]::None}",
    "foreach($sid in $identities){$rule=[System.Security.AccessControl.FileSystemAccessRule]::new($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,$inherit,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow);$acl.AddAccessRule($rule)}",
    "$entry.SetAccessControl($acl)",
    "}",
  ].join("; ");
  execFileSync(path.win32.join(psHome, "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { env, cwd: psHome, windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "pipe"] });
}

module.exports = { secureWindowsStorage };
