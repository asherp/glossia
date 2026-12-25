// glossia-msg.js — message → encrypted Glossia artifact, as an ES module.
//
// Shared content pipeline for the demo panel (index.html) and the bulletin
// board (compose.html / bulletin.html):
//
//   encode: message + credential -> reduce -> AES-256-GCM -> "<prose> — <attribution>"
//   decode: "<prose> — <attribution>" + credential -> verify + decrypt -> message
//
// The CREDENTIAL is polymorphic:
//   • a passphrase string  -> key+nonce via PBKDF2-SHA-256 (200k) — the demo's
//     human-typed symmetric password.
//   • a 32-byte Uint8Array -> key+nonce via HKDF-SHA-256 — the board "read key"
//     (derived from the signing key in glossia-nostr.js); already high-entropy,
//     so no slow stretching is needed.
// The on-the-wire format is identical either way; the derivation is chosen by
// credential type, and each flow uses one type consistently, so decoding never
// needs to record which was used.
//
// With NO credential the bytes are compressed and encoded but not encrypted; a
// [flag][len] header rides inside the prose and the artifact is bare prose,
// readable by anyone. AES-256-GCM is authenticated: a wrong credential or any
// tampering fails cleanly.
//
// The glossia WASM (encode_raw_base_n / decode_raw_base_n) is loaded from the
// same ./glossia.js bundle; call init() once first.

import init, {
  encode_raw_base_n as wasmEncodeRawBaseN,
  encode_raw_base_n_best_of as wasmEncodeRawBaseNBestOf,
  decode_raw_base_n as wasmDecodeRawBaseN,
  detect_dialect_from_text as wasmDetectDialect,
  get_bits_per_word as wasmGetBitsPerWord,
} from './glossia.js';

export { init };

const SEED = 42n;               // fixed seed -> deterministic prose

// Languages this pipeline can render into / detect from.
export const MSG_LANGS = [
  { id: 'english', label: 'English', language: 'english', wordlist: 'bip39',   dialect: 'body' },
  { id: 'latin',   label: 'Latin',   language: 'latin',   wordlist: 'default', dialect: 'body' },
  { id: 'czech',   label: 'Czech',   language: 'czech',   wordlist: 'default', dialect: 'body' },
  { id: 'german',  label: 'German',  language: 'german',  wordlist: 'default', dialect: 'body' },
  { id: 'korean',  label: 'Korean',  language: 'korean',  wordlist: 'default', dialect: 'body' },
  { id: 'sindarin', label: 'Sindarin', language: 'sindarin', wordlist: 'default', dialect: 'body' },
];
export function msgLangById(id) { return MSG_LANGS.find(l => l.id === id) || MSG_LANGS[0]; }

// ─── passphrase draw ──────────────────────────────────────────────────
// Draw a passphrase carrying at least `bits` bits of entropy from one payload
// wordlist. The word count is worked out from the list's bits per word
// (ceil(bits / bitsPerWord)), and every bit comes from the platform CSPRNG
// (crypto.getRandomValues), mapped onto words with the bitpack_fixed codec.
//
// Do not use the WASM random_words() for this: it expands a u64 seed, so its
// output carries at most 64 bits however many words it returns, and seeding it
// from the clock leaves it guessable. It stays as the reproducible, seeded draw.
//
// Returns { words, phrase, bits } where `bits` is the exact entropy
// (words.length × bitsPerWord), always >= the requested amount.
export function drawPassphrase(bits, language = 'latin', wordlist = 'default') {
  if (!Number.isInteger(bits) || bits < 1) throw new Error('drawPassphrase: bits must be a positive integer');
  const info = JSON.parse(wasmGetBitsPerWord(language, wordlist));
  if (info.error) throw new Error(info.error);
  const bpw = info.bits_per_word;
  // bitpack_fixed packs whole bits per word, so only power-of-two lists (all the
  // shipped payload lists) map uniformly; refuse anything else rather than bias.
  if (!Number.isInteger(bpw) || bpw < 1) throw new Error(`drawPassphrase: ${language}/${wordlist} is not a power-of-two wordlist`);
  const count = Math.ceil(bits / bpw);
  // Enough whole bytes to fill `count` words with random bits; the codec's
  // trailing word (partly zero padding) is dropped below.
  const bytes = crypto.getRandomValues(new Uint8Array(Math.ceil(count * bpw / 8)));
  const r = JSON.parse(wasmEncodeRawBaseN(toHex(bytes), language, wordlist, '', 0n));
  if (r.error) throw new Error(r.error);
  const words = r.payload_words.slice(0, count);
  if (words.length !== count) throw new Error('drawPassphrase: codec returned too few words');
  return { words, phrase: words.join(' '), bits: count * bpw };
}

