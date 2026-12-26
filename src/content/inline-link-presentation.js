// The sentence stays intact. Its untranslated DOM slots (including Text
// inside emphasis) belong to the site and must survive edits and teardown.
export function clearInlineLinks(record) {
  record.linkRequest = null;
  const layout = record.linkLayout;
  if (!layout) return;
  const {renderer} = record;
  for (const node of layout.generated) renderer.moveReplacementNode(node, null);

  // Never pull a link back from a new location chosen by the site. Check
  // every destination before moving anything back into the original slots.
  const owned = layout.moves.filter(({branch, destination, origin}) =>
    destination.previousSibling === branch && origin.parentNode === destination.parentNode &&
    record.element.contains(origin) && record.element.contains(destination)
  );
  for (const {branch, origin} of owned) renderer.moveReplacementNode(branch, origin.parentNode, origin);
  for (const {origin} of layout.moves) renderer.moveReplacementNode(origin, null);
  record.linkLayout = null;
}

// Move only whole sibling branches. Leaving an anchor's wrapper behind
// changes the site's delegated event path, even if the anchor itself survives.
function linkBranch(anchor, element) {
  let branch = anchor;
  while (branch.parentNode !== element && !branch.previousSibling && !branch.nextSibling) {
    branch = branch.parentNode;
  }
  return branch;
}

function positionLinks(record, layout, branches) {
  const {ordered} = layout;
  const {renderer, inlineLinks, sourceTextNodes} = record;
  const markers = inlineLinks.map((link, i) => {
    if (link === ordered[i]) return null;
    const branch = branches.get(link);
    const marker = renderer.document.createComment('translight-link');
    renderer.moveReplacementNode(marker, branch.parentNode, branch.nextSibling);
    return marker;
  });
  if (!markers.some(Boolean)) return;
  const origins = new Map(inlineLinks.map((link, i) => [link, markers[i]]));
  // Keep the snapshot indexed by the original nodes for safe restoration.
  // The live DOM traversal can have a different order and label lengths.
  const indices = [];
  let cursor = 0;
  for (const [index, link] of ordered.entries()) {
    const destination = markers[index];
    if (!destination) continue;
    const branch = branches.get(link);
    renderer.moveReplacementNode(branch, destination.parentNode, destination);
    layout.moves.push({branch, origin: origins.get(link), destination});
    while (cursor < inlineLinks[index].start) indices.push(cursor++);
    for (let i = link.start; i < link.end; i++) indices.push(i);
    cursor = inlineLinks[index].end;
  }
  while (cursor < sourceTextNodes.length) indices.push(cursor++);
  layout.indices = indices;
}

export function displayInlineLinks(record, ranges) {
  const {inlineLinks, translatedText, renderer, sourceTextNodes, originalTextNodeValues} = record;
  const byStart = new Map();
  const unmatched = [];
  const values = Array(sourceTextNodes.length).fill('');
  for (const [index, link] of inlineLinks.entries()) {
    const range = ranges?.[index];
    if (range) {
      byStart.set(range.start, {link, end: range.end});
      values[link.start] = translatedText.slice(range.start, range.end);
    } else {
      unmatched.push(link);
      for (let i = link.start; i < link.end; i++) values[i] = originalTextNodeValues[i];
    }
  }
  if (record.linkLayout && !byStart.size) return;
  const layout = {generated: [], moves: [], ordered: []};
  const gaps = [];
  let cursor = 0;
  for (let i = 0; i < translatedText.length; i++) {
    const match = byStart.get(i);
    if (!match) continue;
    gaps.push(translatedText.slice(cursor, i));
    layout.ordered.push(match.link);
    cursor = match.end;
  }
  for (const link of unmatched) layout.ordered.push(link);
  const branches = new Map(inlineLinks.map((link) => [link, linkBranch(link.anchor, record.element)]));
  // A wrapper with other site content cannot safely be moved. Keep the
  // sentence and original links already displayed while labels were pending.
  if (layout.ordered.some((link, i) =>
    branches.get(link).parentNode !== branches.get(inlineLinks[i]).parentNode
  )) return;
  clearInlineLinks(record);
  record.linkLayout = layout;
  positionLinks(record, layout, branches);
  const insert = (parent, reference, text) => {
    if (text === '') return;
    const node = renderer.document.createElement(text == null ? 'br' : 'span');
    node.setAttribute('data-translight-generated', 'true');
    node.setAttribute('translate', 'no');
    if (text != null) node.textContent = text;
    renderer.moveReplacementNode(node, parent, reference);
    layout.generated.push(node);
  };
  // Place the surrounding text outside any emphasis that wraps only the
  // anchor. Resolve both edges before inserting anything into that branch.
  const tail = translatedText.slice(cursor);
  let previousEnd = 0;
  for (const [i, link] of layout.ordered.entries()) {
    const edge = branches.get(link);
    const {start, end} = inlineLinks[i];
    const gap = i === gaps.length ? tail : gaps[i] ?? ' ';
    // Reuse a direct Text in this slot when possible. The link occupying
    // the slot may have come from another part of the sentence.
    if (previousEnd < start && sourceTextNodes[previousEnd].parentNode === record.element) {
      values[previousEnd] = gap;
    } else insert(edge.parentNode, edge, gap);
    if (i === gaps.length) insert(edge.parentNode, edge, null);
    if (!unmatched.length && i === inlineLinks.length - 1) {
      if (sourceTextNodes[end]?.parentNode === record.element) values[end] = tail;
      else {
        const after = layout.moves.find((move) => move.branch === edge)?.destination ?? edge;
        insert(after.parentNode, after.nextSibling, tail);
      }
    }
    previousEnd = end;
  }
  for (const [index, node] of sourceTextNodes.entries()) {
    if (node.nodeValue !== values[index]) renderer.setSourceTextNode(node, values[index]);
  }
  record.replaced = true;
  record.presentedText = translatedText;
  record.presentedTextNodeValues = values;
}
