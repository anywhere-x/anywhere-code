import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";

/** Independent NTFS descriptor inspection; synthetic st_mode is not a Windows privacy test. */
export function assertWindowsPrivate(paths: string[], requireProtected = true): void {
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  assert.ok(systemRoot, 'Windows SystemRoot is required for the native ACL verifier');
  const ps = path.win32.join(systemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe");
  const literals = paths.map(value => "'" + value.replaceAll("'", "''") + "'").join(",");
  const script = "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$user=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;$allowed=@($user,'S-1-5-18','S-1-5-32-544');$facts=@(foreach($p in @(" + literals + ")){$acl=Get-Acl -LiteralPath $p;$rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));@{owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $user;protected=$acl.AreAccessRulesProtected;count=$rules.Count;unsafe=@($rules|Where-Object {$_.AccessControlType -ne 'Allow' -or $_.IdentityReference.Value -notin $allowed}).Count}});ConvertTo-Json -Compress -InputObject $facts";
  const result = JSON.parse(execFileSync(ps,["-NoLogo","-NoProfile","-NonInteractive","-EncodedCommand",Buffer.from(script,"utf16le").toString("base64")],{windowsHide:true,encoding:"utf8",timeout:10000}));
  assert.equal(result.length, paths.length);
  for (const fact of result) {
    assert.equal(fact.owner, true);
    if (requireProtected) assert.equal(fact.protected, true);
    assert.equal(fact.unsafe, 0);
    assert.equal(fact.count, 3);
  }
}