const TE = new TextEncoder();
const TD = new TextDecoder();

function toHex(bytes) { return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join(''); }
function fromHex(h) {
  const clean = h.trim().toLowerCase().replace(/[^0-9a-f]/g, '');
  const out = new Uint8Array(clean.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

// ─── compression (CompressionStream) ──────────────────────────────────
async function gzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
async function gunzipBytes(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
// Pack pure-ASCII bytes 7-bits-wide: [charCount:u16 BE][7-bit packed stream].
function asciiPack7(bytes) {
  const L = bytes.length;
  if (L > 0xffff) return null;
  for (let i = 0; i < L; i++) if (bytes[i] > 0x7f) return null;
  const out = new Uint8Array(2 + Math.ceil(L * 7 / 8));
  out[0] = (L >> 8) & 0xff; out[1] = L & 0xff;
  let acc = 0, bits = 0, pos = 2;
  for (let i = 0; i < L; i++) {
    acc = (acc << 7) | bytes[i];
    bits += 7;
    while (bits >= 8) { bits -= 8; out[pos++] = (acc >> bits) & 0xff; }
  }
  if (bits > 0) out[pos++] = (acc << (8 - bits)) & 0xff;
  return out;
}
function asciiUnpack7(packed) {
  const L = (packed[0] << 8) | packed[1];
  const out = new Uint8Array(L);
  let acc = 0, bits = 0, pos = 2, n = 0;
  while (n < L) {
    acc = (acc << 8) | (packed[pos++] || 0);
    bits += 8;
    while (bits >= 7 && n < L) { bits -= 7; out[n++] = (acc >> bits) & 0x7f; }
  }
  return out;
}
// Pick the smallest representation; flag records it: 0=raw 1=gzip 2=7-bit pack.
async function maybeReduce(bytes) {
  let best = { data: bytes, flag: 0 };
  const a7 = asciiPack7(bytes);
  if (a7 && a7.length < best.data.length) best = { data: a7, flag: 2 };
  if (typeof CompressionStream !== 'undefined') {
    try {
      const gz = await gzipBytes(bytes);
      if (gz.length < best.data.length) best = { data: gz, flag: 1 };
    } catch (e) { /* keep current best */ }
  }
  return best;
}
async function expand(bytes, flag) {
  if (flag === 1) return gunzipBytes(bytes);
  if (flag === 2) return asciiUnpack7(bytes);
  return bytes;
}

// ─── per-message AES-256-GCM key + nonce, from a credential + salt ─────
// Both key and nonce are derived (so the nonce is never transmitted); a fresh
// random salt per message keeps every (key, nonce) unique. A passphrase string
// is stretched with PBKDF2; a 32-byte key is expanded with HKDF (no stretching
// needed — it is already high-entropy).
function hasCred(c) { return (typeof c === 'string' && c.length > 0) || (c instanceof Uint8Array && c.length > 0); }

async function deriveKeyNonce(cred, salt) {
  let bits;
  if (cred instanceof Uint8Array) {
    const base = await crypto.subtle.importKey('raw', cred, 'HKDF', false, ['deriveBits']);
    bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt, info: TE.encode('glossia/aead/v1') }, base, (32 + 12) * 8));
  } else {
    const base = await crypto.subtle.importKey('raw', TE.encode(cred), 'PBKDF2', false, ['deriveBits']);
    bits = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: 200000, hash: 'SHA-256' }, base, (32 + 12) * 8));
  }
  const key = await crypto.subtle.importKey('raw', bits.subarray(0, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return { key, nonce: bits.subarray(32, 44) };
}

// ─── varint + embedded header (unencrypted path) ──────────────────────
function varintEncode(n) {
  const out = [];
  do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return new Uint8Array(out);
}
function varintDecode(bytes, pos) {
  let value = 0, mult = 1, p = pos, b;
  do { b = bytes[p++]; value += (b & 0x7f) * mult; mult *= 128; } while (b & 0x80);
  return { value, next: p };
}
function buildEmbedded(flag, data) {
  const lp = varintEncode(data.length);
  const out = new Uint8Array(1 + lp.length + data.length);
  out[0] = flag & 0x7f;
  out.set(lp, 1);
  out.set(data, 1 + lp.length);
  return out;
}
function parseEmbedded(bytes) {
  if (bytes.length < 2) throw new Error('bad payload');
  const flag = bytes[0] & 0x7f;
  const { value: len, next } = varintDecode(bytes, 1);
  return { flag, data: bytes.subarray(next, next + len) };
}

// ─── authenticated artifact: "<prose> — <latin attribution>" ──────────
//
// The encrypted artifact reads as a quote with an attribution. The prose IS the
// AES-256-GCM ciphertext; the em-dash trailer is the plumbing — flag + length +
// salt + 96-bit auth tag — rendered as ~11 Latin payload words, so it scans like
// "— Cornelius Vanto Brixia". GCM authenticates: a wrong credential or a tampered
// message fails cleanly instead of yielding garbage.
//
//   trailer bytes: [flag:2b | length:14b : 2 BE][salt : 6][GCM tag : 12] = 20
//
// The top 2 bits of the length field carry the reduction method; the em-dash
// never appears in encoded prose, so it alone signals the format.
const AEAD_SALT_LEN = 6;
const AEAD_TAG_BITS = 96;
const AEAD_TAG_LEN = AEAD_TAG_BITS / 8;     // 12 bytes
const AEAD_MAX_CTLEN = 0x3fff;              // 14-bit length
const AEAD_TRAILER_LEN = 2 + AEAD_SALT_LEN + AEAD_TAG_LEN;   // 20 bytes -> ~11 Latin words
export const EMDASH = ' — ';

function capWords(s) { return s.replace(/(^|\s)(\p{L})/gu, (_, sp, c) => sp + c.toUpperCase()); }

// Korean writes case particles onto the noun (사과 + 를 -> 사과를), so a prose
// token can carry a payload word plus a particle. Same list and order as
// KOREAN_PARTICLES in src/codec.rs.
const KOREAN_PARTICLES = ['이', '가', '은', '는', '을', '를', '에', '에서', '와', '과', '의', '로', '으로'];

// The payload word a prose token carries, or '' if none: the token itself, or
// the token with one trailing Korean particle detached. Mirrors
// codec::payload_form, so the pages highlight and slim exactly what decodes.
// `set` holds lowercased NFC payload words (what the wasm decoders return).
export function payloadForm(token, set) {
  const t = (token || '').normalize('NFC').toLowerCase();
  if (!t) return '';
  if (set.has(t)) return t;
  for (const p of KOREAN_PARTICLES) {
    if (t.length > p.length && t.endsWith(p)) {
      const stem = t.slice(0, -p.length);
      if (set.has(stem)) return stem;
    }
  }
  // Sindarin prose shows accented spellings (tâl) of ASCII payload keys (tal).
  // Mirrors codec::fold_accents: acute, grave, circumflex and diaeresis only.
  const plain = foldAccents(t);
  if (plain !== t && set.has(plain)) return plain;
  return '';
}

function foldAccents(t) {
  return t.normalize('NFD').replace(/[\u0300\u0301\u0302\u0308]/g, '').normalize('NFC');
}

// Slim a body's prose down to just its payload words, in order — dropping the
// cover words. The decoder filters prose against the wordlist, so the result
// still decodes to the same bytes; payload words are lowercased to their
// canonical wordlist form. Used for the cover-off view (see renderArtifact).
function payloadOnlyProse(prose, words) {
  const set = new Set((words || []).map(w => w.normalize('NFC').toLowerCase()));
  return prose.split(/\s+/)
    .map(t => payloadForm(t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''), set))
    .filter(Boolean)
    .join(' ');
}

