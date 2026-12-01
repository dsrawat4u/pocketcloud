# PocketCloud

Turn an old **iPhone, iPad, or Android tablet** sitting at home into a **$0-server-cost personal cloud** accessible from your laptop, main phone, or any web browser anywhere.

---

## How It Works (No Server Storage Cost)
- **GitHub + Netlify ($0)** host only the lightweight web app UI (`index.html` + static JS/CSS).
- **Your home device** stores your files locally in browser storage (**OPFS** primary, **IndexedDB** fallback).
- **WebRTC Peer-to-Peer** streams files directly between your laptop/main phone and your home device, verified with **SHA-256 checksums** and protected with **PBKDF2 + HMAC-SHA256 challenge-response auth**.

---

## Deploy to GitHub + Netlify (2 Minutes)
1. Push this repository to a GitHub repo:
   ```bash
   git init
   git add .
   git commit -m "Initial PocketCloud app"
   git remote add origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
2. Log into **Netlify** -> **Add new site** -> **Import an existing project** -> choose **GitHub** and select this repo.
3. Netlify reads `netlify.toml` automatically:
   - Build command: *(leave empty — zero-build static PWA)*
   - Publish directory: `.`
4. Click **Deploy site**. Your app will be live at `https://<your-site>.netlify.app`.

---

## Setup on Your Home Device (Old iPhone, iPad, or Android Tablet)
1. Open your Netlify URL on the home device:
   - **iPhone / iPad (Safari):** Tap **Share -> Add to Home Screen** (important: iOS protects storage better for Home Screen PWAs).
   - **Android (Chrome):** Tap **Menu -> Install App**.
2. Open the **Home Vault** tab, enter a **Vault Name** (e.g. `home-iphone`), a **Master Password**, and enable **Auto-start vault when page opens**.
3. Tap **Start Home Vault**.
4. Keep the device plugged in, set **Auto-Lock -> Never**, and tap **Dim Screen (Always-On)** to keep OLED/battery wear low.
   - *Battery tip:* If your device doesn't have an 80% charge limit setting, plug the charger into a smart plug on an on/off schedule so the battery doesn't sit at 100% continuously.

---

## Access From Any Device Anywhere
1. Open the same Netlify URL on your laptop, main phone, or tablet.
2. In **Remote Access**, enter the exact same **Vault Name** and **Master Password** and tap **Connect to Vault**.
3. Drag & drop or pick photos, videos, or any files to upload. Wait for **"Verified & saved"** before deleting originals from your main phone.

---

## Strict Firewalls / Cellular CGNAT (Optional TURN Fallback)
Most connections work directly peer-to-peer at **$0** using free STUN servers. If your mobile carrier or office Wi-Fi blocks direct P2P:
1. Tap **Network / TURN** in the top bar.
2. Enter free-tier TURN credentials (e.g. Cloudflare Realtime TURN gives 1 TB/month free).

---

## Run Tests Locally
```bash
npm test
```
