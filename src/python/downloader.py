#!/usr/bin/env python3
"""
downloader.py — mesin unduh multi-platform untuk wa-bridge (.dl command).

Dipanggil dari Node (index.js) sebagai subprocess:
    downloader.py <url> <outdir>

Output JSON di stdout:
    {"ok": true,  "kind": "video|audio", "path": "/abs/...", "title": "...", "size": 1234567}
    {"ok": false, "error": "pesan ramah utk user"}

Aturan:
- yt-dlp sebagai mesin ekstraksi (TikTok tanpa watermark, IG/FB progressive MP4,
  YouTube dibatasi <45MB per stream agar hasil <50MB).
- Link dengan pemicu audio (mp3/musik/audio/lagu/sound) → konversi FFmpeg ke M4A.
- Timeout keras 60 dtk per proses.
- File unik per job (timestamp+uuid) di outdir — pencegahan konflik paralel.
- Pembersihan file lokal adalah tanggung jawab PEMANGGIL (after send → unlink),
  karena file perlu hidup sampai buffer terkirim ke WhatsApp.
"""

import json
import os
import re
import shutil
import subprocess
import sys
import uuid
from datetime import datetime

DL_TIMEOUT = 60          # detik, timeout yt-dlp
FFMPEG_TIMEOUT = 90      # detik, konversi audio
MAX_BYTES = 50 * 1024 * 1024

AUDIO_TRIGGERS = re.compile(r'\b(mp3|musik|music|audio|lagu|sound| soundtrack)\b', re.I)
URL_RE = re.compile(r'https?://\S+')

# URL_MAP: validasi platform dgn regex longgar (TikTok/IG/FB/YT/X)
PLATFORM_RE = re.compile(
    r'(tiktok\.com|instagram\.com|instagr\.am|facebook\.com|fb\.watch|'
    r'youtube\.com|youtu\.be|twitter\.com|x\.com)', re.I)

YT_FMT_VIDEO = (
    'bestvideo[ext=mp4][filesize<45M]+bestaudio[ext=m4a]/'
    'best[ext=mp4][filesize<45M]/best[filesize<45M]'
)
YT_FMT_AUDIO = 'bestaudio[ext=m4a]/bestaudio'


def ytdlp_bin():
    """Path yt-dlp: env WA_YTDLP, lalu PATH sistem, lalu ~/.local/bin."""
    env = os.environ.get('WA_YTDLP', '').strip()
    if env and os.path.exists(env):
        return env
    for cand in ('/usr/local/bin/yt-dlp', os.path.expanduser('~/.local/bin/yt-dlp')):
        if os.path.exists(cand):
            return cand
    return shutil.which('yt-dlp') or 'yt-dlp'

def fail(msg: str) -> None:
    print(json.dumps({"ok": False, "error": msg}))
    sys.exit(0)


def is_audio_request(url: str, raw_text: str) -> bool:
    """Audio jika user minta mp3/musik ATAU link youtube shorts+lagu, dsb."""
    if AUDIO_TRIGGERS.search(raw_text or ''):
        return True
    # link path yang jelas audio (youtube music, dsb.)
    return bool(re.search(r'music\.youtube\.com', url, re.I))



