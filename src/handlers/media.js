'use strict';
/**
 * Penanganan media masuk: unduh, dedupe, simpan salinan, unggah ke Drive,
 * antrekan bila gagal. Semua dependensi diberikan dari index.js supaya modul
 * ini tidak menyentuh state global.
 */
function createMediaHandler(deps) {
  const {
    fs, path, logger,
    insertMsg, storeTextMessage,
    getMediaDiskUsagePercent,
    gdriveRetryQueue, GDRIVE_RETRY_MAX, stashForRetry, saveGdriveQueue, processGdriveRetryQueue,
    isViewOnceMedia, stashViewOnceNode,
    downloadMediaWithRetry,
    mediaHashCache,
    extFromMime, mediaOwnerName, buildMediaName,
    MEDIA_TMP_DIR, VISION_MEDIA_DIR, VIEWONCE_DIR, MEDIA_CACHE_TTL,
    recentMediaCache, recentVideoCache,
    resolveMediaFolder, uploadToGDrive,
  } = deps;

  async function handleMedia(sock, msg, msgId, chatId, senderNumber, text, timestamp, mediaType) {
    try {
      // Disk guard: kalau disk >90% penuh dan masih ada antrean retry Drive,
      // tahan unduhan baru. Pengirim WAJIB diberi tahu — dulu media hilang
      // diam-diam dan pengguna tidak tahu apa pun.
      const tmpUsage = getMediaDiskUsagePercent();
      if (tmpUsage > 90 && gdriveRetryQueue.length > 0) {
        logger.warn({ tmpUsage, retryQueue: gdriveRetryQueue.length }, 'Disk >90% dengan antrean retry, unduhan ditahan');
        storeTextMessage(msgId, chatId, senderNumber, text || `[media:${mediaType}:skipped-disk-full]`, timestamp, msg.pushName);
        const dmJid = `${senderNumber}@s.whatsapp.net`;
        try {
          await sock.sendMessage(dmJid, { text: 'Penyimpanan server sedang penuh. Media ini belum disimpan. Coba kirim ulang nanti.' }, { quoted: msg });
        } catch (_) {}
        return;
      }

      // Simpan node mentah LEBIH DULU bila ini view-once. Tanpa langkah ini,
      // kegagalan unduh atau restart proses membuat media hilang permanen:
      // URL view-once berumur pendek dan payload tidak disimpan di mana pun.
      const _isVOearly = !!(msg._isViewOnce || isViewOnceMedia(msg.message?.[mediaType]));
      if (_isVOearly) stashViewOnceNode(msg, msgId, mediaType);

      // Download media (retry: URL view-once berumur pendek)
      const buffer = await downloadMediaWithRetry(sock, msg, 3);

      // Dedupe berdasarkan isi: media yang sama bisa datang lagi lewat kutipan
      // (pesan teks yang mengutip foto sekali lihat) atau lewat echo balasan bot.
      const contentHash = require('crypto').createHash('sha256').update(buffer).digest('hex');
      const prior = mediaHashCache.get(contentHash);
      if (prior && Date.now() - prior.ts < 6 * 60 * 60 * 1000) {
        logger.info({ msgId, duplicateOf: prior.fileName, gdriveId: prior.gdriveId }, 'Media identik sudah terarsip — duplikat dilewati');
        insertMsg.run({
          message_id: msgId,
          chat_id: chatId,
          sender_number: senderNumber,
          text: text || `[media:${mediaType}]`,
          gdrive_file_id: prior.gdriveId,
          is_deleted: 0,
          timestamp: timestamp,
          push_name: msg.pushName || '',
        });
        return;
      }

      // Determine filename — format seragam:
      //   <Nama_Grup_atau_Pengirim>_<YYYY-MM-DD_HH-mm-ss>_<ID_Media>.<ext>
      // Nama asli WhatsApp tidak dipakai langsung (bisa mengandung path traversal);
      // semua bagian disanitasi di media-naming.js.
      const mediaMsg = msg.message[mediaType] || {};
      // Flag view-once bisa datang dari wrapper ATAU dari node media (Baileys 7).
      const isVO = !!(msg._isViewOnce || isViewOnceMedia(mediaMsg));
      let ext = extFromMime(mediaMsg.mimetype, 'bin');
      const nameExt = String(mediaMsg.fileName || '').split('.').pop().toLowerCase();
      if (/^[a-z0-9]{2,5}$/.test(nameExt)) ext = nameExt;
      const owner = await mediaOwnerName(sock, chatId, senderNumber, msg.pushName);
      const fileName = buildMediaName({
        who: owner,
        timestamp,
        id: msgId,
        ext,
        tag: isVO ? 'view-once' : '',
      });
      const localPath = path.join(MEDIA_TMP_DIR, fileName);
      if (isVO) logger.info({ msgId }, 'Menyimpan media view-once dengan tag [VIEW-ONCE]');

      // Write to temp
      fs.writeFileSync(localPath, buffer);
      logger.info({ fileName, size: buffer.length }, 'Media downloaded to temp');

      // Simpan salinan persisten SEMUA media (vision gambar/video + re-analisa)
      // Tidak ada lagi purge langsung: file bertahan maks 24 jam, lalu job retention
      // menghapusnya. Salinan permanen sudah aman di Google Drive.
      const persistPath = path.join(VISION_MEDIA_DIR, fileName);
      let persistOk = false;
      try {
        fs.copyFileSync(localPath, persistPath);
        persistOk = true;
      } catch (copyErr) {
        logger.warn({ err: copyErr }, 'Failed to persist media copy');
      }
      const cachePath = persistOk ? persistPath : localPath;
      if (mediaType === 'imageMessage') {
        recentMediaCache.set(chatId, { path: cachePath, timestamp: Date.now() });
        logger.info({ cachePath }, 'Image cached for vision');
      } else if (mediaType === 'videoMessage') {
        recentVideoCache.set(chatId, { path: cachePath, timestamp: Date.now() });
        logger.info({ cachePath }, 'Video cached for analysis');
      }

      // Upload to Google Drive — masuk ke Media/<hari>/<Grup|Pribadi - nama>/
      const mediaFolderId = await resolveMediaFolder(chatId, owner);
      const gdriveId = await uploadToGDrive(localPath, fileName, mediaFolderId);

      if (gdriveId) {
        logger.info({ gdriveId, fileName }, 'Uploaded to GDrive');
        // Media sudah aman di Drive: berkas simpanan view-once tidak diperlukan lagi.
        if (_isVOearly) {
          try {
            const stashPath = path.join(VIEWONCE_DIR, `${msgId}.json`);
            if (fs.existsSync(stashPath)) fs.unlinkSync(stashPath);
          } catch (_) { /* biarkan, akan dibersihkan oleh batas umur */ }
        }
        mediaHashCache.set(contentHash, { gdriveId, fileName, ts: Date.now() });
        if (mediaHashCache.size > 500) {
          const oldest = mediaHashCache.keys().next().value;
          mediaHashCache.delete(oldest);
        }
        // Store with gdrive_file_id
        insertMsg.run({
          message_id: msgId,
          chat_id: chatId,
          sender_number: senderNumber,
          text: text || `[media:${mediaType}]`,
          gdrive_file_id: gdriveId,
          is_deleted: 0,
          timestamp: timestamp,
          push_name: msg.pushName || '',
        });
      } else {
        logger.warn({ fileName }, 'GDrive upload returned no ID, queuing for retry');
        // Enqueue for retry instead of silently losing the upload
        if (gdriveRetryQueue.length < GDRIVE_RETRY_MAX) {
          gdriveRetryQueue.push({
            filePath: localPath, fileName, msgId, chatId,
            storedPath: stashForRetry(localPath, msgId),
            senderNumber, text: text || `[media:${mediaType}]`, timestamp,
            pushName: msg.pushName || '', attempts: 0, folderId: mediaFolderId,
          });
          logger.info({ msgId, queueSize: gdriveRetryQueue.length }, 'Added to GDrive retry queue');
          saveGdriveQueue();
        } else {
          logger.warn({ msgId }, 'GDrive retry queue full, storing without upload');
        }
        insertMsg.run({
          message_id: msgId,
          chat_id: chatId,
          sender_number: senderNumber,
          text: text || `[media:${mediaType}]`,
          gdrive_file_id: null,
          is_deleted: 0,
          timestamp: timestamp,
          push_name: msg.pushName || '',
        });
      }

      // Process retry queue after each media handling attempt
      await processGdriveRetryQueue();

      // Semua media dipertahankan sampai masa retensi (24 jam), lalu job cleanup menghapus
      setTimeout(() => {
        try { fs.unlinkSync(localPath); } catch (_) {}
        if (persistOk) { try { fs.unlinkSync(persistPath); } catch (_) {} }
        const imgEntry = recentMediaCache.get(chatId);
        if (imgEntry && (imgEntry.path === localPath || imgEntry.path === persistPath)) recentMediaCache.delete(chatId);
        const vidEntry = recentVideoCache.get(chatId);
        if (vidEntry && (vidEntry.path === localPath || vidEntry.path === persistPath)) recentVideoCache.delete(chatId);
      }, MEDIA_CACHE_TTL);
      logger.debug({ localPath, persistPath }, 'Media kept for retention window');
    } catch (err) {
      logger.error({ err, msgId, viewOnce: !!msg._isViewOnce, mediaType }, 'Media handling failed');
      // Masih simpan metadata tanpa media; bedakan penanda untuk view-once.
      const marker = msg._isViewOnce ? '[VIEW-ONCE:gagal-unduh]' : '[media:error]';
      storeTextMessage(msgId, chatId, senderNumber, text || marker, timestamp, msg.pushName);
    }
  }

  return handleMedia;
}

module.exports = { createMediaHandler };
