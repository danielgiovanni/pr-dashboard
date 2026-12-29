'use strict';
/* PR Dashboard: static page, talks only to api.github.com with a token kept in this browser. */

const API = 'https://api.github.com';
const NOTES_FILE = 'pr-dashboard-notes.json';
const LS = { showHidden: 'prdash.showHidden', settings: 'prdash.settings', notes: 'prdash.notes', gistId: 'prdash.gistId', cache: 'prdash.cache', tab: 'prdash.tab' };
const DEFAULTS = { token: '', notesToken: '', filter: '', includeTeams: false, parkLabels: 'on-hold|freeze|blocked|do not merge', notesSync: 'gist', sort: 'updated' };

const COLS = [
  { id: 'review',   title: 'Needs review',      short: 'Review',    hint: 'not reviewed yet' },
  { id: 'rereview', title: 'Re-review',         short: 'Re-review', hint: 'new since your review' },
  { id: 'mine',     title: 'My PRs',            short: 'Mine',      hint: '' },
  { id: 'waiting',  title: 'Waiting on author', short: 'Waiting',   hint: 'ball is in their court' },
  { id: 'parked',   title: 'Parked',            short: 'Parked',    hint: 'notes & on-hold labels' },
  { id: 'hidden',   title: 'Hidden',            short: 'Hidden',    hint: 'you chose to ignore these' },
];

/* ---------------- GraphQL ---------------- */

const PR_FIELDS = `
  number title url isDraft createdAt updatedAt mergeable reviewDecision additions deletions
  repository { nameWithOwner }
  author { __typename login avatarUrl(size: 32) }
  labels(first: 10) { nodes { name color } }
  commits(last: 10) { nodes { commit { committedDate parents { totalCount } statusCheckRollup { state } } } }
  myReviews: reviews(last: 5, author: $login) { nodes { submittedAt state } }
  reviewRequests(first: 20) { nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } } }
  reviewThreads(first: 50) { nodes { isResolved comments(last: 1) { nodes { createdAt author { __typename login } } } } }
  comments(last: 10) { nodes { createdAt author { __typename login } } }
  latestReviews(first: 20) { nodes { state author { login } } }`;

const QUERY = `query($mine: String!, $requested: String!, $reviewed: String!, $login: String!) {
  mine: search(query: $mine, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  requested: search(query: $requested, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  reviewed: search(query: $reviewed, type: ISSUE, first: 50) { nodes { ... on PullRequest { ${PR_FIELDS} } } }
  rateLimit { remaining resetAt }
}`;

function searchQueries(login, s) {
  const base = `is:open is:pr archived:false ${s.filter || ''}`.trim();
  return {
    mine: `${base} author:${login}`,
    requested: `${base} ${s.includeTeams ? 'review-requested' : 'user-review-requested'}:${login}`,
    reviewed: `${base} reviewed-by:${login} -author:${login}`,
  };
}

/* ---------------- Pure logic (also used by tests) ---------------- */

const ts = (s) => (s ? Date.parse(s) : 0);
const isHuman = (a) => !!a && a.__typename !== 'Bot' && !/\[bot\]$/.test(a.login || '');

