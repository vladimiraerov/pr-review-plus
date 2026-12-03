// Integration test, run inside the editor:
//   kiro --extensionDevelopmentPath=<repo> --extensionTestsPath=<repo>/test/suite.js
// Opens a public PR, checks the views, a diff, the graph and the comments
// (read only: nothing is posted), and writes the result to PR_REVIEW_RESULT.
'use strict';
const vscode = require('vscode');
const fs = require('fs');

exports.run = async function () {
    const out = { steps: [] };
    const step = (name, data) => out.steps.push({ name, ...data });
    try {
        const ext = vscode.extensions.getExtension('vladimiraerov.pr-review-plus');
        await ext.activate();
        const api = ext.exports;
        const [owner, repo, n] = (process.env.PR_REVIEW_PR || 'cli/cli/15089').split('/');
        await vscode.commands.executeCommand('prReview.openPr', owner, repo, +n);
        const { current, prView, comments } = api.state();
        step('opened', { pr: current && current.number, revisions: current && current.revs.length,
            mirror: current && current.mirror.dir, files: current && current.files.map((f) => f.path + ' +' + f.add + ' -' + f.del) });
        const roots = await prView.getChildren();
        step('pr view', { items: roots.map((i) => i.label + ' | ' + (i.description || '')) });
        const fileItems = await prView.getChildren(roots.find((i) => i.kind === 'files'));
        step('file items', { items: fileItems.map((i) => i.label + ' | ' + i.description + ' | checkbox=' + i.checkboxState) });
        await vscode.commands.executeCommand('prReview.openFile', current.files[0]);
        await new Promise((r) => setTimeout(r, 1500));
        const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
        const right = tab && tab.input && tab.input.modified;
        const doc = right && await vscode.workspace.openTextDocument(right);
        step('diff editor', { title: tab && tab.label, rightScheme: right && right.scheme, rightLines: doc && doc.lineCount });
        step('comments', { count: comments.count(), threads: comments.threads.length,
            labels: comments.threads.map((t) => t.label + ' @ ' + decodeURIComponent(t.uri.path) + ':' + (t.range.start.line + 1)) });
        if (comments.threads.length) {
            await vscode.commands.executeCommand('prReview.openThread', comments.threads[0]);
            await new Promise((r) => setTimeout(r, 1200));
            step('open thread', { tab: vscode.window.tabGroups.activeTabGroup.activeTab.label,
                expanded: comments.threads[0].collapsibleState === vscode.CommentThreadCollapsibleState.Expanded,
                editorShowsThreadFile: vscode.window.visibleTextEditors.some((e) => e.document.uri.toString() === comments.threads[0].uri.toString()) });
        }
        // A range between the first and last revision.
        if (current.revs.length > 1) {
            await vscode.commands.executeCommand('prReview.openPr', owner, repo, +n);   // reload is fine
        }
        const st = api.state().current;
        const one = st.commits[0];
        await vscode.commands.executeCommand('prReview.viewCommit', one.sha);
        step('comment box prompt in commit', { prompt: comments.ctl.options.prompt });
        const roots2 = await prView.getChildren();
        step('single commit', { commits: st.commits.map((x) => x.sha.slice(0, 7) + ' ' + x.subject.slice(0, 40)),
            filesLabel: roots2.find((i) => i.kind === 'files').label + ' | ' + roots2.find((i) => i.kind === 'files').description,
            files: api.state().current.files.map((f) => f.path + ' +' + f.add + ' -' + f.del) });
        // Commenting in a single commit: right side yes, left side no; posts with the commit's sha.
        const ranges = async (uri) => (await comments.ctl.commentingRangeProvider.provideCommentingRanges(await vscode.workspace.openTextDocument(uri))).length;
        const cf = api.state().current.files[0];
        await vscode.commands.executeCommand('prReview.openFile', cf);
        await new Promise((r) => setTimeout(r, 1200));
        const tabC = vscode.window.tabGroups.activeTabGroup.activeTab.input;
        const thread = comments.ctl.createCommentThread(tabC.modified, new vscode.Range(0, 0, 0, 0), []);
        await vscode.commands.executeCommand('prReview.createComment', { thread, text: 'dry-run comment' });
        const sent = require(require('path').join(__dirname, '..', 'src', 'github.js')).GitHub.dryRun || [];
        step('comment in commit', { rightRanges: await ranges(tabC.modified), leftRanges: await ranges(tabC.original),
            sent: sent.map((x) => x.method + ' ' + x.path + ' ' + JSON.stringify({ ...x.body, commit_id: x.body.commit_id && x.body.commit_id.slice(0, 7) })),
            commitShown: one.sha.slice(0, 7) });
        // Commit message of that commit: shown like a file, comments become general PR comments.
        await vscode.commands.executeCommand('prReview.openCommitMessage');
        await new Promise((r) => setTimeout(r, 1200));
        const tabM = vscode.window.tabGroups.activeTabGroup.activeTab;
        const msgDoc = await vscode.workspace.openTextDocument(tabM.input.modified);
        const msgThread = comments.ctl.createCommentThread(tabM.input.modified, new vscode.Range(5, 0, 5, 0), []);
        const before = (require(require('path').join(__dirname, '..', 'src', 'github.js')).GitHub.dryRun || []).length;
        await vscode.commands.executeCommand('prReview.createComment', { thread: msgThread, text: 'dry-run general comment' });
        const sentM = (require(require('path').join(__dirname, '..', 'src', 'github.js')).GitHub.dryRun || []).slice(before);
        step('commit message', { tab: tabM.label, firstLines: msgDoc.getText().split('\n').slice(0, 6),
            rightRanges: await ranges(tabM.input.modified), leftRanges: await ranges(tabM.input.original),
            sent: sentM.map((x) => x.method + ' ' + x.path + ' ' + JSON.stringify(x.body)) });
        // Preview and Rephrase of a draft in the single commit.
        await vscode.commands.executeCommand('prReview.openFile', api.state().current.files[0]);
        await new Promise((r) => setTimeout(r, 1000));
        const draftThread = comments.ctl.createCommentThread(vscode.window.tabGroups.activeTabGroup.activeTab.input.modified, new vscode.Range(2, 0, 2, 0), []);
        await vscode.commands.executeCommand('prReview.previewComment', { thread: draftThread, text: 'Use `strings.Cut` here:\n\n- shorter\n- clearer' });
        await new Promise((r) => setTimeout(r, 1500));
        const p = require(require('path').join(__dirname, '..', 'src', 'composer.js'))._panel();
        const html = p ? p.webview.html : '';
        step('preview', { title: p && p.title, header: /Commented on commit/.test(html), renderedCode: /<code>strings\.Cut<\/code>/.test(html), renderedList: /<li>shorter<\/li>/.test(html) });
        await vscode.env.clipboard.writeText('');
        await vscode.commands.executeCommand('prReview.rephraseComment', { thread: draftThread, text: 'why switch here?? if/else was fine, dont change stuff not related' });
        const p2 = require(require('path').join(__dirname, '..', 'src', 'composer.js'))._panel();
        const html2 = p2 ? p2.webview.html : '';
        const md = (html2.match(/<div class="md">([\s\S]*?)<\/div>\s*<div class="bar">/) || [])[1] || '';
        step('rephrase', { models: vscode.lm ? (await vscode.lm.selectChatModels({})).length : 0, panel: p2 && p2.title,
            note: (html2.match(/<div class="note">([^<]*)/) || [])[1], suggestion: md.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 400),
            clipboard: (await vscode.env.clipboard.readText()).slice(0, 40) });
        await vscode.commands.executeCommand('prReview.wholePr');
        step('back to whole PR', { files: api.state().current.files.length, view: api.state().current.view.kind });
        // A comment on a comparison between revisions: a general comment linking to the diff.
        const st2 = api.state();
        if (st2.current.revs.length > 1) {
            await st2.setView('rebased', 1, st2.current.revs.length - 1);
            await st2.openFile(st2.current.files[0]);
            await new Promise((r) => setTimeout(r, 1200));
            const rightUri = vscode.window.tabGroups.activeTabGroup.activeTab.input.modified;
            const before2 = (require(require('path').join(__dirname, '..', 'src', 'github.js')).GitHub.dryRun || []).length;
            const rt = comments.ctl.createCommentThread(rightUri, new vscode.Range(117, 0, 117, 0), []);
            const rangesHere = (await comments.ctl.commentingRangeProvider.provideCommentingRanges(await vscode.workspace.openTextDocument(rightUri))).length;
            await vscode.commands.executeCommand('prReview.createComment', { thread: rt, text: 'dry-run revision-diff comment' });
            const sent2 = (require(require('path').join(__dirname, '..', 'src', 'github.js')).GitHub.dryRun || []).slice(before2);
            step('revision diff comment', { ranges: rangesHere, sent: sent2.map((x) => x.method + ' ' + x.path + '\n' + x.body.body) });
            await st2.setView('one', st2.current.revs.length - 1, st2.current.revs.length - 1);
        }
        await vscode.commands.executeCommand('prReview.showGraph');
        await new Promise((r) => setTimeout(r, 1000));
        step('graph', { tab: vscode.window.tabGroups.activeTabGroup.activeTab.label });
        out.ok = true;
    } catch (e) {
        out.ok = false; out.error = String(e && e.stack || e);
    }
    fs.writeFileSync(process.env.PR_REVIEW_RESULT || '/tmp/prr-result.json', JSON.stringify(out, null, 1));
};
