// Injiziert die Android-Härtung idempotent in das (regenerierbare) android/-Projekt.
// Läuft in build-apk.sh nach `npx cap sync` — überlebt damit auch ein frisches `npx cap add android`.
//   1) AndroidManifest: allowBackup=false (keine ADB-/Cloud-Backups der Vault-Daten), INTERNET-Permission ENTFERNEN
//   2) MainActivity: FLAG_SECURE (kein Screenshot/Recording, keine Recents-Vorschau) + WebView vom Android-Autofill-Framework
//      ausgenommen (v1.10: ein fremder Passwort-Manager als Autofill-Dienst sieht die Passphrase-Felder sonst und bietet an, sie zu speichern)
//   3) Share-Plugin ohne exportierten Receiver/Rückruf (v1.13, Querfund Alien Fitness run-2 A1)
//   4) FileProvider eng fassen: nur Documents/ (Export) und App-Cache (v1.13, Audit run-2 H5, Muster Fitness v2.10)
//   5) Keine verschlüsselte Abhängigkeitsliste im Signing Block (v1.13, Querfund 13 aus Alien Notes run-13)
//   6) www/: kein Verweis auf eine externe Adresse
//   7) Fingerabdruck-Entsperren (v2.0, Port Sachwert-Tresor v3.12): einzige Berechtigung USE_BIOMETRIC (+ USE_FINGERPRINT nur bis API 27),
//      Gradle androidx.biometric:biometric:1.1.0 (fest), BiometricPlugin.java (wörtlicher Port), Registrierung in der MainActivity;
//      dazu die uhrfeste Wegzeit (elapsedRealtime, Audit run-2 F4) in der MainActivity
// Seit v1.13 Muster Alien Fitness v2.11 (Vorlage für die schlanken Tracker-Skripte): Positivliste der Berechtigungen, Prüfmodi
//   --check <manifest>   zusammengeführter Manifest nach Gradle (build-apk.sh)
//   --check-apk <apk>    FERTIGE APK (build-apk.sh UND make-release.sh): Signatur, Berechtigungen, allowBackup, MainActivity-Bytecode
//                        (FLAG_SECURE + Autofill-Hebel + Plugin-Registrierung + Wegzeit), BiometricPlugin, Share ohne Receiver, DisableDeploy,
//                        FileProvider — bei Verstoß wird die APK gelöscht
//   --check-sigblock / --check-fileprovider / --scan   Einzelprüfungen (Tests)
// Die Prüfung läuft UNBEDINGT (Audit run-1 #13: vorher meldete das Skript Erfolg, sobald irgendetwas ersetzt wurde).
import { readFileSync, writeFileSync, readdirSync, statSync, unlinkSync, mkdtempSync, rmSync, existsSync, mkdirSync, lstatSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { inflateRawSync, crc32 } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';

// Positivliste der Berechtigungen: außer der app-eigenen AndroidX-Signatur-Berechtigung (androidx.core, schützt dynamische Receiver,
// gibt nichts frei) darf KEINE uses-permission im Manifest stehen. Eine Negativliste (nur INTERNET) sähe neue Einträge aus Plugin-AARs nicht.
// Seit v2.0: USE_BIOMETRIC (Pflicht, normale Berechtigung, kein Netz, kein Dateizugriff) und das von androidx.biometric gemergte USE_FINGERPRINT,
// das wir auf API ≤ 27 begrenzen (nur dort nutzt die Bibliothek FingerprintManager; Tresor Audit run-3 #7).
// Datensicherungs-Regeln (v2.0, Audit run-3 #4): wortgleich Sachwert-Tresor bis auf den App-Namen — je fünf exclude in cloud-backup und device-transfer, kein include
const RULES_XML = "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<!-- Ausgaben-Tracker: nichts sichern — weder Cloud-Backup noch Geraet-zu-Geraet-Transfer (auch nicht verschluesselt). -->\n<data-extraction-rules>\n    <cloud-backup disableIfNoEncryptionCapabilities=\"true\">\n        <exclude domain=\"root\"/><exclude domain=\"file\"/><exclude domain=\"database\"/><exclude domain=\"sharedpref\"/><exclude domain=\"external\"/>\n    </cloud-backup>\n    <device-transfer>\n        <exclude domain=\"root\"/><exclude domain=\"file\"/><exclude domain=\"database\"/><exclude domain=\"sharedpref\"/><exclude domain=\"external\"/>\n    </device-transfer>\n</data-extraction-rules>\n";
const RULE_DOMAINS = ['root', 'file', 'database', 'sharedpref', 'external'];
const ALLOWED_PERMS = new Set(['org.alieninvestor.ausgaben.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION', 'android.permission.USE_BIOMETRIC', 'android.permission.USE_FINGERPRINT']);
const noComments = x => x.replace(/<!--[\s\S]*?-->/g, '');   // Runde 2 B11: ein Kommentar mit <activity bzw. dataExtractionRules zählt nicht
function assertManifest(m, label) {
  m = noComments(m);
  const perms = [...m.matchAll(/<uses-permission(?:-sdk-\d+)?\b[^>]*android:name="([^"]+)"/g)].map(x => x[1]);
  const extra = perms.filter(n => !ALLOWED_PERMS.has(n));
  const problems = [];
  if (!/android:allowBackup="false"/.test(m)) problems.push('allowBackup ist nicht "false"');
  if (/android\.permission\.INTERNET/.test(m)) problems.push('INTERNET-Permission vorhanden');
  if (extra.length) problems.push(`unerlaubte Berechtigungen: ${extra.join(', ')}`);
  if (!perms.includes('android.permission.USE_BIOMETRIC')) problems.push('USE_BIOMETRIC fehlt (Fingerabdruck-Entsperren wäre tot)');
  const fp = [...m.matchAll(/<uses-permission(?:-sdk-\d+)?\b[^>]*android\.permission\.USE_FINGERPRINT[^>]*>/g)].map(x => x[0]);
  if (fp.some(e => !/android:maxSdkVersion="27"/.test(e))) problems.push('USE_FINGERPRINT ohne maxSdkVersion="27"');
  // v2.0 (Audit run-3 #3/#4): Datensicherungs-Regeln, nicht debuggable, genau eine Activity (MainActivity), kein activity-alias
  if (!/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(m)) problems.push('dataExtractionRules fehlen');
  if (/android:debuggable\s*=\s*["']true["']/.test(m)) problems.push('debuggable=true');
  const acts = [...m.matchAll(/<activity\b[^>]*>/g)].map(x => x[0]);
  if (acts.length !== 1 || !/android:name="(org\.alieninvestor\.ausgaben)?\.MainActivity"/.test(acts[0]) || /<activity-alias\b/.test(m)) problems.push(`Activities: ${acts.length}, erwartet genau MainActivity ohne alias`);
  if (problems.length) {
    console.error(`FEHLER: Manifest-Härtung verletzt (${label}): ${problems.join(', ')} — Build abgebrochen!`);
    process.exit(1);
  }
  console.log(`Manifest geprüft (${label}): allowBackup=false, keine INTERNET-Permission, nur erlaubte Berechtigungen (${perms.length}).`);
}

if (process.argv[2] === '--check') {
  assertManifest(readFileSync(process.argv[3], 'utf8'), process.argv[3]);
  process.exit(0);
}

// Kein externer Verweis im gebündelten Frontend (Muster Fitness, Release-Audit v2.10 a3): Schema-Adressen (http, https, ws, wss, ftp) und
// protokoll-relative //host.tld nach Anführungszeichen, "(" oder "=". Kommentare zählen nicht, XML-Namensräume fallen vorher raus.
const BIN_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.ogg', '.mp3', '.woff', '.woff2', '.ttf', '.otf'];
const URL_RE = /\b(?:https?|wss?|ftp):\\?\/\\?\/|["'(=]\s*\\?\/\\?\/[a-z0-9-]+(?:\.[a-z0-9-]+)+/i;
const XMLNS_RE = /\bxmlns(?::[\w-]+)?\s*=\s*(["'])https?:\/\/www\.w3\.org\/[^"']*\1/g;
function scanDir(root) {
  const offenders = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) { walk(p); continue; }
      const ext = extname(p).toLowerCase();
      if (BIN_EXT.includes(ext)) continue;
      let src = readFileSync(p, 'utf8').replace(XMLNS_RE, '');
      if (['.css', '.js', '.mjs', '.cjs', '.html', '.htm', '.svg', '.xml'].includes(ext)) {
        src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/<!--[\s\S]*?-->/g, '');
      }
      if (['.js', '.mjs', '.cjs'].includes(ext)) src = src.replace(/^\s*\/\/.*$/gm, '');
      const hit = src.match(URL_RE);
      if (hit) offenders.push(`${p}: ${hit[0]}`);
    }
  })(root);
  return offenders;
}
if (process.argv[2] === '--scan') {
  const o = scanDir(process.argv[3]);
  console.log(o.length ? 'FEHLER: externe Adresse\n  ' + o.join('\n  ') : 'keine externen Adressen');
  process.exit(o.length ? 1 : 0);
}

// FileProvider der fertigen APK als Baum (Muster Fitness v2.10 Runde 2): genau EIN androidx-FileProvider, dessen FILE_PROVIDER_PATHS-Verweis
// aufgelöst, genau EINE Fassung "()" dieser Ressource, darin genau external-path "Documents/" und cache-path ".".
function aaptTree(out) {
  const root = { tag: '#root', attrs: {}, children: [], indent: -1 };
  const stack = [root];
  for (const line of out.split('\n')) {
    const m = line.match(/^(\s*)([ENA]): (.*)$/);
    if (!m) continue;
    const indent = m[1].length, kind = m[2], rest = m[3];
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    const parent = stack[stack.length - 1];
    if (kind === 'E') {
      const node = { tag: rest.split(' ')[0], attrs: {}, children: [], indent };
      parent.children.push(node);
      stack.push(node);
    } else if (kind === 'A') {
      const eq = rest.indexOf('=');
      const key = rest.slice(0, eq), raw = rest.slice(eq + 1);
      const q = raw.match(/^"([^"]*)"/);
      parent.attrs[key] = q ? q[1] : raw.split(' ')[0];
    }
  }
  return root;
}
function walkTree(node, fn) { fn(node); node.children.forEach(c => walkTree(c, fn)); }
const ANDROID = 'http://schemas.android.com/apk/res/android:';
// Runde 2 B6: Attribute nach Ressourcen-ID, nicht nach Namen — die Plattform liest die ID; ein umgebogener Eintrag der Resource-Map zeigte sonst unter
// dem Namen „allowBackup“ einen anderen Wert bzw. „debuggable“ unter fremdem Namen. Mehr als ein Treffer für dieselbe ID = Abbruch.
const ATTR_ID = { name: '0x01010003', resource: '0x01010025', debuggable: '0x0101000f', allowBackup: '0x01010280', dataExtractionRules: '0x0101063e' };
const aAttr = (node, name) => {
  const id = ATTR_ID[name]; if (!id) throw new Error(`Attribut ${name} ohne hinterlegte ID`);
  const hit = Object.entries(node.attrs).filter(([k]) => k.startsWith(ANDROID) && k.endsWith(`(${id})`));
  if (hit.length > 1) throw new Error(`Attribut-ID ${id} mehrfach an <${node.tag}>`);
  return hit.length ? hit[0][1] : undefined;
};
function fileProviderProblems(apk, aapt2) {
  const run = args => execFileSync(aapt2, args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  const isPathsMeta = c => c.tag === 'meta-data' && aAttr(c, 'name') === 'android.support.FILE_PROVIDER_PATHS';
  const providers = [];
  walkTree(aaptTree(run(['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk])), n => {
    if (n.tag === 'provider' && n.children.some(isPathsMeta)) providers.push(n);
  });
  if (providers.length !== 1 || aAttr(providers[0], 'name') !== 'androidx.core.content.FileProvider') {
    return [`${providers.length} Provider mit FILE_PROVIDER_PATHS (${providers.map(p => aAttr(p, 'name')).join(', ')}), erwartet genau der androidx-FileProvider`];
  }
  const metas = providers[0].children.filter(isPathsMeta);
  const resId = metas.length === 1 ? aAttr(metas[0], 'resource') : null;
  if (!resId || !/^@0x[0-9a-f]{8}$/.test(resId)) return ['FILE_PROVIDER_PATHS-Verweis fehlt oder ist mehrdeutig'];
  const res = run(['dump', 'resources', apk]).split('\n');
  const at = res.findIndex(l => new RegExp(`^\\s+resource ${resId.slice(1)} `).test(l));
  if (at < 0) return [`Ressource ${resId} nicht gefunden`];
  const configs = [];
  for (let i = at + 1; i < res.length && !/^\s+resource /.test(res[i]) && !/^\s*type /.test(res[i]); i++) {
    const c = res[i].match(/^\s+\(([^)]*)\) \(file\) (\S+)/);
    if (c) configs.push(c);
  }
  if (configs.length !== 1 || configs[0][1] !== '') return [`FileProvider-Pfade in ${configs.length} Fassungen (${configs.map(c => '(' + c[1] + ')').join(' ')}), erwartet genau "()"`];
  const doc = aaptTree(run(['dump', 'xmltree', '--file', configs[0][2], apk]));
  if (doc.children.length !== 1 || doc.children[0].tag !== 'paths') return ['file_paths: Wurzel ist nicht genau ein <paths>'];
  const paths = [doc.children[0]];
  if (paths[0].children.some(c => c.children.length)) return ['file_paths: verschachtelte Einträge'];
  const got = paths[0].children.map(c => {
    const keys = Object.keys(c.attrs).sort().join(',');
    return keys === 'name,path' ? `${c.tag}:${c.attrs.path}` : `${c.tag}[${keys || 'ohne Attribute'}]`;
  }).sort();
  return got.join(' ') === 'cache-path:. external-path:Documents/' ? [] : [`FileProvider-Pfade nicht eng gefasst (${got.join(' ') || 'leer'})`];
}
// Prüfwerkzeuge: build-apk.sh/make-release.sh setzen AUS_WZ auf den Ordner der gepinnten Kopien (apk/werkzeuge.sh) und rufen dieses Skript
// mit `env -i` auf; ohne AUS_WZ (Tests von Hand) gilt das SDK.
const toolDir = () => process.env.AUS_WZ || `${process.env.ANDROID_HOME || process.env.HOME + '/Android/sdk'}/build-tools/34.0.0`;

// Eigener ZIP-Leser (Release-Audit run-3 Runde 3, KRITISCH): Info-ZIP unzip (Debian, UNICODE_SUPPORT) nimmt beim Auflisten, Entpacken und bei Mustern
// den UTF-8-Namen aus dem Zusatzfeld 0x7075, Android/libziparchive, aapt2 und apksigner den Rohnamen — eine präparierte APK zeigte der Endkontrolle
// das Original-classes.dex, dem Gerät eines ohne FLAG_SECURE. Die Endkontrolle liest darum das Central Directory selbst (Rohnamen wie Android) und
// lehnt alles ab, worin sich Leser unterscheiden können: Zusatzfelder oder Kommentare im Central Directory, Local-Header-Name/Methode ≠ CD,
// Verschlüsselung, andere Methoden als 0/8, ZIP64/mehrteilig, Namen außerhalb von [A-Za-z0-9._-/] bzw. mit //, ./, ../, führendem /, doppelte Namen,
// Datei und Ordner gleichen Namens, Inhalt mit falscher Länge oder CRC. Inhalt entpackt node selbst (inflateRaw), unzip kommt nicht mehr vor.
// Runde 4: Ordner-Einträge (könnten Daten tragen, die keine Prüfung sieht, Capacitor liefert sie aus), Flags außer Bit 11 bzw. CD ≠ Local Header (Data
// Descriptor u. a.), Local-Header-CRC/Größen ≠ CD, Deflate-Strom, der nicht genau csz Bytes verbraucht (das Gerät bricht bei Restdaten ab, node nicht),
// und jedes Layout außer „lückenlos in CD-Reihenfolge ab 0, Ende = Beginn des Signing Blocks“ (sonst läge ein Eintrag außerhalb der v2-Prüfsumme).
// Die echte APK erfüllt das alles (gemessen 06.12.2026: 522 Einträge, Flags 0, 0 Ordner, 0 Lücken).
function readZip(apk) {
  const b = readFileSync(apk), e = b.length - 22, bad = m => { throw new Error(`ZIP-Aufbau: ${m}`); };
  if (e < 0 || b.readUInt32LE(e) !== 0x06054b50 || b.readUInt16LE(e + 20) !== 0) bad('EOCD nicht am Dateiende');
  const n = b.readUInt16LE(e + 10), cdSize = b.readUInt32LE(e + 12), cdOff = b.readUInt32LE(e + 16);
  if (b.readUInt16LE(e + 4) || b.readUInt16LE(e + 6) || b.readUInt16LE(e + 8) !== n || n === 0xffff || cdOff === 0xffffffff) bad('mehrteilig/ZIP64');
  if (cdOff + cdSize !== e) bad('Central Directory endet nicht an der EOCD');
  let dataEnd = cdOff;   // Ende der Einträge = Beginn des Signing Blocks (falls vorhanden), sonst des Central Directory
  if (cdOff >= 32 && b.toString('latin1', cdOff - 16, cdOff) === 'APK Sig Block 42') {
    const sz = Number(b.readBigUInt64LE(cdOff - 24)); dataEnd = cdOff - sz - 8;
    if (dataEnd < 0 || Number(b.readBigUInt64LE(dataEnd)) !== sz) bad('Kopf des Signing Blocks');
  }
  const entries = [], seen = new Set();
  let p = cdOff, next = 0;
  for (let i = 0; i < n; i++) {
    if (p + 46 > e || b.readUInt32LE(p) !== 0x02014b50) bad(`Central-Directory-Eintrag ${i}`);
    const flags = b.readUInt16LE(p + 8), meth = b.readUInt16LE(p + 10), crc = b.readUInt32LE(p + 16), csz = b.readUInt32LE(p + 20), usz = b.readUInt32LE(p + 24);
    const nl = b.readUInt16LE(p + 28), xl = b.readUInt16LE(p + 30), cl = b.readUInt16LE(p + 32), lho = b.readUInt32LE(p + 42);
    const name = b.toString('latin1', p + 46, p + 46 + nl);
    if (xl || cl) bad(`Zusatzfeld/Kommentar im Central Directory (${name})`);
    if (flags & ~0x0800) bad(`Flags ${flags} (${name}; verschlüsselt, Data Descriptor …)`);   // nur Bit 11 (UTF-8-Name) erlaubt — Namen sind ohnehin ASCII
    if (meth !== 0 && meth !== 8) bad(`Methode ${meth} (${name})`);
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) || /(^|\/)\.{1,2}(\/|$)/.test(name)) bad(`Eintragsname nicht eindeutig lesbar oder Ordner-Eintrag (${JSON.stringify(name)})`);
    const key = name.replace(/\/$/, '');
    if (seen.has(key)) bad(`Eintragsname doppelt (${name})`);
    seen.add(key);
    if (lho + 30 > cdOff || b.readUInt32LE(lho) !== 0x04034b50) bad(`Local Header (${name})`);
    const lnl = b.readUInt16LE(lho + 26), lxl = b.readUInt16LE(lho + 28), start = lho + 30 + lnl + lxl;
    if (b.toString('latin1', lho + 30, lho + 30 + lnl) !== name || b.readUInt16LE(lho + 8) !== meth || b.readUInt16LE(lho + 6) !== flags
      || b.readUInt32LE(lho + 14) !== crc || b.readUInt32LE(lho + 18) !== csz || b.readUInt32LE(lho + 22) !== usz) bad(`Local Header ≠ Central Directory (${name})`);
    if (lho !== next) bad(`Eintrag nicht lückenlos in CD-Reihenfolge (${name})`);
    next = start + csz;
    if (next > dataEnd) bad(`Daten im Signing Block oder Central Directory (${name})`);
    entries.push({ name, dir: name.endsWith('/'), meth, crc, csz, usz, start });
    p += 46 + nl;
  }
  if (p !== cdOff + cdSize) bad('Länge des Central Directory');
  if (next !== dataEnd) bad('Lücke zwischen dem letzten Eintrag und dem Signing Block');
  const cache = new Map();
  const data = en => {
    if (cache.has(en)) return cache.get(en);
    const raw = b.subarray(en.start, en.start + en.csz);
    let out = raw;
    if (en.meth === 8) { const r = inflateRawSync(raw, { info: true }); out = r.buffer;
      if (r.engine.bytesWritten !== en.csz) throw new Error(`ZIP-Aufbau: Deflate-Strom von ${en.name} verbraucht nicht genau ${en.csz} Bytes`); }
    if (out.length !== en.usz || (crc32(out) >>> 0) !== en.crc) throw new Error(`ZIP-Aufbau: Inhalt von ${en.name} (Länge/CRC)`);
    cache.set(en, out); return out;
  };
  for (const en of entries) data(en);   // JEDEN Eintrag sofort prüfen (Länge, CRC, Deflate-Verbrauch), nicht erst beim Lesen
  const files = entries;   // Ordner-Einträge lehnt die Namensregel ab (Runde 4)
  return { names: entries.map(x => x.name), files, get: name => { const f = files.find(x => x.name === name); return f ? data(f) : null; }, data };
}

