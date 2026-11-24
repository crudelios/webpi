#!/usr/bin/env python3
"""Generate the VAPID key pair for web push — with the openssl CLI, no packages.

webpi signs the VAPID JWT (ES256) with this key by calling openssl, so nothing in
the app needs a crypto library. The private half must never be served: keep it
out of static/ (the server only ever serves static/) and keep it 600.

    python3 tools/make_vapid.py [--out ~/.config/webpi/vapid.pem] [--force]

It prints the PUBLIC half in the base64url form the browser wants; the server
derives the same string at runtime, so you never paste it anywhere — it only
appears here so you can eyeball that a key exists.
"""
import argparse
import base64
import os
import shutil
import subprocess
import sys
from pathlib import Path

DEF = "~/.config/webpi/vapid.pem"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=DEF)
    ap.add_argument("--force", action="store_true", help="overwrite an existing key")
    a = ap.parse_args()
    out = Path(os.path.expanduser(a.out))
    if out.exists() and not a.force:
        print(f"{out} already exists — not touching it (--force to replace; "
              "replacing it invalidates every subscription, because the browser "
              "tied them to the old key)", file=sys.stderr)
        return 1
    if not shutil.which("openssl"):
        print("openssl not found on PATH: web push cannot sign VAPID here", file=sys.stderr)
        return 2
    out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout",
                    "-out", str(out)], check=True)
    os.chmod(out, 0o600)
    der = subprocess.run(["openssl", "ec", "-in", str(out), "-pubout", "-outform", "DER"],
                         capture_output=True, check=True).stdout[-65:]
    pub = base64.urlsafe_b64encode(der).decode().rstrip("=")
    print(f"key:      {out} (0600)")
    print(f"public:   {pub}")
    print("config:   \"push\": { \"enabled\": true, "
          f"\"vapid_key\": \"{a.out}\", \"subject\": \"mailto:webpi@localhost\", \"ttl\": 300 }}")
    print("next:     restart the server (webpi.sh restart), then tick the push row "
          "in the sidebar")
    return 0


if __name__ == "__main__":
    sys.exit(main())
