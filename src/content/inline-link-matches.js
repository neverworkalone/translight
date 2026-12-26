function state() {
  return {next: new Map(), suffix: null, hits: 0, end: 0};
}

function advance(root, current, character) {
  while (current) {
    const next = current.next.get(character);
    if (next) return next;
    current = current.suffix;
  }
  return root;
}

// Search all labels at once (Aho–Corasick). Count visits to each state and
// propagate them to shorter suffixes once, instead of enumerating every match
// at every position in a sentence with many repeated or nested phrases.
export function matchInlineLinks(sentence, labels) {
  const root = state();
  const terminals = labels.map((label) => {
    if (!label || label.length > sentence.length) return null;
    let node = root;
    for (const character of label) {
      if (!node.next.has(character)) node.next.set(character, state());
      node = node.next.get(character);
    }
    return node;
  });

  const states = [...root.next.values()];
  for (const node of states) node.suffix = root;
  for (const node of states) {
    for (const [character, child] of node.next) {
      child.suffix = advance(root, node.suffix, character);
      states.push(child);
    }
  }

  let current = root;
  let offset = 0;
  for (const character of sentence) {
    offset += character.length;
    current = advance(root, current, character);
    current.hits++;
    current.end = offset;
  }
  for (let i = states.length - 1; i >= 0; i--) {
    const node = states[i];
    if (!node.hits) continue;
    node.suffix.hits += node.hits;
    node.suffix.end = node.end;
  }

  // Mark every position even after a collision, so chains of overlapping
  // labels invalidate all participants. The total work is at most the sum
  // of the label lengths since each label claims at most one range.
  const owners = new Uint32Array(sentence.length);
  const ranges = Array(labels.length).fill(null);
  terminals.forEach((node, index) => {
    if (node?.hits !== 1) return;
    const end = node.end;
    const start = end - labels[index].length;
    ranges[index] = {start, end};
    for (let i = start; i < end; i++) {
      if (owners[i]) {
        ranges[owners[i] - 1] = null;
        ranges[index] = null;
      }
      owners[i] = index + 1;
    }
  });
  return ranges;
}
