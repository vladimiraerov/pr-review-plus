// Synthetic check of "ignoring rebases": only the author's edit Z must remain.
'use strict';
const { execSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { Mirror } = require('../src/mirror');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-rebased-'));
const sh = (c) => execSync(c, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e' } }).toString().trim();
const write = (f, lines) => fs.writeFileSync(path.join(dir, f), lines.join('\n') + '\n');
(async () => {
  sh('git init -q -b main');
  write('a.txt', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']); write('b.txt', ['b1', 'b2']);
  sh('git add . && git commit -qm base0'); const B0 = sh('git rev-parse HEAD');
  write('a.txt', ['a1', 'X', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']); sh('git commit -qam rev1'); const R1 = sh('git rev-parse HEAD');
  sh('git checkout -q ' + B0); write('b.txt', ['b1', 'Y', 'b2']); write('c.txt', ['new on base']); sh('git add . && git commit -qm base1'); const B1 = sh('git rev-parse HEAD');
  write('a.txt', ['a1', 'X', 'a3', 'a4', 'a5', 'a6', 'Z', 'a8']); sh('git commit -qam rev2'); const R2 = sh('git rev-parse HEAD');
  const m = new Mirror(path.dirname(dir), 'x', 'y'); m.dir = dir;
  const plain = await m.changedFiles(R1, R2);
  const r = await m.rebasedTree(R1, B0, B1);
  const rebased = await m.changedFiles(r.tree, R2);
  console.log('plain    1→2:', plain.map((f) => f.path + ' +' + f.add + ' -' + f.del).join(', '));
  console.log('rebased  1→2:', rebased.map((f) => f.path + ' +' + f.add + ' -' + f.del).join(', '), '| conflicts:', [...r.conflicts].join(',') || 'none');
  console.log('a.txt rebased-left line 7:', (await m.show(r.tree, 'a.txt')).split('\n')[6], '| right:', (await m.show(R2, 'a.txt')).split('\n')[6]);
  // A conflicting case: the base changed the same line rev1 changed.
  sh('git checkout -q ' + B0); write('a.txt', ['a1', 'W', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8']); sh('git commit -qam base2'); const B2 = sh('git rev-parse HEAD');
  const rc = await m.rebasedTree(R1, B0, B2);
  console.log('conflict case:', [...rc.conflicts].join(','), '| has markers:', /<<<<<<<|>>>>>>>/.test(await m.show(rc.tree, 'a.txt')));
  fs.rmSync(dir, { recursive: true, force: true });
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
