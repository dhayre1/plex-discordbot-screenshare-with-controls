import asyncio, json, mimetypes, os, re, subprocess, time
from pathlib import Path
from urllib.parse import quote
import aiohttp
from aiohttp import web

ALLOWED_EXTS = {
    ".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi", ".ogv",
    ".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus",
}

def _get_media_dir() -> Path:
    p = Path(os.environ.get("LOCAL_MEDIA_DIR", "./uploads"))
    p.mkdir(parents=True, exist_ok=True)
    return p

def _clean_name(name: str) -> str:
    base = re.sub(r"\s+", "_", re.sub(r"[^A-Za-z0-9._ -]", "_", os.path.basename(name or "").strip()))
    return base if base and base not in {".", ".."} else f"media_{int(time.time())}.mp4"

def _check_secret(req: web.Request) -> bool:
    sec = os.environ.get("LOCAL_UPLOAD_SECRET", "").strip()
    if not sec:
        return True
    return (req.headers.get("X-Upload-Secret", "").strip() or req.query.get("token", "").strip()) == sec

def _list_files(media_dir: Path):
    items = []
    for e in media_dir.iterdir():
        if e.is_file() and e.suffix.lower() in ALLOWED_EXTS:
            st = e.stat()
            items.append({"name": e.name, "size_bytes": st.st_size, "size_mb": round(st.st_size / 1048576, 2), "modified": int(st.st_mtime)})
    items.sort(key=lambda x: x["modified"], reverse=True)
    return items

async def _broadcast(server_instance, payload: dict) -> int:
    clients = getattr(server_instance, "clients", None) or set()
    msg, sent = json.dumps(payload), 0
    for ws in list(clients):
        try:
            await ws.send(msg)
            sent += 1
        except Exception:
            pass
    return sent

