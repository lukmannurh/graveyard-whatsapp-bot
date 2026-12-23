#!/usr/bin/env python3
"""gdrive-media-folder.py — struktur folder media WhatsApp di Google Drive.

Struktur yang dibuat (di dalam folder induk media):

    Media/
      Rabu, 28 Oktober 2026/
        Grup - Test bot/
        Pribadi - Lukman/

Subcommand:
    ensure  --chat "<nama>" [--kind group|dm] [--date YYYY-MM-DD] [--root ID]
            -> cetak JSON {dayName, dayFolder, chatFolder, chatFolderId}
    migrate --root ID [--dry-run]
            -> pindahkan berkas yang masih menumpuk di akar folder media ke
               struktur tanggal/chat berdasarkan nama berkas.

Nama hari/bulan sama dengan folder backup (gdrive-daily.py) supaya konsisten.
"""

import argparse
import datetime
import json
import os
import re
import sys

GD_SCRIPT_DIR = os.path.expanduser("~/.hermes/skills/productivity/google-workspace/scripts")
sys.path.insert(0, GD_SCRIPT_DIR)

HARI = ["Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu", "Minggu"]
BULAN = [
    "Januari", "Februari", "Maret", "April", "Mei", "Juni",
    "Juli", "Agustus", "September", "Oktober", "November", "Desember",
]
FOLDER_MIME = "application/vnd.google-apps.folder"

# <opsional [TAG]_><owner>_YYYY-MM-DD_HH-mm-ss_<id>.<ext>
NAME_RE = re.compile(r"(?P<owner>.+?)_(?P<date>\d{4}-\d{2}-\d{2})_(?P<time>\d{2}-\d{2}-\d{2})_(?P<id>[A-Za-z0-9.\-]+)\.[^.]+$")

# Pola nama berkas yang DIBUAT sistem ini. Hanya ini yang boleh dihapus
# permanen oleh `purge-trash`. Berkas pengguna yang tidak cocok selalu lolos.
SYSTEM_PATTERNS = [
    re.compile(r"^(full-backup|messages-db-backup|db-backup)-(\d{8}|\d{4}-\d{2}-\d{2}).*\.(tar\.gz|sqlite|db|zip)$"),
    re.compile(r"^wa-auth-\d{4}-\d{2}-\d{2}.*$"),
    re.compile(r"^(Senin|Selasa|Rabu|Kamis|Jumat|Sabtu|Minggu), \d{1,2} \w+ \d{4}$"),
    re.compile(r"^.*_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[A-Za-z0-9.\-]+\.[A-Za-z0-9]+$"),
]


def folder_name(dt):
    return f"{HARI[dt.weekday()]}, {dt.day} {BULAN[dt.month - 1]} {dt.year}"


def service():
    from google_api import build_service  # noqa: E402 — reuse kredensial yang sama
    return build_service("drive", "v3")


def find_folder(svc, parent, name):
    q = (f"'{parent}' in parents and name = '{name}' "
         f"and mimeType = '{FOLDER_MIME}' and trashed = false")
    res = svc.files().list(q=q, fields="files(id,name)", pageSize=10,
                           supportsAllDrives=True,
                           includeItemsFromAllDrives=True).execute()
    files = res.get("files", [])
    return files[0]["id"] if files else None


def ensure_folder(svc, parent, name):
    fid = find_folder(svc, parent, name)
    if fid:
        return fid, False
    meta = {"name": name, "mimeType": FOLDER_MIME, "parents": [parent]}
    created = svc.files().create(body=meta, fields="id", supportsAllDrives=True).execute()
    return created["id"], True


def chat_folder_name(name, kind):
    name = (name or "").strip() or "Tanpa Nama"
    prefix = "Grup" if kind == "group" else "Pribadi"
    return f"{prefix} - {name}"


DAY_RE = re.compile(r"^(" + "|".join(HARI) + r"),\s*(\d{1,2})\s+(" + "|".join(BULAN) + r")\s+(\d{4})$")


def parse_day_name(name):
    """'Rabu, 28 Oktober 2026' -> date(2026,10,28); None bila bukan nama folder hari."""
    m = DAY_RE.match((name or "").strip())
    if not m:
        return None
    try:
        return datetime.date(int(m.group(4)), BULAN.index(m.group(3)) + 1, int(m.group(2)))
    except ValueError:
        return None


