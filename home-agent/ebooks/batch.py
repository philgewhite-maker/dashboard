"""One-off batch: turn a whole folder of ebooks into checked EPUBs with covers, ready for Send to Kindle.

Runs in the same image as ebooksvc.py but needs no token, no port and no home agent:

  docker run --rm -v <library>:/books:ro -v <output>:/out dashboard-ebooks python3 /app/batch.py --limit 5

The library is mounted read-only and never changed. In the output folder:
  ready/<folder>/       good EPUBs, same folders as the library
  check/<folder>/       converted, but the check found a problem
  duplicates/<folder>/  same title and author as a book already done (nothing is thrown away)
  report.html           every book with its cover, the ones needing a look first
  state.json            what's done, so a stopped run carries on where it left off

Covers: the one Apple's book store shows, when title and author both match; else the book's own; else Open Library's;
else a plain one with the title and author on it. The last two are marked in the report. The lookups send only the
title and author; --offline skips them.

--fixes <folder>: corrections checked by hand. fixes.json there maps a book's library path to any of:
  title, author, series, order   the right ones
  shown                          the title the Kindle shows, e.g. "Discworld 04: Mort", so a series sorts in order
  cover                          a picture in that folder's covers/ to use instead of the book's own
  ok                             looked at: ready even though the check finds almost no text (a book of pictures)
  same_as                        a poorer copy of that other path: noted, not converted
  skip                           why it is left out: not converted
"""
import argparse
import html
import json
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
import unicodedata
import urllib.parse

import ebooksvc as svc

META = os.environ.get("EBOOK_META", "ebook-meta")
ORDER = {"epub": 0, "azw3": 1, "azw": 2, "mobi": 3}  # best source first, so a duplicate is the poorer copy
SMALL_COVER = 300  # px wide; below this it looks poor on a Kindle
ENV = dict(os.environ, QT_QPA_PLATFORM="offscreen")


def norm(s):
    s = unicodedata.normalize("NFKD", str(s or "").lower())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[\W_]+", " ", s).strip()


def unknown(s):
    return norm(s) in ("", "unknown", "untitled")


def poor_title(s):
    return unknown(s) or "_" in s or bool(re.search(r"\.(mobi|azw3?|epub|docx?|html?)$", s, re.I))


def image_width(data):
    """Width in pixels of a JPEG or PNG; 0 if it can't be read."""
    if data[:8] == b"\x89PNG\r\n\x1a\n" and len(data) > 24:
        return struct.unpack(">I", data[16:20])[0]
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < len(data):
            if data[i] != 0xFF:
                i += 1
                continue
            m = data[i + 1]
            if m == 0xFF:
                i += 1
            elif 0xC0 <= m <= 0xCF and m not in (0xC4, 0xC8, 0xCC):
                return struct.unpack(">H", data[i + 7:i + 9])[0]
            elif m == 0x01 or 0xD0 <= m <= 0xD8:
                i += 2
            else:
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    return 0


def tool(args):
    run = subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace",
                         timeout=svc.CONVERT_TIMEOUT, env=ENV)
    out = f"{run.stdout or ''}\n{run.stderr or ''}"
    return run.returncode, out


def convert(src, dest, cover="", title="", author="", series="", order=""):
    args = [svc.CONVERT, src, dest]
    if cover:
        args += ["--cover", cover]
    if title:
        args += ["--title", title]
    if author:
        args += ["--authors", author]
    if series:
        args += ["--series", series]
        if order:
            args += ["--series-index", order]
    code, out = tool(args)
    if code != 0 or not os.path.isfile(dest):
        if "DRM" in out:
            raise RuntimeError("Copy-protected (DRM), so it can't be converted")
        raise RuntimeError("Conversion failed: " + " / ".join(out.strip().splitlines()[-2:]))


def own_cover(src, tmp):
    path = os.path.join(tmp, "own-cover.jpg")
    tool([META, src, f"--get-cover={path}"])
    return path if os.path.isfile(path) and os.path.getsize(path) > 0 else ""


