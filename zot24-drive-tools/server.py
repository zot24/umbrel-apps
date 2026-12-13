#!/usr/bin/env python3
"""Drive Tools: see and change the space ext4 reserves on external drives.

ext4 keeps 5% of a drive for root by default. On a 2 TB backup drive that is
100 GB no app can use. This page lists the ext4 drives mounted under
Umbrel's External folder and runs `tune2fs -m` on one when asked.

Only drives mounted directly under /umbrel/external/<name> are listed or
changed, so the Umbrel's own disk is never touched. The container is not
privileged: compose lets it use block devices, and it creates the device
node of a listed drive itself, from the device number in mountinfo.
Standard library only.
"""
import html
import http.server
import json
import os
import re
import stat
import subprocess

PORT = int(os.environ.get("PORT", "7747"))
EXTERNAL = os.environ.get("EXTERNAL", "/umbrel/external")
EXT4 = {"ext2", "ext3", "ext4"}
PERCENTS = (0, 1, 2, 5)


def unescape(s):
    """mountinfo writes space, tab, newline and backslash as \\040 etc."""
    return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), s)


def mounted_drives():
    """ext2/3/4 filesystems mounted at EXTERNAL/<name>, one per name."""
    drives = {}
    with open("/proc/self/mountinfo") as f:
        for line in f:
            left, _, right = line.rstrip("\n").partition(" - ")
            fields = left.split(" ")
            fstype, source = right.split(" ")[:2]
            point = unescape(fields[4])
            parent, name = os.path.split(point)
            if parent != EXTERNAL or not name or fstype not in EXT4 or not source.startswith("/dev/"):
                continue
            major, minor = (int(n) for n in fields[2].split(":"))
            # The last mount at a path is the one in use.
            drives[name] = {"name": name, "mount": point, "fstype": fstype, "device": unescape(source), "major": major, "minor": minor}
    return [drives[k] for k in sorted(drives)]


def device_node(d):
    """The drive's device node at its host path, created if missing.

    tune2fs looks the device up in /proc/mounts to see that it is mounted, so
    the node sits at the same path as there (e.g. /dev/sda1)."""
    path = d["device"]
    want = os.makedev(d["major"], d["minor"])
    try:
        st = os.stat(path)
        if stat.S_ISBLK(st.st_mode) and st.st_rdev == want:
            return path
        os.remove(path)
    except FileNotFoundError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    os.mknod(path, 0o600 | stat.S_IFBLK, want)
    return path


def superblock(path):
    out = subprocess.run(["tune2fs", "-l", path], capture_output=True, text=True, check=True).stdout
    info = dict(re.findall(r"^([^:\n]+):\s*(.*)$", out, re.M))
    blocks = int(info["Block count"])
    reserved = int(info["Reserved block count"])
    size = int(info["Block size"])
    return {
        "label": info.get("Filesystem volume name", "").replace("<none>", ""),
        "sizeBytes": blocks * size,
        "reservedBytes": reserved * size,
        "reservedPercent": round(100 * reserved / blocks, 2) if blocks else 0,
    }


def describe(d):
    out = {k: d[k] for k in ("name", "mount", "fstype", "device")}
    try:
        out.update(superblock(device_node(d)))
        vfs = os.statvfs(d["mount"])
        out["availableBytes"] = vfs.f_bavail * vfs.f_frsize
    except (OSError, subprocess.CalledProcessError, KeyError, ValueError) as e:
        out["error"] = getattr(e, "stderr", None) or str(e)
    return out


def set_reserved(name, percent):
    d = next((d for d in mounted_drives() if d["name"] == name), None)
    if d is None:
        return 404, {"error": f"no ext4 drive is mounted at External/{name}"}
    path = device_node(d)
    r = subprocess.run(["tune2fs", "-m", str(percent), path], capture_output=True, text=True)
    if r.returncode != 0:
        return 500, {"error": (r.stderr or r.stdout).strip()}
    # Report what the drive says now, not what was asked for.
    return 200, describe(d)


def gb(n):
    return f"{n / 1e9:,.1f} GB"


