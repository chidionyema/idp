Feature: Deterministic BEAST/Otto Decision Routing & Stale Memory Quarantine

  Scenario: Class B surface is blocked from improvising hosting or citing a tombstoned asset
    Given a Class B advisory surface evaluating a hosting decision
    When it attempts to propose "127.0.0.1:4200" or improvise a new hosting vendor
    Then route_infrastructure_decision fails closed with FC_TOMBSTONED_ASSET_REFERENCE or FC_CLASS_B_INFRA_HIP_SHOOTING

  Scenario: Deterministic infrastructure decision without live BEAST receipt returns UNKNOWN — ROUTE TO BEAST
    Given a deterministic infrastructure placement question without a live BEAST receipt in context
    When route_infrastructure_decision evaluates the request
    Then it returns status "UNKNOWN_ROUTE_TO_BEAST" pointing to "platform/estate/bin/beast-dispatch"

  Scenario: Unresolvable infrastructure decision escalates to Otto msg:3327 with Lifeboat seal link
    Given an infrastructure decision that BEAST cannot resolve deterministically
    When route_infrastructure_decision evaluates the request
    Then it returns status "ESCALATED_TO_OTTO" with a schema-valid DECISION record for "msg:3327"

  Scenario: Active agent is blocked from reading stale historical memory or Gmail inbox scrapes
    Given an active agent session requesting context
    When it attempts to read "LONG_TERM_MEMORY_NARRATIVE" or "GMAIL_INBOX_SCRAPE"
    Then enforce_live_memory_boundary raises FC_STALE_MEMORY_ACCESS_DENIED

  Scenario: Pre-response gate succeeds only with canonical rules, verified Zone B telemetry, and active instruction
    Given canonical governance rules, a verified BEAST_RECEIPT, and an active bounded instruction
    When verify_pre_response_protocol runs before response emission
    Then it returns a verified PreResponseAuditReceipt