def series_of(epub):
    """(series, number) from the book's own metadata; most MOBIs have none."""
    _, out = tool([META, epub])
    m = re.search(r"^Series\s*:\s*(.+?) #([\d.]+)\s*$", out, re.M)
    return (m.group(1), re.sub(r"\.0+$", "", m.group(2))) if m else ("", "")


def online_cover(title, author, tmp):
    """Open Library's cover, only when its title matches and an author's surname does too."""
    try:
        q = urllib.parse.urlencode({"title": title, "author": author, "limit": 5, "fields": "title,author_name,cover_i"})
        docs = json.loads(svc.http_get(f"https://openlibrary.org/search.json?{q}")).get("docs") or []
        mine = set(norm(author).split())
        for d in docs:
            theirs = {norm(a).split()[-1] for a in d.get("author_name") or [] if norm(a)}
            if d.get("cover_i") and norm(d.get("title")) == norm(title) and theirs & mine:
                raw = svc.http_get(f"https://covers.openlibrary.org/b/id/{int(d['cover_i'])}-L.jpg")
                if image_width(raw) >= SMALL_COVER:
                    path = os.path.join(tmp, "online-cover.jpg")
                    with open(path, "wb") as f:
                        f.write(raw)
                    return path
    except Exception as err:  # noqa: BLE001 - no cover online just means a plain one
        svc.log(f"  cover lookup: {type(err).__name__}: {err}")
    return ""


def free_path(folder, name):
    stem, ext = os.path.splitext(name)
    path, n = os.path.join(folder, name), 2
    while os.path.exists(path):
        path, n = os.path.join(folder, f"{stem} ({n}){ext}"), n + 1
    return path


def process(item, out, seen, offline, fix=None, fixes_dir=""):
    fix = fix or {}
    src = os.path.join(svc.ROOT, *item["path"].split("/"))
    notes = []
    with tempfile.TemporaryDirectory() as tmp:
        cover, cover_from = own_cover(src, tmp), "own"
        if fix.get("cover"):
            cover, cover_from = os.path.join(fixes_dir, "covers", os.path.basename(fix["cover"])), "chosen"
            if not os.path.isfile(cover):
                raise RuntimeError(f"The chosen cover {fix['cover']} is missing from the fixes folder")
        epub = os.path.join(tmp, "book.epub")
        convert(src, epub, cover, fix.get("shown") or fix.get("title", ""), fix.get("author", ""),
                fix.get("series", ""), fix.get("order", ""))
        _, meta = svc.check_epub(epub)
        title, author, redo = meta["title"], meta["author"], False
        if poor_title(title):
            title, redo = item["title"], True
            notes.append("Title taken from the file name")
        if unknown(author):
            author = item["author"]
            redo = redo or bool(author)
            notes.append("Author guessed from the file or folder name" if author else "No author")
        if not fix:
            tidy, shop = svc.tidy_title(title), b""
            if not offline:
                tidy, author, shop, swapped = svc.identify(title, author)
                if swapped:
                    notes.append("The file had the title and author swapped: fixed")
            redo = redo or tidy != title or bool(shop)
            title = tidy
            if shop:
                cover, cover_from = os.path.join(tmp, "shop-cover.jpg"), "shop"
                with open(cover, "wb") as f:
                    f.write(shop)
        if not cover:
            cover = "" if offline or not author else online_cover(title, author, tmp)
            cover_from = "online" if cover else "plain"
            notes.append("Cover found online: is it the right book?" if cover else "No cover found, so it has a plain one")
            redo = redo or bool(cover)
        if redo:
            os.remove(epub)
            convert(src, epub, cover, title, author, fix.get("series", ""), fix.get("order", ""))
        check, meta = svc.check_epub(epub)
        title, author = meta["title"] or title, meta["author"] or author
        # The dashboard gets the plain title; the one with the series in front is only for the Kindle's own list.
        file_title, title, author = title, fix.get("title") or title, fix.get("author") or author
        if fix.get("ok"):
            notes.append("A book of pictures, so the text size can't be changed")
        else:
            notes += check["problems"]
        if not meta["cover"]:
            notes.append("Still no cover")
        elif cover_from == "own" and 0 < image_width(meta["cover"]) < SMALL_COVER:
            notes.append(f"Small cover ({image_width(meta['cover'])} px wide)")
        key = f"{norm(title)}|{norm(author)}"
        good = (check["ok"] or fix.get("ok")) and bool(meta["cover"])
        duplicate = seen.get(key) if not unknown(author) else None
        if duplicate:
            notes.append(f"Same title and author as {duplicate}")
        kind = "duplicates" if duplicate else "ready" if good else "check"
        if kind == "ready":
            seen[key] = item["path"]
        folder = os.path.join(out, kind, *[p for p in item["folder"].split("/") if p != "."])
        os.makedirs(folder, exist_ok=True)
        dest = free_path(folder, svc.safe_filename(file_title, author))
        shutil.copyfile(epub, dest)
        thumb = ""
        if meta["cover"]:
            os.makedirs(os.path.join(out, "covers"), exist_ok=True)
            ext = ".png" if meta["cover"][:4] == b"\x89PNG" else ".jpg"
            thumb = "covers/" + os.path.basename(svc.cached_epub_for(src))[:-5] + ext
            with open(os.path.join(out, thumb), "wb") as f:
                f.write(meta["cover"])
        series, number = (fix.get("series", ""), fix.get("order", "")) if fix else series_of(epub)
        return {"kind": kind, "series": series, "series_order": number, "title": title, "author": author, "cover": cover_from, "thumb": thumb, "notes": notes, "same_as": duplicate or "",
                "out": os.path.relpath(dest, out).replace(os.sep, "/"), "size": os.path.getsize(dest)}


