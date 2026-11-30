Feature: Geometrical, Topological & Chronos Subsystem Coordination

  Scenario: Denning taint isolation blocks Ring 3 leakage into Rings 0-2
    Given a payload originating in Ring 3 Private Sovereign Sanctum
    When egress is attempted toward Ring 0, Ring 1, or Ring 2
    Then check_denning_flow raises FC_RING3_TAINT_LEAK

  Scenario: Zone A loopback 127.0.0.1:8799 is rejected by Zone B topology binding
    Given an endpoint binding "http://127.0.0.1:8799/"
    When check_zone_b_binding validates the endpoint
    Then it raises FC_ZONE_A_DARWIN_REGRESSION

  Scenario: Chronos pauses non-remediation work when main is RED on greenlane
    Given main is RED on greenlane
    When Chronos compiles a routine feature obligation
    Then compile_chronos_obligation raises ERR_YIELD_FIRST_MORATORIUM

  Scenario: Reserved constitutional edits emit schema-valid secret-free Telegram DECISION record
    Given a change touching Reserved Constitutional Power "#8834"
    When triage_effect evaluates the effect
    Then it returns ESCALATE_FOUNDER_SEAL with a genesis_outbox-compatible DECISION line targeting "platform/lifeboat/src/seal.js"

  Scenario: Outbox linter rejects loopback URLs and raw secret tokens
    Given a candidate Telegram notification containing "http://127.0.0.1:8799/"
    When make_vetted_outbox_record validates the message
    Then it raises ERR_OUTBOX_LOOPBACK_URL_UNREACHABLE_FROM_PHONE

  Scenario: Corrupt state transition fails SQLite SAVEPOINT groupoid check and fences stale workers
    Given a non-invertible state transition on genesis.db
    When verify_groupoid_invertibility executes
    Then it rolls back the SAVEPOINT and increments kernel_fence_state.authoritative_token

  Scenario: SovereignRoleRouter fails over across vendors and degrades Ring 3 to zero-LLM survival mode
    Given a Ring 3 gateway role pool with two models
    When both models return HTTP 429 or 503
    Then select_provider returns DETERMINISTIC_ZERO_LLM_SURVIVAL_MODE
