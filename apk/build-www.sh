#!/usr/bin/env bash
# Bündelt das Web-Frontend (../public) in www/ für die APK.
# Rein lokal/offline: Daten als verschlüsselter Blob in localStorage (WebCrypto).
# Kein Server, kein Konto.
set -euo pipefail
cd "$(dirname "$0")"
# Gebündelter Fremdcode (v2.0, Muster Sachwert-Tresor/Alien Pass): hash-wasm 4.12.0, dist/argon2.umd.min.js (MIT, LICENSE daneben) für Argon2id.
# Integrität VOR dem Kopieren und an der Kopie prüfen; falscher Hash = Abbruch. Fremdcode darf weder evaluieren noch funken (unbedingt geprüft).
ARGON2_SHA="dcec617a2e1b700fa132d1583a186cb70611113395e869f2dd6cc82b415d3094"
argon_ok(){ local got; got=$(sha256sum "$1" | cut -d' ' -f1); [ "$got" = "$ARGON2_SHA" ] || { echo >&2 "FEHLER: Hash von $1 weicht ab ($got) — Build abgebrochen!"; exit 1; }; }
argon_ok ../public/vendor/hash-wasm/argon2.umd.min.js
if grep -qE 'eval\(|Function\(|fetch\(|XMLHttpRequest|WebSocket|importScripts|document\.|location\.|setTimeout\(\s*["'"'"']|setInterval\(\s*["'"'"']|window\[' ../public/vendor/hash-wasm/argon2.umd.min.js; then
  echo >&2 "FEHLER: hash-wasm enthält eval/Function/Netz/DOM-Zugriffe — Build abgebrochen!"; exit 1; fi
# Eigener Code: kein Netz, kein eval (die CSP connect-src 'none' / script-src 'self' bricht beides ohnehin still, hier fällt es beim Bau auf)
if grep -nE 'fetch\(|XMLHttpRequest|WebSocket|importScripts|new Function\(|\beval\(' ../public/app.js ../public/local-api.js ../public/crypto.js ../public/i18n.js ../public/icons.js ../public/theme.js; then
  echo >&2 "FEHLER: eigener Code enthält Netz-/Eval-Aufrufe — Build abgebrochen!"; exit 1; fi
rm -rf www && mkdir -p www
cp -r ../public/* www/
rm -f www/migrate.html   # Legacy-Migrationsseite (Server-Ära) gehört nicht in die APK
# Versionsanzeige (Einstellungen) aus VERSION setzen — einzige Quelle, wie bei Sachwert-Tresor und Alien Pass.
# public/app.js bleibt unangetastet; check-version.mjs im Repo-Root prüft, dass beide übereinstimmen.
VNAME=$(grep '^VERSION_NAME=' VERSION | cut -d= -f2 | tr -d '[:space:]')
[ -n "$VNAME" ] || { echo "FEHLER: VERSION_NAME fehlt in VERSION"; exit 1; }
sed -i -E "s|^const APP_VERSION = '[^']*';|const APP_VERSION = '$VNAME';|" www/app.js
grep -q "^const APP_VERSION = '$VNAME';" www/app.js || { echo "FEHLER: APP_VERSION konnte nicht auf $VNAME gesetzt werden"; exit 1; }
echo "APP_VERSION = $VNAME"
argon_ok www/vendor/hash-wasm/argon2.umd.min.js
grep -q '<script src="vendor/hash-wasm/argon2.umd.min.js"></script>' www/index.html && grep -q "script-src 'self' 'wasm-unsafe-eval';" www/index.html \
  || { echo >&2 "FEHLER: index.html lädt hash-wasm nicht oder die CSP erlaubt kein WebAssembly — Argon2id liefe nicht"; exit 1; }
echo "www/ gebaut:"; ls www/
