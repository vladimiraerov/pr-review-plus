// PR Review Plus: Gerrit-style pull request review in Kiro / VS Code.
//
// GitHub (API) provides the PR, its revisions, open PRs and review comments,
// and receives new comments. Everything else (diffs, file contents, conflict
// resolution, range-diff, the commit graph) is computed by git on a local
// mirror under prReview.mirrorRoot. Every view says which of the two it uses.

'use strict';

const vscode = require('vscode');
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { Mirror, expandHome } = require('./mirror');
const { GitHub, revisionsFromTimeline, parsePrUrl } = require('./github');
const { topoOrder, layout } = require('./graphLayout');
const { createComposer } = require('./composer');

const SRC_GITHUB = 'GitHub';
const SRC_LOCAL = 'local mirror';
const SCHEME = 'prreview';          // file content at a commit, for diff editors
const TEXT_SCHEME = 'prreview-text'; // generated text: conflict resolution, range-diff
const COMMIT_MSG = 'COMMIT_MSG';      // the commit message, listed like a file
// Header of a general comment on a commit message; the older form is still read.
const MSG_MARK = /^> (?:💬 )?\*\*Commit message\*\* of (?:commit )?\[?`([0-9a-f]{7,40})`(?:\]\([^)]*\))?(?: · [^\n]*?)?, line (\d+):/;

