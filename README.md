# 🎤 Videoke Queue

No more passing the phone around. The phone connected to the Bluetooth speaker plays YouTube karaoke videos, and everyone else adds songs from their own phone.

## How it works

1. On the **speaker phone**, open the app and tap **Start a room**.
2. Share the link (or let friends scan the QR code). Friends type their name and add songs by searching or pasting a YouTube link.
3. Songs start on the speaker phone automatically and play back-to-back. (Some phones need one tap on ▶ the first time.)

Features:
- **TV / laptop as the speaker screen:** big screens open in a full-screen TV view. Empty queue shows a big QR + room code; songs play full screen with a small QR in the corner; when the queue ends it goes back to the QR view. ✕ exits to the normal view; 📺 Switch to TV view (idle screen, ⚙︎ Settings or ⋯ menu) brings it back (remembered per device). Force it with `?tv=1` on the room link
- **Endless results:** more videos load as you scroll (next pages of the same search; each page uses 1 of the 100 daily searches, so after 2 pages it shows a Load more button; pages are cached)
- **Survives Wi-Fi/data drops:** the room and video stay on screen with an Offline pill; the song resumes from the same spot when you're back online (or the next song starts if it ended)
- **Speaker phone opens straight to search.** The first song starts by itself; the video area appears once something plays
- **⏭ Next** button on the now-singing row for long endings. **⋯ menu**: pause, skip, speed (tempo) 0.5×–1.5×, and "find lower/higher key version" (browsers can't pitch-shift YouTube audio, so this searches for key-shifted uploads)
- **Tap a queued song on the speaker phone to play it now.** Songs ahead of it are removed (asks first)
- **Ready-made song list:** the Add tab opens with popular karaoke for the guest's country (guessed from time zone and language, no location prompt) and YouTube-style category chips. Lists are cached on the server for 12–24h, so they use very little search quota
- **Invite from any phone:** the pink 📲 Invite button (top of every screen) opens a big QR code, the room code, and Share/Copy link. Guests can invite more friends too, so the speaker phone doesn't have to
- **One-phone groups:** the speaker phone can add songs for anyone. In the add popup, tap the 🎤 name pill to pick someone or add a new name (it remembers the last one)
- Songs play in the order they were added. You can turn on **Fair turns** from the speaker phone (Invite ⚙︎ tab) so everyone sings once before anyone sings twice
- Up to 3 songs in line per person (change this with `MAX_PER_SINGER`)
- The singer can skip their own song. The host can skip, remove, or ⭐ move a song to the front
- Videos that block embedding are skipped automatically, with a message
- The speaker phone's screen stays on while the room is open (Wake Lock)
- "Sing again" from the history list

## Run locally

```bash
node server.js            # http://localhost:3000
YT_API_KEY=xxx node server.js   # with song search enabled
npm test                  # API tests
```

No dependencies, just Node 20+.

## Song search (optional)

Without a key, guests paste YouTube links (YouTube app → Share → Copy link). To turn on search:

1. Go to [Google Cloud Console](https://console.cloud.google.com/) → create a project → enable **YouTube Data API v3**.
2. Credentials → **Create API key**. Restrict it to YouTube Data API v3.
3. Set it as the `YT_API_KEY` environment variable.

The default quota is about 100 searches a day. The app adds "karaoke" to every search and caches results for 24h to make that stretch further.

## Deploy free on Render

1. Push this repo to GitHub.
2. On [render.com](https://render.com) → **New → Blueprint** → pick this repo (it reads `render.yaml`).
3. Add `YT_API_KEY` in the service's Environment tab if you want search.

Notes:
- Rooms live in memory, but survive restarts: the speaker screen keeps a backup and re-creates the room with the same code and queue when the server comes back (free hosting sleeps when idle; deploys restart it). Guest phones show "Reconnecting…" and keep their identity.
- Render's free tier sleeps after about 15 minutes of no traffic. The first visit after that takes about 30–60s to wake up. While the speaker phone has the room open, it pings the server to keep it awake.

## Tips for the speaker phone

- Keep the app open on screen. YouTube embeds stop if you switch apps or lock the phone.
- Rotate the phone sideways and use the YouTube fullscreen button for bigger lyrics.
- To use a TV, cast or screen-mirror the speaker phone.
