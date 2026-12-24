#!/usr/bin/env python3
"""Generate languages/sindarin/payload.yaml, cover.yaml and wordlist.txt.

Source: Eldamo, Paul Strack's lexicon of Tolkien's Elvish languages
(CC BY 4.0), file src/data/eldamo-data.xml from
https://github.com/pfstrack/eldamo. Built from data version 0.8.14.
Both attested Sindarin (language code `s`) and Neo-Sindarin
reconstructions (`ns`) are used; attested words are preferred.

Selection, in order:

1. Content lemmas only: nouns, verbs, adjectives, adverbs. Names, phrases,
   affixes, roots, phonetic entries and words Eldamo marks as deprecated or
   doubtful (`-`, `|`, `?`) are dropped.
2. Each word's key is its spelling folded to plain lowercase ASCII
   (dôl -> dol, tâl -> tal), so every word is typeable, and homograph
   numbers (a¹, a²) are removed. Lemmas that fold to the same key count
   once. The accented spelling is kept as `spelling:` (attested spelling
   first, then the most common); prose shows it, and decoding folds accents
   away again (codec::payload_form), so typing with or without accents
   both decode. One-syllable I-stem verbs also get their long-vowel present
   tense (câr), as `spelling:` or, for a key that is also a noun or
   adjective, as `spelling_V:` used only in verb slots.
3. Mutation safety. Sindarin changes a word's first consonant after the
   article and many prepositions (soft mutation: baran -> varan; nasal:
   tal -> thal). This release writes payload words unmutated, but the list
   is chosen so that a later mutation layer can be added without changing
   it: every lemma's radical, soft and nasal forms must be distinct from
   every other lemma's forms and from every function word. Where forms
   collide, one lemma is kept (attested first, then alphabetical) and the
   rest are dropped from both payload and cover.
4. The 2048 payload words are the best-ranked survivors: attested before
   Neo-Sindarin, words not in any other Glossia payload list first (so
   language detection is not confused), then 3 to 9 letters, then
   alphabetical. Survivors beyond 2048 with at least three letters become
   content cover words; a cover verb must be an A-stem (see below).

The payload is stored in alphabetical order. It is APPEND-ONLY once shipped:
regenerating must not reorder or drop entries.

Usage: python3 -I languages/sindarin/generate.py path/to/eldamo-data.xml
"""
import os
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET

HERE = os.path.dirname(os.path.abspath(__file__))
LANGS = os.path.dirname(HERE)
PAYLOAD_SIZE = 2048

CONTENT = {
    "n": "N", "collective-noun": "N", "n adj": "N", "prep n": "N",
    "adj": "Adj", "adj n": "Adj", "adj adv": "Adj",
    "vb": "V",
    "adv": "Adv", "adv adj": "Adv", "adv n": "Adv", "adv vb": "Adv",
}
BAD_MARKS = {"-", "|", "?", "|†"}

# Hand-picked function words (Eldamo glosses in comments). These fill the
# grammar's function slots; they must stay disjoint from the payload.
FUNCTION = {
    "Det": ["i"],                                   # the (sg.)
    "Prep": ["na", "o", "an", "ab", "mi", "nu", "di", "gu", "dan", "po",
             "mo", "edos", "naden", "nef"],         # to, from, for, after, in, under, beneath, with, against, on, by, close by, until, hither
    "Conj": ["a", "egor", "ach", "ae", "ir", "lo", "io"],  # and, or, but, if, when, while, when
    "Pron": ["ni", "le", "e", "ti", "me", "ci", "de", "is", "pen", "sen", "taw"],
}


# Leftover lemmas kept out of cover. Glossia fills a cover slot with the
# shortest word available, so the three-letter words of each part of speech
# appear in nearly every sentence; these would read oddly that often:
# verbs that are rarely what a sentence means (ora "heat up", olla "ooze"),
# body words (cum, com, tyg, tith, puch), noun/verb homographs (rib),
# negatives that read as "is not" (unt "nothing"), the interrogative mas
# "where", and obscure nouns (uru, yll, tif, til, lui, toch). The lone
# remaining three-letter verb and nouns (ola, ast, dad) are skipped too, so
# each slot rotates among several four-letter words instead of repeating one.
LONG = {"a": "â", "e": "ê", "i": "î", "o": "ô", "u": "û", "y": "ŷ"}

