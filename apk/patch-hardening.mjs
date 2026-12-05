// Injiziert die Android-Härtung idempotent in das (regenerierbare) android/-Projekt.
// Läuft in build-apk.sh nach `npx cap sync` — überlebt damit auch ein frisches `npx cap add android`.
//   1) AndroidManifest: allowBackup=false (keine ADB-/Cloud-Backups der Vault-Daten), INTERNET-Permission ENTFERNEN
//   2) MainActivity: FLAG_SECURE (kein Screenshot/Recording, keine Recents-Vorschau) + WebView vom Android-Autofill-Framework
//      ausgenommen (v1.10: ein fremder Passwort-Manager als Autofill-Dienst sieht die Passphrase-Felder sonst und bietet an, sie zu speichern)
//   3) Share-Plugin ohne exportierten Receiver/Rückruf (v1.13, Querfund Alien Fitness run-2 A1)
//   4) FileProvider eng fassen: nur Documents/ (Export) und App-Cache (v1.13, Audit run-2 H5, Muster Fitness v2.10)
//   5) Keine verschlüsselte Abhängigkeitsliste im Signing Block (v1.13, Querfund 13 aus Alien Notes run-13)
//   6) www/: kein Verweis auf eine externe Adresse
// Seit v1.13 Muster Alien Fitness v2.11 (Vorlage für die schlanken Tracker-Skripte): Positivliste der Berechtigungen, Prüfmodi
//   --check <manifest>   zusammengeführter Manifest nach Gradle (build-apk.sh)
//   --check-apk <apk>    FERTIGE APK (build-apk.sh UND make-release.sh): Signatur, Berechtigungen, allowBackup, MainActivity-Bytecode
//                        (FLAG_SECURE + Autofill-Hebel), Share ohne Receiver, DisableDeploy, FileProvider — bei Verstoß wird die APK gelöscht
//   --check-sigblock / --check-fileprovider / --scan   Einzelprüfungen (Tests)
// Die Prüfung läuft UNBEDINGT (Audit run-1 #13: vorher meldete das Skript Erfolg, sobald irgendetwas ersetzt wurde).
import { readFileSync, writeFileSync, readdirSync, statSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, extname } from 'node:path';
import { tmpdir } from 'node:os';

