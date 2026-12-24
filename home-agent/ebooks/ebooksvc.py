"""Ebook helper for the dashboard's Kindle workflow (Media tab -> Kindle books).

Runs in its own small container next to the home agent (see docker-compose.yml in this folder), because
converting MOBI/AZW3 to EPUB needs Calibre's command-line `ebook-convert`, which is far too big to add to the
agent's own image. It listens on the NAS only (127.0.0.1) and answers the agent, which forwards the
dashboard's ebooks.* commands to it and uploads the results to files.php itself, so no dashboard secret ever
lives in this container.

  POST /index        {}                     -> {root, count, items:[{path, folder, name, ext, size, mtime, title, author}]}
  POST /prepare      {path}                 -> {epub_b64, filename, size, title, author, check, sample, cover_b64, cover_type, converted}
  POST /free/search  {q}                    -> {results:[{id, title, authors, languages, downloads}]}   (Project Gutenberg, via gutendex)
  POST /free/fetch   {id}                   -> the same as /prepare, for a Project Gutenberg book saved into the cache

Every request needs the header X-Ebooks-Token: <EBOOKS_TOKEN>. The library is mounted read-only; converted
copies and free downloads go to the cache folder. Paths from a request are always resolved under the library
or the cache and refused if they escape it.

Stdlib only, apart from the ebook-convert binary.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
import zipfile
from html.parser import HTMLParser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from xml.etree import ElementTree as ET

ROOT = os.path.realpath(os.environ.get("EBOOKS_ROOT", "/books"))
CACHE = os.path.realpath(os.environ.get("EBOOKS_CACHE", "/cache"))
TOKEN = os.environ.get("EBOOKS_TOKEN", "")
PORT = int(os.environ.get("EBOOKS_PORT", "8771") or 8771)
CONVERT = os.environ.get("EBOOK_CONVERT", "ebook-convert")
CONVERT_TIMEOUT = int(os.environ.get("EBOOKS_CONVERT_TIMEOUT", "240") or 240)
BOOK_EXTS = {".epub", ".mobi", ".azw3", ".azw", ".pdf", ".txt"}
CONVERTIBLE = {".mobi", ".azw3", ".azw"}
MAX_ITEMS = 20000
# Send to Kindle by email takes 50 MB in total per message; files.php takes 25 MB. The smaller one wins.
MAX_SEND_BYTES = int(os.environ.get("EBOOKS_MAX_BYTES", str(25 * 1024 * 1024)))
USER_AGENT = "dashboard-ebooks/1.0 (personal library helper)"


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


# ---- library index ------------------------------------------------------------------------------------------

def guess_title_author(name, folder):
    """Best guess from a file name like 'Title - Author', 'Author - Title' or '23 Title - Author', plus the folder
    it sits in (often the author or series). Only a hint for matching; the EPUB's own metadata wins once prepared."""
    stem = re.sub(r"^\d+\s+", "", name)
    parts = [p.strip() for p in re.split(r"\s+-\s+", stem) if p.strip()]
    title, author = stem, ""
    if len(parts) >= 2:
        first, last = parts[0], parts[-1]
        # "Defoe, Daniel - Robinson Crusoe": a comma in the first part means it is "Surname, First".
        if "," in first and len(first.split()) <= 4:
            author, title = first, " - ".join(parts[1:])
        else:
            title, author = " - ".join(parts[:-1]), last
    elif folder and folder != ".":
        author = folder.split(os.sep)[0]
    return title, author


def build_index():
    items = []
    for dirpath, dirnames, filenames in os.walk(ROOT):
        if "state.json" in filenames and "ready" in dirnames:
            dirnames[:] = []  # batch.py's own output kept inside the library: copies, not more books
            continue
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        for fn in sorted(filenames):
            stem, ext = os.path.splitext(fn)
            if ext.lower() not in BOOK_EXTS or fn.startswith("."):
                continue
            full = os.path.join(dirpath, fn)
            try:
                st = os.stat(full)
            except OSError:
                continue
            rel = os.path.relpath(full, ROOT)
            folder = os.path.dirname(rel) or "."
            title, author = guess_title_author(stem, folder)
            items.append({
                "path": rel.replace(os.sep, "/"), "folder": folder.replace(os.sep, "/"), "name": stem,
                "ext": ext.lower().lstrip("."), "size": st.st_size, "mtime": int(st.st_mtime),
                "title": title, "author": author,
            })
            if len(items) >= MAX_ITEMS:
                return items
    return items


