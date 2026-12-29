"""Daily fresher job search for the Freshers Placement Radar (Surana College, Peenya).

Runs on GitHub Actions every morning. Uses JobSpy (free, open source) to search
Indeed, LinkedIn and Naukri for Bengaluru fresher jobs and internships,
then writes radar-feed/jobs.csv, which the radar reads through a Google Sheet.

Only postings first seen in the last 7 days are kept in jobs.csv, so the radar
never re-reads old jobs and nothing is searched twice in a day.
"""
import csv
import json
import os
import random
import re
import sys
import time
from datetime import datetime, timedelta, timezone

from jobspy import scrape_jobs
from boards import board_rows
from learn import Learner, degree_of

HERE = os.path.dirname(os.path.abspath(__file__))
IST = timezone(timedelta(hours=5, minutes=30))
TODAY = datetime.now(IST).date()
KEEP_DAYS = 7          # jobs.csv holds postings first seen in the last 7 days
SEEN_DAYS = 45         # remember links this long so reposts are not counted as new
PER_SITE = int(os.environ.get("PER_SITE", "25"))
HOURS_OLD = int(os.environ.get("HOURS_OLD", "72"))
SITES = [s for s in os.environ.get("SITES", "indeed,linkedin,naukri").split(",")
         if s in ("indeed", "linkedin", "naukri", "google", "glassdoor")]   # "none" = company boards only
DESC_MAX = 2000

COLUMNS = ["first_seen", "title", "company", "location", "job_url", "date_posted", "job_type",
           "salary", "site", "stream", "query", "description",
           "emails", "company_url", "company_description", "job_level", "experience_range", "skills",
           "company_industry", "job_function", "vacancy_count"]

SENIOR = re.compile(r"\b(senior|sr\.?|lead|principal|head|director|architect|vp|avp|"
                    r"manager(?!\s*trainee)|supervisor|expert)\b", re.I)
EXP = re.compile(r"(\d{1,2})\s*(?:\+|-|to|–)?\s*(?:\d{1,2})?\s*\+?\s*(?:years?|yrs?)", re.I)
NAUKRI_EXP = re.compile(r"-(\d+)-to-\d+-years")
LOCAL = re.compile(r"bengaluru|bangalore|karnataka|remote|work from home|wfh|^india$|anywhere", re.I)


def log(*a):
    print(*a, flush=True)


def load_json(name, default):
    try:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save_json(name, data):
    with open(os.path.join(HERE, name), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)


def clean(v, limit=None):
    if v is None:
        return ""
    s = str(v)
    if s.lower() in ("nan", "none", "nat"):
        return ""
    s = re.sub(r"\s+", " ", s).strip()
    return s[:limit] if limit else s


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def too_senior(title, desc, url=""):
    if SENIOR.search(title or ""):
        return True
    m = NAUKRI_EXP.search(url or "")          # Naukri links carry the experience band
    if m and int(m.group(1)) >= 2:
        return True
    m = EXP.search(desc or "")
    return bool(m and int(m.group(1)) >= 3)


def salary_of(r):
    def num(v):
        v = clean(v)
        try:
            return str(int(float(v))) if v else ""
        except ValueError:
            return v
    lo, hi = num(r.get("min_amount")), num(r.get("max_amount"))
    cur, per = clean(r.get("currency")), clean(r.get("interval"))
    if not lo and not hi:
        return ""
    band = lo if lo == hi or not hi else (lo + "-" + hi if lo else hi)
    return " ".join(x for x in (cur, band, per) if x)


DETAIL_SITES = {"naukri", "linkedin"}   # fetch full posting text (needed for the degree check)


def search(site, q):
    remote = bool(q.get("remote"))
    term = q["q"]
    args = dict(site_name=[site], search_term=term, results_wanted=PER_SITE,
                description_format="markdown", verbose=0)
    if site == "google":
        args["google_search_term"] = term + (" remote jobs in India since yesterday" if remote
                                             else " jobs near Bengaluru, Karnataka since yesterday")
    if site in ("indeed", "glassdoor"):
        args["country_indeed"] = "India"
    args["location"] = "India" if remote else "Bengaluru, Karnataka"
    if remote:
        args["is_remote"] = True
        if site != "indeed":
            args["hours_old"] = HOURS_OLD
    else:
        args["hours_old"] = HOURS_OLD
    if site in DETAIL_SITES:
        try:
            df = scrape_jobs(fetch_description=True, **args)
            return [] if df is None else df.to_dict("records")
        except Exception as e:  # detail pages refused: stop asking for them today
            log(f"[{site}] full text refused ({clean(e, 120)}); continuing without it")
            DETAIL_SITES.discard(site)
            time.sleep(10)
    df = scrape_jobs(**args)
    return [] if df is None else df.to_dict("records")


