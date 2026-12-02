# PocketCloud

Turn an old **iPhone, iPad, or Android tablet** sitting at home into a **$0-server-cost personal cloud** accessible from any laptop, phone, or web browser anywhere.

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/dsrawat4u/pocketcloud)

*(Clicking **Deploy to Netlify** clones this template into **your own** GitHub and Netlify accounts — nothing is shared with anyone else's deployment or storage.)*

---

## Architecture ($0 Server Storage Cost)

```text
[ Your Laptop / Main Phone ]
        │  1. Loads static PWA UI from your Netlify site
        │  2. Derives Peer ID + HMAC key locally (PBKDF2)
        ▼
  Encrypted WebRTC P2P DataChannel (64 KB chunks + SHA-256 verification)
        │  (Direct peer-to-peer; files never touch GitHub or Netlify)
        ▼
[ Your Old iPhone / iPad / Android Tablet at Home ]
        └─ Stores files locally in OPFS (primary) or IndexedDB (fallback)
```

* **Zero shared backend:** Each person deploys their own static copy + built-in encrypted relay function on Netlify (Free plan) and runs **Home Vault** on their own home device.
* **Works across SIM <-> Wi-Fi automatically:** Tries direct WebRTC P2P first ($0 Netlify bandwidth); if cellular CGNAT or a firewall blocks P2P, automatically falls back to **AES-256-GCM encrypted chunks** via `/.netlify/functions/relay` (using built-in Netlify Blobs, zero extra signups).
* **Any file type & folder linking:** Photos, videos, PDFs, archives, documents — share selected gallery photos/files on iOS, or grant live folder access on Mac/Windows/Android Chrome (`Allow Folder Access`), plus `.zip` backup export.
* **ScreenTime (Live Remote Guidance):** Tap **Share ScreenTime** on an iOS 18+ Safari or Desktop Home Vault so a helper connected in **Remote Access** can view the screen live to guide parents/family *(note: Android Chrome blocks `getDisplayMedia`, and iOS Safari stops web screen capture if Safari is minimized — cross-app iPhone capture requires a native ReplayKit app)*.
* **Security:** PBKDF2 (100,000 iterations, SHA-256) derives an unguessable signaling Peer ID, an HMAC-SHA256 challenge-response key, and an AES-256-GCM relay encryption key from your `Vault Name + Master Password`. Your password is never transmitted to servers.

---

## Option 1: One-Click Deploy Your Own Copy (Recommended)

1. Click the **Deploy to Netlify** button at the top of this README (or open `https://app.netlify.com/start/deploy?repository=https://github.com/dsrawat4u/pocketcloud`).
2. Sign in to GitHub & Netlify and let Netlify clone the repo into your own GitHub account.
3. Netlify reads `netlify.toml` automatically:
   * **Build command:** *(empty — zero-build static PWA)*
   * **Publish directory:** `.`
4. Open your new `https://<your-site>.netlify.app` URL. Keep that URL personal so only you use your Netlify bandwidth quota.

---

## Option 2: Manual GitHub + Netlify Setup

1. Fork or clone this repo to your own GitHub account:
   ```bash
   git clone https://github.com/dsrawat4u/pocketcloud.git
   cd pocketcloud
   ```
2. Push to your own GitHub repository:
   ```bash
   git remote set-url origin https://github.com/<your-username>/<your-repo>.git
   git push -u origin main
   ```
3. In [app.netlify.com](https://app.netlify.com): **Add new site -> Import an existing project -> GitHub**, select your repo, leave **Build command** blank, set **Publish directory** to `.`, and deploy.

---

## Run Locally for Development

No `npm install` or build step is required (zero runtime npm dependencies):

```bash
python3 -m http.server 8080
# Open http://localhost:8080
```

*(Note: Web Crypto APIs and Service Workers require `https://` or `http://localhost`.)*

Run automated unit & protocol tests (requires Node.js 20+):

```bash
npm test
```

---

## Setting Up Your Home Device (Old iPhone, iPad, or Android Tablet)

1. Open your deployed `https://<your-site>.netlify.app` URL on the home device:
   * **iPhone / iPad (Safari):** Tap **Share -> Add to Home Screen** (installing as a Home Screen PWA helps iOS preserve local browser storage).
   * **Android (Chrome):** Tap **Menu -> Install App**.
2. Open the installed app and switch to the **Home Vault** tab.
3. Enter:
   * **Vault Name:** e.g. `home-iphone` (if you run two devices, name the second `home-tablet`).
   * **Master Password:** choose a strong password.
   * Check **Auto-start vault when page opens**.
4. Tap **Start Home Vault**.
5. Keep the home device online:
   * Set device **Auto-Lock -> Never**.
   * Plug in power (ideally enable an 80% battery protection setting or use a timer smart plug so the battery isn't held at 100% 24/7).
   * Tap **Dim Screen (Always-On)** to activate the pure-black OLED Wake-Lock overlay.

---

## Accessing From Any Device Anywhere

1. Open your same `https://<your-site>.netlify.app` URL on your laptop, main phone, or another browser.
2. Stay on **Remote Access**, enter the exact same **Vault Name** and **Master Password**, and tap **Connect to Vault**.
3. Drag & drop or pick files/photos/videos to push them directly to your home device.
4. Wait until each upload shows **Verified & saved** (SHA-256 confirmed) before deleting originals from your phone.
5. Click any file to preview or **Download** it back, or use **Export Backup (.zip)** on the Home Vault device to save a full archive.

---

## Troubleshooting & Optional TURN Relay

* **Home Vault shows "unavailable-id" or "offline":** Make sure only one tab/device is hosting that exact `Vault Name + Master Password`, and verify the home device screen is awake on the app.
* **Strict cellular networks / corporate Wi-Fi:** Most home-to-mobile connections work directly P2P using free STUN servers ($0). If your carrier's CGNAT blocks direct WebRTC connections, tap **Network / TURN** in the top bar and add free-tier TURN credentials (for example, Cloudflare Realtime TURN provides 1 TB/month free).

---

## Project Structure

```text
├── index.html          # PWA shell & dual-mode UI (Remote Access + Home Vault)
├── manifest.json       # Web App Manifest for iOS / Android Home Screen install
├── netlify.toml        # Netlify static publish & cache/security headers
├── sw.js               # Service Worker for app-shell caching
├── styles/app.css      # Responsive dark UI & pure-black OLED screensaver
├── assets/             # App icons (SVG + PNG)
├── netlify/functions/
│   └── relay.mjs       # AES-GCM encrypted Netlify Blobs relay fallback for SIM/CGNAT
├── src/
│   ├── app.js          # UI controller, Wake Lock, queue, preview modal, ZIP export
│   ├── crypto.js       # PBKDF2 key/ID derivation, HMAC auth, AES-GCM relay encryption
│   ├── protocol.js     # Binary 64 KB chunk framing & JSON control message definitions
│   ├── relay.js        # Adaptive encrypted relay host/client transport
│   ├── storage.js      # VaultStore with OPFS, Directory (FS Access), IndexedDB, ZIP builder
│   ├── thumbnails.js   # Client-side image/video thumbnail generator
│   └── webrtc.js       # PeerJS WebRTC sessions + automatic relay fallback
└── tests/              # Node built-in test suite (npm test)
```