// ─── public API ───────────────────────────────────────────────────────

// Phase 1 — encrypt (or just pack, with no credential) into an opaque, language-
// independent cipher state. Render it into any language with renderArtifact, as
// often as you like, without re-encrypting. `cred` is a passphrase string or a
// 32-byte key (Uint8Array); falsy/empty means do not encrypt.
//
// `salt` (optional) supplies the 6-byte AEAD salt instead of drawing one at random.
// The salt seeds both key and nonce, so a caller can make the whole seal
// reproducible (a "payload variant") by deriving the salt deterministically — as
// long as it never repeats the salt for two DIFFERENT plaintexts under one key
// (the AES-GCM nonce-reuse hazard). Omit it (or pass a wrong length) for the
// default fresh-random salt. Salt is public: it rides in the trailer.
// Returns { encrypted, ctHex, trailerHex }.
export async function sealMessage(message, cred, salt = null) {
  const { data: reduced, flag } = await maybeReduce(TE.encode(message));
  if (!hasCred(cred)) {
    return { encrypted: false, ctHex: toHex(buildEmbedded(flag, reduced)), trailerHex: null };
  }
  if (!(salt instanceof Uint8Array && salt.length === AEAD_SALT_LEN)) {
    salt = crypto.getRandomValues(new Uint8Array(AEAD_SALT_LEN));
  }
  const { key, nonce } = await deriveKeyNonce(cred, salt);
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: AEAD_TAG_BITS }, key, reduced));
  const ct = sealed.subarray(0, sealed.length - AEAD_TAG_LEN);
  const tag = sealed.subarray(sealed.length - AEAD_TAG_LEN);
  if (ct.length > AEAD_MAX_CTLEN) throw new Error('message too long');
  // trailer = [flag:2b | length:14b][salt][tag]
  const tb = new Uint8Array(AEAD_TRAILER_LEN);
  const field0 = ((flag & 0x03) << 14) | ct.length;
  tb[0] = (field0 >> 8) & 0xff;
  tb[1] = field0 & 0xff;
  tb.set(salt, 2);
  tb.set(tag, 2 + AEAD_SALT_LEN);
  return { encrypted: true, ctHex: toHex(ct), trailerHex: toHex(tb) };
}

