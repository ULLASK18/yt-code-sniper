# YT Live Code Sniper

Real-time YouTube Live chat monitor that snipes promo/gift/redeem codes and displays them in a local dashboard with **1-click copy**, **background Windows Auto-Copy**, **Space Remover**, and **Selected Accounts / Mods** filtering.

Zero external npm dependencies (uses Node.js built-ins only).

## Requirements

- **Node.js 18+** (Node 20+ or 22+ recommended) — download from https://nodejs.org

## How to Run Locally

1. **Clone the repository**
   ```bash
   git clone <REPO_URL>
   cd yt-code-sniper
   ```

2. **Start the server**
   ```bash
   node server.mjs
   ```
   *(Or `npm start`)*

3. **Open the dashboard**
   Go to **http://127.0.0.1:3456** in your browser.

   > **Windows 1-liner (CMD)** to open browser + start server:
   > ```bat
   > start "" http://127.0.0.1:3456 && node server.mjs
   > ```

## Features

- **No YouTube API Key Needed:** Polls YouTube Live chat directly.
- **1-Click Copy & Background Auto-Copy:** Writes sniped codes directly to the Windows clipboard via `clip` (works even when the browser is minimized or you're on another tab).
- **Space Remover (1-Click Copy):** Automatically pastes newly sniped codes and strips spaces (`Z90Y BXF BLKY` → `Z90YBXFBLKY`).
- **Sniper Rules:**
  - **Mods & Streamer Only** toggle
  - **Selected Accounts Only** (type usernames or click any username in the Live Chat Feed)
  - **Strip Spaces Before Sniping**
  - **Hyphenated / Underscore Tokens** (`XXXX-XXXX`, `mfp_gift_...`), **Alphanumeric** (`Z90YBXFBLKY`), **Keyword (`code: ...`)**, **Custom Regex**, and **Lock Exact 11-Char** preset.
