// local-api.js — Offline-Backend. Ersetzt das Express-Backend hinter identischer
// apiFetch(method, path, body)-Signatur. Hält den entschlüsselten VAULT in-memory,
// persistiert ihn als EINEN verschlüsselten Blob in localStorage. Kein Server, kein Konto.
//
// Aggregations- und CSV-Logik 1:1 aus server.js portiert.
// Exportiert window.LocalDB (Auth + Backup + CSV) und window.apiFetch (Daten-Router).
(function () {
  'use strict';
  const C = window.AusgabenCrypto;
  const LS_KEY = 'ai-ausgaben-vault';
  // Dateiformat: AIAX2 seit v2.0 (Argon2id + Datenschlüssel, crypto.js), AIAX1 bis v1.13 (PBKDF2, nur noch gelesen und beim Öffnen umgestellt)

  // Standard-Kategorien in der Sprache, die beim Einrichten aktiv ist (Bestandsdaten bleiben unverändert).
  // Die Auffang-Kategorie (letzter Eintrag) nimmt Einträge gelöschter Kategorien auf.
  const DEFAULT_CATEGORIES = {
    de: ['Wohnen', 'Abos', 'Lebensmittel', 'Versicherungen', 'Transport', 'Freizeit', 'Gesundheit', 'Sonstiges'],
    en: ['Housing', 'Subscriptions', 'Groceries', 'Insurance', 'Transport', 'Leisure', 'Health', 'Other']
  };
  const FALLBACK_CATEGORY = { de: 'Sonstiges', en: 'Other' };
  // Einnahmen (seit v1.12, nur einmalige): eigene Kategorienliste mit eigener Auffang-Kategorie. Namen bleiben über BEIDE
  // Listen eindeutig (case-insensitiv) — Umbenennen/Löschen ziehen Einträge über den Namen nach und dürfen nie die falsche Liste treffen.
  const DEFAULT_INCOME_CATEGORIES = {
    de: ['Gehalt', 'Nebeneinkünfte', 'Erstattungen', 'Sonstige Einnahmen'],
    en: ['Salary', 'Side income', 'Refunds', 'Other income']
  };
  const FALLBACK_INCOME = { de: 'Sonstige Einnahmen', en: 'Other income' };
  const kindOf = k => k === 'income' ? 'income' : 'expense';   // alles außer 'income' ist eine Ausgabe (Altdaten ohne Feld)
  const defaultsOf = kind => (kind === 'income' ? DEFAULT_INCOME_CATEGORIES : DEFAULT_CATEGORIES);
  const fallbackOf = kind => (kind === 'income' ? FALLBACK_INCOME : FALLBACK_CATEGORY);
  // ohne Rücksicht auf Groß-/Kleinschreibung, wie die Dubletten-Prüfung (R2: „sonstige einnahmen“ wurde sonst nicht erkannt)
  const isFallbackName = (kind, n) => { const l = String(n).toLowerCase(); return l === fallbackOf(kind).de.toLowerCase() || l === fallbackOf(kind).en.toLowerCase(); };
  // Tresor-Format: 2 seit v1.12 (Feld kind an Einträgen und Kategorien). Ein Tresor/Backup mit höherer Version stammt aus einer
  // neueren App — ablehnen statt dessen unbekannte Felder still wegzuwerfen (so zeigte v1.11 Einnahmen als Ausgaben).
  const VAULT_VERSION = 2;
  function currentLang() { return (window.I18N && window.I18N.lang === 'en') ? 'en' : 'de'; }
  // Auffang-Name einer Art aus einer Kategorienliste: vorhandene Auffang-Kategorie derselben Art (DE oder EN), sonst der Sprach-Standard —
  // aber nie ein Name, der der ANDEREN Art gehört (Review v1.12 N3), dann die erste Kategorie der eigenen Art.
  function fallbackIn(cats, kind) {
    kind = kindOf(kind);
    const own = cats.filter(c => c.kind === kind).map(c => c.name);
    const hit = own.find(n => isFallbackName(kind, n));
    if (hit) return hit;
    const std = fallbackOf(kind)[currentLang()];
    const taken = cats.some(c => c.kind !== kind && c.name.toLowerCase() === std.toLowerCase());
    return taken && own.length ? own[0] : std;
  }
  function fallbackCategory(kind) { return fallbackIn((VAULT && VAULT.categories) || [], kind); }
  // Wohin Einträge wandern, wenn Kategorie `excludeId` gelöscht wird: Auffang-Kategorie derselben Art, sonst die erste verbleibende dieser Art
  function deleteTarget(excludeId) {
    const src = VAULT.categories.find(c => c.id === excludeId);
    const kind = src ? src.kind : 'expense';
    const rest = VAULT.categories.filter(c => c.id !== excludeId && c.kind === kind);
    const fb = rest.find(c => isFallbackName(kind, c.name));
    return fb ? fb.name : (rest[0] ? rest[0].name : fallbackOf(kind)[currentLang()]);
  }

  // Einstellungen im Tresor (wandern mit dem Backup). autolock in Minuten, 0 = aus.
  const AUTOLOCK_CHOICES = [0, 1, 5, 15, 30];
  const SETTINGS_DEFAULT = { autolock: 5 };

  // In-memory Sitzungs-State (nie persistiert außer als verschlüsselter Blob). Seit v2.0 (AIAX2): DEK = Datenschlüssel (nicht extrahierbar),
  // KDF = {m,t,p,salt} der Datei, WRAP = {iv,ct} des Passwort-Slots. DEK, KDF und WRAP gehören zu EINER Schlüsselgeneration und werden nur
  // gemeinsam in EINEM synchronen Schritt getauscht (erst lokal ableiten und verpacken, dann zuweisen). KDF und WRAP sind unveränderlich:
  // eine neue Generation ist immer ein NEUES Objekt — persist() vergleicht Objektreferenzen (Tresor-Invariante, NICHT rückbauen).
  let DEK = null, KDF = null, WRAP = null, VAULT = null;
  // Sperr-Generation (Audit run-2 F2): lock() zählt hoch. unlock/setup/restoreVault merken sie VOR der Schlüsselableitung und übernehmen
  // danach nur, wenn sie gleich geblieben ist — eine Sperre während der Ableitung (oder ein zweites Enter) wurde sonst Sekunden später überschrieben.
  let GEN = 0;
  // Fortgesetzte Fixkosten dieser Sitzung: ID des alten, pausierten Postens → ID der Fortsetzung (Release-Audit R3 M1). Nur im Arbeitsspeicher.
  const RESUMED = new Map();

  function emptyVault(lang) {
    const l = lang || currentLang();
    return {
      version: VAULT_VERSION,
      expenses: [],      // Ausgaben UND Einnahmen (seit v1.12), unterschieden über kind
      fixedCosts: [],
      liabilities: [],   // Verbindlichkeiten (seit v1.6): offene Schulden/Zahlungen zum Abhaken
      categories: [
        ...DEFAULT_CATEGORIES[l].map(name => ({ id: uuid(), name, kind: 'expense' })),
        ...DEFAULT_INCOME_CATEGORIES[l].map(name => ({ id: uuid(), name, kind: 'income' }))
      ],
      settings: Object.assign({}, SETTINGS_DEFAULT)
    };
  }

  // Heutiges Datum in LOKALER Zeit (toISOString wäre UTC: in Berlin zwischen 0 und 2 Uhr „gestern",
  // in Amerika abends schon „morgen" — Audit run-1 #3).
  function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function uuid() { return crypto.randomUUID(); }

  // ── Validierungs-Primitive (gemeinsam für sanitizeVault UND die Routen — Audit run-1:
  //    was eine Route annimmt, muss den nächsten Entsperr-Lauf unverändert überleben) ──
  // Strikt: nur echte Zahlen / sauber-numerische Strings. "999<svg…>" → 0 (nicht 999). Kein parseFloat.
  const num = x => { const n = typeof x === 'number' ? x : (typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN); return isFinite(n) ? n : 0; };
  // Steuerzeichen (außer Tab/Zeilenumbruch) und Bidi-Steuerzeichen raus (Audit run-2 F8): ein führendes NUL umging den CSV-Formelschutz,
  // CR/NUL in Kategorienamen wurden im HTML-Attribut zu LF/U+FFFD (verwaiste Kategorie), RLO drehte die Kennzeile der Löschrückfrage um.
  const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;
  const str = (x, max) => typeof x === 'string' ? x.replace(CTRL, '').slice(0, max) : '';
  // Einzeilig (Namen, Kategorien): Zeilenumbrüche/Tabs werden Leerzeichen. Kategorie IMMER trim → kürzen → trim, in Sanitizer UND Routen
  // gleich (Audit run-2: Kategorie trim→slice, Eintrag slice→trim — bei einem Leerzeichen an Stelle 60 passten beide nicht mehr zusammen).
  const line = (x, max) => str(typeof x === 'string' ? x.replace(/[\r\n\t]+/g, ' ') : x, 4 * max).trim().slice(0, max).trim();
  const catStr = x => line(x, 60);
  // Nur echte Kalenderdaten YYYY-MM-DD (Audit run-1 #11: „2026-13-45" passierte die alte Regex und wurde
  // zum unsichtbaren Geist, „2026-02-30" rutschte in den März).
  const dateOrNull = x => {
    if (typeof x !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(x)) return null;
    const s = x.slice(0, 10);
    const d = new Date(s + 'T00:00:00Z');
    return (!isNaN(d) && d.toISOString().slice(0, 10) === s) ? s : null;
  };
  const idStr = x => (typeof x === 'string' && /^[0-9a-zA-Z-]{1,64}$/.test(x)) ? x : uuid();
  const AMOUNT_MAX = 1e12;
  // Betrag aus einer Route: endlich, nicht negativ, gedeckelt — sonst err.badAmount
  const routeAmount = x => {
    const n = typeof x === 'number' ? x : (typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN);
    if (!isFinite(n) || n < 0 || n > AMOUNT_MAX) err('err.badAmount');
    return n;
  };

  // ── Persistenz ────────────────────────────────────────────────────────────
  // Fehlermeldungen sind i18n-Schlüssel (err.*) — app.js übersetzt sie über tErr().
  // Schlüsselgeneration VOR dem await pinnen und danach prüfen: ein lock()/Restore während des
  // Verschlüsselns darf nie einen Blob mit fremdem Kopf schreiben (Audit run-1 #12, latent).
  // Hat ein Passwortwechsel DEK/KDF/WRAP währenddessen getauscht (VAULT gleich), mit der neuen Generation neu speichern.
  // Einziger Schreibpfad: persist() schreibt ausschließlich AIAX2 — kein Weg erzeugt noch das Alt-Format (seit v2.0).
  async function persist() {
    const dek = DEK, kdf = KDF, wrap = WRAP, vault = VAULT;
    if (!dek || !kdf || !wrap || !vault) throw new Error('err.locked');
    const body = await C.encryptBody(vault, dek, kdf);
    if (!DEK || VAULT !== vault) throw new Error('err.locked');
    if (DEK !== dek || KDF !== kdf || WRAP !== wrap) return persist();
    localStorage.setItem(LS_KEY, C.serializeFile(kdf, wrap, body));
  }

  function hasVault() { return !!localStorage.getItem(LS_KEY); }
  // Liegt noch ein Tresor im Alt-Format (AIAX1) im Speicher? Nur für die Knopfbeschriftung „Verschlüsselung wird umgestellt…“.
  function isLegacy() { try { const f = C.parseFile(localStorage.getItem(LS_KEY) || ''); return !!f.legacy; } catch (_) { return false; } }
  function isUnlocked() { return !!(DEK && VAULT); }

  // ── Fehlerzuordnung beim Öffnen (Muster Sachwert-Tresor Audit run-4 / v3.12) ──
  // Nur ein gescheitertes AES-GCM-AUSPACKEN des Datenschlüssels (bzw. im Alt-Format das Entschlüsseln) heißt „falsches Passwort“ —
  // nur das zählt in der Fehlversuchs-Bremse (app.js). Scheitert der Inhalt NACH gelungenem Auspacken (GCM-Tag, JSON, Form), ist die Datei
  // beschädigt oder verändert (err.fileBody). Argon2 ohne Speicher (RangeError/RuntimeError) → err.kdfFailed, fehlendes oder falsch
  // rechnendes hash-wasm → err.noArgon2, Grenzen → err.fileBounds, neueres Format → err.newerVault. Keiner davon ist ein Fehlversuch.
  const FILE_ERR = { format: 'err.badBackup', newer: 'err.newerVault', kdfbounds: 'err.fileBounds', toolarge: 'err.fileLarge', noargon2: 'err.noArgon2' };
  const fileErr = e => new Error(FILE_ERR[e && e.message] || 'err.badBackup');
  const kdfErr = e => new Error(e && FILE_ERR[e.message] && e.message !== 'format' ? FILE_ERR[e.message] : 'err.kdfFailed');
  const isWrongPass = e => !!e && e.name === 'OperationError';
  const newKdf = () => ({ m: C.KDF_DEFAULT.m, t: C.KDF_DEFAULT.t, p: C.KDF_DEFAULT.p, salt: C.rand(16) });
  async function needArgon() { if (!(await C.argonCheck())) throw new Error('err.noArgon2'); }
  // leeres Passwort nie ableiten (Runde 2 F2): an jedem API-Weg dieselbe Meldung „Pflichtfelder fehlen“ statt „Argon2 fehlgeschlagen“
  async function kekFor(password, kdf) { if (!password) throw new Error('err.required'); try { return await C.deriveKek(C.passBytes(password), kdf); } catch (e) { throw kdfErr(e); } }
  // Inhalt nach gelungenem Entschlüsseln: ein Objekt; die Listen, falls vorhanden, als Listen — sonst „Inhalt beschädigt“ (Tresor a-H1).
  function checkContent(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('err.fileBody');
    if (['expenses', 'fixedCosts', 'liabilities', 'categories'].some(k => v[k] !== undefined && !Array.isArray(v[k]))) throw new Error('err.fileBody');
    return v;
  }

  // Tresor-Text öffnen (lokaler Speicher wie Backup-Datei). Struktur + Grenzen VOR jeder Ableitung (parseFile).
  // AIAX2 → {legacy:false, vault, dek, kdf, wrap, dekX}; AIAX1 → {legacy:true, vault}. wantX: zusätzlich ein EXTRAHIERBARER DEK-Handle,
  // nur zum Neu-Bewaffnen des Fingerabdruck-Slots nach einem Neustart (app.js lässt ihn danach fallen).
  async function openText(raw, password, wantX) {
    let f; try { f = C.parseFile(raw); } catch (e) { throw fileErr(e); }
    if (!password) throw new Error('err.required');   // Runde 2 F2: auch im Alt-Zweig
    if (f.legacy) {
      // Lesepfad Alt-Format — nie entfernen: alte .vault-Backups und nicht umgestellte Tresore hängen daran.
      const key = await C.deriveKey(password, f.salt);
      let txt; try { txt = await C.decryptLegacy(f, key); } catch (e) { throw new Error(isWrongPass(e) ? 'err.wrongPass' : 'err.badBackup'); }
      let v; try { v = JSON.parse(txt); } catch (_) { throw new Error('err.fileBody'); }   // entschlüsselt, aber kein JSON: Passwort richtig, Inhalt beschädigt
      return { legacy: true, vault: checkContent(v) };
    }
    const kek = await kekFor(password, f.kdf);
    let dek; try { dek = await C.unwrapDek(f.wrap, kek, f.kdf, false); } catch (e) { throw isWrongPass(e) ? new Error('err.wrongPass') : kdfErr(e); }   // Sitzungsschlüssel nicht extrahierbar
    const dekX = wantX ? await C.unwrapDek(f.wrap, kek, f.kdf, true) : null;
    // Der Schlüssel ist ausgepackt = Passwort richtig. Scheitert jetzt der Inhalt, ist die Datei verändert oder beschädigt — kein Fehlversuch.
    let v; try { v = await C.decryptBody(f.body, dek, f.kdf); } catch (_) { throw new Error('err.fileBody'); }
    return { legacy: false, vault: checkContent(v), dek, kdf: f.kdf, wrap: f.wrap, dekX };
  }

  // Neue Schlüsselgeneration für einen Inhalt bauen (Einrichten, Umstellung, Wiederherstellen eines Alt-Backups): frischer DEK unter dem KEK,
  // Datei serialisieren und aus dem SERIALISIERTEN Text zurücklesen (parseFile → Auspacken → Entschlüsseln → Vergleich) — erst dann gilt sie.
  async function buildFile(vault, kek, kdf) {
    const dekX = await C.newDek();
    const wrap = await C.wrapDek(dekX, kek, kdf);
    const dek = await C.unwrapDek(wrap, kek, kdf, false);
    const text = C.serializeFile(kdf, wrap, await C.encryptBody(vault, dek, kdf));
    const f = C.parseFile(text);
    const back = await C.decryptBody(f.body, await C.unwrapDek(f.wrap, kek, f.kdf, false), f.kdf);
    if (JSON.stringify(back) !== JSON.stringify(vault)) throw new Error('readback');
    return { text, dek, kdf, wrap };
  }

  // Umstellung AIAX1 → AIAX2 (v2.0, Muster Sachwert-Tresor migrateToV2 + Audit run-4 #1). Der alte Blob ist der einzige lesbare Ciphertext:
  // erst komplett bauen und zurücklesen, dann schreiben. Sicherungskopie des Alt-Blobs unter PRE_KEY nur, wenn Platz ist (Zugabe, nie
  // Vorbedingung — der Read-back ist die eigentliche Sicherung); blockiert sie den etwas größeren neuen Blob, fliegt sie raus und es wird
  // einmal nachgeschrieben. Jeder Fehler lässt den Alt-Blob unverändert stehen. PRE_KEY wird beim nächsten AIAX2-Entsperren, beim
  // Passwortwechsel, Einrichten und Wiederherstellen gelöscht und nie exportiert.
  const PRE_KEY = 'ai-ausgaben-vault-pre2';
  function dropPre() { try { localStorage.removeItem(PRE_KEY); } catch (_) {} }
  // Hinweis „frisches Backup empfohlen“ (Tresor needsFreshBackup): nach der Umstellung oder dem Wiederherstellen eines Alt-Backups liegen nur
  // Backups im alten Format vor. Eigener Marker außerhalb des Tresors (kein neues Tresorfeld, wandert nicht ins Backup), nichts Geheimes darin.
  const FRESH_KEY = 'ai-ausgaben-fresh-backup';
  function setFresh(on) { try { if (on) localStorage.setItem(FRESH_KEY, '1'); else localStorage.removeItem(FRESH_KEY); } catch (_) {} }
  function needsFreshBackup() { try { return localStorage.getItem(FRESH_KEY) === '1'; } catch (_) { return false; } }
  async function migrate(raw, vault, password, g) {
    const kdf = newKdf();
    const kek = await kekFor(password, kdf);
    let n;
    try { n = await buildFile(vault, kek, kdf); } catch (e) { throw new Error('err.migrateFailed'); }
    if (g !== GEN) throw new Error('err.locked');                                       // zwischendurch gesperrt: nichts schreiben
    if (localStorage.getItem(LS_KEY) !== raw) throw new Error('err.migrateFailed');      // Speicher hat sich unter uns geändert
    try { localStorage.setItem(PRE_KEY, raw); } catch (_) { dropPre(); }
    try { localStorage.setItem(LS_KEY, n.text); }
    catch (_) {
      dropPre();
      try { localStorage.setItem(LS_KEY, n.text); } catch (e2) { throw new Error('err.migrateFailed'); }   // zweiter Fehlschlag: Alt-Blob steht unverändert
    }
    return n;
  }

  async function setup(password) {
    if (!password || password.length < 8) throw new Error('err.shortPass');
    await needArgon();
    const g = GEN;
    const kdf = newKdf();
    const kek = await kekFor(password, kdf);
    const wrap = await C.wrapDek(await C.newDek(), kek, kdf);
    const dek = await C.unwrapDek(wrap, kek, kdf, false);                                // Sitzungsschlüssel nicht extrahierbar
    if (g !== GEN) throw new Error('err.locked');
    const v = emptyVault(currentLang());
    DEK = dek; KDF = kdf; WRAP = wrap; VAULT = v;                                        // gemeinsam tauschen (siehe persist)
    try { await persist(); } catch (e) { if (VAULT === v) DEK = KDF = WRAP = VAULT = null; throw e; }   // nichts gespeichert: keine halbe Sitzung
    dropPre(); setFresh(false);
  }

  // Import-Härtung: Vault-Inhalt nach dem Entschlüsseln schema-validieren. Jedes
  // wiederhergestellte Backup läuft hier durch (restoreVaultRaw -> lock -> unlock) —
  // eine präparierte .vault kann so kein HTML/JS in Felder wie amount/date/id schmuggeln.
  function sanitizeVault(v) {
    if (!v || typeof v !== 'object') v = {};
    // Number(): auch "3" oder [3] zählen als neuere Version; NaN (Müll) migriert wie ein Tresor ohne Angabe (Review v1.12, Hinweis).
    // Ein präpariertes Objekt ohne Zahlwert ({toString:1,valueOf:1}) wirft in Number() — dann keine rohe englische Meldung, sondern err.badBackup (R2).
    let ver; try { ver = Number(v.version); } catch (_) { throw new Error('err.badBackup'); }
    if (ver > VAULT_VERSION) throw new Error('err.newerVault');
    const out = emptyVault();
    // Doppelte IDs in einem Backup ließen die UI den falschen Datensatz bearbeiten/löschen
    // (Audit run-1 #5): jede Kollision bekommt eine frische UUID.
    const seenIds = new Set();
    const uniqueId = x => { let id = idStr(x); if (seenIds.has(id)) id = uuid(); seenIds.add(id); return id; };
    const amt = x => Math.min(Math.max(num(x), 0), AMOUNT_MAX);
    // Kategorien ZUERST (seit v1.12): die Auffang-Namen der Einträge hängen von den Listen ab.
    // Name gekappt, id auf UUID-Zeichen (Altdaten ohne id bekommen eine), kind nur 'income'|'expense' (fehlt → Ausgabe),
    // Dubletten (case-insensitiv, über BEIDE Arten) raus
    const seen = new Set();
    const cats = (Array.isArray(v.categories) ? v.categories : [])
      .map(c => typeof c === 'string' ? { name: c } : c)
      .filter(c => c && typeof c === 'object' && typeof c.name === 'string' && catStr(c.name))
      .map(c => ({ id: uniqueId(c.id), name: catStr(c.name), kind: kindOf(c.kind) }))
      .filter(c => { const k = c.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
    // Fehlt eine Art ganz (leerer Tresor, Tresor v1 ohne Einnahme-Kategorien), die Standardliste der aktiven Sprache ergänzen —
    // Namen, die schon (in der anderen Art) vergeben sind, überspringen. Bleibt die Art trotzdem leer (alle Standardnamen belegt), eine
    // Auffang-Kategorie mit Zähler anlegen: jede Art hat immer mindestens eine Kategorie (Review v1.12 N3). Die letzte Kategorie einer Art
    // lässt sich nicht löschen, die Ergänzung greift also nur bei der Migration.
    ['expense', 'income'].forEach(kind => {
      if (cats.some(c => c.kind === kind)) return;
      defaultsOf(kind)[currentLang()].forEach(name => {
        const k = name.toLowerCase();
        if (!seen.has(k)) { seen.add(k); cats.push({ id: uniqueId(), name, kind }); }
      });
      if (cats.some(c => c.kind === kind)) return;
      const base = fallbackOf(kind)[currentLang()];
      let i = 2; while (seen.has((base + ' ' + i).toLowerCase())) i++;
      seen.add((base + ' ' + i).toLowerCase()); cats.push({ id: uniqueId(), name: base + ' ' + i, kind });
    });
    out.categories = cats;
    const fb = fallbackIn(cats, 'expense'), fbInc = fallbackIn(cats, 'income');
    // kind fehlt (Tresor v1) oder unbekannt → Ausgabe; nie eine Einnahme raten
    out.expenses = (Array.isArray(v.expenses) ? v.expenses : []).filter(e => e && typeof e === 'object').map(e => {
      const kind = kindOf(e.kind);
      return {
        id: uniqueId(e.id), kind, name: line(e.name, 200), amount: amt(e.amount),
        category: catStr(e.category) || (kind === 'income' ? fbInc : fb), date: dateOrNull(e.date) || todayISO(), note: str(e.note, 500)
      };
    });
    out.fixedCosts = (Array.isArray(v.fixedCosts) ? v.fixedCosts : []).filter(f => f && typeof f === 'object').map(f => {
      const active = f.active !== false;
      return {
        id: uniqueId(f.id), name: line(f.name, 200), amount: amt(f.amount),
        period: f.period === 'yearly' ? 'yearly' : 'monthly', category: catStr(f.category) || fb,
        note: str(f.note, 500), usage: normalizeUsage(f.usage),
        active,
        // Inaktiv ohne gültiges Datum = null = inaktiv für ALLE Monate (Audit run-1 #6, Nachbesserung v1.7.1:
        // „heute" als Ersatzdatum ließ den Posten in allen Vormonaten weiterzählen)
        deactivatedAt: active ? null : dateOrNull(f.deactivatedAt),
        since: dateOrNull(f.since)                       // fehlend/ungültig = null (aktiv für alle Monate, wie Altdaten)
      };
    });
    // Verbindlichkeiten: gleiche Whitelist-Strenge. done strikt boolean, Datumsfelder
    // (due/doneAt/createdAt) nur als YYYY-MM-DD oder null.
    out.liabilities = (Array.isArray(v.liabilities) ? v.liabilities : []).filter(l => l && typeof l === 'object').map(l => ({
      id: uniqueId(l.id), name: line(l.name, 200), amount: amt(l.amount),
      due: dateOrNull(l.due), note: str(l.note, 500),
      done: l.done === true, doneAt: l.done === true ? dateOrNull(l.doneAt) : null,
      createdAt: dateOrNull(l.createdAt) || todayISO()
    }));
    // Einstellungen: nur bekannte Felder, nur erlaubte Werte. Strikt Zahl — Number(null) wäre 0 = „Aus"
    // (Audit run-1 #7).
    const s = (v.settings && typeof v.settings === 'object') ? v.settings : {};
    out.settings = { autolock: (typeof s.autolock === 'number' && AUTOLOCK_CHOICES.includes(s.autolock)) ? s.autolock : SETTINGS_DEFAULT.autolock };
    return out;
  }

  // ── Entsperren, Sperren, Passwortwechsel ─────────────────────────────────────
  // unlock(password, wantX): AIAX2 öffnen, oder AIAX1 öffnen und sofort umstellen (frischer Salt, Argon2id, Read-back) — beides nur mit
  // funktionierendem Argon2 (ohne wird auch ein Alt-Tresor nicht angefasst). Liefert {migrated, dekX}: dekX nur auf Wunsch (Neu-Bewaffnen nach
  // Neustart), migrated = gerade umgestellt (app.js meldet es und empfiehlt ein frisches Backup).
  async function unlock(password, wantX) {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) throw new Error('err.noVault');
    if (!password) throw new Error('err.required');   // leer: nichts ableiten (hash-wasm wirft sonst, Meldung „Speicher“)
    await needArgon();
    const g = GEN;
    const o = await openText(raw, password, !!wantX);
    if (g !== GEN || VAULT) throw new Error('err.locked');   // währenddessen gesperrt (die Sperre gewinnt, F2) oder schon anders entsperrt
    const vault = sanitizeVault(o.vault);
    if (o.legacy) {
      const n = await migrate(raw, vault, password, g);
      if (g !== GEN) throw new Error('err.locked');  // nach dem Schreiben gesperrt: Datei ist umgestellt, die Sitzung bleibt zu
      DEK = n.dek; KDF = n.kdf; WRAP = n.wrap; VAULT = vault; setFresh(true);
      return { migrated: true, dekX: null };
    }
    DEK = o.dek; KDF = o.kdf; WRAP = o.wrap; VAULT = vault;
    dropPre();                                       // AIAX2 lässt sich öffnen: die Sicherungskopie des Alt-Blobs wird nicht mehr gebraucht
    return { migrated: false, dekX: o.dekX };
  }

  function lock() { GEN++; DEK = null; KDF = null; WRAP = null; VAULT = null; RESUMED.clear(); }

  async function changePassword(oldPw, newPw) {
    if (!isUnlocked()) throw new Error('err.locked');
    if (!oldPw) throw new Error('err.required');   // Runde 2 F2
    await needArgon();
    // 1) aktuelles Passwort gegen den Slot der laufenden Sitzung prüfen (echtes Auspacken, kein Vergleich)
    const old = { DEK, KDF, WRAP };
    try { const k = await C.deriveKek(C.passBytes(oldPw), old.KDF); await C.unwrapDek(old.WRAP, k, old.KDF, false); }
    catch (e) { throw isWrongPass(e) ? new Error('err.wrongCurrentPass') : kdfErr(e); }
    if (!newPw || newPw.length < 8) throw new Error('err.shortPass');
    // 2) Datenschlüssel-Rotation unter dem neuen Passwort (frischer Salt, frischer DEK). Alles erst LOKAL bauen, dann DEK/KDF/WRAP in einem
    //    synchronen Schritt tauschen: ein persist() während Argon2 schriebe sonst einen gemischten Stand (Rück-Querfund Tresor v2.9.1).
    //    Parameter der Datei nur übernehmen, wenn sie mindestens dem Standard entsprechen — ein Backup mit m=8192/t=1 trüge sonst schwache
    //    Parameter in jedes neue Passwort weiter (Tresor Audit run-4, Hinweis 3).
    const strong = old.KDF.m >= C.KDF_DEFAULT.m && old.KDF.t >= C.KDF_DEFAULT.t;
    const kdf = strong ? { m: old.KDF.m, t: old.KDF.t, p: old.KDF.p, salt: C.rand(16) } : newKdf();
    const kek = await kekFor(newPw, kdf);
    const wrap = await C.wrapDek(await C.newDek(), kek, kdf);
    const dek = await C.unwrapDek(wrap, kek, kdf, false);
    // 3) Tausch + Speichern IN der Schreibschlange (Audit run-3 #7): vorher ersetzte das Rückrollen einer gleichzeitigen, gescheiterten Anfrage das
    //    VAULT-Objekt, und der Wechsel brach als „gesperrt“ still ab. Geprüft wird die Schlüsselgeneration, zurückgerollt nach Zustand, nicht nach Meldung.
    await serial(async () => {
      if (!DEK || DEK !== old.DEK || KDF !== old.KDF || WRAP !== old.WRAP) throw new Error('err.locked');   // gesperrt, ersetzt oder schon gewechselt
      DEK = dek; KDF = kdf; WRAP = wrap;
      try { await persist(); }
      catch (e) {
        // Speicher hält weiter den Blob mit dem alten Passwort — RAM passend zurück, solange noch unsere Generation gilt
        if (DEK === dek && KDF === kdf && WRAP === wrap) { DEK = old.DEK; KDF = old.KDF; WRAP = old.WRAP; }
        throw e;
      }
    });
    dropPre();                                       // Sicherungskopie trüge noch das alte Passwort
  }

  // ── Fingerabdruck-Slot (v2.0, Port Sachwert-Tresor v3.0–v3.12; Oberfläche und Plugin-Aufrufe in app.js) ──
  // Kopf der Datei der laufenden Sitzung: {kdf, wrap} — nichts Geheimes (steht so in der Datei), gebraucht zum Binden des Slots.
  function session() { return (DEK && VAULT) ? { kdf: KDF, wrap: WRAP } : null; }
  // Kopf der GESPEICHERTEN Datei (Sperrbildschirm, vor dem Fingerabdruck-Dialog): {kdf, wrap} oder Fehler (err.*).
  function fileHead() {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) throw new Error('err.noVault');
    let f; try { f = C.parseFile(raw); } catch (e) { throw fileErr(e); }
    if (f.legacy) throw new Error('err.badBackup');   // ein Slot entsteht nur in einer AIAX2-Sitzung — praktisch unerreichbar
    return { kdf: f.kdf, wrap: f.wrap };
  }
  // Aktivieren braucht das Passwort: liefert den EINZIGEN extrahierbaren DEK-Handle (nur zum Verpacken unter dem Fingerabdruck-Schlüssel, danach
  // fallen lassen) samt Kopf der Sitzung. Der Sitzungs-DEK bleibt nicht extrahierbar. err.wrongCurrentPass / err.kdfFailed / err.locked.
  async function bioMaterial(password) {
    if (!isUnlocked()) throw new Error('err.locked');
    if (!password) throw new Error('err.required');   // Runde 2 F2
    await needArgon();
    const vault = VAULT, kdf = KDF, wrap = WRAP;
    let dekX;
    try { const kek = await C.deriveKek(C.passBytes(password), kdf); dekX = await C.unwrapDek(wrap, kek, kdf, true); }
    catch (e) { throw isWrongPass(e) ? new Error('err.wrongCurrentPass') : kdfErr(e); }
    if (VAULT !== vault || KDF !== kdf || WRAP !== wrap) throw new Error('err.locked');   // gesperrt oder Passwort gewechselt
    return { dekX, kdf, wrap };
  }
  // Entsperren mit dem Fingerabdruck: secret = 32 Byte aus dem Keystore (app.js nullt sie danach), blob = geparster Slot (parseBioBlob).
  // Gleicher Abschluss wie das Passwort (GEN, Sanitizer). Wirft 'bio.wrapMismatch' (Slot gehört nicht zu dieser Datei — Blob bleibt),
  // 'bio.invalid' (Slot packt nicht aus — app.js verwirft ihn), err.fileBody (Inhalt nach gelungenem Auspacken kaputt — Slot bleibt),
  // err.newerVault, err.locked. Die Fehlversuchs-Bremse zählt hier nichts (Android hat einen eigenen Biometrie-Lockout).
  async function unlockBio(blob, secret, g0) {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) throw new Error('err.noVault');
    const g = typeof g0 === 'number' ? g0 : GEN;
    let f; try { f = C.parseFile(raw); } catch (e) { throw fileErr(e); }
    if (f.legacy) throw new Error('err.badBackup');
    if (!C.bioWrapOk(blob, f.wrap, f.kdf)) throw new Error('bio.wrapMismatch');   // fremder/veränderter Passwort-Slot (ct, iv oder Kopf): nie übernehmen
    let dek;
    try { const key = await C.bioKey(secret); dek = await C.unwrapDek(blob, key, f.kdf, false, 'bio'); }
    catch (_) { throw new Error('bio.invalid'); }
    let v; try { v = await C.decryptBody(f.body, dek, f.kdf); } catch (_) { throw new Error('err.fileBody'); }   // Slot hat ausgepackt: Datei verändert, Slot bleibt
    if (g !== GEN || VAULT) throw new Error('err.locked');   // zwischendurch gesperrt oder anders entsperrt — VOR dem Sanitizer (RegExp-Reste, run-3)
    const vault = sanitizeVault(checkContent(v));
    DEK = dek; KDF = f.kdf; WRAP = f.wrap; VAULT = vault;
    dropPre();
  }
  // Sperr-Generation für app.js (ein Fingerabdruck-Vorgang merkt sie VOR dem Dialog: eine Sperre währenddessen gewinnt)
  function gen() { return GEN; }

  // ── Backup / Restore (.vault-Datei = der verschlüsselte Blob selbst) ────────
  function exportVaultRaw() { return localStorage.getItem(LS_KEY) || ''; }
  function backupDone() { setFresh(false); }

  // Strukturprüfung einer Backup-Datei (vor der Passwortabfrage, ohne Ableitung): wirft err.badBackup / err.newerVault / err.fileBounds / err.fileLarge
  function checkBackup(content) { try { C.parseFile(String(content)); } catch (e) { throw fileErr(e); } return true; }

  // Backup übernehmen — ERST mit dem Backup-Passwort entschlüsseln und prüfen, DANN den gespeicherten
  // Blob ersetzen (Audit run-1 #1: vorher wurde die einzige Kopie überschrieben, bevor feststand, ob die
  // Datei überhaupt zu öffnen ist). Danach ist der Tresor mit dem Backup-Inhalt entsperrt.
  // stillWanted (Audit run-2 F2): der Aufrufer sagt nach der Schlüsselableitung, ob die Wiederherstellung noch gewollt ist (Abbrechen während
  // der Ableitung ersetzte die Daten vorher trotzdem). Erst prüfen, dann schreiben — eine Sperre währenddessen lässt den alten Tresor stehen.
  // Seit v2.0: ein AIAX2-Backup wird wörtlich übernommen; ein Alt-Backup (AIAX1) wird mit demselben Passwort sofort ins neue Format gebracht
  // (frischer Salt, Argon2id, Read-back) — gespeichert wird nie wieder AIAX1. Liefert {legacy}.
  async function restoreVault(content, password, stillWanted) {
    const raw = String(content);
    await needArgon();
    const g = GEN;
    const o = await openText(raw, password, false);
    if (g !== GEN) throw new Error('err.locked');
    const vault = sanitizeVault(o.vault);
    let n;
    if (o.legacy) {
      const kdf = newKdf();
      const kek = await kekFor(password, kdf);
      try { n = await buildFile(vault, kek, kdf); } catch (e) { throw new Error('err.migrateFailed'); }
    } else n = { text: raw, dek: o.dek, kdf: o.kdf, wrap: o.wrap };
    if (g !== GEN) throw new Error('err.locked');
    if (typeof stillWanted === 'function' && !stillWanted()) throw new Error('err.cancelled');
    localStorage.setItem(LS_KEY, n.text);
    DEK = n.dek; KDF = n.kdf; WRAP = n.wrap; VAULT = vault; RESUMED.clear();
    dropPre(); setFresh(o.legacy);
    return { legacy: o.legacy };
  }

  // ── Portierte Server-Logik ──────────────────────────────────────────────────
  // Datumsvergleiche ausschließlich als Strings (YYYY-MM-DD sortiert lexikografisch). new Date('YYYY-MM-DD')
  // ist UTC-Mitternacht — in UTC-negativen Zeitzonen rutschte der 1. eines Monats in den Vormonat (Audit run-1 #3).
  const ym = (year, month) => `${year}-${String(month).padStart(2, '0')}`;
  const inMonth = (e, year, month) => typeof e.date === 'string' && e.date.slice(0, 7) === ym(year, month);
  const inYear = (e, year) => typeof e.date === 'string' && e.date.slice(0, 4) === String(year);
  const byDateDesc = (a, b) => (b.date || '').localeCompare(a.date || '');
  function monthlyAmount(fc) { return fc.period === 'yearly' ? fc.amount / 12 : fc.amount; }
  function normalizeUsage(u) { return (u === 'betrieblich' || u === 'anteilig') ? u : 'privat'; }
  function isFixedActiveForMonth(fc, yearMonth) {
    if (fc.since && fc.since.substring(0, 7) > yearMonth) return false;
    // inaktiv ohne Datum (null) = inaktiv für alle Monate; nur ein echtes Datum begrenzt die Deaktivierung nach hinten
    if (!fc.active && (!fc.deactivatedAt || fc.deactivatedAt.substring(0, 7) <= yearMonth)) return false;
    return true;
  }
  function fixedTotalForMonth(fixedCosts, yearMonth) {
    return fixedCosts.filter(fc => isFixedActiveForMonth(fc, yearMonth))
      .reduce((sum, fc) => sum + monthlyAmount(fc), 0);
  }
  function variableTotalForMonth(expenses, year, month) {
    return expenses.filter(e => inMonth(e, year, month)).reduce((sum, e) => sum + e.amount, 0);
  }
  // Einnahmen (v1.12) liegen mit in VAULT.expenses. Alle Ausgaben-Summen (Gesamt, Variabel, Vormonat, „Nach Kategorie“) sehen NUR die Ausgaben.
  const isIncome = e => e.kind === 'income';
  const outgoings = () => VAULT.expenses.filter(e => !isIncome(e));
  const incomings = () => VAULT.expenses.filter(isIncome);

  function dashboard(qYear, qMonth) {
    const fixedCosts = VAULT.fixedCosts, expenses = outgoings(), incomes = incomings();
    const now = new Date();
    const year = qYear || now.getFullYear();
    const month = qMonth || (now.getMonth() + 1);
    const yearMonth = `${year}-${String(month).padStart(2, '0')}`;

    const prevDate = new Date(year, month - 2, 1);
    const prevYear = prevDate.getFullYear();
    const prevMonth = prevDate.getMonth() + 1;
    const prevYearMonth = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;

    const fixedTotal = fixedTotalForMonth(fixedCosts, yearMonth);
    const variableTotal = variableTotalForMonth(expenses, year, month);
    const total = fixedTotal + variableTotal;
    const prevTotal = fixedTotalForMonth(fixedCosts, prevYearMonth) + variableTotalForMonth(expenses, prevYear, prevMonth);

    const currentExpenses = expenses.filter(e => inMonth(e, year, month)).sort(byDateDesc);
    const currentIncomes = incomes.filter(e => inMonth(e, year, month)).sort(byDateDesc);
    const incomeTotal = variableTotalForMonth(incomes, year, month);
    const activeFixed = fixedCosts.filter(fc => isFixedActiveForMonth(fc, yearMonth)).sort((a, b) => b.amount - a.amount);

    return {
      year, month, yearMonth,
      fixed_total: fixedTotal, variable_total: variableTotal, total,
      prev_total: prevTotal,
      delta_pct: prevTotal > 0 ? ((total - prevTotal) / prevTotal * 100) : null,
      // Kopien, keine lebenden Tresor-Objekte (Release-Audit R2: eine Änderung am Ergebnis änderte sonst den Tresor ohne Prüfung)
      active_fixed_costs: activeFixed.map(x => Object.assign({}, x)), current_expenses: currentExpenses.map(x => Object.assign({}, x)),
      // Bilanz (v1.12): has_income = irgendeine Einnahme im Tresor → Bilanz-Karte und Einnahmen-Abschnitt sichtbar (auch in Monaten mit 0 €)
      has_income: incomes.length > 0, current_incomes: currentIncomes.map(x => Object.assign({}, x)),
      income_total: incomeTotal, balance: incomeTotal - total
    };
  }

  function annual(qYear) {
    const fixedCosts = VAULT.fixedCosts, expenses = outgoings(), incomes = incomings();
    const year = qYear || new Date().getFullYear();
    const months = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1;
      const yearMonth = `${year}-${String(m).padStart(2, '0')}`;
      const fixedTotal = fixedTotalForMonth(fixedCosts, yearMonth);
      const variableTotal = variableTotalForMonth(expenses, year, m);
      const incomeTotal = variableTotalForMonth(incomes, year, m);
      const total = fixedTotal + variableTotal;
      return { month: m, yearMonth, fixed_total: fixedTotal, variable_total: variableTotal, total, income_total: incomeTotal, balance: incomeTotal - total };
    });
    const yearFixed = months.reduce((s, m) => s + m.fixed_total, 0);
    const yearVariable = months.reduce((s, m) => s + m.variable_total, 0);
    // Keine Jahres-Bilanzsumme hier: im laufenden Jahr zählen Fixkosten auch künftige Monate (Projektion), Einnahmen nicht —
    // die Bilanz summiert app.js deshalb nur bis zum aktuellen Monat (Review v1.12 M1)
    return {
      year, months, year_fixed: yearFixed, year_variable: yearVariable, year_total: yearFixed + yearVariable,
      has_income: incomes.length > 0
    };
  }

  function csvRows(rows) {
    // Formel-Injection neutralisieren (=,+,-,@ sowie Whitespace/Tab/CR am Zellanfang würden in Excel/Calc
    // als Formel laufen — auch " =1+1" nach dem Trimmen mancher Importe)
    // Seit v1.13 auch Steuerzeichen und Vollbreiten-Zeichen am Anfang (Audit run-2 F8: ein führendes NUL umging den Schutz, LibreOffice rechnete)
    const cell = v => { let s = String(v); if (/^[\s\x00-\x1f\x7f=+\-@＝＋－＠]/.test(s)) s = "'" + s; return `"${s.replace(/"/g, '""')}"`; };
    return rows.map(r => r.map(cell).join(',')).join('\r\n');
  }

  // CSV-Export (variable Ausgaben, Einnahmen + amortisierte Fixkosten). Liefert {filename, content}.
  // Spalte „Art“ (v1.12) direkt nach dem Betrag: Ausgabe | Einnahme — Beträge bleiben positiv, die Art sagt die Richtung.
  function csvExport(year, month) {
    year = year ? parseInt(year) : null;
    month = month ? parseInt(month) : null;
    const fixedCosts = VAULT.fixedCosts, expenses = VAULT.expenses;
    const rows = [['Datum', 'Name', 'Kategorie', 'Betrag (EUR)', 'Art', 'Typ', 'Notiz']];

    let filtered = expenses.slice();
    if (year && month) filtered = filtered.filter(e => inMonth(e, year, month));
    else if (year) filtered = filtered.filter(e => inYear(e, year));
    filtered.sort((a, b) => byDateDesc(b, a));
    filtered.forEach(e => rows.push([e.date, e.name, e.category, e.amount.toFixed(2),
      isIncome(e) ? 'Einnahme' : 'Ausgabe', isIncome(e) ? 'Einmalig' : 'Variabel', e.note || '']));

    if (year) {
      const targetMonths = month ? [month] : Array.from({ length: 12 }, (_, i) => i + 1);
      targetMonths.forEach(m => {
        const yearMonth = `${year}-${String(m).padStart(2, '0')}`;
        const date = `${yearMonth}-01`;
        fixedCosts.filter(fc => isFixedActiveForMonth(fc, yearMonth)).forEach(fc => {
          const monthly = monthlyAmount(fc);
          const typ = fc.period === 'yearly' ? 'Fixkosten (jährl./12)' : 'Fixkosten (monatl.)';
          rows.push([date, fc.name, fc.category, monthly.toFixed(2), 'Ausgabe', typ, fc.note || '']);
        });
      });
    }
    const fn = `ausgaben_${year || 'alle'}${month ? '_' + String(month).padStart(2, '0') : ''}.csv`;
    return { filename: fn, content: '﻿' + csvRows(rows) };
  }

  // Fixkosten-Zusammenfassung (je Position eine Zeile). Liefert {filename, content}.
  function csvFixedSummary(year, month) {
    const now = new Date();
    year = year ? parseInt(year) : now.getFullYear();
    month = month ? parseInt(month) : (now.getMonth() + 1);
    const yearMonth = `${year}-${String(month).padStart(2, '0')}`;

    const active = VAULT.fixedCosts
      .filter(fc => isFixedActiveForMonth(fc, yearMonth))
      .map(fc => {
        const monthly = monthlyAmount(fc);
        return {
          name: fc.name, category: fc.category,
          typ: fc.period === 'yearly' ? 'jährl./12' : 'monatlich',
          usage: normalizeUsage(fc.usage), monthly, yearly: monthly * 12, note: fc.note || ''
        };
      })
      .sort((a, b) => b.monthly - a.monthly);

    const sumMonthly = active.reduce((s, r) => s + r.monthly, 0);
    const sumYearly = active.reduce((s, r) => s + r.yearly, 0);
    const sumBy = u => ({
      m: active.filter(r => r.usage === u).reduce((s, r) => s + r.monthly, 0),
      y: active.filter(r => r.usage === u).reduce((s, r) => s + r.yearly, 0)
    });
    const biz = sumBy('betrieblich'), part = sumBy('anteilig');

    const rows = [['Name', 'Kategorie', 'Typ', 'Nutzung', 'Betrag/Monat (EUR)', 'Betrag/Jahr (EUR)', 'Notiz']];
    active.forEach(r => rows.push([r.name, r.category, r.typ, r.usage, r.monthly.toFixed(2), r.yearly.toFixed(2), r.note]));
    rows.push(['GESAMT', '', '', '', sumMonthly.toFixed(2), sumYearly.toFixed(2), '']);
    rows.push(['davon betrieblich', '', '', 'betrieblich', biz.m.toFixed(2), biz.y.toFixed(2), '']);
    rows.push(['davon anteilig (Anteil mit Steuerberater klären)', '', '', 'anteilig', part.m.toFixed(2), part.y.toFixed(2), '']);
    return { filename: `fixkosten_zusammenfassung_${yearMonth}.csv`, content: '﻿' + csvRows(rows) };
  }

  // ── apiFetch-Router (gleiche Signatur wie der alte fetch-Wrapper) ───────────
  function parse(path) {
    const [p, qs] = path.split('?');
    const query = {};
    if (qs) qs.split('&').forEach(kv => { const [k, v] = kv.split('='); query[k] = decodeURIComponent(v || ''); });
    return { segs: p.replace(/^\//, '').split('/'), query };
  }
  const err = (msg) => { throw new Error(msg); };

  // Schreibende Anfragen: scheitert das Speichern (z. B. QuotaExceededError), bleibt die Änderung nicht im RAM stehen, um mit dem nächsten
  // Speichern doch festgeschrieben zu werden (Wartung v1.12 R2 (2), Querfund Alien Fitness C1). Schnappschuss vor der Anfrage; zurück nur,
  // wenn sich der Tresor wirklich geändert hat und noch derselbe ist (nicht gesperrt/ersetzt). Abgewiesene Eingaben ändern nichts (N6).
  // Schreibende Anfragen laufen nacheinander (Release-Audit R2 F4): so gehört jeder Schnappschuss genau einer Anfrage — vorher konnte eine
  // abgewiesene Anfrage die gleichzeitige, gültige zurücknehmen, und die andere meldete grundlos „gesperrt“.
  let writeQ = Promise.resolve();
  // Eine Aufgabe hinten an die Schreibschlange hängen (auch für den Schlüsseltausch beim Passwortwechsel, Audit run-3 #7)
  function serial(fn) { const run = writeQ.then(fn); writeQ = run.catch(() => {}); return run; }
  async function apiFetch(method, path, body) {
    if (!isUnlocked()) throw new Error('err.locked');
    if (method === 'GET') return route(method, path, body);
    return serial(async () => {
      if (!isUnlocked()) throw new Error('err.locked');   // während des Wartens gesperrt
      const vault = VAULT, snap = JSON.stringify(VAULT);
      try { return await route(method, path, body); }
      catch (e) {
        if (VAULT === vault && JSON.stringify(VAULT) !== snap) VAULT = JSON.parse(snap);
        throw e;
      }
    });
  }

  async function route(method, path, body) {
    const { segs, query } = parse(path); // segs: ['api', ...]
    const res = segs[1];                  // 'expenses' | 'fixed-costs' | 'dashboard' | ...
    const id = segs[2];

    // --- settings ---
    if (res === 'settings') {
      if (method === 'GET') return Object.assign({}, VAULT.settings);
      if (method === 'PUT') {
        const v = body && body.autolock;   // nur Zahl oder Zahl-Text: Number(null/''/false) wäre 0 = „Aus“ (Audit run-2 Hinweis)
        const a = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
        if (!AUTOLOCK_CHOICES.includes(a)) err('err.badValue');
        VAULT.settings.autolock = a; await persist(); return Object.assign({}, VAULT.settings);
      }
    }

    // --- categories ---
    // Name gekappt (60), Dubletten case-insensitiv abgewiesen. Umbenennen zieht die
    // category-Felder aller Einträge nach; Löschen verschiebt sie in die Auffang-Kategorie.
    if (res === 'categories') {
      const catName = x => catStr(typeof x === 'string' ? x : '');
      const exists = (name, exceptId) => VAULT.categories.find(c => c.id !== exceptId && c.name.toLowerCase() === name.toLowerCase());
      // Umhängen nur innerhalb DERSELBEN Art (Review v1.12 N2): ein Eintrag mit verwaistem Namen der anderen Art bleibt, wo er ist.
      // Fixkosten sind immer Ausgaben.
      const retag = (from, to, kind) => {
        VAULT.expenses.forEach(e => { if (e.category === from && kindOf(e.kind) === kind) e.category = to; });
        if (kind === 'expense') VAULT.fixedCosts.forEach(e => { if (e.category === from) e.category = to; });
      };
      const lastOfKind = c => VAULT.categories.filter(x => x.kind === c.kind).length <= 1;
      // Zielkategorie beim Löschen — EINE Quelle für Route und Rückfrage-Dialog (Audit run-1 #9); die letzte Kategorie einer Art
      // meldet schon hier err.lastCategory, damit der Dialog kein Ziel nennt, das es nicht gibt (Review v1.12 N4)
      if (method === 'GET' && id === 'delete-target') {
        const src = VAULT.categories.find(c => c.id === query.id);
        if (!src) err('err.notFound');
        if (lastOfKind(src)) err('err.lastCategory');
        return { target: deleteTarget(query.id) };
      }
      if (method === 'GET') return VAULT.categories.map(c => Object.assign({}, c));
      if (method === 'POST') {
        const name = catName(body && body.name);
        if (!name) err('err.required');
        if (exists(name)) err('err.catExists');   // über beide Arten: ein Name gehört genau einer Liste
        const entry = { id: uuid(), name, kind: kindOf(body && body.kind) };
        VAULT.categories.push(entry); await persist(); return Object.assign({}, entry);
      }
      const idx = VAULT.categories.findIndex(c => c.id === id);
      if (method === 'PUT') {
        if (idx === -1) err('err.notFound');
        const name = catName(body && body.name);
        if (!name) err('err.required');
        if (exists(name, id)) err('err.catExists');
        const old = VAULT.categories[idx].name;
        VAULT.categories[idx].name = name;
        if (old !== name) retag(old, name, VAULT.categories[idx].kind);
        await persist(); return Object.assign({}, VAULT.categories[idx]);
      }
      if (method === 'DELETE') {
        if (idx === -1) err('err.notFound');
        const kind = VAULT.categories[idx].kind;   // die letzte Kategorie JEDER Art bleibt (Formular und Auffang brauchen eine)
        if (lastOfKind(VAULT.categories[idx])) err('err.lastCategory');
        const old = VAULT.categories[idx].name;
        const target = deleteTarget(id);
        VAULT.categories.splice(idx, 1);
        retag(old, target, kind);
        await persist(); return { target };
      }
    }

    // --- dashboard / annual ---
    if (res === 'dashboard' && method === 'GET') {
      return dashboard(query.year ? parseInt(query.year) : null, query.month ? parseInt(query.month) : null);
    }
    if (res === 'annual' && method === 'GET') {
      return annual(query.year ? parseInt(query.year) : null);
    }

    // --- fixed-costs ---
    if (res === 'fixed-costs') {
      if (method === 'GET' && !id) return VAULT.fixedCosts.map(fc => Object.assign({}, fc));
      if (method === 'POST') {
        const { name, amount, period, category, note, since, usage } = body || {};
        const n = line(name, 200);
        if (!n || amount === undefined) err('err.required');
        const entry = {
          id: uuid(), name: n, amount: routeAmount(amount),
          period: period === 'yearly' ? 'yearly' : 'monthly', category: catStr(category) || fallbackCategory(),
          note: str(note, 500), usage: normalizeUsage(usage), active: true, deactivatedAt: null,
          // since: null = „gilt für alle Monate" (leeres Feld bleibt leer, wird NICHT zu heute — Audit run-1 #2)
          since: since === undefined ? todayISO() : dateOrNull(since)
        };
        VAULT.fixedCosts.push(entry); await persist(); return Object.assign({}, entry);
      }
      const idx = VAULT.fixedCosts.findIndex(fc => fc.id === id);
      if (method === 'PATCH') {
        if (idx === -1) err('err.notFound');
        const old = VAULT.fixedCosts[idx];
        const { name, amount, period, category, note, since, usage, active } = body || {};
        // Erst prüfen, dann ändern: ein abgelehnter Betrag ließ den neuen Namen sonst im RAM stehen (Review v1.12 N6)
        const n = name !== undefined ? line(name, 200) : null;
        if (name !== undefined && !n) err('err.required');
        const a = amount !== undefined ? routeAmount(amount) : null;
        // nur echte Wahrheitswerte zählen (Boolean("false") war true; R2: 'true'/1/null pausierten sonst) — alles andere lässt den Zustand stehen
        const act = typeof active === 'boolean' ? active : undefined;
        const isActive = act === undefined ? old.active : act;
        const thisMonth = todayISO().slice(0, 7);
        // Fortsetzen nach einer Pause in einem FRÜHEREN Monat (Audit run-2 F0, Entscheidung Nutzer 05.12.2026: aufteilen): der alte Posten
        // bleibt unverändert mit seiner Pause stehen, ein neuer läuft ab heute und bekommt alle Änderungen dieser Anfrage. Vorher löschte
        // deactivatedAt = null die Pause, alle pausierten Monate zählten wieder (Jahr, Übersicht, beide CSV). Gleicher Monat: nur aktivieren.
        // „Inaktiv ohne Datum" (Altdaten, inaktiv in allen Monaten) zählt als Pause vor diesem Monat.
        const split = isActive && !old.active && (!old.deactivatedAt || old.deactivatedAt.slice(0, 7) < thisMonth);
        // Schon fortgesetzt (Release-Audit R2 F1, R3 M1): wird der alte, pausierte Posten in derselben Sitzung noch einmal fortgesetzt (zweiter Tipp,
        // „Aktiv“ im Formular des alten Postens), ändert die Anfrage nichts und meldet das — sonst zählte jede Runde die Kosten ein weiteres Mal.
        // Verknüpfung EXAKT über RESUMED (alte ID → neue ID, nur im Arbeitsspeicher, leer nach dem Sperren). Die erste Fassung suchte den Zwilling
        // über Name/Periode/Kategorie/Nutzung und überschrieb so einen fremden Posten gleichen Namens (R3 M1). Felder aus dem Formular des alten
        // Postens erreichen die Fortsetzung nie (R3 L1). Über eine Sperre hinweg entsteht schlimmstenfalls ein sichtbares Doppel, das man löscht.
        const pauseMonth = old.deactivatedAt ? old.deactivatedAt.slice(0, 7) : thisMonth;
        const twin = split && RESUMED.has(old.id) ? VAULT.fixedCosts.find(f => f.id === RESUMED.get(old.id) && f.active) : null;
        if (twin) return Object.assign({}, twin, { alreadyResumed: true });
        const fc = split ? Object.assign({}, old, { id: uuid(), active: true, deactivatedAt: null }) : old;
        if (name !== undefined) fc.name = n;
        if (amount !== undefined) fc.amount = a;
        if (period !== undefined) fc.period = period === 'yearly' ? 'yearly' : 'monthly';
        if (category !== undefined) fc.category = catStr(category) || fallbackCategory();
        if (note !== undefined) fc.note = str(note, 500);
        if (since !== undefined) fc.since = dateOrNull(since);
        if (usage !== undefined) fc.usage = normalizeUsage(usage);
        if (split) {
          // der neue Posten beginnt frühestens im Pausenmonat (R2 F3: ein bewusst gesetztes Datum zwischen Pause und heute bleibt; ein früheres
          // — etwa das alte Seit-Datum aus dem Formular — würde die Pause wieder überdecken und wird zu heute)
          if (!fc.since || fc.since.slice(0, 7) < pauseMonth) fc.since = todayISO();
          VAULT.fixedCosts.push(fc); RESUMED.set(old.id, fc.id);   // synchron vor dem await: eine zweite Anfrage (Schreibschlange) sieht die Verknüpfung
          await persist(); return Object.assign({}, fc, { resumedAsNew: true });
        }
        if (act !== undefined) {
          // Datum nur beim echten Wechsel aktiv → inaktiv (Audit run-2 F5): ein Altposten „inaktiv ohne Datum" bekam beim Bearbeiten heute
          // gestempelt und zählte dann in allen Monaten davor
          if (!act && fc.active) fc.deactivatedAt = todayISO();
          else if (act) fc.deactivatedAt = null;
          fc.active = act;
        }
        await persist(); return Object.assign({}, fc);
      }
      if (method === 'DELETE') {
        if (idx === -1) err('err.notFound');
        VAULT.fixedCosts.splice(idx, 1); await persist(); return null;
      }
    }

    // --- liabilities (Verbindlichkeiten) ---
    // Sortierung: offene zuerst (Fälligkeit aufsteigend, ohne Datum ans Ende), dann erledigte
    // (zuletzt erledigte oben). Seit v1.13 dieselben Primitive wie Sanitizer und übrige Routen (Wartung v1.12 R2 (1): die eigenen Helfer
    // nahmen 1e300 und 2026-13-45 an, nach dem nächsten Entsperren standen dort 1e12 bzw. null).
    if (res === 'liabilities') {
      if (method === 'GET' && !id) {
        return VAULT.liabilities.map(l => Object.assign({}, l)).sort((a, b) => {
          if (a.done !== b.done) return a.done ? 1 : -1;
          if (!a.done) return (a.due || '9999').localeCompare(b.due || '9999') || (a.createdAt || '').localeCompare(b.createdAt || '');
          return (b.doneAt || '').localeCompare(a.doneAt || '');
        });
      }
      if (method === 'POST') {
        const { name, amount, due, note } = body || {};
        const n = line(name, 200);
        if (!n || amount === undefined || amount === null || amount === '') err('err.required');
        const entry = {
          id: uuid(), name: n, amount: routeAmount(amount),
          due: dateOrNull(due), note: str(note, 500),
          done: false, doneAt: null, createdAt: todayISO()
        };
        VAULT.liabilities.push(entry); await persist(); return Object.assign({}, entry);
      }
      const idx = VAULT.liabilities.findIndex(l => l.id === id);
      if (method === 'PATCH') {
        if (idx === -1) err('err.notFound');
        const l = VAULT.liabilities[idx];
        const { name, amount, due, note, done } = body || {};
        // erst prüfen, dann ändern (Review v1.12 N6)
        const n = name !== undefined ? line(name, 200) : null;
        if (name !== undefined && !n) err('err.required');
        const a = amount !== undefined ? routeAmount(amount) : null;
        if (name !== undefined) l.name = n;
        if (amount !== undefined) l.amount = a;
        if (due !== undefined) l.due = dateOrNull(due);
        if (note !== undefined) l.note = str(note, 500);
        if (done !== undefined) {
          l.done = done === true;
          l.doneAt = l.done ? todayISO() : null;
        }
        await persist(); return Object.assign({}, l);
      }
      if (method === 'DELETE') {
        if (idx === -1) err('err.notFound');
        VAULT.liabilities.splice(idx, 1); await persist(); return null;
      }
    }

    // --- expenses ---
    if (res === 'expenses') {
      if (method === 'GET' && !id) {
        let list = VAULT.expenses.map(e => Object.assign({}, e));
        const y = query.year ? parseInt(query.year) : null, m = query.month ? parseInt(query.month) : null;
        if (y && m) list = list.filter(e => inMonth(e, y, m));
        else if (y) list = list.filter(e => inYear(e, y));
        else if (m) list = list.filter(e => e.date.slice(5, 7) === String(m).padStart(2, '0'));
        list.sort(byDateDesc);
        return list;
      }
      // „Rückgängig“ nach dem Löschen (v1.9): Eintrag an seine alte Stelle zurück, Felder wie beim Import gesäubert (kein Vertrauen in den Aufrufer),
      // ID bleibt (Sanitizer-Zeichenmenge), ist er schon wieder da → err.undoGone.
      if (method === 'POST' && id === 'restore') {
        const src = body && body.entry && typeof body.entry === 'object' ? body.entry : null;
        if (!src) err('err.badValue');
        const eid = idStr(src.id);
        if (VAULT.expenses.some(e => e.id === eid)) err('err.undoGone');
        // Name wie im Sanitizer (leer erlaubt — Altbestände/Backups können namenlose Einträge tragen, Review v1.9)
        const kind = kindOf(src.kind);
        // Kategorie inzwischen umbenannt/gelöscht (innerhalb der 6 s)? Dann Auffang-Kategorie dieser Art statt eines verwaisten Namens (Audit run-2 Hinweis)
        const cat = catStr(src.category);
        const known = cat && VAULT.categories.some(c => c.kind === kind && c.name === cat);
        const entry = {
          id: eid, kind, name: line(src.name, 200), amount: routeAmount(src.amount),
          category: known ? cat : fallbackCategory(kind), date: dateOrNull(src.date) || todayISO(), note: str(src.note, 500)
        };
        const at = Math.min(Math.max(Math.trunc(num(body.index)), 0), VAULT.expenses.length);
        VAULT.expenses.splice(at, 0, entry); await persist(); return Object.assign({}, entry);
      }
      // kind (v1.12): 'income' = Einnahme, alles andere = Ausgabe. Betrag bleibt positiv (routeAmount), die Art trägt die Richtung.
      if (method === 'POST') {
        const { name, amount, category, date, note } = body || {};
        const kind = kindOf(body && body.kind);
        const n = line(name, 200);
        if (!n || amount === undefined) err('err.required');
        const entry = {
          id: uuid(), kind, name: n, amount: routeAmount(amount),
          category: catStr(category) || fallbackCategory(kind), date: dateOrNull(date) || todayISO(), note: str(note, 500)
        };
        VAULT.expenses.push(entry); await persist(); return Object.assign({}, entry);
      }
      const idx = VAULT.expenses.findIndex(e => e.id === id);
      if (method === 'PATCH') {
        if (idx === -1) err('err.notFound');
        const e = VAULT.expenses[idx];
        const { name, amount, category, date, note, kind } = body || {};
        // Erst prüfen, dann ändern (Review v1.12 N6)
        const n = name !== undefined ? line(name, 200) : null;
        if (name !== undefined && !n) err('err.required');
        const a = amount !== undefined ? routeAmount(amount) : null;
        if (name !== undefined) e.name = n;
        if (amount !== undefined) e.amount = a;
        const kindChanged = kind !== undefined && kindOf(kind) !== kindOf(e.kind);
        if (kind !== undefined) e.kind = kindOf(kind);
        if (category !== undefined) e.category = catStr(category) || fallbackCategory(e.kind);
        else if (kindChanged) e.category = fallbackCategory(e.kind);   // Art gewechselt ohne Kategorie: nie den Namen der anderen Liste behalten
        if (date !== undefined) e.date = dateOrNull(date) || e.date;
        if (note !== undefined) e.note = str(note, 500);
        await persist(); return Object.assign({}, e);
      }
      if (method === 'DELETE') {
        if (idx === -1) err('err.notFound');
        const [entry] = VAULT.expenses.splice(idx, 1); await persist();
        return { entry, index: idx };   // für „Rückgängig“ (v1.9): der Aufrufer gibt genau das an /restore zurück
      }
    }

    throw new Error('err.route');
  }

  window.LocalDB = {
    hasVault, isLegacy, isUnlocked, setup, unlock, lock, changePassword,
    exportVaultRaw, checkBackup, restoreVault, needsFreshBackup, backupDone,
    session, fileHead, bioMaterial, unlockBio, gen,
    csvExport, csvFixedSummary
  };
  window.apiFetch = apiFetch;
})();