def write_report(out, state, skipped):
    rank = {"failed": 0, "check": 1, "duplicates": 2, "ready": 3}
    rows = sorted(state.items(), key=lambda kv: (rank[kv[1]["kind"]], not kv[1]["notes"], kv[0]))
    e = html.escape
    counts = {k: sum(r["kind"] == k for _, r in rows) for k in rank}
    look = sum(bool(r["notes"]) for _, r in rows)
    cards = []
    for path, r in rows:
        img = f'<img loading="lazy" src="{e(r["thumb"])}" alt="">' if r.get("thumb") else '<div class="none">No cover</div>'
        notes = "".join(f"<li>{e(n)}</li>" for n in r["notes"])
        cards.append(f'<div class="{"look" if r["notes"] else ""}">{img}<b>{e(r.get("title") or "")}</b><br>{e(r.get("author") or "")}'
                     f'<br><small>{e(r["kind"])} &middot; {e(path)}</small><ul>{notes}</ul></div>')
    other = "".join(f"<li>{e(s)}</li>" for s in skipped)
    page = f"""<!doctype html><html lang="en"><meta charset="utf-8"><title>Kindle books</title>
<style>body{{font:15px sans-serif;margin:20px;background:#fff;color:#222}}main{{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:16px}}
main>div{{border:1px solid #ccc;padding:8px;overflow-wrap:anywhere}}main>.look{{border:2px solid #c60}}img,.none{{width:100%;height:220px;object-fit:contain;background:#eee}}ul{{padding-left:18px;color:#a40}}small{{color:#666}}</style>
<h1>Kindle books</h1><p>{counts["ready"]} ready, {counts["check"]} to check, {counts["duplicates"]} duplicates, {counts["failed"]} failed. {look} have a note (orange), and those come first in each group.</p>
<main>{"".join(cards)}</main>{"<h2>Not converted</h2><ul>" + other + "</ul>" if other else ""}</html>"""
    with open(os.path.join(out, "report.html"), "w", encoding="utf-8") as f:
        f.write(page)
    return counts


