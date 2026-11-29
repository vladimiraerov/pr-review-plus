// Exercises the mirror and GitHub layers against a real public PR.
// usage: GITHUB_TOKEN=... node test/smoke.js owner repo pr [mirror-root]
'use strict';
const { Mirror } = require('../src/mirror');
const { GitHub, revisionsFromTimeline } = require('../src/github');
const [owner, repo, pr, root = '/tmp/prr-mirror-test'] = process.argv.slice(2);
(async () => {
  const token = async () => process.env.GITHUB_TOKEN || null;
  const gh = new GitHub(token), m = new Mirror(root, owner, repo, token);
  const t0 = Date.now();
  await m.download();
  console.log('downloaded', m.dir, ((Date.now() - t0) / 1000).toFixed(1) + 's');
  const p = await gh.pull(owner, repo, pr);
  const revs = revisionsFromTimeline(await gh.timeline(owner, repo, pr));
  console.log('revisions', revs.map((r, i) => (i + 1) + ':' + r.sha.slice(0, 7)).join(' '));
  await m.ensure(pr, [...revs.map((r) => r.sha), p.head.sha, p.base.sha], p.base.ref);
  const last = revs[revs.length - 1].sha, first = revs[Math.max(0, revs.length - 5)].sha;
  const mb = await m.mergeBase(p.head.sha, p.base.sha);
  const prFiles = await m.changedFiles(mb, p.head.sha);
  console.log('PR files (vs merge base):', prFiles.map((f) => f.path + ' +' + f.add + ' -' + f.del).join(', '), '| GitHub says', p.changed_files);
  const between = await m.changedFiles(first, last);
  console.log('rev', revs.length - 4, '->', revs.length, ':', between.length, 'files');
  const rd = await m.rangeDiff(first, last, p.base.sha);
  console.log('range-diff first line:', rd.split('\n')[0]);
  const g = await m.graphCommits(p.head.sha, p.base.sha);
  console.log('graph commits', g.commits.length, 'ahead', g.aheadCount, 'bottom', g.bottom.slice(0, 7));
  const content = await m.show(p.head.sha, prFiles[0].path);
  console.log('file content bytes', content.length);
})().catch((e) => { console.error('FAIL', e.message); process.exit(1); });
