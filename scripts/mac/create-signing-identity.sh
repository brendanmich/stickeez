#!/bin/bash
# Creates (or reuses) the local code-signing identity "stickeez Local Signing (<host>)" in a
# dedicated keychain, per ADR 0001: no trust settings, no admin password, no human step.
# Usage: create-signing-identity.sh [--json] [--dry-run]
source "$(dirname "$0")/_lib.sh"

if sha=$(signing_identity_sha1) && [ -n "$sha" ]; then
  result identity "$sha"
  finish 0 "Signing identity already exists."
fi
[ "$DRY" = 1 ] && finish 0 "Would create $SIGNING_KEYCHAIN and a self-signed code-signing certificate."

# The keychain's random password lives in the login keychain, readable by /usr/bin/security only.
if ! pass=$(signing_password); then
  pass=$(head -c 24 /dev/urandom | base64)
  security add-generic-password -s "$SIGNING_PASS_SERVICE" -a password -w "$pass" -T /usr/bin/security -U
fi
[ -f "$SIGNING_KEYCHAIN" ] || security create-keychain -p "$pass" "$SIGNING_KEYCHAIN"
security unlock-keychain -p "$pass" "$SIGNING_KEYCHAIN"
security set-keychain-settings "$SIGNING_KEYCHAIN" # no auto-lock

work=$(mktemp -d -t stickeez-identity)
trap 'rm -rf "$work"' EXIT
host=$(scutil --get LocalHostName 2>/dev/null || hostname -s)
cat > "$work/cert.cnf" <<CNF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = stickeez Local Signing ($host)
[ext]
basicConstraints = critical,CA:false
keyUsage = critical,digitalSignature
extendedKeyUsage = critical,codeSigning
CNF
# LibreSSL's /usr/bin/openssl writes a PKCS#12 that `security import` accepts (ADR 0001, finding 1).
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -keyout "$work/key.pem" -out "$work/cert.pem" -config "$work/cert.cnf" 2>/dev/null
p12pass=$(head -c 12 /dev/urandom | base64)
/usr/bin/openssl pkcs12 -export -inkey "$work/key.pem" -in "$work/cert.pem" -out "$work/id.p12" -passout "pass:$p12pass"
security import "$work/id.p12" -k "$SIGNING_KEYCHAIN" -f pkcs12 -P "$p12pass" -T /usr/bin/codesign >/dev/null
security set-key-partition-list -S apple-tool:,apple: -s -k "$pass" "$SIGNING_KEYCHAIN" >/dev/null

# codesign only finds identities in keychains on the search list (ADR 0001, finding 2).
current=$(security list-keychains -d user | tr -d '"' | xargs)
case " $current " in *" $SIGNING_KEYCHAIN "*) ;; *) security list-keychains -d user -s $current "$SIGNING_KEYCHAIN" ;; esac

sha=$(signing_identity_sha1) || finish 1 "The certificate was created but can't be found."
result identity "$sha"
finish 0 "Created the signing identity."
