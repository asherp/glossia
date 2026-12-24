//! Sindarin: data invariants for the Eldamo-derived wordlist, and round trips
//! through the free-form and canonical paths.
//!
//! Sindarin changes a word's first consonant after the article and many
//! prepositions (soft mutation baran -> varan, nasal tal -> thal). Payload
//! words are written unmutated today, but the list was chosen so that a
//! mutation layer can be added later without changing it. The invariant tests
//! pin that property, since the list is append-only once shipped.

use std::collections::{HashMap, HashSet};

use glossia::{canonical_decode, canonical_encode, decode_from_language, encode_into_language};

const PAYLOAD_YAML: &str = include_str!("../languages/sindarin/payload.yaml");
const COVER_YAML: &str = include_str!("../languages/sindarin/cover.yaml");
const WORDLIST_TXT: &str = include_str!("../languages/sindarin/wordlist.txt");

fn yaml_keys(src: &str) -> Vec<String> {
    let doc: serde_yaml::Mapping = serde_yaml::from_str(src).expect("yaml parses");
    doc.keys().map(|k| k.as_str().expect("string key").to_string()).collect()
}

/// Soft mutation (lenition) of a word's initial consonant.
fn soft(w: &str) -> String {
    for (a, b) in [
        ("hw", "chw"), ("lh", "thl"), ("rh", "thr"), ("p", "b"), ("t", "d"), ("c", "g"),
        ("b", "v"), ("d", "dh"), ("m", "v"), ("h", "ch"), ("s", "h"),
    ] {
        if let Some(rest) = w.strip_prefix(a) {
            return format!("{b}{rest}");
        }
    }
    w.strip_prefix('g').unwrap_or(w).to_string()
}

/// Nasal mutation of a word's initial consonant.
fn nasal(w: &str) -> String {
    for (a, b) in [("p", "ph"), ("t", "th"), ("c", "ch"), ("b", "m"), ("d", "n"), ("g", "ng")] {
        if let Some(rest) = w.strip_prefix(a) {
            if !rest.starts_with('h') {
                return format!("{b}{rest}");
            }
        }
    }
    w.to_string()
}

#[test]
fn payload_is_2048_sorted_ascii_and_matches_wordlist() {
    let payload = yaml_keys(PAYLOAD_YAML);
    assert_eq!(payload.len(), 2048);
    let mut sorted = payload.clone();
    sorted.sort();
    assert_eq!(payload, sorted, "payload must stay in alphabetical order");
    assert!(payload.iter().all(|w| !w.is_empty() && w.bytes().all(|b| b.is_ascii_lowercase())));
    let txt: Vec<String> = WORDLIST_TXT.lines().map(str::to_string).collect();
    assert_eq!(payload, txt);
}

#[test]
fn payload_and_cover_are_disjoint() {
    let payload: HashSet<String> = yaml_keys(PAYLOAD_YAML).into_iter().collect();
    let shared: Vec<String> = yaml_keys(COVER_YAML).into_iter().filter(|w| payload.contains(w)).collect();
    assert!(shared.is_empty(), "shared: {shared:?}");
}

#[test]
fn every_mutated_payload_form_names_exactly_one_word() {
    // A radical, soft or nasal form of a payload word must trace back to that
    // word alone, and no form of a cover word may equal one, so a mutating
    // renderer could never make two payload words read alike or a cover word
    // read as payload. (Cover words may share forms with each other: they are
    // discarded on decode.)
    let forms = |w: &str| [w.to_string(), soft(w), nasal(w)];
    let mut owner: HashMap<String, String> = HashMap::new();
    for w in yaml_keys(PAYLOAD_YAML) {
        for f in forms(&w) {
            if let Some(prev) = owner.insert(f.clone(), w.clone()) {
                assert_eq!(prev, w, "form {f:?} belongs to both {prev:?} and {w:?}");
            }
        }
    }
    for c in yaml_keys(COVER_YAML) {
        for f in forms(&c) {
            assert!(!owner.contains_key(&f), "cover {c:?} form {f:?} is a form of payload {:?}", owner[&f]);
        }
    }
}

