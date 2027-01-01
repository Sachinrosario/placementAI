"""Search titles that learn from results.

query_stats.json keeps, for every search title: runs, jobs found, NEW in-scope jobs, last day it found
something new. Each day:
  - titles that bring the most new jobs are searched first;
  - a title that brings nothing new rests 2, then 4, then 7 days before it is tried again
    (titles you wrote are never deleted, only rested);
  - job titles that keep turning up in results (3+ new postings a day, inside the college's programmes,
    not already covered) are added as new searches, marked "auto" (at most 3 a day, 40 auto in all);
  - an auto title that finds nothing new in 6 tries in a row is removed.
The programme rules (scope_rules.json) are copied from the radar page.
"""
import json
import os
import re
from collections import Counter
from datetime import timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
STOP = re.compile(r"\b(urgent(ly)?|hiring|immediate|joiners?|openings?|vacanc(y|ies)|walk[- ]?in|wfh|work from home|remote|hybrid|"
                  r"bangalore|bengaluru|karnataka|india|jobs?|for|of|the|and|with|in|at|new|apply|now|only|salary|lpa|upto|up|to)\b", re.I)


def _load(name, default):
    try:
        with open(os.path.join(HERE, name), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _save(name, data):
    with open(os.path.join(HERE, name), "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)


RULES = _load("scope_rules.json", {})
# roles students rarely take up: never auto-added as new searches
AVOID = re.compile(r"sale|tele\s?-?call|telecall|tele\s?caller|business development|\bbd[ea]?\b|field executive|pre-?sales|inside sales|"
                   r"lead gen|marketing|brand|advertis|customer|voice|bpo|call cent|\bcsa\b|\bcse\b|\bcce\b|chat support|non-?voice|support executive|"
                   r"support associate|relationship officer|loan|advisor", re.I)
EXCL = re.compile(RULES.get("exclude", r"$^"), re.I)
SUBJ = [(s["deg"], re.compile(s["re"], re.I)) for s in RULES.get("subjects", [])]
GEN = re.compile(RULES.get("general", r"$^"), re.I)


def degree_of(title):
    """The radar's programme filter on a title: '' when outside the programmes."""
    if EXCL.search(title or ""):
        return ""
    for deg, rx in SUBJ:
        if rx.search(title or ""):
            return deg
    return "BA" if GEN.search(title or "") else ""


def core(title):
    t = re.split(r"\s[-–|:/]\s|\(|\[|\|\||,", title or "")[0]
    t = STOP.sub(" ", t.lower())
    t = re.sub(r"[^a-z0-9& ]+", " ", t)
    w = [x for x in t.split() if x not in ("fresher", "freshers", "graduate", "graduates")]
    return " ".join(w[:4])


class Learner:
    def __init__(self, today):
        self.today = today
        self.stats = _load("query_stats.json", {})
        self.now = {}

    def plan(self, queries):
        t = self.today.isoformat()
        due = [q for q in queries if self.stats.get(q["q"].lower(), {}).get("next", "") <= t]
        rest = len(queries) - len(due)

        def score(q):
            s = self.stats.get(q["q"].lower())
            if not s or not s.get("runs"):
                return 1.0          # never tried: middle
            return s.get("new", 0) / s["runs"]
        due.sort(key=score, reverse=True)
        return due, rest

    def note(self, q, found, new):
        k = q["q"].lower()
        n = self.now.setdefault(k, [0, 0])
        n[0] += found
        n[1] += new

    def close(self, queries, new_rows):
        t = self.today
        for k, (found, new) in self.now.items():
            s = self.stats.setdefault(k, {"runs": 0, "found": 0, "new": 0, "gap": 1, "zero": 0})
            s["runs"] += 1
            s["found"] += found
            s["new"] += new
            s["last"] = t.isoformat()
            if new:
                s["gap"], s["zero"], s["last_new"] = 1, 0, t.isoformat()
            else:
                s["gap"] = min(7, s.get("gap", 1) * 2)
                s["zero"] = s.get("zero", 0) + 1
            s["next"] = (t + timedelta(days=s["gap"] if not new else 0)).isoformat()
        # drop auto titles that keep finding nothing
        dropped = [q["q"] for q in queries if q.get("auto") and self.stats.get(q["q"].lower(), {}).get("zero", 0) >= 6]
        queries = [q for q in queries if q["q"] not in dropped]
        # add titles that keep turning up
        have = [q["q"].lower() for q in queries]
        counts = Counter()
        degs = {}
        for r in new_rows:
            if r.get("site", "").startswith("company board"):
                continue
            c = core(r.get("title", ""))
            if len(c.split()) < 2:
                continue
            d = degree_of(r.get("title", ""))
            if not d or AVOID.search(r.get("title", "")):
                continue
            counts[c] += 1
            degs[c] = d
        added = []
        n_auto = sum(1 for q in queries if q.get("auto"))
        for c, n in counts.most_common():
            if n < 3 or len(added) >= 3 or n_auto + len(added) >= 40:
                break
            if any(c in h or h.replace(" fresher", "").replace(" intern", "") in c for h in have):
                continue
            q = {"q": c if re.search(r"\bintern", c) else c + " fresher", "s": degs[c], "auto": True, "added": t.isoformat()}
            queries.append(q)
            have.append(q["q"].lower())
            added.append(f"{q['q']} ({n} postings)")
        _save("query_stats.json", self.stats)
        _save("queries.json", queries)
        return {"added": added, "dropped": dropped}
