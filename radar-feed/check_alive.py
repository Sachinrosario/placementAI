"""Daily check: is each posting the feed found in the last 21 days still open?

Reads the job page itself on the job site (free, no credits):
  LinkedIn  - the public job page; "No longer accepting applications" = closed
  Naukri    - the job API Naukri's own site uses; gone = closed
  others    - the link; 404/410 or "expired / no longer available" text = closed
Anything unclear stays "unknown" and is never archived.
Writes radar-feed/alive.csv (url, status, checked) for the radar to read.
"""
import csv
import json
import os
import random
import re
import time
from datetime import datetime, timedelta, timezone

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
IST = timezone(timedelta(hours=5, minutes=30))
TODAY = datetime.now(IST).date()
WINDOW = 21            # check postings first seen in the last 21 days
RECHECK = 2            # re-check an open posting every 2 days
SITES = set(os.environ.get("CHECK_SITES", "linkedin,other").split(","))   # Naukri times out and Indeed refuses (401) from GitHub
CAP = int(os.environ.get("CHECK_CAP", "600"))
BUDGET = int(os.environ.get("CHECK_MINUTES", "30")) * 60   # stop and save before the step time limit
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")
CLOSED_TEXT = re.compile(r"no longer accepting applications|this job has expired|job (?:is )?no longer available|"
                         r"position has been filled|job has been removed|posting has expired|job not found", re.I)


def load(name, default):
    try:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(name, data):
    with open(os.path.join(HERE, name), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=0)


def site_of(url):
    u = url.lower()
    return "linkedin" if "linkedin.com" in u else "naukri" if "naukri.com" in u else "indeed" if "indeed." in u else "other"


S = requests.Session()
S.headers.update({"User-Agent": UA, "Accept-Language": "en-IN,en;q=0.9"})


def check_linkedin(url):
    m = re.search(r"(\d{8,})", url)
    if not m:
        return "unknown", "no id"
    r = S.get(f"https://www.linkedin.com/jobs/view/{m.group(1)}", timeout=12, allow_redirects=True)
    path = requests.utils.urlparse(r.url).path
    if r.status_code in (404, 410):
        return "closed", str(r.status_code)
    if r.status_code == 429:
        return "blocked", "429"
    if r.status_code != 200:
        return "unknown", str(r.status_code)
    if "authwall" in path or "login" in path or "checkpoint" in path:
        return "blocked", "authwall"
    if not path.startswith("/jobs/view/"):
        return ("closed", "redirect " + path[:40]) if path.startswith("/jobs") else ("unknown", "redirect " + path[:40])
    if re.search(r"closed-job|No longer accepting applications", r.text, re.I):
        return "closed", "not accepting"
    if "show-more-less-html" in r.text or "top-card-layout" in r.text:
        return "open", "page ok"
    return "unknown", "no job markup"


def check_naukri(url):
    m = re.search(r"-(\d{9,})(?:\?|$)", url)
    if not m:
        return check_other(url)
    from jobspy.naukri.constant import job_page_headers
    from jobspy.naukri.util import generate_nkparam
    jid = m.group(1)
    r = S.get(f"https://www.naukri.com/jobapi/v4/job/{jid}", timeout=12,
              headers=job_page_headers | {"nkparam": generate_nkparam(jid), "Accept": "application/json"})
    if r.status_code in (404, 410):
        return "closed", str(r.status_code)
    if r.status_code in (403, 406, 429):
        return "blocked", str(r.status_code)
    if r.status_code != 200:
        return "unknown", str(r.status_code)
    try:
        d = r.json()
    except ValueError:
        return "unknown", "not json"
    jd = d.get("jobDetails")
    if jd:
        if jd.get("isExpired") or jd.get("expired") or str(jd.get("jobStatus", "")).lower() in ("expired", "closed", "inactive"):
            return "closed", "expired flag"
        return "open", "api ok"
    msg = json.dumps(d)[:200]
    if CLOSED_TEXT.search(msg) or re.search(r"expired|not\s*found|inactive", msg, re.I):
        return "closed", msg[:60]
    return "unknown", msg[:60]


def check_other(url):
    r = S.get(url, timeout=12, allow_redirects=True)
    if r.status_code in (404, 410):
        return "closed", str(r.status_code)
    if r.status_code in (403, 429, 503):
        return "blocked", str(r.status_code)
    if r.status_code != 200:
        return "unknown", str(r.status_code)
    if CLOSED_TEXT.search(r.text[:300000]):
        return "closed", "closed text"
    return "unknown", "page ok"   # a page that loads is not proof the job is open


CHECK = {"linkedin": check_linkedin, "naukri": check_naukri, "indeed": check_other, "other": check_other}


def main():
    track = load("track.json", {})
    seen = load("seen.json", {})
    for k, day in seen.items():               # every link the feed has kept
        if "://" in k and k not in track:
            track[k] = {"first": day, "site": site_of(k)}
    start = (TODAY - timedelta(days=WINDOW)).isoformat()
    track = {u: t for u, t in track.items() if t.get("first", "") >= (TODAY - timedelta(days=45)).isoformat()}
    recheck = (TODAY - timedelta(days=RECHECK)).isoformat()
    todo = [u for u, t in track.items() if t["site"] in SITES and t["first"] >= start and t.get("status") != "closed"
            and (not t.get("checked") or t["checked"] <= recheck)]
    todo.sort(key=lambda u: track[u]["first"], reverse=True)   # newest postings first
    todo.sort(key=lambda u: track[u].get("checked", ""))       # never-checked before re-checks
    todo = todo[:CAP]
    stats, blocked, whys = {}, {}, {}
    t0 = time.time()
    for i, u in enumerate(todo):
        if time.time() - t0 > BUDGET:
            print("time budget reached; saving", flush=True)
            break
        t = track[u]
        site = t["site"]
        if blocked.get(site, 0) >= 10:
            continue
        try:
            st, why = CHECK[site](u)
        except Exception as e:   # network trouble: count as refused, leave it for tomorrow
            st, why = "blocked", type(e).__name__
        s = stats.setdefault(site, {})
        s[st] = s.get(st, 0) + 1
        if st == "blocked":
            blocked[site] = blocked.get(site, 0) + 1
            time.sleep(30)          # site asked us to slow down
            continue
        blocked[site] = 0
        wk = site + " " + st + ": " + str(why)[:40]
        whys[wk] = whys.get(wk, 0) + 1
        t.update(status=st, why=why, checked=TODAY.isoformat())
        time.sleep(random.uniform(1.0, 2.5))
        if i % 50 == 0:
            print(f"{i}/{len(todo)} {stats}", flush=True)
            write_out(track, stats, whys)
    write_out(track, stats, whys)


def write_out(track, stats, whys):
    with open(os.path.join(HERE, "alive.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["alive_url", "alive_status", "alive_checked"])
        for u, t in sorted(track.items(), key=lambda x: x[1].get("checked", ""), reverse=True):
            if t.get("checked"):
                w.writerow([u, t.get("status", ""), t["checked"]])
    save("track.json", track)
    st = load("status.json", {})
    st["alive_check"] = {"run_at": datetime.now(IST).isoformat(timespec="minutes"), "checked": stats, "reasons": dict(sorted(whys.items(), key=lambda x: -x[1])[:25]),
                         "tracked": len(track), "closed_total": sum(1 for t in track.values() if t.get("status") == "closed")}
    save("status.json", st)
    print(json.dumps(st["alive_check"], indent=1))


if __name__ == "__main__":
    main()
