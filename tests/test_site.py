"""Unit tests for free-coding-agents: contract, engine shape, build and verify_matrix."""
import os
import sys
import unittest
from pathlib import Path

SITE = Path(__file__).resolve().parent.parent


def _load_engine():
    try:
        import directory_engine  # noqa: F401
        return
    except ImportError:
        pass
    roots = [os.environ.get("DIRECTORY_ENGINE_HOME"), str(SITE), *[str(p) for p in SITE.parents]]
    for root in roots:
        if root and (Path(root) / "directory_engine" / "__init__.py").is_file():
            sys.path.insert(0, root)
            return
    raise SystemExit("directory_engine is not importable")


_load_engine()

from directory_engine import contract, runner, verify  # noqa: E402
from directory_engine.build import build  # noqa: E402


class SiteContractTest(unittest.TestCase):
    def setUp(self):
        self.site = contract.load_site(SITE)

    def test_site_json_is_valid(self):
        self.assertEqual(contract.validate_site(self.site), [])

    def test_records_pass_guard_rails(self):
        records = contract.load_records(SITE, self.site)
        self.assertTrue(records, "data/entities.json should carry at least one record")
        self.assertEqual(contract.audit_records(self.site, records), [])

    def test_stale_records_are_flagged(self):
        records = contract.load_records(SITE, self.site)
        rec = dict(records[0], last_verified_at="2020-01-01", status="active")
        self.assertEqual(contract.record_status(rec, self.site, today="2026-12-25"), "stale")

    def test_undated_fact_is_rejected(self):
        records = contract.load_records(SITE, self.site)
        bad = dict(records[0])
        bad["facts"] = [dict(records[0]["facts"][0], observed_at="")]
        self.assertTrue(contract.validate_record(bad, self.site))

    def test_missing_fact_reads_not_published(self):
        self.assertEqual(contract.fact_value({"facts": []}, "auth"), None)

    def test_engine_exposes_three_functions(self):
        engine = runner.load_engine(SITE)
        for name in ("discover", "verify", "extract"):
            self.assertTrue(callable(getattr(engine, name)))

    def test_build_then_verify_matrix_passes(self):
        summary = build(SITE)
        self.assertGreater(summary["records"], 0)
        problems = verify.verify(SITE)
        self.assertEqual(problems, [])


if __name__ == "__main__":
    unittest.main()
