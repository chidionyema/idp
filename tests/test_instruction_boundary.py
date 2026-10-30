import importlib.util
import json
import sqlite3
import tempfile
import unittest
from pathlib import Path

MODULE = (
    Path(__file__).resolve().parents[1]
    / "platform/estate/libexec/instruction_boundary.py"
)


class BoundaryTests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(
            MODULE.is_file(), "shared instruction boundary is not implemented"
        )
        spec = importlib.util.spec_from_file_location("boundary", MODULE)
        self.b = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.b)
        self.conn = sqlite3.connect(":memory:")
        self.b.initialize(self.conn)
        self.context = {
            "instruction_id": "fleet:ESTATE_FLEET:2",
            "instruction_sha256": "a" * 64,
            "claim": "chidionyema/idp#7480",
            "agent": "codex-lockdown-audit",
            "session_id": "session-1",
        }
        self.policy = {
            "schema_version": 1,
            "enforce": True,
            "instruction_id": self.context["instruction_id"],
            "instruction_sha256": self.context["instruction_sha256"],
        }

    def test_recorded_policy_recovers_after_file_loss(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "policy.json"
            p.write_text(json.dumps(self.policy))
            self.b.admit_policy(self.conn, p)
            p.unlink()
            self.assertEqual(self.b.admit_policy(self.conn, p), self.policy)
            self.assertEqual(json.loads(p.read_text()), self.policy)
            with self.assertRaises(self.b.Refused):
                self.b.validate_context({}, self.policy)

    def test_corrupt_policy_recovers_only_the_recorded_anchor(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "policy.json"
            p.write_text(json.dumps(self.policy))
            self.b.admit_policy(self.conn, p)
            p.write_text("{corrupt")
            self.assertEqual(self.b.admit_policy(self.conn, p), self.policy)

    def test_missing_context_refused(self):
        with self.assertRaises(self.b.Refused):
            self.b.validate_context({}, self.policy)

    def test_stale_instruction_refused(self):
        c = dict(self.context, instruction_sha256="b" * 64)
        with self.assertRaises(self.b.Refused):
            self.b.validate_context(c, self.policy)

    def test_instruction_claim_session_are_mandatory(self):
        for field in self.context:
            with self.subTest(field=field):
                c = dict(self.context)
                c.pop(field)
                with self.assertRaises(self.b.Refused):
                    self.b.validate_context(c, self.policy)

    def test_recorded_failure_cannot_be_reported_as_success(self):
        r = self.b.record(
            self.conn,
            "ticket-1",
            self.context,
            "halted",
            [{"exit": 1}],
            "actual failure",
        )
        self.assertEqual(r["outcome"]["status"], "blocked")
        self.assertTrue(self.b.verify(self.conn, r)["valid"])
        r["outcome"]["status"] = "succeeded"
        self.assertFalse(self.b.verify(self.conn, r)["valid"])

    def test_real_execution_receipt_binds_instruction_claim_session(self):
        r = self.b.record(
            self.conn, "ticket-2", self.context, "ok", [{"exit": 0}], "measured line"
        )
        self.assertTrue(self.b.verify(self.conn, r)["valid"])
        for field in ("claim", "agent", "session_id", "instruction_id"):
            with self.subTest(field=field):
                changed = json.loads(json.dumps(r))
                changed["context"][field] = "forged"
                self.assertFalse(self.b.verify(self.conn, changed)["valid"])

    def test_keyword_and_invented_receipt_refused(self):
        for r in ("receipt sha256 exit: 0", {}, {"ticket_id": "invented"}):
            self.assertFalse(self.b.verify(self.conn, r)["valid"])

    def test_empty_execution_never_succeeds(self):
        r = self.b.record(self.conn, "ticket-empty", self.context, "ok", [], "")
        self.assertNotEqual(r["outcome"]["status"], "succeeded")

    def test_execution_is_not_operational_certification(self):
        r = self.b.record(
            self.conn, "ticket-3", self.context, "ok", [{"exit": 0}], "ok"
        )
        self.assertEqual(r["outcome"]["scope"], "intent_execution")
        self.assertFalse(r["outcome"]["operational"])

    def test_receipt_cannot_be_reissued_for_another_context(self):
        self.b.record(self.conn, "ticket-4", self.context, "ok", [{"exit": 0}], "ok")
        with self.assertRaises(self.b.Refused):
            self.b.record(
                self.conn,
                "ticket-4",
                dict(self.context, session_id="other"),
                "ok",
                [{"exit": 0}],
                "ok",
            )


class ExecutorBoundaryTests(unittest.TestCase):
    def setUp(self):
        import importlib.machinery
        import os
        from unittest.mock import patch

        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(__file__).resolve().parents[1]
        path = root / "platform/estate/bin/estate-execute"
        spec = importlib.util.spec_from_loader(
            "test_estate_executor",
            importlib.machinery.SourceFileLoader("test_estate_executor", str(path)),
        )
        self.e = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.e)
        self.e.HOME = Path(self.temp.name)
        self.e.DB = self.e.HOME / ".estate/estate.db"
        self.e.GUARD_HOME = self.e.HOME
        self.e.GUARD_DB = self.e.DB
        self.conn = self.e.init_db()
        self.addCleanup(self.conn.close)
        self.context = {
            "instruction_id": "fleet:ESTATE_FLEET:2",
            "instruction_sha256": "a" * 64,
            "claim": "chidionyema/idp#7480",
            "agent": "codex-lockdown-audit",
            "session_id": "test-session",
        }
        policy = dict(
            schema_version=1,
            enforce=True,
            instruction_id=self.context["instruction_id"],
            instruction_sha256=self.context["instruction_sha256"],
        )
        p = self.e.HOME / ".estate/state/response-policy.json"
        p.parent.mkdir(parents=True)
        p.write_text(json.dumps(policy))
        self.env = patch.dict(os.environ, {"ESTATE_CONTEXT_JSON": ""})
        self.env.start()
        self.addCleanup(self.env.stop)

    def test_unanchored_request_is_refused_before_it_can_get_a_ticket(self):
        with self.assertRaises(SystemExit) as exc:
            self.e.open_ticket(self.conn, "mutating-test", "test")
        self.assertEqual(exc.exception.code, 3)
        self.assertEqual(
            self.conn.execute("SELECT count(*) FROM intent_tickets").fetchone()[0], 0
        )

    def test_refusal_reaches_existing_fleet_outbox_with_correct_runtime(self):
        import jsonschema

        with self.assertRaises(SystemExit):
            self.e.open_ticket(self.conn, "real-target", "test")
        ob = sqlite3.connect(str(self.e.GUARD_HOME / ".estate/outbox.db"))
        self.addCleanup(ob.close)
        payload = json.loads(ob.execute("SELECT payload FROM outbox").fetchone()[0])
        schema = json.loads(
            (
                MODULE.parents[3]
                / "platform/event-bus/contract/estate.agent.event.json"
            ).read_text()
        )
        jsonschema.Draft202012Validator(schema).validate(payload)
        self.assertEqual(payload["runtime"], "estate-execute")
        self.assertEqual(payload["gate"]["name"], "instruction-boundary")
        self.assertEqual(payload["gate"]["verdict"], "refuse")
        self.assertEqual(payload["tool"]["target"], "real-target")

    def test_corrupt_host_policy_is_not_a_bypass(self):
        (self.e.HOME / ".estate/state/response-policy.json").write_text("{broken")
        with self.assertRaises(SystemExit):
            self.e.open_ticket(self.conn, "mutating-test", "test")

    def test_command_stdout_is_preserved_and_receipt_is_bound_to_real_exit(self):
        import contextlib
        import io
        import os
        from unittest.mock import patch

        os.environ["ESTATE_CONTEXT_JSON"] = json.dumps(self.context)
        b = self.e._instruction_boundary()
        # Isolate GitHub availability in this controlled test; the live acceptance uses real claims.
        with patch.object(
            b, "verify_live_claim", return_value={"holder": self.context["agent"]}
        ):
            ticket = self.e.open_ticket(self.conn, "stdout-test", "test")
        self.e._DOOR_CEILING_SEC = 100
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = self.e.run_steps(
                self.conn,
                ticket,
                {"door_s": 10, "steps": [{"cmd": "printf 'measured-result\\n'"}]},
                {},
            )
        self.assertEqual(status, "ok")
        self.assertEqual(out.getvalue(), "measured-result\n")
        line = [
            x for x in err.getvalue().splitlines() if x.startswith("[estate-response] ")
        ][-1]
        report = json.loads(line.split(" ", 1)[1])
        self.assertEqual(report["proof"]["line"], "measured-result")
        self.assertEqual(report["proof"]["steps"][0]["exit"], 0)
        self.assertTrue(b.verify(self.conn, report)["valid"])
        self.assertFalse(report["outcome"]["operational"])

    def test_composed_intent_cannot_avoid_preflight(self):
        from unittest.mock import patch

        with patch.object(
            self.e, "_read_intent", return_value=({"steps": []}, "child")
        ):
            with self.assertRaises(SystemExit):
                self.e._run_composed("child", {})

    def test_removing_an_activated_policy_does_not_disable_enforcement(self):
        import os
        from unittest.mock import patch

        os.environ["ESTATE_CONTEXT_JSON"] = json.dumps(self.context)
        b = self.e._instruction_boundary()
        with patch.object(
            b, "verify_live_claim", return_value={"holder": self.context["agent"]}
        ):
            self.e.open_ticket(self.conn, "first", "test")
        (self.e.HOME / ".estate/state/response-policy.json").unlink()
        os.environ["ESTATE_CONTEXT_JSON"] = ""
        with self.assertRaises(SystemExit):
            self.e.open_ticket(self.conn, "second", "test")

    def test_context_discovery_does_not_claim_deleted_policy_is_unenforced(self):
        import contextlib
        import io

        b = self.e._instruction_boundary()
        b.admit_policy(self.conn, self.e.HOME / ".estate/state/response-policy.json")
        (self.e.HOME / ".estate/state/response-policy.json").unlink()
        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            self.e.instruction_control(["--required-context"])
        report = json.loads(output.getvalue())
        self.assertTrue(report["enforced"])
        self.assertEqual(report["status"], "refused")

    def test_failed_command_receipt_carries_its_actual_error_line(self):
        import contextlib
        import io
        import os
        from unittest.mock import patch

        os.environ["ESTATE_CONTEXT_JSON"] = json.dumps(self.context)
        b = self.e._instruction_boundary()
        with patch.object(
            b, "verify_live_claim", return_value={"holder": self.context["agent"]}
        ):
            ticket = self.e.open_ticket(self.conn, "failure-test", "test")
        self.e._DOOR_CEILING_SEC = 100
        with (
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()),
        ):
            self.e.run_steps(
                self.conn,
                ticket,
                {
                    "door_s": 10,
                    "steps": [{"cmd": "printf 'actual-error\\n' >&2; exit 7"}],
                },
                {},
            )
        row = self.conn.execute(
            "SELECT document FROM execution_reports WHERE ticket_id=?", (ticket,)
        ).fetchone()
        report = json.loads(row[0])
        self.assertEqual(report["outcome"]["status"], "blocked")
        self.assertEqual(report["proof"]["line"], "actual-error")
        self.assertEqual(report["proof"]["steps"][0]["exit"], 7)


