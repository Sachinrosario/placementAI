/* Freshers Placement Radar — cloud daily run.
   Runs the radar page's OWN script (read fresh from the artifact each morning) with a stand-in page,
   so the programme filter, degree rules, archive rules and email layout are exactly the page's.
   node run.js prepare <workdir>   reads exports, adds feed jobs, applies open check, writes fill_todo.json
   node run.js finish  <workdir>   merges Claude's fills.json, builds the email, writes writes.json + out/*.json
   Files expected in <workdir>: radar.html, jobs.txt, autosearch.txt, blocked.txt, emailed.txt, outbox.txt,
   refcounter.txt (db exports, one JSON object per line), and the repo's ../jobs.csv and ../alive.csv. */
const fs = require('fs'), path = require('path'), vm = require('vm'), crypto = require('crypto');
const [mode, work] = process.argv.slice(2);
if (mode === 'audit'){   // reads audit.json (Claude's verdicts) and the last days from quality.txt; writes quality_write.json
  const fs2 = require('fs'), P = p => require('path').join(work, p);
  const v = JSON.parse(fs2.readFileSync(P('audit.json'), 'utf8'));
  const ok = v.filter(x => x.fresher && x.degree_fit).length, total = v.length;
  let prev = {}, ver;
  if (fs2.existsSync(P('quality.txt'))){ const l = fs2.readFileSync(P('quality.txt'), 'utf8').split('\n').find(x => x.includes('{')); if (l){ const o = JSON.parse(l.slice(l.indexOf('{'))); prev = (o.data || {}).days || {}; ver = o.version; } }
  const today = new Date(Date.now() + 5.5*3600e3).toISOString().slice(0, 10);
  const days = Object.assign({}, prev, { [today]: { ok, total, failed: v.filter(x => !(x.fresher && x.degree_fit)).map(x => ({ role: x.role, company: x.company, why: x.note })) } });
  const keys = Object.keys(days).sort().slice(-30), kept = Object.fromEntries(keys.map(k => [k, days[k]]));
  const last2 = keys.slice(-2).map(k => kept[k]);
  const alert = last2.length === 2 && last2.every(d => d.total && d.ok / d.total < 0.8);
  fs2.writeFileSync(P('quality_doc.json'), JSON.stringify({ days: kept, updated: new Date().toISOString() }));
  fs2.writeFileSync(P('quality_write.json'), JSON.stringify([Object.assign({ op: 'set', path: 'store/quality', file_path: require('path').resolve(P('quality_doc.json')) }, ver ? { ifVersion: ver } : {})]));
  console.log(JSON.stringify({ quality: ok + '/' + total, alert_two_days_below_8: alert, failed: kept[today].failed }, null, 1));
  process.exit(0);
}
if (mode === 'alertseen'){   // prints the Gmail thread ids already read, so they are not read again
  const W0 = p => require('path').join(work, p);
  const line = require('fs').readFileSync(W0('autosearch.txt'), 'utf8').split('\n').find(l => l.includes('{'));
  const d = line ? JSON.parse(line.slice(line.indexOf('{'))).data || {} : {};
  console.log(JSON.stringify(d.alertSeen || []));
  process.exit(0);
}
if (!['prepare', 'finish'].includes(mode) || !work) { console.error('usage: node run.js prepare|finish <workdir>'); process.exit(2); }
const W = p => path.join(work, p);
const FEED_DIR = path.join(__dirname, '..');

function readExport(file){
  if (!fs.existsSync(W(file))) return [];
  return fs.readFileSync(W(file), 'utf8').split('\n').map(l => { const i = l.indexOf('{'); if (i < 0) return null; try { return JSON.parse(l.slice(i)); } catch(e){ return null; } })
    .filter(x => x && (x.id || x.data));
}
function one(file){ const r = readExport(file); return r[0] || null; }
function csvArrays(text){
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++){
    const c = text[i];
    if (q){ if (c === '"'){ if (text[i+1] === '"'){ cell += '"'; i++; } else q = false; } else cell += c; }
    else if (c === '"') q = true; else if (c === ','){ row.push(cell); cell = ''; }
    else if (c === '\n'){ row.push(cell); rows.push(row); row = []; cell = ''; } else if (c !== '\r') cell += c;
  }
  if (cell.length || row.length){ row.push(cell); rows.push(row); }
  return rows;
}