# ---- safe paths ---------------------------------------------------------------------------------------------

def resolve(rel):
    """A request's path, resolved under the library or the cache. Anything else (.., absolute, a symlink out)
    is refused."""
    if not isinstance(rel, str) or not rel or "\x00" in rel:
        raise ValueError("No path given")
    for base in (ROOT, CACHE):
        full = os.path.realpath(os.path.join(base, rel.lstrip("/")))
        if full.startswith(base + os.sep) and os.path.isfile(full):
            return full
    raise ValueError("That file isn't in the ebook library")


# ---- EPUB checks --------------------------------------------------------------------------------------------

NS = {
    "c": "urn:oasis:names:tc:opendocument:xmlns:container",
    "opf": "http://www.idpf.org/2007/opf",
    "dc": "http://purl.org/dc/elements/1.1/",
}


class _Text(HTMLParser):
    def __init__(self):
        super().__init__()
        self.parts, self._skip = [], 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head"):
            self._skip += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style", "head") and self._skip:
            self._skip -= 1
        if tag in ("p", "div", "br", "h1", "h2", "h3", "li"):
            self.parts.append("\n")

    def handle_data(self, d):
        if not self._skip:
            self.parts.append(d)


def html_text(raw):
    p = _Text()
    try:
        p.feed(raw.decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 - a malformed page still gives what it parsed
        pass
    return re.sub(r"[ \t\r\f\v]+", " ", "".join(p.parts)).strip()


def check_epub(path):
    """Structural check, lighter than epubcheck but catching what actually breaks a Kindle send: a broken zip,
    a missing/compressed mimetype, no OPF, an empty or dangling spine, no title/author, almost no text.
    Returns (check, meta) where meta holds title, author, cover bytes and a text sample."""
    problems, warnings = [], []
    meta = {"title": "", "author": "", "cover": None, "cover_type": "", "sample": ""}
    chars = chapters = 0
    try:
        z = zipfile.ZipFile(path)
    except zipfile.BadZipFile:
        return {"ok": False, "problems": ["Not a valid EPUB (the zip is broken)"], "warnings": [], "chars": 0, "chapters": 0}, meta
    with z:
        names = z.namelist()
        bad = z.testzip()
        if bad:
            problems.append(f"Damaged file inside the book: {bad}")
        if not names or names[0] != "mimetype":
            warnings.append("mimetype isn't the first entry (most readers cope)")
        try:
            if z.read("mimetype").strip() != b"application/epub+zip":
                problems.append("mimetype isn't application/epub+zip")
        except KeyError:
            problems.append("No mimetype file")
        try:
            container = ET.fromstring(z.read("META-INF/container.xml"))
            rootfile = container.find(".//c:rootfile", NS).get("full-path")
            opf = ET.fromstring(z.read(rootfile))
        except Exception as err:  # noqa: BLE001
            problems.append(f"Can't read the book's package file: {type(err).__name__}")
            return {"ok": False, "problems": problems, "warnings": warnings, "chars": 0, "chapters": 0}, meta
        base = os.path.dirname(rootfile)
        md = opf.find("opf:metadata", NS)
        if md is not None:
            t = md.find("dc:title", NS)
            meta["title"] = (t.text or "").strip() if t is not None else ""
            meta["author"] = ", ".join((c.text or "").strip() for c in md.findall("dc:creator", NS) if (c.text or "").strip())
        if not meta["title"]:
            problems.append("No title in the book's metadata")
        if not meta["author"]:
            warnings.append("No author in the book's metadata")
        manifest = {}
        cover_id = ""
        if md is not None:
            for m in md.findall("opf:meta", NS):
                if m.get("name") == "cover":
                    cover_id = m.get("content") or ""
        for item in opf.findall("opf:manifest/opf:item", NS):
            href = urllib.parse.unquote(item.get("href") or "")
            full = os.path.normpath(os.path.join(base, href)).replace(os.sep, "/") if base else href
            manifest[item.get("id")] = (full, item.get("media-type") or "", item.get("properties") or "")
            if "cover-image" in (item.get("properties") or ""):
                cover_id = item.get("id")
        if cover_id and cover_id in manifest and manifest[cover_id][0] in names:
            meta["cover"] = z.read(manifest[cover_id][0])
            meta["cover_type"] = manifest[cover_id][1] or "image/jpeg"
        else:
            warnings.append("No cover image (it shows as a plain title tile on the Kindle)")
        spine = [i.get("idref") for i in opf.findall("opf:spine/opf:itemref", NS)]
        if not spine:
            problems.append("The book has no reading order (empty spine)")
        sample = ""
        for idref in spine:
            entry = manifest.get(idref)
            if not entry:
                problems.append(f"Reading order points at a missing item ({idref})")
                continue
            if entry[0] not in names:
                problems.append(f"Missing file: {entry[0]}")
                continue
            text = html_text(z.read(entry[0]))
            chars += len(text)
            chapters += 1
            # The sample: the first stretch of real prose, skipping title pages and contents lists.
            if len(sample) < 400 and len(text) > 600:
                sample = text[:700]
        meta["sample"] = sample
        if chars < 2000:
            problems.append(f"Almost no text ({chars} characters) - probably the wrong file or a broken conversion")
    return {"ok": not problems, "problems": problems, "warnings": warnings, "chars": chars, "chapters": chapters}, meta


# ---- prepare (convert + check) ------------------------------------------------------------------------------

def cached_epub_for(src):
    st = os.stat(src)
    key = hashlib.sha1(f"{src}|{st.st_size}|{int(st.st_mtime)}".encode()).hexdigest()[:20]
    return os.path.join(CACHE, "converted", key + ".epub")


def to_epub(src):
    ext = os.path.splitext(src)[1].lower()
    if ext == ".epub":
        return src, False
    if ext not in CONVERTIBLE:
        raise ValueError(f"Can't send a .{ext.lstrip('.')} as a book; only EPUB, MOBI and AZW3 are handled")
    out = cached_epub_for(src)
    if os.path.isfile(out) and os.path.getsize(out) > 0:
        return out, True
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        tmp_out = os.path.join(tmp, "book.epub")
        env = dict(os.environ, QT_QPA_PLATFORM="offscreen")
        run = subprocess.run([CONVERT, src, tmp_out], capture_output=True, text=True, timeout=CONVERT_TIMEOUT, env=env)
        if run.returncode != 0 or not os.path.isfile(tmp_out):
            tail = (run.stderr or run.stdout or "").strip().splitlines()[-3:]
            raise RuntimeError("Conversion failed: " + " / ".join(tail))
        shutil.move(tmp_out, out)
    return out, True


def safe_filename(title, author):
    base = f"{title} - {author}" if author else title
    base = re.sub(r"[^\w\s.,'()&-]", "", base, flags=re.UNICODE).strip() or "book"
    return base[:120] + ".epub"


def prepare(rel):
    src = resolve(rel)
    epub, converted = to_epub(src)
    size = os.path.getsize(epub)
    if size > MAX_SEND_BYTES:
        raise ValueError(f"The EPUB is {size // 1048576} MB, over the {MAX_SEND_BYTES // 1048576} MB limit for sending")
    check, meta = check_epub(epub)
    with open(epub, "rb") as f:
        body = f.read()
    cover = meta["cover"] if meta["cover"] and len(meta["cover"]) < 3 * 1024 * 1024 else None
    return {
        "epub_b64": base64.b64encode(body).decode(), "filename": safe_filename(meta["title"] or os.path.splitext(os.path.basename(src))[0], meta["author"]),
        "size": size, "title": meta["title"], "author": meta["author"], "check": check, "sample": meta["sample"],
        "cover_b64": base64.b64encode(cover).decode() if cover else "", "cover_type": meta["cover_type"] if cover else "",
        "converted": converted, "source": rel,
    }


# ---- Project Gutenberg (public domain) ----------------------------------------------------------------------

def http_get(url, timeout=40):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        if not url.startswith("https://") or not r.geturl().startswith("https://"):
            raise ValueError("Refusing a non-HTTPS download")
        return r.read(60 * 1024 * 1024)


def free_search(q):
    q = (q or "").strip()
    if not q:
        raise ValueError("Search for a title or author")
    raw = http_get("https://gutendex.com/books/?search=" + urllib.parse.quote(q))
    out = []
    for b in (json.loads(raw).get("results") or [])[:12]:
        if "application/epub+zip" not in (b.get("formats") or {}):
            continue
        out.append({
            "id": b.get("id"), "title": b.get("title") or "", "languages": b.get("languages") or [],
            "authors": [a.get("name") for a in (b.get("authors") or []) if a.get("name")],
            "downloads": b.get("download_count") or 0,
        })
    return {"results": out}


def free_fetch(book_id):
    if not re.fullmatch(r"\d{1,7}", str(book_id or "")):
        raise ValueError("Not a Project Gutenberg book number")
    rel = f"gutenberg/pg{book_id}.epub"
    dest = os.path.join(CACHE, rel)
    if not os.path.isfile(dest):
        # The illustrated edition first; some (Treasure Island: 47 MB) are too big to send, so then the plain one.
        body = http_get(f"https://www.gutenberg.org/ebooks/{book_id}.epub3.images")
        if len(body) > MAX_SEND_BYTES:
            body = http_get(f"https://www.gutenberg.org/ebooks/{book_id}.epub.noimages")
        if not body.startswith(b"PK"):
            raise ValueError("Project Gutenberg didn't send an EPUB")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest + ".part", "wb") as f:
            f.write(body)
        os.replace(dest + ".part", dest)
    return prepare(rel)