// Signing Block der APK (Querfund 13 aus Alien Notes run-13 H-1): IDs der Paare in Dateireihenfolge, null = kein Block.
function sigBlockIds(apk) {
  const b = readFileSync(apk);
  const e = b.length - 22;
  if (e < 0 || b.readUInt32LE(e) !== 0x06054b50 || b.readUInt16LE(e + 20) !== 0) throw new Error('EOCD nicht am Dateiende');
  const cd = b.readUInt32LE(e + 16);
  if (cd > e) throw new Error('Central Directory hinter der EOCD');
  if (cd < 32 || b.toString('latin1', cd - 16, cd) !== 'APK Sig Block 42') return null;
  const sz = Number(b.readBigUInt64LE(cd - 24)), st = cd - sz - 8;
  if (st < 0 || Number(b.readBigUInt64LE(st)) !== sz) throw new Error('Kopf des Signing Blocks');
  const ids = [];
  let p = st + 8;
  while (p < cd - 24) {
    const len = Number(b.readBigUInt64LE(p));
    if (len < 4 || p + 8 + len > cd - 24) throw new Error('Paar im Signing Block');
    ids.push(b.readUInt32LE(p + 8).toString(16).padStart(8, '0'));
    p += 8 + len;
  }
  if (p !== cd - 24) throw new Error('Ende des Signing Blocks');
  return ids;
}
// Signatur: genau v1 (CERT.SF/CERT.RSA/MANIFEST.MF) + v2, im Signing Block nur v2 (+ Füllung 0x42726577), kein Eintragsname doppelt
function signatureProblems(apk, zip) {
  const problems = [];
  const ids = sigBlockIds(apk), got = ids ? ids.join(' ') : 'kein';
  if (got !== '7109871a' && got !== '7109871a 42726577') problems.push(`Signing Block nicht genau v2 (+ Füllung): ${got}${/504b4453/.test(got) ? ' — DEPENDENCY_INFO (dependenciesInfo nicht abgeschaltet)' : ''}`);
  const names = zip.names;
  const seen = new Set(), dup = new Set();
  for (const n of names) (seen.has(n) ? dup : seen).add(n);
  if (dup.size) problems.push(`doppelte Eintragsnamen: ${[...dup].slice(0, 3).join(', ')}`);
  const sig = names.filter(n => /^META-INF\/([^/]+\.(SF|RSA|EC|DSA)|MANIFEST\.MF)$/i.test(n)).sort();
  if (sig.join(' ') !== 'META-INF/CERT.RSA META-INF/CERT.SF META-INF/MANIFEST.MF') problems.push(`Signaturdateien nicht genau CERT.RSA/CERT.SF/MANIFEST.MF (${sig.join(', ') || 'keine'})`);
  return problems;
}
if (process.argv[2] === '--check-sigblock') {
  let p;
  try { p = signatureProblems(process.argv[3], readZip(process.argv[3])); } catch (e) { p = [`APK-Aufbau nicht wie erwartet (${e.message})`]; }
  console.log(p.length ? 'FEHLER: ' + p.join('; ') : 'Signatur: nur v1 + v2 (Signing Block ohne Zusatzblock), keine doppelten Einträge.');
  process.exit(p.length ? 1 : 0);
}
if (process.argv[2] === '--check-fileprovider') {
  const p = fileProviderProblems(process.argv[3], `${toolDir()}/aapt2`);
  console.log(p.length ? 'FEHLER: ' + p.join('; ') : 'FileProvider eng gefasst (Documents/ + Cache).');
  process.exit(p.length ? 1 : 0);
}

