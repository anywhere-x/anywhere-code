"""Product integration fixture: official SDK launcher with explicit deletion policy
and one blocking model double. Archive/closeActive implementation is never replaced.
Run only through the declared product Python runner; no user profiles or model keys.
"""
import argparse
import asyncio
import runpy
import sys
from pathlib import Path

parser = argparse.ArgumentParser(add_help=False)
parser.add_argument("--root", required=True)
args, _ = parser.parse_known_args()
root = Path(args.root).resolve()
sys.path.insert(0, str(root / "packages" / "engine" / "src"))

import assembly
from config.startup import StartupConfig

original_config = StartupConfig.from_dict
original_build = assembly.build


def fixture_config(raw, *positional, **keywords):
    # This is a fixture deployment policy, not an archive behavior shim.
    value = {**raw, "server": {**raw.get("server", {}), "allow_archive_delete": True}}
    return original_config(value, *positional, **keywords)


class BlockingProvider:
    async def call(self, config, messages, tools=None):
        # Hold an actual model run open until engine closeActive revokes it. No
        # artificial archive response or product-side status is used by the test.
        await asyncio.Event().wait()
        if False:
            yield None


def fixture_build(*positional, **keywords):
    deployment = original_build(*positional, **keywords)
    previous = deployment.model_provider
    blocking = BlockingProvider()
    deployment.model_provider = lambda model, **options: (
        blocking if model.get("name") == "product-side-chat-blocking"
        else previous(model, **options)
    )
    return deployment


StartupConfig.from_dict = staticmethod(fixture_config)
assembly.build = fixture_build
runpy.run_path(str(root / "packages" / "sdk-typescript" / "tests" / "launch_engine.py"), run_name="__main__")