COVER_SKIP = {"ora", "olla", "cum", "com", "tyg", "tith", "puch", "rib", "unt",
              "mas", "uru", "yll", "tif", "til", "lui", "toch", "ola", "ast", "dad"}


def fold(s):
    s = re.sub(r"[¹²³⁴]", "", s)
    s = "".join(c for c in unicodedata.normalize("NFD", s) if not unicodedata.combining(c))
    return s.lower().strip()


def soft(w):
    for a, b in [("hw", "chw"), ("lh", "thl"), ("rh", "thr"), ("p", "b"), ("t", "d"),
                 ("c", "g"), ("b", "v"), ("d", "dh"), ("m", "v"), ("h", "ch"), ("s", "h")]:
        if w.startswith(a):
            return b + w[len(a):]
    return w[1:] if w.startswith("g") else w


def nasal(w):
    for a, b in [("p", "ph"), ("t", "th"), ("c", "ch"), ("b", "m"), ("d", "n"), ("g", "ng")]:
        if w.startswith(a) and not w.startswith(a + "h"):
            return b + w[1:]
    return w


def forms(w):
    return {w, soft(w), nasal(w)}


def other_payload_words():
    """Payload words of every other shipped Latin-script language."""
    out = set()
    for rel in ["english/payload_bip39.yaml", "latin/payload.yaml", "german/payload.yaml",
                "czech/payload.yaml"]:
        with open(os.path.join(LANGS, rel), encoding="utf-8") as f:
            for line in f:
                m = re.match(r"^([^\s#][^:]*):\s*$", line)
                if m:
                    out.add(m.group(1).strip().strip("'\""))
    return out


