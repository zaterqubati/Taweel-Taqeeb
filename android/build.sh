#!/usr/bin/env bash
# بناء APK من الهاتف داخل Termux، بلا Gradle وبلا GitHub
set -euo pipefail
trap 'echo; echo "BUILD FAILED (line $LINENO). Copy the text above and send it to Claude."' ERR
cd "$(dirname "$0")"
SRC=app/src/main; OUT=build/termux; JAR="${ANDROID_JAR:-${PREFIX:-/usr}/share/aapt/android.jar}"

if command -v pkg >/dev/null; then
  need=""
  for t in aapt2:aapt2 zipalign:aapt d8:d8 apksigner:apksigner zip:zip; do
    command -v "${t%%:*}" >/dev/null || need="$need ${t##*:}"
  done
  [ -f "$JAR" ] || need="$need aapt"
  if [ -n "$need" ]; then echo "== Installing:$need"; pkg install -y $need; fi
fi
# Java: أي نسخة متاحة في Termux
if ! command -v javac >/dev/null && command -v pkg >/dev/null; then
  for v in 21 25 17; do
    if apt-cache show "openjdk-$v" >/dev/null 2>&1 && pkg install -y "openjdk-$v"; then break; fi
  done
fi
if ! command -v javac >/dev/null; then
  for d in "${PREFIX:-/usr}"/lib/jvm/*/bin "${PREFIX:-/usr}"/opt/openjdk*/bin; do [ -x "$d/javac" ] && PATH="$d:$PATH"; done
fi
command -v javac >/dev/null || { echo "javac not found"; false; }

KEY="${SIGNING_FILE:-$HOME/storage/downloads/taweel-signing.txt}"
[ -f "$KEY" ] || { echo "Signing file not found: $KEY"; false; }

rm -rf "$OUT"; mkdir -p "$OUT/classes" "$OUT/dex"
CODE=$(( $(date +%s) / 60 ))
sed 's#<manifest #<manifest package="com.alamtech.taweel" #' "$SRC/AndroidManifest.xml" > "$OUT/AndroidManifest.xml"

echo "== 1/5 resources"
aapt2 compile --dir "$SRC/res" -o "$OUT/res.zip"
link() {
  aapt2 link -I "$JAR" --manifest "$OUT/AndroidManifest.xml" -A ../server/public --min-sdk-version 24 --target-sdk-version 34 \
    --version-code "$CODE" --version-name "1.$CODE" -o "$OUT/app.zip" "$OUT/res.zip"
}
# نسخة android.jar في Termux قد تكون أحدث مما يقرؤه aapt2، فنستخدم نسخة Android 13 الرسمية من Google
if ! { [ -f "$JAR" ] && link; }; then
  JAR="$HOME/android33/android.jar"
  if [ ! -f "$JAR" ]; then
    echo "== Downloading Android 13 platform from Google (once)"
    curl -L --fail --retry 3 -o "$HOME/platform33.zip" https://dl.google.com/android/repository/platform-33_r02.zip
    unzip -o -j "$HOME/platform33.zip" '*/android.jar' -d "$HOME/android33"; rm -f "$HOME/platform33.zip"
  fi
  link
fi
echo "== 2/5 java"
javac -nowarn -source 8 -target 8 -encoding UTF-8 -classpath "$JAR" -d "$OUT/classes" $(find "$SRC/java" -name '*.java')
echo "== 3/5 dex"
d8 --release --min-api 24 --lib "$JAR" --output "$OUT/dex" $(find "$OUT/classes" -name '*.class')
echo "== 4/5 package"
(cd "$OUT/dex" && zip -q ../app.zip classes.dex)
zipalign -f 4 "$OUT/app.zip" "$OUT/aligned.apk"
echo "== 5/5 sign"
KEY_PASS="$(cut -d: -f1 "$KEY" | tr -d '\r\n ')"; export KEY_PASS
(umask 077; cut -d: -f2 "$KEY" | tr -d '\r\n ' | base64 -d > "$OUT/key.p12")
apksigner sign --ks "$OUT/key.p12" --ks-type PKCS12 --ks-pass env:KEY_PASS --ks-key-alias taweel \
  --min-sdk-version 24 --out "$OUT/Taweel-Taqeeb.apk" "$OUT/aligned.apk"
rm -f "$OUT/key.p12"
apksigner verify --min-sdk-version 24 "$OUT/Taweel-Taqeeb.apk"

DEST="$HOME/storage/downloads"
if [ -d "$DEST" ]; then cp "$OUT/Taweel-Taqeeb.apk" "$DEST/"; echo; echo "DONE. Open Downloads and install Taweel-Taqeeb.apk"
else echo; echo "DONE: $PWD/$OUT/Taweel-Taqeeb.apk"; fi
