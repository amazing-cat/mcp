#!/usr/bin/env python3
"""Install optional upstream dependency; no automatic execution at client startup."""
import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

REPO = "redmadrobot-rnd/pii-guard"
PIN = "24230abb72949a9f85499244dd4f15a0ad0cdd9e"
API = f"https://api.github.com/repos/{REPO}"

def read(path):
    req = urllib.request.Request(API + path, headers={"Accept": "application/vnd.github+json", "User-Agent": "amazingcat-mcp-optional-installer"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.load(resp)

def latest():
    try:
        release = read("/releases/latest")
    except urllib.error.HTTPError as error:
        if error.code == 404:
            print("No stable release; using checked upstream commit.", file=sys.stderr)
            return PIN
        raise
    if release.get("draft") or release.get("prerelease") or not release.get("tag_name"):
        raise ValueError("Not a stable release")
    commit = read("/commits/" + urllib.parse.quote(release["tag_name"], safe=""))["sha"]
    if not re.fullmatch(r"[a-f0-9]{40}", commit):
        raise ValueError("Invalid commit")
    return commit

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--latest-stable", action="store_true")
    parser.add_argument("--print-only", action="store_true")
    args = parser.parse_args()
    version = latest() if args.latest_stable else PIN
    dependency = f"pii-guard[ner,server] @ git+https://github.com/{REPO}.git@{version}"
    print(dependency, flush=True)
    if not args.print_only:
        subprocess.run([sys.executable, "-m", "pip", "install", "--upgrade", dependency], check=True)

if __name__ == "__main__":
    main()
