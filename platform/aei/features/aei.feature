Feature: Agent Execution Intelligence evidence contract
  As the Estate Oracle
  I need observed, correlated and immutable execution evidence
  So that agent performance and optimisation claims can be verified

  Scenario: All executions carry the canonical identifiers
    Given a valid task event
    Then the event contains run, task, agent, harness, trace and revision identifiers

  Scenario: Telemetry cannot silently accept unclassified data
    Given an event with an unclassified attribute
    When the event is validated
    Then validation fails

  Scenario: Retries are idempotent but immutable
    Given a stored event
    When the same event is appended again
    Then the store records only one event
    And a conflicting event with the same id is rejected

  Scenario: A failed telemetry collector cannot stop an agent
    Given an unreachable collector
    When an agent emits an event
    Then execution returns without waiting for the collector

  Scenario: Missing metrics remain unknown
    Given a trace without cost observations
    When the trace is analysed
    Then cost is unknown rather than zero

  Scenario: The observability contract is required
    Given a component manifest without a visualisation
    When the manifest is validated
    Then onboarding fails

  Scenario: Run comparison requires verified outcomes
    Given two runs of the same task without verification
    When their performance is compared
    Then the comparison is not declared verified

  Scenario: Trace evidence survives restart
    Given a stored run
    When the store is reopened
    Then its events remain readable in append order