def save(path, state):
    with open(path + ".part", "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=1)
    os.replace(path + ".part", path)


def main():
    ap = argparse.ArgumentParser(description="Convert a folder of ebooks to checked EPUBs with covers")
    ap.add_argument("--out", default="/out")
    ap.add_argument("--only", default="", help="just this folder of the library")
    ap.add_argument("--limit", type=int, default=0, help="stop after this many books (for a test)")
    ap.add_argument("--offline", action="store_true", help="don't look for missing covers online")
    ap.add_argument("--fixes", default="", help="folder with fixes.json and covers/ (see above)")
    a = ap.parse_args()
    os.umask(0)  # so the books can be moved or deleted over the network share, not only by this container's user
    fixes = {}
    if a.fixes:
        with open(os.path.join(a.fixes, "fixes.json"), encoding="utf-8") as f:
            fixes = json.load(f)
    items = svc.build_index()
    if a.only:
        want = a.only.strip("/")
        items = [i for i in items if i["folder"] == want or i["folder"].startswith(want + "/")]
    skipped = [i["path"] for i in items if i["ext"] not in ORDER]
    todo = sorted((i for i in items if i["ext"] in ORDER), key=lambda i: (ORDER[i["ext"]], i["path"]))
    dropped = [i["path"] for i in todo if fixes.get(i["path"], {}).get("skip")]
    skipped += [f"{p} - {fixes[p]['skip']}" for p in dropped]
    todo = [i for i in todo if i["path"] not in dropped]
    state_path = os.path.join(a.out, "state.json")
    state = {}
    if os.path.isfile(state_path):
        with open(state_path, encoding="utf-8") as f:
            state = json.load(f)
    seen = {f"{norm(r['title'])}|{norm(r['author'])}": p for p, r in state.items() if r["kind"] == "ready"}
    # A failed book is tried again; anything else counts as done while its EPUB is still there.
    copies = [i for i in todo if fixes.get(i["path"], {}).get("same_as")]
    for i in copies:
        f = fixes[i["path"]]
        state[i["path"]] = {"kind": "duplicates", "title": f["title"], "author": f["author"], "series": f.get("series", ""),
                            "series_order": f.get("order", ""), "cover": "", "thumb": "", "out": "", "size": 0,
                            "notes": [f"A poorer copy of {f['same_as']}, so not converted"], "same_as": f["same_as"]}
    todo = [i for i in todo if i not in copies]
    left = [i for i in todo if not (state.get(i["path"], {}).get("out") and os.path.isfile(os.path.join(a.out, state[i["path"]]["out"])))]
    svc.log(f"{len(todo)} books, {len(todo) - len(left)} already done, {len(copies)} duplicates, {len(skipped)} left out")
    if a.limit:
        left = left[::max(1, len(left) // a.limit)][:a.limit]  # spread across the file types and folders
    for n, item in enumerate(left, 1):
        start = time.time()
        # A book redone because its EPUB was deleted must not count as a duplicate of itself.
        seen = {k: p for k, p in seen.items() if p != item["path"]}
        try:
            r = process(item, a.out, seen, a.offline, fixes.get(item["path"]), a.fixes)
        except Exception as err:  # noqa: BLE001 - one bad book never stops the run
            r = {"kind": "failed", "title": item["title"], "author": item["author"], "cover": "", "thumb": "",
                 "notes": [str(err) or type(err).__name__], "out": "", "size": 0}
        state[item["path"]] = r
        save(state_path, state)
        svc.log(f"[{n}/{len(left)}] {r['kind']}: {item['path']} ({time.time() - start:.0f}s){' - ' + '; '.join(r['notes']) if r['notes'] else ''}")
    counts = write_report(a.out, state, skipped)
    svc.log("Finished: " + ", ".join(f"{v} {k}" for k, v in counts.items()) + ". Open report.html in the output folder.")


if __name__ == "__main__":
    main()