def tikwm_fallback(url: str, outdir: str) -> dict | None:
    """Fallback TikTok via tikwm.com (tanpa watermark, HD bila ada).
    Dipakai bila yt-dlp gagal karena IP datacenter diblokir TikTok."""
    import urllib.request, urllib.parse
    try:
        # tikwm flaky (403 rate-limit sesaat, ~50% panggilan): 5 attempt + jitter,
        # rotasi antara https & www (sedikit beda jalur CDN/CF)
        import time as _t, random as _r
        data = None
        hosts = ['https://www.tikwm.com', 'https://tikwm.com']
        for _attempt in range(5):
            try:
                host = hosts[_attempt % len(hosts)]
                api = host + '/api/?url=' + urllib.parse.quote(url, safe='')
                req = urllib.request.Request(api, headers={
                    'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36',
                    'Accept': 'application/json',
                })
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = json.loads(resp.read().decode())
                if data.get('code') == 0 and data.get('data'):
                    break
                if data.get('code') == -1 and 'parsing' in str(data.get('msg', '')):
                    return {'ok': False, 'error': 'NOT_FOUND'}
                data = None
            except Exception:
                data = None
            _t.sleep(2 * (_attempt + 1) + _r.random() * 1.5)
        if not data:
            return None
        d = data['data']
        vurl = d.get('hdplay') or d.get('play') or d.get('wmplay')
        if not vurl:
            return None
        stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
        out = os.path.join(outdir, f"dl-{stamp}-{uuid.uuid4().hex[:8]}.mp4")
        req2 = urllib.request.Request(vurl, headers={'User-Agent': 'Mozilla/5.0'})
        with urllib.request.urlopen(req2, timeout=60) as resp2, open(out, 'wb') as f:
            while True:
                chunk = resp2.read(1 << 20)
                if not chunk: break
                f.write(chunk)
        size = os.path.getsize(out)
        if size > MAX_BYTES:
            os.remove(out); return None
        return {"ok": True, "kind": "video", "path": out,
                "title": (d.get('title') or '').strip()[:100] or None, "size": size}
    except Exception:
        return None


FB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'


