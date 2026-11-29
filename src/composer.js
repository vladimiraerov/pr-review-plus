// Preview and Rephrase for comment drafts. Both start from the buttons next to
// "Comment on GitHub", which hand over the draft text. Preview shows the exact
// text to be posted (header included) as GitHub renders it. Rephrase asks the
// editor's language model for a clearer wording; when the editor offers none,
// it copies a rephrase prompt and opens a new Kiro chat to paste it into.

'use strict';

const vscode = require('vscode');
const crypto = require('crypto');

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// context: what the comment is about (the PR, the files, the code around the line).
function rephrasePrompt(text, context) {
    return 'You help a reviewer word a review comment on a GitHub pull request. Using the context below, rephrase the ' +
        'reviewer\'s comment so it is clear, specific, concise and respectful, and refers to the code precisely. Keep the ' +
        'reviewer\'s intent, code identifiers and Markdown. Do not invent facts or add new requests. Call it a pull request. ' +
        'Reply with only the rephrased comment, no preamble.\n\n' + (context ? '# Context\n' + context + '\n\n' : '') +
        '# Reviewer\'s comment\n' + text;
}

async function rephraseWithEditorModel(prompt) {
    if (!vscode.lm) return null;
    const models = await vscode.lm.selectChatModels({});
    if (!models.length) return null;
    const model = models[0];
    const cts = new vscode.CancellationTokenSource();
    const res = await model.sendRequest([vscode.LanguageModelChatMessage.User(prompt)],
        { justification: 'Rephrase your review comment' }, cts.token);
    let out = '';
    for await (const part of res.text) out += part;
    return { text: out.trim(), by: model.name || model.family || model.id };
}

function findKiroCli() {
    const candidates = [path.join(os.homedir(), '.local/bin/kiro-cli'), '/opt/homebrew/bin/kiro-cli', '/usr/local/bin/kiro-cli'];
    return candidates.find((p) => fs.existsSync(p)) || 'kiro-cli';
}