#[test]
fn free_form_round_trip_across_dialects() {
    let input = "Mae govannen, mellon.";
    for dialect in ["body", "prose", "payload_only"] {
        for seed in [0u64, 1, 7, 42] {
            let (text, _, _, _) = encode_into_language(
                input, "sindarin", "default", dialect, None, seed, false, None, None, None, None,
            )
            .unwrap_or_else(|e| panic!("{dialect}/{seed} encode: {e}"));
            let decoded = decode_from_language(&text, "sindarin", "default", false)
                .unwrap_or_else(|e| panic!("{dialect}/{seed} decode: {e}\n{text}"));
            assert_eq!(decoded, input, "{dialect}/{seed}: {text}");
        }
    }
}

#[test]
fn canonical_round_trip() {
    for payload in [&b"\x00"[..], b"Elen sila lumenn' omentielvo", &[0xffu8; 33]] {
        let text = canonical_encode(payload, "sindarin", "default").expect("encode");
        let d = canonical_decode(&text, "sindarin", "default").expect("decode");
        assert_eq!(d.payload, payload, "{text}");
    }
}

/// Strip the accents Sindarin uses, as a keyboard without them would type.
fn plain(s: &str) -> String {
    s.chars().map(|c| glossia::codec::fold_accents(&c.to_string()).map_or(c, |f| f.chars().next().unwrap())).collect()
}

/// Decompose the accented vowels into base letter + combining mark (NFD).
fn decompose(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars() {
        let mark = match c {
            'â' | 'ê' | 'î' | 'ô' | 'û' | 'ŷ' => Some('\u{0302}'),
            'á' | 'é' | 'í' | 'ó' | 'ú' | 'ý' => Some('\u{0301}'),
            'ë' => Some('\u{0308}'),
            _ => None,
        };
        match mark {
            Some(m) => {
                out.push(plain(&c.to_string()).chars().next().unwrap());
                out.push(m);
            }
            None => out.push(c),
        }
    }
    out
}

#[test]
fn every_spelling_folds_to_its_key() {
    for src in [PAYLOAD_YAML, COVER_YAML] {
        let doc: serde_yaml::Mapping = serde_yaml::from_str(src).unwrap();
        for (k, v) in doc {
            let key = k.as_str().unwrap();
            for field in ["spelling", "spelling_V"] {
                if let Some(s) = v.get(field).and_then(|s| s.as_str()) {
                    assert_ne!(s, key, "{key}: {field} repeats the key");
                    assert_eq!(plain(s), key, "{key}: {field} {s:?} must fold to the key");
                }
            }
        }
    }
}

#[test]
fn prose_shows_accents_and_decodes_with_or_without_them() {
    let input = "Mae govannen, mellon. Elen síla lúmenn' omentielvo.";
    let mut saw_accent = false;
    for seed in [0u64, 1, 2, 3, 7, 42] {
        let (text, _, _, _) = encode_into_language(
            input, "sindarin", "default", "body", None, seed, false, None, None, None, None,
        )
        .unwrap();
        saw_accent |= plain(&text) != text;
        for variant in [text.clone(), plain(&text), decompose(&text)] {
            let decoded = decode_from_language(&variant, "sindarin", "default", false)
                .unwrap_or_else(|e| panic!("{seed}: {e}\n{variant}"));
            assert_eq!(decoded, input, "{seed}: {variant}");
        }
    }
    assert!(saw_accent, "no rendering showed an accented spelling");

    let payload = b"Elen sila lumenn' omentielvo";
    let text = canonical_encode(payload, "sindarin", "default").unwrap();
    for variant in [text.clone(), plain(&text), decompose(&text)] {
        let d = canonical_decode(&variant, "sindarin", "default").unwrap();
        assert_eq!(d.payload, payload, "{variant}");
    }
}

