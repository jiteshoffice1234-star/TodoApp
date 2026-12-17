#!/usr/bin/env python3
"""Generate the daily-changes webapp (docs/index.html + docs/changelog.html).

Reads the full git history, groups commits by day (IST), and renders a
self-contained dark page Jitesh can open any time to see what changed.
The nightly improvement runs regenerate and push this after every batch.
"""
import html
import os
import re
import subprocess
from datetime import datetime, timezone, timedelta

REPO = "https://github.com/jiteshoffice1234-star/TodoApp"
ENV = dict(os.environ, TZ="Asia/Kolkata")

def git(*args):
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True, env=ENV).stdout

raw = git("log", "--pretty=format:%H%x1f%ad%x1f%an%x1f%s%x1f%b%x1e",
          "--date=format-local:%Y-%m-%d|%H:%M")

days = {}
order = []
total_files = 0
for rec in raw.split("\x1e"):
    rec = rec.strip("\n")
    if not rec.strip():
        continue
    sha, ad, author, subj, body = rec.split("\x1f", 4)
    date, hhmm = ad.strip().split("|", 1)
    shortstat = git("show", "--shortstat", "--format=", sha).strip()
    m = re.search(r"(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?", shortstat)
    nf = int(m.group(1)) if m else 0
    ins = int(m.group(2)) if m and m.group(2) else 0
    dele = int(m.group(3)) if m and m.group(3) else 0
    total_files += nf
    lines = [l.strip() for l in body.strip().splitlines() if l.strip()]
    blurb = "\n".join(lines[:2])[:300]
    if date not in days:
        days[date] = []
        order.append(date)
    days[date].append({
        "sha": sha, "time": hhmm, "author": author.strip(),
        "subj": subj.strip(), "blurb": blurb, "nf": nf, "ins": ins, "del": dele,
    })

total = sum(len(v) for v in days.values())
now = datetime.now(timezone(timedelta(hours=5, minutes=30))).strftime("%d %b %Y, %I:%M %p IST")

def esc(s):
    return html.escape(s, quote=False)

day_blocks = []
for date in order:
    items = days[date]
    d = datetime.strptime(date, "%Y-%m-%d")
    label = d.strftime("%A, %d %B %Y")
    cards = []
    for c in items:
        blurb = ("\n" + esc(c["blurb"])) if c["blurb"] else ""
        cards.append(
            '<div class="c"><div class="row">'
            f'<a class="sha" href="{REPO}/commit/{c["sha"]}">{c["sha"][:7]}</a>'
            f'<span class="who">{esc(c["time"])} IST · {esc(c["author"])}</span></div>'
            f"<h3>{esc(c['subj'])}</h3><p>{blurb}</p>"
            f'<div class="files">{c["nf"]} file{"s" if c["nf"] != 1 else ""} · +{c["ins"]} −{c["del"]}</div></div>'
        )
    day_blocks.append(
        f'<section class="day"><h2>{esc(label)} <span class="n">{len(items)} changes</span></h2>'
        + "".join(cards) + "</section>"
    )

page = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TodoApp · daily changes</title>
<style>
:root{color-scheme:dark}
*{margin:0;box-sizing:border-box}
body{background:#0e0e12;color:#e8e8ee;font:15px/1.55 -apple-system,'Segoe UI',system-ui,sans-serif;padding-bottom:64px}
header{position:sticky;top:0;background:rgba(14,14,18,.93);backdrop-filter:blur(10px);border-bottom:1px solid #23232b;padding:18px 20px 14px;max-width:760px;margin:0 auto;z-index:2}
h1{font-size:20px;font-weight:700;letter-spacing:-.3px}
.sub{color:#9a9aa8;font-size:13px;margin-top:3px}
.stats{display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;font-size:13px;color:#c8c8d4}
.stats b{color:#fff;font-weight:700}
main{max-width:760px;margin:0 auto;padding:4px 20px}
.day{margin-top:26px}
.day h2{font-size:13px;font-weight:700;color:#9a9aa8;text-transform:uppercase;letter-spacing:1.2px;display:flex;align-items:center;gap:10px}
.day h2 .n{background:#1d1d26;border:1px solid #2b2b36;color:#d5d5e2;border-radius:99px;padding:1px 9px;font-size:11px;letter-spacing:0;text-transform:none}
.c{background:#16161d;border:1px solid #23232b;border-radius:14px;padding:14px 16px;margin-top:10px}
.c .row{display:flex;gap:10px;align-items:baseline;flex-wrap:wrap}
.c a.sha{font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;color:#ff5c5c;text-decoration:none;background:#1d1114;border:1px solid #3a2024;border-radius:7px;padding:2px 7px}
.c a.sha:hover{background:#2a161a}
.c .who{color:#8f8f9e;font-size:12px}
.c h3{font-size:15px;font-weight:600;margin-top:7px;letter-spacing:-.1px}
.c p{color:#a8a8b6;font-size:13.5px;margin-top:5px;white-space:pre-line}
.c .files{color:#7d7d8c;font-size:12px;margin-top:8px}
footer{max-width:760px;margin:30px auto 0;padding:0 20px;color:#6d6d7c;font-size:12px}
footer a{color:#8f8f9e}
</style></head><body>
<header><h1>TodoApp · daily changes</h1><div style="margin-top:6px;font-size:13px"><a style="color:#7aa2ff" href="todo.html">Open the app &rarr;</a></div>
<div class="sub">Every change lands on master the same night it is made. This page regenerates automatically after each nightly run.</div>
<div class="stats"><span><b>__TOTAL__</b> commits</span><span><b>__DAYCOUNT__</b> days</span><span><b>__FILES__</b> file changes</span><span>updated __NOW__</span></div></header>
<main>
__DAYSHTML__
</main>
<footer>Generated from git history · <a href="__REPO__">github.com/jiteshoffice1234-star/TodoApp</a></footer>
</body></html>
"""
page = (page.replace("__TOTAL__", str(total)).replace("__DAYCOUNT__", str(len(days)))
            .replace("__FILES__", str(total_files)).replace("__NOW__", esc(now))
            .replace("__DAYSHTML__", "\n".join(day_blocks)).replace("__REPO__", REPO))

os.makedirs("docs", exist_ok=True)
for name in ("docs/index.html", "docs/changelog.html"):
    with open(name, "w", encoding="utf-8") as f:
        f.write(page)
print(f"generated: {total} commits across {len(days)} days, {total_files} file changes")
