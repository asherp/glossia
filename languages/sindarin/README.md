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
| Content cover words (`cover.yaml`) | 221, plus 33 hand-picked function words |

Attested Sindarin alone has about 1,100 usable lemmas, so Neo-Sindarin
reconstructions are needed for an 11-bit list with room left for cover words.

## Files

| File | Purpose |
|------|---------|
| `payload.yaml` | 2,048 payload words with POS tags, alphabetical, append-only |
| `wordlist.txt` | The same words, one per line |
| `cover.yaml`   | Function words and leftover content words, disjoint from the payload |
| `grammar.yaml` | Montague grammar with `body`, `prose`, `bip39` and `payload_only` dialects |
| `generate.py`  | Regenerates the three data files from Eldamo |

## Mutation

Sindarin changes a word's first consonant after the article *i* and many
prepositions (soft mutation: *baran* becomes *varan*; nasal mutation: *tal*
becomes *thal*). Payload words are written in their unmutated form, so decoding
is the plain wordlist filter. The list is chosen so that each payload word's
radical, soft and nasal forms belong to it alone, and no cover word shares one,
so a mutation layer can be added later without changing the frozen list.

Plurals change vowels inside the word (*adan*, plural *edain*), which a
wordlist filter cannot undo, so payload nouns always appear in the singular.