def main(xml_path):
    root = ET.parse(xml_path).getroot()
    lemmas = {}  # folded form -> {"pos": set, "attested": bool, "gloss": str}
    for w in root.iter("word"):
        lang = w.get("l")
        if lang not in ("s", "ns"):
            continue
        pos = CONTENT.get(w.get("speech"))
        if pos is None or (w.get("mark") or "") in BAD_MARKS:
            continue
        f = fold(w.get("v") or "")
        if pos == "V" and f.endswith("-"):
            f = f[:-1]  # Eldamo writes verb stems with a trailing hyphen
        if not re.fullmatch(r"[a-z]+", f):
            continue  # multi-word, affix, reconstruction or non-ASCII letter
        e = lemmas.setdefault(f, {"pos": set(), "attested": False, "gloss": "", "spellings": {}})
        e["pos"].add(pos)
        spelled = re.sub(r"[¹²³⁴]", "", w.get("v") or "").lower().strip().rstrip("-")
        spelled = unicodedata.normalize("NFC", spelled)
        if fold(spelled) == f:
            # Rank spellings: attested before Neo-Sindarin, then by frequency.
            e["spellings"][spelled] = e["spellings"].get(spelled, 0) + (1000 if lang == "s" else 1)
        if lang == "s":
            e["attested"] = True
        if not e["gloss"]:
            e["gloss"] = w.get("gloss") or w.get("ngloss") or ""

    func_words = {w for ws in FUNCTION.values() for w in ws}
    func_forms = set().union(*(forms(w) for w in func_words))
    for w in func_words:
        lemmas.pop(w, None)

    # Resolve mutation collisions deterministically.
    order = sorted(lemmas, key=lambda w: (not lemmas[w]["attested"], w))
    claimed = set(func_forms)
    survivors = []
    for w in order:
        fs = forms(w)
        if fs & claimed:
            continue
        claimed |= fs
        survivors.append(w)

    others = other_payload_words()
    rank = sorted(survivors, key=lambda w: (not lemmas[w]["attested"], w in others,
                                            not 3 <= len(w) <= 9, w))
    if len(rank) < PAYLOAD_SIZE:
        sys.exit(f"only {len(rank)} usable lemmas, need {PAYLOAD_SIZE}")
    payload = sorted(rank[:PAYLOAD_SIZE])
    # One- and two-letter leftovers (y, of, em) read as noise, not words.
    cover_content = sorted(w for w in rank[PAYLOAD_SIZE:] if len(w) >= 3)
    # A cover verb fills the slot English gives "is"/"runs", so it must read
    # as a finished verb. Only A-stems (linna-, ola-) do: their bare stem is
    # also the 3rd-person present (linna "sings"). An I-stem shown bare
    # (uil- "rain", rib- "flow") is no finite form, and often spells a noun
    # too (uil "seaweed", rib "stripe"), so it reads as a stray noun.
    cover_pos = {}
    for w in cover_content:
        if w in COVER_SKIP:
            continue
        pos = set(lemmas[w]["pos"])
        if "V" in pos and not w.endswith("a"):
            pos.discard("V")
        if pos:
            cover_pos[w] = pos
    cover_content = sorted(cover_pos)

    def spelling(word):
        sp = lemmas[word]["spellings"]
        return max(sorted(sp), key=lambda v: sp[v]) if sp else word

    def verb_spelling(word):
        """The 3rd-person present a verb slot shows, when it differs from the
        stem. A one-syllable I-stem lengthens its vowel (car- -> câr "does",
        ped- -> pêd "says"); A-stems (linna) and longer I-stems (athrabed)
        already read as the present tense, and a diphthong (boe, lae) does
        not lengthen. The circumflex folds back to the key on decode."""
        base = spelling(word)
        if word.endswith("a"):
            return None
        groups = re.findall(r"[aeiouy]+", word)
        if len(groups) != 1 or len(groups[0]) != 1:
            return None
        if base != word:
            return None  # already marked long (hîl, rûn)
        return re.sub(r"[aeiouy]", lambda m: LONG[m.group(0)], base, count=1)

    def pos_block(word, pos_set):
        weight = 1.0 / len(pos_set)
        lines = [f"{word}:"] + [f"  {p}: {weight:.2f}" for p in sorted(pos_set)]
        verb = verb_spelling(word) if "V" in pos_set else None
        if verb and pos_set == {"V"}:
            lines.append(f"  spelling: {verb}")
        else:
            if spelling(word) != word:
                lines.append(f"  spelling: {spelling(word)}")
            if verb:
                # Also a noun or adjective (bar): lengthen only in a verb slot.
                lines.append(f"  spelling_V: {verb}")
        return lines

    attested = sum(lemmas[w]["attested"] for w in payload)
    with open(os.path.join(HERE, "payload.yaml"), "w", encoding="utf-8") as f:
        f.write("# Sindarin payload wordlist for Glossia (2048 words, 11 bits each)\n")
        f.write("# Source: Eldamo 0.8.14 (Paul Strack, CC BY 4.0), attested Sindarin\n")
        f.write("#   plus Neo-Sindarin reconstructions. Generated by generate.py.\n")
        f.write(f"# Attested: {attested}, Neo-Sindarin: {PAYLOAD_SIZE - attested}\n")
        f.write("# Keys are ASCII; `spelling:` gives the accented form prose shows.\n# Mutation-safe: radical, soft and nasal\n")
        f.write("# forms of every word are unique (see generate.py).\n")
        f.write("# Order is alphabetical: APPEND-ONLY and frozen once shipped.\n#\n")
        for w in payload:
            f.write("\n".join(pos_block(w, lemmas[w]["pos"])) + "\n")
    with open(os.path.join(HERE, "wordlist.txt"), "w", encoding="utf-8") as f:
        f.write("\n".join(payload) + "\n")
    with open(os.path.join(HERE, "cover.yaml"), "w", encoding="utf-8") as f:
        f.write("# Sindarin cover words for Glossia\n")
        f.write("# These fill non-payload grammar slots and MUST NOT appear in\n")
        f.write("# languages/sindarin/payload.yaml (disjointness is enforced at compile time).\n")
        f.write("# Function words are hand-picked from Eldamo; content cover words are\n")
        f.write("# the mutation-safe lemmas ranked below the payload cutoff. Generated by generate.py.\n#\n")
        for pos, ws in FUNCTION.items():
            for w in ws:
                f.write(f"{w}:\n  {pos}: 1.0\n")
        for w in cover_content:
            f.write("\n".join(pos_block(w, cover_pos[w])) + "\n")

    from collections import Counter
    pc = Counter(p for w in payload for p in lemmas[w]["pos"])
    cc = Counter(p for w in cover_content for p in cover_pos[w])
    print(f"lemmas {len(lemmas)}, mutation-safe {len(survivors)}, payload {len(payload)} "
          f"(attested {attested}, overlap with other languages "
          f"{sum(w in others for w in payload)}), cover content {len(cover_content)}")
    print("payload POS", dict(pc), "cover POS", dict(cc))


if __name__ == "__main__":
    main(sys.argv[1])
