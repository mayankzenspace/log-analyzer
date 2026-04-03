from __future__ import annotations

from pathlib import Path

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.analyzer import analyze
from app.parser import parse_line

BASE_DIR = Path(__file__).resolve().parent.parent
STATIC_DIR = BASE_DIR / "static"
SAMPLES_DIR = BASE_DIR / "samples"

MAX_BYTES = 20 * 1024 * 1024

app = FastAPI(title="Log Intelligence", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

if STATIC_DIR.is_dir():
    app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


def _ingest(content: bytes, profile: str = "auto") -> dict:
    text = content.decode("utf-8", errors="replace")
    raw_lines = text.splitlines()
    parsed = [parse_line(line, i + 1, profile) for i, line in enumerate(raw_lines)]
    intel = analyze(parsed)
    tail = []
    for p in parsed:
        if p.meta.get("empty"):
            continue
        tail.append(
            {
                "line": p.meta.get("line_no"),
                "timestamp": p.timestamp.isoformat() if p.timestamp else None,
                "level": p.level,
                "message": p.message[:400],
            }
        )
    intel["tail_preview"] = tail[-80:]
    intel["filename_suggestion"] = None
    intel["profile"] = profile
    return intel


@app.get("/")
def index() -> FileResponse:
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/styles.css")
def styles() -> FileResponse:
    return FileResponse(STATIC_DIR / "styles.css", media_type="text/css")


@app.get("/app.js")
def app_js() -> FileResponse:
    return FileResponse(STATIC_DIR / "app.js", media_type="application/javascript")


@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok"}


@app.get("/api/sample")
def sample_intel(profile: str = "auto") -> dict:
    path = SAMPLES_DIR / "sample.log"
    if not path.is_file():
        raise HTTPException(status_code=404, detail="No bundled sample log")
    data = path.read_bytes()
    intel = _ingest(data, profile=profile)
    intel["filename_suggestion"] = "sample.log"
    return intel


@app.post("/api/analyze")
async def analyze_upload(
    file: UploadFile = File(...),
    profile: str = Form("auto"),
) -> dict:
    body = await file.read()
    if len(body) > MAX_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"File too large (max {MAX_BYTES // (1024 * 1024)} MB)",
        )
    intel = _ingest(body, profile=profile)
    intel["filename_suggestion"] = file.filename or "upload.log"
    return intel