function normalize(n, login, sources) {
  const myReviews = (n.myReviews?.nodes || []).filter((r) => r && r.state !== 'PENDING');
  const myLast = myReviews[myReviews.length - 1] || null;
  const myLastAt = myLast ? ts(myLast.submittedAt) : 0;
  const commits = (n.commits?.nodes || []).map((c) => c?.commit).filter(Boolean);
  const lastCommit = commits[commits.length - 1] || null;
  const lastCommitAt = ts(lastCommit?.committedDate);
  // Ignore merge commits ("Update branch" / merge main) when deciding if the author changed something.
  const newCommits = myLastAt ? commits.filter((c) => (c.parents?.totalCount || 1) < 2 && ts(c.committedDate) > myLastAt).length : 0;
  const onlyMergesSince = !!myLastAt && !newCommits && lastCommitAt > myLastAt;
  const threads = (n.reviewThreads?.nodes || []).filter(Boolean);
  const other = (a) => isHuman(a) && a.login !== login;
  const lastOf = (t) => t.comments?.nodes?.[0] || null;
  const latest = (n.latestReviews?.nodes || []).filter(Boolean);
  const authorLogin = n.author?.login || 'ghost';
  return {
    key: `${n.repository.nameWithOwner}#${n.number}`,
    repo: n.repository.nameWithOwner,
    number: n.number,
    title: n.title,
    url: n.url,
    author: authorLogin,
    avatar: n.author?.avatarUrl || '',
    isMine: authorLogin === login,
    isDraft: !!n.isDraft,
    createdAt: ts(n.createdAt),
    updatedAt: ts(n.updatedAt),
    mergeable: n.mergeable,
    reviewDecision: n.reviewDecision,
    additions: n.additions || 0,
    deletions: n.deletions || 0,
    labels: (n.labels?.nodes || []).filter(Boolean).map((l) => ({ name: l.name, color: l.color })),
    ci: lastCommit?.statusCheckRollup?.state || null,
    lastCommitAt,
    myLastAt,
    myLastState: myLast?.state || null,
    // Approved = my latest decisive review is an approval (thread replies after it are COMMENTED and don't undo it).
    myApproved: (() => {
      const decisive = myReviews.filter((r) => r.state !== 'COMMENTED');
      const last = decisive[decisive.length - 1];
      if (last) return last.state === 'APPROVED';
      return latest.some((r) => r.author?.login === login && r.state === 'APPROVED');
    })(),
    myApprovedAt: (() => { const a = myReviews.filter((r) => r.state === 'APPROVED'); return a.length ? ts(a[a.length - 1].submittedAt) : 0; })(),
    requested: sources.has('requested'),
    requestedDirectly: (n.reviewRequests?.nodes || []).some((r) => r?.requestedReviewer?.login === login),
    newCommits,
    newCommitsCapped: newCommits >= commits.length && commits.length >= 10,
    onlyMergesSince,
    newReplies: myLastAt
      ? threads.filter((t) => { const c = lastOf(t); return c && other(c.author) && ts(c.createdAt) > myLastAt; }).length +
        (n.comments?.nodes || []).filter((c) => c && other(c.author) && ts(c.createdAt) > myLastAt).length
      : 0,
    unresolved: threads.filter((t) => !t.isResolved).length,
    // For my own PRs: unresolved threads where someone else spoke last.
    awaitingMyReply: threads.filter((t) => { const c = lastOf(t); return !t.isResolved && c && other(c.author); }).length,
    approvals: latest.filter((r) => r.state === 'APPROVED').length,
    changesRequested: latest.filter((r) => r.state === 'CHANGES_REQUESTED').length,
  };
}

function todayStr(d = new Date()) { return d.toLocaleDateString('en-CA'); } // YYYY-MM-DD, local time

function safeRegex(src) {
  if (!src) return null;
  try { return new RegExp(src, 'i'); } catch { return null; }
}

/** Column a PR would be in if it were not parked. */
function baseColumn(pr) {
  if (pr.isMine) return 'mine';
  if (pr.requested) return pr.myLastAt ? 'rereview' : 'review';
  if (pr.newReplies) return 'rereview';
  // After you approved, new commits alone are informational: the author re-requests review if they want it.
  if (pr.newCommits && pr.myLastState !== 'APPROVED') return 'rereview';
  return 'waiting';
}

function parkInfo(pr, note, s, today = todayStr()) {
  if (note?.parked && (!note.resumeOn || note.resumeOn > today)) {
    return { by: 'note', resumeOn: note.resumeOn || null, activity: !!note.parkedAt && pr.updatedAt > ts(note.parkedAt) };
  }
  const re = safeRegex(s.parkLabels);
  const label = re && pr.labels.find((l) => re.test(l.name));
  if (label) return { by: 'label', label: label.name, activity: false };
  return null;
}

function categorize(prs, notes, s, today = todayStr()) {
  const out = Object.fromEntries(COLS.map((c) => [c.id, []]));
  for (const pr of prs) {
    pr.base = baseColumn(pr);
    const note = notes[pr.key];
    pr.hidden = note?.hidden ? { at: note.hiddenAt || null, activity: !!note.hiddenAt && pr.updatedAt > ts(note.hiddenAt) } : null;
    pr.park = pr.hidden ? null : parkInfo(pr, note, s, today);
    pr.col = pr.hidden ? 'hidden' : pr.park ? 'parked' : pr.base;
    out[pr.col].push(pr);
  }
  if ((s.sort || 'updated') === 'updated') {
    // Most recently updated first, in every column.
    for (const list of Object.values(out)) list.sort((a, b) => b.updatedAt - a.updatedAt);
    return out;
  }
  // 'priority': longest-waiting first, my PRs grouped by what needs action.
  const mineRank = (p) => (mineAction(p).length ? 0 : readyToMerge(p) ? 1 : p.isDraft ? 3 : 2);
  out.review.sort((a, b) => a.createdAt - b.createdAt);
  out.rereview.sort((a, b) => a.updatedAt - b.updatedAt);
  out.mine.sort((a, b) => mineRank(a) - mineRank(b) || b.updatedAt - a.updatedAt);
  out.waiting.sort((a, b) => a.myLastAt - b.myLastAt);
  out.hidden.sort((a, b) => (b.hidden.activity - a.hidden.activity) || b.updatedAt - a.updatedAt);
  out.parked.sort((a, b) => (b.park.activity - a.park.activity) || String(a.park.resumeOn || '9').localeCompare(String(b.park.resumeOn || '9')));
  return out;
}