// Phase 2 — render a sealed state into prose in the chosen language. Encrypted
// states become "<body> — <latin attribution>"; unencrypted ones are bare prose.
// The body and trailer are returned split out (with their payload words) so
// callers can style and underline each independently.
//
// `cover` (default true) fills the body's grammar with cover words for natural
// prose. Set it false to emit only the payload words — a much shorter body that
// still decodes (the decoder filters prose against the wordlist either way), so
// a bulletin can be slimmed to fit tight length limits. The Latin trailer is
// already just its payload words, so it is unaffected.
//
// The body is ALWAYS encoded with the full grammar (lang.dialect): the base-n
// codec is grammar-controlled (payload words differ per dialect, and the decoder
// always decodes with the "body" grammar), so re-encoding with a bare dialect
// would change the payload words. Instead, cover-off just drops the cover words
// from the already-generated prose — the payload words are byte-identical either
// way (mirrors index.html's cover toggle, which re-renders rather than re-encodes).
//
// `seed` (default SEED) picks a deterministic cover variation: the RNG only drives
// cover-word choice and sentence shape, NOT the payload words (those come from the
// ciphertext bytes via the grammar codec), so changing it re-wraps the SAME payload
// in different prose. Same seed + same state always yields identical prose, so a
// "cover variant" is a stable, reproducible parameter. The trailer stays on the base
// SEED so the Latin attribution doesn't shift as the body variant changes.
// splitmix64 finalizer: spread a small counter across the whole u64 range so
// consecutive cover-variant numbers map to bases that are far apart.
const U64 = (1n << 64n) - 1n;
function mix64(x) {
  let z = (BigInt(x) + 0x9E3779B97F4A7C15n) & U64;
  z = ((z ^ (z >> 30n)) * 0xBF58476D1CE4E5B9n) & U64;
  z = ((z ^ (z >> 27n)) * 0x94D049BB133111EBn) & U64;
  return (z ^ (z >> 31n)) & U64;
}

