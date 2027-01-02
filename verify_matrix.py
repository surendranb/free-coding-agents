#!/usr/bin/env python3
"""verify_matrix for free-coding-agents: links, JSON-LD, md twins, sitemap, feeds and guard rails."""
import os
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load_engine():
    try:
        import directory_engine  # noqa: F401
        return
    except ImportError:
        pass
    roots = [os.environ.get("DIRECTORY_ENGINE_HOME"), str(HERE), *[str(p) for p in HERE.parents]]
    for root in roots:
        if root and (Path(root) / "directory_engine" / "__init__.py").is_file():
            sys.path.insert(0, root)
            return
    raise SystemExit("directory_engine is not importable: check out surendranb/agent-directory-playbook and set DIRECTORY_ENGINE_HOME to its root")


_load_engine()
from directory_engine.verify import main  # noqa: E402

if __name__ == "__main__":
    raise SystemExit(main([str(HERE)] + sys.argv[1:]))