// "💬 Commented on commit [abc1234](link): subject", for comments made in a single commit.
async function commitHeader(sha) {
    const c = current;
    const known = (c.commits || []).find((x) => x.sha === sha);
    const subject = known ? known.subject : (await c.mirror.git(['log', '-1', '--format=%s', sha])).stdout.trim();
    const url = 'https://github.com/' + c.owner + '/' + c.repo + '/pull/' + c.number + '/commits/' + sha;
    return { sha7: short(sha), url, subject: subject.replace(/[*_`[\]]/g, '\\$&') };
}

let ctx, gh, reposView, prView, comments;
let current = null;                 // the PR being reviewed (see openPr)
const textDocs = new Map();         // TEXT_SCHEME uri -> content

// ------------------------------------------------------------------ helpers

function mirrorRoot() {
    return vscode.workspace.getConfiguration('prReview').get('mirrorRoot') || '~/github-plugin-repos-mirror';
}

// The GitHub CLI's token, when `gh` is installed and logged in (setting prReview.useGhCliToken).
let ghCliToken;
function ghCli() {
    if (ghCliToken !== undefined) return Promise.resolve(ghCliToken);
    const { execFile } = require('child_process');
    const candidates = ['gh', '/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh'];
    return new Promise((resolve) => {
        const tryNext = (i) => {
            if (i >= candidates.length) { ghCliToken = null; resolve(null); return; }
            execFile(candidates[i], ['auth', 'token'], { timeout: 5000 }, (err, out) => {
                if (err || !out.trim()) tryNext(i + 1);
                else { ghCliToken = out.trim(); resolve(ghCliToken); }
            });
        };
        tryNext(0);
    });
}

// Token order: a token set in PR Review, the editor's GitHub sign-in, the GitHub CLI.
async function token(interactive) {
    if (process.env.PR_REVIEW_TOKEN) return process.env.PR_REVIEW_TOKEN;   // tests and CI
    const pat = await ctx.secrets.get('prReview.token');
    if (pat) return pat;
    try {
        const s = await vscode.authentication.getSession('github', ['repo'], { silent: true });
        if (s) return s.accessToken;
    } catch (e) { /* no sign-in provider */ }
    if (vscode.workspace.getConfiguration('prReview').get('useGhCliToken', true)) {
        const t = await ghCli();
        if (t) return t;
    }
    if (!interactive) return null;
    try {
        const s = await vscode.authentication.getSession('github', ['repo'], { createIfNone: true });
        return s ? s.accessToken : null;
    } catch (e) {
        return null;
    }
}

function mirrorFor(owner, repo) {
    return new Mirror(mirrorRoot(), owner, repo, () => token(false));
}

function short(sha) { return sha.slice(0, 7); }

// cs: the commit new comments on this document attach to on GitHub
// (null: read only, e.g. a comparison between two revisions).
// rd: set on the documents of a comparison between revisions,
// {from, to, fromSha, toSha, rebased}; comments there become general PR comments.
function fileUri(o, r, n, sha, file, side, cs, rd) {
    const q = { o, r, n, sha, side, cs: cs || null };
    if (rd) q.rd = rd;
    return vscode.Uri.from({ scheme: SCHEME, path: '/' + file, query: JSON.stringify(q) });
}

const REV_MARK = /<!-- pr-review-plus:revdiff (\{.*?\}) -->/;

function readQuery(uri) {
    try { return JSON.parse(uri.query); } catch (e) { return {}; }
}

function showText(name, content) {
    const uri = vscode.Uri.from({ scheme: TEXT_SCHEME, path: '/' + name, query: String(Date.now()) });
    textDocs.set(uri.toString(), content);
    return vscode.workspace.openTextDocument(uri)
        .then((doc) => vscode.languages.setTextDocumentLanguage(doc, 'diff'))
        .then((doc) => vscode.window.showTextDocument(doc, { preview: false }));
}

function sourceHeader(lines) {
    return lines.map((l) => '# ' + l).join('\n') + '\n\n';
}

async function withProgress(title, fn) {
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, fn);
}

// GitHub access errors show the error and the command that fixes the gh
// login, with buttons to copy it or run it in a terminal.
const FIX_CMD = 'gh auth refresh -h github.com';

function offerFix(show, msg) {
    show(msg + '  Run: ' + FIX_CMD, 'Copy command', 'Run in terminal').then((pick) => {
        if (pick === 'Copy command') vscode.env.clipboard.writeText(FIX_CMD);
        if (pick === 'Run in terminal') {
            const t = vscode.window.createTerminal({ name: 'GitHub login' });
            t.show();
            t.sendText(FIX_CMD);
        }
        if (pick) { gh.resetAuth(); ghCliToken = undefined; }   // use the refreshed token next time
    });
}

function errorBox(e) {
    const msg = 'PR Review: ' + (e && e.message ? e.message : String(e));
    if (e && (e.rateLimited || e.status === 401 || e.samlOrg)) {
        offerFix(vscode.window.showErrorMessage, msg + (e.samlOrg ? ' (' + e.samlOrg + ' requires SAML SSO for your token)' : ''));
        return;
    }
    vscode.window.showErrorMessage(msg);
}

// ------------------------------------------------------------ repositories

class ReposTree {
    constructor() { this.changed = new vscode.EventEmitter(); this.onDidChangeTreeData = this.changed.event; this.pulls = new Map(); }
    refresh() { this.pulls.clear(); this.changed.fire(); }

    repos() {
        const listed = vscode.workspace.getConfiguration('prReview').get('repos') || [];
        const found = [];
        const root = expandHome(mirrorRoot());
        if (fs.existsSync(root)) {
            for (const owner of fs.readdirSync(root)) {
                const dir = path.join(root, owner);
                if (!fs.statSync(dir).isDirectory()) continue;
                for (const r of fs.readdirSync(dir)) if (r.endsWith('.git')) found.push(owner + '/' + r.slice(0, -4));
            }
        }
        return [...new Set([...listed, ...found])].sort();
    }

    getTreeItem(el) { return el; }

    async getChildren(el) {
        if (!el) {
            const items = this.repos().map((full) => {
                const [owner, repo] = full.split('/');
                const have = mirrorFor(owner, repo).exists();
                const it = new vscode.TreeItem(full, vscode.TreeItemCollapsibleState.Collapsed);
                it.owner = owner; it.repo = repo;
                it.contextValue = have ? 'repoPresent' : 'repoMissing';
                it.iconPath = new vscode.ThemeIcon(have ? 'repo' : 'cloud-download');
                it.description = have ? 'downloaded' : 'not downloaded';
                it.tooltip = have ? 'Local mirror: ' + mirrorFor(owner, repo).dir : 'Not downloaded yet: use the download button';
                return it;
            });
            if (!items.length) {
                const hint = new vscode.TreeItem('Add a repository, or open a PR by URL');
                hint.command = { command: 'prReview.openPrUrl', title: 'Open PR' };
                return [hint];
            }
            return items;
        }
        if (el.owner && !el.pr) {
            try {
                const pulls = await gh.openPulls(el.owner, el.repo);
                if (!pulls.length) return [new vscode.TreeItem('No open pull requests (' + SRC_GITHUB + ')')];
                return pulls.map((p) => {
                    const it = new vscode.TreeItem('#' + p.number + ' ' + p.title);
                    it.pr = p.number;
                    it.description = p.user.login + ' · ' + SRC_GITHUB;
                    it.tooltip = p.title + '\nfrom ' + p.head.label + ' into ' + p.base.ref + '\nSource: ' + SRC_GITHUB;
                    it.iconPath = new vscode.ThemeIcon('git-pull-request');
                    it.command = { command: 'prReview.openPr', title: 'Review', arguments: [el.owner, el.repo, p.number] };
                    return it;
                });
            } catch (e) {
                return [new vscode.TreeItem('Could not list PRs: ' + e.message)];
            }
        }
        return [];
    }
}

// --------------------------------------------------------------- the PR

// current = {owner, repo, number, pr, revs, base (current base tip), mirror,
//            view: {kind: 'one'|'range', from, to, left, right, label}, files, merges, threads}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';   // git's empty tree, the "parent" of a root commit

function viewLabel(v) {
    const n = current.revs.length;
    if (v.kind === 'commit') return 'Commit ' + short(v.right);
    if (v.kind === 'rebased') return 'Revision ' + (v.from + 1) + ' → ' + (v.to + 1) + ', ignoring rebases';
    return v.kind === 'one' ? 'Revision ' + (v.to + 1) + ' of ' + n : 'Revision ' + (v.from + 1) + ' → ' + (v.to + 1);
}

async function setView(kind, from, to) {
    const c = current, revs = c.revs;
    let left, right, conflicts = new Set();
    if (kind === 'one') { right = revs[to].sha; left = await c.mirror.mergeBase(right, c.base); }
    else if (kind === 'rebased') {
        // Revision `from` replayed onto the base of `to`: what remains in the diff is the author's own edits.
        right = revs[to].sha;
        const fromBase = await c.mirror.mergeBase(revs[from].sha, c.base), toBase = await c.mirror.mergeBase(right, c.base);
        const r = await c.mirror.rebasedTree(revs[from].sha, fromBase, toBase);
        left = r.tree; conflicts = r.conflicts;
    }
    else { left = revs[from].sha; right = revs[to].sha; }
    c.view = { kind, from, to, left, right, conflicts, latest: kind === 'one' && to === revs.length - 1 };
    c.files = await c.mirror.changedFiles(left, right);
    // The commits of the revision on the right, for the Commits list.
    c.commitsOf = to;
    c.commits = await c.mirror.commitsBetween(await c.mirror.mergeBase(revs[to].sha, c.base), revs[to].sha);
    await updateCommentPrompt();
    prView.refresh();
}

// The text in an empty comment box says where the comment goes and, in a
// single commit, the header it will start with.
async function updateCommentPrompt() {
    const c = current;
    if (!c || !comments) return;
    let text = 'Comment on GitHub · ' + viewLabel(c.view);
    if (c.view.kind === 'range' || c.view.kind === 'rebased') {
        const ed = vscode.window.activeTextEditor || vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === SCHEME);
        const file = ed && ed.document.uri.scheme === SCHEME ? path.basename(decodeURIComponent(ed.document.uri.path)) : 'file';
        text = 'Header: 💬 diff from revision ' + (c.view.from + 1) + ' (' + short(c.revs[c.view.from].sha) + ') to ' + (c.view.to + 1) +
            ' (' + short(c.revs[c.view.to].sha) + ')' + (c.view.kind === 'rebased' ? ', ignoring rebases' : '') +
            ' · ' + file + ' line N · link to GitHub\'s diff (⌘⌥C to see it written out)';
    }
    if (c.view.kind === 'commit') {
        const h = await commitHeader(c.view.right);
        text = 'Header: 💬 Commented on commit ' + h.sha7 + ': ' + h.subject.replace(/\\/g, '');
    }
    comments.ctl.options = { prompt: text, placeHolder: text };
}

// One commit on its own: its changes against its first parent.
async function viewCommit(sha) {
    const c = current;
    if (!c) return;
    try {
        const parents = await c.mirror.parents(sha);
        const left = parents[0] || EMPTY_TREE;
        const keep = { from: c.view.from, to: c.view.to };
        c.view = { kind: 'commit', from: keep.from, to: keep.to, left, right: sha, latest: false, merge: parents.length > 1 };
        c.files = await c.mirror.changedFiles(left, sha);
        await updateCommentPrompt();
        prView.refresh();
    } catch (e) { errorBox(e); }
}

async function openPr(owner, repo, number) {
    try {
        const m = mirrorFor(owner, repo);
        if (!m.exists()) {
            const go = await vscode.window.showInformationMessage(
                owner + '/' + repo + ' is not downloaded. Download it to ' + mirrorRoot() + ' to review it locally?', 'Download');
            if (go !== 'Download') return;
            await withProgress('Downloading ' + owner + '/' + repo + '…', () => m.download());
            reposView.refresh();
        }
        await withProgress('Loading PR #' + number + '…', async () => {
            const pr = await gh.pull(owner, repo, number);
            let revs = revisionsFromTimeline(await gh.timeline(owner, repo, number));
            if (!revs.length || revs[revs.length - 1].sha !== pr.head.sha) revs.push({ sha: pr.head.sha, how: 'current head', date: pr.updated_at });
            await m.ensure(number, [...new Set([...revs.map((r) => r.sha), pr.base.sha])], pr.base.ref);
            let baseTip = (await m.git(['rev-parse', '--verify', '--quiet', 'refs/heads/' + pr.base.ref], { allowFail: true })).stdout.trim() || pr.base.sha;
            // A merged PR is already in its base branch, so the branch tip would hide all of
            // its changes: compare against the base commit GitHub recorded for the PR instead.
            if ((await m.git(['merge-base', '--is-ancestor', pr.head.sha, baseTip], { allowFail: true })).ok) baseTip = pr.base.sha;
            const commits = await gh.pullCommits(owner, repo, number);
            current = { owner, repo, number, pr, revs, base: baseTip, mirror: m,
                merges: commits.filter((x) => x.parents.length === 2).map((x) => ({ sha: x.sha, subject: x.commit.message.split('\n')[0] })) };
            await setView('one', 0, revs.length - 1);
            await comments.load();
        });
        vscode.commands.executeCommand('prReview.pr.focus');
    } catch (e) { errorBox(e); }
}

class PrTree {
    constructor() { this.changed = new vscode.EventEmitter(); this.onDidChangeTreeData = this.changed.event; }
    refresh() { this.changed.fire(); }
    getTreeItem(el) { return el; }

    async getChildren(el) {
        const c = current;
        if (!c) {
            const it = new vscode.TreeItem('Open a PR from Repositories, or paste a PR URL');
            it.command = { command: 'prReview.openPrUrl', title: 'Open PR' };
            return [it];
        }
        if (!el) {
            const head = new vscode.TreeItem('#' + c.number + ' ' + c.pr.title);
            head.description = c.pr.user.login + ' · ' + SRC_GITHUB;
            head.tooltip = c.owner + '/' + c.repo + '\n' + c.pr.head.label + ' → ' + c.pr.base.ref + '\nSource: ' + SRC_GITHUB;
            head.iconPath = new vscode.ThemeIcon('git-pull-request');
            head.command = { command: 'vscode.open', title: 'Open on GitHub', arguments: [vscode.Uri.parse(c.pr.html_url)] };

            const rev = new vscode.TreeItem(viewLabel(c.view));
            rev.description = 'revisions from ' + SRC_GITHUB + ' · click to choose';
            rev.iconPath = new vscode.ThemeIcon('versions');
            rev.command = { command: 'prReview.pickRevision', title: 'Choose revision' };

            const files = new vscode.TreeItem('Files (' + c.files.length + ')', vscode.TreeItemCollapsibleState.Expanded);
            files.kind = 'files';
            files.description = short(c.view.left) + ' → ' + short(c.view.right) + ' · ' + SRC_LOCAL;
            files.tooltip = 'Diffs computed by git on the local mirror ' + c.mirror.dir;

            const graph = new vscode.TreeItem('Commit graph');
            graph.description = SRC_LOCAL;
            graph.iconPath = new vscode.ThemeIcon('git-merge');
            graph.command = { command: 'prReview.showGraph', title: 'Commit graph' };

            const commitsItem = new vscode.TreeItem('Commits (' + (c.commits || []).length + ')', vscode.TreeItemCollapsibleState.Collapsed);
            commitsItem.kind = 'commits';
            commitsItem.description = 'of revision ' + (c.commitsOf + 1) + ' · ' + SRC_LOCAL;
            commitsItem.tooltip = 'Click a commit to see only its own changes';

            if (c.view.kind === 'rebased') {
                files.description = 'revision ' + (c.view.from + 1) + ' replayed onto ' + short(c.view.right) + '\'s base · ' + SRC_LOCAL;
                files.tooltip = 'Only the author\'s edits between the two revisions: the older one replayed onto the newer one\'s base, then diffed by git on the local mirror';
            }
            if (c.view.kind === 'commit') {
                files.label = 'Files of ' + short(c.view.right) + ' (' + c.files.length + ')';
                files.description = (c.view.merge ? 'merge, vs first parent ' : 'vs parent ') + short(c.view.left) + ' · ' + SRC_LOCAL;
            }
            const out = [head, rev, commitsItem, files];
            if (c.merges.length) {
                const merges = new vscode.TreeItem('Conflict resolution (' + c.merges.length + ')', vscode.TreeItemCollapsibleState.Collapsed);
                merges.kind = 'merges';
                merges.description = SRC_LOCAL;
                merges.tooltip = 'How the conflicts of each merge commit were resolved (git show --remerge-diff on the local mirror)';
                out.push(merges);
            }
            out.push(graph);
            const cm = new vscode.TreeItem('Comments (' + comments.count() + ')', vscode.TreeItemCollapsibleState.Collapsed);
            cm.kind = 'comments';
            cm.description = SRC_GITHUB + (c.view.kind === 'range' || c.view.kind === 'rebased' ? ' · comments here become general PR comments' : '');
            cm.tooltip = 'Review comments on GitHub. New comments and replies are posted to GitHub.';
            out.push(cm);
            return out;
        }
        if (el.kind === 'files') {
            const msg = new vscode.TreeItem('Commit Message');
            msg.description = 'comments go to GitHub as general comments';
            msg.tooltip = (c.view.kind === 'range' || c.view.kind === 'rebased' ? 'The two revisions\' commit messages' : 'Commit message of ' + short(c.view.right)) +
                '\nText: ' + SRC_LOCAL + '\nComments: posted to ' + SRC_GITHUB + ' as general PR comments';
            msg.iconPath = new vscode.ThemeIcon('note');
            msg.command = { command: 'prReview.openCommitMessage', title: 'Commit message' };
            return [msg, ...(await Promise.all(c.files.map(async (f) => {
                const it = new vscode.TreeItem(path.basename(f.path));
                it.description = path.dirname(f.path) === '.' ? '' : path.dirname(f.path);
                it.description += (f.add == null ? ' · binary' : '  +' + f.add + ' −' + f.del);
                if (c.view.conflicts && c.view.conflicts.has(f.path)) {
                    it.description += ' · conflict when rebasing';
                    it.tooltip = (it.tooltip || '') + '\nReplaying the older revision onto the new base conflicted here: the left side shows conflict markers.';
                }
                it.tooltip = f.path + ' (' + f.status + ')\nDiff: ' + SRC_LOCAL + '\nViewed: kept locally';
                it.resourceUri = vscode.Uri.file('/' + f.path);
                it.file = f;
                it.checkboxState = (await isViewed(f)) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
                it.command = { command: 'prReview.openFile', title: 'Open diff', arguments: [f] };
                return it;
            })))];
        }
        if (el.kind === 'commits') {
            const whole = new vscode.TreeItem('Whole PR (revision ' + (c.commitsOf + 1) + ')');
            whole.iconPath = new vscode.ThemeIcon(c.view.kind === 'commit' ? 'circle-outline' : 'pass-filled');
            whole.description = c.view.kind === 'commit' ? '' : 'showing';
            whole.command = { command: 'prReview.wholePr', title: 'Whole PR' };
            return [whole, ...c.commits.map((cm) => {
                const it = new vscode.TreeItem(cm.subject);
                const on = c.view.kind === 'commit' && c.view.right === cm.sha;
                it.description = short(cm.sha) + ' · ' + cm.author + (cm.parents.length > 1 ? ' · merge' : '') + (on ? ' · showing' : '');
                it.tooltip = cm.sha + '\n' + cm.subject + '\nSource: ' + SRC_LOCAL;
                it.iconPath = new vscode.ThemeIcon(on ? 'pass-filled' : (cm.parents.length > 1 ? 'git-merge' : 'git-commit'));
                it.command = { command: 'prReview.viewCommit', title: 'Show this commit', arguments: [cm.sha] };
                return it;
            })];
        }
        if (el.kind === 'merges') {
            return c.merges.map((m) => {
                const it = new vscode.TreeItem(short(m.sha) + ' ' + m.subject);
                it.description = SRC_LOCAL;
                it.iconPath = new vscode.ThemeIcon('git-merge');
                it.command = { command: 'prReview.conflictResolution', title: 'Conflict resolution', arguments: [m.sha] };
                return it;
            });
        }
        if (el.kind === 'comments') return comments.treeItems();
        return [];
    }
}

// Viewed, kept locally per PR and file, for the file's content at the right
// side: a file that changes in a later revision shows unviewed again.
async function blobAt(sha, file) {
    const r = await current.mirror.git(['rev-parse', '--verify', '--quiet', sha + ':' + file], { allowFail: true });
    return r.stdout.trim();
}

function viewedKey(f) { return 'viewed:' + current.owner + '/' + current.repo + '#' + current.number + ':' + f.path; }

async function isViewed(f) {
    const stored = ctx.globalState.get(viewedKey(f));
    return !!stored && stored === (await blobAt(current.view.right, f.path) || 'deleted');
}

async function setViewed(f, on) {
    await ctx.globalState.update(viewedKey(f), on ? (await blobAt(current.view.right, f.path) || 'deleted') : undefined);
}

// --------------------------------------------------------------- commands

async function pickRevision() {
    const c = current;
    if (!c) return;
    const n = c.revs.length;
    const desc = (r) => r.how + (r.date ? ' · ' + new Date(r.date).toLocaleString() : '');
    const items = [];
    c.revs.forEach((r, i) => items.push({ label: 'Revision ' + (i + 1) + (i === n - 1 ? ' (latest)' : ''),
        description: short(r.sha) + ' · ' + desc(r), detail: 'The PR as of this revision, against its base. Diff: ' + SRC_LOCAL, kind: 'one', i }));
    if (n > 1) {
        items.push({ label: 'Between revisions', kind: vscode.QuickPickItemKind.Separator });
        for (let i = 0; i < n - 1; i++) {
            items.push({ label: 'Revision ' + (i + 1) + ' → ' + n, description: short(c.revs[i].sha) + ' → ' + short(c.revs[n - 1].sha),
                detail: 'What changed between the two revisions. Diff: ' + SRC_LOCAL, kind: 'range', i });
            items.push({ label: 'Revision ' + (i + 1) + ' → ' + n + ', ignoring rebases', description: 'side by side',
                detail: 'Only the author\'s edits: revision ' + (i + 1) + ' replayed onto revision ' + n + '\'s base, then diffed. ' + SRC_LOCAL, kind: 'rebased', i });
            items.push({ label: 'Revision ' + (i + 1) + ' → ' + n + ', commit by commit', description: 'git range-diff',
                detail: 'Commits matched across the two revisions, as text. ' + SRC_LOCAL, kind: 'rangediff', i });
        }
    }
    const pick = await vscode.window.showQuickPick(items, { title: 'PR #' + c.number + ' · revisions from ' + SRC_GITHUB, matchOnDescription: true });
    if (!pick) return;
    try {
        if (pick.kind === 'one') await setView('one', pick.i, pick.i);
        else if (pick.kind === 'range') await setView('range', pick.i, n - 1);
        else if (pick.kind === 'rebased') await setView('rebased', pick.i, n - 1);
        else {
            const text = await c.mirror.rangeDiff(c.revs[pick.i].sha, c.revs[n - 1].sha, c.base);
            await showText('range-diff ' + (pick.i + 1) + '-' + n + '.diff', sourceHeader([
                'PR #' + c.number + ': revision ' + (pick.i + 1) + ' → ' + n + ', ignoring rebases',
                'Source: ' + SRC_LOCAL + ' (git range-diff in ' + c.mirror.dir + ')',
                '= unchanged commit, ! changed, < dropped, > added']) + (text || '(no commits)\n'));
        }
    } catch (e) { errorBox(e); }
}

async function openFile(f) {
    const c = current, v = c.view;
    const cmp = v.kind === 'range' || v.kind === 'rebased';
    const cs = cmp ? null : v.right;
    const rd = cmp ? { from: v.from + 1, to: v.to + 1, fromSha: c.revs[v.from].sha, toSha: c.revs[v.to].sha, rebased: v.kind === 'rebased' } : undefined;
    const left = fileUri(c.owner, c.repo, c.number, v.left, f.oldPath || f.path, 'LEFT', cs, rd);
    const right = fileUri(c.owner, c.repo, c.number, v.right, f.path, 'RIGHT', cs, rd);
    const title = path.basename(f.path) + ' (' + viewLabel(v) + ') · ' + SRC_LOCAL;
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
}

async function openCommitMessageAt(t) {
    const c = current, q = readQuery(t.uri);
    const left = fileUri(c.owner, c.repo, c.number, 'none', COMMIT_MSG, 'LEFT', null);
    await vscode.commands.executeCommand('vscode.diff', left, t.uri, 'Commit Message (' + short(q.sha) + ') · ' + SRC_LOCAL, { selection: t.range });
    t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
}

// The commit message as a diff: against nothing for a revision or a commit,
// against the older revision's message in a comparison.
async function openCommitMessage() {
    const c = current, v = c.view;
    const rightSha = v.right;
    const leftSha = v.kind === 'range' ? v.left : v.kind === 'rebased' ? c.revs[v.from].sha : 'none';
    const left = fileUri(c.owner, c.repo, c.number, leftSha, COMMIT_MSG, 'LEFT', null);
    const right = fileUri(c.owner, c.repo, c.number, rightSha, COMMIT_MSG, 'RIGHT', rightSha);
    await vscode.commands.executeCommand('vscode.diff', left, right,
        'Commit Message (' + viewLabel(v) + ') · ' + SRC_LOCAL + ', comments to ' + SRC_GITHUB, { preview: true });
}

async function conflictResolution(sha) {
    const c = current;
    try {
        const parents = await c.mirror.parents(sha);
        const text = await c.mirror.remergeDiff(sha);
        await showText('conflict-resolution ' + short(sha) + '.diff', sourceHeader([
            'Conflict resolution of merge ' + short(sha) + ' (parents ' + parents.map(short).join(', ') + ')',
            'How the conflicts were resolved: the merge result against git\'s own automatic merge of its parents.',
            'Source: ' + SRC_LOCAL + ' (git show --remerge-diff in ' + c.mirror.dir + ')']) +
            (text.trim() ? text : '(no manual changes: the merge is exactly what git merges automatically)\n'));
    } catch (e) { errorBox(e); }
}

async function showGraph() {
    const c = current;
    if (!c) return;
    try {
        const g = await c.mirror.graphCommits(c.pr.head.sha, c.base);
        const bySha = new Map(g.commits.map((x) => [x.sha, x]));
        const lay = layout(topoOrder(bySha, [c.pr.head.sha, c.base], g.bottom));
        const refs = new Map();
        const add = (sha, name, kind) => { if (!refs.has(sha)) refs.set(sha, []); refs.get(sha).push({ name, kind }); };
        add(c.pr.head.sha, 'pr/' + c.number, 'head');
        add(c.base, c.pr.base.ref, 'base');
        add(g.mergeBase, 'merge-base', 'mb');
        const panel = vscode.window.createWebviewPanel('prReview.graph', 'Commit graph · #' + c.number, vscode.ViewColumn.Active, { enableScripts: false });
        panel.webview.html = graphHtml(lay, refs, c, g);
    } catch (e) { errorBox(e); }
}

function esc(s) { return String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch])); }

function graphHtml(g, refs, c, info) {
    const COLORS = ['#e5534b', '#57ab5a', '#c69026', '#539bf5', '#b083f0', '#39c5cf', '#e0823d', '#d16d9e'];
    const ROW = 22, LANE = 14, PAD = 8, gw = PAD * 2 + g.width * LANE;
    const x = (col) => PAD + col * LANE + LANE / 2, y = (r) => r * ROW + ROW / 2;
    let svg = '';
    for (const e of g.edges) {
        const color = COLORS[e.color % COLORS.length], p0 = e.points[0];
        if (e.stub) { svg += `<line x1="${x(p0[0])}" y1="${y(p0[1])}" x2="${x(p0[0])}" y2="${y(p0[1]) + ROW * 0.6}" stroke="${color}" stroke-width="2" stroke-dasharray="2 3"/>`; continue; }
        let d = 'M' + x(p0[0]) + ' ' + y(p0[1]);
        for (let i = 1; i < e.points.length; i++) {
            const a = e.points[i - 1], b = e.points[i];
            d += a[0] === b[0] ? ` L${x(b[0])} ${y(b[1])}` : ` C${x(a[0])} ${y(a[1]) + ROW * 0.6} ${x(b[0])} ${y(b[1]) - ROW * 0.6} ${x(b[0])} ${y(b[1])}`;
        }
        svg += `<path d="${d}" stroke="${color}" stroke-width="2" fill="none"/>`;
    }
    g.rows.forEach((row, r) => {
        const color = COLORS[row.color % COLORS.length];
        svg += `<circle cx="${x(row.col)}" cy="${y(r)}" r="4" stroke="${color}" stroke-width="2" style="fill:${row.commit.parents.length > 1 ? 'var(--vscode-editor-background)' : color}"/>`;
    });
    const rows = g.rows.map((row) => {
        const cm = row.commit;
        const pills = (refs.get(cm.sha) || []).map((ref) => `<span class="ref ${ref.kind}">${esc(ref.name)}</span>`).join('');
        return `<div class="row"><span class="sha">${cm.sha.slice(0, 7)}</span>${pills}<span class="subj">${esc(cm.subject)}</span><span class="meta">${esc(cm.author)}, ${new Date(cm.date).toLocaleDateString()}</span></div>`;
    }).join('');
    return `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);margin:0;padding:12px 16px}
h3{margin:0 0 2px;font-size:14px} .sub{color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:10px}
.body{position:relative} svg{position:absolute;left:0;top:0}
.row{height:${ROW}px;display:flex;align-items:center;gap:6px;white-space:nowrap;font-size:12px;padding-left:${gw}px}
.row:hover{background:var(--vscode-list-hoverBackground)}
.sha{font-family:var(--vscode-editor-font-family);color:var(--vscode-descriptionForeground)}
.subj{overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0} .meta{color:var(--vscode-descriptionForeground)}
.ref{font-family:var(--vscode-editor-font-family);font-size:11px;padding:0 6px;border-radius:6px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.ref.head{background:#2ea04333;color:#3fb950;font-weight:600} .ref.mb{background:#8250df33;color:#a371f7}
</style></head><body>
<h3>Commit graph · #${c.number} ${esc(c.pr.title)}</h3>
<div class="sub">${esc(c.pr.base.ref)} … ${esc(c.pr.head.label)} · ${info.aheadCount} ahead · Source: ${SRC_LOCAL} (git log in ${esc(c.mirror.dir)})</div>
<div class="body"><svg width="${gw}" height="${g.rows.length * ROW}">${svg}</svg>${rows}</div>
</body></html>`;
}

// --------------------------------------------------------------- comments

// GitHub review comments as editor comment threads on the latest revision's
// diff (RIGHT = PR head, LEFT = merge base), plus posting new ones and replies.
class Comments {
    constructor() {
        this.ctl = vscode.comments.createCommentController('prReview.comments', 'PR Review (GitHub)');
        this.ctl.commentingRangeProvider = {
            provideCommentingRanges: (doc) => {
                if (doc.uri.scheme !== SCHEME) return [];
                const q = readQuery(doc.uri);
                if (decodeURIComponent(doc.uri.path.slice(1)) === COMMIT_MSG) {
                    return q.side === 'RIGHT' ? [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)] : [];
                }
                if (q.rd) return [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)];
                if (!q.cs) return [];
                // In a single commit's diff the left side is the commit's parent, not part of the PR diff.
                if (q.side === 'LEFT' && current && current.view.kind === 'commit' && current.view.right === q.cs) return [];
                return [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)];
            },
        };
        this.ctl.options = { placeHolder: 'Comment on GitHub (posted when you press Comment)', prompt: 'Comment on GitHub' };
        this.threads = [];
        this.raw = [];
    }

    count() { return this.raw.length; }

    toComment(c) {
        return { body: new vscode.MarkdownString(c.body), mode: vscode.CommentMode.Preview,
            author: { name: c.user.login + ' · ' + SRC_GITHUB }, timestamp: new Date(c.created_at), githubId: c.id };
    }

    async load() {
        this.threads.forEach((t) => t.dispose());
        this.threads = [];
        const c = current;
        this.raw = await gh.reviewComments(c.owner, c.repo, c.number);
        const mb = await c.mirror.mergeBase(c.pr.head.sha, c.base);
        const roots = new Map();
        for (const cm of this.raw) {
            const root = cm.in_reply_to_id || cm.id;
            if (!roots.has(root)) roots.set(root, []);
            roots.get(root).push(cm);
        }
        for (const [, list] of roots) {
            const first = list[0];
            const side = first.side || 'RIGHT';
            let uri, line, outdated = first.line == null;
            if (!outdated) {
                uri = fileUri(c.owner, c.repo, c.number, side === 'LEFT' ? mb : c.pr.head.sha, first.path, side, c.pr.head.sha);
                line = first.line;
            } else {
                // Outdated: shown, like Gerrit, on the revision it was written on.
                const sha = first.original_commit_id;
                if (!(await c.mirror.has(sha))) await c.mirror.ensure(c.number, [sha]).catch(() => {});
                const leftSha = side === 'LEFT' ? await c.mirror.mergeBase(sha, c.base).catch(() => sha) : sha;
                uri = fileUri(c.owner, c.repo, c.number, leftSha, first.path, side, sha);
                line = first.original_line || 1;
            }
            const t = this.ctl.createCommentThread(uri, new vscode.Range(line - 1, 0, line - 1, 0), list.map((x) => this.toComment(x)));
            t.label = SRC_GITHUB + (outdated ? ' · outdated (written on ' + short(first.original_commit_id) + ')' : '');
            t.canReply = true;
            t.rootId = first.id;
            t.outdated = outdated;
            t.commitSha = outdated ? first.original_commit_id : c.pr.head.sha;
            t.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
            this.threads.push(t);
        }
        // General PR comments made on a commit message (they quote it): back on their line.
        const general = await gh.issueComments(c.owner, c.repo, c.number);
        for (const g of general) {
            const m = (g.body || '').match(REV_MARK);
            if (!m) continue;
            let d;
            try { d = JSON.parse(m[1]); } catch (e) { continue; }
            const rd = { from: d.from, to: d.to, fromSha: d.fromSha, toSha: d.toSha, rebased: d.rebased };
            const uri = fileUri(c.owner, c.repo, c.number, d.sha, d.path, d.side, null, rd);
            const text = g.body.replace(REV_MARK, '').replace(/^💬 \*\*Commented on the diff[^\n]*\n(> [^\n]*\n)?\n?/, '').trim();
            const t = this.ctl.createCommentThread(uri, new vscode.Range(d.line - 1, 0, d.line - 1, 0), [this.toComment(Object.assign({}, g, { body: text }))]);
            t.label = SRC_GITHUB + ' · general comment on revision ' + d.from + ' → ' + d.to + (d.rebased ? ', ignoring rebases' : '');
            t.canReply = true; t.general = true;
            t.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
            this.threads.push(t);
            this.raw.push(g);
        }
        const byMsg = new Map();
        for (const g of general) {
            const m = (g.body || '').match(MSG_MARK);
            if (!m) continue;
            const key = m[1] + ':' + m[2];
            if (!byMsg.has(key)) byMsg.set(key, { sha: m[1], line: +m[2], list: [] });
            byMsg.get(key).list.push(g);
        }
        for (const { sha, line, list } of byMsg.values()) {
            const full = c.revs.map((r) => r.sha).concat((c.commits || []).map((x) => x.sha)).find((s) => s.startsWith(sha)) || sha;
            if (full.length !== 40) continue;
            const uri = fileUri(c.owner, c.repo, c.number, full, COMMIT_MSG, 'RIGHT', full);
            const t = this.ctl.createCommentThread(uri, new vscode.Range(line - 1, 0, line - 1, 0),
                list.map((x) => this.toComment(Object.assign({}, x, { body: x.body.replace(/^(> .*\n)+\n?/, '') }))));
            t.label = SRC_GITHUB + ' · general comment on the commit message';
            t.canReply = true;
            t.general = true;
            t.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
            this.threads.push(t);
            this.raw.push(...list);
        }
        prView.refresh();
    }

    treeItems() {
        if (!this.raw.length) return [new vscode.TreeItem('No review comments (' + SRC_GITHUB + ')')];
        return this.threads.map((t) => {
            const first = t.comments[0];
            const it = new vscode.TreeItem(path.basename(t.uri.path) + ':' + (t.range.start.line + 1));
            it.description = (t.outdated ? 'outdated · ' : '') + first.author.name.split(' ·')[0] + ': ' + first.body.value.split('\n')[0].slice(0, 60);
            it.tooltip = first.body.value + '\n\nSource: ' + SRC_GITHUB;
            it.iconPath = new vscode.ThemeIcon(t.outdated ? 'comment' : 'comment-discussion');
            it.command = { command: 'prReview.openThread', title: 'Open', arguments: [t] };
            return it;
        });
    }

    // Opens the diff a thread belongs to (the latest revision, or for an
    // outdated one the revision it was written on) at the thread's line.
    // A comment on the commit message: a general PR comment quoting the line.
    async submitGeneral(reply) {
        const c = current, t = reply.thread, q = readQuery(t.uri);
        if (!(await token(true))) { vscode.window.showErrorMessage('Sign in to GitHub (or set a token) to post comments.'); return; }
        const body = await this.bodyFor(t, reply.text);
        try {
            const posted = await gh.conversationComment(c.owner, c.repo, c.number, body);
            t.label = SRC_GITHUB + ' · general comment on the commit message';
            t.canReply = true;
            t.general = true;
            if (!this.threads.includes(t)) this.threads.push(t);
            t.comments = [...t.comments, this.toComment(Object.assign({}, posted, { body: reply.text }))];
            this.raw.push(posted);
            prView.refresh();
            vscode.window.setStatusBarMessage('General comment posted to GitHub', 4000);
        } catch (e) { errorBox(new Error('could not post to GitHub: ' + e.message)); }
    }

    // Drafts: Kiro empties the comment box when one of its buttons runs, so
    // Preview and Rephrase keep the text as an editable draft in the thread.
    setDraft(t, text) {
        const others = t.comments.filter((x) => !x.isDraft);
        const draft = { body: text, mode: vscode.CommentMode.Editing, isDraft: true, contextValue: 'draft',
            author: { name: 'Draft · not posted yet' } };
        t.comments = [...others, draft];
        t.canReply = false;            // one box at a time: the draft's own buttons post it
        t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        return draft;
    }

    dropDraft(t) { t.comments = t.comments.filter((x) => !x.isDraft); t.canReply = true; }

    // Nothing to post: an empty box, or a template with nothing written under it.
    async isEmpty(t, text) {
        if (!text || !text.trim()) return true;
        const tpl = await this.templateFor(t).catch(() => '');
        return !!tpl && text.trim() === tpl.trim();
    }

    threadOf(comment) { return this.threads.concat(this.pending || []).find((t) => t.comments.includes(comment)); }

    draftText(comment) { return typeof comment.body === 'string' ? comment.body : comment.body.value; }

    async open(t) {
        const qq = readQuery(t.uri);
        if (t.general && qq.rd) {
            // Back to the comparison the comment was made on, at its line.
            await setView(qq.rd.rebased ? 'rebased' : 'range', qq.rd.from - 1, qq.rd.to - 1);
            const f = current.files.find((x) => x.path === decodeURIComponent(t.uri.path.slice(1)));
            if (f) await openFile(f);
            const ed = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === t.uri.toString());
            if (ed) ed.revealRange(t.range, vscode.TextEditorRevealType.InCenter);
            t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
            return;
        }
        if (t.general) {
            await openCommitMessageAt(t);
            return;
        }
        const c = current, q = readQuery(t.uri), file = decodeURIComponent(t.uri.path.slice(1));
        const rightSha = q.side === 'LEFT' ? (t.outdated ? t.commitSha : c.pr.head.sha) : q.sha;
        const leftSha = q.side === 'LEFT' ? q.sha : await c.mirror.mergeBase(rightSha, c.base);
        const left = fileUri(c.owner, c.repo, c.number, leftSha, file, 'LEFT', q.cs);
        const right = fileUri(c.owner, c.repo, c.number, rightSha, file, 'RIGHT', q.cs);
        await vscode.commands.executeCommand('vscode.diff', left, right,
            path.basename(file) + (t.outdated ? ' (outdated comment, ' + short(t.commitSha) + ')' : ' (latest)') + ' · ' + SRC_LOCAL,
            { selection: t.range });
        // Show the thread open, not just its marker in the gutter.
        t.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
        const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === t.uri.toString());
        if (editor) editor.revealRange(t.range, vscode.TextEditorRevealType.InCenter);
    }

    // A comment on a comparison between revisions: header, quoted line, link, hidden marker.
    async revDiffBody(t, text, opts) {
        const c = current, q = readQuery(t.uri), rd = q.rd, file = decodeURIComponent(t.uri.path.slice(1));
        const line = t.range.start.line + 1;
        const quoted = (await vscode.workspace.openTextDocument(t.uri)).lineAt(line - 1).text;
        const hash = crypto.createHash('sha256').update(file).digest('hex');
        // GitHub's direct comparison; for the old side of a rebase-ignoring diff, line numbers
        // are of the replayed file, so the link goes to the file only.
        const anchor = '#diff-' + hash + (q.side === 'RIGHT' ? 'R' + line : rd.rebased ? '' : 'L' + line);
        const url = 'https://github.com/' + c.owner + '/' + c.repo + '/compare/' + rd.fromSha + '..' + rd.toSha + anchor;
        const marker = '<!-- pr-review-plus:revdiff ' + JSON.stringify({ path: file, line, side: q.side, sha: q.sha,
            from: rd.from, to: rd.to, fromSha: rd.fromSha, toSha: rd.toSha, rebased: !!rd.rebased }) + ' -->';
        const header = '💬 **Commented on the diff from revision ' + rd.from + ' (`' + short(rd.fromSha) + '`) to revision ' + rd.to +
            ' (`' + short(rd.toSha) + '`)' + (rd.rebased ? ', ignoring rebases' : '') + '** · `' + file + '` line ' + line +
            ' (' + (q.side === 'RIGHT' ? 'new' : 'old') + ' side) · [see this diff on GitHub](' + url + ')' +
            (rd.rebased ? ' (GitHub\'s view includes the rebase)' : '') + '\n> ' + (quoted || ' ') + '\n\n';
        if (opts && opts.headerOnly) return header;
        // Text that already starts with the header (from the template) is kept as written.
        const body = text.startsWith('💬 **Commented on the diff') ? text.trimEnd() : header + text;
        return REV_MARK.test(body) ? body : body + '\n\n' + marker;
    }

    async submitRevDiff(reply) {
        const c = current, t = reply.thread;
        if (!(await token(true))) { vscode.window.showErrorMessage('Sign in to GitHub (or set a token) to post comments.'); return; }
        try {
            const posted = await gh.conversationComment(c.owner, c.repo, c.number, await this.revDiffBody(t, reply.text));
            t.label = SRC_GITHUB + ' · general comment on this revision diff';
            t.canReply = true;
            t.general = true;
            if (!this.threads.includes(t)) this.threads.push(t);
            t.comments = [...t.comments, this.toComment(Object.assign({}, posted, { body: reply.text }))];
            this.raw.push(posted);
            prView.refresh();
            vscode.window.setStatusBarMessage('General comment posted to GitHub, with a link to the revision diff', 4000);
        } catch (e) { errorBox(new Error('could not post to GitHub: ' + e.message)); }
    }

    // The exact text that will be posted for a draft in thread t (header included).
    async bodyFor(t, text) {
        const c = current, q = readQuery(t.uri);
        if (q.rd) return this.revDiffBody(t, text);
        if (/^(> )?💬 \*\*Comm/.test(text)) return text;     // header already there (template)
        if (decodeURIComponent(t.uri.path.slice(1)) === COMMIT_MSG) {
            const line = t.range.start.line + 1;
            const doc = await vscode.workspace.openTextDocument(t.uri);
            const h = await commitHeader(q.sha);
            return '> 💬 **Commit message** of commit [`' + h.sha7 + '`](' + h.url + ') · ' + h.subject + ', line ' + line + ':\n> ' +
                (doc.lineAt(line - 1).text || ' ') + '\n\n' + text;
        }
        // A new comment made while viewing one commit says which commit it is about.
        if (!t.rootId && c.view.kind === 'commit' && q.cs === c.view.right) {
            const h = await commitHeader(q.cs);
            return '💬 **Commented on commit [`' + h.sha7 + '`](' + h.url + '): ' + h.subject + '**\n\n' + text;
        }
        return text;
    }

    // The header a comment in thread t starts with, to show it as an editable template.
    async templateFor(t) {
        if (readQuery(t.uri).rd) return this.revDiffBody(t, '', { headerOnly: true });
        return this.bodyFor(t, '');
    }

    // From the comment widget: a new thread (no rootId yet) or a reply.
    async submit(reply) {
        const c = current, t = reply.thread;
        if (!c) return;
        if (await this.isEmpty(t, reply.text)) { vscode.window.showWarningMessage('Write your comment first (under the header, if there is one).'); return; }
        const q = readQuery(t.uri);
        if (decodeURIComponent(t.uri.path.slice(1)) === COMMIT_MSG) return this.submitGeneral(reply);
        if (q.rd) return this.submitRevDiff(reply);
        if (!t.rootId && !q.cs) { vscode.window.showWarningMessage('A comparison between revisions is read only: open a revision or a commit to comment.'); return; }
        if (!(await token(true))) { vscode.window.showErrorMessage('Sign in to GitHub (or set a token) to post comments.'); return; }
        try {
            const body = await this.bodyFor(t, reply.text);
            const posted = t.rootId
                ? await gh.reply(c.owner, c.repo, c.number, t.rootId, reply.text)
                : await gh.comment(c.owner, c.repo, c.number, { body: body, sha: q.cs,
                    path: decodeURIComponent(t.uri.path.slice(1)), line: t.range.start.line + 1, side: q.side });
            if (!t.rootId) { t.rootId = posted.id; t.label = SRC_GITHUB; t.canReply = true; this.threads.push(t); }
            t.comments = [...t.comments, this.toComment(posted)];
            this.raw.push(posted);
            prView.refresh();
            vscode.window.setStatusBarMessage('Comment posted to GitHub', 4000);
        } catch (e) {
            errorBox(new Error('could not post to GitHub: ' + e.message +
                (e.status === 422 ? ' (GitHub only accepts comments on lines that are part of the PR diff as of that commit)' : '')));
        }
    }
}

async function prComment() {
    const c = current;
    if (!c) return;
    const body = await vscode.window.showInputBox({ title: 'Comment on PR #' + c.number + ' (posted to GitHub)', prompt: 'Markdown is fine', ignoreFocusOut: true });
    if (!body) return;
    if (!(await token(true))) return;
    try {
        await gh.conversationComment(c.owner, c.repo, c.number, body);
        vscode.window.showInformationMessage('Comment posted to GitHub on #' + c.number);
    } catch (e) { errorBox(e); }
}

// What a rephrase needs to know: the PR, what it changes, what is being viewed,
// and the code around the commented line (from the local mirror).
async function rephraseContext(t) {
    const c = current, q = readQuery(t.uri), file = decodeURIComponent(t.uri.path.slice(1));
    const v = c.view, lines = [];
    lines.push('Pull request: ' + c.pr.html_url + ' (' + c.owner + '/' + c.repo + ' #' + c.number + '): ' + c.pr.title);
    lines.push('From ' + c.pr.head.label + ' into ' + c.pr.base.ref + ', by ' + c.pr.user.login);
    if (c.pr.body) lines.push('Description:\n' + c.pr.body.slice(0, 1500));
    lines.push('Files changed (' + c.files.length + '): ' + c.files.slice(0, 60).map((f) => f.path).join(', '));
    lines.push('Being reviewed: ' + (v.kind === 'commit'
        ? 'a single commit ' + short(v.right) + ' (' + ((c.commits || []).find((x) => x.sha === v.right) || {}).subject + ')'
        : viewLabel(v)));
    const line = t.range.start.line + 1;
    if (file === COMMIT_MSG) {
        lines.push('The comment is on line ' + line + ' of the commit message of ' + short(q.sha) + ':');
        lines.push('```\n' + await c.mirror.commitMessage(q.sha) + '\n```');
    } else {
        lines.push('The comment is on ' + file + ' line ' + line + ' (' + (q.side === 'LEFT' ? 'old' : 'new') + ' side, commit ' + short(q.sha) + ').');
        const content = (await c.mirror.show(q.sha, file)).split('\n');
        const from = Math.max(1, line - 15), to = Math.min(content.length, line + 15);
        const snippet = [];
        for (let i = from; i <= to; i++) snippet.push((i === line ? '>' : ' ') + String(i).padStart(5) + '  ' + content[i - 1]);
        lines.push('Code around that line (> marks it):\n```\n' + snippet.join('\n') + '\n```');
    }
    lines.push('The full code is in the local mirror ' + c.mirror.dir + ' (a bare git repo; commit ' + q.sha + ').');
    return lines.join('\n');
}

// --------------------------------------------------------------- activate

function activate(context) {
    ctx = context;
    gh = new GitHub(() => token(false));
    gh.onSaml = (org) => offerFix(vscode.window.showWarningMessage,
        'PR Review: ' + org + ' requires SAML SSO and your GitHub token is not authorized for it, so its requests go anonymous (60/hour).');
    reposView = new ReposTree();
    prView = new PrTree();
    comments = new Comments();

    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
            provideTextDocumentContent: async (uri) => {
                const q = readQuery(uri);
                const m = mirrorFor(q.o, q.r);
                const file = decodeURIComponent(uri.path.slice(1));
                if (file === COMMIT_MSG) return q.sha === 'none' ? '' : m.commitMessage(q.sha);
                return m.show(q.sha, file);
            },
        }),
        vscode.workspace.registerTextDocumentContentProvider(TEXT_SCHEME, {
            provideTextDocumentContent: (uri) => textDocs.get(uri.toString()) || '',
        }),
        vscode.window.registerTreeDataProvider('prReview.repos', reposView),
        comments.ctl,
    );
    const pv = vscode.window.createTreeView('prReview.pr', { treeDataProvider: prView, showCollapseAll: true });
    // The comment box's grey preview names the file being looked at.
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e && e.document.uri.scheme === SCHEME) updateCommentPrompt();
    }));
    pv.onDidChangeCheckboxState(async (e) => {
        for (const [item, state] of e.items) if (item.file) await setViewed(item.file, state === vscode.TreeItemCheckboxState.Checked);
    });
    context.subscriptions.push(pv);

    const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));
    reg('prReview.openPr', openPr);
    reg('prReview.openPrUrl', async () => {
        const url = await vscode.window.showInputBox({ title: 'Review a pull request', prompt: 'Paste a GitHub PR URL', placeHolder: 'https://github.com/owner/repo/pull/123', ignoreFocusOut: true });
        const p = url && parsePrUrl(url);
        if (url && !p) vscode.window.showErrorMessage('Not a GitHub pull request URL');
        if (p) openPr(p.owner, p.repo, p.number);
    });
    reg('prReview.addRepo', async () => {
        const v = await vscode.window.showInputBox({ title: 'Add a repository', prompt: 'owner/repo or a GitHub URL', ignoreFocusOut: true });
        const m = v && v.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').match(/^([^/\s]+)\/([^/\s]+)/);
        if (!m) return;
        const cfg = vscode.workspace.getConfiguration('prReview');
        const list = new Set(cfg.get('repos') || []);
        list.add(m[1] + '/' + m[2]);
        await cfg.update('repos', [...list], vscode.ConfigurationTarget.Global);
        reposView.refresh();
    });
    reg('prReview.downloadRepo', async (item) => {
        try {
            await withProgress('Downloading ' + item.owner + '/' + item.repo + ' to ' + mirrorRoot() + '…', () => mirrorFor(item.owner, item.repo).download());
            reposView.refresh();
        } catch (e) { errorBox(e); }
    });
    reg('prReview.refreshRepos', () => reposView.refresh());
    reg('prReview.refreshPr', () => current && openPr(current.owner, current.repo, current.number));
    reg('prReview.pickRevision', pickRevision);
    reg('prReview.openFile', openFile);
    reg('prReview.conflictResolution', conflictResolution);
    reg('prReview.showGraph', showGraph);
    reg('prReview.createComment', (reply) => comments.submit(reply));
    reg('prReview.openThread', (t) => comments.open(t));
    reg('prReview.viewCommit', viewCommit);
    reg('prReview.openCommitMessage', openCommitMessage);
    const composer = createComposer({
        render: (text) => gh.renderMarkdown(current.owner, current.repo, text),
        bodyFor: (t, text) => comments.bodyFor(t, text),
        post: (t, text) => { comments.dropDraft(t); return comments.submit({ thread: t, text }); },
        useText: (t, text) => comments.setDraft(t, text),
        where: () => current ? current.owner + '/' + current.repo + ' #' + current.number : '',
        context: (t) => rephraseContext(t),
    });
    // From the comment box: keep the text as a draft, then preview / rephrase it.
    const fromBox = (fn) => async (reply) => {
        comments.pending = (comments.pending || []).concat([reply.thread]);
        comments.setDraft(reply.thread, reply.text);
        await fn(reply).catch(errorBox);
    };
    // From a draft's own buttons (the comment object, with its edited text).
    const fromDraft = (fn) => async (comment) => {
        const t = comments.threadOf(comment);
        if (!t) return;
        const text = comments.draftText(comment);
        comments.setDraft(t, text);
        await fn({ thread: t, text }).catch(errorBox);
    };
    reg('prReview.previewComment', fromBox(composer.preview));
    reg('prReview.rephraseComment', fromBox(composer.rephrase));
    // Formatting, like GitHub's comment toolbar: wraps the selection in the comment box.
    const FORMATS = {
        bold: '**${TM_SELECTED_TEXT}$0**',
        italic: '_${TM_SELECTED_TEXT}$0_',
        heading: '### ${TM_SELECTED_TEXT}$0',
        bulletList: '- ${TM_SELECTED_TEXT}$0',
        numberedList: '1. ${TM_SELECTED_TEXT}$0',
    };
    const snippetEscape = (x) => x.replace(/[$}\\]/g, '\\$&');
    for (const [name, snippet] of Object.entries(FORMATS)) {
        reg('prReview.format.' + name, () => vscode.commands.executeCommand('editor.action.insertSnippet', { snippet }));
    }
    // A GitHub suggestion block holding the commented line, ready to edit.
    reg('prReview.format.suggestion', async (arg) => {
        // The commented line: the thread's, or the line under the cursor of the diff the box is in.
        let original = '';
        const t = arg && (arg.thread || (arg.uri ? arg : null));
        try {
            if (t && t.uri && t.range) original = (await vscode.workspace.openTextDocument(t.uri)).lineAt(t.range.start.line).text;
            else {
                const isOurs = (e) => e && e.document.uri.scheme === SCHEME && readQuery(e.document.uri).side === 'RIGHT';
                const ed = isOurs(vscode.window.activeTextEditor) ? vscode.window.activeTextEditor : vscode.window.visibleTextEditors.find(isOurs);
                if (ed) original = ed.document.lineAt(ed.selection.active.line).text;
            }
        } catch (e) { /* no line */ }
        await vscode.commands.executeCommand('editor.action.insertSnippet',
            { snippet: '```suggestion\n${1:' + snippetEscape(original) + '}\n```\n$0' });
    });
    // Right-click a line: a new comment thread whose draft already holds the header.
    const commentableHere = (uri) => {
        if (!uri || uri.scheme !== SCHEME) return false;
        const q = readQuery(uri);
        if (decodeURIComponent(uri.path.slice(1)) === COMMIT_MSG) return q.side === 'RIGHT';
        if (q.rd) return true;
        if (!q.cs) return false;
        return !(q.side === 'LEFT' && current && current.view.kind === 'commit' && current.view.right === q.cs);
    };
    reg('prReview.commentHere', async (arg) => {
        const ed = vscode.window.activeTextEditor;
        const uri = (arg && arg.uri) || (arg instanceof vscode.Uri ? arg : null) || (ed && ed.document.uri);
        const line = arg && typeof arg.lineNumber === 'number' ? arg.lineNumber - 1 : ed && ed.document.uri.toString() === uri.toString() ? ed.selection.active.line : 0;
        if (!commentableHere(uri)) { vscode.window.showInformationMessage('Comments are not possible here (the old side of a single commit).'); return; }
        const t = comments.ctl.createCommentThread(uri, new vscode.Range(line, 0, line, 0), []);
        t.canReply = true;
        comments.pending = (comments.pending || []).concat([t]);
        comments.setDraft(t, await comments.templateFor(t));
    });
    // In the comment box: insert the header of the line under the diff's cursor.
    reg('prReview.format.template', async () => {
        const isOurs = (e) => e && e.document.uri.scheme === SCHEME;
        const ed = isOurs(vscode.window.activeTextEditor) ? vscode.window.activeTextEditor : vscode.window.visibleTextEditors.find(isOurs);
        if (!ed) return;
        const t = { uri: ed.document.uri, range: new vscode.Range(ed.selection.active.line, 0, ed.selection.active.line, 0) };
        const text = await comments.templateFor(t);
        if (text) await vscode.commands.executeCommand('editor.action.insertSnippet', { snippet: snippetEscape(text) + '$0' });
    });
    reg('prReview.previewDraft', fromDraft(composer.preview));
    reg('prReview.rephraseDraft', fromDraft(composer.rephrase));
    reg('prReview.postDraft', fromDraft(async (reply) => {
        if (await comments.isEmpty(reply.thread, reply.text)) {      // keep the draft rather than lose it
            vscode.window.showWarningMessage('Write your comment first (under the header, if there is one).');
            return;
        }
        comments.dropDraft(reply.thread);
        return comments.submit(reply);
    }));
    reg('prReview.discardDraft', (comment) => { const t = comments.threadOf(comment); if (t) comments.dropDraft(t); });
    reg('prReview.wholePr', () => current && setView(current.view.kind === 'commit' ? 'one' : current.view.kind,
        current.view.kind === 'commit' ? current.view.to : current.view.from, current.view.to).catch(errorBox));
    reg('prReview.prComment', prComment);
    reg('prReview.openOnGitHub', () => current && vscode.env.openExternal(vscode.Uri.parse(current.pr.html_url)));
    reg('prReview.setToken', async () => {
        const t = await vscode.window.showInputBox({ title: 'GitHub token for PR Review', prompt: 'Needs repo access to post comments. Stored in the editor\'s secret storage. Leave empty to remove.', password: true, ignoreFocusOut: true });
        if (t === undefined) return;
        if (t) await ctx.secrets.store('prReview.token', t.trim()); else await ctx.secrets.delete('prReview.token');
        vscode.window.showInformationMessage(t ? 'GitHub token saved' : 'GitHub token removed');
    });
    reg('prReview.signIn', async () => { if (await token(true)) vscode.window.showInformationMessage('Signed in to GitHub'); });
    return { state };
}

function deactivate() {}

// For the integration test (test/suite.js).
function state() { return { current, prView, comments, setView, openFile }; }

module.exports = { activate, deactivate, state };
