// GitHub REST calls: PR metadata, revisions (from the timeline), open PRs,
// review comments, and posting comments. A token comes from the injected
// getter; for an org that rejects it through SAML SSO, reads retry anonymously.

'use strict';

const API = 'https://api.github.com';

class GitHub {
    constructor(token) {
        this.token = token || (async () => null);
        this.anonymousOwners = new Set();
    }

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
        const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
        if (res.ok) return res.status === 204 ? null : res.json();
        const text = await res.text();
        if (res.status === 403 && useToken && method === 'GET' && owner && /SAML/i.test(text)) {
            this.anonymousOwners.add(owner.toLowerCase());
            return this.request(method, path, body);
        }
        let msg = text;
        try { const j = JSON.parse(text); msg = j.message + (j.errors ? ': ' + JSON.stringify(j.errors) : ''); } catch (e) { /* not JSON */ }
        if ((res.status === 403 || res.status === 429) && res.headers.get('x-ratelimit-remaining') === '0') {
            msg = 'GitHub API rate limit used up' + (useToken ? '' : ' (anonymous: 60/hour); sign in to GitHub in the PR Review view');
        }
        const err = new Error('GitHub ' + res.status + ': ' + msg);
        err.status = res.status;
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

    // A new review comment on one line of the PR diff at commit `sha`.
    comment(owner, repo, n, { body, sha, path, line, side }) {
        return this.request('POST', `/repos/${owner}/${repo}/pulls/${n}/comments`, { body, commit_id: sha, path, line, side });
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