// `bestOf` (default 1) samples that many cover realizations of the SAME payload
// and keeps the densest / most semantically coherent one. It only changes cover
// words and sentence shape, never the payload, so the artifact still decodes
// identically. English only; ignored for other languages.
//
// Each cover variant is anchored to a hashed base `mix64(seed)`, and best-of-N
// samples the contiguous block [base .. base + N-1]. Because the hash scatters
// consecutive variants across u64, different variants don't overlap at any N,
// and for a fixed variant growing N just extends its own block from the same
// base (the smaller set nests in the larger) — so varying sample size never
// jumps to unrelated prose. bestOf=1 uses the same hashed base (candidate 0).
export function renderArtifact(state, langId = 'english', { cover = true, seed = SEED, bestOf = 1 } = {}) {
  const lang = msgLangById(langId);
  const bodySeed = typeof seed === 'bigint' ? seed : BigInt(seed);
  const base = mix64(bodySeed);
  const n = Math.max(1, Math.floor(bestOf));
  const bodyR = JSON.parse(
    n > 1
      ? wasmEncodeRawBaseNBestOf(state.ctHex, lang.language, lang.wordlist, lang.dialect, base, n)
      : wasmEncodeRawBaseN(state.ctHex, lang.language, lang.wordlist, lang.dialect, base));
  if (bodyR.error) throw new Error(bodyR.error);
  const bodyWords = bodyR.payload_words || [];
  const body = cover ? (bodyR.encoded_text || '').trim() : payloadOnlyProse(bodyR.encoded_text || '', bodyWords);
  if (!state.encrypted) {
    return { artifact: body, prose: body, body, trailer: '', bodyWords, trailerWords: [], payloadWords: bodyWords, langId: lang.id, encrypted: false };
  }
  // trailer plumbing -> Latin payload words (capitalized, attribution-like)
  const trR = JSON.parse(wasmEncodeRawBaseN(state.trailerHex, 'latin', 'default', 'body', SEED));
  if (trR.error) throw new Error(trR.error);
  const trailerWords = trR.payload_words || [];
  const trailer = capWords(trailerWords.join(' '));
  const artifact = body + EMDASH + trailer;
  return { artifact, prose: artifact, body, trailer, bodyWords, trailerWords, payloadWords: bodyWords.concat(trailerWords), langId: lang.id, encrypted: true, authenticated: true };
}

// Convenience: seal + render in one step. `opts` is forwarded to renderArtifact
// (e.g. { cover: false } to publish a slimmed, payload-only body).
export async function encodeMessage(message, cred, langId = 'english', opts = {}) {
  return renderArtifact(await sealMessage(message, cred), langId, opts);
}

// Detect the language of some prose, restricted to MSG_LANGS. Falls back to english.
export function detectLang(prose) {
  try {
    const matches = JSON.parse(wasmDetectDialect(prose));
    if (Array.isArray(matches)) {
      const best = matches.find(m => MSG_LANGS.some(l => l.language === m.language));
      if (best) return (MSG_LANGS.find(l => l.language === best.language) || {}).id || 'english';
    }
  } catch (e) { /* fall through */ }
  return 'english';
}

