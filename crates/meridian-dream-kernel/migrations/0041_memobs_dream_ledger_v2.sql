-- Zone B Isolated Ledger (/var/lib/genesis/genesis.db)
-- Remediates MEMOBS-001 (estate-graph #11) Dec 1-3 zero mission_envelopes / zero skill_promotions starvation

PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS dream_sessions (
    dream_id TEXT PRIMARY KEY,
    parent_dream_id TEXT,
    prev_continuity_dream_id TEXT,
    squad_slug TEXT NOT NULL,
    depth INTEGER NOT NULL CHECK(depth >= 0 AND depth <= 4),
    fencing_token INTEGER NOT NULL,
    escrow_ceiling_minor_gbp INTEGER NOT NULL CHECK(escrow_ceiling_minor_gbp >= 0),
    escrow_spent_minor_gbp INTEGER NOT NULL DEFAULT 0 CHECK(escrow_spent_minor_gbp <= escrow_ceiling_minor_gbp),
    continuity_morphism_hash TEXT NOT NULL,
    state_merkle_root TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('DREAMING', 'COACHED', 'QUANTUM_JUMPED', 'CONSOLIDATED', 'ROLLED_BACK')),
    created_at_ns INTEGER NOT NULL,
    updated_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_ledger_daily (
    ledger_date TEXT PRIMARY KEY,
    current_facts INTEGER NOT NULL DEFAULT 0,
    reflections INTEGER NOT NULL DEFAULT 0,
    mission_envelopes INTEGER NOT NULL DEFAULT 0,
    skill_promotions INTEGER NOT NULL DEFAULT 0,
    historical_journal_rows INTEGER NOT NULL DEFAULT 0,
    quantum_jumps INTEGER NOT NULL DEFAULT 0,
    founder_coaching_interventions INTEGER NOT NULL DEFAULT 0,
    echo_zero_llm_simulations INTEGER NOT NULL DEFAULT 0,
    ledger_merkle_root TEXT NOT NULL,
    updated_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_mission_envelopes (
    envelope_id TEXT PRIMARY KEY,
    source_dream_id TEXT NOT NULL,
    parent_commission_id TEXT NOT NULL,
    plane_target TEXT NOT NULL CHECK(plane_target IN ('PLANE2_CONCEPTION_VAULT', 'PLANE2_STAGING_TRAY', 'PLANE3_SUBORDINATE_M')),
    capability_attenuation_hash TEXT NOT NULL,
    escrow_budget_minor_gbp INTEGER NOT NULL CHECK(escrow_budget_minor_gbp >= 0),
    effect_class TEXT NOT NULL CHECK(effect_class IN ('CLASS_R', 'CLASS_I', 'CLASS_C', 'CLASS_P')),
    submit_branch TEXT NOT NULL,
    rationale_digest TEXT NOT NULL,
    created_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_skill_promotions (
    skill_id TEXT PRIMARY KEY,
    source_dream_id TEXT NOT NULL,
    failure_class_signature TEXT NOT NULL UNIQUE,
    structural_motif_hash TEXT NOT NULL,
    pass_zero_remediation_rule TEXT NOT NULL,
    welch_t_stat REAL NOT NULL,
    meta_principles_mask INTEGER NOT NULL CHECK(meta_principles_mask = 255),
    ed25519_certifier_sig TEXT NOT NULL,
    created_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dream_founder_coaching_receipts (
    receipt_id TEXT PRIMARY KEY,
    dream_id TEXT NOT NULL,
    depth INTEGER NOT NULL,
    founder_directive TEXT NOT NULL,
    pre_coach_belief_hash TEXT NOT NULL,
    post_coach_belief_hash TEXT NOT NULL,
    kl_shift REAL NOT NULL CHECK(kl_shift > 0.0),
    agent_visible_ack INTEGER NOT NULL CHECK(agent_visible_ack = 1),
    ed25519_founder_sig TEXT NOT NULL,
    injected_at_ns INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vip_briefing_callbacks (
    callback_id TEXT PRIMARY KEY,
    dream_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    vip_action TEXT NOT NULL CHECK(vip_action IN ('APPROVE', 'REJECT', 'SHADOW_TEST', 'RATE', 'COACH_IN_DREAM')),
    rating INTEGER CHECK(rating IS NULL OR (rating >= 1 AND rating <= 5)),
    telegram_msg_id INTEGER NOT NULL,
    callback_digest TEXT NOT NULL,
    processed_at_ns INTEGER NOT NULL
);