// kiro-cli, non-interactive and with no tools: it only reads the prompt and answers.
function rephraseWithKiroCli(prompt) {
    return new Promise((resolve) => {
        execFile(findKiroCli(), ['chat', '--no-interactive', '--trust-tools=', prompt],
            { cwd: os.tmpdir(), timeout: 180 * 1000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
                const text = String(stdout || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim();
                resolve(err || !text ? null : { text, by: 'kiro-cli' });
            });
    });
}

// Neither: hand the prompt to Kiro's chat (or VS Code's) instead.
async function rephraseInChat(prompt) {
    await vscode.env.clipboard.writeText(prompt);
    const commands = await vscode.commands.getCommands(true);
    if (commands.includes('kiroAgent.startNewChatSession')) {
        await vscode.commands.executeCommand('kiroAgent.startNewChatSession');
        if (commands.includes('kiroAgent.focusChatInput')) await vscode.commands.executeCommand('kiroAgent.focusChatInput');
        vscode.window.showInformationMessage('Rephrase prompt copied: paste it into the Kiro chat (⌘V). The editor offers no language model to extensions here.');
    } else if (commands.includes('workbench.action.chat.open')) {
        await vscode.commands.executeCommand('workbench.action.chat.open', { query: prompt });
    } else {
        vscode.window.showInformationMessage('Rephrase prompt copied to the clipboard: paste it into your AI chat.');
    }
}

function page(webview, { title, note, html, buttons }) {
    const nonce = crypto.randomBytes(16).toString('hex');
    const btns = buttons.map((b) => `<button data-id="${b.id}" class="${b.primary ? 'primary' : ''}">${b.label}</button>`).join('');
    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<style>
body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);background:var(--vscode-editor-background);padding:14px 18px;margin:0}
h3{margin:0 0 2px;font-size:14px} .note{color:var(--vscode-descriptionForeground);font-size:12px;margin-bottom:12px}
.md{border:1px solid var(--vscode-panel-border);border-radius:6px;padding:12px 16px;line-height:1.5;font-size:14px}
.md code{font-family:var(--vscode-editor-font-family);background:var(--vscode-textCodeBlock-background);padding:1px 4px;border-radius:4px}
.md pre{background:var(--vscode-textCodeBlock-background);padding:10px;border-radius:6px;overflow:auto} .md pre code{padding:0}
.md blockquote{margin:0 0 8px;padding:0 10px;border-left:3px solid var(--vscode-textBlockQuote-border);color:var(--vscode-descriptionForeground)}
.md a{color:var(--vscode-textLink-foreground)} .md img{max-width:100%}
.md table{border-collapse:collapse} .md td,.md th{border:1px solid var(--vscode-panel-border);padding:4px 8px}
.bar{display:flex;gap:8px;margin-top:12px}
button{font:inherit;padding:4px 12px;border-radius:4px;cursor:pointer;border:1px solid var(--vscode-button-border, transparent);
  background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
button.primary{background:var(--vscode-button-background);color:var(--vscode-button-foreground)}
</style></head><body>
<h3>${title}</h3><div class="note">${note}</div>
<div class="md">${html}</div>
<div class="bar">${btns}</div>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
document.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => vscode.postMessage(b.dataset.id)));
</script></body></html>`;
}

// One reusable panel: shows rendered Markdown with action buttons.
// actions: {id: () => Promise|void}; a falsy return keeps the panel open.
let panel = null;
function show({ title, note, html, buttons, actions }) {
    if (!panel) {
        panel = vscode.window.createWebviewPanel('prReview.comment', 'Comment preview', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: false },
            { enableScripts: true, retainContextWhenHidden: false });
        panel.onDidDispose(() => { panel = null; });
    }
    panel.title = title;
    panel.webview.html = page(panel.webview, { title, note, html, buttons });
    if (panel.listener) panel.listener.dispose();
    panel.listener = panel.webview.onDidReceiveMessage(async (id) => {
        const close = await (actions[id] && actions[id]());
        if (close && panel) panel.dispose();
    });
    panel.reveal();
}

// deps: {render(text) -> html, bodyFor(thread, text) -> text to post, post(thread, text), where: label}
function createComposer(deps) {
    async function preview(reply, rendered, by) {
        const text = rendered || reply.text;
        if (!text || !text.trim()) { vscode.window.showInformationMessage('Write a comment first, then press Preview.'); return; }
        const body = await deps.bodyFor(reply.thread, text);
        const html = await deps.render(body);
        show({
            title: rendered ? 'Suggested wording' : 'Preview',
            note: (rendered ? 'Rephrased by ' + (by || 'AI') + ', with the PR\'s context. ' : '') + 'Exactly what will be posted to GitHub, as GitHub renders it · ' + deps.where() +
                ' · your text is kept as a draft in the comment thread',
            html,
            buttons: [
                { id: 'post', label: rendered ? 'Post this' : 'Post to GitHub', primary: true },
                ...(rendered ? [{ id: 'use', label: 'Use this (keep editing)' }, { id: 'keep', label: 'Keep mine' }]
                    : [{ id: 'rephrase', label: 'Rephrase with AI' }, { id: 'close', label: 'Keep editing' }]),
            ],
            actions: {
                post: async () => { await deps.post(reply.thread, text); return true; },
                rephrase: async () => { await rephrase(reply); return false; },
                use: () => { deps.useText(reply.thread, text); return true; },
                keep: () => true,
                close: () => true,
            },
        });
    }

    // Order (setting prReview.rephraseWith): the editor's language model, kiro-cli, then the chat.
    async function rephrase(reply) {
        if (!reply.text || !reply.text.trim()) { vscode.window.showInformationMessage('Write a comment first, then press Rephrase.'); return; }
        const how = vscode.workspace.getConfiguration('prReview').get('rephraseWith', 'auto');
        const context = await deps.context(reply.thread).catch(() => '');
        const prompt = rephrasePrompt(reply.text, context);
        try {
            const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification,
                title: 'Rephrasing with the PR\'s context…' }, async () => {
                let got = null;
                if (how === 'auto' || how === 'editorModel') got = await rephraseWithEditorModel(prompt);
                if (!got && (how === 'auto' || how === 'kiroCli')) got = await rephraseWithKiroCli(prompt);
                return got;
            });
            if (!r) { await rephraseInChat(prompt); return; }
            await preview(reply, r.text, r.by);
        } catch (e) {
            vscode.window.showWarningMessage('Rephrase failed (' + (e.message || e) + '); using the chat instead.');
            await rephraseInChat(prompt);
        }
    }

    return { preview, rephrase };
}

module.exports = { createComposer, rephrasePrompt, _panel: () => panel };   // _panel: tests
