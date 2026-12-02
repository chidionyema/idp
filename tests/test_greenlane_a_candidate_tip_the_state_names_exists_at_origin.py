"""idp#8936: push_candidate never leaves the tip the state names absent from origin.

2026-12-01, b6630: origin's queue/b6630 sat at effd503ca0ee, the re-formed batch's tip was
56e98c7b with the same tree, push_candidate skipped the push, and checks(56e98c7b) answered 422
on every tick. Each test drives the real GitHubBackend.push_candidate with a recording `git`.
"""

from greenlane.github import GitHubBackend

OLD = "e" * 40
TIP = "5" * 40
WANT = "refs/heads/queue/b6630"


class Recorder(GitHubBackend):
    def __init__(self, at):
        super().__init__("o/idp", ["test"])
        self.at = at
        self.calls = []

    def git(self, *args, check=True):
        self.calls.append(args)
        if args[0] == "ls-remote" and args[-1] == WANT:
            return f"{self.at}\t{WANT}\n" if self.at else ""
        if args[0] == "rev-parse":
            return "t" * 40  # every sha has the same tree
        return ""

    def pushes(self):
        return [c for c in self.calls if c[0] == "push"]


def test_a_different_sha_with_the_same_tree_is_replaced_not_skipped():
    b = Recorder(OLD)
    b.push_candidate("b6630", TIP)
    pushes = b.pushes()
    assert ("push", "-q", "origin", f":{WANT}") in pushes
    assert ("push", "-q", "-f", "origin", f"{TIP}:{WANT}") in pushes


def test_a_ref_already_at_the_tip_is_left_alone():
    b = Recorder(TIP)
    b.push_candidate("b6630", TIP)
    assert b.pushes() == []


def test_a_missing_ref_is_created():
    b = Recorder("")
    b.push_candidate("b6630", TIP)
    assert b.pushes()[0] == ("push", "-q", "-f", "origin", f"{TIP}:{WANT}")
