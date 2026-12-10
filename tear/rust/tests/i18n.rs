//! Property tests for `rw-i18n`: the ICU MessageFormat subset (`icu.rs`),
//! locale detection (`detect.rs`) and table lookup/fallback (`table.rs`, `lib.rs`).
//!
//! The expectations come from what scratch-gui formats with: react-intl, i.e.
//! `intl-messageformat` on top of ICU (V8's `Intl.PluralRules` and
//! `Intl.NumberFormat`) and CLDR 49. `PLURAL_CATEGORIES` and `GROUPING` were
//! generated from those, not from `rw-i18n`'s source, so a disagreement is a
//! divergence from TurboWarp, not a changed expectation.

// `cx.collect` needs `&mut cx` even when a body never calls `target`, so some
// closures take `mut cx` without writing to it; keep the familiar signature.
#![allow(unused_mut)]

use std::sync::Mutex;

use rw_i18n::Locale;
use tear_pbt::prelude::*;

/// Every locale scratch-l10n ships, in the crate's language-menu order.
const LOCALES: &[&str] = &[
    "ab", "af", "ar", "am", "an", "ast", "az", "id", "bn", "be", "bg", "ca", "cs", "cy", "da",
    "de", "et", "el", "en", "es", "es-419", "eo", "eu", "fa", "fil", "fr", "fy", "ga", "gd", "gl",
    "ko", "ha", "hy", "he", "hi", "hr", "xh", "zu", "is", "it", "ka", "kk", "qu", "sw", "ht", "ku",
    "ckb", "lv", "lt", "hu", "mi", "mn", "nl", "ja", "ja-Hira", "nb", "nn", "oc", "or", "uz", "th",
    "km", "pl", "pt", "pt-br", "rap", "ro", "ru", "nso", "tn", "sk", "sl", "sr", "fi", "sv", "vi",
    "tr", "uk", "zh-cn", "zh-tw",
];

/// `Intl.PluralRules(locale).select(n)` for every n in `PLURAL_COUNTS`,
/// run-length encoded as `<category><count>` tokens (`x3 o1 x9` is three
/// `other`, one `one`, nine `other`). Categories: `z`ero, `o`ne,
/// `t`wo, `f`ew, `m`any, `x` for `other`.
const PLURAL_CATEGORIES: &[(&str, &str)] = &[
    ("ab", "x1 o1 x203"),
    ("af", "x1 o1 x203"),
    ("ar", "z1 o1 t1 f8 m89 x3 f8 m89 x1 m1 x3"),
    ("am", "o2 x203"),
    ("an", "x1 o1 x203"),
    ("ast", "x1 o1 x203"),
    ("az", "x1 o1 x203"),
    ("id", "x205"),
    ("bn", "o2 x203"),
    ("be", "m1 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m8 o1 m1"),
    ("bg", "x1 o1 x203"),
    ("ca", "x1 o1 x202 m1"),
    ("cs", "x1 o1 f3 x200"),
    ("cy", "z1 o1 t1 f1 x2 m1 x198"),
    ("da", "x1 o1 x203"),
    ("de", "x1 o1 x203"),
    ("et", "x1 o1 x203"),
    ("el", "x1 o1 x203"),
    ("en", "x1 o1 x203"),
    ("es", "x1 o1 x202 m1"),
    ("es-419", "x1 o1 x202 m1"),
    ("eo", "x1 o1 x203"),
    ("eu", "x1 o1 x203"),
    ("fa", "o2 x203"),
    ("fil", "o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o4 x1 o1 x1 o2 x1 o1 x1 o3"),
    ("fr", "o2 x202 m1"),
    ("fy", "x1 o1 x203"),
    ("ga", "x1 o1 t1 f4 m4 x194"),
    ("gd", "x1 o1 t1 f8 o1 t1 f7 x185"),
    ("gl", "x1 o1 x202 m1"),
    ("ko", "x205"),
    ("ha", "x1 o1 x203"),
    ("hy", "o2 x203"),
    ("he", "x1 o1 t1 x202"),
    ("hi", "o2 x203"),
    ("hr", "x1 o1 f3 x16 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x16 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x8 o1 x1"),
    ("xh", "x1 o1 x203"),
    ("zu", "o2 x203"),
    ("is", "x1 o1 x19 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x19 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x9 o1 x11 o1 x1"),
    ("it", "x1 o1 x202 m1"),
    ("ka", "x1 o1 x203"),
    ("kk", "x1 o1 x203"),
    ("qu", "x1 o1 x203"),
    ("sw", "x1 o1 x203"),
    ("ht", "x1 o1 x203"),
    ("ku", "x1 o1 x203"),
    ("ckb", "x1 o1 x203"),
    ("lv", "z1 o1 x8 z11 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z11 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 o1 x8 z1 x1 z1 o1 z1"),
    ("lt", "x1 o1 f8 x11 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x11 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 o1 f8 x1 f1 x1 o1 x1"),
    ("hu", "x1 o1 x203"),
    ("mi", "x1 o1 x203"),
    ("mn", "x1 o1 x203"),
    ("nl", "x1 o1 x203"),
    ("ja", "x205"),
    ("ja-Hira", "x205"),
    ("nb", "x1 o1 x203"),
    ("nn", "x1 o1 x203"),
    ("oc", "x1 o1 x203"),
    ("or", "x1 o1 x203"),
    ("uz", "x1 o1 x203"),
    ("th", "x205"),
    ("km", "x205"),
    ("pl", "m1 o1 f3 m17 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m17 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m7 f3 m10"),
    ("pt", "o2 x202 m1"),
    ("pt-br", "o2 x202 m1"),
    ("rap", "x1 o1 x203"),
    ("ro", "f1 o1 f18 x81 f19 x83 f1 x1"),
    ("ru", "m1 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m8 o1 m1"),
    ("nso", "o2 x203"),
    ("tn", "x1 o1 x203"),
    ("sk", "x1 o1 f3 x200"),
    ("sl", "x1 o1 t1 f2 x96 o1 t1 f2 x98 o1 x1"),
    ("sr", "x1 o1 f3 x16 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x16 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x6 o1 f3 x8 o1 x1"),
    ("fi", "x1 o1 x203"),
    ("sv", "x1 o1 x203"),
    ("vi", "o2 x203"),
    ("tr", "x1 o1 x203"),
    ("uk", "m1 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m16 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m6 o1 f3 m8 o1 m1"),
    ("zh-cn", "x205"),
    ("zh-tw", "x205"),
];

