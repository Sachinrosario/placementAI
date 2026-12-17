# Radar feed

Daily fresher job search for the Freshers Placement Radar (Surana College, Peenya, Bengaluru).

- `scrape.py` runs every morning at 05:45 India time on GitHub Actions (free).
- It uses [JobSpy](https://github.com/speedyapply/JobSpy) to search Indeed, LinkedIn, Naukri and Google Jobs.
- The search list is `queries.json` (one line per search; `s` is the degree).
- Results: `jobs.csv` (postings first seen in the last 7 days), `status.json` (how each site did).
- The radar reads `jobs.csv` through the Google Sheet "Radar inbox (auto)".

To run it now: Actions tab → "Radar daily job search" → Run workflow.
