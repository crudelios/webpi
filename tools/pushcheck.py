#!/usr/bin/env python3
"""Cryptographic check of the push sender — the shipped functions, no mocks.

`der_to_jose` and the VAPID JWT are the part no HTTP test can see: if the DER →
JOSE conversion is one byte off, every push comes back 401 from the push service,
with an error message that says nothing about signatures. So verify the signature
with openssl, the same way the receiver will.
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server  # noqa: E402  (module import only builds CONFIG and PUSH)


def b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def main():
    tmp = Path(tempfile.mkdtemp(prefix="webpi_pushcheck_"))
    key = tmp / "vapid.pem"
    subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout",
                    "-out", str(key)], check=True)
    hub = server.PushHub({"enabled": True, "vapid_key": str(key),
                          "subject": "mailto:check@webpi.local", "ttl": 60})
    if not hub.usable:
        print("FAIL: hub not usable (openssl missing?)", file=sys.stderr)
        return 1

    pub = hub.public_key()
    raw = b64d(pub)
    assert len(raw) == 65 and raw[0] == 4, "public key must be the raw 65-byte P-256 point"
    print(f"public key: {len(raw)} bytes, 0x04 uncompressed ✓")

    token = hub._jwt("https://push.example").decode()
    head, claims, sig = token.split(".")
    h, c = json.loads(b64d(head)), json.loads(b64d(claims))
    assert h == {"alg": "ES256", "typ": "JWT", "kid": pub}, h
    assert c["aud"] == "https://push.example" and c["sub"] == "mailto:check@webpi.local"
    assert c["exp"] > int(__import__("time").time()), "token already expired"
    assert len(b64d(sig)) == 64, f"JOSE signature must be 64 raw bytes, got {len(b64d(sig))}"
    print(f"jwt: header+claims ok, signature {len(b64d(sig))} bytes ✓")

    # verify exactly as a receiver would: ECDSA over P-256, raw r||s
    der = tmp / "sig.der"
    r, s = int.from_bytes(b64d(sig)[:32], "big"), int.from_bytes(b64d(sig)[32:], "big")
    def enc(n):                      # one ASN.1 INTEGER, positive
        b = n.to_bytes((n.bit_length() + 7) // 8 or 1, "big")
        if b[0] & 0x80:
            b = b"\x00" + b          # DER: a leading 1-bit would read as negative
        return b"\x02" + bytes([len(b)]) + b
    body = enc(r) + enc(s)
    der.write_bytes(b"\x30" + bytes([len(body)]) + body)
    pubpem = tmp / "pub.pem"
    subprocess.run(["openssl", "ec", "-in", str(key), "-pubout"], stdout=pubpem.open("wb"), check=True)
    # the DER rebuilt from the token's raw r||s must verify over the signed input:
    # that is exactly what a push service does with the JOSE signature
    v = subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(pubpem),
                        "-signature", str(der)],
                       input=token.rsplit(".", 1)[0].encode(), capture_output=True)
    if v.returncode != 0 or b"Verified OK" not in v.stdout:
        print(f"FAIL: signature does not verify: {v.stdout.decode().strip()} "
              f"{v.stderr.decode().strip()}", file=sys.stderr)
        return 1
    print("signature: Verified OK with openssl ✓ (the receiver would accept it)")

    # the store must refuse anything that is not an https push service: the URL is
    # also a host the server is later asked to POST to
    for bad in ("http://push.example/x", "https://127.0.0.1:9/x", "https://[::1]:9/x",
                "https://10.0.0.5/x", "https://localhost:8730/", "https://nas.local/x",
                "https://://x"):
        try:
            hub.add(bad)
            print(f"FAIL: accepted {bad}", file=sys.stderr)
            return 1
        except ValueError:
            pass
    print("endpoint guards: http, raw address, junk → refused ✓")
    print("OK — push crypto and guards check out")
    return 0


if __name__ == "__main__":
    sys.exit(main())