// ─── seed-phrase paragraph: a raw key ⇆ readable Glossia prose ────────
// A "seed phrase" is a raw key rendered as natural-language prose whose payload
// words carry the key's bytes — the project's core idea applied to a private
// key. It uses the same word-preserving base-n codec as the demo's BIP39 panel,
// so the bytes round-trip exactly (decoding filters the prose back against the
// wordlist). Callers append a checksum to the key before encoding (see
// glossia-nostr.js) so a mistyped word is caught on load.

// hex string (any byte length) -> { prose, payloadWords, langId }. `bestOf`
// (default 1) samples that many cover realizations and keeps the densest /
// most coherent, same as renderArtifact -- it only changes cover words, never
// the payload, so decoding is unaffected.
export function encodeSeedPhrase(hex, langId = 'english', bestOf = 1) {
  const lang = msgLangById(langId);
  const n = Math.max(1, Math.floor(bestOf));
  const r = JSON.parse(
    n > 1
      ? wasmEncodeRawBaseNBestOf(hex, lang.language, lang.wordlist, lang.dialect, SEED, n)
      : wasmEncodeRawBaseN(hex, lang.language, lang.wordlist, lang.dialect, SEED));
  if (r.error) throw new Error(r.error);
  return { prose: (r.encoded_text || '').trim(), payloadWords: r.payload_words || [], langId: lang.id };
}

// prose paragraph + known byte length -> { hex, payloadWords, langId }. Decodes
// in the given language, or the one auto-detected from the prose.
export function decodeSeedPhrase(prose, byteCount, langId) {
  const text = (prose || '').trim();
  if (!text) throw new Error('empty seed phrase');
  const lang = msgLangById(langId || detectLang(text));
  const r = JSON.parse(wasmDecodeRawBaseN(text, lang.language, lang.wordlist, byteCount));
  if (r.error) throw new Error(r.error);
  return { hex: r.decoded_hex || '', payloadWords: r.payload_words || [], langId: lang.id };
}

// artifact string + credential -> { message, prose, payloadWords, langId,
// encrypted, authenticated }. Throws on malformed input; for the authenticated
// form a wrong credential or tampering throws cleanly.
export async function decodeMessage(artifact, cred) {
  const text = (artifact || '').trim();

  // Authenticated form: "<prose> — <latin attribution>".
  const di = text.lastIndexOf(EMDASH);
  if (di > 0) return aeadDecodeMessage(text.slice(0, di).trim(), text.slice(di + EMDASH.length).trim(), cred);

  // Unencrypted bare prose: the [flag][len] header rides inside the payload.
  if (!text) throw new Error('empty artifact');
  const lang = msgLangById(detectLang(text));
  const r = JSON.parse(wasmDecodeRawBaseN(text, lang.language, lang.wordlist, 0));
  if (r.error) throw new Error(r.error);
  const bytes = fromHex(r.decoded_hex || '');
  if (!bytes.length) throw new Error('empty payload');
  const { flag, data } = parseEmbedded(bytes);
  const message = TD.decode(await expand(data, flag));
  return { message, prose: text, header: null, payloadWords: r.payload_words || [], langId: lang.id, encrypted: false };
}