function mineAction(p) {
  const a = [];
  if (p.changesRequested) a.push('Changes requested');
  if (p.ci === 'FAILURE' || p.ci === 'ERROR') a.push('CI failing');
  if (p.mergeable === 'CONFLICTING') a.push('Merge conflict');
  if (p.awaitingMyReply) a.push(`${p.awaitingMyReply} thread${p.awaitingMyReply > 1 ? 's' : ''} awaiting your reply`);
  return a;
}
function readyToMerge(p) {
  return !p.isDraft && p.reviewDecision === 'APPROVED' && (p.ci === 'SUCCESS' || p.ci === null) && p.mergeable !== 'CONFLICTING';
}

function mergeResults(data, login) {
  const map = new Map();
  for (const src of ['requested', 'mine', 'reviewed']) {
    for (const n of data[src]?.nodes || []) {
      if (!n || !n.repository) continue;
      const k = `${n.repository.nameWithOwner}#${n.number}`;
      if (!map.has(k)) map.set(k, { node: n, sources: new Set() });
      map.get(k).sources.add(src);
    }
  }
  return [...map.values()].map(({ node, sources }) => normalize(node, login, sources));
}

if (typeof module !== 'undefined') {
  module.exports = { normalize, categorize, mergeResults, baseColumn, parkInfo, mineAction, readyToMerge, searchQueries, QUERY, demoData: () => demoData() };
}

/* ---------------- Demo data ---------------- */

function demoData() {
  const now = Date.now(), h = 3600e3, d = 24 * h;
  const iso = (t) => new Date(now - t).toISOString();
  const me = 'you';
  const pr = (o) => ({
    number: o.number, title: o.title, url: `https://github.com/example-org/${o.repo || 'web-app'}/pull/${o.number}`,
    isDraft: !!o.draft, createdAt: iso(o.created || 3 * d), updatedAt: iso(o.updated || h), mergeable: o.mergeable || 'MERGEABLE',
    reviewDecision: o.decision || 'REVIEW_REQUIRED', additions: o.add || 120, deletions: o.del || 30,
    repository: { nameWithOwner: `example-org/${o.repo || 'web-app'}` },
    author: { __typename: 'User', login: o.author || 'alice', avatarUrl: '' },
    labels: { nodes: (o.labels || []).map((name) => ({ name, color: name === 'on-hold' ? 'd4c5f9' : 'fbca04' })) },
    commits: { nodes: [{ commit: { committedDate: iso(o.commit || 2 * d), parents: { totalCount: 1 }, statusCheckRollup: { state: o.ci || 'SUCCESS' } } }] },
    myReviews: { nodes: o.myReview ? [{ submittedAt: iso(o.myReview), state: o.myState || 'CHANGES_REQUESTED' }] : [] },
    reviewRequests: { nodes: o.requested ? [{ requestedReviewer: { __typename: 'User', login: me } }] : [] },
    reviewThreads: { nodes: (o.threads || []).map(([resolved, ago, who]) => ({ isResolved: resolved, comments: { nodes: [{ createdAt: iso(ago), author: { __typename: 'User', login: who } }] } })) },
    comments: { nodes: [] },
    latestReviews: { nodes: (o.latest || []).map(([state, login]) => ({ state, author: { login } })) },
  });
  const data = {
    requested: { nodes: [
      pr({ number: 412, title: 'Add leave balance export to CSV', requested: true, created: 4 * d, author: 'alice' }),
      pr({ number: 418, title: 'Fix timezone bug in attendance clock-in', requested: true, created: 6 * h, author: 'bima', repo: 'api', add: 14, del: 3 }),
      pr({ number: 377, title: 'Refactor payroll calculation service', requested: true, myReview: 3 * d, commit: 5 * h, author: 'chen', threads: [[false, 5 * h, 'chen'], [true, 2 * d, 'chen']] }),
    ] },
    reviewed: { nodes: [
      pr({ number: 365, title: 'Migrate employee search to new index', myReview: 4 * d, commit: 1 * d, author: 'dewi', repo: 'api', threads: [[false, 20 * h, 'dewi']] }),
      pr({ number: 351, title: 'Upgrade React Router to v7', myReview: 2 * d, myState: 'COMMENTED', commit: 3 * d, author: 'eko', threads: [[false, 2 * d, me]] }),
      pr({ number: 340, title: 'Add audit log for salary changes', myReview: 5 * d, myState: 'APPROVED', commit: 6 * d, author: 'fajar', labels: ['on-hold'] }),
    ] },
    mine: { nodes: [
      pr({ number: 420, title: 'Overtime approval: multi-level workflow', author: me, decision: 'CHANGES_REQUESTED', latest: [['CHANGES_REQUESTED', 'alice']], threads: [[false, 3 * h, 'alice'], [false, 3 * h, 'alice']] }),
      pr({ number: 409, title: 'Shift schedule bulk import', author: me, decision: 'APPROVED', latest: [['APPROVED', 'bima'], ['APPROVED', 'chen']] }),
      pr({ number: 401, title: 'Holiday calendar per branch office', author: me, decision: 'APPROVED', latest: [['APPROVED', 'dewi']], updated: 9 * d }),
      pr({ number: 415, title: 'Dashboard widgets for HR admins', author: me, ci: 'FAILURE', mergeable: 'CONFLICTING' }),
      pr({ number: 421, title: 'WIP: new onboarding checklist', author: me, draft: true, ci: 'PENDING' }),
    ] },
  };
  const notes = {
    'example-org/web-app#401': { text: 'Approved — waiting for release freeze to end before merging', parked: true, resumeOn: nextMonthStart(), parkedAt: new Date(now - 10 * d).toISOString() },
    'example-org/web-app#409': { text: 'Merge after #401 lands', parked: false },
  };
  return { login: me, data, notes };
}

