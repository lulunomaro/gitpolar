#!/usr/bin/env bash
# Generate campus LAN Root CA and server TLS certificate for 10.24.4.208 & sslip.io.
set -euo pipefail

TLS_DIR="${GITPOLAR_TLS_DIR:-/etc/gitpolar/tls}"
LAN_IP="${GITPOLAR_LAN_IP:-10.24.4.208}"
LAN_DOMAIN="${GITPOLAR_LAN_DOMAIN:-gitpolar.10-24-4-208.sslip.io}"

install -d -m 0755 "$(dirname "$TLS_DIR")"
install -d -m 0755 "$TLS_DIR"

CA_KEY="$TLS_DIR/gitpolar-lan-ca.key"
CA_CRT="$TLS_DIR/gitpolar-lan-ca.crt"
SRV_KEY="$TLS_DIR/gitpolar-lan.key"
SRV_CSR="$TLS_DIR/gitpolar-lan.csr"
SRV_CRT="$TLS_DIR/gitpolar-lan.crt"
FULLCHAIN="$TLS_DIR/gitpolar-lan-fullchain.crt"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

FORCE_CA="${1:-}"
if [[ "$FORCE_CA" == "--force-ca" || ! -f "$CA_KEY" || ! -f "$CA_CRT" ]]; then
  cat > "$TMP_DIR/ca.cnf" <<EOF
[req]
utf8 = yes
string_mask = utf8only
distinguished_name = dn
x509_extensions = v3_ca
prompt = no

[dn]
O = StandardRobot++ Campus LAN
CN = standrobot串口 内网专用根证书 (${LAN_IP})

[v3_ca]
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always,issuer
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, digitalSignature, cRLSign, keyCertSign
EOF

  umask 077
  openssl genrsa -out "$CA_KEY" 2048
  openssl req -x509 -new -nodes -key "$CA_KEY" -sha256 -days 3650 \
    -config "$TMP_DIR/ca.cnf" -extensions v3_ca -out "$CA_CRT"
  chmod 0600 "$CA_KEY"
  chmod 0644 "$CA_CRT"
fi

cat > "$TMP_DIR/server.cnf" <<EOF
[req]
utf8 = yes
string_mask = utf8only
distinguished_name = dn
req_extensions = req_ext
prompt = no

[dn]
O = StandardRobot++ Campus LAN
CN = ${LAN_IP}

[req_ext]
subjectAltName = @alt_names

[v3_leaf]
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = @alt_names

[alt_names]
IP.1 = ${LAN_IP}
IP.2 = 127.0.0.1
DNS.1 = ${LAN_DOMAIN}
DNS.2 = localhost
EOF

umask 077
openssl genrsa -out "$SRV_KEY" 2048
openssl req -new -key "$SRV_KEY" -config "$TMP_DIR/server.cnf" -out "$SRV_CSR"
openssl x509 -req -in "$SRV_CSR" -CA "$CA_CRT" -CAkey "$CA_KEY" -CAcreateserial \
  -out "$SRV_CRT" -days 397 -sha256 -extfile "$TMP_DIR/server.cnf" -extensions v3_leaf
rm -f "$SRV_CSR" "$TLS_DIR/gitpolar-lan-ca.srl"

cat "$SRV_CRT" "$CA_CRT" > "$FULLCHAIN"
chmod 0600 "$SRV_KEY"
chmod 0644 "$SRV_CRT" "$FULLCHAIN" "$CA_CRT"

echo "TLS certificates ready in $TLS_DIR"
openssl x509 -in "$SRV_CRT" -noout -subject -issuer -dates -ext subjectAltName