/// `Intl.NumberFormat(locale).format(n)` for n = 1000, 10000, 12345, 100000
/// and 1000000: CLDR 49 `cldr-numbers-full` grouping separator,
/// `minimumGroupingDigits` and default numbering system, as V8 applies them.
const GROUPING: &[(&str, [&str; 5])] = &[
    ("ab", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("af", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("ar", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("am", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("an", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ast", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("az", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("id", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("bn", ["১,০০০", "১০,০০০", "১২,৩৪৫", "১,০০,০০০", "১০,০০,০০০"]),
    ("be", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("bg", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("ca", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("cs", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("cy", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("da", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("de", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("et", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("el", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("en", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("es", ["1000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("es-419", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("eo", ["1\u{202f}000", "10\u{202f}000", "12\u{202f}345", "100\u{202f}000", "1\u{202f}000\u{202f}000"]),
    ("eu", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("fa", ["۱\u{66c}۰۰۰", "۱۰\u{66c}۰۰۰", "۱۲\u{66c}۳۴۵", "۱۰۰\u{66c}۰۰۰", "۱\u{66c}۰۰۰\u{66c}۰۰۰"]),
    ("fil", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("fr", ["1\u{202f}000", "10\u{202f}000", "12\u{202f}345", "100\u{202f}000", "1\u{202f}000\u{202f}000"]),
    ("fy", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("ga", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("gd", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("gl", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("ko", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ha", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("hy", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("he", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("hi", ["1,000", "10,000", "12,345", "1,00,000", "10,00,000"]),
    ("hr", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("xh", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("zu", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("is", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("it", ["1000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("ka", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("kk", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("qu", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("sw", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ht", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ku", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("ckb", ["١\u{66c}٠٠٠", "١٠\u{66c}٠٠٠", "١٢\u{66c}٣٤٥", "١٠٠\u{66c}٠٠٠", "١\u{66c}٠٠٠\u{66c}٠٠٠"]),
    ("lv", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("lt", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("hu", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("mi", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("mn", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("nl", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("ja", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ja-Hira", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("nb", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("nn", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("oc", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("or", ["1,000", "10,000", "12,345", "1,00,000", "10,00,000"]),
    ("uz", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("th", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("km", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("pl", ["1000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("pt", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("pt-br", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("rap", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("ro", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("ru", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("nso", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("tn", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("sk", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("sl", ["1000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("sr", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("fi", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("sv", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("vi", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("tr", ["1.000", "10.000", "12.345", "100.000", "1.000.000"]),
    ("uk", ["1\u{a0}000", "10\u{a0}000", "12\u{a0}345", "100\u{a0}000", "1\u{a0}000\u{a0}000"]),
    ("zh-cn", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
    ("zh-tw", ["1,000", "10,000", "12,345", "100,000", "1,000,000"]),
];

/// The counts `PLURAL_CATEGORIES` encodes, in order: 0..=200 plus 999, 1000,
/// 1001 and 1000000, the boundaries of every CLDR rule the locales use.
const PLURAL_COUNTS: [f64; 205] = [
    0.0, 1.0, 2.0, 3.0, 4.0, 5.0, 6.0, 7.0, 8.0, 9.0, 10.0, 11.0, 12.0, 13.0, 14.0, 15.0,
    16.0, 17.0, 18.0, 19.0, 20.0, 21.0, 22.0, 23.0, 24.0, 25.0, 26.0, 27.0, 28.0, 29.0, 30.0,
    31.0, 32.0, 33.0, 34.0, 35.0, 36.0, 37.0, 38.0, 39.0, 40.0, 41.0, 42.0, 43.0, 44.0, 45.0,
    46.0, 47.0, 48.0, 49.0, 50.0, 51.0, 52.0, 53.0, 54.0, 55.0, 56.0, 57.0, 58.0, 59.0, 60.0,
    61.0, 62.0, 63.0, 64.0, 65.0, 66.0, 67.0, 68.0, 69.0, 70.0, 71.0, 72.0, 73.0, 74.0, 75.0,
    76.0, 77.0, 78.0, 79.0, 80.0, 81.0, 82.0, 83.0, 84.0, 85.0, 86.0, 87.0, 88.0, 89.0, 90.0,
    91.0, 92.0, 93.0, 94.0, 95.0, 96.0, 97.0, 98.0, 99.0, 100.0, 101.0, 102.0, 103.0, 104.0,
    105.0, 106.0, 107.0, 108.0, 109.0, 110.0, 111.0, 112.0, 113.0, 114.0, 115.0, 116.0, 117.0,
    118.0, 119.0, 120.0, 121.0, 122.0, 123.0, 124.0, 125.0, 126.0, 127.0, 128.0, 129.0, 130.0,
    131.0, 132.0, 133.0, 134.0, 135.0, 136.0, 137.0, 138.0, 139.0, 140.0, 141.0, 142.0, 143.0,
    144.0, 145.0, 146.0, 147.0, 148.0, 149.0, 150.0, 151.0, 152.0, 153.0, 154.0, 155.0, 156.0,
    157.0, 158.0, 159.0, 160.0, 161.0, 162.0, 163.0, 164.0, 165.0, 166.0, 167.0, 168.0, 169.0,
    170.0, 171.0, 172.0, 173.0, 174.0, 175.0, 176.0, 177.0, 178.0, 179.0, 180.0, 181.0, 182.0,
    183.0, 184.0, 185.0, 186.0, 187.0, 188.0, 189.0, 190.0, 191.0, 192.0, 193.0, 194.0, 195.0,
    196.0, 197.0, 198.0, 199.0, 200.0, 999.0, 1000.0, 1001.0, 1_000_000.0,
];
const GROUPING_COUNTS: [f64; 5] = [1000.0, 10000.0, 12345.0, 100000.0, 1_000_000.0];

/// Decodes one `PLURAL_CATEGORIES` row into a category per `PLURAL_COUNTS` entry.
fn decode_plural_row(locale: &str) -> Vec<&'static str> {
    let encoded = PLURAL_CATEGORIES
        .iter()
        .find(|(code, _)| *code == locale)
        .unwrap_or_else(|| panic!("no expectation row for {locale}"))
        .1;
    let mut out = Vec::with_capacity(PLURAL_COUNTS.len());
    for token in encoded.split(' ') {
        let (category, len) = token.split_at(1);
        let len: usize =
            len.parse().unwrap_or_else(|_| panic!("bad token {token:?} for {locale}"));
        let category = match category {
            "z" => "zero",
            "o" => "one",
            "t" => "two",
            "f" => "few",
            "m" => "many",
            "x" => "other",
            other => panic!("bad category {other:?} for {locale}"),
        };
        out.extend(std::iter::repeat_n(category, len));
    }
    assert_eq!(out.len(), PLURAL_COUNTS.len(), "row for {locale} has the wrong length");
    out
}

fn expected_plural(locale: &str, count: f64) -> &'static str {
    let index = PLURAL_COUNTS
        .iter()
        .position(|n| *n == count)
        .unwrap_or_else(|| panic!("no expectation column for {count}"));
    decode_plural_row(locale)[index]
}

fn expected_grouping(locale: &str, count: f64) -> &'static str {
    let row = GROUPING
        .iter()
        .find(|(code, _)| *code == locale)
        .unwrap_or_else(|| panic!("no grouping row for {locale}"))
        .1;
    let index = GROUPING_COUNTS
        .iter()
        .position(|n| *n == count)
        .unwrap_or_else(|| panic!("no grouping column for {count}"));
    row[index]
}

/// The CLDR plural category the crate picks for `count` in `locale`.
fn plural_category(locale: &str, count: f64) -> &'static str {
    let branch = rw_i18n::format_for_test(
        "{count, plural, zero {Z} one {O} two {T} few {F} many {M} other {X}}",
        &[("count", &format!("{count:.0}"))],
        locale,
    );
    match branch.as_str() {
        "Z" => "zero",
        "O" => "one",
        "T" => "two",
        "F" => "few",
        "M" => "many",
        "X" => "other",
        other => panic!("plural branch {other:?} for {locale} {count}"),
    }
}

/// Renders `{count, plural, other {#}}`: the `#` a plural branch substitutes.
fn grouped_number(locale: &str, count: f64) -> String {
    rw_i18n::format_for_test(
        "{count, plural, other {#}}",
        &[("count", &format!("{count:.0}"))],
        locale,
    )
}

// ---------------------------------------------------------------------------
// 1. Formatting arbitrary input never panics.

/// Plain text with no ICU meaning: letters, digits, spaces and punctuation that
/// is neither `{`, `}`, `'` nor `#`.
fn plain_text() -> Gen<String> {
    r#gen::string_of(
        r#gen::one_of(vec![
            r#gen::char_range('a'..='z'),
            r#gen::char_range('A'..='Z'),
            r#gen::char_range('0'..='9'),
            r#gen::constant_from(vec![' ', '.', ',', '!', '-', 'é', '日', '\u{1f600}']),
        ]),
        0..=40,
    )
}

/// Plain text where apostrophes are common: a lone quote before a letter,
/// before a space, at the end, and doubled.
fn text_with_apostrophes() -> Gen<String> {
    r#gen::string_of(
        r#gen::one_of(vec![
            r#gen::char_range('a'..='z'),
            r#gen::constant(' '),
            r#gen::frequency(vec![
                (4, r#gen::constant('\'')),
                (1, r#gen::constant_from(vec!['a', ' ', '\''])),
            ]),
        ]),
        0..=24,
    )
}

/// An ICU argument name: a letter or `_` followed by letters, digits or `_`.
fn argument_name() -> Gen<String> {
    r#gen::tuple((
        r#gen::string_of(
            r#gen::one_of(vec![
                r#gen::char_range('a'..='z'),
                r#gen::char_range('A'..='Z'),
                r#gen::constant('_'),
            ]),
            1..=3,
        ),
        r#gen::string_of(
            r#gen::one_of(vec![
                r#gen::char_range('a'..='z'),
                r#gen::char_range('0'..='9'),
                r#gen::constant('_'),
            ]),
            0..=6,
        ),
    ))
    .map(|(head, tail)| head + &tail)
}

/// A message built from the pieces ICU gives meaning to, the byte offsets its
/// parser does arithmetic on (`{`, `}`, `'`, `#`, `,`) and multi-byte text.
fn message_generator() -> Gen<String> {
    r#gen::vec(
        r#gen::one_of(vec![
            r#gen::constant_from(vec![
                "{".to_owned(),
                "}".to_owned(),
                "'".to_owned(),
                "#".to_owned(),
                ",".to_owned(),
                "{name}".to_owned(),
                "{name, plural, one {# a} other {# b}}".to_owned(),
                "{name, select, a {x} other {y}}".to_owned(),
                "{name, selectordinal, one {a} other {b}}".to_owned(),
                "{name, number}".to_owned(),
                "offset:1".to_owned(),
                "other {".to_owned(),
                "=0 {".to_owned(),
                " ".to_owned(),
                "é".to_owned(),
                "\u{1f600}".to_owned(),
                "a".to_owned(),
            ]),
            r#gen::string_of(r#gen::char_from(Charset::Ascii), 0..=8),
        ]),
        0..=6,
    )
    .map(|parts: Vec<String>| parts.concat())
}

#[test]
fn formatting_arbitrary_messages_never_panics() {
    property(message_generator(), |mut cx, message: String| {
        cx.collect(if message.is_empty() { "empty" } else { "non-empty" });
        for locale in LOCALES {
            // Reaching the end of the loop is the property. Formatting twice also
            // pins that the formatter is a pure function of (message, args,
            // locale): if it kept state from the first parse, the two differ.
            for args in [&[("name", "x"), ("count", "3")][..], &[][..]] {
                let out = rw_i18n::format_for_test(&message, args, locale);
                let again = rw_i18n::format_for_test(&message, args, locale);
                prop_assert_eq!(out, again, "formatting {message:?} twice differed in {locale}");
            }
        }
    })
    .example("{".to_owned())
    .example("}".to_owned())
    .example("'".to_owned())
    .example("{name, plural, one {# a} other {# b}}".to_owned())
    .example("{name, select, a {x} other {y}}".to_owned())
    .failure_dir("none")
    .check();
}

// ---------------------------------------------------------------------------
// 2. A message with no placeholders formats to itself.

#[test]
fn placeholder_free_messages_are_identity() {
    property(plain_text(), |mut cx, text: String| {
        cx.collect(if text.is_empty() { "empty" } else { "non-empty" });
        let out = rw_i18n::format_for_test(&text, &[], "en");
        prop_assert_eq!(out, text, "plain text changed");
    })
    .failure_dir("none")
    .check();
}

fn strip_quotes(text: &str) -> String {
    text.chars().filter(|c| *c != '\'').collect()
}

#[test]
fn apostrophes_never_duplicate_text() {
    property(text_with_apostrophes(), |mut cx, text: String| {
        cx.collect(if text.contains("''") {
            "doubled"
        } else if text.contains('\'') {
            "single"
        } else {
            "none"
        });
        let out = rw_i18n::format_for_test(&text, &[], "en");
        // ICU's only rewrite over this alphabet is `''` -> `'`: the apostrophes
        // may shorten, but the letters must not change, move or disappear, and a
        // pair must never become two.
        prop_assert_eq!(strip_quotes(&out), strip_quotes(&text), "text around apostrophes");
        prop_assert!(
            out.matches('\'').count() <= text.matches('\'').count(),
            "apostrophes multiplied in {text:?} -> {out:?}"
        );
    })
    .failure_dir("none")
    .check();
}

// ---------------------------------------------------------------------------
// 3. `{name}` substitution inserts the value exactly once per occurrence.

#[test]
fn simple_substitution_is_exact() {
    property(argument_name(), |mut cx, name: String| {
        cx.collect(if name.len() == 1 { "one char" } else { "longer" });
        let expected = format!("before {name} middle {name} after");
        // Rendered against a template that contains the name twice.
        let out = rw_i18n::format_for_test(&expected, &[("name", &name)], "en");
        prop_assert_eq!(out, expected, "substituting {name:?}");
    })
    .failure_dir("none")
    .check();
}

#[test]
fn substitution_count_is_preserved() {
    // A tuple of generators is itself a PropInput, so it draws both at once.
    property(
        (argument_name(), argument_name()),
        |mut cx, (name, value): (String, String)| {
            cx.collect(if name == value { "same" } else { "different" });
            let message: String = format!("{{{name}}}").repeat(3);
            let out = rw_i18n::format_for_test(&message, &[(&name, &value)], "en");
            prop_assert_eq!(out, value.repeat(3), "3 copies of {name:?} -> {value:?}");
        },
    )
    .failure_dir("none")
    .check();
}

#[test]
fn missing_arguments_stay_visible() {
    property(argument_name(), |mut cx, name: String| {
        cx.collect(if name.len() == 1 { "one char" } else { "longer" });
        // No argument is passed, so there is nothing to substitute. rw-i18n
        // deliberately keeps `{name}` on screen instead of dropping it
        // (documented on `push_placeholder`).
        let expected = format!("[{name}]");
        let out = rw_i18n::format_for_test(&expected, &[], "en");
        prop_assert_eq!(out, expected, "an unbound argument must stay visible");
    })
    .failure_dir("none")
    .check();
}

// ---------------------------------------------------------------------------
// 4. plural / select pick the branch CLDR and react-intl pick.

#[tear_pbt::test(runs = 600)]
fn plural_branch_matches_cldr(locale_index: usize, count_index: usize) {
    let locale = LOCALES[locale_index % LOCALES.len()];
    let count = PLURAL_COUNTS[count_index % PLURAL_COUNTS.len()];
    let out = plural_category(locale, count);
    prop_assert_eq!(out, expected_plural(locale, count), "locale {locale}, count {count}");
}

#[tear_pbt::test(runs = 400)]
fn plural_number_matches_intl_number_format(locale_index: usize, count_index: usize) {
    let locale = LOCALES[locale_index % LOCALES.len()];
    let count = GROUPING_COUNTS[count_index % GROUPING_COUNTS.len()];
    let out = grouped_number(locale, count);
    prop_assert_eq!(
        out.as_str(),
        expected_grouping(locale, count),
        "locale {locale}, count {count}"
    );
}

/// Locales whose `Intl.NumberFormat` renders Latin digits; the others (`bn`,
/// `fa`, `ckb`) use their own numbering system, so their `#` is not ASCII.
const LATIN_DIGIT_LOCALES: &[&str] = &[
    "ab", "af", "ar", "am", "an", "ast", "az", "id", "be", "bg", "ca", "cs", "cy", "da", "de",
    "et", "el", "en", "es", "es-419", "eo", "eu", "fil", "fr", "fy", "ga", "gd", "gl", "ko", "ha",
    "hy", "he", "hi", "hr", "xh", "zu", "is", "it", "ka", "kk", "qu", "sw", "ht", "ku", "lv", "lt",
    "hu", "mi", "mn", "nl", "ja", "ja-Hira", "nb", "nn", "oc", "or", "uz", "th", "km", "pl", "pt",
    "pt-br", "rap", "ro", "ru", "nso", "tn", "sk", "sl", "sr", "fi", "sv", "vi", "tr", "uk",
    "zh-cn", "zh-tw",
];

/// How many of `out`'s characters are a digit of `locale`'s numbering system.
fn non_ascii_digits(out: &str, locale: &str) -> usize {
    let digits: &[char] = match locale {
        "bn" => &['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'],
        "fa" => &['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'],
        "ckb" => &['٠', '١', '٢', '٣', '٤', '٥', '٦', '٧', '٨', '٩'],
        _ => return 0,
    };
    out.chars().filter(|c| digits.contains(c)).count()
}

#[tear_pbt::test(runs = 400)]
fn grouped_number_keeps_the_digits(locale_index: usize, count: f64) {
    let locale = LOCALES[locale_index % LOCALES.len()];
    // An unconstrained count, so separators, minima and Indian grouping all see
    // numbers on both sides of their boundaries.
    let count = count.abs().trunc() % 1_000_001.0;
    let raw = format!("{count:.0}");
    let out = grouped_number(locale, count);
    // Facts true for every locale and count, whatever the separator and digits
    // are: no digit was lost or merged, and only separators were added.
    prop_assert_eq!(
        out.chars().filter(char::is_ascii_digit).count() + non_ascii_digits(&out, locale),
        raw.len(),
        "digit count of {count} changed in {out:?}"
    );
    prop_assert!(out.chars().count() >= raw.len(), "{out:?} is shorter than {raw}");
    if LATIN_DIGIT_LOCALES.contains(&locale) {
        let digits: String = out.chars().filter(char::is_ascii_digit).collect();
        prop_assert_eq!(digits, raw, "digits of {count} changed in {out:?}");
    }
}

#[tear_pbt::test(runs = 200)]
fn select_branch_matches_key(key: u8) {
    let keys = ["sprite", "stage", "sound"];
    let key = keys[usize::from(key) % keys.len()];
    let message = "{kind, select, sprite {S} stage {T} sound {U} other {O}}";
    let out = rw_i18n::format_for_test(message, &[("kind", key)], "en");
    let expected = match key {
        "sprite" => "S",
        "stage" => "T",
        "sound" => "U",
        _ => "O",
    };
    prop_assert_eq!(out.as_str(), expected, "select key {key}");
}

#[tear_pbt::test(runs = 200)]
fn plural_exact_cases_win(locale_index: usize, count: u8) {
    let locale = LOCALES[locale_index % LOCALES.len()];
    let count = i64::from(count % 6);
    // The `=N` branch must win over the category branch (CLDR `few` for `ru` 2,
    // `many` for `pl` 5, ...), whatever the locale's category is.
    let message = "{n, plural, =0 {zero} =1 {one} =2 {two} other {many}}";
    let out = rw_i18n::format_for_test(message, &[("n", &count.to_string())], locale);
    let expected = match count {
        0 => "zero",
        1 => "one",
        2 => "two",
        _ => "many",
    };
    prop_assert_eq!(out.as_str(), expected, "locale {locale}, count {count}");
}

// ---------------------------------------------------------------------------
// 5. Locale detection maps arbitrary tags to a supported locale or nothing.

#[tear_pbt::test(runs = 300)]
fn from_code_is_deterministic_and_case_insensitive(tag: String) {
    let first = Locale::from_code(&tag);
    prop_assert_eq!(first, Locale::from_code(&tag), "from_code({tag:?}) is not deterministic");
    prop_assert_eq!(
        first,
        Locale::from_code(&tag.to_ascii_lowercase()),
        "from_code({tag:?}) differs from its lowercase form"
    );
}

#[tear_pbt::test(runs = 200)]
fn underscore_and_dash_agree(head: String, tail: String) {
    // `from_code` folds `_` to `-` before matching, so the two spellings of the
    // same tag must never disagree.
    let tag = format!("{head}-{tail}");
    prop_assert_eq!(
        Locale::from_code(&tag),
        Locale::from_code(&tag.replace('-', "_")),
        "underscore variant of {tag:?}"
    );
}

#[tear_pbt::test(runs = 300)]
fn resolved_locales_are_supported(tag: String) {
    if let Some(locale) = Locale::from_code(&tag) {
        // A supported tag round-trips through its own code and is listed.
        prop_assert_eq!(
            Locale::from_code(locale.code()),
            Some(locale),
            "{} does not round-trip",
            locale.code()
        );
        prop_assert!(
            rw_i18n::available_locales().contains(&locale),
            "{} is not in available_locales()",
            locale.code()
        );
    }
}

#[tear_pbt::test(runs = 300)]
fn detection_accepts_every_supported_code_in_any_case(tag: String) {
    // `detect-locale.js` lowercases the browser tag before looking it up, so a
    // supported code must resolve in any ASCII case.
    let Some(exact) = Locale::from_code(&tag) else { return };
    for candidate in [exact.code().to_owned(), exact.code().to_ascii_uppercase()] {
        prop_assert_eq!(
            rw_i18n::match_for_test(&candidate),
            Some(exact),
            "match_browser_locale({candidate:?})"
        );
    }
}

#[tear_pbt::test(runs = 300)]
fn detected_locale_is_none_or_supported(tag: String) {
    // `match_browser_locale` is where `detect_locale()` ends up: it may return
    // nothing, but never an unsupported locale.
    if let Some(locale) = rw_i18n::match_for_test(&tag) {
        prop_assert!(
            rw_i18n::available_locales().contains(&locale),
            "match_browser_locale({tag:?}) returned unlisted {}",
            locale.code()
        );
    }
}

/// The regional locales (those whose scratch-l10n code contains a `-`).
fn regional_locale() -> Gen<&'static str> {
    r#gen::constant_from(LOCALES.iter().copied().filter(|code| code.contains('-')).collect::<Vec<_>>())
}

#[test]
fn region_beats_base_language() {
    // A supported regional code resolves to itself, not to its base language:
    // `detect-locale.js` checks the full tag before `split('-')[0]`, and
    // `rw_i18n` inserts the regional parent (`zh-tw` -> `zh-cn`) only as a
    // translation fallback.
    property(regional_locale(), |mut cx, code: &str| {
        cx.collect(code);
        let locale = Locale::from_code(code).expect("a listed code resolves");
        prop_assert_eq!(
            rw_i18n::match_for_test(code),
            Some(locale),
            "{code} must win over its base language"
        );
        prop_assert_eq!(rw_i18n::match_for_test(&code.to_ascii_uppercase()), Some(locale));
    })
    .failure_dir("none")
    .check();
}

// ---------------------------------------------------------------------------
// 6. Pinned counterexamples for the divergences the properties found.

#[test]
fn plural_categories_match_intl_for_every_locale() {
    let mut failures = Vec::new();
    for (locale, _) in PLURAL_CATEGORIES {
        for count in PLURAL_COUNTS {
            let got = plural_category(locale, count);
            let want = expected_plural(locale, count);
            if got != want {
                failures.push(format!("{locale} {count}: got {got}, want {want}"));
            }
        }
    }
    assert!(failures.is_empty(), "plural categories diverged from ICU:\n{}", failures.join("\n"));
}

#[test]
fn number_grouping_matches_intl_for_every_locale() {
    let mut failures = Vec::new();
    for (locale, _) in GROUPING {
        for count in GROUPING_COUNTS {
            let got = grouped_number(locale, count);
            let want = expected_grouping(locale, count);
            if got != want {
                failures.push(format!("{locale} {count}: got {got:?}, want {want:?}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "`#` grouping diverged from Intl.NumberFormat:\n{}",
        failures.join("\n")
    );
}

#[test]
fn minimal_plural_counterexamples_stay_fixed() {
    // `he` used to answer `many` for multiples of ten above ten; CLDR has only
    // one/two/other and ICU agrees.
    assert_eq!(plural_category("he", 20.0), "other", "he 20 must be other");
    assert_eq!(plural_category("he", 10.0), "other", "he 10 must be other");
    assert_eq!(plural_category("he", 2.0), "two");
    assert_eq!(plural_category("he", 1.0), "one");
    // `vi`/`hy`/`zu`/`nso` used to fall through to the English one/other rule.
    for locale in ["vi", "hy", "zu", "nso"] {
        assert_eq!(plural_category(locale, 0.0), "one", "{locale} 0 must be one");
        assert_eq!(plural_category(locale, 1.0), "one", "{locale} 1 must be one");
        assert_eq!(plural_category(locale, 2.0), "other", "{locale} 2 must be other");
    }
    // `fr`/`pt` gain the CLDR `many` at every million, while 0 stays `one`.
    for locale in ["fr", "pt", "pt-br"] {
        assert_eq!(plural_category(locale, 1_000_000.0), "many", "{locale} 1000000 is many");
        assert_eq!(plural_category(locale, 0.0), "one", "{locale} 0 is one");
    }
    // `ca`/`es`/`gl`/`it` gain it too, but 0 stays `other`.
    for locale in ["ca", "es", "es-419", "gl", "it"] {
        assert_eq!(plural_category(locale, 1_000_000.0), "many", "{locale} 1000000 is many");
        assert_eq!(plural_category(locale, 0.0), "other", "{locale} 0 is other");
    }
}

#[test]
fn minimal_grouping_counterexamples_stay_fixed() {
    // `minimumGroupingDigits = 2`: 1000 is not grouped, 10000 is.
    for locale in ["it", "hu", "sl", "pl"] {
        assert_eq!(grouped_number(locale, 1000.0), "1000", "{locale} 1000");
        assert_eq!(
            grouped_number(locale, 10000.0),
            expected_grouping(locale, 10000.0),
            "{locale} 10000"
        );
    }
    // The Portuguese separator is the Latin period, not a no-break space.
    assert_eq!(grouped_number("pt", 1000.0), "1.000");
    assert_eq!(grouped_number("pt", 10000.0), "10.000");
    // `gl` groups with a no-break space, not a period.
    assert_eq!(grouped_number("gl", 1000.0), "1\u{a0}000");
    // Indian 3-2-2 grouping.
    assert_eq!(grouped_number("hi", 100000.0), "1,00,000");
    assert_eq!(grouped_number("hi", 1_000_000.0), "10,00,000");
    assert_eq!(grouped_number("or", 100000.0), "1,00,000");
    // Locales that group with a comma or a period and no minimum.
    assert_eq!(grouped_number("en", 1000.0), "1,000");
    assert_eq!(grouped_number("de", 1000.0), "1.000");
    assert_eq!(grouped_number("fr", 1000.0), "1\u{202f}000");
}

#[test]
fn block_count_label_matches_turbowarp_for_large_projects() {
    // `addons/block-count/blockcount.js:35` calls
    // `msg("blocks", {num: getBlockCount().blockCount})`, so the menu-bar label
    // is the baked ICU plural for the project's block count
    // (`addons-l10n/it.json`). An Italian project with 1000 blocks reads
    // "1000 blocchi" because CLDR's `minimumGroupingDigits` is 2 there, and
    // "10.000 blocchi" at 10000; the old table grouped 1000 as "1.000".
    let label = |locale: &str, count: usize| {
        rw_i18n::format_for_test(
            "{num, plural, one {1 blocco} many {# blocchi} other {# blocchi}}",
            &[("num", &count.to_string())],
            locale,
        )
    };
    assert_eq!(label("it", 1000), "1000 blocchi");
    assert_eq!(label("it", 10000), "10.000 blocchi");
}

// ---------------------------------------------------------------------------
// 7. Every locale's table resolves every id `en` has, or falls back to `en`.

/// The current locale is process-wide, so tests that change it must not overlap.
static LOCALE_LOCK: Mutex<()> = Mutex::new(());

fn lock_locale() -> std::sync::MutexGuard<'static, ()> {
    LOCALE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

const SENTINEL: &str = "\u{0}missing";

#[test]
fn every_locale_resolves_every_english_gui_id() {
    let _guard = lock_locale();
    rw_i18n::init_locale(Locale::ENGLISH);
    // `extension_messages()` is the en gui table: exactly the ids `en` has.
    let ids: Vec<&'static str> =
        rw_i18n::extension_messages().into_iter().map(|(id, _)| id).collect();
    assert!(ids.len() > 500, "expected the en gui table, found {} ids", ids.len());

    let mut failures = Vec::new();
    for locale in rw_i18n::available_locales() {
        if *locale == Locale::ENGLISH {
            // English always uses the call-site default, by design.
            continue;
        }
        rw_i18n::init_locale(*locale);
        for id in &ids {
            if rw_i18n::t(id, SENTINEL) == SENTINEL {
                failures.push(format!("{} {id}", locale.code()));
            }
        }
    }
    rw_i18n::init_locale(Locale::ENGLISH);
    assert!(
        failures.is_empty(),
        "ids fell through to the call-site default:\n{}",
        failures.join("\n")
    );
}

#[test]
fn every_locale_resolves_the_core_block_and_addon_ids() {
    let _guard = lock_locale();
    // A few ids from each non-gui namespace; the point is the fallback chain
    // (locale -> regional parent -> en), not the exact translation.
    let blocks = ["MOTION_MOVESTEPS", "LOOKS_SAY", "PROCEDURES_RETURN", "CATEGORY_MOTION"];
    let addons = ["find-bar/@name", "block-count/blocks", "clones/clones", "move-to-top-bottom/top"];
    let mut failures = Vec::new();
    for locale in rw_i18n::available_locales() {
        rw_i18n::init_locale(*locale);
        for id in blocks {
            if rw_i18n::block_msg_or(id, SENTINEL) == SENTINEL {
                failures.push(format!("blocks {} {id}", locale.code()));
            }
        }
        for id in addons {
            if rw_i18n::addon_msg_or(id, SENTINEL) == SENTINEL {
                failures.push(format!("addons {} {id}", locale.code()));
            }
        }
    }
    rw_i18n::init_locale(Locale::ENGLISH);
    assert!(failures.is_empty(), "ids fell through to the default:\n{}", failures.join("\n"));
}

#[test]
fn every_locale_code_is_unique_and_round_trips() {
    let _guard = lock_locale();
    let locales = rw_i18n::available_locales();
    assert_eq!(locales.len(), LOCALES.len(), "locale count changed");
    let mut seen = std::collections::HashSet::new();
    for (code, locale) in LOCALES.iter().zip(locales) {
        assert_eq!(locale.code(), *code, "locale order changed");
        assert!(seen.insert(code), "{code} appears twice");
        assert_eq!(Locale::from_code(code), Some(*locale), "{code} does not round-trip");
    }
}
