# SquadSlot — Who's Logged In?

A fast, mobile-friendly web app for **Shield, Akku, Achu, Sanju, and Suvi** to see in real time who is currently using your shared game account.

No build step or `npm install` needed — works out of the box and deploys free in under 5 minutes.

## Features
- **Live Status Card** — instantly shows `FREE` or who is logged in with a live ticking timer & optional countdown.
- **1-Tap Check-In / Check-Out** — pick your name once; the app remembers you on your device.
- **Duration & Activity Tags** — `30m / 1h / 2h / 3h / No limit`, quick tag (`Ranked`, `Dailies`, etc.), optional note.
- **Next-in-Line Queue** — tap **"I'm Next"** and get notified when the account frees up.
- **Nudge & Take Over** — politely ping someone who may have forgotten to log out, or take over with confirmation.
- **Activity Log & Playtime Stats** — tracks session history and total playtime across all 5 friends.
- **Optional PIN & Discord Webhook** — configurable in `config.js`.
- **Conflict-Safe Live Sync** — uses Firebase Realtime Database transactions + server clock offset so timers stay accurate and simultaneous taps never overwrite each other.

## Try It Right Now (Local Demo Mode)
Open `index.html` in two browser tabs side by side — updates sync live between tabs automatically!

## Turn On Live Sync for All 5 Friends (Free, ~5 Minutes)
1. Go to [console.firebase.google.com](https://console.firebase.google.com) and create a new project (e.g. `squadslot`).
2. Open **Build → Realtime Database → Create Database** (pick any region, start in **Test mode** for quick setup).
3. Go to **Project Settings (gear icon) → General → Your apps → Web (`</>`)**, register an app, and copy the `firebaseConfig` values.
4. Open [config.js](./config.js) and paste those values into the `firebase: { ... }` section.
5. Deploy the folder free by dragging it onto [app.netlify.com/drop](https://app.netlify.com/drop) (or use Vercel / GitHub Pages).
6. Share the link with Shield, Akku, Achu, Sanju, and Suvi! On phones, tap **Add to Home Screen** to install it like an app.

## Optional Settings in `config.js`
- `accountLabel`: Change `"Shared Game Account"` to your game's name.
- `roomPin`: Add a shared 4-digit PIN (e.g. `"4821"`) to lock the board.
- `autoReleaseOnExpire`: Set to `true` if you want sessions to automatically mark FREE when the timer hits zero.
- `discordWebhookUrl`: Paste a Discord channel webhook URL to auto-announce check-ins, logouts, queue joins, and nudges.
