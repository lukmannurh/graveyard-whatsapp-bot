<div align="center">

<h1>Graveyard BOT</h1>

<p><strong>A single-number WhatsApp bot: media downloads, stickers, video splitting, football answers, and AI replies.</strong></p>

<p>Node.js 22, Baileys, SQLite. One process, one socket, one database. Runs on a VPS under pm2 or systemd, or in a Docker container.</p>

<p>
  <a href="https://github.com/lukmannurh/graveyard-whatsapp-bot/releases/latest"><img src="https://img.shields.io/github/v/release/lukmannurh/graveyard-whatsapp-bot?style=flat-square" alt="Latest release"></a>
  <a href="https://github.com/lukmannurh/graveyard-whatsapp-bot/actions/workflows/check.yml"><img src="https://img.shields.io/github/actions/workflow/status/lukmannurh/graveyard-whatsapp-bot/check.yml?style=flat-square" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/lukmannurh/graveyard-whatsapp-bot?style=flat-square" alt="License: ISC"></a>
  <img src="https://img.shields.io/badge/node-20%20%7C%2022-333?style=flat-square" alt="Node 20 or 22">
</p>

<p>
  <a href="#commands">Commands</a> ·
  <a href="#stickers">Stickers</a> ·
  <a href="#install">Install</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#tests">Tests</a> ·
  <a href="docs/ARCHITECTURE.md">Architecture</a>
</p>

</div>

## What this is

Graveyard BOT serves one WhatsApp account. It answers questions through Hermes Agent, keeps conversation memory in SQLite, turns photos and videos into stickers, downloads media from five platforms, splits videos into story-sized parts, and answers football questions from live data instead of from a language model.

It is not a hosted service, not a multi-tenant bot, and not a library. One number, one operator, one machine.

The 2025 bot is kept as the tag `arsip-bot-2025`. It is not a branch, and it is not maintained.

## Why this bot

