// Local mirrors of GitHub repos, one bare partial clone per repo under the
// mirror root (default ~/github-plugin-repos-mirror/<owner>/<repo>.git), and
// the git commands the review views run on them. Nothing here touches the
// user's own clones. Git runs without a shell; inputs are validated.

'use strict';

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const SHA = /^[0-9a-f]{7,40}$/;
const REF = /^[A-Za-z0-9._\/-]{1,250}$/;
const MAX_OUTPUT = 64 * 1024 * 1024;

function expandHome(p) {
    return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function check(re, value, what) {
    if (!re.test(String(value)) || String(value).startsWith('-')) throw new Error('invalid ' + what + ': ' + value);
    return String(value);
}

class Mirror {
    // token: optional function returning a GitHub token, used for private repos.
    constructor(root, owner, repo, token) {
        this.owner = check(NAME, owner, 'owner');
        this.repo = check(NAME, repo, 'repo');
        this.dir = path.join(expandHome(root), this.owner, this.repo + '.git');
        this.url = 'https://github.com/' + this.owner + '/' + this.repo + '.git';
        this.token = token || (() => null);
    }

    exists() {
        return fs.existsSync(path.join(this.dir, 'HEAD'));
    }

    // Runs git in the mirror. A token, when there is one, goes in a header for
    // this command only and is never written to the mirror's config.
    async git(args, opts = {}) {
        const token = opts.network ? await this.token() : null;
        const auth = token ? ['-c', 'http.https://github.com/.extraheader=AUTHORIZATION: basic ' +
            Buffer.from('x-access-token:' + token).toString('base64')] : [];
        const cwdArgs = opts.noRepo ? [] : ['-C', this.dir];
        return new Promise((resolve, reject) => {
            execFile('git', [...auth, ...cwdArgs, ...args], {
                maxBuffer: MAX_OUTPUT, timeout: opts.timeout || 10 * 60 * 1000,
                env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_PAGER: 'cat' },
            }, (err, stdout, stderr) => {
                if (err && !opts.allowFail) {
                    reject(new Error('git ' + args.slice(0, 2).join(' ') + ' failed: ' + (stderr || err.message).trim()));
                } else {
                    resolve({ ok: !err, stdout: stdout, stderr: stderr });
                }
            });
        });
    }

    // Download: a bare clone without file contents (they are fetched as needed).
    async download() {
        if (this.exists()) return;
        fs.mkdirSync(path.dirname(this.dir), { recursive: true });
        await this.git(['clone', '--bare', '--filter=blob:none', '--quiet', this.url, this.dir],
            { noRepo: true, network: true });
    }

    async has(sha) {
        return (await this.git(['cat-file', '-e', check(SHA, sha, 'sha') + '^{commit}'], { allowFail: true })).ok;
    }

    // Makes sure the commits exist locally: the PR head ref first, then each
    // missing sha by itself (GitHub serves commits a force push left behind).
    async ensure(pr, shas, baseRef) {
        check(/^\d{1,9}$/, pr, 'pr');
        const missing = [];
        for (const s of shas) if (!(await this.has(s))) missing.push(s);
        if (!missing.length) return;
        const specs = ['+refs/pull/' + pr + '/head:refs/pr-review/' + pr + '/head'];
        if (baseRef) specs.push('+refs/heads/' + check(REF, baseRef, 'branch') + ':refs/heads/' + baseRef);
        await this.git(['fetch', '--quiet', '--no-tags', 'origin', ...specs], { network: true, allowFail: true });
        for (const s of missing) {
            if (await this.has(s)) continue;
            if (s.length === 40) await this.git(['fetch', '--quiet', '--no-tags', 'origin', s], { network: true, allowFail: true });
            if (!(await this.has(s))) throw new Error('commit ' + s.slice(0, 7) + ' is not available from ' + this.url);
        }
    }

    async mergeBase(a, b) {
        return (await this.git(['merge-base', check(SHA, a, 'sha'), check(SHA, b, 'sha')])).stdout.trim();
    }

    // A file's content at a commit, or '' when the file does not exist there.
    async show(sha, file) {
        const r = await this.git(['show', check(SHA, sha, 'sha') + ':' + file], { allowFail: true });
        return r.ok ? r.stdout : '';
    }

    // Changed files between two commits: [{path, oldPath, status, add, del}].
    async changedFiles(a, b) {
        const ns = (await this.git(['diff', '--numstat', '-z', '-M', check(SHA, a, 'sha'), check(SHA, b, 'sha')])).stdout;
        const st = (await this.git(['diff', '--name-status', '-z', '-M', a, b])).stdout;
        const status = new Map();
        const parts = st.split('\0').filter((x) => x !== '');
        for (let i = 0; i < parts.length;) {
            const code = parts[i++];
            if (code[0] === 'R' || code[0] === 'C') { const from = parts[i++], to = parts[i++]; status.set(to, { status: 'renamed', oldPath: from }); }
            else status.set(parts[i++], { status: { A: 'added', D: 'removed', M: 'modified', T: 'modified' }[code[0]] || 'modified' });
        }
        const files = [];
        const toks = ns.split('\0');
        for (let i = 0; i < toks.length; i++) {
            const t = toks[i];
            if (!t) continue;
            const m = t.match(/^(-|\d+)\t(-|\d+)\t(.*)$/);
            if (!m) continue;
            let file = m[3];
            if (file === '') { i++; file = toks[++i]; }      // rename: "a\tb\t" then old\0new
            const s = status.get(file) || { status: 'modified' };
            files.push({ path: file, oldPath: s.oldPath || file, status: s.status, add: m[1] === '-' ? null : +m[1], del: m[2] === '-' ? null : +m[2] });
        }
        return files;
    }

    async remergeDiff(sha, ignoreWhitespace) {
        const args = ['show', '--remerge-diff', '--format=', '--no-color', '--no-ext-diff', '--no-textconv'];
        if (ignoreWhitespace) args.push('-w');
        return (await this.git([...args, check(SHA, sha, 'sha')])).stdout;
    }

    // Commits in base..head, oldest first: [{sha, parents, author, date, subject}].
    async commitsBetween(base, head) {
        const out = (await this.git(['log', '--reverse', '--topo-order', '--format=%H%x00%P%x00%an%x00%ct%x00%s',
            check(SHA, base, 'sha') + '..' + check(SHA, head, 'sha')])).stdout;
        return out.split('\n').filter(Boolean).map((l) => {
            const [sha, parents, author, ct, subject] = l.split('\0');
            return { sha, parents: parents ? parents.split(' ') : [], author, date: +ct * 1000, subject };
        });
    }

    // A commit message shown like a file, with Gerrit's header lines.
    async commitMessage(sha) {
        return (await this.git(['show', '-s', '--format=commit %H%nAuthor: %an <%ae>%nDate:   %aD%n%n%B', check(SHA, sha, 'sha')])).stdout;
    }

    async parents(sha) {
        return (await this.git(['rev-list', '--parents', '-n', '1', check(SHA, sha, 'sha')])).stdout.trim().split(/\s+/).slice(1);
    }

    // A revision's own changes replayed onto another base, as a tree: git's
    // in-memory three-way merge of (toBase, rev) over fromBase. Returns the tree
    // and the paths that conflicted (their content has conflict markers).
    async rebasedTree(rev, fromBase, toBase) {
        const r = await this.git(['merge-tree', '--write-tree', '--merge-base', check(SHA, fromBase, 'sha'),
            check(SHA, toBase, 'sha'), check(SHA, rev, 'sha')], { allowFail: true });
        const lines = r.stdout.split('\n');
        const tree = (lines[0] || '').trim();
        if (!/^[0-9a-f]{40}$/.test(tree)) throw new Error('git merge-tree failed: ' + (r.stderr || r.stdout).trim().slice(0, 300));
        const conflicts = new Set();
        for (let i = 1; i < lines.length && lines[i]; i++) {
            const m = lines[i].match(/^\d+ [0-9a-f]{40} [123]\t(.+)$/);
            if (m) conflicts.add(m[1]);
        }
        return { tree, conflicts };
    }

    // git range-diff of two revisions, each against its own merge base with base.
    async rangeDiff(from, to, base) {
        const b1 = await this.mergeBase(from, base), b2 = await this.mergeBase(to, base);
        const ranges = [b1 + '..' + from, b2 + '..' + to];
        let r = await this.git(['range-diff', '--no-color', '--diff-merges=remerge', ...ranges], { allowFail: true });
        if (!r.ok && /diff-merges/.test(r.stderr)) r = await this.git(['range-diff', '--no-color', ...ranges], { allowFail: true });
        if (!r.ok) throw new Error('git range-diff failed: ' + r.stderr.trim());
        return r.stdout;
    }

    // Commits for the graph: everything reachable from head or base that is not
    // below the point where all of them join (their octopus merge base).
    async graphCommits(head, base, limit = 400) {
        const ahead = (await this.git(['rev-list', base + '..' + head])).stdout.split('\n').filter(Boolean).slice(0, 300);
        const ob = await this.git(['merge-base', '--octopus', base, head, ...ahead], { allowFail: true });
        const bottom = ob.ok ? ob.stdout.trim() : await this.mergeBase(head, base);
        const out = (await this.git(['log', '--topo-order', '-n', String(limit), '--format=%H%x00%P%x00%an%x00%ct%x00%s',
            head, base, '^' + bottom])).stdout;
        const commits = out.split('\n').filter(Boolean).map((l) => {
            const [sha, parents, author, ct, subject] = l.split('\0');
            return { sha, parents: parents ? parents.split(' ') : [], author, date: +ct * 1000, subject };
        });
        const b = (await this.git(['log', '-1', '--format=%H%x00%P%x00%an%x00%ct%x00%s', bottom])).stdout.trim().split('\0');
        commits.push({ sha: b[0], parents: b[1] ? b[1].split(' ') : [], author: b[2], date: +b[3] * 1000, subject: b[4] });
        return { commits, bottom, mergeBase: await this.mergeBase(head, base), aheadCount: ahead.length };
    }
}

module.exports = { Mirror, expandHome };