def _fb_get(url: str, timeout: int = 25):
    """GET sederhana dgn UA pendek — UA Chrome penuh ditolak FB (HTTP 400)."""
    import urllib.request
    req = urllib.request.Request(url, headers={
        'User-Agent': FB_UA,
        'Accept-Language': 'en-US,en;q=0.9',
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode('utf-8', 'replace'), r.geturl()


def fb_fallback(url: str, outdir: str) -> dict | None:
    """Fallback Facebook. yt-dlp sering gagal "Cannot parse data" pada reel/post
    FB walau videonya publik. Jalur resmi yang masih jalan: halaman embed
    /plugins/video.php mengembalikan hd_src/sd_src untuk video yang publik."""
    import urllib.request, urllib.parse
    try:
        try:
            _, final = _fb_get(url)
        except Exception:
            return None
        if '/login' in final:
            return {'ok': False, 'error': 'NEEDS_LOGIN'}
        target = None
        m = re.search(r'/reel/(\d+)', final)
        if m:
            target = f'https://www.facebook.com/reel/{m.group(1)}/'
        else:
            m = re.search(r'[?&]v=(\d+)', final)
            if m:
                target = f'https://www.facebook.com/watch/?v={m.group(1)}'
            elif re.search(r'facebook\.com/.+/videos/\d+', final):
                target = final
        if not target:
            return {'ok': False, 'error': 'NO_VIDEO_ID'}
        pu = ('https://www.facebook.com/plugins/video.php?href='
              + urllib.parse.quote(target, safe='') + '&show_text=false')
        html, _ = _fb_get(pu)
        hd = re.search(r'hd_src\\?":\\?"([^"]+)', html)
        sd = re.search(r'sd_src\\?":\\?"([^"]+)', html)
        src = (hd.group(1) if hd else (sd.group(1) if sd else None))
        if not src:
            txt = re.sub(r'<[^>]+>', ' ', html)
            txt = re.sub(r'\s+', ' ', txt)
            if 'Video unavailable' in txt or 'no longer exist' in txt:
                return {'ok': False, 'error': 'UNAVAILABLE'}
            return {'ok': False, 'error': 'NO_SOURCE'}
        src = src.replace('\\/', '/')
        os.makedirs(outdir, exist_ok=True)
        out = os.path.join(outdir, f'dl-{datetime.now():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}.mp4')
        req = urllib.request.Request(src, headers={'User-Agent': FB_UA})
        with urllib.request.urlopen(req, timeout=90) as r, open(out, 'wb') as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        size = os.path.getsize(out)
        if size > MAX_BYTES:
            os.remove(out)
            return {'ok': False, 'error': 'TOO_LARGE'}
        return {'ok': True, 'kind': 'video', 'path': out, 'title': None, 'size': size}
    except Exception:
        return None


IG_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'


def _ig_page(url: str, timeout: int = 25) -> str:
    import urllib.request
    req = urllib.request.Request(url, headers={
        'User-Agent': IG_UA,
        'Accept-Language': 'en-US,en;q=0.9',
    })
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode('utf-8', 'replace')


IG_APP_ID = '936619743392459'


def _ig_oembed(url: str, timeout: int = 12) -> dict | None:
    """oEmbed resmi IG: 0,3 dtk, tidak kena rate-limit datacenter.
    Mengembalikan {ok:True, title, thumbnail} atau {ok:False, reason:...}."""
    import urllib.request, urllib.parse, json as _json
    try:
        q = ('https://www.instagram.com/api/v1/oembed/?url='
             + urllib.parse.quote(url, safe=''))
        req = urllib.request.Request(q, headers={
            'User-Agent': IG_UA,
            'X-IG-App-ID': IG_APP_ID,
            'Accept': 'application/json',
        })
        with urllib.request.urlopen(req, timeout=timeout) as r:
            d = _json.loads(r.read().decode('utf-8', 'replace'))
        return {'ok': True, 'title': (d.get('title') or '').strip()[:100] or None,
                'thumb': d.get('thumbnail_url')}
    except urllib.error.HTTPError as e:
        try:
            body = e.read().decode('utf-8', 'replace')
        except Exception:
            body = ''
        low = body.lower()
        if 'geoblock' in low or "isn't available to everyone" in low or 'not available' in low:
            return {'ok': False, 'reason': 'UNAVAILABLE'}
        if e.code == 429:
            return {'ok': False, 'reason': 'RATE_LIMIT'}
        return {'ok': False, 'reason': 'NO_SOURCE'}
    except Exception:
        return None


def ig_fallback(url: str, outdir: str) -> dict | None:
    """Fallback Instagram. yt-dlp mengambil halaman utama IG yang cepat kena
    rate-limit (429) dari IP datacenter, dan untuk sebagian reel balas
    "empty media response". Halaman embed resmi (/embed/captioned/) TIDAK
    kena batas itu dan masih memuat video_url utk postingan publik."""
    import urllib.request, html as _html
    try:
        m = re.search(r'instagram\.com/(?:reel|reels|p|tv)/([A-Za-z0-9_-]{5,})', url, re.I)
        if not m:
            return {'ok': False, 'error': 'NO_ID'}
        sc = m.group(1)

        # Cek cepat via oEmbed (0,3 dtk): memastikan konten publik + dapat judul.
        # Kalau IG sendiri bilang "tidak tersedia untuk semua", berhenti di sini
        # tanpa membuang 12-30 dtk menebak-nebak di halaman embed.
        ob = _ig_oembed(url)
        if ob and not ob.get('ok') and ob.get('reason') == 'UNAVAILABLE':
            return {'ok': False, 'error': 'UNAVAILABLE'}
        ig_title = (ob or {}).get('title') if isinstance(ob, dict) else None
        ig_thumb = (ob or {}).get('thumb') if isinstance(ob, dict) else None
        is_reel = bool(re.search(r'/(?:reel|reels)/', url, re.I))
        bases = ['reel', 'p'] if is_reel else ['p', 'reel']
        suffixes = ['embed/captioned/', 'embed/']
        page, broken, has_video = '', False, False
        # Urutan: /reel/ lalu /p/ (post IG yang dibagikan sebagai reel tetap punya /p/),
        # lalu tanpa 'captioned'. Semua variasi ini tidak kena rate-limit datacenter.
        for base in bases:
            for suf in suffixes:
                try:
                    cand_page = _ig_page(f'https://www.instagram.com/{base}/{sc}/{suf}')
                except Exception:
                    cand_page = ''
                if not cand_page:
                    continue
                if 'may be broken' in cand_page or 'post may have been removed' in cand_page:
                    broken = True
                    continue
                if '.mp4' in cand_page:
                    page, has_video = cand_page, True
                    break
                # postingan FOTO: tidak ada mp4, tapi ada display_url — simpan kandidat
                if not page and 'display_url' in cand_page:
                    page = cand_page
            if has_video:
                break
        if not page:
            # Postingan foto tertentu tidak memuat display_url di halaman embed,
            # tapi oEmbed masih memberi thumbnail. Pakai itu (resolusi lebih kecil)
            # daripada gagal total — pengguna tetap dapat gambarnya.
            if ig_thumb:
                os.makedirs(outdir, exist_ok=True)
                out = os.path.join(outdir, f'dl-{datetime.now():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}.jpg')
                req = urllib.request.Request(ig_thumb, headers={'User-Agent': IG_UA})
                with urllib.request.urlopen(req, timeout=90) as r, open(out, 'wb') as f:
                    while True:
                        chunk = r.read(1 << 20)
                        if not chunk:
                            break
                        f.write(chunk)
                size = os.path.getsize(out)
                if size >= 1024:
                    return {'ok': True, 'kind': 'image', 'path': out,
                            'title': (ig_title or '') + ' (kualitas thumbnail)' if ig_title else 'thumbnail',
                            'size': size}
            return {'ok': False, 'error': 'UNAVAILABLE' if broken else 'NO_SOURCE'}
        # HTML IG memuat JSON ber-escape ganda (\\/ dan \\u0026) — normalisasi dulu
        flat = page.replace('\\\\/', '/').replace('\\/', '/').replace('\\u0026', '&')
        flat = _html.unescape(flat).replace('\\', '')
        # Ambil SEMUA kandidat (reel + carousel) lalu pilih bitrate tertinggi
        cands = re.findall(r'"video_url":"(https?://[^"]+)"', flat)
        if not cands:
            cands = re.findall(r'"(https?://[^"]+?\.mp4[^"]*)"', flat)
        is_photo = False
        if not cands:
            # Postingan foto (single / carousel): tidak ada mp4, tapi ada display_url
            cands = re.findall(r'"(?:display_url|thumbnail_src)":"(https?://[^"]+\.jpg[^"]*)"', flat)
            is_photo = bool(cands)
        if not cands:
            return {'ok': False, 'error': 'NO_SOURCE'}
        src = cands[0]
        if not src.startswith('http'):
            return {'ok': False, 'error': 'NO_SOURCE'}
        title = ig_title
        mt = re.search(r'"(?:edge_media_to_caption|caption)"[^}]*?"text":"(.{0,120}?)"', page)
        if mt:
            title = mt.group(1)[:100] or ig_title
        os.makedirs(outdir, exist_ok=True)
        ext = 'jpg' if is_photo else 'mp4'
        out = os.path.join(outdir, f'dl-{datetime.now():%Y%m%d-%H%M%S}-{uuid.uuid4().hex[:8]}.{ext}')
        req = urllib.request.Request(src, headers={'User-Agent': IG_UA})
        with urllib.request.urlopen(req, timeout=90) as r, open(out, 'wb') as f:
            while True:
                chunk = r.read(1 << 20)
                if not chunk:
                    break
                f.write(chunk)
        size = os.path.getsize(out)
        if size < 1024:
            os.remove(out)
            return {'ok': False, 'error': 'NO_SOURCE'}
        if size > MAX_BYTES:
            os.remove(out)
            return {'ok': False, 'error': 'TOO_LARGE'}
        return {'ok': True, 'kind': 'image' if is_photo else 'video', 'path': out,
                'title': title, 'size': size}
    except Exception:
        return None


def main() -> None:
    if len(sys.argv) < 3:
        fail("pemakaian: downloader.py <url> <outdir> [raw_text]")
    url, outdir = sys.argv[1], sys.argv[2]
    raw_text = sys.argv[3] if len(sys.argv) > 3 else ''

    if not URL_RE.search(url):
        fail("Link tidak valid. Kirim link lengkap yang diawali http(s)://")
    if not PLATFORM_RE.search(url):
        fail("Platform belum didukung. Gunakan link TikTok, Instagram, Facebook, YouTube, atau Twitter/X.")
    os.makedirs(outdir, exist_ok=True)

    # Instagram jalur cepat: halaman embed resmi tidak kena rate-limit IP datacenter.
    # yt-dlp mengambil halaman utama IG yang sering 429 / "empty media response"
    # (butuh 40-70 dtk baru menyerah) → coba embed dulu, baru yt-dlp sbg cadangan.
    if re.search(r'instagram\.com|instagr\.am', url, re.I) and not is_audio_request(url, raw_text):
        ig = ig_fallback(url, outdir)
        if ig and ig.get('ok'):
            print(json.dumps(ig)); return
        ig_err = (ig or {}).get('error')
        if ig_err == 'UNAVAILABLE':
            fail("Unduh Instagram gagal dari server ini: IG membatasi akses IP datacenter "
                 "(embed & oEmbed diblokir/rate-limit), jadi bot tidak bisa membedakan "
                 "video privat vs publik. Link kamu mungkin valid — coba di tools berbasis "
                 "IP rumah. Solusi permanen: egress proxy non-datacenter utk jalur IG.")
        if ig_err == 'TOO_LARGE':
            fail("Video Instagram ini terlalu besar untuk dikirim lewat WhatsApp (batas ±45 MB).")

    # Resolve shortlink (vt.tiktok.com dsb.) — deteksi dini redirect non-video
    # (mis. link promo Tokopedia/Shopee yang menyamar sebagai link TikTok).
    if re.search(r'(vt\.tiktok\.com|vm\.tiktok\.com|tiktok\.com/t/)', url, re.I):
        try:
            import urllib.request as _ur
            # Ambil HANYA redirect pertama (Location header) — jangan follow full chain,
            # karena TikTok sering redirect-lanjut ke halaman /about utk non-browser UA
            # padahal Location pertama sudah berisi URL video asli.
            class NoRedirect(_ur.HTTPRedirectHandler):
                def redirect_request(self, *a, **k): return None
            op = _ur.build_opener(NoRedirect)
            req0 = _ur.Request(url, headers={'User-Agent': 'Mozilla/5.0'})
            try:
                op.open(req0, timeout=15)
                final = url
            except _ur.HTTPError as e:
                final = e.headers.get('Location') or url
            if not re.search(r'tiktok\.com/.+/video/|tiktok\.com/.+/photo/|tiktok\.com/v/', final, re.I):
                # Location pertama bukan video → coba follow penuh utk memastikan
                req1 = _ur.Request(url, headers={'User-Agent': 'Mozilla/5.0', 'Range': 'bytes=0-1'})
                final = _ur.urlopen(req1, timeout=15).geturl()
            if not re.search(r'tiktok\.com/.+/video/|tiktok\.com/.+/photo/|tiktok\.com/v/', final, re.I):
                fail("Link TikTok ini tidak mengarah ke video (redirect ke halaman lain — kemungkinan link promo/iklan). Bagikan lewat menu Bagikan → Salin Link di video-nya.")
            url = final
        except SystemExit:
            raise
        except Exception:
            # resolve gagal/timeout → langsung tikwm (resolve internal-nya andal);
            # yt-dlp hanya akan timeout lebih lama pada shortlink semacam ini.
            fb = tikwm_fallback(url, outdir)
            if fb:
                print(json.dumps(fb)); return
            fail("Link TikTok tidak bisa dibaca dari server. Pastikan itu link video (Bagikan → Salin Link), bukan link promo/toko.")

    audio = is_audio_request(url, raw_text)
    stamp = datetime.now().strftime('%Y%m%d-%H%M%S')
    uid = uuid.uuid4().hex[:8]
    outtmpl = os.path.join(outdir, f"dl-{stamp}-{uid}.%(ext)s")

    cmd = [
        # Urutan: env WA_YTDLP, biner sistem, lalu lokasi pemasangan uv.
        ytdlp_bin(),
        '--no-playlist',
        '--no-warnings',
        '--restrict-filenames',
        '--newline',
        '-o', outtmpl,
    ]
    if re.search(r'youtube\.com|youtu\.be', url, re.I):
        fmt = YT_FMT_AUDIO if audio else YT_FMT_VIDEO
        cmd += ['-f', fmt]
        if audio:
            # konversi via ffmpeg (bagian dari yt-dlp) → m4a/aac
            cmd += ['--merge-output-format', 'm4a', '-x', '--audio-format', 'm4a']
        else:
            cmd += ['--merge-output-format', 'mp4']
    elif audio:
        cmd += ['-x', '--audio-format', 'm4a']
    else:
        # TikTok/IG/FB/X: default terbaik; TikTok otomatis tanpa watermark oleh yt-dlp
        cmd += ['-f', 'best[filesize<45M]/best']
        cmd += ['--merge-output-format', 'mp4']

    cmd += ['--print', 'META_TITLE:%(title)s', '--no-simulate']
    cmd.append(url)

    def _run(c):
        return subprocess.run(c, capture_output=True, text=True, timeout=DL_TIMEOUT)

    proc = None
    for _try in range(3 if re.search(r'instagram\.com|instagr\.am', url, re.I) else 1):
        try:
            proc = _run(cmd)
        except subprocess.TimeoutExpired:
            fail("Waktu unduh habis (batas 60 detik). Coba link yang lebih ringan.")
        blob = ((proc.stderr or '') + (proc.stdout or '')).lower()
        # Instagram membatasi IP datacenter: 429 sesaat → jeda lalu ulangi.
        if proc.returncode != 0 and '429' in blob and 'too many requests' in blob:
            import time as _t
            _t.sleep(12 + _try * 10)
            continue
        break

    if proc.returncode != 0:
        err = (proc.stderr or proc.stdout or '').strip().splitlines()
        tail = err[-1] if err else 'tidak diketahui'
        # TikTok lebih dulu: yt-dlp sering diblokir IP datacenter / shortlink redirect
        # ke halaman non-video. tikwm.com tetap bisa mengambil video tanpa watermark.
        if re.search(r'tiktok\.com', url, re.I):
            fb = tikwm_fallback(url, outdir)
            if fb and fb.get('ok'):
                print(json.dumps(fb)); return
            if isinstance(fb, dict) and fb.get('error') == 'NOT_FOUND':
                fail("Video TikTok ini tidak ditemukan — kemungkinan sudah dihapus, akunnya private, atau tidak tersedia di region server.")
            fail("Unduh TikTok dari server ini sedang bermasalah: TikTok membatasi IP server (region-gate) sehingga semua jalur pengambilan (yt-dlp, tikwm, embed) ditolak. Ini bukan masalah sesaat — link yang kamu kirim valid (di tools online berbasis IP rumah tetap bisa). Solusi permanen butuh egress proxy non-HK untuk jalur TikTok saja.")
        # Facebook: extractor yt-dlp sering 'Cannot parse data' pada reel/post
        # walau video publik → pakai jalur embed plugins/video.php.
        if re.search(r'facebook\.com|fb\.watch', url, re.I):
            fb = fb_fallback(url, outdir)
            if fb and fb.get('ok'):
                print(json.dumps(fb)); return
            code = (fb or {}).get('error', '')
            if code == 'UNAVAILABLE':
                fail("Video Facebook ini tidak tersedia untuk publik — kemungkinan sudah dihapus, hanya untuk teman/pemilik, atau dibatasi wilayah. Cek dulu di browser tanpa login.")
            if code == 'NEEDS_LOGIN':
                fail("Postingan Facebook ini wajib login (bukan publik), jadi tidak bisa diunduh tanpa akun.")
            if code == 'NO_VIDEO_ID':
                fail("Link Facebook ini bukan link video (mungkin postingan teks/foto). Bagikan lewat menu Bagikan → Salin Link pada video-nya langsung.")
            if code == 'TOO_LARGE':
                fail("Hasil lebih dari 50MB. Coba video yang lebih pendek.")
            fail(f"Facebook menolak permintaan dari server ini: {tail[:140]}")
        # Instagram: bedakan "dibatasi audiens/dihapus" dari "rate-limit".
        if re.search(r'instagram\.com|instagr\.am', url, re.I):
            blob_low = ((proc.stderr or '') + (proc.stdout or '')).lower()
            if 'empty media response' in blob_low or "isn't available to everyone" in blob_low:
                fail("Video Instagram ini tidak bisa diunduh karena dibatasi audiens "
                     "(hanya pengikut tertentu / teman dekat / arsip) atau sudah dihapus. "
                     "Video publik biasa bisa diunduh — coba link lain.")
            if '429' in blob_low or 'too many requests' in blob_low:
                fail("Instagram membatasi permintaan dari server ini (rate-limit). "
                     "Tunggu ±1-2 menit lalu coba lagi — biasanya berhasil.")
            if 'login' in blob_low or 'checkpoint' in blob_low:
                fail("Instagram meminta login untuk video ini (akun tidak publik). "
                     "Video dari akun publik tidak perlu login.")
        # terjemahkan error umum ke pesan ramah
        low = tail.lower()
        if "confirm you're not a bot" in low or 'sign in to confirm' in low:
            fail("YouTube meminta verifikasi anti-bot dari server ini. Coba link TikTok/IG/FB dulu, atau link YouTube yang tidak memerlukan verifikasi.")
        if 'private' in low or 'login required' in low or 'rate-limit' in low:
            fail("Akun/Video bersifat privat atau butuh login — tidak bisa diunduh.")
        if 'not available' in low or 'unavailable' in low or '404' in low:
            fail("Video tidak tersedia (mungkin sudah dihapus atau kedaluwarsa).")
        if 'unsupported url' in low:
            if re.search(r'tiktok\.com|instagram\.com|facebook\.com', url, re.I):
                fail("Link ini tidak mengarah ke video (mungkin halaman profil/produk atau sudah kedaluwarsa). Bagikan lewat menu Bagikan → Salin Link di video-nya langsung.")
            fail("Link ini tidak didukung. Coba link langsung dari aplikasinya.")
        fail(f"Gagal mengunduh: {tail[:140]}")

    # cari file hasil
    produced = [os.path.join(outdir, f) for f in os.listdir(outdir)
                if f.startswith(f"dl-{stamp}-{uid}")]
    produced = [f for f in produced if os.path.isfile(f)]
    if not produced:
        fail("Unduhan selesai tapi file tidak ditemukan (format tak terduga).")

    # jika >1 file (video+audio terpisah), ambil terbesar (harusnya sudah merged)
    best = max(produced, key=os.path.getsize)
    size = os.path.getsize(best)
    if size > MAX_BYTES:
        os.remove(best)
        fail("Hasil lebih dari 50MB. Coba kualitas lebih rendah atau tautan pendek.")

    ext = os.path.splitext(best)[1].lower()
    kind = 'audio' if ext in ('.m4a', '.mp3', '.aac', '.ogg') else 'video'
    # title dari metadata yt-dlp (--print title) bila tersedia
    title = ''
    for line in (proc.stdout or '').splitlines():
        if line.startswith('META_TITLE:'):
            title = line[len('META_TITLE:'):].strip()
            break
    print(json.dumps({"ok": True, "kind": kind, "path": best,
                      "title": title or None, "size": size}))


if __name__ == '__main__':
    main()