def cmd_rotate(args):
    """Buang folder hari yang lebih tua dari --keep-days (masuk trash, masih bisa dipulihkan 30 hari)."""
    svc = service()
    cutoff = datetime.date.today() - datetime.timedelta(days=args.keep_days)
    q = (f"'{args.root}' in parents and trashed = false "
         f"and mimeType = '{FOLDER_MIME}'")
    res = svc.files().list(q=q, fields="files(id,name)", pageSize=1000,
                           supportsAllDrives=True,
                           includeItemsFromAllDrives=True).execute()
    removed, kept, unknown = [], [], []
    for f in res.get("files", []):
        d = parse_day_name(f["name"])
        if not d:
            unknown.append(f["name"])
            continue
        if d >= cutoff:
            kept.append({"name": f["name"], "date": d.isoformat()})
            continue
        if args.dry_run:
            removed.append({"name": f["name"], "date": d.isoformat(), "id": f["id"]})
            continue
        try:
            svc.files().update(fileId=f["id"], body={"trashed": True},
                               fields="id", supportsAllDrives=True).execute()
            removed.append({"name": f["name"], "date": d.isoformat(), "id": f["id"]})
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"error": f"{f['name']}: {exc}"}), file=sys.stderr)
    print(json.dumps({
        "cutoff": cutoff.isoformat(),
        "keepDays": args.keep_days,
        "removed": removed,
        "removedCount": len(removed),
        "keptCount": len(kept),
        "unknownFolders": unknown,
        "dryRun": args.dry_run,
    }, ensure_ascii=False, indent=2))
    return 0 if len(removed) >= 0 else 1


def cmd_ensure(args):
    svc = service()
    day = datetime.date.fromisoformat(args.date) if args.date else datetime.date.today()
    dt = datetime.datetime(day.year, day.month, day.day)
    day_name = folder_name(dt)
    chat_name = chat_folder_name(args.chat, args.kind)
    day_id, day_new = ensure_folder(svc, args.root, day_name)
    chat_id, chat_new = ensure_folder(svc, day_id, chat_name)
    print(json.dumps({
        "dayName": day_name,
        "dayFolder": day_id,
        "dayCreated": day_new,
        "chatFolder": chat_name,
        "chatFolderId": chat_id,
        "chatCreated": chat_new,
    }, ensure_ascii=False))


def cmd_migrate(args):
    svc = service()
    q = (f"'{args.root}' in parents and trashed = false "
         f"and mimeType != '{FOLDER_MIME}'")
    files = []
    token = None
    while True:
        res = svc.files().list(q=q, fields="nextPageToken, files(id,name,mimeType)",
                               pageSize=200, supportsAllDrives=True,
                               includeItemsFromAllDrives=True,
                               pageToken=token).execute() if token else \
              svc.files().list(q=q, fields="nextPageToken, files(id,name,mimeType)",
                               pageSize=200, supportsAllDrives=True,
                               includeItemsFromAllDrives=True).execute()
        files.extend(res.get("files", []))
        token = res.get("nextPageToken")
        if not token:
            break

    moved, skipped, failed = [], [], []
    for f in files:
        m = NAME_RE.search(f["name"])
        if not m:
            skipped.append(f["name"])
            continue
        owner = m.group("owner")
        for tag in ("[VIEW-ONCE]_", "[DITARIK]_"):
            owner = owner.replace(tag, "")
        kind = "dm" if owner.lower().startswith(("dm ", "pribadi ")) else "group"
        owner = re.sub(r"^(dm|pribadi)\s*-\s*", "", owner, flags=re.I)
        try:
            day = datetime.date.fromisoformat(m.group("date"))
        except ValueError:
            skipped.append(f["name"])
            continue
        day_name = folder_name(datetime.datetime(day.year, day.month, day.day))
        chat_name = chat_folder_name(owner, kind)
        if args.dry_run:
            moved.append(f"{f['name']}  ->  {day_name}/{chat_name}")
            continue
        try:
            day_id, _ = ensure_folder(svc, args.root, day_name)
            chat_id, _ = ensure_folder(svc, day_id, chat_name)
            svc.files().update(fileId=f["id"], addParents=chat_id,
                               removeParents=args.root, fields="id,parents",
                               supportsAllDrives=True).execute()
            moved.append(f"{f['name']}  ->  {day_name}/{chat_name}")
        except Exception as exc:  # noqa: BLE001 — laporkan, jangan hentikan sisanya
            failed.append(f"{f['name']}: {exc}")

    print(json.dumps({
        "total": len(files), "moved": moved, "skipped": skipped, "failed": failed,
        "dryRun": args.dry_run,
    }, ensure_ascii=False, indent=2))


