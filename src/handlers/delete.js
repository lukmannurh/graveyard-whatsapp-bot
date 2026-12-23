'use strict';
/**
 * Penanganan pesan ditarik (anti-delete). Modul ini mencatat status di SQLite,
 * memberi label [DITARIK] pada berkas Drive dan salinan lokal, lalu melapor ke
 * master lewat DM WhatsApp.
 *
 * Semua dependensi masuk lewat deps, termasuk getSock, karena socket bisa
 * belum siap saat modul dimuat.
 */
function createDeleteHandler(deps) {
  const {
    fs, path, logger,
    getMsg, markDeleted, wibNow,
    gdriveFileInfo, markRevoked, renameGDriveFile,
    VISION_MEDIA_DIR, MEDIA_TMP_DIR, HERMES_PY, GAPI_SCRIPT,
    isGroup, getGroupsData, groupsCache,
    MASTER_JID, isMaster, extractSenderNumber, resolveContactName,
    bridgeSentIds,
    getSock,
  } = deps;

  async function handleDelete(deletion) {
    // deletion can be { keys: [...] } or individual key objects
    const keys = deletion.keys || [deletion];
    for (const key of keys) {
      await handleDeleteByKey(key);
    }
  }

  const processedRevokes = new Set(); // dedupe: revoke bisa datang 2x (upsert + update stub)
  async function handleDeleteByKey(key) {
    const sock = getSock();
    const msgId = key?.id;
    if (!msgId) return;
    if (processedRevokes.has(msgId)) {
      logger.debug({ msgId }, 'Revoke duplikat diabaikan');
      return;
    }
    processedRevokes.add(msgId);
    if (processedRevokes.size > 1000) {
      const first = processedRevokes.values().next().value;
      processedRevokes.delete(first);
    }

    const existing = getMsg.get(msgId);
    if (!existing) {
      logger.debug({ msgId }, 'Delete event for unknown message');
      return;
    }

    // Race: pesan media bisa masih dalam proses unduh/upload saat revoke datang
    // (media butuh 2-10 dtk). Tunggu maks 15 dtk sampai gdrive_file_id terisi,
    // supaya notifikasi langsung membawa media, bukan "(kosong/tanpa teks)".
    let row = existing;
    if (!row.gdrive_file_id && /\[media:/.test(row.text || '')) {
      for (let i = 0; i < 10; i += 1) {
        await new Promise((r) => setTimeout(r, 1500));
        const again = getMsg.get(msgId);
        if (again?.gdrive_file_id) { row = again; break; }
      }
    }

    // Mark as deleted in DB
    try { markDeleted.run(wibNow(), msgId); } catch (err) { logger.warn({ msgId, err: err.message }, 'markDeleted failed'); }
    logger.info({ msgId, chat: row.chat_id }, 'Message marked as deleted');

    // Anti-delete: media yang sudah terunduh TIDAK dihapus. Beri label [DITARIK]
    // pada berkas Drive dan salinan lokal supaya tetap bisa diaudit.
    try {
      if (row.gdrive_file_id) {
        const info = await gdriveFileInfo(row.gdrive_file_id);
        const newName = markRevoked((info && info.name) || `media_${msgId}`);
        const ok = await renameGDriveFile(row.gdrive_file_id, newName);
        logger.info({ msgId, gdriveId: row.gdrive_file_id, newName, ok }, 'Revoked media retained with [DITARIK] label');
      }
      try {
        const hit = fs.readdirSync(VISION_MEDIA_DIR)
          .find((n) => n.includes(msgId) && !n.startsWith('[DITARIK]'));
        if (hit) {
          fs.renameSync(path.join(VISION_MEDIA_DIR, hit), path.join(VISION_MEDIA_DIR, markRevoked(hit)));
          logger.info({ msgId, local: hit }, 'Local media copy relabeled [DITARIK]');
        }
      } catch (_) { /* tidak ada salinan lokal */ }
    } catch (err) {
      logger.warn({ msgId, err: err.message }, 'Gagal memberi label [DITARIK]');
    }

    // Lookup nama grup dari cache (jika grup)
    let locationName = row.chat_id;
    if (isGroup(row.chat_id)) {
      const cached = groupsCache.data?.byId?.[row.chat_id];
      if (cached) {
        locationName = cached.name;
      } else if (sock) {
        // Cache kosong (baru restart/TTL habis) -> ambil langsung dari API
        try {
          const data = await getGroupsData(sock);
          locationName = data.byId?.[row.chat_id]?.name || row.chat_id;
        } catch (_) { /* biarkan jatuh ke ID awal */ }
      }
    } else if (row.chat_id === MASTER_JID || isMaster(extractSenderNumber(row.chat_id))) {
      locationName = 'DM Master';
    }

    const timeDeleted = wibNow();
    const timeSent = row.timestamp || '(tidak tercatat)';

    // Nama pengirim: push_name > kontak Baileys/DB > nomor ter-mask (bukan LID mentah)
    let senderDisplay = row.push_name || '';
    if (!senderDisplay) senderDisplay = resolveContactName(sock, row.sender_number);
    if (/^\+?\d+$/.test(senderDisplay)) {
      const digits = senderDisplay.replace(/^\+/, '');
      if (digits.length > 8) senderDisplay = `+${digits.slice(0, 4)}…${digits.slice(-4)}`;
    }

    // Build notification text sesuai spesifikasi
    let notifText = `PESAN DITARIK TERDETEKSI\n`;
    notifText += `• Grup: ${locationName}\n`;
    notifText += `• Pengirim: ${senderDisplay}\n`;
    notifText += `• Waktu Dikirim: ${timeSent} WIB\n`;
    notifText += `• Waktu Ditarik: ${timeDeleted} WIB\n`;

    // Determine content: text or media link
    const hasMedia = row.gdrive_file_id && row.gdrive_file_id !== 'null';
    const caption = (row.text || '').replace(/^\[media:[\w]+\]/, '').trim();
    if (hasMedia) {
      notifText += `• Isi Pesan: [MEDIA — file terlampir]${caption ? ` — ${caption}` : ''}\n`;
      notifText += `• Link GDrive: https://drive.google.com/file/d/${row.gdrive_file_id}/view`;
    } else {
      notifText += `• Isi Pesan: ${row.text && !/^\[media:/.test(row.text) ? row.text : '(kosong/tanpa teks)'}`;
    }

    // (Pengiriman ke Telegram sudah dimatikan atas permintaan master — hanya WA DM)

    // Send to master via WhatsApp DM
    if (sock) {
      try {
        await sock.sendMessage(MASTER_JID, { text: notifText });
        logger.info({ msgId }, 'Anti-delete notification sent to master WA');

        // If media exists, re-send the actual file from GDrive temp download
        if (hasMedia) {
          try {
            const tmpRecover = path.join(MEDIA_TMP_DIR, `recover-${msgId}.bin`);

            // Sumber utama: salinan lokal 24 jam (lebih andal daripada curl Drive,
            // yang sering balas HTML confirm alih-alih isi file).
            let recovered = false;
            try {
              const localHit = fs.readdirSync(VISION_MEDIA_DIR).find((n) => n.includes(msgId));
              if (localHit) {
                fs.copyFileSync(path.join(VISION_MEDIA_DIR, localHit), tmpRecover);
                recovered = true;
              }
            } catch (_) { /* tidak ada salinan lokal */ }
            // Fallback: unduh dari GDrive via google_api.py (tepat, bukan curl)
            if (!recovered) {
              const { execFileSync } = require('child_process');
              try {
                execFileSync(HERMES_PY, [GAPI_SCRIPT, 'drive', 'download', row.gdrive_file_id, '--output', tmpRecover], { timeout: 60000 });
                recovered = fs.existsSync(tmpRecover) && fs.statSync(tmpRecover).size > 0;
              } catch (e) { logger.warn({ err: e.message, msgId }, 'GDrive recovery download gagal'); }
            }

            if (recovered && fs.existsSync(tmpRecover) && fs.statSync(tmpRecover).size > 0) {
              const ext = (row.text || '').match(/\[media:(\w+)\]/)?.[1] || 'file';
              const mimeMap = { imageMessage: 'image/jpeg', videoMessage: 'video/mp4', audioMessage: 'audio/mpeg', documentMessage: 'application/octet-stream' };
              const mime = mimeMap[ext] || 'application/octet-stream';

              // Detect actual type from stored text tag
              let echoSent;
              if (ext === 'imageMessage') {
                echoSent = await sock.sendMessage(MASTER_JID, { image: fs.readFileSync(tmpRecover), caption: 'Media yang ditarik (dipulihkan dari GDrive)' });
              } else if (ext === 'videoMessage') {
                echoSent = await sock.sendMessage(MASTER_JID, { video: fs.readFileSync(tmpRecover), caption: 'Media yang ditarik (dipulihkan dari GDrive)' });
              } else if (ext === 'audioMessage') {
                echoSent = await sock.sendMessage(MASTER_JID, { audio: fs.readFileSync(tmpRecover), mimetype: 'audio/mpeg' });
              } else {
                echoSent = await sock.sendMessage(MASTER_JID, { document: fs.readFileSync(tmpRecover), mimetype: mime, fileName: `recovered-${msgId}` });
              }
              // Catat id kiriman sendiri: echo fromMe-nya tidak boleh diarsipkan ulang.
              if (echoSent?.key?.id) {
                bridgeSentIds.add(echoSent.key.id);
                if (bridgeSentIds.size > 500) bridgeSentIds.delete(bridgeSentIds.values().next().value);
              }
              logger.info({ msgId, gdriveId: row.gdrive_file_id }, 'Recovered media re-sent to master');
            }

            // Cleanup temp
            try { fs.unlinkSync(tmpRecover); } catch (_) {}
          } catch (mediaErr) {
            logger.warn({ err: mediaErr, msgId }, 'Failed to recover and re-send media');
          }
        }
      } catch (err) {
        logger.error({ err, msgId }, 'Failed to send anti-delete to master WA');
      }
    }
  }

  return { handleDelete, handleDeleteByKey, _processedRevokes: processedRevokes };
}

module.exports = { createDeleteHandler };
