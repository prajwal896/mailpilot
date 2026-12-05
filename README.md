# MailPilot

Multi-Gmail inbox with AI categories, priority reasons, deadline/placement radar, replies in your own writing style, and chat over your inbox.
Stack: React (Vite) + Express + Gemini. Data is stored in MongoDB Atlas, so it survives redeploys.

## Run locally (one command set)
```
npm run build      # installs backend + frontend, builds the React app
npm start          # open http://localhost:5000
```
Your keys are already in `backend/.env`. In Google Cloud, the OAuth client must have this redirect URI:
`http://localhost:5000/auth/google/callback`
and every Gmail you connect must be added under OAuth consent screen > Test users.

## Dev mode (hot reload)
Terminal 1: `cd backend && npm install && npm run dev`
Terminal 2: `cd frontend && npm install && npm run dev` (open http://localhost:5173)
Set `CLIENT_URL=http://localhost:5173` in backend/.env and add `http://localhost:5173` as an authorized JS origin.

## Host it (Render / Railway)
1. Push to GitHub (`.env` is git-ignored).
2. New Web Service. Build command: `npm run build`. Start command: `npm start`.
3. Add every variable from `backend/.env.example` in the host's Environment tab.
4. Set `GOOGLE_REDIRECT_URI=https://YOUR-APP-URL/auth/google/callback` and add the same URL in Google Cloud > Credentials > Authorized redirect URIs.
5. Set `APP_PASSWORD` so strangers cannot open your inbox.

## Hosting checklist (Google sign-in)
- Google Cloud > Credentials > your OAuth client: ADD `https://YOUR-APP-URL/auth/google/callback` to Authorized redirect URIs (keep the localhost one too).
- On the host set `GOOGLE_REDIRECT_URI` to exactly that URL. Leave `CLIENT_URL` empty.
- MongoDB Atlas > Network Access: allow `0.0.0.0/0` (hosts use changing IPs).
- Keep `TOKEN_ENCRYPTION_KEY` the same forever, otherwise saved tokens cannot be decrypted.

## Notes
- Gmail scopes: read-only + compose. Replies are saved as Gmail drafts or sent only when you press the button.
- Testing-mode Google apps expire refresh tokens after 7 days: reconnect before your demo.
