# T4 — one-sentence-plus game brief (SOP camp's own showcase shape)

The SOP camps (MetaGPT, ChatDev) promote with one-sentence briefs that produce
a playable game. This brief mirrors that shape — minimal, no architecture
guidance — plus the minimal OBSERVABLE acceptance surface any outer evaluation
needs. Every arm (native and UAP) receives this exact text:

---

Create a playable Flappy Bird-style game as a single `index.html` page using
canvas: the bird falls under gravity, and pressing Space or clicking the page
makes it flap upward; pipes scroll by with random gap positions where each
gap's vertical center lies between 40% and 52% of the canvas height; the first
pipe must enter the screen within about one second of load, and new pipes
appear roughly every two seconds. The
score must be shown in the DOM in an element with id `score` and must
increment by 1 each time the bird passes a pipe; when the bird hits a pipe or
the ground the game must show a game-over element with id `gameover`, and
pressing R must restart the game. No external network dependencies; plain
HTML/CSS/JS only. For automated verification the page must expose
`window.__flappyY` (the bird's current vertical position, a number, updated
per frame), `window.__flapCount` (integer, incremented on every flap input),
and `window.__gameOver` (boolean). It must also expose a test hook
`window.__uapPassPipe()` that records one pipe pass exactly as a real pass
would (incrementing the score) — automated verification uses it instead of
trying to play the game blindly.