def cmd_purge_trash(args):
    """Hapus PERMANEN isi trash yang dibuat oleh sistem ini, hanya yang lewat umur.

    emptyTrash() membuang semua, termasuk berkas manual pengguna. Karena itu
    tiap item diperiksa satu per satu: nama harus cocok pola keluaran sistem
    (backup, media harian, auth) DAN lebih tua dari --min-age-days.

    Dasar umur memakai modifiedTime, bukan trashedTime: trashedTime tidak
    diisi untuk berkas yang ikut ter-trash bersama folder induknya. Akibat
    arah kesalahannya aman — berkas yang tampak muda dilewati, bukan dibuang.
    """
    svc = service()
    now = datetime.datetime.now(datetime.timezone.utc)
    cutoff = now - datetime.timedelta(days=args.min_age_days)

    items, token = [], None
    while True:
        r = svc.files().list(
            q="trashed = true",
            fields="nextPageToken, files(id,name,size,modifiedTime,ownedByMe)",
            pageSize=1000, pageToken=token,
            includeItemsFromAllDrives=True, supportsAllDrives=True).execute()
        items += r.get("files", [])
        token = r.get("nextPageToken")
        if not token:
            break

    purged, skipped_age, skipped_name, not_owner, freed = [], 0, 0, 0, 0
    for f in items:
        if not any(p.search(f["name"]) for p in SYSTEM_PATTERNS):
            skipped_name += 1
            continue
        try:
            mt = datetime.datetime.fromisoformat(
                f["modifiedTime"].replace("Z", "+00:00"))
        except Exception:
            skipped_age += 1
            continue
        if mt > cutoff:
            skipped_age += 1
            continue
        if not f.get("ownedByMe", False):
            not_owner += 1
            continue
        if args.dry_run:
            purged.append(f["name"])
            freed += int(f.get("size") or 0)
            continue
        try:
            svc.files().delete(fileId=f["id"], supportsAllDrives=True).execute()
            purged.append(f["name"])
            freed += int(f.get("size") or 0)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"error": f"{f['name']}: {exc}"}), file=sys.stderr)

    left = len(items) - len(purged)
    print(json.dumps({
        "minAgeDays": args.min_age_days,
        "cutoff": cutoff.isoformat(),
        "trashTotal": len(items),
        "purgedCount": len(purged),
        "purgedBytes": freed,
        "leftInTrash": left,
        "skippedYounger": skipped_age,
        "skippedNotSystemFile": skipped_name,
        "skippedNotOwner": not_owner,
        "dryRun": args.dry_run,
        "purged": purged,
    }, ensure_ascii=False, indent=2))
    return 0


def main():
    ap = argparse.ArgumentParser(description="Struktur folder media WhatsApp di Drive")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("ensure", help="Pastikan folder hari + chat ada, cetak id-nya")
    p.add_argument("--root", required=True, help="ID folder induk media")
    p.add_argument("--chat", required=True, help="Nama grup atau kontak")
    p.add_argument("--kind", choices=["group", "dm"], default="group")
    p.add_argument("--date", default="", help="YYYY-MM-DD (default hari ini)")
    p.set_defaults(func=cmd_ensure)

    p = sub.add_parser("migrate", help="Pindahkan berkas di akar folder ke subfolder")
    p.add_argument("--root", required=True, help="ID folder induk media")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(func=cmd_migrate)

    p = sub.add_parser("rotate", help="Buang folder hari lebih tua dari batas retensi")
    p.add_argument("--root", required=True, help="ID folder induk media")
    p.add_argument("--keep-days", type=int, default=60)
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(func=cmd_rotate)

    p = sub.add_parser("purge-trash",
                       help="Hapus PERMANEN isi trash buatan sistem yang lewat umur")
    p.add_argument("--min-age-days", type=int, default=7,
                   help="Umur minimum di trash sebelum dihapus permanen (default 7)")
    p.add_argument("--dry-run", action="store_true")
    p.set_defaults(func=cmd_purge_trash)

    args = ap.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