// Skim an artifact WITHOUT a credential: recover the prose's payload words (and
// split the body from its attribution trailer) so a locked bulletin can still be
// rendered with its payload words highlighted. The prose→word mapping is
// deterministic from the wordlist and the public trailer, so no key is needed —
// only the final AES-GCM step (in decodeMessage) requires the credential.
// Returns { prose, body, trailer, payloadWords, encrypted, saltHex }. The saltHex
// is the encryption salt recovered from the public trailer (empty when unencrypted
// or unreadable) — callers can use it to detect/avoid nonce reuse without the key.
// Never throws.
export function skimArtifact(artifact) {
  const text = (artifact || '').trim();
  if (!text) return { prose: text, body: text, trailer: '', payloadWords: [], encrypted: false, saltHex: '' };

  // Authenticated form: "<body> — <latin attribution>".
  const di = text.lastIndexOf(EMDASH);
  if (di > 0) {
    const body = text.slice(0, di).trim();
    const trailer = text.slice(di + EMDASH.length).trim();
    try {
      const tR = JSON.parse(wasmDecodeRawBaseN(trailer.toLowerCase(), 'latin', 'default', AEAD_TRAILER_LEN));
      if (tR.error) throw new Error(tR.error);
      const tb = fromHex(tR.decoded_hex || '');
      if (tb.length < AEAD_TRAILER_LEN) throw new Error('bad trailer');
      const ctlen = ((tb[0] << 8) | tb[1]) & AEAD_MAX_CTLEN;
      const saltHex = toHex(tb.subarray(2, 2 + AEAD_SALT_LEN));
      const lang = msgLangById(detectLang(body));
      const bR = JSON.parse(wasmDecodeRawBaseN(body, lang.language, lang.wordlist, ctlen));
      const words = (bR.payload_words || []).concat(tR.payload_words || []);
      return { prose: text, body, trailer, payloadWords: words, encrypted: true, saltHex };
    } catch { return { prose: text, body, trailer, payloadWords: [], encrypted: true, saltHex: '' }; }
  }

  // Bare, unencrypted prose.
  try {
    const lang = msgLangById(detectLang(text));
    const r = JSON.parse(wasmDecodeRawBaseN(text, lang.language, lang.wordlist, 0));
    return { prose: text, body: text, trailer: '', payloadWords: r.payload_words || [], encrypted: false, saltHex: '' };
  } catch { return { prose: text, body: text, trailer: '', payloadWords: [], encrypted: false, saltHex: '' }; }
}

// Decode the authenticated "<body> — <attribution>" form. GCM verifies the tag,
// so a wrong credential or any tampering throws rather than returning garbage.
async function aeadDecodeMessage(body, trailer, cred) {
  // attribution (Latin) -> plumbing bytes (lowercased so capitalization is ignored)
  const tR = JSON.parse(wasmDecodeRawBaseN(trailer.toLowerCase(), 'latin', 'default', AEAD_TRAILER_LEN));
  if (tR.error) throw new Error(tR.error);
  const tb = fromHex(tR.decoded_hex || '');
  if (tb.length < AEAD_TRAILER_LEN) throw new Error('bad attribution trailer');
  const field0 = (tb[0] << 8) | tb[1];
  const flag = field0 >> 14;
  const ctlen = field0 & AEAD_MAX_CTLEN;
  const salt = tb.subarray(2, 2 + AEAD_SALT_LEN);
  const tag = tb.subarray(2 + AEAD_SALT_LEN, AEAD_TRAILER_LEN);

  // body prose -> ciphertext, in its detected language
  const lang = msgLangById(detectLang(body));
  const bR = JSON.parse(wasmDecodeRawBaseN(body, lang.language, lang.wordlist, ctlen));
  if (bR.error) throw new Error(bR.error);
  const ct = fromHex(bR.decoded_hex || '').subarray(0, ctlen);
  if (!ct.length) throw new Error('empty ciphertext');
  if (!hasCred(cred)) { const e = new Error('decryption key required'); e.needsKey = true; e.needsPassphrase = true; throw e; }

  const { key, nonce } = await deriveKeyNonce(cred, salt);
  const sealed = new Uint8Array(ct.length + AEAD_TAG_LEN);
  sealed.set(ct, 0);
  sealed.set(tag, ct.length);
  let message;
  try {
    const plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, tagLength: AEAD_TAG_BITS }, key, sealed));
    message = TD.decode(await expand(plain, flag));
  } catch (e) {
    throw new Error('Could not decrypt — wrong key/passphrase, or the message was tampered with.');
  }
  return {
    message, prose: body + EMDASH + trailer, header: null,
    payloadWords: (bR.payload_words || []).concat(tR.payload_words || []),
    langId: lang.id, encrypted: true, authenticated: true,
  };
}
