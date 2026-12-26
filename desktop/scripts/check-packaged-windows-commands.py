"""Packaged Windows command acceptance; isolated data, the protocol version this build ships, and shell."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
import shutil
from contextlib import contextmanager

from device.directories import snapshot, WindowsTemporaryDirectory
from device.factory import build
from device.local_runtime import create_local_runtime
from device.protocol import contracts
from tools.permission_presets import expand_preset
from tools.permissions import command_sandbox_plan

@contextmanager
def fixture_root():
    # Python 3.12 TemporaryDirectory uses OWNER RIGHTS on Windows; a restricted
    # token cannot traverse that parent. Use the device's real-user-SID DACL,
    # not a wider sandbox grant, for this isolated host-side fixture container.
    temporary = WindowsTemporaryDirectory()
    root = Path(temporary.path).resolve()
    try:
        yield str(root)
    finally:
        assert root.parent == Path(tempfile.gettempdir()).resolve() and root.name.startswith("anywhere-runtime-")
        shutil.rmtree(root)
        temporary.close()


def check():
    assert sys.platform == "win32", "Native Windows is required"
    with fixture_root() as base:
        work = Path(base) / "workspace"
        work.mkdir()
        outside = Path(base) / "outside"
        outside.mkdir()
        scope = {"operations": contracts()["operations"]["$defs"]["operation"]["enum"],
                 "read_roots": [base, tempfile.gettempdir()], "write_roots": [base, tempfile.gettempdir()],
                 "deny_roots": [], "allow_unsandboxed": True}
        owner = create_local_runtime(str(Path(base) / "profile"), scope)
        port = None
        try:
            port = build({"id": "packaged-command-check", "type": "local", "root": str(work)},
                local_allowed=True, local_runtime=owner.binding,
                authorization_context={"kind": "direct_device", "authorization_context_id": "packaged-command-check"})
            before = port.capabilities()
            assert before["sandbox"] == "none", before
            caps = port.probe_sandbox_capabilities()
            assert caps["sandbox"] == "windows-acl-write", caps
            native = owner.profile.adapter.capabilities()["directories"]
            assert caps["directories"]["tmp"] == native["tmp"]["path"]
            assert Path(caps["directories"]["tmp"]) != Path(tempfile.gettempdir())
            plan = command_sandbox_plan(expand_preset("workspace_default"), caps["sandbox"], "", str(work),
                device_id=port.device_id, device_fact=snapshot(caps, str(work)))
            assert plan["apply"] and not plan["outside"], plan
            assert set(plan["paths"]["writable"]) == {str(work), caps["directories"]["tmp"]}
            env = {"PATH": str(Path(sys.executable).parent) + ";" + os.environ.get("PATH", "")}
            def run(command):
                return asyncio.run(port.exec_shell(command, 20000, cwd=str(work), apply_sandbox=True,
                    sandbox_paths=plan["paths"], env=env))
            command = "where.exe bash 2>$null; where.exe python 2>$null; python --version 2>$null; bash --version 2>$null | Select-Object -First 1"
            original = run(command)
            assert "Python 3." in original["output"] and "windows-sandbox-launch:" not in original["output"], original
            assert not original["timed_out"], original
            for _ in range(3):
                console = run("python -B -c 'import ctypes; print(ctypes.windll.user32.IsWindowVisible(ctypes.windll.kernel32.GetConsoleWindow()))'")
                assert console["exit_code"] == 0 and console["output"].strip() == "0", console
            written = run("Set-Content -LiteralPath 'inside.txt' -Value '中文写入' -Encoding UTF8 -ErrorAction Stop; Write-Output $env:TEMP")
            assert written["exit_code"] == 0 and written["output"].strip() == caps["directories"]["tmp"], written
            assert "中文写入" in (work / "inside.txt").read_text(encoding="utf-8-sig")
            denied = run("Set-Content -LiteralPath '../outside/denied.txt' -Value 'must not write' -ErrorAction Stop")
            assert denied["exit_code"] != 0 and not (outside / "denied.txt").exists(), denied
            print(json.dumps({"packaged_windows_commands": "pass", "protocol": 11,
                "default_permission": "workspace_default", "private_tmp_preserved": True,
                "original_command_reaches_python": True, "hidden_native_runs": 3,
                "workspace_utf8_write": True, "outside_write_denied": True}))
        finally:
            if port is not None:
                port.close()
            owner.close()

check()
