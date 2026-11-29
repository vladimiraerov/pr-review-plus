// GitHub REST calls: PR metadata, revisions (from the timeline), open PRs,
// review comments, and posting comments. A token comes from the injected
// getter; for an org that rejects it through SAML SSO, reads retry anonymously.

'use strict';

const API = 'https://api.github.com';

class GitHub {
    constructor(token) {
        this.token = token || (async () => null);
        this.anonymousOwners = new Set();
        this.etags = new Map();   // GET path -> {etag, data}: a 304 reply does not count against the rate limit
        this.sso = new Map();     // owner -> GitHub's SSO authorization link, from its SAML refusal
        this.onSaml = null;       // called once per owner when reads fall back to anonymous
    }

    // After the user authorizes SSO or changes the token: use the token again everywhere.
    resetAuth() { this.anonymousOwners.clear(); this.sso.clear(); }

    async request(method, path, body) {
        // Tests: record writes instead of sending them.
        if (process.env.PR_REVIEW_DRYRUN && method !== 'GET') {
            (GitHub.dryRun = GitHub.dryRun || []).push({ method, path, body });
            return { id: Date.now(), body: body.body, user: { login: 'dry-run' }, created_at: new Date().toISOString() };
        }
        const owner = (path.match(/^\/repos\/([^/]+)\//) || [])[1];
        const token = await this.token();
        const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'pr-review-plus' };
        const useToken = token && !(method === 'GET' && owner && this.anonymousOwners.has(owner.toLowerCase()));
        if (useToken) headers.Authorization = 'Bearer ' + token;
        if (body) headers['Content-Type'] = 'application/json';
        const cacheKey = (useToken ? 'auth ' : 'anon ') + path;
        const cached = method === 'GET' && this.etags.get(cacheKey);
        if (cached) headers['If-None-Match'] = cached.etag;
        const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
        if (res.status === 304 && cached) return cached.data;
        if (res.ok) {
            const data = res.status === 204 ? null : await res.json();
            if (method === 'GET' && res.headers.get('etag')) this.etags.set(cacheKey, { etag: res.headers.get('etag'), data });
            return data;
        }
        const text = await res.text();
        if (res.status === 403 && useToken && owner && /SAML/i.test(text)) {
            const link = (text.match(/https:\/\/github\.com\/orgs\/[^\s"']+\/sso\?authorization_request=[A-Za-z0-9_-]+/) || [])[0] || null;
            const first = !this.anonymousOwners.has(owner.toLowerCase());
            this.sso.set(owner.toLowerCase(), link);
            if (method === 'GET') {
                this.anonymousOwners.add(owner.toLowerCase());
                if (first && this.onSaml) this.onSaml(owner, link);
                return this.request(method, path, body);
            }
        }
        let msg = text;
        try { const j = JSON.parse(text); msg = j.message + (j.errors ? ': ' + JSON.stringify(j.errors) : ''); } catch (e) { /* not JSON */ }
        let rateLimited = false;
        if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
            rateLimited = true;
            const reset = new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            msg = 'rate limit used up (' + (useToken ? 'signed in' : 'not signed in: 60 requests/hour') + '), resets at ' + reset;
        }
        const err = new Error('GitHub ' + res.status + ': ' + msg);
        err.status = res.status;
        err.rateLimited = rateLimited;
        err.anonymous = !useToken;
        if (owner && this.sso.has(owner.toLowerCase())) { err.samlOrg = owner; err.ssoUrl = this.sso.get(owner.toLowerCase()); }
        throw err;
    }

    get(path) { return this.request('GET', path); }

    async pages(path, max = 5) {
        let all = [];
        for (let page = 1; page <= max; page++) {
            const batch = await this.get(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
            all = all.concat(batch);
            if (batch.length < 100) break;
        }
        return all;
    }

    pull(owner, repo, n) { return this.get(`/repos/${owner}/${repo}/pulls/${n}`); }
    openPulls(owner, repo) { return this.get(`/repos/${owner}/${repo}/pulls?state=open&per_page=50`); }
    timeline(owner, repo, n) { return this.pages(`/repos/${owner}/${repo}/issues/${n}/timeline`); }
    pullCommits(owner, repo, n) { return this.pages(`/repos/${owner}/${repo}/pulls/${n}/commits`, 3); }
    reviewComments(owner, repo, n) { return this.pages(`/repos/${owner}/${repo}/pulls/${n}/comments`); }
    issueComments(owner, repo, n) { return this.pages(`/repos/${owner}/${repo}/issues/${n}/comments`); }

    // A new review comment on one line of the PR diff at commit `sha`.
    comment(owner, repo, n, { body, sha, path, line, side }) {
        return this.request('POST', `/repos/${owner}/${repo}/pulls/${n}/comments`, { body, commit_id: sha, path, line, side });
    }

    // GitHub's own rendering of a comment (gfm, with the repo for #refs and @mentions). Read only.
    async renderMarkdown(owner, repo, text) {
        const token = await this.token();
        const headers = { Accept: 'text/html', 'Content-Type': 'application/json', 'User-Agent': 'pr-review-plus' };
        if (token && !this.anonymousOwners.has(owner.toLowerCase())) headers.Authorization = 'Bearer ' + token;
        const res = await fetch(API + '/markdown', { method: 'POST', headers,
            body: JSON.stringify({ text, mode: 'gfm', context: owner + '/' + repo }) });
        if (!res.ok) throw new Error('GitHub could not render the preview (' + res.status + ')');
        return res.text();
    }

    reply(owner, repo, n, commentId, body) {
        return this.request('POST', `/repos/${owner}/${repo}/pulls/${n}/comments/${commentId}/replies`, { body });
    }

    conversationComment(owner, repo, n, body) {
        return this.request('POST', `/repos/${owner}/${repo}/issues/${n}/comments`, { body });
    }
}

// Revisions (patch sets) from a PR timeline: a force push starts a revision at
// the pushed commit; a run of added commits is one revision at its last commit
// (the timeline does not mark where one normal push ends and the next begins).
function revisionsFromTimeline(events) {
    const revs = [];
    let run = null;
    const close = () => {
        if (run) revs.push({ sha: run.sha, how: run.n + (run.n > 1 ? ' commits' : ' commit'), date: run.date });
        run = null;
    };
    for (const e of events) {
        if (e.event === 'committed') {
            run = { sha: e.sha, n: run ? run.n + 1 : 1, date: (e.committer || e.author || {}).date };
        } else if (e.event === 'head_ref_force_pushed' && e.commit_id) {
            close();
            revs.push({ sha: e.commit_id, how: 'force push', date: e.created_at });
        }
    }
    close();
    return revs;
}

function parsePrUrl(text) {
    const m = String(text).trim().match(/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/);
    return m ? { owner: m[1], repo: m[2], number: +m[3] } : null;
}

module.exports = { GitHub, revisionsFromTimeline, parsePrUrl };