/* ---- stand-in page ---- */
function fakeEl(){
  const store = {};
  return new Proxy(function(){}, {
    get(t, k){
      if (k in store) return store[k];
      if (k === 'classList') return { add(){}, remove(){}, toggle(){}, contains(){ return false; } };
      if (k === 'style' || k === 'dataset') return (store[k] = {});
      if (k === 'value' || k === 'textContent' || k === 'innerHTML') return '';
      if (k === 'files') return [];
      if (k === 'querySelectorAll') return () => [];
      if (k === 'querySelector' || k === 'closest') return () => fakeEl();
      if (k === Symbol.toPrimitive) return () => '';
      return () => fakeEl();
    },
    set(t, k, v){ store[k] = v; return true; },
    apply(){ return fakeEl(); }
  });
}
const doc = { getElementById: () => fakeEl(), querySelector: () => fakeEl(), querySelectorAll: () => [], createElement: () => fakeEl(), addEventListener(){}, body: fakeEl() };
const LOG = [];
const ctx = { console, document: doc, setTimeout: (f) => 0, setInterval: () => 0, clearTimeout(){}, Date, Math, JSON, URL, Promise, Map, Set, Array, Object, String, Number, RegExp, Boolean, Error, isNaN, encodeURIComponent, decodeURIComponent, navigator: {}, location: { href: '' }, localStorage: { getItem(){ return null; }, setItem(){} }, confirm: () => false, alert(){}, FileReader: function(){}, Blob: function(){} };
ctx.Buffer = Buffer; ctx.window = ctx; ctx.globalThis = ctx; ctx.addEventListener = () => {};

const html = fs.readFileSync(W('radar.html'), 'utf8');
const a = html.indexOf('<script>'), b = html.lastIndexOf('</script>');
let code = html.slice(a + 8, b).replace(/\nboot\(\);\s*$/, '\n');
code += '\n;globalThis.__cloud = async (inp) => { return await (' + cloudLogic.toString() + ')(inp); };\n';
vm.createContext(ctx);
vm.runInContext(code, ctx, { filename: 'radar.js' });

