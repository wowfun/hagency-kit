#!/usr/bin/env python3
"""Verify cold-start `uvx --from <wheel> hgc --help` in an isolated empty directory."""

from __future__ import annotations

import glob
import os
import subprocess
import sys
import tempfile
from pathlib import Path


def main() -> int:
    dist_dir = Path(sys.argv[1] if len(sys.argv) > 1 else "dist").resolve()
    wheels = sorted(glob.glob(str(dist_dir / "hagency_cli-*.whl")))
    if len(wheels) != 1:
        raise SystemExit(f"Expected exactly 1 hagency_cli-*.whl in {dist_dir}, found: {wheels}")
    wheel = os.path.abspath(wheels[0])
    with tempfile.TemporaryDirectory(prefix="hgc-cold-") as empty_dir:
        subprocess.run(["uvx", "--from", wheel, "hgc", "--help"], cwd=empty_dir, check=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
