#!/bin/bash
echo "======================================"
echo "  RecéOTP - Installer"
echo "======================================"

mkdir -p db public

cp .env.example .env

npm install

echo ""
echo "✅ Instalasi selesai!"
echo ""
echo "📋 Langkah selanjutnya:"
echo "1. Edit .env jika perlu ganti PORT"
echo "2. Jalankan: node index.js"
echo "3. Buka browser: http://localhost:3000"
echo "4. Daftar akun pertama → otomatis jadi OWNER"
echo "5. Masuk Admin Panel → isi API Key smscode.gg, Pakasir, dan Telegram Bot"
echo ""
echo "🤖 Webhook Pakasir:"
echo "   https://domain-kamu.com/api/webhook/pakasir"
echo ""
