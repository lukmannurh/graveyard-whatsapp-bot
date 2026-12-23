#!/usr/bin/env python3
"""doc-text.py — ekstrak teks dokumen untuk wa-bridge.

Pemakaian:  doc-text.py <path> [ext]
Output:     JSON {"text": "...", "chars": N} atau {"error": "..."}
Sumber:     pdftotext (poppler) untuk PDF, zipfile stdlib untuk DOCX,
            baca langsung untuk teks.
"""
import json
import os
import re
import subprocess
import sys
import zipfile

MAX_CHARS = 20000


def from_pdf(path):
    try:
        out = subprocess.run(
            ["pdftotext", "-layout", "-enc", "UTF-8", path, "-"],
            capture_output=True, timeout=25, check=False,
        )
        if out.returncode != 0 and not out.stdout:
            return ""
        return out.stdout.decode("utf-8", "ignore")
    except Exception:
        return ""


def from_docx(path):
    try:
        with zipfile.ZipFile(path) as z:
            xml = z.read("word/document.xml").decode("utf-8", "ignore")
    except Exception:
        return ""
    xml = re.sub(r"</w:p>", "\n", xml)
    xml = re.sub(r"<w:tab[^>]*/>", "\t", xml)
    xml = re.sub(r"<[^>]+>", "", xml)
    import html
    return html.unescape(xml)


def from_text(path):
    try:
        with open(path, "rb") as f:
            raw = f.read(2 * 1024 * 1024)
        for enc in ("utf-8", "latin-1"):
            try:
                return raw.decode(enc)
            except UnicodeDecodeError:
                continue
    except Exception:
        return ""
    return ""


def main():
    if len(sys.argv) < 2:
        print(json.dumps({"error": "path kosong"}))
        return
    path = sys.argv[1]
    ext = (sys.argv[2] if len(sys.argv) > 2 else os.path.splitext(path)[1]).lower()
    if not os.path.exists(path):
        print(json.dumps({"error": "file tidak ada"}))
        return

    if ext == ".pdf":
        text = from_pdf(path)
    elif ext in (".docx", ".doc"):
        text = from_docx(path)
    elif ext in (".txt", ".csv", ".md", ".json", ".log"):
        text = from_text(path)
    else:
        text = from_pdf(path) or from_text(path)

    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()

    # Tolak isi biner: hasil decode file gambar/zip/arsip bukan teks.
    # Penjaga ini lapis kedua; jalur WA sudah menyaring mime lebih dulu.
    if "\x00" in text:
        text = ""
    else:
        sampel = text[:4000]
        if sampel:
            kotor = sum(1 for ch in sampel if ord(ch) < 9 or (13 < ord(ch) < 32) or ord(ch) == 127)
            if kotor / len(sampel) > 0.05:
                text = ""

    text = text[:MAX_CHARS]
    print(json.dumps({"text": text, "chars": len(text)}))


if __name__ == "__main__":
    main()