# ---- HTTP ---------------------------------------------------------------------------------------------------

ROUTES = {
    "/index": lambda a: (lambda items: {"root": ROOT, "count": len(items), "items": items})(build_index()),
    "/prepare": lambda a: prepare(a.get("path")),
    "/free/search": lambda a: free_search(a.get("q")),
    "/free/fetch": lambda a: free_fetch(a.get("id")),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "ebooks/1.0"

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):  # noqa: N802 - http.server's naming
        if not TOKEN or not hmac.compare_digest(self.headers.get("X-Ebooks-Token", ""), TOKEN):
            return self._send(401, {"error": "Bad or missing token"})
        route = ROUTES.get(self.path.split("?")[0])
        if not route:
            return self._send(404, {"error": "Unknown endpoint"})
        try:
            length = min(int(self.headers.get("Content-Length") or 0), 64 * 1024)
            args = json.loads(self.rfile.read(length) or b"{}")
            if not isinstance(args, dict):
                raise ValueError("Expected a JSON object")
            self._send(200, route(args))
        except (ValueError, RuntimeError) as err:
            self._send(400, {"error": str(err)})
        except subprocess.TimeoutExpired:
            self._send(504, {"error": "Conversion took too long"})
        except Exception as err:  # noqa: BLE001 - one bad request never stops the service
            log(f"{self.path}: {type(err).__name__}: {err}")
            self._send(500, {"error": f"{type(err).__name__}: {err}"})

    def log_message(self, fmt, *args):
        log(f"{self.address_string()} {fmt % args}")


def main():
    if not TOKEN:
        sys.exit("Set EBOOKS_TOKEN (the same value as in the home agent's .env)")
    os.makedirs(CACHE, exist_ok=True)
    log(f"ebooks: library {ROOT}, cache {CACHE}, listening on :{PORT}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()


if __name__ == "__main__":
    main()