// Positivliste der Berechtigungen: außer der app-eigenen AndroidX-Signatur-Berechtigung (androidx.core, schützt dynamische Receiver,
// gibt nichts frei) darf KEINE uses-permission im Manifest stehen. Eine Negativliste (nur INTERNET) sähe neue Einträge aus Plugin-AARs nicht.
const ALLOWED_PERMS = new Set(['org.alieninvestor.ausgaben.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION']);
function assertManifest(m, label) {
  const perms = [...m.matchAll(/<uses-permission(?:-sdk-\d+)?\b[^>]*android:name="([^"]+)"/g)].map(x => x[1]);
  const extra = perms.filter(n => !ALLOWED_PERMS.has(n));
  const problems = [];
  if (!/android:allowBackup="false"/.test(m)) problems.push('allowBackup ist nicht "false"');
  if (/android\.permission\.INTERNET/.test(m)) problems.push('INTERNET-Permission vorhanden');
  if (extra.length) problems.push(`unerlaubte Berechtigungen: ${extra.join(', ')}`);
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
const aAttr = (node, name) => Object.entries(node.attrs).find(([k]) => k.startsWith(ANDROID + name + '('))?.[1];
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
// mit `env -i` auf; ohne AUS_WZ (Tests von Hand) gilt das SDK. unzip immer aus /usr/bin (Querfund 11).
const toolDir = () => process.env.AUS_WZ || `${process.env.ANDROID_HOME || process.env.HOME + '/Android/sdk'}/build-tools/34.0.0`;
const UNZIP = '/usr/bin/unzip';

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
function signatureProblems(apk) {
  const problems = [];
  const ids = sigBlockIds(apk), got = ids ? ids.join(' ') : 'kein';
  if (got !== '7109871a' && got !== '7109871a 42726577') problems.push(`Signing Block nicht genau v2 (+ Füllung): ${got}${/504b4453/.test(got) ? ' — DEPENDENCY_INFO (dependenciesInfo nicht abgeschaltet)' : ''}`);
  const names = execFileSync(UNZIP, ['-Z1', apk], { encoding: 'utf8', maxBuffer: 1 << 30 }).split('\n').filter(Boolean);
  const seen = new Set(), dup = new Set();
  for (const n of names) (seen.has(n) ? dup : seen).add(n);
  if (dup.size) problems.push(`doppelte Eintragsnamen: ${[...dup].slice(0, 3).join(', ')}`);
  const sig = names.filter(n => /^META-INF\/([^/]+\.(SF|RSA|EC|DSA)|MANIFEST\.MF)$/i.test(n)).sort();
  if (sig.join(' ') !== 'META-INF/CERT.RSA META-INF/CERT.SF META-INF/MANIFEST.MF') problems.push(`Signaturdateien nicht genau CERT.RSA/CERT.SF/MANIFEST.MF (${sig.join(', ') || 'keine'})`);
  return problems;
}
if (process.argv[2] === '--check-sigblock') {
  let p;
  try { p = signatureProblems(process.argv[3]); } catch (e) { p = [`APK-Aufbau nicht wie erwartet (${e.message})`]; }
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
  ['setImportantForAutofill', /setImportantForAutofill|ExternalSyntheticApiModelOutline[0-9]*;\.m:\(Landroid\/view\/View;I\)V/]
];

// --check-apk <apk>: Prüfungen an der FERTIGEN APK, nicht an Zwischendateien (Audit run-2). Laufen in build-apk.sh UND in make-release.sh —
// eine APK aus einem anderen Build-Weg (Gradle von Hand, Android Studio, nach `npm ci` ungepatcht) kommt so nicht raus. Bei einem Verstoß
// wird die APK gelöscht; jeder Werkzeugfehler bricht ab.
if (process.argv[2] === '--check-apk') {
  const apk = process.argv[3];
  const bt = toolDir();
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 30 });
  const problems = [];
  let perms = [];
  try {
    problems.push(...signatureProblems(apk));
    const out = run(`${bt}/aapt2`, ['dump', 'permissions', apk]);
    perms = [...out.matchAll(/^uses-permission(?:-sdk-23)?: name='([^']+)'/gm)].map(x => x[1]);
    const extra = perms.filter(n => !ALLOWED_PERMS.has(n));
    if (extra.length) problems.push(`unerlaubte Berechtigungen: ${extra.join(', ')}`);
    if (/android\.permission\.INTERNET/.test(out)) problems.push('INTERNET-Berechtigung vorhanden');
    let app = null;
    walkTree(aaptTree(run(`${bt}/aapt2`, ['dump', 'xmltree', '--file', 'AndroidManifest.xml', apk])), n => { if (n.tag === 'application') app = app || n; });
    if (!app || !/^(false|0x0)$/.test(String(aAttr(app, 'allowBackup')))) problems.push(`allowBackup nicht false (${app ? aAttr(app, 'allowBackup') : 'keine application'})`);

    const tmp = mkdtempSync(join(tmpdir(), 'ausgaben-dex-'));
    let shareDex = '', mainDex = '';
    try {
      run(UNZIP, ['-q', '-o', apk, 'classes*.dex', '-d', tmp]);
      for (const f of readdirSync(tmp).filter(f => /^classes\d*\.dex$/.test(f))) {
        for (const block of run(`${bt}/dexdump`, ['-d', join(tmp, f)]).split(/\n(?=Class #\d+)/)) {
          if (/Class descriptor\s*:\s*'Lcom\/capacitorjs\/plugins\/share\//.test(block)) shareDex += block;
          if (/Class descriptor\s*:\s*'Lorg\/alieninvestor\/ausgaben\/MainActivity;'/.test(block)) mainDex += block;
        }
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
    if (!/Class descriptor\s*:\s*'Lcom\/capacitorjs\/plugins\/share\/SharePlugin;'/.test(shareDex)) problems.push('SharePlugin nicht im Bytecode');
    const bad = shareDex.match(/Superclass\s*:\s*'Landroid\/content\/BroadcastReceiver;'|Landroid\/content\/BroadcastReceiver;Landroid\/content\/IntentFilter;|android\.intent\.extra\.CHOSEN_COMPONENT|;\.registerReceiver|PendingIntent;\.getBroadcast|getIntentSender/);
    if (bad) problems.push(`Share-Plugin enthält noch Receiver/Rückruf (${bad[0]})`);
    if (!mainDex) problems.push('MainActivity nicht im Bytecode');
    else for (const [what, re] of MAIN_DEX) if (!re.test(mainDex)) problems.push(`MainActivity ohne ${what}`);

    const cfg = (run(`${bt}/aapt2`, ['dump', 'resources', apk]).match(/ xml\/config\n\s+\(\) \(file\) (\S+)/) || [])[1];
    const tree = cfg ? run(`${bt}/aapt2`, ['dump', 'xmltree', '--file', cfg, apk]) : '';
    if (!/A: name="DisableDeploy"[^\n]*\n\s+A: value="?true/.test(tree)) problems.push('DisableDeploy=true fehlt in der config.xml der APK');

    problems.push(...fileProviderProblems(apk, `${bt}/aapt2`));
  } catch (e) {
    console.error(`FEHLER: APK-Prüfung nicht durchführbar (${e.message.split('\n')[0]}) — abgebrochen.`);
    process.exit(1);
  }
  if (problems.length) {
    console.error(`FEHLER: APK-Prüfung (${apk}): ${problems.join('; ')} — APK gelöscht!`);
    try { unlinkSync(apk); } catch (e) {}
    process.exit(1);
  }
  console.log(`APK geprüft (${apk}): Berechtigungen ${perms.join(', ') || 'keine'}; allowBackup=false; MainActivity mit FLAG_SECURE + Autofill-Hebeln; Share ohne Receiver/Rückruf; DisableDeploy gesetzt; FileProvider nur Documents/ + Cache; Signatur v1 + v2 ohne Zusatzblock.`);
  process.exit(0);
}

// ── Patch-Lauf ────────────────────────────────────────────────────────────────
const INTERNET_RE = /<uses-permission\b[^>]*android\.permission\.INTERNET[^>]*(\/>|>\s*<\/uses-permission>)/g;
const MANIFEST = 'android/app/src/main/AndroidManifest.xml';
let m = readFileSync(MANIFEST, 'utf8');
const before = m;
m = m.replace(/android:allowBackup="true"/g, 'android:allowBackup="false"');
m = m.replace(INTERNET_RE, '');
if (m !== before) { writeFileSync(MANIFEST, m); console.log('Manifest gehärtet (allowBackup=false, INTERNET entfernt).'); }
else console.log('Manifest bereits gehärtet.');
assertManifest(m, MANIFEST);

// MainActivity: Quelltext wird bei jeder Abweichung komplett neu geschrieben (nicht nur, wenn FLAG_SECURE fehlt — sonst bliebe eine
// alte Fassung ohne den Autofill-Ausschluss stehen), danach werden beide Härtungen im erzeugten Java geprüft (und im Bytecode: --check-apk).
const MAIN = 'android/app/src/main/java/org/alieninvestor/ausgaben/MainActivity.java';
const MAIN_SRC = `package org.alieninvestor.ausgaben;

import android.content.Intent;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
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
}
`;
const cur = readFileSync(MAIN, 'utf8');
if (cur !== MAIN_SRC) { writeFileSync(MAIN, MAIN_SRC); console.log('MainActivity: FLAG_SECURE + Autofill-Ausschluss geschrieben.'); }
else console.log('MainActivity bereits gehärtet (FLAG_SECURE + Autofill-Ausschluss).');
const jm = readFileSync(MAIN, 'utf8');
if (!jm.includes('FLAG_SECURE') || !jm.includes('setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS)')
    || !jm.includes('if ("autofill".equals(name)) return null;') || !jm.includes('return super.getSystemService(name);')
    || !jm.includes('dropAutofillRestore(getIntent());') || !jm.includes('dropAutofillRestore(intent);')
    || !jm.includes('i.removeExtra("android.view.autofill.extra.RESTORE_SESSION_TOKEN");') || /\/\/[^\n]*if \("autofill"\.equals/.test(jm)) {
  console.error('FEHLER: MainActivity-Härtung unvollständig (FLAG_SECURE / Autofill-Ausschluss) — Build abgebrochen!');
  process.exit(1);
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
