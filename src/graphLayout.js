// Commit graph layout: topological order and lanes, shared with the
// gh-pr-gitlog browser extension's PR graph.

'use strict';

// Order commits like `git log --topo-order`: no parent before all of its
// children, and a line of history is followed down before switching.
// commits: Map sha -> {sha, parents: [sha], date: ms}
// `last` (the merge base) goes at the bottom like git's boundary commit; it
// has no parents in the set, so that never breaks the topological order.
function topoOrder(commits, tips, last) {
    var pending = new Map();
    commits.forEach(function (c) { pending.set(c.sha, 0); });
    commits.forEach(function (c) {
        c.parents.forEach(function (p) {
            if (pending.has(p)) pending.set(p, pending.get(p) + 1);
        });
    });
    // Tips first, newest on top of the stack.
    var stack = [];
    commits.forEach(function (c) { if (pending.get(c.sha) === 0) stack.push(c); });
    stack.sort(function (a, b) {
        var ta = tips.indexOf(a.sha), tb = tips.indexOf(b.sha);
        if (ta !== tb) return (tb === -1 ? -1 : tb) - (ta === -1 ? -1 : ta) || a.date - b.date;
        return a.date - b.date;
    });
    var out = [];
    while (stack.length) {
        var c = stack.pop();
        out.push(c);
        // Push in parent order, as git does: the side a merge brings in is
        // listed right after the merge, the first-parent line after it.
        for (var i = 0; i < c.parents.length; i++) {
            var p = c.parents[i];
            if (!pending.has(p)) continue;
            pending.set(p, pending.get(p) - 1);
            if (pending.get(p) === 0) stack.push(commits.get(p));
        }
    }
    if (last) {
        var i = out.findIndex(function (c) { return c.sha === last; });
        var hasShownParent = i !== -1 && out[i].parents.some(function (p) { return commits.has(p); });
        if (i !== -1 && !hasShownParent) out.push(out.splice(i, 1)[0]);
    }
    return out;
}

// Assign lanes. rows[r].lanes is the lane array at the top of row r with
// the row's commit placed at rows[r].col. Lanes hold the sha each lane is
// waiting for and are unique, so an edge child->parent passes through
// column rows[k].lanes.indexOf(parent) at every row k in between.
function layout(order) {
    var inSet = new Set(order.map(function (c) { return c.sha; }));
    var colorOf = new Map();
    var nextColor = 0;
    var lanes = [];
    var rows = [];
    var width = 1;
    order.forEach(function (c) {
        var col = lanes.indexOf(c.sha);
        if (col === -1) { col = lanes.length; lanes.push(c.sha); }
        if (!colorOf.has(c.sha)) colorOf.set(c.sha, nextColor++);
        rows.push({ commit: c, col: col, lanes: lanes.slice() });
        var ps = c.parents.filter(function (p) { return inSet.has(p); });
        var insert = [];
        ps.forEach(function (p, i) {
            if (lanes.indexOf(p) !== -1 || insert.indexOf(p) !== -1) return;
            insert.push(p);
            colorOf.set(p, i === 0 ? colorOf.get(c.sha) : nextColor++);
        });
        var next = lanes.slice();
        next.splice.apply(next, [col, 1].concat(insert));
        lanes = next;
        width = Math.max(width, rows[rows.length - 1].lanes.length, lanes.length);
    });

    var rowOf = new Map();
    rows.forEach(function (row, r) { rowOf.set(row.commit.sha, r); });
    var edges = [];
    rows.forEach(function (row, r) {
        row.commit.parents.forEach(function (p, i) {
            if (!rowOf.has(p)) {
                edges.push({ points: [[row.col, r]], stub: true, color: colorOf.get(row.commit.sha) });
                return;
            }
            var pts = [[row.col, r]];
            for (var k = r + 1; k <= rowOf.get(p); k++) pts.push([rows[k].lanes.indexOf(p), k]);
            edges.push({ points: pts, color: i === 0 ? colorOf.get(row.commit.sha) : colorOf.get(p) });
        });
    });
    rows.forEach(function (row) { row.color = colorOf.get(row.commit.sha); });
    return { rows: rows, edges: edges, width: width };
}


module.exports = { topoOrder, layout };