def _open_firefox(filename: str) -> bool:
    port = os.environ.get("LOCAL_HTTP_PORT", "8080")
    url = f"http://127.0.0.1:{port}/local/player?file={quote(filename)}"
    env = {**os.environ, "DISPLAY": os.environ.get("LOCAL_PLAYER_DISPLAY", ":1")}
    try:
        subprocess.Popen([os.environ.get("LOCAL_PLAYER_BROWSER", "firefox"), "--new-tab", url], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return True
    except Exception:
        return False

def _player_html(ws_port: int, initial_file: str = "") -> str:
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><title>Local VC Player</title>
<style>*{{margin:0;padding:0;box-sizing:border-box}}html,body{{width:100%;height:100%;background:#000;color:#fff;font-family:sans-serif;overflow:hidden}}
video{{width:100vw;height:100vh;object-fit:contain;background:#000}}#idle{{position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;color:#9ca3af}}</style>
</head><body><video id="v" controls autoplay playsinline></video><div id="idle"><h2>Ready for Local Media</h2><p>Use /upload or /localplay in Discord</p></div>
<script>
const v=document.getElementById("v"),idle=document.getElementById("idle");let cur="",list=[];
async function refresh(){{try{{const r=await fetch("/local/list");list=((await r.json()).files||[]).map(f=>f.name);}}catch(_){{}}}}
async function load(f){{if(!f)return;cur=f;idle.style.display="none";v.src="/local/stream/"+encodeURIComponent(f);v.load();await v.play().catch(()=>{{}});refresh();}}
async function step(d){{await refresh();if(!list.length)return false;const i=list.indexOf(cur);await load(list[i===-1?0:(i+d+list.length)%list.length]);return true;}}
function wsConn(){{const ws=new WebSocket("ws://127.0.0.1:{ws_port}/browser");
ws.onmessage=async e=>{{let c;try{{c=JSON.parse(e.data)}}catch(_){{return}};const a=(c.action||c.command||c.type||"").toLowerCase();let ok=true,info={{}};
if(a==="playlocal"&&c.filename){{await load(c.filename);info.filename=c.filename;}}
else if(a==="pause")v.pause();else if(a==="resume"||a==="play")await v.play().catch(()=>{{}});
else if(a==="skip"||a==="next")ok=await step(1);else if(a==="previous"||a==="prev")ok=await step(-1);
else if(a==="volume"&&typeof c.value==="number")v.volume=Math.max(0,Math.min(1,c.value>1?c.value/100:c.value));
else if(a==="status")info={{filename:cur,paused:v.paused,currentTime:Math.floor(v.currentTime||0),duration:Math.floor(v.duration||0)}};
else return;
if(c.id!==undefined)ws.send(JSON.stringify({{id:c.id,status:ok?"success":"error",source:"local_player",...info}}));}};
ws.onclose=()=>setTimeout(wsConn,2500);}}
wsConn();const init={json.dumps(initial_file)};if(init)load(init);
</script></body></html>"""

def _upload_ui_html(token: str = "") -> str:
    return f"""<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Upload to VC Bot</title>
<style>body{{margin:0;padding:18px;background:#0f1117;color:#f3f4f6;font-family:system-ui,sans-serif}}.card{{max-width:500px;margin:0 auto;background:#181b24;padding:18px;border-radius:12px}}
input[type=file]{{width:100%;padding:12px;background:#10131a;border:1px dashed #4b5563;border-radius:8px;color:#fff;margin:10px 0}}
button{{width:100%;padding:12px;border:0;border-radius:8px;background:#5865f2;color:#fff;font-weight:600;cursor:pointer}}progress{{width:100%;margin-top:10px;display:none}}
.row{{display:flex;justify-content:space-between;align-items:center;background:#10131a;padding:8px 10px;border-radius:8px;margin-top:8px;gap:8px}}.btn-sm{{width:auto;padding:6px 10px;font-size:12px}}</style>
</head><body><div class="card"><h2>Upload Local Media to VC</h2><input id="f" type="file" accept="video/*,audio/*,.mkv"/>
<label><input id="ap" type="checkbox" checked/> Auto-play in VC</label><br><br><button id="b" onclick="up()">Upload &amp; Play</button>
<progress id="p" max="100" value="0"></progress><p id="s"></p><h3>Uploaded Files</h3><div id="l">Loading...</div></div>
<script>
const T={json.dumps(token)},base=location.pathname.replace(/\\/local\\/upload-ui\\/?$/,""),H=T?{{"X-Upload-Secret":T}}:{{}};
async function list(){{const r=await fetch(base+"/local/list",{{headers:H}});const d=await r.json();const el=document.getElementById("l");
el.innerHTML=(d.files||[]).length?"":"<p>No files yet.</p>";
for(const x of d.files||[]){{const div=document.createElement("div");div.className="row";
div.innerHTML=`<span>${{x.name}} (${{x.size_mb}} MB)</span><div><button class="btn-sm" onclick='pl(${{JSON.stringify(x.name)}})'>Play</button> <button class="btn-sm" style="background:#dc2626" onclick='dl(${{JSON.stringify(x.name)}})'>Del</button></div>`;el.appendChild(div);}}}}
function up(){{const file=document.getElementById("f").files[0];if(!file)return;const fd=new FormData();fd.append("file",file);fd.append("autoplay",document.getElementById("ap").checked?"true":"false");
const x=new XMLHttpRequest(),p=document.getElementById("p"),s=document.getElementById("s");p.style.display="block";x.open("POST",base+"/local/upload");if(T)x.setRequestHeader("X-Upload-Secret",T);
x.upload.onprogress=e=>{{if(e.lengthComputable){{const pct=Math.round(e.loaded/e.total*100);p.value=pct;s.textContent="Uploading "+pct+"%";}}}};
x.onload=()=>{{s.textContent=x.status<300?"Uploaded! Playing in VC.":"Error: "+x.responseText;list();}};x.send(fd);}}
async function pl(n){{await fetch(base+"/local/play",{{method:"POST",headers:{{"Content-Type":"application/json",...H}},body:JSON.stringify({{filename:n}})}});document.getElementById("s").textContent="Playing "+n;}}
async function dl(n){{await fetch(base+"/local/delete/"+encodeURIComponent(n),{{method:"DELETE",headers:H}});list();}}
list();
</script></body></html>"""

def register_local_media_routes(app: web.Application, server_instance=None) -> None:
    media_dir = _get_media_dir()
    max_bytes = int(os.environ.get("LOCAL_MAX_FILE_SIZE_MB", "2048")) * 1048576
    ws_port = int(os.environ.get("LOCAL_WS_PORT", "8765"))

    async def trigger(filename: str):
        sent = await _broadcast(server_instance, {"action": "playLocal", "filename": filename, "url": f"/local/stream/{quote(filename)}"})
        launched = _open_firefox(filename) if sent == 0 else False
        return {"ws_clients_notified": sent, "browser_launched": launched}

    async def upload_handler(req: web.Request):
        if not _check_secret(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        autoplay, saved, total = True, None, 0
        if req.headers.get("Content-Type", "").startswith("application/json"):
            data = await req.json()
            url, autoplay = (data.get("url") or "").strip(), bool(data.get("autoplay", True))
            saved = _clean_name(data.get("filename") or url.split("?")[0].split("/")[-1])
            if Path(saved).suffix.lower() not in ALLOWED_EXTS:
                return web.json_response({"error": "Unsupported file type"}, status=400)
            dest = media_dir / saved
            async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=600)) as sess:
                async with sess.get(url) as resp:
                    if resp.status != 200:
                        return web.json_response({"error": f"Download failed ({resp.status})"}, status=502)
                    with dest.open("wb") as fh:
                        async for chunk in resp.content.iter_chunked(1048576):
                            total += len(chunk)
                            if total > max_bytes:
                                fh.close(); dest.unlink(missing_ok=True)
                                return web.json_response({"error": "File too large"}, status=413)
                            fh.write(chunk)
        else:
            reader = await req.multipart()
            while (part := await reader.next()) is not None:
                if part.name == "autoplay":
                    autoplay = (await part.text()).strip().lower() in {"1", "true", "yes", "on"}
                elif part.name == "file":
                    saved = _clean_name(part.filename or "")
                    if Path(saved).suffix.lower() not in ALLOWED_EXTS:
                        return web.json_response({"error": "Unsupported file type"}, status=400)
                    dest = media_dir / saved
                    with dest.open("wb") as fh:
                        while (chunk := await part.read_chunk(1048576)):
                            total += len(chunk)
                            if total > max_bytes:
                                fh.close(); dest.unlink(missing_ok=True)
                                return web.json_response({"error": "File too large"}, status=413)
                            fh.write(chunk)
        if not saved:
            return web.json_response({"error": "No file provided"}, status=400)
        info = await trigger(saved) if autoplay else {}
        return web.json_response({"status": "ok", "filename": saved, "size_mb": round(total / 1048576, 2), "playing": autoplay, **info})

    async def list_handler(req: web.Request):
        return web.json_response({"files": _list_files(media_dir)})

    async def play_handler(req: web.Request):
        if not _check_secret(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        fn = _clean_name((await req.json()).get("filename", ""))
        if not (media_dir / fn).is_file():
            return web.json_response({"error": "File not found"}, status=404)
        return web.json_response({"status": "ok", "filename": fn, **(await trigger(fn))})

    async def delete_handler(req: web.Request):
        if not _check_secret(req):
            return web.json_response({"error": "Unauthorized"}, status=401)
        fn = _clean_name(req.match_info["filename"])
        p = media_dir / fn
        if not p.is_file():
            return web.json_response({"error": "File not found"}, status=404)
        p.unlink()
        return web.json_response({"status": "deleted", "filename": fn})

    async def stream_handler(req: web.Request):
        fn = _clean_name(req.match_info["filename"])
        p = media_dir / fn
        if not p.is_file():
            raise web.HTTPNotFound()
        size = p.stat().st_size
        mime = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        start, end, status = 0, size - 1, 200
        rng = req.headers.get("Range")
        if rng and rng.startswith("bytes="):
            m = re.match(r"bytes=(\d*)-(\d*)", rng)
            if m:
                if m.group(1): start = int(m.group(1))
                if m.group(2): end = min(int(m.group(2)), size - 1)
                status = 206
        length = end - start + 1
        hdrs = {"Content-Type": mime, "Accept-Ranges": "bytes", "Content-Length": str(length)}
        if status == 206:
            hdrs["Content-Range"] = f"bytes {start}-{end}/{size}"
        resp = web.StreamResponse(status=status, headers=hdrs)
        await resp.prepare(req)
        with p.open("rb") as fh:
            fh.seek(start)
            rem = length
            while rem > 0:
                buf = fh.read(min(524288, rem))
                if not buf: break
                try:
                    await resp.write(buf)
                except (ConnectionResetError, asyncio.CancelledError):
                    break
                rem -= len(buf)
        await resp.write_eof()
        return resp

    async def player_handler(req: web.Request):
        return web.Response(text=_player_html(ws_port, req.query.get("file", "")), content_type="text/html")

    async def upload_ui_handler(req: web.Request):
        if not _check_secret(req):
            return web.Response(text="Unauthorized", status=401)
        return web.Response(text=_upload_ui_html(req.query.get("token", "")), content_type="text/html")

    app.router.add_post("/local/upload", upload_handler)
    app.router.add_get("/local/list", list_handler)
    app.router.add_post("/local/play", play_handler)
    app.router.add_delete("/local/delete/{filename}", delete_handler)
    app.router.add_get("/local/stream/{filename}", stream_handler)
    app.router.add_get("/local/player", player_handler)
    app.router.add_get("/local/upload-ui", upload_ui_handler)
