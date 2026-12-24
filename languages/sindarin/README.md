# Sindarin wordlist

## Provenance

Vocabulary comes from [Eldamo](https://eldamo.org/), Paul Strack's lexicon of
Tolkien's Elvish languages, licensed CC BY 4.0. The data file is
`src/data/eldamo-data.xml` in <https://github.com/pfstrack/eldamo> (data version
0.8.14). `generate.py` builds every file here from it:

```bash
python3 -I languages/sindarin/generate.py path/to/eldamo-data.xml
```

## Counts

| Stage | Words |
|-------|-------|
| Content lemmas (N, V, Adj, Adv), attested + Neo-Sindarin, ASCII-folded | 2,452 |
| Mutation-safe after soft and nasal mutation | 2,279 |
| Payload (`payload.yaml`) | 2,048 (980 attested, 1,068 Neo-Sindarin) |
| Content cover words (`cover.yaml`) | 190, plus 33 hand-picked function words |

Attested Sindarin alone has about 1,100 usable lemmas, so Neo-Sindarin
reconstructions are needed for an 11-bit list with room left for cover words.

## Files

| File | Purpose |
|------|---------|
| `payload.yaml` | 2,048 payload words with POS tags and accented `spelling:`, alphabetical, append-only |
| `wordlist.txt` | The same words, one per line |
| `cover.yaml`   | Function words and leftover content words, disjoint from the payload |
| `grammar.yaml` | Montague grammar with `body`, `prose`, `bip39` and `payload_only` dialects |
| `generate.py`  | Regenerates the three data files from Eldamo |

## Grammar

Sindarin has no present-tense "to be", so the grammar never emits a copula: a
predicate adjective stands beside its subject (`NP Adj Dot`, *i galadh brand*,
"the tree is lofty"). Cover verbs are A-stems only (*hora-* "await", *tana-*
"show"), because an A-stem's bare form is also its 3rd-person present; an
I-stem shown bare (*uil-* "rain") is no finite form and often spells a noun
(*uil* "seaweed"). Glossia fills a cover slot with the shortest word
available, so `generate.py` also keeps a short `COVER_SKIP` list of
three-letter words that would otherwise repeat in nearly every sentence.
Payload verbs show their 3rd-person present too: A-stems and longer I-stems
already read as it, and a one-syllable I-stem lengthens its vowel (*car-*
shows as *câr* "does", *ped-* as *pêd* "says"). That form is the entry's
`spelling:`, or `spelling_V:` for a key that is also a noun or adjective
(*bar*), so the long vowel appears only in a verb slot. The keys are
unchanged, and the circumflex folds away on decode like any other accent.

## Accents

Each word's key is plain ASCII (`tal`), so the list is typeable and its
identity never depends on a keyboard. Where Eldamo spells a word with accents,
the entry carries `spelling: tâl`, and the `sindarin` morphology pass
(`src/generator/agreement.rs`) writes that spelling into prose. Decoding folds
accents away again (`codec::payload_form`), so accented, plain and decomposed
(NFD) text all decode. Folding only happens when a token is not a payload word
as written, and `tests/sindarin.rs` checks that no word in any shipped list
folds onto a different payload word, so Czech and German accented words are
unaffected.

## Mutation

Sindarin changes a word's first consonant after the article *i* and many
prepositions (soft mutation: *baran* becomes *varan*; nasal mutation: *tal*
becomes *thal*). Payload words are written in their unmutated form, so decoding
is the plain wordlist filter. The list is chosen so that each payload word's
radical, soft and nasal forms belong to it alone, and no cover word shares one,
so a mutation layer can be added later without changing the frozen list.

Plurals change vowels inside the word (*adan*, plural *edain*), which a
wordlist filter cannot undo, so payload nouns always appear in the singular.
