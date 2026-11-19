<!-- estate:historical current=.estate/bin/estate-protocol -->

# genesis-firewall-omega — historical, superseded

The estate yield gate is `~/.estate/bin/estate-protocol` (verify + falsifier:

    python3 ~/.estate/libexec/protocol-falsifier.py
    PROTOCOL FALSIFIER PASS 5/5

It refuses fake sha256, typed fake numbers, `declared` receipts, and prose with no
re-runnable command; it accepts only a reproducing command. That is the one yield
gate. This crate duplicated it and is retired.
See AGENTS.md section 6 (one of each layer).
