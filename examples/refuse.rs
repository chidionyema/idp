use genesis_firewall_omega::{yield_gate::*, Ledger, Lifecycle, Obligation};

fn main() {
    let mut l = Ledger::new();
    l.accept(Obligation { id: "REQ-023".into(), parent: "mission".into(),
        state: Lifecycle::Outstanding, executor: "claude".into(),
        route: "cloud".into(), fence: 1, ctx: 9 });
    l.fulfill("REQ-023", "sha_local", "rcpt_local").unwrap();
    let pred = Predicate { main_sha: true, ci_run: true, live_probe: true, telegram_ack: true };
    let r = vec![Receipt { kind: ReceiptKind::MainMerge("sha_local".into()),
        issued_by: "claude".into(), sig: "QUAD-ED25519:x".into() }];
    match verified_yield(&l, "REQ-023", &pred, &r, "claude") {
        Ok(y) => { println!("ADMITTED yield={} executor=claude", y); std::process::exit(1) }
        Err(e) => println!("REFUSED {:?} http={} claim=yield-without-independent-receipt", e, e.http()),
    }
}
