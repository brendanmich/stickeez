#!/bin/bash
# Creates a self-signed code-signing identity in a throwaway keychain under .work/.
# Does NOT touch the login keychain or trust settings.
set -euo pipefail
cd "$(dirname "$0")/.."
W=.work; mkdir -p "$W"
KC="$PWD/$W/spike.keychain-db"
if [[ ! -f "$W/kcpass" ]]; then head -c 24 /dev/urandom | base64 > "$W/kcpass"; fi
PASS=$(cat "$W/kcpass")
[[ -f "$KC" ]] || security create-keychain -p "$PASS" "$KC"
security unlock-keychain -p "$PASS" "$KC"
security set-keychain-settings "$KC"   # no auto-lock

if ! security find-certificate -c "stickeez Spike Signing" "$KC" >/dev/null 2>&1; then
  cat > "$W/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = stickeez Spike Signing
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$W/key.pem" -out "$W/cert.pem" -config "$W/cert.cnf" 2>/dev/null
  P12PASS=$(head -c 12 /dev/urandom | base64)
  /usr/bin/openssl pkcs12 -export -inkey "$W/key.pem" -in "$W/cert.pem" -out "$W/id.p12" -passout "pass:$P12PASS"
  security import "$W/id.p12" -k "$KC" -f pkcs12 -P "$P12PASS" -T /usr/bin/codesign
  rm -f "$W/key.pem" "$W/id.p12"
  security set-key-partition-list -S apple-tool:,apple: -s -k "$PASS" "$KC" >/dev/null
fi
echo "--- find-identity (valid only):"; security find-identity -p codesigning -v "$KC" || true
echo "--- find-identity (all):";        security find-identity -p codesigning "$KC" || true