def page():
    rows = []
    for d in map(describe, mounted_drives()):
        name = html.escape(d["name"])
        if "error" in d:
            rows.append(f"<tr><td>{name}</td><td colspan=4 class=err>{html.escape(d['error'])}</td></tr>")
            continue
        buttons = "".join(
            f'<button data-drive="{name}" data-percent="{p}"{" disabled" if abs(d["reservedPercent"] - p) < 0.01 else ""}>&gt; {p}%</button>'
            for p in PERCENTS
        )
        rows.append(
            f"<tr><td>{name}<div class=muted>{html.escape(d['device'])} · {d['fstype']}</div></td>"
            f"<td>{gb(d['sizeBytes'])}</td><td>{gb(d['availableBytes'])}</td>"
            f"<td class={'warn' if d['reservedBytes'] else 'ok'}>{gb(d['reservedBytes'])} ({d['reservedPercent']}%)</td>"
            f"<td class=btns>{buttons}</td></tr>"
        )
    body = "".join(rows) or '<tr><td colspan=5 class=muted>No ext4 drive is mounted under External.</td></tr>'
    return f"""<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1">
<title>Drive Tools</title>
<style>
:root {{ --phosphor:#50ffa8; --phosphor-dim:#28b870; --amber:#ffc04d; --red:#ff6060; --bg:#060a0d; --surface:#0b1016; --text:#d4e0d8; --muted:#7a8e82; }}
body {{ margin:0; background:var(--bg); color:var(--text); font:14px/1.5 "Fira Code",ui-monospace,monospace; padding:32px; }}
h1 {{ font-family:Oxanium,"Fira Code",monospace; color:var(--phosphor); letter-spacing:.25em; text-transform:uppercase; text-shadow:0 0 12px #50ffa866; margin:0 0 4px; }}
.panel {{ border:1px solid #1d3a2c; background:var(--surface); margin-top:24px; }}
.panel h2 {{ margin:0; padding:12px 16px; border-bottom:1px solid #1d3a2c; color:var(--phosphor); font-size:13px; letter-spacing:.3em; text-transform:uppercase; }}
.panel p {{ padding:0 16px; color:var(--muted); }}
table {{ width:100%; border-collapse:collapse; }}
th, td {{ text-align:left; padding:10px 16px; border-top:1px solid #142a20; vertical-align:top; }}
th {{ color:var(--muted); font-weight:normal; font-size:12px; letter-spacing:.2em; text-transform:uppercase; }}
.muted {{ color:var(--muted); font-size:12px; }} .warn {{ color:var(--amber); }} .ok {{ color:var(--phosphor); }} .err {{ color:var(--red); }}
button {{ font:inherit; text-transform:uppercase; background:none; color:var(--phosphor); border:1px solid var(--phosphor-dim); padding:4px 10px; margin:0 6px 6px 0; cursor:pointer; }}
button:disabled {{ color:var(--muted); border-color:#1d3a2c; cursor:default; }}
#result {{ padding:0 16px 12px; min-height:1.5em; }}
</style></head><body>
<h1>Drive Tools</h1><div class=muted>External drives on this Umbrel</div>
<div class=panel><h2>Reserved space</h2>
<p>ext4 keeps part of each drive for the system administrator (5% by default), which apps cannot use. A drive used only for
backups or media does not need it: set it to 0% to free that space, or 1% to keep a small margin. The change is instant and does not touch any files.</p>
<table><tr><th>Drive</th><th>Size</th><th>Free for apps</th><th>Reserved</th><th>Set reserved to</th></tr>{body}</table>
<div id=result></div></div>
<script>
document.querySelectorAll('button[data-drive]').forEach((b) => b.onclick = async () => {{
  const out = document.getElementById('result');
  out.className = ''; out.textContent = `Setting ${{b.dataset.drive}} to ${{b.dataset.percent}}%...`;
  const r = await fetch('api/reserve', {{ method: 'POST', headers: {{ 'Content-Type': 'application/json' }},
    body: JSON.stringify({{ drive: b.dataset.drive, percent: Number(b.dataset.percent) }}) }});
  const d = await r.json().catch(() => ({{ error: `HTTP ${{r.status}}` }}));
  if (!r.ok || d.error) {{ out.className = 'err'; out.textContent = d.error || `HTTP ${{r.status}}`; return; }}
  out.className = 'ok';
  out.textContent = `${{d.name}} now reserves ${{d.reservedPercent}}%; ${{(d.availableBytes / 1e9).toFixed(1)}} GB free for apps.`;
  setTimeout(() => location.reload(), 2500);
}});
</script></body></html>"""


class Handler(http.server.BaseHTTPRequestHandler):
    def send(self, code, body, kind="application/json"):
        data = (json.dumps(body, indent=2) if kind == "application/json" else body).encode()
        self.send_response(code)
        self.send_header("Content-Type", f"{kind}; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/healthz":
            return self.send(200, {"ok": True})
        if p == "/api/drives":
            return self.send(200, [describe(d) for d in mounted_drives()])
        if p == "/":
            return self.send(200, page(), "text/html")
        self.send(404, {"error": "not found"})

    def do_POST(self):
        if self.path.split("?")[0] != "/api/reserve":
            return self.send(404, {"error": "not found"})
        # A JSON body cannot come from a plain cross-site form.
        if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
            return self.send(415, {"error": "send JSON"})
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0)) or 0))
            name, percent = req["drive"], req["percent"]
        except (ValueError, KeyError, TypeError):
            return self.send(400, {"error": 'send {"drive": "<name>", "percent": 0}'})
        if not isinstance(name, str) or percent not in PERCENTS or isinstance(percent, bool):
            return self.send(400, {"error": f"percent must be one of {', '.join(map(str, PERCENTS))}"})
        self.send(*set_reserved(name, percent))

    def log_message(self, fmt, *args):
        if not self.path.startswith("/healthz"):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    print(f"Drive Tools on :{PORT}, drives under {EXTERNAL}", flush=True)
    http.server.ThreadingHTTPServer(("", PORT), Handler).serve_forever()
