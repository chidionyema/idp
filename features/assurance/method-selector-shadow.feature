Feature: The method selector's shadow channel and its held-out benchmark
  As the estate's decision layer
  I want the adaptive method selector to recommend beside every diagnosis without ever
  being able to change what the diagnosis does
  So that the estate can measure the recommendation against the decision it really made,
  before anything is allowed to act on it

  SF-1 (the pure library) is bound in features/assurance/method-selector.feature. This file
  carries SF-2 (the read-only shadow channel) and SF-3 (the held-out benchmark). Nothing
  here is mocked: the shadow runs against the real selector, the real diagnosis binary and
  the real corpus.

  Scenario: The shadow records a recommendation beside the decision it did not change
    Given a diagnosis record with repository history and a reproducible check
    When the shadow records the recommendation
    Then the ledger holds one line
    And the entry names the recommended method
    And the entry records the decision that was actually taken

  Scenario: The shadow cannot change the diagnosis it observes
    Given a diagnosis case on disk
    When the diagnosis runs with the shadow enabled
    And the diagnosis runs with the shadow disabled
    Then both runs exit with the same status
    And both runs print the same result

  Scenario: The shadow never invents evidence
    Given a diagnosis record with no repository history
    When the shadow builds the selector request
    Then the request carries no repository history evidence

  Scenario: A shadow record is advisory and is never acted on
    Given a diagnosis record with repository history and a reproducible check
    When the shadow records the recommendation
    Then the entry is a recommendation only
    And the entry is not acted on

  Scenario: The shadow ledger is append only
    Given a diagnosis record with repository history and a reproducible check
    When the shadow records the recommendation twice
    Then the ledger holds two lines
    And the first line is unchanged

  Scenario: The shadow channel can be switched off
    Given a diagnosis case on disk
    When the diagnosis runs with the shadow switched off
    Then the ledger is empty

  Scenario: The adaptive arm beats the always-Bayesian baseline on the held-out split
    Given the held-out benchmark corpus
    When the evaluator runs
    Then the adaptive arm resolves more problems than the always-Bayesian arm
    And the adaptive arm breaks no hard constraint
    And the adaptive arm breaches no task budget

  Scenario: The adaptive arm ties the priority baseline, and the tie is reported as a tie
    Given the held-out benchmark corpus
    When the evaluator runs
    Then the priority baseline is reported as a tie with the adaptive arm
    And the adaptive arm names the same method as the priority baseline on every task

  Scenario: Abstention is scored as abstention, never as a resolution
    Given a task where no method is acceptable
    When an arm that names no method is scored
    Then the outcome is a correct abstention
    And the outcome is not a resolution
