//! Checks that the tear-pbt toolchain itself works in CI.
use tear_pbt::prelude::*;

#[tear_pbt::test(runs = 100)]
fn reverse_twice_is_identity(xs: Vec<u8>) {
    let mut ys = xs.clone();
    ys.reverse();
    ys.reverse();
    prop_assert_eq!(ys, xs);
}