// Bytecode der MainActivity (v1.10.1, seit v1.13 hier statt in build-apk.sh, plus FLAG_SECURE — Audit run-2 H5: vorher nur im Java-Quelltext
// geprüft). R8 lagert setImportantForAutofill wegen minSdk 22 in eine ApiModelOutline-Hilfsklasse aus — Aufruf direkt ODER über die Hilfsklasse.
const MAIN_DEX = [
  ['FLAG_SECURE', /#int 8192\b[\s\S]*Landroid\/view\/Window;\.addFlags:\(I\)V/],
  ['getSystemService("autofill") → null', /const-string v[0-9]+, "autofill"/],
  ['getSystemService sonst an BridgeActivity', /invoke-super [^\n]*BridgeActivity;\.getSystemService/],
  ['Restore-Extras entfernt', /"android\.view\.autofill\.extra\.RESTORE_SESSION_TOKEN"/],
  ['Restore-Extras entfernt (Cross-Activity)', /"android\.view\.autofill\.extra\.RESTORE_CROSS_ACTIVITY"/],
  ['dropAutofillRestore', /MainActivity;\.dropAutofillRestore/],
  ['setImportantForAutofill', /setImportantForAutofill|ExternalSyntheticApiModelOutline[0-9]*;\.m:\(Landroid\/view\/View;I\)V/],
  // v2.0: Registrierung des Biometric-Plugins und uhrfeste Wegzeit (Audit run-2 F4)
  ['registerPlugin(BiometricPlugin)', /const-class v[0-9]+, Lorg\/alieninvestor\/ausgaben\/BiometricPlugin;[\s\S]*;\.registerPlugin:\(Ljava\/lang\/Class;\)V/],
  ['elapsedRealtime (Wegzeit)', /Landroid\/os\/SystemClock;\.elapsedRealtime:\(\)J/],
  ['Meldung aiaway', /const-string v[0-9]+, "aiaway"[\s\S]*Lcom\/getcapacitor\/Bridge;\.triggerWindowJSEvent:\(Ljava\/lang\/String;Ljava\/lang\/String;\)V/]
];
// Bytecode des BiometricPlugin (v2.0): Klasse vorhanden (Capacitor hält @CapacitorPlugin-Klassen samt Methoden bei R8), eigene Aliasse, Schlüssel an
// starke Biometrie gebunden und bei neuem Finger ungültig, Kanarie, AAD angewendet
const BIO_DEX = [
  ['eigener Slot-Alias', /const-string v[0-9]+, "ausgaben-tracker-bio"/],
  ['Kanarien-Alias', /const-string v[0-9]+, "ausgaben-tracker-bio-canary"/],
  ['Slot-Datei', /const-string v[0-9]+, "ausgaben-tracker-bio\.json"/],
  ['setUserAuthenticationRequired', /KeyGenParameterSpec\$Builder;\.setUserAuthenticationRequired:\(Z\)/],
  ['setInvalidatedByBiometricEnrollment', /KeyGenParameterSpec\$Builder;\.setInvalidatedByBiometricEnrollment:\(Z\)/],
  ['Methoden status/enroll/unlock/disable/available', /name\s*: 'status'[\s\S]*name\s*: 'enroll'|name\s*: 'enroll'[\s\S]*name\s*: 'status'/],
  ['AAD (updateAAD)', /Ljavax\/crypto\/Cipher;\.updateAAD:\(\[B\)V/],
  ['BOOT_COUNT', /const-string v[0-9]+, "boot_count"/]
];

// ── v2.0 (Audit run-3 #3): Manifest, Datensicherungs-Regeln, Konfiguration, Plugin-Liste und Bytecode an der FERTIGEN APK ──
// Manifest als Baum (aapt2): App-ID, nicht debuggable, genau EINE Activity = MainActivity mit dem einzigen MAIN/LAUNCHER, kein activity-alias,
// dataExtractionRules aufgelöst und deren Inhalt = Zweitkopie (je fünf exclude in cloud-backup und device-transfer, kein include). Muster Sachwert-Tresor
// build-apk.sh (Komponenten, debuggable, Regeln) — eine zweite Activity ohne FLAG_SECURE, ein umbenannter Launcher (MainActivity liefe nie) oder
// debuggable (WebView-Debugging + Plugin-Logging samt Fingerabdruck-Geheimnis) fielen sonst nirgends auf.
function manifestProblems(apk, aapt2) {
  const run = args => execFileSync(aapt2, args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  const p = [], tree = aaptTree(run(['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk]));
  let man = null, app = null; const acts = [], aliases = [], mains = [], launchers = [];
  walkTree(tree, n => {
    if (n.tag === 'manifest') man = man || n;
    if (n.tag === 'application') app = app || n;
    if (n.tag === 'activity') acts.push(n);
    if (n.tag === 'activity-alias') aliases.push(n);
    if (n.tag === 'action' && aAttr(n, 'name') === 'android.intent.action.MAIN') mains.push(n);
    if (n.tag === 'category' && aAttr(n, 'name') === 'android.intent.category.LAUNCHER') launchers.push(n);
  });
  if (!man || man.attrs.package !== 'org.alieninvestor.ausgaben') p.push(`App-ID ${man && man.attrs.package}`);
  if (!app) return p.concat(['keine application']);
  const dbg = aAttr(app, 'debuggable'); if (dbg !== undefined && !/^(false|0x0)$/.test(String(dbg))) p.push(`debuggable=${dbg}`);
  const inAct = x => acts.length === 1 && (function has(n) { return n === x || n.children.some(has); })(acts[0]);
  if (acts.length !== 1 || aAttr(acts[0], 'name') !== 'org.alieninvestor.ausgaben.MainActivity' || aliases.length) p.push(`Activities: ${acts.map(a => aAttr(a, 'name')).join(', ')}${aliases.length ? ' + activity-alias' : ''} (erwartet genau MainActivity)`);
  if (mains.length !== 1 || launchers.length !== 1 || !inAct(mains[0]) || !inAct(launchers[0])) p.push('MAIN/LAUNCHER nicht genau einmal in MainActivity');
  const rid = aAttr(app, 'dataExtractionRules');
  if (!rid || !/^@0x[0-9a-f]{8}$/.test(rid)) return p.concat(['dataExtractionRules fehlen']);
  const res = run(['dump', 'resources', apk]).split('\n');
  const at = res.findIndex(l => new RegExp(`^\\s+resource ${rid.slice(1)} `).test(l));
  const files = [];
  for (let i = at + 1; at >= 0 && i < res.length && !/^\s+resource /.test(res[i]) && !/^\s*type /.test(res[i]); i++) { const c = res[i].match(/^\s+\(([^)]*)\) \(file\) (\S+)/); if (c) files.push(c); }
  if (files.length !== 1 || files[0][1] !== '') return p.concat([`dataExtractionRules in ${files.length} Fassungen`]);
  const doc = aaptTree(run(['dump', 'xmltree', '--file', files[0][2], apk]));
  const root = doc.children.length === 1 ? doc.children[0] : null;
  const sect = t => root && root.children.filter(c => c.tag === t);
  const okSect = list => list && list.length === 1 && list[0].children.every(c => c.tag === 'exclude' && !c.children.length && Object.keys(c.attrs).join(',') === 'domain')   // Runde 2 B4: kein path
    && JSON.stringify(list[0].children.map(c => c.attrs.domain).sort()) === JSON.stringify([...RULE_DOMAINS].sort());
  if (!root || root.tag !== 'data-extraction-rules' || root.children.length !== 2 || !okSect(sect('cloud-backup')) || !okSect(sect('device-transfer'))) p.push('data-extraction-rules ≠ „nichts sichern“ (je fünf exclude, kein include)');
  return p;
}
// Konfiguration und Plugin-Liste der FERTIGEN APK (Audit run-3 #3): die CLI kopiert apk/capacitor.config.json bei `cap sync` nach assets/ — kein anderer
// Schritt prüfte sie; loggingBehavior "production" schriebe das 32-Byte-Geheimnis aus enroll nach logcat, webContentsDebuggingEnabled öffnete chrome://inspect.
// Erlaubt ist GENAU der heutige Inhalt (Schlüsselmenge und Werte); die Plugin-Liste ist byte-genau gepinnt (nur Filesystem + Share; Biometric registriert
// die MainActivity selbst).
const PLUGINS_SHA = 'ab6f86fcdb7e92aa4c8449d50781c33e65f2e4ba2e92424385c25cda80be3b4f';
function assetProblems(zip) {
  const p = [], rd = name => zip.get(name);
  const cfgRaw = rd('assets/capacitor.config.json');
  let cfg = null; try { cfg = JSON.parse(String(cfgRaw)); } catch (_) { cfg = null; }
  const want = { appId: 'org.alieninvestor.ausgaben', appName: 'Ausgaben-Tracker', webDir: 'www', android: { allowMixedContent: false }, cordova: { preferences: { DisableDeploy: 'true' } } };
  const canon = o => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)) ? Object.fromEntries(Object.keys(v).sort().map(x => [x, v[x]])) : v);
  if (!cfg || canon(cfg) !== canon(want) || /\\u/.test(String(cfgRaw))) p.push('assets/capacitor.config.json ≠ erlaubter Inhalt (appId, appName, webDir, android.allowMixedContent=false, DisableDeploy)');
  const plug = rd('assets/capacitor.plugins.json');
  if (!plug || createHash('sha256').update(plug).digest('hex') !== PLUGINS_SHA) p.push('assets/capacitor.plugins.json ≠ geprüfte Liste (Filesystem + Share)');
  return p;
}
// Bytecode-Pin (Audit run-3 #3, Muster Sachwert-Tresor PIN_APPMETH): SHA-256 über alle App-Klassen (org/alieninvestor/ausgaben, ohne R und BuildConfig) —
// Klassenkopf, Felder, je Methode Name/Typ/Zugriff, Befehle ohne Dex-Indizes und die Catch-Tabellen; Zeilennummern und Variablen bleiben draußen.
// Fängt jede semantische Änderung (fehlender Wegzeit-Stempel, FLAG_SECURE über LayoutParams entfernt, setUserAuthenticationRequired(false) …), auch
// bei einer von Hand gebauten APK. Neu pinnen nur nach Review: node apk/patch-hardening.mjs --print-dexpin <apk>.
const APP_DEX_SHA = 'c227bc4b339513099f527a20122155688401bc50c396eccb035b5f91d96843d1:7';
// Klassen EINES dexdump-Laufs (eine dex-Datei): der Kopf vor „Class #0“ fällt weg (Runde 2 B9: sonst hing der Kopf der nächsten dex-Datei samt
// Prüfsumme an der letzten Klasse); der Deskriptor kommt nur aus der Zeile direkt unter „Class #N“ (Runde 2 B1: eine Zeichenkette
// „Class descriptor : '…/R;'“ im Code schloss eine Mutanten-Klasse vom Pin aus — dexdump escaped Strings, keine Zeile beginnt so).
function dexClasses(dump) {
  return dump.split(/\n(?=Class #\d+\s)/).slice(1).map(block => {
    const d = block.match(/^Class #\d+[^\n]*\n {2}Class descriptor {2}: '([^'\n]+)'\n/);
    if (!d) throw new Error('dexdump: Klasse ohne Deskriptor-Zeile');
    return { desc: d[1], block };
  });
}
// dumps = je dex-Datei ein dexdump -d. Gleicher Deskriptor in zwei dex-Dateien (Runde 2 B1: zur Laufzeit gewinnt eine — welche, entscheidet nicht
// der Pin) ergibt einen Wert, der nie dem Pin gleicht.
function appDexParts(dumps) {
  const all = dumps.flatMap(dexClasses), seen = new Set();
  for (const c of all) { if (seen.has(c.desc)) return { dup: c.desc, parts: [] }; seen.add(c.desc); }
  const norm = b => { let skip = false; return b.split('\n').map(l => {
    if (/^\s*(positions|locals)\s*:/.test(l)) { skip = true; return null; }          // Zeilennummern und Variablen: nicht semantisch
    if (/^\s*(#\d+\s*:|catches\s*:|(Direct|Virtual) methods|source_file_idx)/.test(l)) skip = false;
    if (skip || /^\s*source_file_idx/.test(l) || /^\s*Class #\d+/.test(l) || /^(Processing|Opened) '/.test(l)) return null;   // Klassennummer hängt von fremden Klassen ab
    const ins = l.match(/\|[0-9a-f]{4}: (.*)$/); if (ins) return 'I ' + ins[1].replace(/ \/\/ (method|field|string|type|call_site|proto)@[0-9a-f]+/g, '');
    if (/^[0-9a-f]{6}:/.test(l)) return null;   // Kopfzeile mit Dateiadresse
    return l.trim().replace(/^#\d+\s*:\s*\(in [^)]*\)/, '#');
  }).filter(x => x !== null && x !== '').join('\n'); };
  const parts = all.filter(c => c.desc.startsWith('Lorg/alieninvestor/ausgaben/') && !/^Lorg\/alieninvestor\/ausgaben\/(R|R\$.*|BuildConfig);$/.test(c.desc))
    .map(c => ({ desc: c.desc, text: norm(c.block) }));
  return { dup: null, parts };
}
function appDexSha(dumps) {
  const { dup, parts } = appDexParts(dumps);
  if (dup) return `Klasse doppelt (${dup})`;
  const t = parts.map(x => x.text).sort();
  return createHash('sha256').update(t.join('\n=====\n'), 'utf8').digest('hex') + ':' + t.length;
}

// Inhalts-Pins der fertigen APK (Release-Audit run-3 Runde 2 B1–B6, Muster Sachwert-Tresor PIN_EINTRAEGE/PIN_MANIFEST/CAP_ASSETS): jeder Eintrag außerhalb
// von assets/public/ (dex, Ressourcen samt data_extraction_rules, resources.arsc, assets/native-bridge.js, Konfiguration, Plugin-Liste, dexopt, Kotlin- und
// META-INF-Dateien) plus die beiden eingespritzten Cordova-Dateien unter assets/public/ — nach Inhalt; ohne AndroidManifest.xml (Version) und die drei
// Signaturdateien. Das Manifest als ganzer aapt2-Baum mit maskiertem versionCode/versionName (die Version prüft wz_version gegen VERSION).
// Das Frontend (assets/public/) prüft make-release.sh in beide Richtungen gegen den Tag. Neu pinnen nur nach Review:
// node apk/patch-hardening.mjs --print-pins <apk> > apk/apk-pins.txt; git diff apk/apk-pins.txt zeigt, welcher Eintrag sich geändert hat.
const ENTRIES_SHA = '39124b1c3090c8bb2fc19f80572073eaaea4193edf3b86167f4eb597baddfb24:504';
const MANIFEST_SHA = '7b5145f9aaf61d17b93434e7e13426e0c7d3aa1d8b6794626ff5ba2879ac5f78';
const SIG_FILES = ['META-INF/CERT.RSA', 'META-INF/CERT.SF', 'META-INF/MANIFEST.MF'];
const CORDOVA = ['assets/public/cordova.js', 'assets/public/cordova_plugins.js'];
function entryLines(zip) {   // doppelte oder mehrdeutige Namen hat readZip schon abgelehnt
  return zip.files.filter(f => f.name !== 'AndroidManifest.xml' && !SIG_FILES.includes(f.name) && (!f.name.startsWith('assets/public/') || CORDOVA.includes(f.name)))
    .sort((a, b) => a.name < b.name ? -1 : 1).map(f => `${createHash('sha256').update(zip.data(f)).digest('hex')}  ${f.name}`);
}
const entriesSha = lines => lines ? createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex') + ':' + lines.length : 'doppelte Eintragsnamen';
// Jede Zeile des aapt2-Baums streng nach Grammatik (Runde 3, Prüfer #4): aapt2 gibt Zeilenumbrüche in Attribut-Strings roh aus — ein String hätte sonst
// folgende Attribute oder Kind-Elemente „vorspielen“ können, während die Plattform sie nicht sieht. Gequotete Werte müssen ihrem Raw-Teil gleichen.
const MAN_LINE = [/^ *N: [a-z]+=http:\/\/schemas\.android\.com\/apk\/res\/android( \(line=\d+\))?$/, /^ *E: [a-z][a-z-]* \(line=\d+\)$/,
  /^ *A: [A-Za-z][A-Za-z0-9:\/._-]*(\(0x[0-9a-f]{8}\))?=(?:"([^"\x00-\x1f]*)" \(Raw: "\2"\)|[^\s"]+)$/];
const manifestMasked = (apk, aapt2) => [execFileSync(aapt2, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk], { encoding: 'utf8', maxBuffer: 1 << 30 })]
  .map(t => { const bad = t.split('\n').filter(l => l && !MAN_LINE.some(r => r.test(l))); return bad.length ? `UNGÜLTIGE ZEILE: ${JSON.stringify(bad[0])}\n${t}` : t; })[0]
  .replace(/^(\s*A: http:\/\/schemas\.android\.com\/apk\/res\/android:versionCode\(0x0101021b\)=).*$/m, '$1VC')
  .replace(/^(\s*A: http:\/\/schemas\.android\.com\/apk\/res\/android:versionName\(0x0101021c\)=).*$/m, '$1VN');
const sha = t => createHash('sha256').update(t, 'utf8').digest('hex');
function dexDumps(zip, bt) {   // jede dex-Datei der Wurzel (Android lädt classes.dex, classes2.dex …), aus dem eigenen Leser
  const tmp = mkdtempSync(join(tmpdir(), 'ausgaben-dex-')), dumps = [];
  try { for (const f of zip.files.filter(f => /^classes\d*\.dex$/.test(f.name)).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const out = join(tmp, f.name); writeFileSync(out, zip.data(f));
      dumps.push(execFileSync(`${bt}/dexdump`, ['-d', out], { encoding: 'utf8', maxBuffer: 1 << 30 })); } }
  finally { rmSync(tmp, { recursive: true, force: true }); }
  return dumps;
}
if (process.argv[2] === '--print-dexpin') { console.log(appDexSha(dexDumps(readZip(process.argv[3]), toolDir()))); process.exit(0); }
// Review-Ausgabe aller Pins (Runde 2 B10): Werte zum Einsetzen, darunter die Listen (Einträge, Manifest, je App-Klasse ein Hash) für den git-Diff.
if (process.argv[2] === '--print-pins') {
  const apk = process.argv[3], bt = toolDir(), zip = readZip(apk), lines = entryLines(zip), man = manifestMasked(apk, `${bt}/aapt2`), dumps = dexDumps(zip, bt);
  const { parts } = appDexParts(dumps);
  console.log(`ENTRIES_SHA = '${entriesSha(lines)}'\nMANIFEST_SHA = '${sha(man)}'\nAPP_DEX_SHA = '${appDexSha(dumps)}'`);
  console.log('\n--- Einträge (sha256  Name) ---\n' + (lines || ['doppelte Eintragsnamen']).join('\n'));
  console.log('\n--- App-Klassen (sha256 der normalisierten Klasse  Deskriptor) ---\n' + parts.map(x => `${sha(x.text)}  ${x.desc}`).sort((a, b) => a.slice(66) < b.slice(66) ? -1 : 1).join('\n'));
  console.log('\n--- Manifest (aapt2 xmltree, Version maskiert) ---\n' + man);
  process.exit(0);
}

// --check-www <apk> < liste: Frontend der APK = Liste („sha256  relativer/pfad“ je Zeile, wie sha256sum) in BEIDE Richtungen, außer den zwei Dateien,
// die `cap sync` hinzufügt (die pinnt ENTRIES_SHA). build-apk.sh schickt die Hashes von www/ direkt nach build-www.sh — vor dem ersten npm-Code —, damit
// auch die APK für den Gerätetest kein fremdes Frontend trägt (Runde 3, Prüfer #2); make-release.sh schickt die Hashes von public/ im Tag.
// Gelesen mit dem eigenen ZIP-Leser (Rohnamen wie Android). Bei Abweichung wird die APK gelöscht.
if (process.argv[2] === '--check-www') {
  const apk = process.argv[3], want = new Map(), problems = [];
  for (const l of readFileSync(0, 'utf8').split('\n').filter(Boolean)) {
    const m = l.match(/^([0-9a-f]{64}) [ *]([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)$/);
    if (!m || /(^|\/)\.{1,2}(\/|$)/.test(m[2])) { problems.push(`Listenzeile unlesbar: ${JSON.stringify(l.slice(0, 120))}`); continue; }
    want.set('assets/public/' + m[2], m[1]);
  }
  if (want.size < 6) problems.push(`Liste zu kurz (${want.size} Dateien)`);
  let zip = null; try { zip = readZip(apk); } catch (e) { problems.push(e.message); }
  if (zip) {
    const have = zip.files.filter(f => f.name.startsWith('assets/public/') && !CORDOVA.includes(f.name));
    for (const f of have) {
      if (!want.has(f.name)) { problems.push(`zusätzlich in der APK: ${f.name}`); continue; }
      if (createHash('sha256').update(zip.data(f)).digest('hex') !== want.get(f.name)) problems.push(`abweichend: ${f.name}`);
    }
    for (const n of want.keys()) if (!have.some(f => f.name === n)) problems.push(`fehlt in der APK: ${n}`);
  }
  if (problems.length) {
    console.error(`FEHLER: Frontend der APK ≠ geprüfter Stand (${apk}): ${problems.slice(0, 8).join('; ')}${problems.length > 8 ? ` … (${problems.length})` : ''} — APK gelöscht!`);
    try { unlinkSync(apk); } catch (_) {}
    process.exit(1);
  }
  console.log(`Frontend geprüft: ${want.size} Dateien byte-gleich in assets/public/, keine zusätzlichen (außer cordova.js, cordova_plugins.js).`);
  process.exit(0);
}

// --check-apk <apk>: Prüfungen an der FERTIGEN APK, nicht an Zwischendateien (Audit run-2). Laufen in build-apk.sh UND in make-release.sh —
// eine APK aus einem anderen Build-Weg (Gradle von Hand, Android Studio, nach `npm ci` ungepatcht) kommt so nicht raus. Bei einem Verstoß
// wird die APK gelöscht; jeder Werkzeugfehler bricht ab.
if (process.argv[2] === '--check-apk') {
  const apk = process.argv[3];
  const bt = toolDir();
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  const problems = [];
  let perms = [], zip;
  // ZIP-Aufbau zuerst (Runde 3): was der eigene Leser ablehnt, ist kein Werkzeugfehler, sondern eine verdächtige APK → löschen
  try { zip = readZip(apk); } catch (e) {
    console.error(`FEHLER: APK-Prüfung (${apk}): ${e.message} — APK gelöscht!`); try { unlinkSync(apk); } catch (_) {} process.exit(1);
  }
  try {
    problems.push(...signatureProblems(apk, zip));
    const out = run(`${bt}/aapt2`, ['dump', 'permissions', apk]);
    perms = [...out.matchAll(/^uses-permission(?:-sdk-23)?: name='([^']+)'/gm)].map(x => x[1]);
    const extra = perms.filter(n => !ALLOWED_PERMS.has(n));
    if (extra.length) problems.push(`unerlaubte Berechtigungen: ${extra.join(', ')}`);
    if (/android\.permission\.INTERNET/.test(out)) problems.push('INTERNET-Berechtigung vorhanden');
    if (!perms.includes('android.permission.USE_BIOMETRIC')) problems.push('USE_BIOMETRIC fehlt (Fingerabdruck-Entsperren wäre tot)');
    if (out.split('\n').some(l => /USE_FINGERPRINT'/.test(l) && !/maxSdkVersion='27'/.test(l))) problems.push('USE_FINGERPRINT ohne maxSdkVersion=27');
    let app = null;
    walkTree(aaptTree(run(`${bt}/aapt2`, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk])), n => { if (n.tag === 'application') app = app || n; });
    if (!app || !/^(false|0x0)$/.test(String(aAttr(app, 'allowBackup')))) problems.push(`allowBackup nicht false (${app ? aAttr(app, 'allowBackup') : 'keine application'})`);

    let shareDex = '', mainDex = '', bioDex = '';
    const outl = new Map();   // R8/D8-Hilfsklassen für API-Aufrufe über minSdk (z. B. Lcom/getcapacitor/Bridge$$ExternalSyntheticApiModelOutline0;)
    const dumps = dexDumps(zip, bt);
    for (const { desc, block } of dumps.flatMap(dexClasses)) {   // Deskriptor nur aus der Kopfzeile (Runde 2 B1)
      if (desc.startsWith('Lcom/capacitorjs/plugins/share/')) shareDex += block;
      if (desc === 'Lorg/alieninvestor/ausgaben/MainActivity;') mainDex += block;
      if (/^Lorg\/alieninvestor\/ausgaben\/BiometricPlugin[;$]/.test(desc)) bioDex += block;
      if (/ExternalSyntheticApiModelOutline[0-9]*;$/.test(desc)) outl.set(desc, (outl.get(desc) || '') + block);
    }
    if (!/Class descriptor\s*:\s*'Lcom\/capacitorjs\/plugins\/share\/SharePlugin;'/.test(shareDex)) problems.push('SharePlugin nicht im Bytecode');
    const bad = shareDex.match(/Superclass\s*:\s*'Landroid\/content\/BroadcastReceiver;'|Landroid\/content\/BroadcastReceiver;Landroid\/content\/IntentFilter;|android\.intent\.extra\.CHOSEN_COMPONENT|;\.registerReceiver|PendingIntent;\.getBroadcast|getIntentSender/);
    if (bad) problems.push(`Share-Plugin enthält noch Receiver/Rückruf (${bad[0]})`);
    if (!mainDex) problems.push('MainActivity nicht im Bytecode');
    else for (const [what, re] of MAIN_DEX) if (!re.test(mainDex)) problems.push(`MainActivity ohne ${what}`);
    if (!/Class descriptor\s*:\s*'Lorg\/alieninvestor\/ausgaben\/BiometricPlugin;'/.test(bioDex)) problems.push('BiometricPlugin nicht im Bytecode');
    else {
      // Keystore-Setter ab API 23/24 lagert R8 wegen minSdk 22 in eine ApiModelOutline-Hilfsklasse aus (gemessen 06.12.2026: Capacitors
      // Bridge$$ExternalSyntheticApiModelOutline0, wie im Tresor) — geprüft wird das Plugin samt der Hilfsklassen, die es aufruft
      const refs = [...new Set(bioDex.match(/L[^ ;]*ExternalSyntheticApiModelOutline[0-9]*;(?=\.m)/g) || [])];
      const bioAll = bioDex + refs.map(r => outl.get(r) || '').join('');
      for (const [what, re] of BIO_DEX) if (!re.test(bioAll)) problems.push(`BiometricPlugin ohne ${what}`);
    }

    const cfg = (run(`${bt}/aapt2`, ['dump', 'resources', apk]).match(/ xml\/config\n\s+\(\) \(file\) (\S+)/) || [])[1];
    const tree = cfg ? run(`${bt}/aapt2`, ['dump', 'xmltree', '--file', cfg, apk]) : '';
    if (!/A: name="DisableDeploy"[^\n]*\n\s+A: value="?true/.test(tree)) problems.push('DisableDeploy=true fehlt in der config.xml der APK');

    problems.push(...fileProviderProblems(apk, `${bt}/aapt2`));
    problems.push(...manifestProblems(apk, `${bt}/aapt2`));
    problems.push(...assetProblems(zip));
    const dexSha = appDexSha(dumps);
    if (dexSha !== APP_DEX_SHA) problems.push(`Bytecode der App-Klassen ≠ Pin (${dexSha}; nach einem Review mit --print-pins neu setzen)`);
    const ent = entriesSha(entryLines(zip));
    if (ent !== ENTRIES_SHA) problems.push(`Einträge außerhalb von assets/public/ ≠ Pin (${ent}; Review: --print-pins <apk> > apk/apk-pins.txt, git diff)`);
    const manSha = sha(manifestMasked(apk, `${bt}/aapt2`));
    if (manSha !== MANIFEST_SHA) problems.push(`Manifest ≠ Pin (${manSha}; Komponenten, Initializer, Fabrik, Attribut-IDs …; Review mit --print-pins)`);
  } catch (e) {
    console.error(`FEHLER: APK-Prüfung nicht durchführbar (${e.message.split('\n')[0]}) — abgebrochen.`);
    process.exit(1);
  }
  if (problems.length) {
    console.error(`FEHLER: APK-Prüfung (${apk}): ${problems.join('; ')} — APK gelöscht!`);
    try { unlinkSync(apk); } catch (e) {}
    process.exit(1);
  }
  console.log(`APK geprüft (${apk}): Berechtigungen ${perms.join(', ') || 'keine'}; allowBackup=false; nicht debuggable, genau MainActivity als Launcher, dataExtractionRules „nichts sichern“; Konfiguration und Plugin-Liste exakt; Bytecode der App-Klassen = Pin; Einträge außerhalb von assets/public/ und Manifest = Pin; MainActivity mit FLAG_SECURE + Autofill-Hebeln + Plugin-Registrierung + Wegzeit; BiometricPlugin; Share ohne Receiver/Rückruf; DisableDeploy gesetzt; FileProvider nur Documents/ + Cache; Signatur v1 + v2 ohne Zusatzblock.`);
  process.exit(0);
}

// ── Patch-Lauf ────────────────────────────────────────────────────────────────
const INTERNET_RE = /<uses-permission\b[^>]*android\.permission\.INTERNET[^>]*(\/>|>\s*<\/uses-permission>)/g;
const MANIFEST = 'android/app/src/main/AndroidManifest.xml';
let m = readFileSync(MANIFEST, 'utf8');
const before = m;
m = m.replace(/android:allowBackup="true"/g, 'android:allowBackup="false"');
m = m.replace(INTERNET_RE, '');
// v2.0 (Audit run-3 #4, Port Sachwert-Tresor/Alien Pass run-1 #10): allowBackup=false greift seit targetSdk 31 NICHT mehr für die Gerät-zu-Gerät-Übertragung
// (IGNORE_ALLOW_BACKUP_IN_D2D) — ohne dataExtractionRules würden app_webview (localStorage-Tresor samt alter leveldb-Stände) und files/ (Fingerabdruck-Slot)
// mitkopiert. Regeln: nichts sichern, weder Cloud-Backup noch Gerät-zu-Gerät; Inhalt unten gegen eine Zweitkopie geprüft, an der APK in --check-apk.
const XML_DIR = 'android/app/src/main/res/xml';
if (!existsSync(XML_DIR)) mkdirSync(XML_DIR, { recursive: true });
writeFileSync(XML_DIR + '/data_extraction_rules.xml', RULES_XML);
if (!/android:dataExtractionRules=/.test(noComments(m))) m = m.replace(/<application\b/, '<application android:dataExtractionRules="@xml/data_extraction_rules"');
if (readFileSync(XML_DIR + '/data_extraction_rules.xml', 'utf8') !== RULES_XML || !/android:dataExtractionRules="@xml\/data_extraction_rules"/.test(m)) {
  console.error('FEHLER: Datensicherungs-Regeln nicht gesetzt — Build abgebrochen!'); process.exit(1);
}
// v2.0: USE_BIOMETRIC für das Fingerabdruck-Entsperren; USE_FINGERPRINT bringt androidx.biometric ohne maxSdkVersion mit — per tools:node="replace" auf die
// Variante bis API 27 ersetzt, so trägt die APK auf aktuellen Androids nur USE_BIOMETRIC (wie Sachwert-Tresor, Audit run-3 #7)
if (!/android\.permission\.USE_BIOMETRIC/.test(m)) m = m.replace(/<\/manifest>\s*$/, '    <uses-permission android:name="android.permission.USE_BIOMETRIC" />\n</manifest>\n');
if (!/xmlns:tools=/.test(m)) m = m.replace(/<manifest\b/, '<manifest xmlns:tools="http://schemas.android.com/tools"');
if (!/android\.permission\.USE_FINGERPRINT/.test(m)) m = m.replace(/<\/manifest>\s*$/, '    <uses-permission android:name="android.permission.USE_FINGERPRINT" android:maxSdkVersion="27" tools:node="replace" />\n</manifest>\n');
if (m !== before) { writeFileSync(MANIFEST, m); console.log('Manifest gehärtet (allowBackup=false, INTERNET entfernt, USE_BIOMETRIC, USE_FINGERPRINT ≤ 27).'); }
else console.log('Manifest bereits gehärtet.');
assertManifest(m, MANIFEST);

// MainActivity: Quelltext wird bei jeder Abweichung komplett neu geschrieben (nicht nur, wenn FLAG_SECURE fehlt — sonst bliebe eine
// alte Fassung ohne den Autofill-Ausschluss stehen), danach werden alle Härtungen im erzeugten Java geprüft (und im Bytecode: --check-apk).
// Seit v2.0 zusätzlich: Registrierung des Biometric-Plugins (VOR super.onCreate, wie Sachwert-Tresor) und die uhrfeste Wegzeit
// (Audit run-2 F4): onStop merkt SystemClock.elapsedRealtime(), onStart meldet die Differenz als Fensterereignis 'aiaway' {ms} an app.js —
// die Zeit seit dem Gerätestart läuft im Tiefschlaf weiter und lässt sich ohne Root nicht verstellen (anders als Date.now).
const MAIN = 'android/app/src/main/java/org/alieninvestor/ausgaben/MainActivity.java';
// SHA-256 der Java-Vorlagen (v2.0): Änderung an MAIN_SRC oder BIO_SRC = erst Review, dann hier neu pinnen (Prüfung unten, nach dem BiometricPlugin)
const MAIN_SHA = '6e91cb8e6796d25c397ef91973dd01e36deea6b0479a5740e784aa312a8cacf8';
const BIO_SHA = '1fe79489441116838fc9dd1a7314aac34598f60cb5a003252bea396129c548c8';
const MAIN_SRC = `package org.alieninvestor.ausgaben;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.View;
import android.view.WindowManager;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    // Kein Android-Autofill, wirksamer Hebel (v1.10, Querfund Alien Pass v1.13): Chromiums WebView-Autofill holt den AutofillManager
    // über den Context der WebView (= diese Activity); ohne Manager legt es keine Sitzung an und meldet kein Feld an den Dienst.
    // setImportantForAutofill allein wirkt bei WebViews nicht (Gerätetest GrapheneOS 26.09.2026).
    @Override
    public Object getSystemService(String name) {
        if ("autofill".equals(name)) return null;   // Dienstname des AutofillManager (API 26+, Konstante ist nicht öffentlich)
        return super.getSystemService(name);
    }

    // Gegenstück (v1.10.1, Diff-Review Alien Pass v1.15): Activity.restoreAutofillSaveUi() ruft getAutofillManager() OHNE Null-Prüfung,
    // ausgelöst allein durch diese Intent-Extras — jede App könnte die App sonst beim Schließen abstürzen lassen.
    private static void dropAutofillRestore(Intent i) {
        if (i == null) return;
        i.removeExtra("android.view.autofill.extra.RESTORE_SESSION_TOKEN");
        i.removeExtra("android.view.autofill.extra.RESTORE_CROSS_ACTIVITY");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        dropAutofillRestore(intent);
        super.onNewIntent(intent);
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        dropAutofillRestore(getIntent());
        registerPlugin(BiometricPlugin.class);   // Fingerabdruck-Entsperren (v2.0); vor super.onCreate, dort baut Capacitor die Bridge
        super.onCreate(savedInstanceState);
        // Kein Screenshot/Screen-Recording, keine Vorschau im App-Switcher (Recents)
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        // Kein Android-Autofill (API 26+, v1.10 — Querfund Alien Pass v1.12): Die WebView meldet sonst jedes Passwortfeld an den
        // systemweiten Autofill-Dienst — eine fremde App, die den Inhalt zum Speichern anbieten könnte. autocomplete="off" im HTML
        // hält das nicht auf.
        if (Build.VERSION.SDK_INT >= 26) {
            View webView = getBridge().getWebView();
            webView.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        }
    }

    // Uhrfeste Wegzeit (v2.0, Audit run-2 F4): app.js misst die Zeit im Hintergrund mit Date.now — eine zurückgestellte Systemuhr umging
    // damit die Auto-Sperre. Hier misst die Zeit seit dem Gerätestart (elapsedRealtime, zählt im Tiefschlaf weiter, nicht verstellbar);
    // app.js sperrt, wenn die gemeldete Wegzeit länger als die Auto-Sperre ist. Nur eine Zahl, kein Inhalt; ohne Meldung gilt weiter Date.now.
    private long stoppedAt = 0L;

    @Override
    public void onStop() {
        stoppedAt = SystemClock.elapsedRealtime();
        super.onStop();
    }

    @Override
    public void onStart() {
        super.onStart();
        Bridge b = getBridge();
        if (stoppedAt > 0L && b != null) {
            long away = Math.max(0L, SystemClock.elapsedRealtime() - stoppedAt);
            stoppedAt = 0L;
            b.triggerWindowJSEvent("aiaway", "{\\"ms\\":" + away + "}");
        }
    }
}
`;
const cur = readFileSync(MAIN, 'utf8');
if (cur !== MAIN_SRC) { writeFileSync(MAIN, MAIN_SRC); console.log('MainActivity: FLAG_SECURE + Autofill-Ausschluss + Biometric-Plugin + uhrfeste Wegzeit geschrieben.'); }
else console.log('MainActivity bereits gehärtet (FLAG_SECURE + Autofill-Ausschluss + Biometric-Plugin + uhrfeste Wegzeit).');
const jm = readFileSync(MAIN, 'utf8');
const cnt = (t, re) => (t.match(re) || []).length;
if (!jm.includes('FLAG_SECURE') || !jm.includes('setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS)')
    || !jm.includes('if ("autofill".equals(name)) return null;') || !jm.includes('return super.getSystemService(name);')
    || !jm.includes('dropAutofillRestore(getIntent());') || !jm.includes('dropAutofillRestore(intent);')
    || !jm.includes('i.removeExtra("android.view.autofill.extra.RESTORE_SESSION_TOKEN");') || /\/\/[^\n]*if \("autofill"\.equals/.test(jm)
    // v2.0: Plugin-Registrierung genau einmal und VOR super.onCreate; Wegzeit: Stempel in onStop, Meldung in onStart
    || cnt(jm, /registerPlugin\(BiometricPlugin\.class\);/g) !== 1 || jm.indexOf('registerPlugin(BiometricPlugin.class);') > jm.indexOf('super.onCreate(savedInstanceState);')
    || cnt(jm, /SystemClock\.elapsedRealtime\(\)/g) !== 2 || !jm.includes('stoppedAt = SystemClock.elapsedRealtime();\n        super.onStop();')
    || !jm.includes('b.triggerWindowJSEvent("aiaway", "{\\"ms\\":" + away + "}");') || /clearFlags|setFlags|setAttributes|updateViewLayout/.test(jm)) {
  console.error('FEHLER: MainActivity-Härtung unvollständig (FLAG_SECURE / Autofill-Ausschluss / Biometric-Plugin / Wegzeit) — Build abgebrochen!');
  process.exit(1);
}

// 2b) Biometric-Plugin (v2.0, wörtlicher Port Sachwert-Tresor v3.12 / Alien Pass inkl. Audit run-3/run-5/run-8): verwahrt 32 Byte Zufall aus dem JS im
//     Android-Keystore, freigegeben nur nach starker Biometrie mit Bestätigung (Fingerabdrucksensor vorausgesetzt). Der Keystore-Schlüssel ist pro
//     Nutzung gebunden, wird bei neuem Fingerabdruck ungültig, liegt in der StrongBox, wenn vorhanden; Kanarien-Schlüssel hält den Nachweis einer neuen
//     Registrierung über den Neustart. Nach einem Neustart (Boot-Kennung, als AAD mitauthentisiert) meldet status() „reboot“ und löscht Datei + Schlüssel
//     → Passwort-Pflicht, außer der Slot wurde mit keep (Kästchen „auch nach Neustart“) angelegt. Invarianten: BIO-INVARIANTEN.md.
const BIO = 'android/app/src/main/java/org/alieninvestor/ausgaben/BiometricPlugin.java';
const BIO_SRC = `package org.alieninvestor.ausgaben;

import android.content.pm.PackageManager;
import android.os.Build;
import android.os.SystemClock;
import android.provider.Settings;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.FileReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

/** Ausgaben-Tracker v2.0: wörtlicher Port des BiometricPlugin aus Sachwert-Tresor v3.12 (dort aus Alien Pass) — getauscht sind nur Paket,
 *  Keystore-Aliasse, Dateiname und Titel. Versionsangaben in den Kommentaren (v3.2, ≤ v3.1.1 …) sind die des Tresors. */
/** Fingerabdruck-Slot: 32 Byte Zufall (vom JS erzeugt, dort als Wrap-Schlüssel für den DEK benutzt) liegen AES-GCM-verschlüsselt
 *  unter einem Android-Keystore-Schlüssel, der nur nach einem starken Fingerabdruck nutzbar ist (Freigabe pro Nutzung, ungültig bei
 *  neu eingerichtetem Fingerabdruck, StrongBox falls vorhanden; Bestätigung im Prompt verlangt, Fingerabdrucksensor vorausgesetzt).
 *  Die Boot-Kennung ist als GCM-AAD mitauthentisiert; nach einem Neustart meldet status() "reboot" und löscht Datei + Schlüssel.
 *  Ausnahme seit v3.2: Wurde der Slot mit keep=true angelegt (Kästchen beim Aktivieren, ab Werk aus), gilt er über den Neustart hinaus;
 *  dann lautet die AAD boot+"|keep" statt boot — die Wahl ist damit mitauthentisiert und nur durch Neu-Aktivieren änderbar.
 *  Liest keine fremden Daten, braucht nur USE_BIOMETRIC (+ USE_FINGERPRINT bis API 27).
 *  Fehlercodes an JS: cancel | lockout | reboot | invalidated | tampered | none | unavailable | error. */
@CapacitorPlugin(name = "Biometric")
public class BiometricPlugin extends Plugin {
    private static final String ALIAS = "ausgaben-tracker-bio";
    /** Kanarien-Schlüssel (Audit run-5 #1): gleiche Flags wie der Slot-Schlüssel, wird NIE benutzt und beim Neustart NICHT gelöscht.
     *  Er entsteht nur beim bewussten Aktivieren und wird ungültig, sobald ein Fingerabdruck neu registriert wird — so bleibt der
     *  Nachweis einer neuen Registrierung über den Neustart erhalten, obwohl der Slot selbst dort gelöscht wird. */
    private static final String CANARY = "ausgaben-tracker-bio-canary";
    private static final String FILE = "ausgaben-tracker-bio.json";
    private static final int AUTH = BiometricManager.Authenticators.BIOMETRIC_STRONG;

    private File file() { return new File(getContext().getFilesDir(), FILE); }

    /** Boot-Kennung, immer in der GCM-AAD des Slots (Alien-Pass-Audit run-8 #4): zuerst Settings.Global.BOOT_COUNT (API 24+, keine Berechtigung,
     *  monoton, unabhängig von /proc und von der Uhr) als "b:<n>", ersatzweise /proc boot_id ("id:"), zuletzt die Boot-Zeit in Sekunden
     *  ("t:", Toleranz beim Vergleich). Slots von ≤ v3.1.1 tragen "id:"/"t:" und melden nach dem Update einmal reboot → Neu-Bewaffnung nach der Passphrase. */
    private String bootTag() {
        try { int n = Settings.Global.getInt(getContext().getContentResolver(), Settings.Global.BOOT_COUNT); if (n > 0) return "b:" + n; } catch (Exception ignored) {}
        try (BufferedReader r = new BufferedReader(new FileReader("/proc/sys/kernel/random/boot_id"))) {
            String s = r.readLine();
            if (s != null && s.trim().length() >= 8) return "id:" + s.trim();
        } catch (Exception ignored) {}
        return "t:" + ((System.currentTimeMillis() - SystemClock.elapsedRealtime()) / 1000L);
    }
    private boolean sameBoot(String stored) {
        if (stored == null || stored.length() < 3) return false;
        String now = bootTag();
        if (!stored.startsWith("t:") || !now.startsWith("t:")) return stored.equals(now);
        try { return Math.abs(Long.parseLong(stored.substring(2)) - Long.parseLong(now.substring(2))) <= 120; }
        catch (Exception e) { return false; }
    }

    private JSONObject readState() {
        File f = file();
        if (!f.exists()) return null;
        try (BufferedReader r = new BufferedReader(new InputStreamReader(new FileInputStream(f), StandardCharsets.UTF_8))) {
            StringBuilder sb = new StringBuilder(); String line;
            while ((line = r.readLine()) != null) sb.append(line);
            JSONObject o = new JSONObject(sb.toString());
            if (!o.has("iv") || !o.has("ct") || !o.has("boot")) return null;
            return o;
        } catch (Exception e) { return null; }
    }
    private void writeState(JSONObject o) throws Exception {
        try (FileOutputStream out = new FileOutputStream(file())) { out.write(o.toString().getBytes(StandardCharsets.UTF_8)); }
    }
    private void wipe() {
        try { file().delete(); } catch (Exception ignored) {}
        deleteKey(ALIAS);
    }
    /** Slot UND Kanarie verwerfen: bewusstes Deaktivieren, ungültige Registrierung. */
    private void wipeAll() { wipe(); deleteKey(CANARY); }
    private static void deleteKey(String alias) {
        try { KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null); if (ks.containsAlias(alias)) ks.deleteEntry(alias); } catch (Exception ignored) {}
    }
    /** ok | invalidated (seit dem Anlegen wurde ein Fingerabdruck registriert) | missing | error (Keystore vorübergehend) */
    private static String canaryState() {
        try {
            KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
            SecretKey k = (SecretKey) ks.getKey(CANARY, null);
            if (k == null) return "missing";
            Cipher.getInstance("AES/GCM/NoPadding").init(Cipher.ENCRYPT_MODE, k);   // nur init: prüft die Gültigkeit, braucht keinen Fingerabdruck
            return "ok";
        } catch (KeyPermanentlyInvalidatedException e) { return "invalidated"; }
        catch (Exception e) { return "error"; }
    }

    private String availability() {
        if (Build.VERSION.SDK_INT < 23) return "noHardware";
        // Fingerabdrucksensor vorausgesetzt (Audit run-3 #2): der Keystore-Schlüssel gilt zwar für jede starke Biometrie, aber ein reines
        // Gesichtserkennungs-Gerät darf den „Fingerabdruck“-Slot nicht anlegen
        if (!getContext().getPackageManager().hasSystemFeature(PackageManager.FEATURE_FINGERPRINT)) return "noHardware";
        switch (BiometricManager.from(getContext()).canAuthenticate(AUTH)) {
            case BiometricManager.BIOMETRIC_SUCCESS: return "ok";
            case BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE: return "noHardware";
            case BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED: return "noneEnrolled";
            case BiometricManager.BIOMETRIC_ERROR_UNSUPPORTED: return "noStrong";
            default: return "unavailable";
        }
    }

    private void createKey() throws Exception { createKey(ALIAS); }
    private void createKey(String alias) throws Exception {
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        boolean strongBox = Build.VERSION.SDK_INT >= 28 && getContext().getPackageManager().hasSystemFeature("android.hardware.strongbox_keystore");
        for (int attempt = 0; attempt < 2; attempt++) {
            KeyGenParameterSpec.Builder b = new KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256)
                .setRandomizedEncryptionRequired(true).setUserAuthenticationRequired(true);
            if (Build.VERSION.SDK_INT >= 24) b.setInvalidatedByBiometricEnrollment(true);
            if (Build.VERSION.SDK_INT >= 28 && strongBox && attempt == 0) b.setIsStrongBoxBacked(true);
            if (Build.VERSION.SDK_INT >= 30) b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);
            try { kg.init(b.build()); kg.generateKey(); return; }
            catch (Exception e) { if (attempt == 0 && strongBox) continue; throw e; }   // StrongBox nicht nutzbar → TEE-Schlüssel
        }
    }
    private Cipher cipherFor(int mode, byte[] iv) throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore"); ks.load(null);
        SecretKey k = (SecretKey) ks.getKey(ALIAS, null);
        if (k == null) throw new IllegalStateException("nokey");
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        if (mode == Cipher.ENCRYPT_MODE) c.init(mode, k); else c.init(mode, k, new GCMParameterSpec(128, iv));
        return c;
    }

    @PluginMethod
    public void available(PluginCall call) {
        String a = availability(); JSObject o = new JSObject(); o.put("ok", "ok".equals(a)); o.put("reason", a); call.resolve(o);
    }

    /** enabled = Slot vorhanden, gleicher Boot (oder keep gesetzt), Schlüssel gültig. reason: ok | none | reboot | invalidated | unavailable;
     *  bei enabled zusätzlich keep = gilt der Slot über einen Neustart hinaus (nur zur Anzeige im JS).
     *  Neustart löscht Datei + Schlüssel SOFORT (Audit run-3 #6; das JS merkt sich nur einen Marker und bewaffnet nach der Passphrase neu);
     *  ein ungültiger Schlüssel (neuer Fingerabdruck) wird gelöscht; ein vorübergehender Keystore-Fehler löscht NICHT (unavailable). */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject o = new JSObject();
        // Neue Registrierung schlägt Neustart (Audit run-5 #1): Kanarie VOR der Boot-Prüfung und auch ohne Slot-Datei prüfen
        if ("invalidated".equals(canaryState())) { wipeAll(); o.put("enabled", false); o.put("reason", "invalidated"); call.resolve(o); return; }
        JSONObject st = readState();
        if (st == null) { o.put("enabled", false); o.put("reason", "none"); call.resolve(o); return; }
        final boolean keep = st.optBoolean("keep", false);   // v3.2: beim Aktivieren gewählt, in der AAD mitauthentisiert — der Neustart-Zwang entfällt nur dann
        if (!keep && !sameBoot(st.optString("boot", null))) { wipe(); o.put("enabled", false); o.put("reason", "reboot"); call.resolve(o); return; }
        try { cipherFor(Cipher.DECRYPT_MODE, Base64.decode(st.getString("iv"), Base64.NO_WRAP)); }
        catch (KeyPermanentlyInvalidatedException e) { wipe(); o.put("enabled", false); o.put("reason", "invalidated"); call.resolve(o); return; }
        catch (IllegalStateException e) { wipe(); o.put("enabled", false); o.put("reason", "none"); call.resolve(o); return; }   // Datei ohne Schlüssel
        catch (Exception e) { o.put("enabled", false); o.put("reason", "unavailable"); call.resolve(o); return; }
        // Slot-Schlüssel gültig = seit dem Einrichten kein Finger registriert → eine jetzt angelegte Kanarie ist gleichwertig
        // (Rückmeldung Alien Pass v1.6.1 H2; betrifft Slots aus Test-Builds vor der Kanarie)
        if ("missing".equals(canaryState())) { try { createKey(CANARY); } catch (Exception ignored) {} }
        o.put("enabled", true); o.put("reason", "ok"); o.put("keep", keep); call.resolve(o);
    }

    @PluginMethod
    public void disable(PluginCall call) { wipeAll(); call.resolve(); }

    /** Frischen Keystore-Schlüssel anlegen, Fingerabdruck abfragen, Zufall verschlüsselt ablegen. Alter Slot wird vorher verworfen. */
    @PluginMethod
    public void enroll(PluginCall call) {
        byte[] secret;
        try { secret = Base64.decode(call.getString("secret", ""), Base64.NO_WRAP); } catch (Exception e) { secret = null; }
        if (secret == null || secret.length != 32) { call.reject("invalid"); return; }
        if (!"ok".equals(availability())) { call.reject("unavailable"); return; }
        final boolean rearm = Boolean.TRUE.equals(call.getBoolean("rearm", false));
        // v3.2: „Fingerabdruck auch nach Neustart“ (Kästchen beim Aktivieren, ab Werk aus). Eine automatische Neu-Einrichtung nach dem
        // Neustart gibt es nur für Slots OHNE keep — deshalb schließen sich rearm und keep aus.
        final boolean keep = Boolean.TRUE.equals(call.getBoolean("keep", false)) && !rearm;
        if (rearm) {
            // Automatische Neu-Einrichtung nach Neustart NUR mit gültiger Kanarie: sonst wurde seit dem bewussten Aktivieren ein
            // Fingerabdruck registriert (oder es gab nie ein bewusstes Aktivieren) → der Nutzer muss es in den Einstellungen selbst tun.
            String cs = canaryState();
            if (!"ok".equals(cs)) { if ("error".equals(cs)) { call.reject("unavailable"); } else { wipeAll(); call.reject("invalidated"); } return; }
        }
        wipe();
        final Cipher c;
        try { if (!rearm) { deleteKey(CANARY); createKey(CANARY); } createKey(); c = cipherFor(Cipher.ENCRYPT_MODE, null); }   // bewusstes Aktivieren: frische Kanarie
        catch (Exception e) { wipeAll(); call.reject("error"); return; }
        final byte[] sec = secret;
        final String boot = bootTag();
        final String ad = keep ? boot + "|keep" : boot;                           // ohne keep exakt wie bisher → Slots von ≤ v3.1.1 laufen unverändert weiter
        prompt(call, c, cipher -> {
            aad(cipher, ad);                                                      // Boot-Kennung (+ keep-Wahl) mitauthentisiert (Audit run-3, v3.2)
            byte[] ct = cipher.doFinal(sec); Arrays.fill(sec, (byte) 0);
            JSONObject st = new JSONObject();
            st.put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP));
            st.put("ct", Base64.encodeToString(ct, Base64.NO_WRAP));
            st.put("boot", boot);
            if (keep) st.put("keep", true);
            writeState(st);
            return new JSObject();
        }, true);
    }

    /** Fingerabdruck abfragen, Zufall entschlüsselt zurückgeben (JS packt damit den DEK aus und nullt die Bytes). */
    @PluginMethod
    public void unlock(PluginCall call) {
        if ("invalidated".equals(canaryState())) { wipeAll(); call.reject("invalidated"); return; }   // Audit run-5 #1
        JSONObject st = readState();
        if (st == null) { call.reject("none"); return; }
        final boolean keep = st.optBoolean("keep", false);   // v3.2: nur ein mit keep angelegter Slot überlebt den Neustart
        if (!keep && !sameBoot(st.optString("boot", null))) { wipe(); call.reject("reboot"); return; }
        final byte[] ct; final Cipher c;
        try { ct = Base64.decode(st.getString("ct"), Base64.NO_WRAP); c = cipherFor(Cipher.DECRYPT_MODE, Base64.decode(st.getString("iv"), Base64.NO_WRAP)); }
        catch (KeyPermanentlyInvalidatedException e) { wipe(); call.reject("invalidated"); return; }
        catch (IllegalStateException e) { wipe(); call.reject("none"); return; }   // Datei ohne Schlüssel (wie status())
        catch (Exception e) { call.reject("error"); return; }   // vorübergehend (Keystore beschäftigt): Slot BEHALTEN, wie status() und JS-Regel N1 (Audit run-3 #6)
        final String boot = st.optString("boot", "");
        final String ad = keep ? boot + "|keep" : boot;
        prompt(call, c, cipher -> {
            aad(cipher, ad);                                                      // gleiche AAD wie beim Anlegen; Klartext-Feld (boot ODER keep) manipuliert → GCM-Fehler
            byte[] pt = cipher.doFinal(ct);
            String s = Base64.encodeToString(pt, Base64.NO_WRAP); Arrays.fill(pt, (byte) 0);
            JSObject o = new JSObject(); o.put("secret", s); return o;
        }, false);
    }

    /** Boot-Kennung (+ keep) als GCM-AAD, IMMER — auch die Zeit-Rückfallform: unlock() nimmt den GESPEICHERTEN Wert, die Toleranz gilt nur
     *  in sameBoot, darum bricht die AAD nie an der Abweichung. Ohne AAD wäre keep im Klartext frei setzbar (Alien-Pass-Audit run-8 #4). */
    private static void aad(Cipher c, String boot) {
        if (boot != null && !boot.isEmpty()) c.updateAAD(boot.getBytes(StandardCharsets.UTF_8));
    }

    private interface Work { JSObject run(Cipher c) throws Exception; }
    private void prompt(final PluginCall call, final Cipher c, final Work work, final boolean wipeOnFail) {
        final FragmentActivity act = getActivity();
        if (act == null) { if (wipeOnFail) wipe(); call.reject("error"); return; }
        act.runOnUiThread(() -> {
            // Ausgaben-Tracker v2.0 (Audit run-3 #1): androidx.biometric 1.1.0 kehrt in authenticate() STILL zurück, wenn der FragmentManager schon
            // gestoppt ist (isStateSaved = mStateSaved || mStopped) — kein Rückruf, der Aufruf in JS bliebe für immer offen. Dieselbe Bedingung am selben
            // Objekt, im selben Thread und Durchlauf vorher prüfen und ehrlich mit "cancel" antworten. Querfund für Sachwert-Tresor, Alien Pass, Alien Notes.
            if (act.isFinishing() || act.getSupportFragmentManager().isStateSaved()) { if (wipeOnFail) wipe(); call.reject("cancel"); return; }
            try {
                BiometricPrompt.PromptInfo.Builder pb = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle(call.getString("title", "Ausgaben-Tracker")).setNegativeButtonText(call.getString("negative", "Cancel"))
                    .setAllowedAuthenticators(AUTH).setConfirmationRequired(true);   // passive Biometrie (Gesicht) braucht einen bewussten Tipp; Fingerabdruck unberührt (Audit run-3 #2)
                String sub = call.getString("subtitle", "");
                if (sub != null && !sub.isEmpty()) pb.setSubtitle(sub);
                BiometricPrompt bp = new BiometricPrompt(act, ContextCompat.getMainExecutor(act), new BiometricPrompt.AuthenticationCallback() {
                    @Override public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult r) {
                        try {
                            Cipher cc = r.getCryptoObject() != null ? r.getCryptoObject().getCipher() : null;
                            if (cc == null) throw new IllegalStateException("nocrypto");
                            call.resolve(work.run(cc));
                        } catch (javax.crypto.AEADBadTagException e) { call.reject("tampered"); }   // Klartext-Feld (boot/keep) der Slot-Datei verändert: nie „vorübergehend“, kein automatisches Wipe (Alien-Pass-Audit run-8 #16)
                        catch (Exception e) { if (wipeOnFail) wipe(); call.reject("error"); }
                    }
                    @Override public void onAuthenticationError(int code, CharSequence msg) {
                        if (wipeOnFail) wipe();
                        boolean cancel = code == BiometricPrompt.ERROR_USER_CANCELED || code == BiometricPrompt.ERROR_NEGATIVE_BUTTON || code == BiometricPrompt.ERROR_CANCELED;
                        boolean lockout = code == BiometricPrompt.ERROR_LOCKOUT || code == BiometricPrompt.ERROR_LOCKOUT_PERMANENT;
                        call.reject(cancel ? "cancel" : lockout ? "lockout" : "error");
                    }
                    // onAuthenticationFailed: einzelner Fehlversuch — der Prompt bleibt offen, das System zählt und sperrt selbst
                });
                bp.authenticate(pb.build(), new BiometricPrompt.CryptoObject(c));
            } catch (Exception e) { if (wipeOnFail) wipe(); call.reject("error"); }
        });
    }
}
`;
if ((existsSync(BIO) ? readFileSync(BIO, 'utf8') : '') !== BIO_SRC) { writeFileSync(BIO, BIO_SRC); console.log('BiometricPlugin geschrieben.'); }
else console.log('BiometricPlugin bereits aktuell.');
{
  // Prüfung UNBEDINGT am geschriebenen Java (Zählprüfungen aus BIO-INVARIANTEN.md, Tresor-Endkontrolle run-8 #5, Diff-Review v3.2 N1/N3/H1).
  // Kommentare in EINEM Durchlauf wie javac entfernt (Zeichenketten bleiben stehen; Tresor/Notes run-12 c3-3) — gezählt wird roh UND ohne Kommentare,
  // sonst bestünde eine Kopie in /* … */ über einer geänderten Methode. Dazu SHA-256-Pins beider Java-Dateien: jede Änderung an einer Vorlage (auch an
  // einem Kommentar) bricht hier ab, bis der Pin bewusst neu gesetzt ist — erst Review, dann Pin (schlanker Ersatz für die Zweitkopien des Tresors).
  const jb = readFileSync(BIO, 'utf8');
  const noComments = t => t.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, x => (x[0] === '/' ? '' : x));
  const jbc = noComments(jb), jmc = noComments(jm), n = (t, re) => (t.match(re) || []).length;
  const sha = t => createHash('sha256').update(t, 'utf8').digest('hex');
  const bad = [];
  const need = (c, what) => { if (!c) bad.push(what); };
  need(sha(jm) === MAIN_SHA, `MainActivity ≠ Pin (${sha(jm)})`);
  need(sha(jb) === BIO_SHA, `BiometricPlugin ≠ Pin (${sha(jb)})`);
  need([jm, jb].every(t => !/\\u+[0-9a-fA-F]{4}/.test(t) && !t.includes('"""') && !t.includes('\r')), 'keine Unicode-Escapes, Textblöcke oder rohen CR im Java');
  need(n(jmc, /registerPlugin\(BiometricPlugin\.class\);/g) === 1 && n(jmc, /registerPlugin\(/g) === 1, 'genau eine Plugin-Registrierung (ohne Kommentare)');
  need(n(jmc, /SystemClock\.elapsedRealtime\(\)/g) === 2 && n(jmc, /triggerWindowJSEvent\("aiaway"/g) === 1, 'Wegzeit: Stempel in onStop, Meldung in onStart (ohne Kommentare)');
  need(jbc.includes('@CapacitorPlugin(name = "Biometric")'), 'Plugin-Name Biometric');
  need(jbc.includes('ALIAS = "ausgaben-tracker-bio"') && jbc.includes('CANARY = "ausgaben-tracker-bio-canary"') && jbc.includes('FILE = "ausgaben-tracker-bio.json"'), 'eigene Keystore-Aliasse und Slot-Datei');
  need([jb, jbc].every(t => n(t, /setConfirmationRequired\s*\(/g) === 1 && n(t, /setAllowedAuthenticators\s*\(/g) === 1 && n(t, /PromptInfo\.Builder\(\)/g) === 1), 'Abfrage-Dialog genau einmal gebaut');
  need(jbc.includes('setUserAuthenticationRequired(true)') && jbc.includes('setInvalidatedByBiometricEnrollment(true)') && jbc.includes('BIOMETRIC_STRONG')
    && jbc.includes('b.setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG);') && jbc.includes('setConfirmationRequired(true)') && jbc.includes('FEATURE_FINGERPRINT'),
    'Schlüssel an starke Biometrie gebunden, ungültig bei neuem Finger, Bestätigung, Fingerabdrucksensor');
  // AAD wirklich ANGEWENDET (der private Helfer allein genügt nicht — Alien-Pass-Audit run-8 #5): beide Aufrufe in enroll() und unlock()
  need(n(jbc, /aad\(cipher, ad\);/g) === 2 && jbc.includes('c.updateAAD(boot.getBytes(') && jbc.includes('Settings.Global.BOOT_COUNT'), 'Boot-Kennung als AAD in enroll() und unlock()');
  need(/if \("invalidated"\.equals\(canaryState\(\)\)\) \{ wipeAll\(\); o\.put/.test(jbc) && n(jbc, /"invalidated"\.equals\(canaryState\(\)\)/g) === 2 && jbc.includes('call.getBoolean("rearm", false)'), 'Kanarie in status() und unlock(), Rearm-Riegel');
  // keep: Wahl vom JS, im Slot, in der AAD; Neustart-Zweig nur ohne keep — in status() UND unlock(); Default false und Rearm-Riegel gepinnt
  need(jbc.includes('call.getBoolean("keep", false)) && !rearm') && n(jbc, /boot \+ "\|keep"/g) === 2 && jbc.includes('st.put("keep", true)')
    && n(jbc, /optBoolean\("keep", false\)/g) === 2 && n(jbc, /!keep && !sameBoot\(/g) === 2 && jbc.includes('AEADBadTagException e) { call.reject("tampered")'), 'keep in AAD, Neustart-Zweig nur ohne keep, tampered');
  // sameBoot: Toleranz nur, wenn BEIDE Kennungen die Zeit-Form haben (Diff-Review v3.2 N1)
  need(jbc.includes('if (!stored.startsWith("t:") || !now.startsWith("t:")) return stored.equals(now);'), 'sameBoot-Toleranz nur für t:');
  // Kanarie VOR dem keep-/Boot-Zweig, in status() UND unlock() (Diff-Review v3.2 H1)
  { const before = from => { const c = jbc.indexOf('"invalidated".equals(canaryState())', from), k = jbc.indexOf('!keep && !sameBoot(', from); return c > 0 && k > 0 && c < k; };
    need(before(jbc.indexOf('public void status(')) && before(jbc.indexOf('public void unlock(')), 'Kanarie vor dem Neustart-Zweig'); }
  need(/USE_FINGERPRINT"\s+android:maxSdkVersion="27"\s+tools:node="replace"/.test(readFileSync(MANIFEST, 'utf8')), 'USE_FINGERPRINT nur bis API 27 (tools:node="replace")');
  // run-3 #1/#6: Lebenszyklus-Riegel VOR authenticate (genau einmal, im Rumpf von runOnUiThread), unlock() löscht nur bei fehlendem Schlüssel
  { const g = jbc.indexOf('if (act.isFinishing() || act.getSupportFragmentManager().isStateSaved()) { if (wipeOnFail) wipe(); call.reject("cancel"); return; }');
    need(n(jbc, /isStateSaved\(\)/g) === 1 && g > jbc.indexOf('act.runOnUiThread(() -> {') && g < jbc.indexOf('bp.authenticate('), 'Dialog nie nach onStop (isStateSaved vor authenticate)'); }
  need(n(jbc, /catch \(Exception e\) \{ wipe\(\); call\.reject\("error"\)/g) === 0 && jbc.includes('catch (IllegalStateException e) { wipe(); call.reject("none"); return; }'), 'unlock(): vorübergehender Fehler löscht den Slot nicht');
  if (bad.length) { console.error('FEHLER: Java-Härtung unvollständig: ' + bad.join('; ') + ' — Build abgebrochen!'); process.exit(1); }
  console.log('MainActivity + BiometricPlugin geprüft (Pins, Registrierung, Wegzeit, Kanarie, keep, AAD, Bindung an starke Biometrie).');
}

// 3) @capacitor/share 6.0.4 (Querfund Alien Fitness run-2 A1, Entscheidung Nutzer 14.11.2026: im Wartungsrelease): Das Plugin registriert beim
//    App-Start einen EXPORTIERTEN Broadcast-Receiver (Aktion android.intent.extra.CHOSEN_COMPONENT) ohne Fehlerbehandlung — jede andere App auf
//    dem Gerät konnte den Tracker damit abstürzen lassen; der Rückruf (implizite, veränderbare PendingIntent) verriet außerdem anderen Apps das
//    gewählte Teilen-Ziel. Der Tracker teilt nur das Backup/die CSV und wertet das Ergebnis nie aus. Receiver und Rückruf fliegen raus. Exakter
//    Textersatz in node_modules (das Android-Projekt baut das Plugin direkt von dort); passt der Text nicht, bricht der Build ab. Idempotent.
const SHARE_DIR = 'node_modules/@capacitor/share';
const SHARE_SRC = `${SHARE_DIR}/android/src/main/java/com/capacitorjs/plugins/share/SharePlugin.java`;
const SHARE_MARK = '// ausgaben-tracker: Receiver und Rueckruf entfernt (patch-hardening.mjs, Querfund Fitness run-2 A1)';
const shareVer = JSON.parse(readFileSync(`${SHARE_DIR}/package.json`, 'utf8')).version;
if (shareVer !== '6.0.4') {
  console.error(`FEHLER: @capacitor/share ist ${shareVer}, der Patch kennt nur 6.0.4 — erst Review (Skill app-release, Schritt 0)!`);
  process.exit(1);
}
let sp = readFileSync(SHARE_SRC, 'utf8');
if (!sp.includes(SHARE_MARK)) {
  const LOAD_OLD = `    @Override
    public void load() {
        broadcastReceiver =
            new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        chosenComponent = intent.getParcelableExtra(Intent.EXTRA_CHOSEN_COMPONENT, ComponentName.class);
                    } else {
                        chosenComponent = getParcelableExtraLegacy(intent, Intent.EXTRA_CHOSEN_COMPONENT);
                    }
                }
            };
        ContextCompat.registerReceiver(
            getContext(),
            broadcastReceiver,
            new IntentFilter(Intent.EXTRA_CHOSEN_COMPONENT),
            ContextCompat.RECEIVER_EXPORTED
        );
    }
`;
  const LOAD_NEW = `    ${SHARE_MARK}
    @Override
    public void load() {}
`;
  const PI_OLD = `            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                flags = flags | PendingIntent.FLAG_MUTABLE;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                flags = flags | PendingIntent.FLAG_ALLOW_UNSAFE_IMPLICIT_INTENT;
            }

            // requestCode parameter is not used. Providing 0
            PendingIntent pi = PendingIntent.getBroadcast(getContext(), 0, new Intent(Intent.EXTRA_CHOSEN_COMPONENT), flags);
            Intent chooser = Intent.createChooser(intent, dialogTitle, pi.getIntentSender());
`;
  const PI_NEW = `            Intent chooser = Intent.createChooser(intent, dialogTitle);
`;
  if (sp.split(LOAD_OLD).length !== 2 || sp.split(PI_OLD).length !== 2) {
    console.error(`FEHLER: ${SHARE_SRC} passt nicht zum erwarteten 6.0.4-Text — Patch nicht anwendbar, Build abgebrochen!`);
    process.exit(1);
  }
  sp = sp.replace(LOAD_OLD, LOAD_NEW).replace(PI_OLD, PI_NEW);
  writeFileSync(SHARE_SRC, sp);
  console.log('Share-Plugin gepatcht (kein exportierter Receiver, kein Rückruf).');
} else console.log('Share-Plugin bereits gepatcht.');
if (/\bregisterReceiver|RECEIVER_EXPORTED|PendingIntent\.getBroadcast|getIntentSender/.test(sp)) {   // \b: unregisterReceiver (Aufräumen) ist erlaubt
  console.error('FEHLER: Share-Plugin enthält nach dem Patch noch Receiver/Rückruf — Build abgebrochen!');
  process.exit(1);
}

// 4) FileProvider eng fassen: Das Capacitor-Template gibt den GANZEN externen Speicher (external-path ".") und den ganzen Cache frei. Geteilt
//    werden nur das Backup und die CSV, und zwar aus „Documents“ (Filesystem DOCUMENTS) oder aus dem App-Cache (Rückfall, saveFile).
const PATHS = 'android/app/src/main/res/xml/file_paths.xml';
const PATHS_XML = `<?xml version="1.0" encoding="utf-8"?>
<!-- ausgaben-tracker: eng gefasst (patch-hardening.mjs, v1.13): nur Exporte in Documents/ und der App-Cache -->
<paths xmlns:android="http://schemas.android.com/apk/res/android">
    <external-path name="documents" path="Documents/" />
    <cache-path name="cache" path="." />
</paths>
`;
if (readFileSync(PATHS, 'utf8') !== PATHS_XML) { writeFileSync(PATHS, PATHS_XML); console.log('FileProvider-Pfade eng gefasst (Documents/ + Cache).'); }
else console.log('FileProvider-Pfade bereits eng gefasst.');

// 5) Keine verschlüsselte Abhängigkeitsliste im Signing Block (Querfund 13 aus Alien Notes run-13 H-1): AGP 8.x bettet sonst einen
//    DEPENDENCY_INFO-Block ein (mit Googles Schlüssel verschlüsselt). Genau einmal und nur in app/build.gradle; --check-apk prüft den Signing Block.
const GRADLE = 'android/app/build.gradle';
const DEPINFO = '    dependenciesInfo {\n        // Ausgaben-Tracker: keine verschlüsselte Abhängigkeitsliste im Signing Block (patch-hardening.mjs)\n        includeInApk = false\n        includeInBundle = false\n    }\n';
let g = readFileSync(GRADLE, 'utf8');
if (!g.includes(DEPINFO)) { g = g.replace(/^android \{\n/m, () => 'android {\n' + DEPINFO); writeFileSync(GRADLE, g); console.log('build.gradle: dependenciesInfo abgeschaltet.'); }
else console.log('build.gradle: dependenciesInfo bereits abgeschaltet.');
// v2.0: androidx.biometric für BiometricPrompt (System-Dialog + Keystore-Bindung) — einzige zusätzliche Abhängigkeit, feste Version, idempotent
const BIO_DEP = '    implementation "androidx.biometric:biometric:1.1.0"   // Ausgaben-Tracker: Fingerabdruck-Entsperren (patch-hardening.mjs)\n';
g = readFileSync(GRADLE, 'utf8');
if (!g.includes('androidx.biometric:biometric')) { g = g.replace(/^dependencies \{\n/m, () => 'dependencies {\n' + BIO_DEP); writeFileSync(GRADLE, g); console.log('build.gradle: androidx.biometric ergänzt.'); }
{ const g3 = readFileSync(GRADLE, 'utf8');
  if (g3.split(BIO_DEP).length !== 2 || (g3.match(/androidx\.biometric/g) || []).length !== 1) { console.error('FEHLER: androidx.biometric:biometric:1.1.0 nicht genau einmal in build.gradle — Build abgebrochen!'); process.exit(1); } }
{
  const g2 = readFileSync(GRADLE, 'utf8'), TOK = /dependenciesInfo|includeInApk|includeInBundle/g, fremd = [];
  const lauf = d => { for (const e of readdirSync(d, { withFileTypes: true })) { const f = d + '/' + e.name;
    if (e.isDirectory()) { if (e.name !== 'build' && e.name !== '.gradle') lauf(f); }
    else if (/\.gradle(\.kts)?$|\.properties$/.test(e.name) && f !== GRADLE && TOK.test(readFileSync(f, 'utf8'))) fremd.push(f);
    TOK.lastIndex = 0; } };
  lauf('android');
  if (g2.split(DEPINFO).length !== 2 || (g2.match(TOK) || []).length !== 3 || (g2.match(/^android \{$/gm) || []).length !== 1 || fremd.length) {
    console.error('FEHLER: dependenciesInfo nicht genau einmal abgeschaltet' + (fremd.length ? ' (auch in ' + fremd.join(', ') + ')' : '') + ' — Build abgebrochen!');
    process.exit(1);
  }
}

// 6) Kein externer Verweis im gebündelten Frontend
const offenders = scanDir('www');
if (offenders.length) {
  console.error('FEHLER: externe URL im gebündelten Frontend — Build abgebrochen!\n  ' + offenders.join('\n  '));
  process.exit(1);
}
console.log('www/: keine externen Adressen (http/https/ws/wss/ftp, //host) in den Textdateien.');
