// The anticipatory-assessment clause, replayed from the contract both copies share
// (foresight-cases.json; the Python copy replays it in tests/test_foresight.py).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { admit, classify, replay, validate, type Receipt } from "./foresight.ts";

const CASES = JSON.parse(readFileSync(new URL("./foresight-cases.json", import.meta.url), "utf8"));

for (const c of CASES.cases) {
  test(c.name, () => {
    if (c.receipt_of) {
      const r = validate(c.receipt_of, c.plan);
      assert.equal(r.ok, true, (r as any).reason);
      assert.equal((r as any).receipt.digest, c.expect_digest, "the same receipt digests the same in both copies");
      assert.equal((r as any).receipt.bound, c.expect_bound);
      return;
    }
    let got: any;
    if (c.validate) {
      let prev: Receipt | undefined;
      if (c.prev) {
        const first = validate(c.prev);
        assert.equal(first.ok, true, (first as any).reason);
        prev = (first as any).receipt;
      }
      got = validate(c.validate, undefined, prev);
    } else {
      const { plan, receipt } = replay(c.events);
      got = admit(plan, receipt, c.tool, c.args);
    }
    assert.equal(got.ok, c.expect, JSON.stringify(got));
    if (c.reason) assert.ok(String(got.reason ?? "").includes(c.reason), `${c.reason} not in ${got.reason}`);
  });
}

const TABLE: Array<[string, string]> = [
  ["git status", "read"],
  ["ls -la", "read"],
  ["gh pr view 12", "read"],
  ["gh api repos/o/r/pulls", "read"],
  ["git -C /r log -1", "read"],
  ["find . -name x -delete", "effect"],
  ["cat x > y", "effect"],
  ["git push origin HEAD:refs/heads/lane/x", "protected"],
  ["FOO=1 git -C /r push", "protected"],
  ["gh pr create --fill", "protected"],
  ["gh api repos/o/r/issues/1/comments -f body=x", "protected"],
  ["gh api -X PATCH repos/o/r/issues/comments/9 -f body=x", "protected"],
  ["kubectl apply -f x.yaml", "protected"],
  ["kubectl get pods", "effect"],
  ["rm -rf build/", "protected"],
  ["rm build/x.o", "effect"],
  ["curl -X POST https://x/y", "protected"],
  ["python3 -m pytest -q", "effect"],
  ["echo 'git push is how you ship'", "read"],
];
test("shell commands classify the same as the Python copy", () => {
  for (const [command, kind] of TABLE) assert.equal(classify("bash", { command }), kind, command);
});