/* ---- logic that runs inside the page's scope (names below are the page's own) ---- */
function cloudLogic(inp){
  return (async () => {
  toast = () => {}; logLine = (k, v) => inp.log.push(k + ': ' + v); renderRecruiterChips = () => {}; render = () => {};
  const today = inp.today;
  AUTO = Object.assign(AUTO, inp.auto || {});
  AUTO.terms = normaliseTermsShape(AUTO.terms);
  if (!AUTO.archive21){ AUTO.archive21 = 1; if (!AUTO.archiveDays || +AUTO.archiveDays === 30) AUTO.archiveDays = 21; }
  if (!AUTO.enrich40){ AUTO.enrich40 = 1; if (AUTO.enrichDaily == null || +AUTO.enrichDaily === 15) AUTO.enrichDaily = 40; }
  BLOCKED = inp.blocked || [];
  const S = inp.state;                       // patches[id], newDocs{id:doc}
  const base = inp.jobs.map(x => Object.assign({ id: x.id }, x.data));
  const live = () => base.concat(Object.values(S.newDocs)).map(j => Object.assign({}, j, S.patches[j.id] || {}));
  const patch = (id, p) => { if (S.newDocs[id]) Object.assign(S.newDocs[id], p); else S.patches[id] = Object.assign(S.patches[id] || {}, p); };
  const views = () => { const v = live(); v.forEach(j => applyScope(j)); return v; };
  const n = {};

  if (inp.mode === 'prepare'){
    /* 1. daily feed -> new jobs (same rules as ingestRows) */
    const rows = feedRows(inp.feedVals);
    const newest = rows.reduce((m, r) => r._first > m ? r._first : m, '');
    const since = AUTO.feedSince || '';
    const list = rows.filter(r => !since || r._first >= since);
    const knownMap = new Map(live().map(j => [keyOf(j), j])), blocked = new Set(BLOCKED), batch = new Map();
    let added = 0, merged = 0, senior = 0, scope = 0, away = 0;
    list.forEach(r0 => {
      const raw = Object.assign({}, r0); delete raw._first; delete raw._hint;
      if (!raw.title || !raw.company || isBlockedCompany(raw.company)) return;
      if (raw.location && !/bengaluru|bangalore|karnataka|remote|work from home|anywhere|^\s*india\s*$/i.test(raw.location)){ away++; return; }
      if (scopeOf(raw).out){ scope++; return; }
      if (AUTO.hideSenior !== false && seniorReason(raw)){ senior++; return; }
      const k = keyOf(raw);
      if (blocked.has(k) || blocked.has(keyOfRaw(raw))) return;
      const ex = knownMap.get(k);
      if (ex) return;
      if (!batch.has(k)) batch.set(k, raw);
    });
    batch.forEach(raw => { const j = normalise(raw, detectStreams((raw.title || '') + ' ' + (raw.description || ''))); S.newDocs[j.id] = j; added++; });
    /* job-alert emails (Internshala, Unstop, LinkedIn, Naukri, Foundit...) read by Claude into alert_rows.json */
    let aAdded = 0, aSkip = 0;
    const known2 = new Map(live().map(j => [keyOf(j), j]));
    (inp.alertRows || []).forEach(r => {
      const raw = { title: r.title, company: r.company, location: r.location || '', job_url: r.url || r.job_url || '', date_posted: r.date_posted || '',
        job_type: r.job_type || '', site: r.site || 'Job-alert email', description: r.description || '' };
      if (!raw.title || !raw.company || isBlockedCompany(raw.company) || scopeOf(raw).out || (AUTO.hideSenior !== false && seniorReason(raw))){ aSkip++; return; }
      if (raw.location && !/bengaluru|bangalore|karnataka|remote|work from home|anywhere|^\s*india\s*$/i.test(raw.location)){ aSkip++; return; }
      const k = keyOf(raw);
      if (known2.has(k) || blocked.has(k)) { aSkip++; return; }
      const j = normalise(raw, detectStreams(raw.title)); S.newDocs[j.id] = j; known2.set(k, j); aAdded++;
    });
    if (inp.alertSeen && inp.alertSeen.length) AUTO.alertSeen = Array.from(new Set((AUTO.alertSeen || []).concat(inp.alertSeen))).slice(-300);
    n.alertEmails = { emailsRead: (inp.alertSeen || []).length, jobsInThem: (inp.alertRows || []).length, added: aAdded, skipped: aSkip };
    if (newest) { AUTO.feedSince = newest; AUTO.feedNewest = newest; }
    AUTO.feedLastRead = new Date().toISOString();
    n.feed = { inList: rows.length, notReadBefore: list.length, added, hiddenSenior: senior, outOfScope: scope, outsideBengaluru: away, listUpdated: newest };

    /* 2. free open check results (alive.csv) */
    const st = new Map(); (inp.aliveVals || []).slice(1).forEach(r => { if (r && r[0]) st.set(normUrl(r[0]), { s: r[1], d: r[2] }); });
    let closed = 0, open = 0;
    views().filter(j => !isArchived(j) && j.url).forEach(j => {
      const x = st.get(normUrl(j.url)); if (!x) return;
      if (x.s === 'closed'){ closed++; patch(j.id, { archived: true, closedReason: 'The job site shows this posting closed (checked ' + x.d + ')', lastChecked: x.d }); }
      else if (x.s === 'open' && j.lastChecked !== x.d){ open++; patch(j.id, { lastChecked: x.d, lastOpen: x.d }); }
    });
    n.openCheck = { stillOpen: open, closedArchived: closed };

    /* 3. degree check from the posting text, rules only (no Claude) */
    let elig = 0;
    views().filter(j => !isArchived(j) && !(j.elig && j.elig.basis) && j.description).forEach(j => {
      const e = ruleElig((j.title || '') + '\n' + j.description);
      const p = eligPatch(j, e, 'rules', false); if (p){ patch(j.id, p); elig++; }
    });
    n.degreeChecked = elig;

    /* 4. free pattern reading of details where the posting states them */
    let free = 0;
    views().filter(j => !isArchived(j) && !j.enriched && j.description).forEach(j => {
      const rd = ruleDetails(j.description, j), p = {};
      ['contact','pkg','deadline','targetBatch','selectionProcess'].forEach(k => { if (rd[k] && (!j[k] || j[k] === NS)) p[k] = rd[k]; });
      if (Object.keys(p).length){ patch(j.id, p); free++; }
    });
    n.freeDetails = free;

    /* 5. priority recruiters */
    const before = JSON.stringify(AUTO.recruiters);
    JOBS = views(); try { updateRecruiters(today); } catch(e){}
    n.recruitersChanged = before !== JSON.stringify(AUTO.recruiters);

    /* 6. jobs for Claude to read and fill (best first) */
    const cap = Math.min(+inp.fillCap || 15, AUTO.enrichDaily != null ? +AUTO.enrichDaily : 15);
    const todo = views().filter(j => !isArchived(j) && !j.enriched && (j.description || '').length > 80)
      .sort((x, y) => (jobScore(y) - jobScore(x)) || ((y.addedAt || 0) - (x.addedAt || 0))).slice(0, cap);
    inp.fillTodo = todo.map(j => ({ id: j.id, role: j.title, company: j.company, location: j.location || '', job_type: j.jobType || '', pay_shown: j.salary || '', link: j.url || '', posting_text: String(j.description).slice(0, 5000) }));
    AUTO.lastRun = new Date().toISOString(); AUTO.lastFound = list.length; AUTO.lastAdded = added; AUTO.lastMerged = merged;
    return { n, auto: AUTO };
  }

  /* ---- finish ---- */
  (inp.fills || []).forEach(o => {
    const j = live().find(x => x.id === o.id); if (!j) return;
    const pick = k => (o[k] == null || String(o[k]).trim() === '') ? NS : String(o[k]).trim();
    const p = { regType: ['Full-time','Internship','Both'].includes(o.type) ? o.type : regType(j),
      pkg: pick('package'), pkgRaw: pick('package_as_written'), eligibility: pick('eligibility'), targetBatch: pick('target_batch'),
      deadline: pick('deadline'), contactPerson: pick('contact_person'), contact: pick('contact'), aboutCompany: pick('about_company'),
      jobPurpose: pick('job_purpose'), selectionProcess: pick('selection_process'), regNotes: pick('notes'),
      enriched: 'full', enrichedAt: new Date().toISOString() };
    const rd = ruleDetails(j.description || '', j);
    ['pkg','contact','deadline','targetBatch','selectionProcess'].forEach(k => { if (p[k] === NS && (rd[k] || (j[k] && j[k] !== NS))) p[k] = rd[k] || j[k]; });
    patch(j.id, p);
  });
  n.filledByClaude = (inp.fills || []).length;

  /* last email sent -> mark Shared, remember keys (same as the page's processSent) */
  const ob = inp.outbox || {};
  let emailed = (inp.emailed && inp.emailed.keys) || [];
  if (ob.sentAt && ob.processedAt !== ob.sentAt){
    const ids = new Set(ob.sentIds || ob.ids || []), day = String(ob.sentAt).slice(0, 10);
    const keep = emailed.filter(x => x && x.d >= toISO(new Date(Date.now() - 90*864e5))), have = new Set(keep.map(x => x.k));
    views().filter(j => ids.has(j.id) && !j.emailedAt).forEach(j => {
      const p = { emailedAt: ob.sentAt, lastShared: day, lastChannel: 'daily email', shares: (j.shares || []).concat([{ at: ob.sentAt, channel: 'daily email' }]) };
      if (!j.status || j.status === 'new') p.status = 'shared';
      patch(j.id, p);
      [keyOf(j), looseKey(j) && ('L:' + looseKey(j)), normUrl(j.url) && ('U:' + normUrl(j.url))].filter(Boolean).forEach(k => { if (!have.has(k)){ have.add(k); keep.push({ k, d: day }); } });
    });
    emailed = keep.slice(-9000); ob.processedAt = ob.sentAt; S.emailedChanged = true;
  }
  const sent = new Set(emailed.map(x => x.k));
  const wasSent = j => sent.has(keyOf(j)) || (looseKey(j) && sent.has('L:' + looseKey(j))) || (normUrl(j.url) && sent.has('U:' + normUrl(j.url)));
  const all = views();
  const rows = all.filter(j => !isArchived(j) && !j._out && !j.emailedAt && j.status !== 'shared' && !wasSent(j))
    .sort((x, y) => (jobScore(y) - jobScore(x)) || ((y.addedAt || 0) - (x.addedAt || 0)));
  /* QUALITY SCORE (0-100) and BALANCE: only jobs scoring 60+ are emailed; at most 3 per company,
     15 per degree and 60 per email, best first. The rest stay on the radar page. */
  const cp = inp.caps || {}, MIN_SCORE = +(cp.min || 60), PER_CO = +(cp.co || 3), PER_DEG = +(cp.deg || 10), MAX_EMAIL = +(cp.max || 40);
  const AGENCY = /manpower|consult(ing|ancy|ants?)?\b|placement|staffing|recruit|hr\s*(services|solutions)?\b|jobshop|job\s*factory|hire|talent|outsourc|human\s*capital|services\s*(pvt|private)?|enterprises/i;
  const BIG = /tcs|infosys|wipro|cognizant|accenture|capgemini|tech\s*mahindra|hcl|ibm|genpact|concentrix|teleperformance|amazon|flipkart|icici|hdfc|axis|deloitte|\bey\b|kpmg|pwc|deutsche|wells\s*fargo|goldman|jp\s*morgan|mphasis|ltimindtree|bosch|siemens|eurofins|sgs|biocon|syngene|swiggy|zomato|freshworks|paytm|phonepe|razorpay|meesho|cred|groww|stripe|byju|upgrad|unacademy/i;
  const nowMs = Date.now();
  const scoreOf = j => {
    const parts = {};
    const t = (j.title || '') + ' ' + (j.expRange || '');
    parts.fresher = (fresherSignal(j) || (j.elig && j.elig.basis === 'any') || /^\s*0\s*(-|to|–)/.test(j.expRange || '')) ? 30
      : (/^\s*1\s*(-|to|–)/.test(j.expRange || '') ? 15 : (/\b(associate|executive|intern|assistant|coordinator)\b/i.test(t) ? 10 : 0));
    const subj = (j._scope && j._scope.subjects) || [];
    parts.degree = (j.elig && j.elig.basis === 'named') ? 25 : (subj.length && !subj.includes('General graduate role') ? 20 : (subj.length ? 12 : 0));
    const has = v => v && v !== NS && String(v).trim();
    parts.details = (has(j.pkg) || has(j.salary) ? 5 : 0) + (has(j.eligibility) ? 5 : 0) + (has(j.deadline) ? 5 : 0);
    const site = String(j.site || '');
    parts.source = (/^company board|careers page/i.test(site) || isPriority(j) || BIG.test(j.company || '')) ? 15 : (AGENCY.test(j.company || '') ? 4 : 10);
    const age = j.postedDate ? (nowMs - Date.parse(j.postedDate)) / 864e5 : ((nowMs - (j.addedAt || nowMs)) / 864e5 + 2);
    parts.fresh = age <= 7 ? 15 : (age <= 14 ? 8 : 0);
    const total = parts.fresher + parts.degree + parts.details + parts.source + parts.fresh;
    return { total, parts };
  };
  const firstDeg0 = j => j._multi ? 'Multi' : (STREAMS.find(s => (j.streams || []).includes(s)) || 'none');
  /* hard gates before scoring: Bengaluru or remote only; not other degrees; not managers */
  const OTHER_CITY = /\b(mumbai|navi\s+mumbai|thane|pune|delhi|new\s+delhi|gurugram|gurgaon|noida|faridabad|ghaziabad|hyderabad|secunderabad|chennai|kolkata|ahmedabad|gandhinagar|jaipur|junagadh|rajkot|theni|madurai|amritsar|ludhiana|indore|surat|vadodara|lucknow|kanpur|kochi|cochin|trivandrum|thiruvananthapuram|coimbatore|chandigarh|mohali|nagpur|bhopal|patna|bhubaneswar|visakhapatnam|vizag|vijayawada|mangalore|mangaluru|mysore|mysuru|hubli|belgaum|dehradun|goa|guwahati|raipur|ranchi|nashik|aurangabad)\b/i;
  const HOME = /bengaluru|bangalore|karnataka|remote|work\s+from\s+home|wfh|anywhere/i;
  const AVOID_ROLE = /sale|tele\s?-?call|telecall|tele\s?caller|business development|\bbd[ea]?\b|field executive|pre-?sales|inside sales|lead gen|marketing|brand|advertis|customer|voice|bpo|call cent|\bcsa\b|\bcse\b|\bcce\b|chat support|chat process|international technical support|non-?voice|support executive|support associate|relationship officer|loan|insurance advisor|investment advisor/i;
  /* starting pay in lakhs a year, from the pay the posting states; "up to" figures do not count */
  const startLpa = j => {
    const t = [j.pkg, j.salary, j.title].filter(Boolean).join(' ').toLowerCase().slice(0, 800);
    let m = t.match(/(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*\d+(?:\.\d+)?\s*(?:lpa|lakhs?|lacs?)/); if (m) return +m[1];
    m = t.match(/inr\s*(\d{5,7})\s*-\s*\d{5,7}\s*(?:yearly|per\s+annum|a\s+year)/); if (m) return +m[1] / 1e5;
    if (!/up\s?to/.test(t)){ m = t.match(/(\d+(?:\.\d+)?)\s*(?:lpa|lakhs?|lacs?)/); if (m) return +m[1]; }
    m = t.match(/(?:₹|rs\.?|inr)\s*(\d{2}),?(\d{3})\s*(?:-|to)/); if (m) return +(m[1] + m[2]) * 12 / 1e5;
    return 0;
  };
  const gate = j => {
    const loc = String(j.location || ''), txt = (j.title || '') + ' ' + (j.company || '');
    if (loc && !HOME.test(loc) && !/^\s*india\s*$/i.test(loc)) return false;
    if (!HOME.test(loc) && OTHER_CITY.test(txt)) return false;
    if (HOME.test(loc) && OTHER_CITY.test(j.title || '') && !/bengaluru|bangalore/i.test(j.title || '')) return false;
    if (/\b(mba|pgdm|b\.?\s?tech|b\.?\s?e\.?(?=\s|$)|mca|m\.?\s?sc|m\.?\s?com|ca\s+industrial|ca\s+article|articleship)\b/i.test(j.title || '')) return false;
    if (/co-?\s?founder/i.test(j.title || "")) return false;
    if (/\b(iit|nit|iim)s?\b/i.test(j.title || "")) return false;
    /* sales, marketing, telecalling, customer support: only when the pay is high AND the employer is reputed */
    if (AVOID_ROLE.test(j.title || '') && !(BIG.test(j.company || '') && startLpa(j) >= 4)) return false;
    if (/\bmanagers?\b/i.test(j.title || '') && !/\b(trainee|intern|associate|assistant|relationship)\b/i.test(j.title || '')) return false;
    return true;
  };
  const gated = collapseReposts(rows).filter(gate);
  n.gatedOut = rows.length - gated.length;
  const cands = gated.map(j => { const sc = scoreOf(j); j._score = sc.total; j._parts = sc.parts; return j; })
    .sort((x, y) => (y._score - x._score) || ((y.addedAt || 0) - (x.addedAt || 0)));
  /* a job that once scored 60+ keeps its pass for 7 days, even as its freshness points fall */
  const todayIso = new Date(nowMs + 5.5*3600e3).toISOString().slice(0, 10);
  const daysSince = d => d ? Math.floor((Date.parse(todayIso) - Date.parse(d)) / 864e5) : 0;
  cands.forEach(j => { if (j._score >= MIN_SCORE && !j.passedAt){ j.passedAt = todayIso; patch(j.id, { passedAt: todayIso }); } });
  const passed = cands.filter(j => j._score >= MIN_SCORE || (j.passedAt && daysSince(j.passedAt) <= 7));
  const perCo = new Map(), perDeg = new Map();
  let pick = [];
  for (const j of passed){
    if (pick.length >= MAX_EMAIL) break;
    const co = normCo(j.company) || j.company, dg = firstDeg0(j);
    if ((perCo.get(co) || 0) >= PER_CO || (perDeg.get(dg) || 0) >= PER_DEG) continue;
    perCo.set(co, (perCo.get(co) || 0) + 1); perDeg.set(dg, (perDeg.get(dg) || 0) + 1); pick.push(j);
  }
  const oldestWait = pick.reduce((m, j) => Math.max(m, daysSince(j.passedAt)), 0);
  n.quality = { candidates: cands.length, scored60plus: passed.length, emailed: pick.length, oldestWaitDays: oldestWait,
    perDegree: Object.fromEntries(perDeg), capsHit: { company: passed.filter(j => (perCo.get(normCo(j.company) || j.company) || 0) >= PER_CO && !pick.includes(j)).length } };
  /* 10 random emailed jobs for Claude's daily spot check */
  inp.audit = pick.slice().sort(() => Math.random() - 0.5).slice(0, 10).map(j => ({ id: j.id, role: j.title, company: j.company, location: j.location || '',
    experience: j.expRange || '', degrees: (j.streams || []).join(', '), score: j._score, link: j.url || '', posting_text: String(j.description || '').slice(0, 2500) }));
  /* Ref Nos continue the register series */
  let last = +(inp.refcounter && inp.refcounter.last) || 0;
  pick.forEach(j => { if (!j.ref){ last++; j.ref = 'SCP/TPC/2026-27/' + String(last).padStart(3, '0'); patch(j.id, { ref: j.ref }); } });
  S.refLast = last;
  const firstDeg = j => STREAMS.find(s => (j.streams || []).includes(s)) || 'zz';
  const day = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const build = list => {
    const groups = [['Multi-degree (3 or more degrees)', list.filter(j => j._multi)]]
      .concat(STREAMS.map(s => [STREAM_NAMES[s] || s, list.filter(j => !j._multi && firstDeg(j) === s)])).filter(g => g[1].length);
    let k = 0;
    return 'Freshers Placement Radar \u2014 Surana College, Peenya\n' + list.length + ' fresher jobs and internships, quality-checked (score 60+ out of 100), at most 3 per company and 15 per degree, best first. Built ' + day + '.\n\n'
      + groups.map(([name, l]) => '==== ' + name + ' (' + l.length + ') ====\n\n' + l.map(j => (++k) + '. ' + messageFor(j) + '\nQuality score: ' + j._score + '/100').join('\n\n\u2014\u2014\u2014\n\n')).join('\n\n\n');
  };
  let body = pick.length ? build(pick) : '';
  while (pick.length && Buffer.byteLength(body) > 60000){ pick = pick.slice(0, Math.floor(pick.length * 0.85)); body = build(pick); }   // database document limit
  n.email = { jobs: pick.length, bytes: Buffer.byteLength(body) };
  const candList = cands.map(j => ({ id: j.id, title: j.title, company: j.company, streams: j.streams, multi: !!j._multi, score: j._score, picked: pick.includes(j) }));
  S.oldestWait = oldestWait;
  return { n, candList, auto: AUTO, emailed, outbox: { built: new Date().toISOString(), to: (AUTO.myEmail || '').trim(), count: pick.length,
    subject: 'Radar: ' + pick.length + ' quality-checked fresher jobs \u2014 ' + day, body, ids: pick.map(j => j.id),
    sentAt: ob.sentAt || '', sentIds: ob.sentIds || [], processedAt: ob.processedAt || '' } };
  })();
}

(async () => {
  const jobs = readExport('jobs.txt');
  const autoDoc = one('autosearch.txt'), blockedDoc = one('blocked.txt'), emailedDoc = one('emailed.txt'), outboxDoc = one('outbox.txt'), refDoc = one('refcounter.txt');
  const today = new Date(Date.now() + 5.5*3600e3).toISOString().slice(0, 10);
  const statePath = W('state.json');
  const state = mode === 'prepare' ? { patches: {}, newDocs: {} } : JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (mode === 'finish' && state.auto) autoDoc.data = state.auto;
  const inp = { mode, today, log: [], state, jobs, auto: autoDoc && autoDoc.data, blocked: blockedDoc && blockedDoc.data && blockedDoc.data.keys,
    emailed: emailedDoc && emailedDoc.data, outbox: outboxDoc && outboxDoc.data, refcounter: refDoc && refDoc.data,
    fillCap: process.env.FILL_CAP || 15, caps: { min: process.env.MIN_SCORE, co: process.env.PER_CO, deg: process.env.PER_DEG, max: process.env.MAX_EMAIL } };
  if (mode === 'prepare'){
    inp.feedVals = csvArrays(fs.readFileSync(path.join(FEED_DIR, 'jobs.csv'), 'utf8'));
    const rj = f => fs.existsSync(W(f)) ? JSON.parse(fs.readFileSync(W(f), 'utf8')) : [];
    inp.alertRows = rj('alert_rows.json'); inp.alertSeen = rj('alert_seen.json');
    inp.aliveVals = fs.existsSync(path.join(FEED_DIR, 'alive.csv')) ? csvArrays(fs.readFileSync(path.join(FEED_DIR, 'alive.csv'), 'utf8')) : [];
  } else inp.fills = fs.existsSync(W('fills.json')) ? JSON.parse(fs.readFileSync(W('fills.json'), 'utf8')) : [];
  const r = await ctx.__cloud(inp);
  state.auto = JSON.parse(JSON.stringify(r.auto));
  if (mode === 'prepare'){
    fs.writeFileSync(W('fill_todo.json'), JSON.stringify(inp.fillTodo, null, 1));
    fs.writeFileSync(statePath, JSON.stringify(state));
    console.log(JSON.stringify({ step: 'prepare', ...r.n, toFillByClaude: inp.fillTodo.length, log: inp.log }, null, 1));
    return;
  }
  /* writes for db_write_files: new jobs (set), changed jobs (update + ifVersion), store docs */
  const out = W('out'); fs.mkdirSync(out, { recursive: true });
  const ver = new Map(jobs.map(x => [x.id, x.version]));
  const writes = [];
  const put = (name, obj, op, p, v) => { const f = path.join(out, name + '.json'); fs.writeFileSync(f, JSON.stringify(obj)); writes.push(Object.assign({ op, path: p, file_path: path.resolve(f) }, v ? { ifVersion: v } : {})); };
  Object.values(state.newDocs).forEach(d => put('new_' + d.id, Object.assign({}, d, state.patches[d.id] || {}), 'set', 'jobs/' + d.id));
  Object.entries(state.patches).forEach(([id, p]) => { if (!state.newDocs[id] && ver.has(id)) put('upd_' + id, p, 'update', 'jobs/' + id, ver.get(id)); });
  put('store_autosearch', r.auto, 'set', 'store/autosearch', autoDoc && autoDoc.version);
  if (state.refLast) put('store_refcounter', { last: state.refLast, updated: new Date().toISOString() }, 'set', 'store/refcounter', refDoc && refDoc.version);
  if (state.emailedChanged) put('store_emailed', { keys: r.emailed, updated: new Date().toISOString() }, 'set', 'store/emailed', emailedDoc && emailedDoc.version);
  put('store_outbox', r.outbox, 'set', 'store/outbox', outboxDoc && outboxDoc.version);
  fs.writeFileSync(W('candidates.json'), JSON.stringify(r.candList || []));
  fs.writeFileSync(W('audit_todo.json'), JSON.stringify(inp.audit || [], null, 1));
  fs.writeFileSync(W('writes.json'), JSON.stringify(writes, null, 1));
  fs.writeFileSync(W('email_body.txt'), r.outbox.body);
  const sha = crypto.createHash('sha256').update(r.outbox.body).digest('hex');
  const MIN_SEND = +(process.env.MIN_SEND || 20);   // fewer new jobs than this: wait, they add up for the next day
  const meta = { min_send: MIN_SEND, send: !!((r.outbox.count >= MIN_SEND || (r.outbox.count > 0 && (state.oldestWait || 0) >= 2)) && r.outbox.body && /@/.test(r.outbox.to)),
    oldest_wait_days: state.oldestWait || 0, to: r.outbox.to, subject: r.outbox.subject, count: r.outbox.count,
    bytes: Buffer.byteLength(r.outbox.body), sha256: sha, body_file: path.resolve(W('email_body.txt')), ids_count: r.outbox.ids.length };
  fs.writeFileSync(W('email_meta.json'), JSON.stringify(meta, null, 1));
  console.log(JSON.stringify({ step: 'finish', ...r.n, writes: writes.length, newJobs: Object.keys(state.newDocs).length, email: meta }, null, 1));
})().catch(e => { console.error('FAILED:', e && e.stack || e); process.exit(1); });