function addDays(n) { const d = new Date(); d.setDate(d.getDate() + n); return todayStr(d); }
function nextMonthStart() { const d = new Date(); d.setMonth(d.getMonth() + 1, 1); return todayStr(d); }

/* ---------------- Browser app ---------------- */

if (typeof document !== 'undefined') (function app() {
  const DEMO = new URLSearchParams(location.search).has('demo');
  const $ = (id) => document.getElementById(id);

  let settings = { ...DEFAULTS, ...readJSON(LS.settings, {}) };
  const st = { login: null, prs: [], notes: {}, lastFetch: 0, loading: false, ready: false, pending: [], warnings: [], tab: localStorage.getItem(LS.tab) || 'review', editing: null, showHidden: localStorage.getItem(LS.showHidden) === '1' };

  function readJSON(k, fb) { try { return JSON.parse(localStorage.getItem(k)) ?? fb; } catch { return fb; } }
  function writeJSON(k, v) { localStorage.setItem(k, JSON.stringify(v)); }

  /* ---- GitHub HTTP ---- */
  async function gh(path, opts = {}) {
    const { token: _t, ...fetchOpts } = opts;
    // Only ever send the token to api.github.com: paths must be relative API paths.
    if (!path.startsWith('/')) throw new Error('Refusing non-API request');
    const res = await fetch(API + path, {
      ...fetchOpts,
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${opts.token || settings.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      },
    });
    if (!res.ok) {
      let msg = '';
      try { msg = (await res.json()).message || ''; } catch { /* ignore */ }
      const err = new Error(`GitHub ${res.status}${msg ? ': ' + msg : ''}`);
      err.status = res.status;
      throw err;
    }
    return res.status === 204 ? null : res.json();
  }
  async function graphql(query, variables) {
    const r = await gh('/graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
    if (r.errors?.length && !r.data) throw new Error(r.errors.map((e) => e.message).join('; '));
    return { data: r.data, errors: r.errors || [] };
  }

  /* ---- Notes storage ---- */
  // Gists belong to your personal account, so an org-owned fine-grained token can't reach them: use the notes token if set.
  const notesToken = () => settings.notesToken || settings.token;
  const notesStore = {
    useGist: () => !DEMO && settings.notesSync === 'gist',
    async load() {
      if (!this.useGist()) return readJSON(LS.notes, {});
      let id = localStorage.getItem(LS.gistId);
      if (id) {
        try { return await this.read(id); } catch (e) { if (e.status !== 404) throw e; localStorage.removeItem(LS.gistId); }
      }
      id = await this.find();
      if (!id) return {};
      localStorage.setItem(LS.gistId, id);
      return this.read(id);
    },
    async find() {
      for (let page = 1; page <= 10; page++) {
        const list = await gh(`/gists?per_page=100&page=${page}`, { token: notesToken() });
        const g = list.find((x) => x.files && x.files[NOTES_FILE]);
        if (g) return g.id;
        if (list.length < 100) break;
      }
      return null;
    },
    async read(id) {
      const g = await gh(`/gists/${id}`, { token: notesToken() });
      const f = g.files[NOTES_FILE];
      if (!f) { const e = new Error('notes file missing'); e.status = 404; throw e; }
      let content = f.content;
      if (f.truncated) content = await (await fetch(f.raw_url, { cache: 'no-store' })).text();
      try { return JSON.parse(content || '{}'); } catch { return {}; }
    },
    async write(notes) {
      if (!this.useGist()) { writeJSON(LS.notes, notes); return; }
      const files = { [NOTES_FILE]: { content: JSON.stringify(notes, null, 2) } };
      const id = localStorage.getItem(LS.gistId);
      if (id) await gh(`/gists/${id}`, { method: 'PATCH', body: JSON.stringify({ files }), token: notesToken() });
      else {
        const g = await gh('/gists', { method: 'POST', body: JSON.stringify({ files, description: 'PR Dashboard notes (do not rename the file)', public: false }), token: notesToken() });
        localStorage.setItem(LS.gistId, g.id);
      }
    },
    /** Re-read before writing so edits from another device are not lost. */
    async put(key, value) {
      const latest = await this.load();
      if (value) latest[key] = value; else delete latest[key];
      await this.write(latest);
      return latest;
    },
  };

  /* ---- Loading ---- */
  async function refresh() {
    if (st.loading) return;
    if (!DEMO && !settings.token) { showSetup(true); return; }
    showSetup(false);
    st.loading = true; st.warnings = []; st.pending = DEMO ? ['PRs'] : ['PRs', 'notes']; setBanner(''); renderStatus();
    try {
      if (DEMO) {
        const demo = demoData();
        st.login = demo.login;
        if (!localStorage.getItem(LS.notes)) writeJSON(LS.notes, demo.notes);
        st.prs = mergeResults(demo.data, demo.login);
        st.notes = await notesStore.load();
      } else {
        if (!st.login) st.login = (await gh('/user')).login;
        const done = (what) => (v) => { st.pending = st.pending.filter((x) => x !== what); renderStatus(); return v; };
        const [res, notes] = await Promise.all([
          graphql(QUERY, { ...searchQueries(st.login, settings), login: st.login }).then(done('PRs')),
          notesStore.load().catch((e) => { st.warnings.push(`Notes could not be loaded (${e.message}).\nAdd a Notes token in ⚙ Settings (fine-grained, owner = your personal account, Gists: read & write), or set Notes storage to "This browser only".`); return st.notes; }).then(done('notes')),
        ]);
        st.notes = notes;
        st.prs = mergeResults(res.data, st.login);
        const sso = res.errors.filter((e) => /SAML|SSO|organization/i.test(e.message));
        if (sso.length) st.warnings.push(`Some PRs are hidden: ${sso[0].message}\nAuthorize the token for your org (GitHub → Settings → Tokens → Configure SSO).`);
        else if (res.errors.length) st.warnings.push(res.errors.map((e) => e.message).join('\n'));
        writeJSON(LS.cache, { login: st.login, prs: st.prs, at: Date.now() });
      }
      st.lastFetch = Date.now();
      if (st.warnings.length) setBanner(st.warnings.join('\n'));
    } catch (e) {
      if (e.status === 401) { setBanner('Token rejected (401). It may be expired or revoked — open ⚙ Settings to paste a new one.', true); }
      else setBanner(`Could not load PRs: ${e.message}`, true);
    } finally {
      st.loading = false; st.pending = []; st.ready = true;
      render();
    }
  }

  /* ---- Rendering helpers ---- */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return el;
  }
  function refreshedAt(t) {
    const d = new Date(t), now = new Date();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const day = d.toDateString() === now.toDateString() ? '' : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} `;
    return `${day}${time} (${ago(t)})`;
  }
  function ago(t) {
    if (!t) return '';
    const s = (Date.now() - t) / 1000;
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    const d = Math.floor(s / 86400);
    return d < 60 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
  }
  const badge = (text, color) => h('span', { class: `badge ${color || ''}` }, text);
  function ciBadge(ci) {
    if (!ci) return null;
    if (ci === 'SUCCESS') return badge('✓ CI', 'green');
    if (ci === 'FAILURE' || ci === 'ERROR') return badge('✗ CI', 'red');
    return badge('● CI running', 'yellow');
  }
  const stateText = { APPROVED: 'approved', CHANGES_REQUESTED: 'requested changes', COMMENTED: 'commented', DISMISSED: 'dismissed' };
  function labelChip(l) {
    const el = badge(l.name, 'label');
    const c = /^[0-9a-f]{6}$/i.test(l.color) ? l.color : 'cccccc';
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(c.slice(i, i + 2), 16));
    el.style.background = `#${c}`;
    el.style.color = (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#1f2328' : '#ffffff';
    return el;
  }

  function card(pr) {
    const badges = [];
    const reasons = [];
    let tone = '';
    const col = pr.col === 'parked' || pr.col === 'hidden' ? pr.base : pr.col;

    if (pr.isDraft) badges.push(badge('Draft'));
    if (col === 'review') {
      reasons.push(pr.requestedDirectly || !settings.includeTeams ? 'Review requested' : 'Review requested (team)');
      if (Date.now() - pr.createdAt > 2 * 86400e3) tone = 'hot';
      badges.push(badge(`+${pr.additions} −${pr.deletions}`));
    } else if (col === 'rereview') {
      tone = 'warm';
      if (pr.requested) reasons.push('Re-review requested');
      if (pr.newCommits) reasons.push(`${pr.newCommitsCapped ? '10+' : pr.newCommits} new commit${pr.newCommits > 1 ? 's' : ''} since your review`);
      if (pr.newReplies) reasons.push(`${pr.newReplies} new repl${pr.newReplies > 1 ? 'ies' : 'y'}`);
      reasons.push(`you ${stateText[pr.myLastState] || 'reviewed'} ${ago(pr.myLastAt)}`);
    } else if (col === 'waiting') {
      reasons.push(`You ${stateText[pr.myLastState] || 'reviewed'} ${ago(pr.myLastAt)}`);
      if (pr.newCommits && !pr.myApproved) badges.push(badge(`${pr.newCommits} new commit${pr.newCommits > 1 ? 's' : ''}`, 'orange'));
      else if (pr.newCommits) { /* covered by the "You approved · new commits since" badge */ }
      else if (pr.onlyMergesSince) badges.push(badge('branch updated (merge only)'));
      else reasons.push('nothing new');
    } else if (col === 'mine') {
      const act = mineAction(pr);
      if (act.length) { tone = 'hot'; reasons.push(...act); }
      else if (readyToMerge(pr)) { tone = 'good'; reasons.push('Ready to merge'); }
      else if (pr.isDraft) reasons.push('Draft');
      else reasons.push(pr.approvals ? `${pr.approvals} approval${pr.approvals > 1 ? 's' : ''}, waiting for more` : 'Waiting for reviewers');
      if (pr.approvals) badges.push(badge(`✓ ${pr.approvals}`, 'green'));
      if (pr.changesRequested) badges.push(badge('✗ changes requested', 'red'));
      if (pr.unresolved) badges.push(badge(`${pr.unresolved} unresolved`));
    }
    badges.push(ciBadge(pr.ci));
    if (pr.mergeable === 'CONFLICTING' && col !== 'mine') badges.push(badge('Conflict', 'red'));

    if (pr.park) {
      tone = 'parked';
      const why = pr.park.by === 'label' ? `label “${pr.park.label}”` : pr.park.resumeOn ? `until ${pr.park.resumeOn}` : 'no end date';
      badges.unshift(badge(`Parked: ${why}`, 'purple'));
      if (pr.park.activity) badges.unshift(badge('Activity since parked', 'orange'));
      reasons.unshift(`(${COLS.find((c) => c.id === pr.base).title})`);
    }
    if (pr.hidden) {
      tone = 'muted';
      badges.unshift(badge(`Hidden${pr.hidden.at ? ' ' + ago(ts(pr.hidden.at)) : ''}`));
      if (pr.hidden.activity) badges.unshift(badge('Activity since hidden', 'orange'));
      reasons.unshift(`(${COLS.find((c) => c.id === pr.base).title})`);
    }
    if (pr.myApproved && !pr.isMine) {
      const stale = pr.myApprovedAt && pr.lastCommitAt > pr.myApprovedAt && pr.newCommits;
      badges.unshift(badge(stale ? '✓ You approved · new commits since' : '✓ You approved', stale ? 'approved stale' : 'approved'));
    }
    for (const l of pr.labels) badges.push(labelChip(l));

    const note = st.notes[pr.key];
    const isParkedByNote = pr.park?.by === 'note';
    return h('article', { class: `card ${tone}` },
      h('div', { class: 'meta' },
        pr.avatar ? h('img', { src: pr.avatar, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }) : null,
        h('span', { class: 'repo', title: pr.repo }, `${pr.repo.split('/')[1]} #${pr.number}`),
        h('span', {}, `· ${pr.isMine ? 'you' : pr.author}`),
        h('span', { class: 'age', title: `Updated ${new Date(pr.updatedAt).toLocaleString()}` }, ago(pr.updatedAt))),
      h('a', { class: 'title', href: /^https:\/\/github\.com\//.test(pr.url) ? pr.url : '#', target: '_blank', rel: 'noopener noreferrer' }, pr.title),
      reasons.length ? h('div', { class: 'reason' }, reasons.join(' · ')) : null,
      h('div', { class: 'badges' }, badges),
      note?.text ? h('div', { class: 'note' }, note.text) : null,
      h('div', { class: 'card-actions' },
        h('button', { type: 'button', onclick: () => openNote(pr) }, note?.text ? '✎ Note' : '+ Note'),
        pr.hidden ? null : isParkedByNote
          ? h('button', { type: 'button', onclick: () => saveNote(pr.key, { ...note, parked: false, resumeOn: null }) }, 'Unpark')
          : pr.park ? null : h('button', { type: 'button', onclick: () => openNote(pr, true) }, 'Park'),
        pr.hidden
          ? h('button', { type: 'button', onclick: () => saveNote(pr.key, { ...note, hidden: false, hiddenAt: null }) }, 'Unhide')
          : h('button', { type: 'button', title: 'Move to the Hidden column', onclick: () => saveNote(pr.key, { ...note, hidden: true, hiddenAt: new Date().toISOString() }) }, 'Hide')));
  }

  function render() {
    // Until this page's first load finishes, the cached PRs may not match your current notes
    // (e.g. PRs you hid on another device), so show a loading state instead of stale cards.
    const cols = st.ready ? categorize(st.prs, st.notes, settings) : Object.fromEntries(COLS.map((c) => [c.id, []]));
    const count = (list) => (st.ready ? list.length : '…');
    const board = $('board');
    const tabs = $('tabs');
    board.replaceChildren();
    tabs.replaceChildren();
    if (!COLS.some((c) => c.id === st.tab)) st.tab = 'review';
    for (const c of COLS) {
      const list = cols[c.id];
      const deskOff = c.id === 'hidden' && !st.showHidden;
      board.append(h('section', { class: `col ${st.tab === c.id ? 'active' : ''} ${deskOff ? 'desk-off' : ''}`, 'data-col': c.id },
        h('div', { class: 'col-head' }, h('h2', {}, c.title), h('span', { class: 'count' }, count(list)), c.hint ? h('span', { class: 'hint' }, c.hint) : null),
        list.length ? list.map(card) : (!st.ready ? h('div', { class: 'empty' }, h('span', { class: 'spinner' }), 'Loading…') : h('div', { class: 'empty' }, 'Nothing here 🎉'))));
      tabs.append(h('button', { type: 'button', class: st.tab === c.id ? 'active' : '', onclick: () => { st.tab = c.id; localStorage.setItem(LS.tab, c.id); render(); window.scrollTo(0, 0); } },
        c.short, h('span', { class: 'n' }, count(list))));
    }
    $('hiddenBtn').textContent = `${st.showHidden ? 'Hide' : 'Show'} hidden (${count(cols.hidden)})`;
    const todo = cols.review.length + cols.rereview.length;
    document.title = `${todo ? `(${todo}) ` : ''}PR Dashboard${DEMO ? ' — demo' : ''}`;
    renderStatus();
  }
  function renderStatus() {
    const parts = [];
    if (DEMO) parts.push('Demo data');
    else if (st.login) parts.push(`@${st.login}`);
    parts.push(st.loading ? `Loading ${st.pending.length ? st.pending.join(' & ') : 'PRs'}…` : st.lastFetch ? `Last refreshed ${refreshedAt(st.lastFetch)}` : '');
    $('status').textContent = parts.filter(Boolean).join(' · ');
    $('refreshBtn').disabled = st.loading;
    $('spinner').hidden = !st.loading; $('progress').hidden = !st.loading;
  }
  function setBanner(text, isError) {
    const b = $('banner');
    b.hidden = !text; b.textContent = text || ''; b.classList.toggle('error', !!isError);
  }
  function showSetup(on) {
    $('setup').hidden = !on; $('board').hidden = on; $('tabs').hidden = on;
  }

  /* ---- Note dialog ---- */
  function openNote(pr, park = false) {
    const n = st.notes[pr.key] || {};
    st.editing = pr.key;
    $('noteTitle').textContent = `${pr.repo.split('/')[1]} #${pr.number} — ${pr.title}`;
    $('noteText').value = n.text || '';
    $('noteParked').checked = park || !!n.parked;
    $('noteResume').value = n.resumeOn || '';
    $('noteDialog').showModal();
    (park ? $('noteResume') : $('noteText')).focus();
  }
  async function saveNote(key, value) {
    const prev = st.notes[key];
    const clean = value && (value.text || value.parked || value.hidden) ? value : null;
    // Optimistic update, then persist.
    st.notes = { ...st.notes }; if (clean) st.notes[key] = clean; else delete st.notes[key];
    render();
    try {
      st.notes = await notesStore.put(key, clean);
      render();
    } catch (e) {
      st.notes = { ...st.notes }; if (prev) st.notes[key] = prev; else delete st.notes[key];
      render();
      setBanner(`Could not save note: ${e.message}`, true);
    }
  }
  $('noteSave').addEventListener('click', () => {
    const key = st.editing, prev = st.notes[key] || {};
    const parked = $('noteParked').checked;
    $('noteDialog').close();
    saveNote(key, {
      text: $('noteText').value.trim(),
      parked,
      resumeOn: parked ? $('noteResume').value || null : null,
      parkedAt: parked ? (prev.parked ? prev.parkedAt : new Date().toISOString()) : null,
      hidden: !!prev.hidden,
      hiddenAt: prev.hiddenAt || null,
      updatedAt: new Date().toISOString(),
    });
  });
  $('noteDelete').addEventListener('click', () => { $('noteDialog').close(); saveNote(st.editing, null); });
  document.querySelectorAll('.quick button').forEach((b) => b.addEventListener('click', () => {
    $('noteParked').checked = true;
    $('noteResume').value = b.dataset.eom ? nextMonthStart() : addDays(Number(b.dataset.days));
  }));

  /* ---- Settings dialog ---- */
  function openSettings() {
    $('setToken').value = settings.token;
    $('setNotesToken').value = settings.notesToken;
    $('setFilter').value = settings.filter;
    $('setTeams').checked = settings.includeTeams;
    $('setParkLabels').value = settings.parkLabels;
    $('setNotes').value = settings.notesSync;
    $('setSort').value = settings.sort || 'updated';
    $('settingsDialog').showModal();
  }
  $('settingsBtn').addEventListener('click', openSettings);
  $('setupBtn').addEventListener('click', openSettings);
  $('setSave').addEventListener('click', () => {
    const token = $('setToken').value.trim();
    const notesTok = $('setNotesToken').value.trim();
    if (token !== settings.token) st.login = null;
    if (notesTok !== settings.notesToken || token !== settings.token) localStorage.removeItem(LS.gistId);
    settings = { ...settings, token, notesToken: notesTok, filter: $('setFilter').value.trim(), includeTeams: $('setTeams').checked, parkLabels: $('setParkLabels').value.trim(), notesSync: $('setNotes').value, sort: $('setSort').value };
    writeJSON(LS.settings, settings);
    $('settingsDialog').close();
    if (DEMO && token) { location.href = location.pathname; return; }
    refresh();
  });
  $('setForget').addEventListener('click', () => {
    if (!confirm('Remove both tokens and cached data from this browser? Your notes stay in the gist.')) return;
    for (const k of [LS.settings, LS.gistId, LS.cache]) localStorage.removeItem(k);
    settings = { ...DEFAULTS }; st.login = null; st.prs = []; st.notes = {};
    $('settingsDialog').close();
    render(); showSetup(true);
  });
  $('refreshBtn').addEventListener('click', refresh);
  $('hiddenBtn').addEventListener('click', () => { st.showHidden = !st.showHidden; localStorage.setItem(LS.showHidden, st.showHidden ? '1' : '0'); render(); });

  /* ---- Start ---- */
  if (!DEMO) {
    const cache = readJSON(LS.cache, null);
    if (cache && settings.token) { st.login = cache.login; st.prs = cache.prs || []; st.lastFetch = cache.at || 0; }
  }
  render();
  if (!DEMO && !settings.token) showSetup(true); else refresh();

  // No auto-refresh: data loads when the page opens and when you press Refresh.
  // The "Last refreshed" time keeps ticking so you can tell how old the data is.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') renderStatus(); });
  setInterval(renderStatus, 30e3);
})();
