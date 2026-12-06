//! Solomon boundary door for `estate.dsh-web` (idp#8325, #8061): the DSH daemon listens on
//! loopback only; this door listens publicly and forwards a request only after the live gateway's
//! Solomon allows the caller's `mtg1_` grant. No Python, no dependencies.

pub mod door;
pub mod json;
pub mod net_bind;
pub mod proxy;
