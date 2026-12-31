# Run in the packaging step on a disposable GitHub-hosted VM only.
$ErrorActionPreference = 'Stop'
if ($env:BUILD_RUNNER -ne 'github-hosted') { throw 'Requires a disposable GitHub-hosted VM' }

# The elevated runner can default to group-owned files. Use the actual user
# for new objects in this process tree, keeping all the App's ACL checks intact.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

public static class BuildFileOwner {
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out SafeAccessTokenHandle token);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SetTokenInformation(SafeAccessTokenHandle token, int informationClass,
        ref IntPtr owner, int size);

    public static void UseCurrentUser() {
        using var identity = WindowsIdentity.GetCurrent();
        var sid = new byte[identity.User.BinaryLength];
        identity.User.GetBinaryForm(sid, 0);
        const uint TOKEN_ADJUST_DEFAULT = 0x80;
        const int TokenOwner = 4;
        if (!OpenProcessToken(System.Diagnostics.Process.GetCurrentProcess().Handle, TOKEN_ADJUST_DEFAULT, out var handle))
            throw new Win32Exception();
        using (handle) {
            var pinned = GCHandle.Alloc(sid, GCHandleType.Pinned);
            try {
                var pointer = pinned.AddrOfPinnedObject();
                if (!SetTokenInformation(handle, TokenOwner, ref pointer, IntPtr.Size))
                    throw new Win32Exception();
            } finally { pinned.Free(); }
        }
    }
}
'@
[BuildFileOwner]::UseCurrentUser()
$probe = New-TemporaryFile
try {
    $sid = (Get-Acl -LiteralPath $probe.FullName).GetOwner([Security.Principal.SecurityIdentifier])
    if ($sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User) { throw 'Wrong default file owner' }
} finally {
    Remove-Item -LiteralPath $probe.FullName
}

# Prepare the same per-user sandbox account the installed App needs for its
# command and terminal tests. This VM is discarded after the job.
$device = Join-Path $PWD 'backend/node_modules/@anywhere-x/device-win32-x64/bin/anywhere-device.exe'
foreach ($command in 'init', 'probe') {
    $result = & $device sandbox-account $command | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or $result.status -ne 'ready') { throw "Sandbox account $command failed" }
}
