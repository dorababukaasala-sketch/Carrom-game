# Carrom Online

One small Node server (no dependencies) that serves the game and relays moves
between two players in the same room. Anyone with the link can play, with no sign-in.

## Run on your computer
    node server.js
Open http://localhost:3000 in two Chrome windows, choose "Play online",
create a room in one window and join with the code in the other.

## Put it on the internet (any Node host works)
Example with Render.com (free tier):
1. Upload this folder to a GitHub repository.
2. On Render: New > Web Service > pick the repository.
3. Build command: (leave empty)   Start command: `npm start`
4. Open the URL Render gives you (https://your-name.onrender.com) in Chrome and share it.

Railway, Fly.io, Glitch, a VPS, etc. work the same way. The host must support
WebSockets and provide HTTPS (all of the above do). The server reads the PORT
environment variable.

Optional: set `ALLOWED_ORIGINS=https://your-name.onrender.com` to accept
connections only from your own site.

## Notes
- Free hosts may sleep when idle, so the first load can take about 30 seconds.
- Rooms live in memory. Restarting the server ends games in progress.
- Rooms hold up to 6 connections. The game uses the first two to join as players.
