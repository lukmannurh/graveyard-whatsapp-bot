#!/usr/bin/env bash
# Tiruan jalur Docker Desktop di Linux: jaringan bridge, tanpa host network,
# router di alamat jaringan, bukan loopback. Bukan pengganti uji di macOS atau
# Windows, tetapi menguji bagian yang sama: container tidak memakai jaringan host.
set -uo pipefail

IMG="${IMG:-graveyard-whatsapp-bot:1.2}"

# Tanpa sudo bila pengguna sudah ada di grup docker, dengan sudo bila belum.
if docker info >/dev/null 2>&1; then DOCKER="docker"
elif sudo -n docker info >/dev/null 2>&1; then DOCKER="sudo docker"
else echo "GAGAL: docker tidak bisa dipakai, dengan atau tanpa sudo"; exit 2; fi
NET="uji-desktop-$$"
ROUTER="uji-router-$$"
GAGAL=0

bersih() {
  $DOCKER stop "$ROUTER" >/dev/null 2>&1
  $DOCKER network rm "$NET" >/dev/null 2>&1
}
trap bersih EXIT

$DOCKER network create "$NET" >/dev/null || { echo "GAGAL: tidak bisa membuat jaringan"; exit 2; }

# Router tiruan: menjawab satu balasan gaya OpenAI.
$DOCKER run -d --rm --network "$NET" --name "$ROUTER" "$IMG" node -e '
const http = require("node:http");
http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const body = JSON.stringify({ id: "uji", object: "chat.completion", model: "uji",
      choices: [{ index: 0, message: { role: "assistant", content: "balasan uji" }, finish_reason: "stop" }] });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  });
}).listen(8080, "0.0.0.0");
' >/dev/null || { echo "GAGAL: router tiruan tidak jalan"; exit 2; }

sleep 2

echo "1) panggilan model lewat jaringan bridge"
$DOCKER run --rm --network "$NET" -e ROUTER_ENDPOINT="http://$ROUTER:8080/v1/chat/completions" "$IMG" node -e '
const url = process.env.ROUTER_ENDPOINT;
try {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "uji", messages: [{ role: "user", content: "halo" }] }),
    signal: AbortSignal.timeout(8000) });
  const j = await r.json();
  const isi = j?.choices?.[0]?.message?.content;
  console.log(isi === "balasan uji" ? "   LULUS http=" + r.status : "   GAGAL isi balasan tidak sesuai: " + JSON.stringify(j).slice(0, 120));
  process.exit(isi === "balasan uji" ? 0 : 1);
} catch (e) { console.log("   GAGAL " + e.message); process.exit(1); }
' || GAGAL=1

echo "2) self-test di jaringan bridge"
$DOCKER run --rm --network "$NET" "$IMG" node index.js --self-test | tee /tmp/uji-desktop-selftest.json | grep -q '"ok":true' \
  && echo "   LULUS ok:true" || { echo "   GAGAL self-test"; GAGAL=1; }

echo "3) perilaku bila router di loopback mesin induk"
$DOCKER run --rm --network "$NET" --add-host host.docker.internal:host-gateway "$IMG" node -e '
try {
  await fetch("http://host.docker.internal:20128/v1/models", { signal: AbortSignal.timeout(4000) });
  console.log("   terjangkau");
} catch { console.log("   tidak terjangkau, seperti dugaan"); }
'

echo
if [ "$GAGAL" -eq 0 ]; then
  echo "HASIL: jalur bridge LULUS. Jalur host-network tidak diuji di sini."
else
  echo "HASIL: ada yang gagal. Lihat baris di atas."
fi
exit "$GAGAL"
