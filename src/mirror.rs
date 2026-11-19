//! One live mirror: six blocks, overwritten in place, no polling.
use crate::fnv1a_u128;
use crate::hex_u128;

pub struct Projection {
    pub fence: u64,
    pub seq: u64,
    pub heads: Vec<(String, String)>,
    pub ready: Vec<(String, bool)>,
    pub ledger: Vec<(String, String)>,
    pub failures: Vec<String>,
}

impl Projection {
    pub fn merkle_root(&self) -> String {
        let mut acc = format!("{}:{}:", self.fence, self.seq);
        for (k, v) in &self.heads {
            acc.push_str(k);
            acc.push(0u8 as char);
            acc.push_str(v);
        }
        for (k, v) in &self.ledger {
            acc.push_str(k);
            acc.push_str(v);
        }
        hex_u128(fnv1a_u128(acc.as_bytes()))
    }

    pub fn render(&self) -> String {
        let mut s = String::new();
        s.push_str("# MERIDIAN_LIVE_GROUND_TRUTH

");
        s.push_str(&format!("## 1 fence
fencing_token={} seq={}

", self.fence, self.seq));
        s.push_str(&format!("## 2 merkle
merkle_root={}

", self.merkle_root()));
        s.push_str("## 3 heads
");
        for (k, v) in &self.heads {
            s.push_str(&format!("{}={}
", k, v));
        }
        s.push_str("
## 4 readiness
");
        for (k, v) in &self.ready {
            s.push_str(&format!("{}={}
", k, if *v { "ready" } else { "down" }));
        }
        s.push_str("
## 5 custody
");
        for (k, v) in &self.ledger {
            s.push_str(&format!("{}={}
", k, v));
        }
        s.push_str("
## 6 failures
");
        if self.failures.is_empty() {
            s.push_str("none
");
        } else {
            for f in &self.failures {
                s.push_str(&format!("- {}
", f));
            }
        }
        s
    }
}

impl Projection {
    pub fn write_into(&self, path: &str) -> std::io::Result<usize> {
        let body = self.render();
        std::fs::write(path, &body)?;
        Ok(body.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(fence: u64) -> Projection {
        Projection {
            fence,
            seq: 7,
            heads: vec![("idp".into(), "58c89947d".into())],
            ready: vec![("router".into(), true)],
            ledger: vec![("REQ-023".into(), "outstanding".into())],
            failures: vec![],
        }
    }
    #[test]
    fn falsifier_six_blocks_and_merkle_tracks_fence() {
        let a = p(1);
        let b = p(2);
        let text = a.render();
        for n in 1..=6 {
            assert!(text.contains(&format!("## {}", n)), "block {} missing", n);
        }
        assert_ne!(a.merkle_root(), b.merkle_root());
        assert_eq!(a.merkle_root(), p(1).merkle_root());
    }
    #[test]
    fn falsifier_mirror_is_one_overwritten_file() {
        let dir = std::env::temp_dir().join("gwgt-mirror-test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("MERIDIAN_LIVE_GROUND_TRUTH.md");
        let path = path.to_str().unwrap();
        let n1 = p(1).write_into(path).unwrap();
        let n2 = p(2).write_into(path).unwrap();
        let body = std::fs::read_to_string(path).unwrap();
        assert_eq!(body, p(2).render());
        assert_eq!(n2, body.len());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
        assert!(n1 > 0);
    }
}
