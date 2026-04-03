# Log Intelligence

Web UI that ingests text logs, parses common formats (JSON lines, access logs, syslog-style, plain text), and shows charts plus summaries. Backend: **FastAPI** (Python).

## Run locally

```bash
python3 -m venv .venv
source .venv/bin/activate   # Windows: .venv\Scripts\activate
pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8765
```

Open http://127.0.0.1:8765

## Put this on GitHub

1. Create a **new empty repository** on GitHub (no README/license, or you can add them later).
2. In this project folder:

```bash
git init
git add .
git commit -m "Initial commit: Log Intelligence app"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPO.git
git push -u origin main
```

Use **SSH** if you prefer: `git@github.com:YOUR_USERNAME/YOUR_REPO.git`

I cannot push to your account from this environment; you need to run `git push` locally (or in CI) with your login or a personal access token.

## Cloud deployment (important)

**Netlify** and **Cloudflare Pages** only host **static files**. They do **not** run this Python API. You have two realistic options:

### Option A — Easiest: one service (Render + Docker)

1. Sign up at [Render](https://render.com) and connect your GitHub repo.
2. Create a **Web Service**, choose **Docker** (this repo includes a `Dockerfile`).
3. Use the defaults; Render sets `PORT`. Health check path: `/health`.
4. After deploy, open the `https://…onrender.com` URL — **UI and `/api` share the same origin** (no extra config).

`render.yaml` is included if you use [Render Blueprints](https://render.com/docs/blueprint-spec).

### Option B — Split: static UI on Netlify or Cloudflare + API on Render

1. Deploy the **same repo** to Render as in Option A (API + static served by FastAPI), and note the URL, e.g. `https://log-intelligence.onrender.com`.

2. **Either** use that Render URL for everything (simplest), **or** publish only the `static/` folder to Netlify/Cloudflare for the HTML/CSS/JS.

3. If the UI hostname is **different** from the API hostname:

   - **Netlify:** In `netlify.toml`, uncomment `[[redirects]]` and set `to` so `/api/*` proxies to your Render `https://…/api/:splat` (see comments in file).

   - **Cloudflare Pages:** In the Pages project, add a `_redirects` file in the **published** `static/` output, e.g.:

     ```
     /api/* https://YOUR-SERVICE.onrender.com/api/:splat 200
     ```

   - **Alternatively**, set the API base in `index.html` (uncomment and edit the `window.__API_BASE__` script) so the browser calls your Render URL directly. CORS is already open on the API (`allow_origins=["*"]`).

## Files

| Path | Purpose |
|------|---------|
| `app/` | FastAPI app, parser, analyzer |
| `static/` | Frontend (also publish root for Netlify `publish = "static"`) |
| `samples/sample.log` | Bundled sample |
| `Dockerfile` | Container for Render / other hosts |
| `netlify.toml` | Static publish + optional API proxy |
| `render.yaml` | Optional Render Blueprint |

## License

Use and modify as you like for your own projects.
