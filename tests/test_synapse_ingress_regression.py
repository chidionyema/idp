import sqlite3
import unittest


class SynapseIngressRegression(unittest.TestCase):
    def test_nullable_unique_is_not_idempotency(self):
        db = sqlite3.connect(":memory:")
        db.execute(
            "CREATE TABLE peer_obligations (corr_id TEXT NOT NULL, peer TEXT NOT NULL, kind TEXT NOT NULL, target_peer TEXT, target_output_digest TEXT, UNIQUE(corr_id,peer,kind,target_peer,target_output_digest))"
        )
        db.execute(
            "CREATE UNIQUE INDEX synapse_propose_identity ON peer_obligations(corr_id,peer) WHERE kind='PROPOSE'"
        )
        for _ in range(2):
            for peer in ("chatgpt", "gemini", "kimi"):
                db.execute(
                    "INSERT INTO peer_obligations VALUES (?,?,'PROPOSE',NULL,NULL) ON CONFLICT DO NOTHING",
                    ("correlation", peer),
                )
        self.assertEqual(
            db.execute("SELECT count(*) FROM peer_obligations").fetchone()[0], 3
        )


if __name__ == "__main__":
    unittest.main()
