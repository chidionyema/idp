"""A failed LEGION agent job names its launcher refusal code in the annotation (run 47634887297).

#9260 died `exit=2 launcher_refusals=1`, `provider said: no status`; the cause sat in a sealed
artifact. The code (a closed upper-case word) may be public, the text after it is the agent's.
"""

import pathlib
import re

WF = (
    pathlib.Path(__file__).resolve().parents[1]
    / ".github"
    / "workflows"
    / "agent-sandbox.yml"
)


def test_the_error_annotation_carries_the_refusal_codes_and_only_the_codes():
    text = WF.read_text()
    assert "launcher refusal: ${refusal_codes:-none}" in text
    m = re.search(r"refusal_codes=\$\(grep -oE '([^']+)'", text)
    assert m, "refusal_codes is not extracted"
    # the pattern admits the code token and nothing after it
    assert re.fullmatch(r"\^REFUSED: \[A-Z\]\[A-Z0-9_\]\*", m.group(1))
