// crypto.js — Dateiformat und Schlüssel (WebCrypto + Argon2id aus dem gebündelten hash-wasm). Exportiert window.AusgabenCrypto.
// Seit v2.0 (Port aus Sachwert-Tresor v3.0–v3.12, dort Format AISV2): Argon2id(Passwort) = KEK verpackt einen zufälligen Datenschlüssel (DEK),
// der DEK verschlüsselt den Inhalt. Der Fingerabdruck-Slot verpackt DENSELBEN DEK unter einem Zufallsschlüssel, den nur der Android-Keystore
// nach einem Fingerabdruck herausgibt. Die AAD bindet magic/ver/KDF-Parameter/Salt + Rolle (wrap|body|bio): ein veränderter Kopf oder eine
// vertauschte Rolle macht das Entschlüsseln unmöglich. Der Lesepfad AIAX1 (PBKDF2-SHA256, bis v1.13) bleibt für immer — alte Tresore und
// .vault-Backups müssen aufgehen; geschrieben wird nur noch AIAX2. Invarianten: AUDIT-INVARIANTEN.md (Abschnitt v2.0), BIO-INVARIANTEN.md.
(function () {
  'use strict';
  const enc = new TextEncoder(), dec = new TextDecoder();

  function bufToB64(buf) {
    let b = ''; const u = new Uint8Array(buf);
    for (let i = 0; i < u.length; i++) b += String.fromCharCode(u[i]);
    return btoa(b);
  }
  function b64ToBuf(b64) {
    const s = atob(b64); const u = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
    return u.buffer;
  }

  /* ---------- Lesepfad AIAX1 (PBKDF2-SHA256 600.000 → AES-256-GCM, bis v1.13) — NIE ENTFERNEN ----------
     Nur noch lesen: nicht umgestellte Tresore und alte .vault-Backups. Einen Schreibpfad für AIAX1 gibt es seit v2.0 nicht mehr.
     Die Iterationszahl ist fest — Werte aus der Datei werden nur verglichen, nie zur Ableitung benutzt (Audit run-2 F9). */
  const ITER = 600000;
  async function deriveKey(pass, salt) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: ITER, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']
    );
  }
  // {iv, ct} + key → Klartext (String). Wirft OperationError bei falschem Schlüssel (GCM-Tag); das JSON prüft der Aufrufer
  // (entschlüsselt, aber kein JSON = Inhalt beschädigt, kein Fehlversuch — Tresor run-12 e-2).
  async function decryptLegacy(lg, key) {
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: lg.iv }, key, lg.ct);
    return dec.decode(pt);
  }

  /* === VAULT-FORMAT BEGIN === */
  const MAGIC = 'AIAX2', FILE_VER = 1;
  const KDF_DEFAULT = { m: 65536, t: 3, p: 1 };                                   // 64 MiB, 3 Durchgänge — fest wie Sachwert-Tresor (Nutzer 05.12.2026)
  const KDF_BOUNDS = { mMin: 8192, mMax: 262144, tMin: 1, tMax: 16, pMin: 1, pMax: 4, budget: 786432 };
  const MAX_FILE_BYTES = 8 * 1024 * 1024;                                         // = RESTORE_MAX_BYTES in app.js; localStorage fasst ohnehin weniger
  function rand(n) { return crypto.getRandomValues(new Uint8Array(n)); }
  function b64Bytes(s) { if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) return null; try { return new Uint8Array(b64ToBuf(s)); } catch (_) { return null; } }
  function passBytes(p) { return enc.encode(String(p).normalize('NFKC')); }    // NFKC: dasselbe Passwort, gleich getippt, ergibt denselben Schlüssel
  function kdfOk(k) {
    const B = KDF_BOUNDS;
    return !!k && Number.isInteger(k.m) && Number.isInteger(k.t) && Number.isInteger(k.p)
      && k.m >= B.mMin && k.m <= B.mMax && k.t >= B.tMin && k.t <= B.tMax && k.p >= B.pMin && k.p <= B.pMax && k.m * k.t <= B.budget;
  }
  function aad(kdf, role) { return enc.encode(`${MAGIC}|${FILE_VER}|argon2id|${kdf.m}|${kdf.t}|${kdf.p}|${bufToB64(kdf.salt)}|${role}`); }
  async function argon2Raw(pass, kdf) {
    if (!kdfOk(kdf)) throw new Error('kdfbounds');
    const hw = window.hashwasm;
    if (!hw || typeof hw.argon2id !== 'function') throw new Error('noargon2');
    const raw = await hw.argon2id({ password: pass, salt: kdf.salt, parallelism: kdf.p, iterations: kdf.t, memorySize: kdf.m, hashLength: 32, outputType: 'binary' });
    if (pass instanceof Uint8Array) pass.fill(0);
    return raw;
  }
  async function deriveKek(pass, kdf) {
    const raw = await argon2Raw(pass, kdf);
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['wrapKey', 'unwrapKey']);
    raw.fill(0); return key;
  }
  function newDek() { return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']); }
  // Rolle 'wrap' = Passwort-Slot in der Datei; 'bio' = Fingerabdruck-Slot (liegt außerhalb der Datei, hängt aber am selben Kopf).
  async function wrapDek(dek, kek, kdf, role) { const iv = rand(12); const ct = new Uint8Array(await crypto.subtle.wrapKey('raw', dek, kek, { name: 'AES-GCM', iv, additionalData: aad(kdf, role || 'wrap') })); return { iv, ct }; }
  function unwrapDek(wrap, kek, kdf, extractable, role) { return crypto.subtle.unwrapKey('raw', wrap.ct, kek, { name: 'AES-GCM', iv: wrap.iv, additionalData: aad(kdf, role || 'wrap') }, { name: 'AES-GCM', length: 256 }, !!extractable, ['encrypt', 'decrypt']); }
  /* Fingerabdruck-Slot: 32 Byte Zufall (nur der Android-Keystore gibt sie nach dem Fingerabdruck heraus) werden als nicht extrahierbarer
     Wrap-Schlüssel importiert; der Blob {iv,ct,w,wi,k} liegt unter 'ai-ausgaben-bio' und wird NIE exportiert.
     w = b64 des Passwort-Wrap-Ciphertexts, wi = b64 der Wrap-IV, k = KDF-Kopf als AAD-Zeichenkette der Rolle wrap (Tresor v3.2/v3.12):
     der Fingerabdruck übernimmt den wrap der Datei nur, wenn alle drei passen — sonst könnte ein manipulierter wrap per Fingerabdruck-Sitzung
     still weitergeschrieben werden, und ein veränderter Kopf löschte den Slot, statt ehrlich „passt nicht“ zu melden. */
  function bioKey(raw) { if (!(raw instanceof Uint8Array) || raw.length !== 32) throw new Error('biokey'); return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['wrapKey', 'unwrapKey']); }
  function parseBioBlob(raw) {
    if (typeof raw !== 'string' || raw.length > 512) return null;
    let o; try { o = JSON.parse(raw); } catch (_) { return null; }
    if (!o || typeof o !== 'object') return null;
    const iv = b64Bytes(o.iv), ct = b64Bytes(o.ct), w = b64Bytes(o.w), wi = b64Bytes(o.wi);
    if (!(iv && iv.length === 12 && ct && ct.length === 48 && w && w.length === 48 && wi && wi.length === 12)) return null;
    if (typeof o.k !== 'string' || !o.k || o.k.length > 200) return null;   // neu im Tracker: jeder Slot trägt wi und k (keine Altslots)
    return { iv, ct, w: o.w, wi: o.wi, k: o.k };
  }
  function serializeBioBlob(blob, wrap, kdf) {
    if (!(wrap && wrap.ct instanceof Uint8Array && wrap.ct.length === 48 && wrap.iv instanceof Uint8Array && wrap.iv.length === 12) || !kdf) throw new Error('bioblob');
    return JSON.stringify({ iv: bufToB64(blob.iv), ct: bufToB64(blob.ct), w: bufToB64(wrap.ct), wi: bufToB64(wrap.iv), k: dec.decode(aad(kdf, 'wrap')) });
  }
  // Passt der Passwort-Slot der Datei (Ciphertext, IV, KDF-Kopf) zum Fingerabdruck-Blob?
  function bioWrapOk(blob, wrap, kdf) { return !!blob && !!wrap && !!kdf && blob.w === bufToB64(wrap.ct) && blob.wi === bufToB64(wrap.iv) && blob.k === dec.decode(aad(kdf, 'wrap')); }
  async function encryptBody(obj, dek, kdf) { const iv = rand(12); const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(kdf, 'body') }, dek, enc.encode(JSON.stringify(obj)))); return { iv, ct }; }
  async function decryptBody(body, dek, kdf) { const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.iv, additionalData: aad(kdf, 'body') }, dek, body.ct); return JSON.parse(dec.decode(pt)); }
  function serializeFile(kdf, wrap, body) {
    return JSON.stringify({ magic: MAGIC, ver: FILE_VER,
      kdf: { name: 'argon2id', m: kdf.m, t: kdf.t, p: kdf.p, salt: bufToB64(kdf.salt) },
      wrap: { iv: bufToB64(wrap.iv), ct: bufToB64(wrap.ct) },
      body: { iv: bufToB64(body.iv), ct: bufToB64(body.ct) } });
  }
  // Prüft Struktur und Grenzen VOR jeder Ableitung. Liefert {kdf, wrap, body} (AIAX2) oder {legacy:true, salt, iv, ct} (AIAX1).
  // Wirft Error('format'|'newer'|'kdfbounds'|'toolarge'). Werte aus der Datei werden nur verglichen bzw. innerhalb der Grenzen benutzt.
  function parseFile(raw) {
    if (typeof raw !== 'string') throw new Error('format');
    if (raw.length > MAX_FILE_BYTES) throw new Error('toolarge');
    let f; try { f = JSON.parse(raw); } catch (_) { throw new Error('format'); }
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('format');
    // Vorwärts-Weiche (Audit run-2 F9): höhere AIAX-Nummer = Datei aus einer neueren App → „neuere Version“ statt „falsches Passwort“
    const m = typeof f.magic === 'string' && /^AIAX(\d{1,4})$/.exec(f.magic);
    if (m && Number(m[1]) > 2) throw new Error('newer');
    if (f.magic === 'AIAX1') return parseLegacy(f);
    if (f.magic !== MAGIC) throw new Error('format');
    if (f.ver !== FILE_VER) throw new Error((Number.isInteger(f.ver) && f.ver > FILE_VER) ? 'newer' : 'format');
    const k = f.kdf; if (!k || typeof k !== 'object' || k.name !== 'argon2id') throw new Error('format');
    const kdf = { m: k.m, t: k.t, p: k.p, salt: b64Bytes(k.salt) };
    if (!kdf.salt || kdf.salt.length !== 16) throw new Error('format');
    if (!kdfOk(kdf)) throw new Error('kdfbounds');
    const wrap = { iv: b64Bytes(f.wrap && f.wrap.iv), ct: b64Bytes(f.wrap && f.wrap.ct) };
    const body = { iv: b64Bytes(f.body && f.body.iv), ct: b64Bytes(f.body && f.body.ct) };
    if (!wrap.iv || wrap.iv.length !== 12 || !wrap.ct || wrap.ct.length !== 48) throw new Error('format');
    if (!body.iv || body.iv.length !== 12 || !body.ct || body.ct.length < 16) throw new Error('format');
    return { kdf, wrap, body };
  }
  // AIAX1 (bis v1.13): {iv, ct, salt, magic, kdf, iter}. Die App schrieb immer 16 Byte Salt, 12 Byte IV, PBKDF2-SHA256 mit 600.000 (F9/F10).
  function parseLegacy(f) {
    if ((f.kdf !== undefined && f.kdf !== 'PBKDF2-SHA256') || (f.iter !== undefined && f.iter !== ITER)) throw new Error('format');
    if (['iv', 'ct', 'salt'].some(x => typeof f[x] !== 'string' || !f[x])) throw new Error('format');
    const salt = b64Bytes(f.salt), iv = b64Bytes(f.iv), ct = b64Bytes(f.ct);
    if (!salt || salt.length < 16 || !iv || iv.length !== 12 || !ct || ct.length < 16) throw new Error('format');
    return { legacy: true, salt, iv, ct };
  }
  /* === VAULT-FORMAT END === */

  // Argon2-Vorabprüfung (Known-Answer-Test, ~10 ms, Muster Sachwert-Tresor): fehlt hash-wasm oder rechnet es falsch, wird NICHTS am Tresor
  // angefasst und der Sperrbildschirm sagt warum — statt eines „falschen Passworts“, das nach Datenverlust aussieht. Wert am 05.12.2026 mit
  // hash-wasm 4.12.0 berechnet; dieselbe Bibliothek lieferte dabei den bekannten Prüfwert des Sachwert-Tresors.
  const KAT_HEX = 'c3c37c82cfcceaae6f7ab687d87ab37768efa956cb85fc82e7966d4288014ab4';
  let argonReady = null;
  function argonCheck() {
    if (!argonReady) argonReady = (async () => {
      try {
        const raw = await argon2Raw(enc.encode('ausgaben-tracker-kat'), { m: 8192, t: 1, p: 1, salt: enc.encode('ausgaben-tracker') });
        return Array.from(raw, b => b.toString(16).padStart(2, '0')).join('') === KAT_HEX;
      } catch (_) { return false; }
    })();
    return argonReady;
  }

  // Nicht eingefroren: die Prüfsuiten bremsen einzelne Funktionen (deriveKek, encryptBody) gezielt, um Sperren und Wettläufe zu messen.
  window.AusgabenCrypto = {
    ITER, bufToB64, b64ToBuf, deriveKey, decryptLegacy,
    MAGIC, FILE_VER, KDF_DEFAULT, KDF_BOUNDS, MAX_FILE_BYTES, rand, b64Bytes, passBytes, kdfOk, aad, argon2Raw, deriveKek, newDek, wrapDek, unwrapDek,
    bioKey, parseBioBlob, serializeBioBlob, bioWrapOk, encryptBody, decryptBody, serializeFile, parseFile, argonCheck
  };
})();