def main():
    queries = load_json("queries.json", [])
    seen = load_json("seen.json", {})
    recent = load_json("recent.json", [])
    status = {"run_at": datetime.now(IST).isoformat(timespec="minutes"), "sites": {}, "queries": len(queries)}
    for s in SITES:
        status["sites"][s] = {"calls": 0, "found": 0, "errors": 0, "last_error": ""}

    keys_recent = {r["_key"] for r in recent}
    learner = Learner(TODAY)
    queries, resting = learner.plan(queries)
    all_queries = load_json("queries.json", [])
    status["resting"] = resting
    start_len = len(recent)
    new_rows = 0
    blocked = {s: 0 for s in SITES}
    for qi, q in enumerate(queries):
        for site in SITES:
            if blocked[site] >= 3:          # site keeps refusing today: stop asking it
                continue
            st = status["sites"][site]
            st["calls"] += 1
            try:
                rows = search(site, q)
                blocked[site] = 0
            except Exception as e:  # one site failing must not stop the others
                st["errors"] += 1
                st["last_error"] = clean(e, 200)
                blocked[site] += 1
                log(f"[{site}] {q['q']}: error {st['last_error']}")
                time.sleep(10)
                continue
            st["found"] += len(rows)
            before = len(recent)
            got = take(rows, q, site, seen, keys_recent, recent)
            new_rows += got
            learner.note(q, len(rows), sum(1 for r in recent[before:] if degree_of(r["title"])))
            time.sleep(random.uniform(4, 8))   # be gentle so sites do not block us
        log(f"done {qi + 1}/{len(queries)}: {q['q']}  (new so far {new_rows})")

    # companies' own job boards (Greenhouse, Lever, Ashby, SmartRecruiters)
    if os.environ.get("BOARDS", "yes") == "yes":
        try:
            brows = board_rows(TODAY, log)
            nb = take(brows, {"q": "company board"}, "company board", seen, keys_recent, recent)
            new_rows += nb
            status["boards"] = {"found": len(brows), "new": nb}
        except Exception as e:
            log(f"boards failed: {clean(e, 200)}")
            status["boards"] = {"error": clean(e, 200)}
    try:
        status["learning"] = learner.close(all_queries, recent[start_len:])
    except Exception as e:
        log(f"learning failed: {clean(e, 200)}")
    finish(recent, seen, status, new_rows)


def take(rows, q, site, seen, keys_recent, recent):
    new_rows = 0
    if True:
            for r in rows:
                title, company = clean(r.get("title")), clean(r.get("company"))
                url = clean(r.get("job_url_direct")) or clean(r.get("job_url"))
                if not title or not company or not url:
                    continue
                desc = clean(r.get("description"))
                loc = clean(r.get("location"))
                if q.get("remote") and not loc:
                    loc = "Remote"
                if loc and not LOCAL.search(loc):   # remote searches too: a Gurugram office job is not remote
                    continue
                if too_senior(title, desc, url):
                    continue
                key = norm(title) + "|" + norm(company)
                if url in seen or key in seen or key in keys_recent:
                    seen[url] = seen.get(url) or TODAY.isoformat()
                    continue
                seen[url] = seen[key] = TODAY.isoformat()
                keys_recent.add(key)
                jt = clean(r.get("job_type")).lower()
                if re.search(r"intern", title, re.I) or q["q"] == "internship":
                    jt = "internship"
                recent.append({
                    "_key": key, "first_seen": TODAY.isoformat(), "title": title, "company": company,
                    "location": loc, "job_url": url, "date_posted": clean(r.get("date_posted"))[:10],
                    "job_type": jt, "salary": salary_of(r), "site": clean(r.get("site")) or site,
                    "stream": q.get("s", ""), "query": q["q"], "description": desc[:DESC_MAX],
                    "emails": clean(r.get("emails"), 200), "company_url": clean(r.get("company_url_direct")) or clean(r.get("company_url")),
                    "company_description": clean(r.get("company_description"), 400),
                    "job_level": clean(r.get("job_level"), 60), "experience_range": clean(r.get("experience_range"), 60),
                    "skills": clean(r.get("skills"), 250), "company_industry": clean(r.get("company_industry"), 100),
                    "job_function": clean(r.get("job_function"), 100), "vacancy_count": clean(r.get("vacancy_count"), 20),
                })
                new_rows += 1
    return new_rows


def finish(recent, seen, status, new_rows):
    cutoff = (TODAY - timedelta(days=KEEP_DAYS)).isoformat()
    recent = [r for r in recent if r["first_seen"] >= cutoff
              and not too_senior(r["title"], r.get("description", ""), r["job_url"])]
    recent.sort(key=lambda r: (r["first_seen"], r["date_posted"]), reverse=True)
    seen_cut = (TODAY - timedelta(days=SEEN_DAYS)).isoformat()
    seen = {k: v for k, v in seen.items() if v >= seen_cut}

    total_calls = sum(s["calls"] for s in status["sites"].values())
    total_err = sum(s["errors"] for s in status["sites"].values())
    status.update(new_today=new_rows, in_feed=len(recent))
    if total_calls and total_err == total_calls:
        status["ok"] = False
        log("Every search failed; keeping yesterday's feed unchanged.")
        save_json("status.json", status)
        sys.exit(0)
    status["ok"] = True

    with open(os.path.join(HERE, "jobs.csv"), "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(COLUMNS)
        for r in recent:
            w.writerow([r.get(c, "") for c in COLUMNS])
    save_json("recent.json", recent)
    save_json("seen.json", seen)
    save_json("status.json", status)
    log(json.dumps(status, indent=1))


if __name__ == "__main__":
    main()