#[test]
fn accent_folding_never_turns_one_shipped_word_into_another() {
    // Decoding folds accents only when a token is not a payload word as
    // written. That is safe for every list as long as no word that carries
    // accents folds onto a *different* payload word of its own list, which is
    // what this checks for each shipped Latin-script language.
    for (lang, payload, cover) in [
        ("czech", include_str!("../languages/czech/payload.yaml"), include_str!("../languages/czech/cover.yaml")),
        ("german", include_str!("../languages/german/payload.yaml"), include_str!("../languages/german/cover.yaml")),
        ("latin", include_str!("../languages/latin/payload.yaml"), include_str!("../languages/latin/cover.yaml")),
        ("english", include_str!("../languages/english/payload_bip39.yaml"), include_str!("../languages/english/cover.yaml")),
        ("sindarin", PAYLOAD_YAML, COVER_YAML),
    ] {
        // Some lists have keys YAML reads as numbers or booleans; those carry
        // no accents, so only string keys matter here.
        let keys = |src: &str| -> Vec<String> {
            let doc: serde_yaml::Mapping = serde_yaml::from_str(src).expect("yaml parses");
            doc.keys().filter_map(|k| k.as_str().map(str::to_string)).collect()
        };
        let p: HashSet<String> = keys(payload).into_iter().collect();
        for w in p.iter().chain(keys(cover).iter()) {
            if let Some(f) = glossia::codec::fold_accents(w) {
                assert!(!p.contains(&f), "{lang}: {w:?} folds onto payload word {f:?}");
            }
        }
    }
}

#[test]
fn cover_verbs_are_a_stems() {
    // A cover verb stands where English has "is" or "runs", so it must be a
    // finished 3rd-person present. Only A-stems are, as bare stems.
    let doc: serde_yaml::Mapping = serde_yaml::from_str(COVER_YAML).unwrap();
    for (k, v) in doc {
        let w = k.as_str().unwrap();
        if v.get("V").is_some() {
            assert!(w.ends_with('a'), "cover verb {w:?} is not an A-stem");
        }
    }
}

#[test]
fn capitalized_accented_words_decode() {
    // A sentence-initial accented word (Órui) must survive token cleanup in
    // both the decoder and the encoder's own payload check.
    let mut seen = false;
    for seed in 0u64..40 {
        let (text, _, _, _) = encode_into_language(
            "Mae govannen, mellon.", "sindarin", "default", "body", None, seed, false, None, None, None, None,
        )
        .unwrap();
        seen |= text.split_whitespace().any(|t| {
            let c = t.chars().next().unwrap();
            c.is_uppercase() && glossia::codec::fold_accents(&c.to_lowercase().to_string()).is_some()
        });
        assert_eq!(decode_from_language(&text, "sindarin", "default", false).unwrap(), "Mae govannen, mellon.");
    }
    assert!(seen, "no rendering started a sentence with an accented letter");
}

#[test]
fn one_syllable_i_stem_verbs_show_a_long_vowel() {
    // Present tense of a one-syllable I-stem lengthens its vowel (car- ->
    // câr); the display spelling carries it, used in verb slots.
    let doc: serde_yaml::Mapping = serde_yaml::from_str(PAYLOAD_YAML).unwrap();
    let mut checked = 0;
    for (k, v) in doc {
        let w = k.as_str().unwrap();
        let vowels: Vec<char> = w.chars().filter(|c| "aeiouy".contains(*c)).collect();
        if v.get("V").is_none() || w.ends_with('a') || vowels.len() != 1 {
            continue;
        }
        let shown = v.get("spelling_V").or_else(|| v.get("spelling")).and_then(|s| s.as_str());
        let shown = shown.unwrap_or_else(|| panic!("verb {w:?} has no long-vowel spelling"));
        assert!(shown.chars().any(|c| "âêîôûŷáéíóúý".contains(c)), "{w:?} shows as {shown:?}");
        checked += 1;
    }
    assert!(checked > 70, "only {checked} one-syllable I-stems checked");
}