- **One process, one socket, one database.** No broker, no second writer, no Redis. Restart is one command.
- **Measured, not claimed.** Sticker encoding, SQLite reads, and photo conversion have numbers in [Performance](#performance), produced on this machine.
- **Local models are optional.** Answers can come from a local router or a remote provider that speaks the OpenAI protocol.
- **Boring failure handling.** Unhandled rejections are logged and survive, the process is capped at 400 MB by `ecosystem.config.js`, and the media directory is re-created every hour.
- **25 test files run in CI** on every push.

## What it does not do

- Multi-tenant hosting, account pools, or number rotation.
- Automatic captcha solving.
- Sending messages on your behalf outside the numbers it already serves.
- Support for WhatsApp Web sessions other than the one it owns.

## Table of contents

- [Why this bot](#why-this-bot)
- [What it does not do](#what-it-does-not-do)
- [Design constraints](#design-constraints)
- [Features](#features)
- [Commands](#commands)
- [Stickers](#stickers)
- [Where it runs](#where-it-runs)
- [Install](#install)
- [First run](#first-run)
- [Configuration](#configuration)
- [Data layout](#data-layout)
- [Tests](#tests)
- [Performance](#performance)
- [Security](#security)
- [Project layout](#project-layout)
- [Versioning](#versioning)
- [License](#license)

## Design constraints

Three facts shape every decision in this codebase.

- **One WhatsApp number allows one socket.** A second process using the same `auth-state/` disconnects the first. There is no horizontal scaling, by construction.
- **SQLite is written by one process.** A second writer locks the file. All state lives behind one connection.
- **Load is one message every few seconds.** Microservices would add network failure points for no capacity gain. The bot stays a modular monolith.

## Features

**Answers**

- AI replies through Hermes Agent, with a fallback path to any router that speaks the OpenAI protocol.
- Conversation memory per chat, read back from SQLite, bounded by a token budget per session.
- Images read through vision, including a contact sheet built from video frames.
- Documents read from PDF, DOCX, and TXT.
- Long answers split at line boundaries, so links stay intact.
- Identical questions in a row are deduplicated for 60 seconds.
- Four answers run concurrently; the rest wait in a queue.
- Dead links are rejected before the model sees them: HTTP 404, 410, and DNS failure.

**Football**

- Fixtures, scores, standings, and schedules come from a public provider and are formatted in WIB.
- Football questions are answered deterministically before the AI path. The model is never asked to invent a score.
- A kick-off countdown inside a sent message updates itself through message edits during the six hours before kick-off.

**Media**

- Downloads from TikTok, Instagram, Facebook, YouTube, and X. The result arrives as a DM to the sender.
- Video splitting into 90-second parts, or any length given on the command line.
- Media cache, downloaded-file verification, and stable file naming.

**Stickers**

- Photos and videos become WhatsApp stickers carrying pack metadata.
- Video stickers are cut to ten seconds, then compressed until they fit the size limit.
- Audio travels with the sticker: from the video, or from a quoted voice note.
- Canvas follows the source shape: 1:1, 3:4, or 4:3.

**Groups**

- Daily group naming on a schedule, with catch-up after a restart.
- Group summaries and exports from DM, built from stored messages rather than from the model.
- Deleted messages stay queryable.
- Group awareness: the bot knows which group a message came from, and who wrote it.

**Operations**

- View-once media recovery when WhatsApp resends it.
- Google Drive archive, one folder per chat, with a retry queue for failed uploads.
- Optional Telegram notification for operational events.
- JSON metrics with a periodic reporter.
- Retention job: temporary media older than 24 hours and messages older than 90 days are removed.
- `node index.js --self-test` checks paths, database, and modules without touching WhatsApp.

## Commands

Public commands work in any chat where the bot is present.

| Command | Scope | Effect |
| --- | --- | --- |
| `.menu` `.help` | Public | Command list. |
| `.dl <link>` | Public | Download from TikTok, Instagram, Facebook, YouTube, or X. Result goes to DM. |
| `.split [seconds] [link]` | Public | Split a replied video, or a link, into parts. Default 90 seconds. Result goes to DM. |
| `.s` | Public | Sticker from a replied photo or video. Aliases: `.sticker`, `.stiker`, `.ss`, `.sound`, `.stikerudio`. Flags: `-pad`, `-noaudio`, `-1versi`. |
| `.status` `.health` | Master | Process, disk, and session figures taken from the machine. |
| `rangkum grup <name>` | Master, DM | Summary of a group, built from stored messages. |
| `export grup <name>` | Master, DM | Member list and transcript for a group. |
| `keluar grup <name>` | Master, DM | Leave a group by name. |

Outside those commands, the bot answers in DM, and in groups only where the group is configured for it.

## Stickers

A sticker request produces one sticker or two, depending on the shape of the source.

- **Source close to 1:1, 4:3, or 3:4** (within 15 percent): one sticker. The canvas matches the source, so nothing is cropped.
- **Source far from those shapes**, such as 9:16 or 21:9: two stickers. The first keeps the whole frame on a canvas that matches the source. The second fills a 3:4 or 4:3 canvas and crops up to 25 percent. A short text reply, attached to the second sticker, marks it as the cropped version.
- **Square source**: one sticker, no crop.

Other rules:

- Video length is capped at ten seconds, then compressed until it fits the WhatsApp limit.
- Sound travels with the sticker: from the video, or from a voice note quoted in the same request. `-noaudio` removes it.
- `-pad` keeps the full frame with a border instead of filling the canvas.
- `-1versi` forces a single sticker, even when the source shape would produce two.
- Pack metadata is written into the WebP EXIF: pack name `Graveyard BOT`, empty publisher, pack id `graveyard-whatsapp-bot`.
- A source that is already a sticker is passed through unchanged.

## Where it runs

**1. Linux VPS with Node directly.** The reference setup: Ubuntu 24.04, 2 vCPU, pm2 for supervision. The bot returns after a reboot without manual steps.

**2. Docker on Linux x86_64.** Two targets: `runtime` at 547 MB with ffmpeg and yt-dlp, `runtime-slim` at 318 MB without them. Verified inside a container: build, `--self-test`, pure tests, ffmpeg encode, pairing from an empty volume, clean SIGTERM, healthcheck, compose, watchdog recovery, and a real WhatsApp session.

**3. macOS and Windows through Docker Desktop.** The container stays Linux; only networking differs. Use `docker-compose.desktop.yml`. Steps: [docs/DOCKER-DESKTOP.md](docs/DOCKER-DESKTOP.md).

**4. Linux laptop or WSL without Docker.** Works for trying the bot. Not for production: a sleeping machine ends the WhatsApp session.

**5. Native Windows without WSL.** Not supported. The code calls Unix tools and Linux binaries.

**6. ARM64.** The image builds on a real ARM64 host. Emulated builds on x86_64 CI were removed: `npm ci` under qemu dies with SIGILL, without any code change.

Hermes Agent is optional. Without it, `.menu`, `.help`, `.dl`, `.split`, and stickers keep working. What stops: AI answers, link summaries, and web search.

## Install

**Linux without Docker**

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
bash scripts/install.sh      # checks tools, runs npm ci, runs self-test
cp .env.example .env         # fill in ROUTER_API_KEY
node index.js                # or: pm2 start index.js --name wa-bridge
```

`install.sh` verifies two things before installing dependencies, and prints the fix command when something is missing: Node 20 or newer, and build tools (`make`, `g++`, `python3`) for the native modules.

**Docker**

```bash
git clone https://github.com/lukmannurh/graveyard-whatsapp-bot.git
cd graveyard-whatsapp-bot
cp .env.example .env         # fill in ROUTER_API_KEY, WA_UID, WA_GID
docker compose up -d --build
docker compose logs -f bot | grep -A4 "PAIRING CODE"
```

Guides: [docs/DOCKER.md](docs/DOCKER.md) and [docs/DOCKER-DESKTOP.md](docs/DOCKER-DESKTOP.md).

**Python tools.** Use a separate environment, not the system Python:

```bash
python3 -m venv ~/web-tools-venv
~/web-tools-venv/bin/python3 -m pip install yt-dlp ddgs
```

**Requirements:** Node 22 (Baileys needs a modern Node; the installer accepts 20), an active WhatsApp account for the bot number, `ffmpeg` and `ffprobe` for video, Python 3.12 with `yt-dlp` and `ddgs`, and `pdftotext` from `poppler-utils` for PDFs.

**Process supervision:** `pm2 start ecosystem.config.js && pm2 save && pm2 startup`. The config sets a 400 MB memory ceiling and a restart delay. Without a config file, use `pm2 start index.js --name wa-bridge`.

## First run

At startup the bot prints an eight-letter pairing code, not a QR code. Enter it in WhatsApp, under Linked devices, Link with phone number. The code is valid for about 60 seconds; when it expires, a new one appears in the log. The session is stored in `auth-state/` and is not requested again unless WhatsApp revokes it.

## Configuration

All paths are computed in `src/paths.js`. No owner path is hard-coded. Defaults:

| Variable | Default |
| --- | --- |
| `WA_AUTH_DIR` | `<repo>/auth-state` |
| `WA_DATA_DIR` | `~/wa-data` |
| `WA_DB_PATH` | `<WA_DATA_DIR>/messages.db` |
| `WA_MEDIA_TMP` | `/tmp/wa-media` |
| `WA_VISION_DIR` | `<WA_DATA_DIR>/media` |
| `WA_SCRATCH_DIR` | `<WA_DATA_DIR>/tmp_media` |
| `HERMES_HOME` | `~/.hermes` |

Other settings: `WA_HOME` (rejects `/`), `WA_VIEWONCE_DIR`, `WA_CMD_DIR`, `WA_YTDLP`, `WA_HERMES_BIN`, `WA_GAPI_SCRIPT`, `WA_MEDIA_FOLDER_HELPER`, `WA_GDRIVE_STORE`, `WA_GDRIVE_QUEUE`, `WA_PY_WEB_TOOLS`, `WA_PY_GOOGLE`, `FFMPEG_BIN`, `FFPROBE_BIN`.

Secrets and flags live in `.env`: `ROUTER_API_KEY`, `ROUTER_MODEL`, `WA_HERMES_MODEL`, `LUKE_WORKER1_TOKEN`, `LUKE_WORKER3_TOKEN`, `STICKER_TMP_DIR`, `STICKER_VERSION`, `ARCHIVE_STICKER`, `WA_PAIRING_DISABLED`, `LOG_LEVEL`, `WA_UID`, `WA_GID`.

The router defaults to `ROUTER_ENDPOINT=http://127.0.0.1:20128/v1/chat/completions`. Any endpoint that speaks the OpenAI chat protocol works.

At startup `paths.assertReady()` checks the database directory and the Python environment. When a required piece is missing, the process stops with a clear message. Optional features whose tools are absent are logged once, and the bot keeps running.

## Data layout

```
~/wa-data/messages.db     message history, search index, memory
~/wa-data/media/          sticker and image archive
~/wa-data/backups/        database snapshots
<repo>/auth-state/        WhatsApp session; the key to the number
```

## Tests

```bash
npm test                       # full suite
npm run test:murni             # without ffmpeg, sharp, python
node tests/run.js crop         # files whose name contains "crop"
node index.js --self-test      # paths, database, modules; safe to repeat
npm run lint                   # ESLint 9, fetched by npx; no dev install needed
```

Current result on this machine: 25 files, all passing. The pure subset runs without ffmpeg and without network. Tests that call ffmpeg or the network fail on a machine without those tools; that is an environment fault, not a code defect.

CI runs on every push to `main` through [`.github/workflows/check.yml`](.github/workflows/check.yml), in three jobs: syntax, lint, and pure tests; media tests with ffmpeg; and the x86_64 Docker image with a self-test and pure tests inside the container. Two checks are required by branch protection: `sintaks, lint, uji murni` and `uji media (ffmpeg)`.

Each test file has a 300-second limit. Raise it with `WA_TEST_TIMEOUT_MS` on a slower machine. `test-duration.cjs` alone takes about 115 seconds on 2 vCPU because it encodes six videos.

## Performance

Measured on the reference VPS: Intel-class 2 vCPU, 4 GB RAM, Node 22.

| Path | Figure | How it was measured |
| --- | --- | --- |
| Reply handling, end to end | 1 to 3 ms at p50 | `rss_mb` and `lag_ms` lines in the log, per minute |
| Event loop lag | 10 ms at p50, 11 ms at p95, 75 ms at worst | Same log line |
| Photo to sticker | 41 ms median, 63 ms worst, over 10 photos | `imageToSticker` in a loop, idle machine |
| 10-second 720p video to sticker | about 5 s | `videoToSticker`, worst-case test pattern |
| Short easy video to sticker | about 9 s at 15 fps, quality 70 | `videoToSticker`, smooth gradient clip |
| Message read from SQLite | 0.057 ms per query | 2,000 reads of the last 30 messages |
| Resident memory, idle | 130 to 140 MB | pm2 monitor and the per-minute log line |

The video path was 29 to 33 seconds before two samples estimated the size of the full clip. The estimate costs two 2-second encodes and replaces a ladder of full-length re-encodes. Sources only fall back to the old ladder when the estimate is wrong.

The bot reports these figures itself. `WA_METRICS=off` removes the timer, `WA_METRICS_WINDOW` changes the sample window. Nothing runs when no message arrives.

## Security

`auth-state/` is the key to this number. Anyone holding it can open the session without a pairing code. `.env` holds tokens. Neither may enter the repository, be pasted into a chat, or be copied to a machine you do not control.

One number means one socket. Two processes with the same `auth-state/` disconnect each other in a loop.

Report a problem privately: [SECURITY.md](SECURITY.md).

## Project layout

```
index.js                 entry point; pm2 and systemd point here
ecosystem.config.js      pm2 settings, including the memory ceiling
src/config.js            environment values
src/paths.js             the only place paths are decided
src/logger.js            pino
src/db.js                schema and prepared statements
src/prescan.js           local intent checks before the AI call
src/reply.js             reply splitting, language, Hermes output extraction
src/menu.js              menu text
src/sticker*.js          sticker pipeline, EXIF, sound
src/sports-utils.js      football data and formatting
src/countdown-ticker.js  kick-off countdown through message edits
src/group-rename.js      daily group naming
src/handlers/            media.js, delete.js
src/python/              downloader.py, doc-text.py, web_tools.py
scripts/                 install, Baileys patch scripts, Docker watchdog, Drive helper
tests/                   run.js and test-*.cjs
docs/                    ARCHITECTURE.md, DOCKER.md, DOCKER-DESKTOP.md
```

Short rule: `index.js` stays at the root because pm2 and the systemd unit point there. Feature modules live in `src/`, Python helpers in `src/python/`, and tests never ship to production.

Message flow and the rules between layers: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Versioning

Changes are recorded in [CHANGELOG.md](CHANGELOG.md), in the Keep a Changelog format, with Semantic Versioning. Releases are tagged on `main`.

## License

ISC. See [LICENSE](LICENSE).