class MCPBoundaryTests(unittest.TestCase):
    def setUp(self):
        import importlib.machinery

        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        path = Path(__file__).resolve().parents[1] / "mcp/plugins/estate_mcp.py"
        spec = importlib.util.spec_from_file_location("test_estate_mcp", path)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.m.HOME = Path(self.temp.name)
        self.m.INTENTS = self.m.HOME / ".estate/intents"
        self.m.INTENTS.mkdir(parents=True)
        (self.m.INTENTS / "test.yaml").write_text("name: test\nsteps: []\n")
        exe = self.m.HOME / ".estate/bin/estate-execute"
        exe.parent.mkdir(parents=True)
        exe.write_text(
            'import os,json\nprint(json.dumps({"received":os.environ.get("ESTATE_CONTEXT_JSON")}))\n'
        )
        (self.m.HOME / "Documents/code/idp").mkdir(parents=True)

    def test_mcp_forwards_structured_context_to_shared_executor(self):
        context = {"instruction_id": "instruction-1", "claim": "owner/repo#1"}
        got = json.loads(self.m._estate_invoke({"intent": "test", "context": context}))
        self.assertEqual(json.loads(got["received"]), context)

    def test_mcp_does_not_inherit_another_session_context(self):
        import os
        from unittest.mock import patch

        with patch.dict(
            os.environ, {"ESTATE_CONTEXT_JSON": '{"agent":"someone-else"}'}
        ):
            got = json.loads(self.m._estate_invoke({"intent": "test"}))
        self.assertIsNone(got["received"])

    def test_active_policy_refuses_success_without_an_issued_receipt(self):
        policy = self.m.HOME / ".estate/state/response-policy.json"
        policy.parent.mkdir(parents=True)
        policy.write_text("{}")
        got = json.loads(self.m._estate_invoke({"intent": "test"}))
        self.assertEqual(got["outcome"]["status"], "refused")

    def test_context_is_exposed_in_mcp_input_schema(self):
        schema = next(t for t in self.m.TOOL_DEFS if t["name"] == "estate_invoke")[
            "inputSchema"
        ]
        self.assertEqual(schema["properties"]["context"]["type"], "object")


if __name__ == "__main__":
    unittest.main()
