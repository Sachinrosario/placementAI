"""Companies' own job boards (Greenhouse, Lever, Ashby, SmartRecruiters).

These four systems publish each company's open jobs as a free public list. Many
companies post there before (or instead of) Indeed, LinkedIn or Naukri.

companies.json  - names to try (edit freely; one name per line in the list)
boards.json     - the boards found for them (rebuilt every Monday, or when DISCOVER=yes)
Only Bengaluru, Karnataka and India-remote jobs are kept.
"""
import json
import os
import re
import time
from datetime import datetime, timedelta, timezone

import requests

HERE = os.path.dirname(os.path.abspath(__file__))
IST = timezone(timedelta(hours=5, minutes=30))
S = requests.Session()
S.headers.update({"User-Agent": "Mozilla/5.0 (radar-feed; Surana College placement cell)", "Accept": "application/json"})
PLACE = re.compile(r"bengaluru|bangalore|karnataka", re.I)
INDIA_REMOTE = re.compile(r"(remote|anywhere|work from home).{0,30}india|india.{0,30}(remote|anywhere)", re.I)


def _get(url, **kw):
    try:
        r = S.get(url, timeout=15, **kw)
        if r.status_code != 200:
            return None
        return r.json()
    except Exception:
        return None


def slugs(name):
    n = name.strip()
    low = re.sub(r"[^a-z0-9]", "", n.lower())
    dash = re.sub(r"[^a-z0-9]+", "-", n.lower()).strip("-")
    out = []
    for s in (low, dash, n.replace(" ", ""), n.replace(" ", "").capitalize()):
        if s and s not in out:
            out.append(s)
    return out


def probe(name):
    """Which board answers for this company name, and with how many jobs."""
    for s in slugs(name):
        d = _get(f"https://boards-api.greenhouse.io/v1/boards/{s}/jobs")
        if d and d.get("jobs"):
            return {"ats": "greenhouse", "token": s, "name": name, "jobs": len(d["jobs"])}
        d = _get(f"https://api.lever.co/v0/postings/{s}?mode=json&limit=200")
        if isinstance(d, list) and d:
            return {"ats": "lever", "token": s, "name": name, "jobs": len(d)}
        d = _get(f"https://api.ashbyhq.com/posting-api/job-board/{s}")
        if d and d.get("jobs"):
            return {"ats": "ashby", "token": s, "name": name, "jobs": len(d["jobs"])}
        d = _get(f"https://api.smartrecruiters.com/v1/companies/{s}/postings?limit=1")
        if d and d.get("totalFound"):
            return {"ats": "smartrecruiters", "token": s, "name": name, "jobs": d["totalFound"]}
        time.sleep(0.3)
    return None


def load(name, default):
    try:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def discover(log):
    names = load("companies.json", [])
    found = {}
    for i, n in enumerate(names):
        b = probe(n)
        if b:
            found[n] = b
        if i % 20 == 0:
            log(f"boards: probed {i + 1}/{len(names)}, found {len(found)}")
    with open(os.path.join(HERE, "boards.json"), "w", encoding="utf-8") as f:
        json.dump({"built": datetime.now(IST).date().isoformat(), "boards": found}, f, indent=1)
    log(f"boards: {len(found)} of {len(names)} companies have a public board")
    return found


def _local(loc):
    return bool(PLACE.search(loc or "") or INDIA_REMOTE.search(loc or ""))


def jobs_of(b):
    ats, t, name = b["ats"], b["token"], b["name"]
    rows = []
    if ats == "greenhouse":
        d = _get(f"https://boards-api.greenhouse.io/v1/boards/{t}/jobs?content=true") or {}
        for j in d.get("jobs", []):
            loc = (j.get("location") or {}).get("name", "")
            if _local(loc):
                rows.append(dict(title=j.get("title"), company=name, location=loc, job_url=j.get("absolute_url"),
                                 date_posted=str(j.get("updated_at", ""))[:10], description=re.sub(r"<[^>]+>|&\w+;", " ", j.get("content") or "")))
    elif ats == "lever":
        d = _get(f"https://api.lever.co/v0/postings/{t}?mode=json") or []
        for j in d:
            cat = j.get("categories") or {}
            loc = cat.get("location", "") + " " + " ".join(cat.get("allLocations") or [])
            if _local(loc):
                rows.append(dict(title=j.get("text"), company=name, location=cat.get("location", ""), job_url=j.get("hostedUrl"),
                                 date_posted=datetime.fromtimestamp((j.get("createdAt") or 0) / 1000, IST).date().isoformat(),
                                 job_type=cat.get("commitment", ""), description=j.get("descriptionPlain") or ""))
    elif ats == "ashby":
        d = _get(f"https://api.ashbyhq.com/posting-api/job-board/{t}") or {}
        for j in d.get("jobs", []):
            loc = (j.get("location") or "") + " " + " ".join(x.get("location", "") for x in (j.get("secondaryLocations") or []))
            if j.get("isRemote") and re.search(r"india", loc, re.I):
                loc = loc + " remote india"
            if _local(loc):
                rows.append(dict(title=j.get("title"), company=name, location=j.get("location", ""), job_url=j.get("jobUrl"),
                                 date_posted=str(j.get("publishedAt", ""))[:10], job_type=j.get("employmentType", ""),
                                 description=j.get("descriptionPlain") or ""))
    elif ats == "smartrecruiters":
        off = 0
        while off < 1000:
            d = _get(f"https://api.smartrecruiters.com/v1/companies/{t}/postings?country=in&limit=100&offset={off}") or {}
            for j in d.get("content", []):
                l = j.get("location") or {}
                loc = ", ".join(x for x in (l.get("city"), l.get("region"), l.get("country")) if x)
                if l.get("remote"):
                    loc += " remote india"
                if _local(loc):
                    rows.append(dict(title=j.get("name"), company=name, location=loc,
                                     job_url=f"https://jobs.smartrecruiters.com/{t}/{j.get('id')}",
                                     date_posted=str(j.get("releasedDate", ""))[:10],
                                     job_type=(j.get("typeOfEmployment") or {}).get("label", "")))
            off += 100
            if off >= (d.get("totalFound") or 0):
                break
    rows = [r for r in rows if not re.search(r"\b(II|III|IV|staff|senior|sr|lead|principal|manager|director|head|architect|consultant|specialist 2|engineer 2|expert)\b|\d+\s*\+?\s*(?:to|-|–)?\s*\d*\s*\+?\s*(?:yrs?|years?|y)\b", r.get("title") or "", re.I)]
    for r in rows:
        r["site"] = "company board (" + ats + ")"
    return [r for r in rows if r.get("title") and r.get("job_url")]


def board_rows(today, log):
    data = load("boards.json", {})
    if os.environ.get("DISCOVER") == "yes" or not data.get("boards") or today.weekday() == 0 and data.get("built") != today.isoformat():
        boards = discover(log)
    else:
        boards = data["boards"]
    out = []
    for b in boards.values():
        try:
            got = jobs_of(b)
        except Exception as e:
            log(f"boards: {b['name']} failed ({type(e).__name__})")
            continue
        out.extend(got)
        time.sleep(0.5)
    log(f"boards: {len(out)} Bengaluru/India-remote jobs from {len(boards)} company boards")
    return out
