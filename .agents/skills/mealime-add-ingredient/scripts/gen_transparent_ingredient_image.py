#!/usr/bin/env python3
"""Generate ONE transparent ingredient webp (1024x1024 RGBA) for the flambette corpus.

Usage:
    python3 .agents/skills/mealime-add-ingredient/scripts/gen_transparent_ingredient_image.py <stem> "<photo prompt>" [out_dir]

`stem` is the ingredient nameKey flattened: lowercase, accents stripped,
non-alphanumeric runs -> "_" (e.g. "dragon fruit" -> "dragon_fruit",
"dried cherrie" -> "dried_cherrie", "lingonberrie" -> "lingonberrie").

Why the OpenCode Console Google proxy: no FAL/Gemini/OpenAI image key is
configured on this host and the Hermes image_gen plugins are disabled. The
OpenCode Console CLI token works against the Google `:generateContent`
endpoint, which returns a native-transparency RGBA PNG. The OpenAI
`/images/generations` path answers ModelProtocolUnsupported for these
models — do NOT use it.

Pitfalls baked in:
  * urllib's default User-Agent gets a 403 — a User-Agent header is REQUIRED.
  * the PNG carries RGB noise under alpha=0 (invisible, bloats the webp) —
    zero RGB where alpha < 8 before encoding.
  * verify real transparency (alpha extrema exactly (0,255) — BOTH bounds — and
    strictly more than 25% fully transparent) before saving; a failed check
    exits non-zero rather than writing a bad file. A fully transparent image
    (lo==hi==0) and an opaque one (hi<255) are both rejected.

Environment:
  INGREDIENT_IMAGE_MODEL  model id (default: gemini-nano-banana-3)
  OPENCODE_CONSOLE_BIN    path to the opencode-console CLI (default: from PATH)
The token is fetched at run time and never stored.
"""
import base64
import io
import json
import os
import shutil
import subprocess
import sys
import urllib.request

if len(sys.argv) < 3:
    print(__doc__, file=sys.stderr)
    sys.exit(2)

stem = sys.argv[1]
prompt = sys.argv[2]
out_dir = sys.argv[3] if len(sys.argv) > 3 else os.getcwd()

MODEL = os.environ.get("INGREDIENT_IMAGE_MODEL", "gemini-nano-banana-3")
URL = f"https://opencode.ai/inference/google/v1beta/models/{MODEL}:generateContent"


def console_bin() -> str:
    explicit = os.environ.get("OPENCODE_CONSOLE_BIN")
    if explicit:
        return explicit
    found = shutil.which("opencode-console")
    if found:
        return found
    raise SystemExit(
        "opencode-console CLI not found on PATH; set OPENCODE_CONSOLE_BIN to its path"
    )


def token() -> str:
    cmd = [console_bin(), "token", "--json", "--harness", "HermesAgent/1.1.2"]
    out = subprocess.check_output(cmd, text=True)
    doc = json.loads(out)
    tok = doc.get("access_token") or doc.get("token")
    if not tok:
        raise SystemExit("no access token from opencode-console")
    return tok


def generate(prompt: str) -> bytes:
    body = json.dumps({
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {"responseModalities": ["IMAGE"]},
    }).encode()
    req = urllib.request.Request(URL, data=body, method="POST", headers={
        "Authorization": f"Bearer {token()}",
        "Content-Type": "application/json",
        "User-Agent": "HermesAgent/1.1.2",
        "x-opencode-plugin": "opencode-console/0.1.18",
    })
    with urllib.request.urlopen(req, timeout=300) as r:
        doc = json.load(r)
    for part in doc["candidates"][0]["content"]["parts"]:
        inline = part.get("inlineData")
        if inline and inline.get("mimeType") == "image/png":
            return base64.b64decode(inline["data"])
    raise SystemExit("no inlineData image in response: " + json.dumps(doc)[:500])


def main() -> int:
    from PIL import Image
    raw = generate(prompt)
    im = Image.open(io.BytesIO(raw)).convert("RGBA")
    if im.size != (1024, 1024):
        im = im.resize((1024, 1024), Image.Resampling.LANCZOS)
    px = im.load()
    w, h = im.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a < 8:
                px[x, y] = (0, 0, 0, 0)
    a = im.getchannel("A")
    lo, hi = a.getextrema()
    zero = a.histogram()[0]
    total = w * h
    if lo != 0 or hi != 255 or zero <= total * 0.25:
        raise SystemExit(
            "image is not a transparent cutout "
            f"(need alpha extrema (0,255) and >25% transparent; got ({lo},{hi}), zero {zero}/{total})"
        )
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, f"{stem}.webp")
    im.save(out, "WEBP", quality=80, method=6)
    print(f"wrote {out} ({os.path.getsize(out)} bytes, alpha zero {zero}/{total})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
