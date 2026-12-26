import { hashSourceText } from './translation-queue.js';
import { isTranslatableBlock } from './language.js';

const BLOCK_SELECTOR = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,div,section,td,th';
const EXCLUDED_CONTENT_SELECTOR = [
  'script,style,noscript,code,pre,input,textarea,select,button',
  '.notranslate',
  '[translate="no" i]'
].join(',');
const BRANDING_SELECTOR = '.site-logo,a.logo.replace';
const EXCLUDED_ANCESTOR_SELECTOR = `${EXCLUDED_CONTENT_SELECTOR},[contenteditable="true"],[contenteditable=""],${BRANDING_SELECTOR}`;
const GENERATED_SELECTOR = 'translight-translation,[data-translight-generated="true"]';
const NAVIGATION_SELECTOR = [
  'nav',
  'bsp-nav',
  '[role="navigation"]',
  '[role="menu"]',
  '[aria-haspopup="menu"]',
  '[data-mainnav-item]',
  '[data-nav-item]',
  '[data-nav-moretrigger]',
  '.MainNavigation'
].join(',');
const PSNPROFILES_SHELL_SELECTOR = '#header,#banner';
const PSNPROFILES_HEADER_NAV_SELECTOR = '#header .navigation';
const PSNPROFILES_GUIDE_INFO_SELECTOR = '#banner .guide-info';
const LINK_RATIO_LIMIT = 0.65;
const DOUBLE_LINE_BREAK_PATTERN = /\r?\n[ \t\f]*(?:\r?\n)+/g;
const SOURCE_ID_ATTRIBUTE = 'data-translight-source-id';
const SOURCE_HASH_ATTRIBUTE = 'data-translight-source-hash';
const PRESENTATION_HASH_ATTRIBUTE = 'data-translight-presentation-hash';
export const SEGMENT_ATTRIBUTE = 'data-translight-segment';
export const SEGMENT_ID_ATTRIBUTE = 'data-translight-segment-id';
export const SEGMENT_SELECTOR = `[${SEGMENT_ATTRIBUTE}="true"]`;
export const PSNPROFILES_OVERVIEW_LABEL_SELECTOR = [
  '.overview-info > .tag > .typo-bottom',
  `.overview-info > ${SEGMENT_SELECTOR} > .tag > .typo-bottom`
].join(',');
const CANDIDATE_SELECTOR = `${BLOCK_SELECTOR},${SEGMENT_SELECTOR}`;
const ANY_DESCENDANT_PREDICATE = () => true;
const NON_SEGMENT_DESCENDANT_PREDICATE = (descendant) => !descendant.matches(SEGMENT_SELECTOR);
const PHRASING_TAGS = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'br', 'button', 'cite', 'code', 'data', 'del',
  'dfn', 'em', 'i', 'img', 'input', 'ins', 'kbd', 'label', 'mark', 'meter',
  'noscript', 'object', 'output', 'picture', 'progress', 'q', 'ruby', 's',
  'samp', 'select', 'small', 'span', 'strong', 'sub', 'sup', 'svg', 'template',
  'textarea', 'time', 'u', 'var', 'wbr'
]);

let sourceSequence = 0;
let textSplits = new WeakMap();
let segmentIds = new WeakMap();
let activeVisibilityCache = null;

function isElement(node) {
  return node?.nodeType === 1;
}

function isGenerated(element) {
  return isElement(element) && (element.matches(GENERATED_SELECTOR) || Boolean(element.closest(GENERATED_SELECTOR)));
}

export function isExcluded(element) {
  if (!isElement(element)) return true;
  if (element.matches(EXCLUDED_ANCESTOR_SELECTOR) || element.closest(EXCLUDED_ANCESTOR_SELECTOR)) return true;
  if (element.isContentEditable || element.closest('[contenteditable="true"],[contenteditable=""]')) return true;
  return false;
}

export function isPsnProfilesPage(root) {
  return Boolean(root?.querySelector?.(PSNPROFILES_HEADER_NAV_SELECTOR) &&
    root.querySelector?.(PSNPROFILES_GUIDE_INFO_SELECTOR));
}

function isPsnProfilesOverviewContainer(element, isPsnProfilesDocument) {
  if (!isElement(element) || !isPsnProfilesDocument) return false;

  if (element.matches(PSNPROFILES_OVERVIEW_LABEL_SELECTOR)) return false;
  if (element.matches('.overview-info')) {
    return Boolean(element.querySelector(
      ':scope > .tag > .typo-bottom, :scope > [data-translight-segment="true"] > .tag > .typo-bottom'
    ));
  }
  return element.matches(SEGMENT_SELECTOR) &&
    element.parentElement?.matches('.overview-info') &&
    Boolean(element.querySelector(':scope > .tag > .typo-bottom'));
}

function isVisuallyHiddenStyle(style) {
  const width = Number.parseFloat(style.width);
  const height = Number.parseFloat(style.height);
  const hasTinyBox = Number.isFinite(width) && Number.isFinite(height) && width <= 1 && height <= 1;
  const hasHiddenOverflow = style.overflow === 'hidden' || style.overflow === 'clip';
  const hasClip = (style.clip && style.clip !== 'auto' && style.clip !== 'none') ||
    (style.clipPath && style.clipPath !== 'none');
  const isOutOfFlow = style.position === 'absolute' || style.position === 'fixed';
  return isOutOfFlow && hasTinyBox && (hasHiddenOverflow || hasClip);
}

export function isHidden(element, {includeAncestors = true} = {}) {
  if (!isElement(element)) return true;
  const view = element.ownerDocument?.defaultView;

  const cache = includeAncestors ? activeVisibilityCache : null;
  const cached = cache?.get(element);
  if (cached !== undefined) return cached;

  const visited = [];
  let hidden = false;
  let current = element;
  while (current && current.nodeType === 1) {
    const cachedAncestor = cache?.get(current);
    if (cachedAncestor !== undefined) {
      hidden = cachedAncestor;
      break;
    }
    visited.push(current);
    if (current.hidden || current.getAttribute('aria-hidden') === 'true') {
      hidden = true;
      break;
    }
    if (!view?.getComputedStyle) break;
    const style = view.getComputedStyle(current);
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.visibility === 'collapse' ||
      style.opacity === '0' ||
      isVisuallyHiddenStyle(style)
    ) {
      hidden = true;
      break;
    }
    if (!includeAncestors) break;
    current = current.parentElement;
  }
  if (cache) {
    for (const visitedElement of visited) cache.set(visitedElement, hidden);
  }
  return hidden;
}

function textFromNode(node, root) {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (!isElement(node)) return '';
  if (isHidden(node)) return '';
  if (node !== root && isExcluded(node)) return '';
  if (node !== root && node.matches(GENERATED_SELECTOR)) return '';
  if (node !== root && node.matches(SEGMENT_SELECTOR)) return '';
  if (isBreak(node)) return ' ';
  return Array.from(node.childNodes, (child) => textFromNode(child, root)).join('');
}

function directTextFromNode(node, root) {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  if (!isElement(node)) return '';
  if (isHidden(node)) return '';
  if (node !== root && isExcluded(node)) return '';
  if (node !== root && node.matches(GENERATED_SELECTOR)) return '';
  if (node !== root && node.matches(SEGMENT_SELECTOR)) return '';
  if (node !== root && node.matches(BLOCK_SELECTOR)) return '';
  if (isBreak(node)) return ' ';
  return Array.from(node.childNodes, (child) => directTextFromNode(child, root)).join('');
}

export function normalizeSourceText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\r\n\f ]+/g, ' ')
    .trim();
}

function hasLettersOrNumbers(text) {
  try {
    return /[\p{L}\p{N}]/u.test(text);
  } catch {
    return /[A-Za-z0-9]/.test(text);
  }
}

function isDirectContentLink(element, link) {
  // A mixed guide container can contain link-heavy nested cards. Only count
  // links in the same direct-content scope as the text being classified.
  let current = link?.parentElement;
  while (current && current !== element) {
    if (current.matches?.(CANDIDATE_SELECTOR)) return false;
    current = current.parentElement;
  }
  return current === element;
}

function isNavigationLike(element, text, {directContentOnly = false} = {}) {
  if (element.closest(NAVIGATION_SELECTOR)) return true;
  const shell = element.closest(PSNPROFILES_SHELL_SELECTOR);
  // PSNProfiles puts the guide title, statistics, and navigation in fixed
  // shell regions. Adding block translations there expands a bottom-anchored
  // banner and moves its title out of the viewport, so keep that chrome in
  // its native layout while translating the guide body below it.
  if (shell && isPsnProfilesPage(element.ownerDocument)) return true;
  // Figure captions commonly link to the referenced films, but the links are
  // part of the caption content rather than a navigation list.
  if (element.matches('figcaption')) return false;
  // Table cells commonly contain linked data values (for example, multiple
  // trophies in one row), so link density is not enough to classify them as
  // navigation. The semantic/known navigation checks above still apply.
  if (element.matches('td,th')) return false;
  const links = Array.from(element.querySelectorAll('a'))
    .filter((link) => !directContentOnly || isDirectContentLink(element, link));
  return hasNavigationLinkRatio(links, text);
}

function hasNavigationLinkRatio(links, text) {
  if (links.length < 2 || text.length === 0) return false;
  const linkText = links
    .map((link) => normalizeSourceText(textFromNode(link, link)))
    .join('');
  return linkText.length / text.length >= LINK_RATIO_LIMIT;
}

// A queued result may outlive the collection that admitted it. Recheck the
// current DOM and the original English text without splitting or marking it.
export function isEligibleSource(element, text, targetLanguage, mixedContent = false) {
  return !isGenerated(element) && !isExcluded(element) && !isHidden(element) &&
    isTranslatableBlock(element, text, targetLanguage) &&
    !isNavigationLike(element, text, {directContentOnly: mixedContent});
}

function isBreak(node) {
  return isElement(node) && node.tagName?.toLowerCase() === 'br';
}

function isWhitespaceText(node) {
  return node?.nodeType === 3 && !(node.nodeValue ?? '').trim();
}

function getLinkedTableItems(element) {
  if (!element.matches?.('td,th')) return null;
  if (element.closest?.(NAVIGATION_SELECTOR)) return [];

  const items = [];
  for (const node of Array.from(element.childNodes ?? [])) {
    if (isWhitespaceText(node) || isGenerated(node)) continue;
    if (!isElement(node)) return [];

    const links = node.matches('a') ? [node] :
      node.matches('nobr') ? Array.from(node.querySelectorAll('a')) : [];
    if (links.length !== 1 || links[0].closest('td,th') !== element) return [];
    items.push(node);
  }
  return items;
}

function isPhrasingContent(nodes) {
  return nodes.every((node) => {
    if (!isElement(node)) return true;
    return PHRASING_TAGS.has(node.tagName?.toLowerCase());
  });
}

// A Text can contribute to several requests. Keep a single set of cuts and
// share it across those requests, including when results arrive out of order.
function textParts(node) {
  const value = node.nodeValue;
  const cached = textSplits.get(node);
  if (cached?.value === value) return cached;
  const parts = [];
  let offset = 0;
  for (const match of value.matchAll(DOUBLE_LINE_BREAK_PATTERN)) {
    if (offset < match.index) parts.push({start: offset, text: value.slice(offset, match.index)});
    parts.push({start: match.index, text: match[0], separator: true});
    offset = match.index + match[0].length;
  }
  if (!offset) {
    if (cached) textSplits.delete(node);
    return null;
  }
  if (offset < value.length) parts.push({start: offset, text: value.slice(offset)});
  const split = {node, value, parts};
  textSplits.set(node, split);
  return split;
}

// Equal text can occur more than once in one parent. Conversely, a site
// may replace just one link with an identical label while a request is in
// flight. Only share a queue reservation for the very same range.
function segmentSourceId({items, before, after}) {
  const first = items[0];
  const key = first.split?.parts[first.index] ?? first.node;
  const last = segmentIds.get(key);
  const sameItem = (a, b) => a.node === b.node && a.split === b.split &&
    a.index === b.index && a.doubleBreak === b.doubleBreak;
  if (last && sameItem(last.before, before) && sameItem(last.after, after) &&
      last.items.length === items.length && items.every((item, i) => sameItem(item, last.items[i]))) {
    return last.sourceId;
  }
  const sourceId = `source-${++sourceSequence}`;
  segmentIds.set(key, {sourceId, items, before, after});
  return sourceId;
}

function segmentText(element, items) {
  return normalizeSourceText(items.map(({node, split, index}) =>
    split ? split.parts[index].text : textFromNode(node, element)
  ).join(''));
}

function isLinkGroup(items, text) {
  const links = [];
  for (const {node} of items) {
    if (!isElement(node)) continue;
    if (node.matches('a')) links.push(node);
    links.push(...node.querySelectorAll('a'));
  }
  return hasNavigationLinkRatio(links, text);
}

// A custom inline control can make the entire run unsuitable for a span.
// Keep the old fallback: split a Text with its own paragraphs independently
// and leave the surrounding runs as separate residual sources.
function phrasingRanges(runs, splits, element, targetLanguage) {
  const ranges = runs.filter((items) => isPhrasingContent(items.map(({node}) => node)));
  if (ranges.length >= 2 || ranges.length === runs.length) return ranges;

  const standalone = new Set();
  for (const split of splits.values()) {
    const eligible = split.parts.filter(({text, separator}) =>
      !separator && isTranslatableBlock(element, normalizeSourceText(text), targetLanguage)
    );
    if (eligible.length >= 2) standalone.add(split);
  }
  if (!standalone.size) return ranges;
  const result = [];
  for (const items of runs) {
    let residual = [];
    for (const item of items) {
      if (standalone.has(item.split)) {
        if (residual.length) result.push(residual);
        result.push([item]);
        residual = [];
      } else {
        residual.push(item);
      }
    }
    if (residual.length) result.push(residual);
  }
  return result;
}

// Visit inline containers from the inside out. A planned child range is
// already a boundary for its parent, just like a nested paragraph. No marker
// or temporary wrapper is needed to keep the ranges disjoint.
function collectSegments(root, targetLanguage) {
  if (root.closest(SEGMENT_SELECTOR)) return [];
  const segments = [];
  const visit = (element) => {
    const children = Array.from(element.childNodes);
    const boundaries = new Set();
    const initialCount = segments.length;
    let nestedNewline = false;
    for (const node of children) {
      if (!isElement(node)) continue;
      if (node.matches(CANDIDATE_SELECTOR)) {
        boundaries.add(node);
        continue;
      }
      if (!node.firstChild || node.matches(GENERATED_SELECTOR) || isExcluded(node) || isHidden(node)) continue;
      const child = visit(node);
      if (child.boundary) boundaries.add(node);
      nestedNewline ||= child.newline;
    }

    const hasSegments = segments.length > initialCount;
    const runs = [];
    const splits = new Map();
    const breakEdges = new Set();
    let items = [];
    let newline = false;
    let br = false;
    const flush = () => {
      if (items.length) runs.push(items);
      items = [];
    };

    for (let i = 0; i < children.length; i++) {
      const node = children[i];
      if (boundaries.has(node) || node.matches?.(GENERATED_SELECTOR) ||
          (hasSegments && isElement(node) && (isExcluded(node) || isHidden(node)))) {
        flush();
        continue;
      }
      if (isBreak(node)) {
        br = true;
        let end = i + 1;
        let count = 1;
        while (end < children.length) {
          if (isBreak(children[end])) count++;
          else if (!isWhitespaceText(children[end])) break;
          end++;
        }
        if (count > 1) {
          breakEdges.add(node);
          breakEdges.add(children[end - 1]);
          flush();
          i = end - 1;
          continue;
        }
      }
      const split = node.nodeType === 3 && textParts(node);
      if (split) {
        splits.set(node, split);
        newline = true;
        split.parts.forEach(({separator}, index) => {
          if (separator) flush();
          else items.push({node, split, index});
        });
      } else {
        items.push({node});
      }
    }
    flush();

    const ranges = phrasingRanges(runs, splits, element, targetLanguage);
    // A nested newline in a YouTube description must not turn unrelated
    // chapter links into paragraphs when there is no residual prose.
    const residual = hasSegments && (!nestedNewline || ranges.some((range) => range.some(({node}) =>
      node.nodeType === 3 ? !isWhitespaceText(node) : isElement(node) && !node.querySelector('a')
    )));
    const splitHere = (br || newline)
      ? ranges.length >= 2 || boundaries.size > 0
      : element === root && !hasSegments && boundaries.size > 0 && ranges.length >= 2;
    if (splitHere || residual) {
      const boundary = (item, step) => {
        const index = item.index + step;
        if (item.split && index >= 0 && index < item.split.parts.length) {
          return {node: item.node, split: item.split, index};
        }
        const node = siteSibling(item.node, step < 0 ? 'previousSibling' : 'nextSibling');
        return {node, split: splits.get(node), index: step < 0 ? -1 : 0, doubleBreak: breakEdges.has(node)};
      };
      for (const items of ranges) {
        const text = segmentText(element, items);
        if (text.length < 2 || !isTranslatableBlock(element, text, targetLanguage)) continue;
        const segment = {items, before: boundary(items[0], -1), after: boundary(items.at(-1), 1)};
        segments.push({element, text, segment});
      }
    }

    return {
      boundary: boundaries.size > 0 || segments.length > initialCount,
      newline: nestedNewline || (newline && segments.length > initialCount)
    };
  };
  visit(root);
  return segments;
}

function siteSibling(node, direction) {
  let sibling = node[direction];
  while (sibling?.matches?.(GENERATED_SELECTOR)) sibling = sibling[direction];
  return sibling;
}

function matchesBoundary({node, split, index, doubleBreak}, part, direction) {
  if (split && !split.nodes && node === part) return true;
  const edge = split?.nodes?.at(index) ?? node;
  const sibling = siteSibling(part, direction);
  if (sibling !== edge) {
    return Boolean(sibling?.matches?.(SEGMENT_SELECTOR) && sibling.contains(edge));
  }
  if (doubleBreak) {
    // The nearer br can survive even when the site removed the other one.
    let count = 0;
    for (let current = edge; current; current = current[direction]) {
      if (isBreak(current)) count++;
      else if (!isWhitespaceText(current)) break;
      if (count === 2) return true;
    }
    return false;
  }
  return !split || edge.nodeValue === (split.nodes ? split.parts.at(index).text : split.value);
}

// Once a range is displayed its wrapper occupies the original range.
// Only paragraph separators determine whether siblings need regrouping.
export function hasCurrentSegmentBreaks(wrapper, {before, after}) {
  const isBreakEdge = (edge) => edge.doubleBreak || edge.split?.parts.at(edge.index)?.separator;
  return (!isBreakEdge(before) || matchesBoundary(before, wrapper, 'previousSibling')) &&
    (!isBreakEdge(after) || matchesBoundary(after, wrapper, 'nextSibling'));
}

export function isCurrentSegment({element, segment, text}, targetLanguage) {
  if (!element.isConnected || isGenerated(element) || isHidden(element) || isExcluded(element) ||
      element.closest(SEGMENT_SELECTOR) || !isTranslatableBlock(element, text, targetLanguage) ||
      element.closest(NAVIGATION_SELECTOR)) return false;

  const {items, before, after} = segment;
  const current = [];
  for (const item of items) {
    const {node, split, index} = item;
    const part = split?.nodes?.[index] ?? node;
    if (part.parentNode !== element || (current.length && current.at(-1).node.nextSibling !== part)) return false;
    if (split && !split.nodes && node.nodeValue !== split.value) return false;
    current.push(split?.nodes ? {node: part} : item);
  }
  if (!matchesBoundary(before, current[0].node, 'previousSibling') ||
      !matchesBoundary(after, current.at(-1).node, 'nextSibling')) return false;
  return segmentText(element, current) === text && !isLinkGroup(current, text);
}

function indexCandidateDescendants(root, selector, candidates, index, stopAt) {
  const candidateStack = [];
  const traversalStack = [{
    node: root,
    nextChild: root.firstElementChild,
    candidate: null,
    entered: false
  }];

  while (traversalStack.length) {
    const frame = traversalStack[traversalStack.length - 1];
    if (!frame.entered) {
      frame.entered = true;
      if (isElement(frame.node) && frame.node.matches(selector)) {
        candidates.add(frame.node);
        frame.candidate = {
          element: frame.node,
          hasVisibleBlockDescendant: false,
          hasVisibleNonSegmentBlockDescendant: false,
          hasSegmentDescendant: false
        };
        candidateStack.push(frame.candidate);
      }
    }

    if (frame.nextChild) {
      const child = frame.nextChild;
      frame.nextChild = child.nextElementSibling;
      traversalStack.push({
        node: child,
        nextChild: child.firstElementChild,
        candidate: null,
        entered: false
      });
      continue;
    }

    if (frame.candidate) {
      const candidate = frame.candidate;
      const isSegment = candidate.element.matches(SEGMENT_SELECTOR);
      index.set(candidate.element, {
        hasVisibleBlockDescendant: candidate.hasVisibleBlockDescendant,
        hasVisibleNonSegmentBlockDescendant: candidate.hasVisibleNonSegmentBlockDescendant,
        hasSegmentDescendant: candidate.hasSegmentDescendant
      });
      candidateStack.pop();
      if (stopAt?.(candidate.element)) return;

      const parent = candidateStack[candidateStack.length - 1];
      if (parent) {
        if (!isHidden(candidate.element)) {
          parent.hasVisibleBlockDescendant = true;
          if (!isSegment) parent.hasVisibleNonSegmentBlockDescendant = true;
        }
        parent.hasVisibleBlockDescendant ||= candidate.hasVisibleBlockDescendant;
        parent.hasVisibleNonSegmentBlockDescendant ||= candidate.hasVisibleNonSegmentBlockDescendant;
        parent.hasSegmentDescendant ||= isSegment || candidate.hasSegmentDescendant;
      }
    }

    traversalStack.pop();
  }
}

export function hasVisibleBlockDescendant(
  element,
  candidateSet,
  predicate = ANY_DESCENDANT_PREDICATE,
  descendantIndex
) {
  const indexedDescendants = descendantIndex?.get?.(element);
  if (indexedDescendants) {
    if (predicate === ANY_DESCENDANT_PREDICATE) {
      return indexedDescendants.hasVisibleBlockDescendant;
    }
    if (predicate === NON_SEGMENT_DESCENDANT_PREDICATE) {
      return indexedDescendants.hasVisibleNonSegmentBlockDescendant;
    }
  }

  const descendants = element?.querySelectorAll?.(CANDIDATE_SELECTOR);
  if (!descendants) return false;
  for (const descendant of descendants) {
    if ((!candidateSet || candidateSet.has(descendant)) &&
        predicate(descendant) && !isHidden(descendant)) {
      return true;
    }
  }
  return false;
}

function hasBlockDescendant(element, candidateSet, descendantIndex) {
  return hasVisibleBlockDescendant(element, candidateSet, ANY_DESCENDANT_PREDICATE, descendantIndex);
}

function hasNonSegmentBlockDescendant(element, candidateSet, descendantIndex) {
  return hasVisibleBlockDescendant(
    element,
    candidateSet,
    NON_SEGMENT_DESCENDANT_PREDICATE,
    descendantIndex
  );
}

function hasSourceChanged(element, sourceHash) {
  const current = element.getAttribute(SOURCE_HASH_ATTRIBUTE);
  return current && current !== sourceHash;
}

export function collectTranslationBlocks(
  root = globalThis.document?.body,
  {
    targetLanguage = 'ko', onExcluded, onHidden, splitSegments = true, probeOnly = false,
    isPsnProfilesDocument = isPsnProfilesPage(root?.ownerDocument ?? root),
    isActiveSource, isCurrentPresentation, onCurrentSource, onTableLinkedGroup
  } = {}
) {
  if (!root || typeof root.querySelectorAll !== 'function') return [];

  const selector = isPsnProfilesDocument
    ? `${CANDIDATE_SELECTOR},${PSNPROFILES_OVERVIEW_LABEL_SELECTOR}`
    : CANDIDATE_SELECTOR;
  const candidateSet = new Set();
  const candidateDescendantIndex = new WeakMap();
  const blocks = [];
  const previousVisibilityCache = activeVisibilityCache;
  activeVisibilityCache = new WeakMap();

  // Presentation text can be Korean or hidden from normal collection by
  // translate=no highlights. Check it before excluding an existing source.
  const matchesPresentation = (element, text) => {
    const hash = element.getAttribute(PRESENTATION_HASH_ATTRIBUTE);
    return hash && (isCurrentPresentation?.(element) ?? hash === hashSourceText(text));
  };

  const processCandidate = (element) => {
    if (!isElement(element)) return;
    if (isGenerated(element)) return;
    const markedSourceId = element.getAttribute(SOURCE_ID_ATTRIBUTE);
    const isExistingSource = Boolean(markedSourceId) &&
      (typeof isActiveSource !== 'function' || isActiveSource(element));
    const existingSourceId = isExistingSource ? markedSourceId : null;
    const excludeExisting = () => {
      if (isExistingSource) onExcluded?.(element);
    };
    const excluded = isExcluded(element);
    if (excluded || isHidden(element)) {
      excludeExisting();
      if (!excluded) onHidden?.(element);
      // Linked table entries are independent sources but not candidates
      // themselves. An excluded cell will never reach the item loop below.
      if (onExcluded && element.matches('td,th')) {
        for (const item of Array.from(element.children)) {
          if (item.hasAttribute(SOURCE_ID_ATTRIBUTE)) onExcluded(item);
        }
      }
      return;
    }

    // The overview badges contain numeric values and labels as separate
    // inline elements. Translating the container (or the segment wrapper
    // created by generic line-break splitting) repeats all three numbers in
    // one generated line. Collect only the labels below instead.
    if (isPsnProfilesOverviewContainer(element, isPsnProfilesDocument)) {
      excludeExisting();
      return;
    }

    const linkedTableItems = getLinkedTableItems(element);
    if (linkedTableItems?.length > 1) {
      // A table cell can contain several independent linked values. Keep the
      // cell as the shared layout anchor, but translate each value separately
      // so the renderer can preserve a visible gap between their highlights.
      if (isExistingSource) excludeExisting();
      const tableLinkedGroup = {cell: element, items: linkedTableItems};
      const linkedBlocks = [];
      let canSplit = true;

      for (const [index, item] of linkedTableItems.entries()) {
        const itemMarkedSourceId = item.getAttribute(SOURCE_ID_ATTRIBUTE);
        const itemIsExistingSource = Boolean(itemMarkedSourceId) &&
          (typeof isActiveSource !== 'function' || isActiveSource(item));
        const itemExistingSourceId = itemIsExistingSource ? itemMarkedSourceId : null;
        const excludeExistingItem = () => {
          if (itemIsExistingSource) onExcluded?.(item);
        };
        if (isExcluded(item) || isHidden(item)) {
          excludeExistingItem();
          continue;
        }

        const itemText = normalizeSourceText(textFromNode(item, item));
        if (itemIsExistingSource && matchesPresentation(item, itemText)) continue;
        if (itemText.length < 2 || !hasLettersOrNumbers(itemText) ||
            !isTranslatableBlock(item, itemText, targetLanguage)) {
          excludeExistingItem();
          canSplit = false;
          // A language change on the cell can invalidate later live items too.
          continue;
        }

        const itemSourceHash = hashSourceText(itemText);
        if (itemIsExistingSource && !hasSourceChanged(item, itemSourceHash)) {
          onCurrentSource?.(item);
          continue;
        }

        linkedBlocks.push({
          element: item,
          text: itemText,
          sourceId: itemExistingSourceId || `source-${++sourceSequence}`,
          sourceHash: itemSourceHash,
          mixedContent: false,
          tableLinked: {group: tableLinkedGroup, index}
        });
      }

      if (canSplit) {
        // The order can change even if all translations are already current.
        onTableLinkedGroup?.(element, tableLinkedGroup);
        blocks.push(...linkedBlocks);
        return;
      }
    }
    // Restore independent entries before reading the cell as one sentence.
    if (linkedTableItems) onTableLinkedGroup?.(element, null);
    const indexedDescendants = candidateDescendantIndex.get(element);
    const hasSegmentDescendant = indexedDescendants?.hasSegmentDescendant ??
      Boolean(element.querySelector(SEGMENT_SELECTOR));
    const hasNestedBlocks = hasBlockDescendant(element, candidateSet, candidateDescendantIndex);
    const rawText = hasNestedBlocks ? directTextFromNode(element, element) : textFromNode(element, element);
    const text = normalizeSourceText(rawText);
    if (hasNestedBlocks && !text) return;
    if (isExistingSource && matchesPresentation(element, text)) {
      onCurrentSource?.(element);
      return;
    }
    const navigationOptions = hasNestedBlocks ? {directContentOnly: true} : undefined;
    // Plain text without line breaks has no possible segment boundary.
    const canSplit = element.childElementCount > 0 || rawText.includes('\n');
    if (splitSegments && canSplit && text && !isNavigationLike(element, text, navigationOptions)) {
      const segments = collectSegments(element, targetLanguage);
      if (segments.length) {
        excludeExisting();
        for (const block of segments) {
          if (isLinkGroup(block.segment.items, block.text)) continue;
          blocks.push({
            ...block,
            sourceId: segmentSourceId(block.segment),
            sourceHash: hashSourceText(block.text),
            mixedContent: false
          });
        }
        return;
      }
    }
    // Already displayed ranges are independent candidates. Revisit exposed
    // pieces (a site can edit one while its sibling is visible), but never
    // aggregate the leftover text into a second translation of the parent.
    if (!isExistingSource && hasSegmentDescendant &&
        !hasNonSegmentBlockDescendant(element, candidateSet, candidateDescendantIndex)) return;
    if (text.length < 2 || !hasLettersOrNumbers(text) || isNavigationLike(element, text, navigationOptions)) {
      excludeExisting();
      return;
    }
    if (!isTranslatableBlock(element, text, targetLanguage)) {
      excludeExisting();
      return;
    }
    const sourceHash = hashSourceText(text);
    if (isExistingSource && !hasSourceChanged(element, sourceHash)) {
      onCurrentSource?.(element);
      return;
    }

    blocks.push({
      element,
      text,
      sourceId: existingSourceId || element.getAttribute(SEGMENT_ID_ATTRIBUTE) || `source-${++sourceSequence}`,
      sourceHash,
      mixedContent: hasNestedBlocks
    });
  };

  let sortedBlocks;
  try {
    // The startup probe needs only one eligible block. As each subtree
    // closes its descendant flags are final, even inside a large container.
    // Normal collection still reconciles sources in document order.
    const stopAt = probeOnly ? (element) => {
      processCandidate(element);
      return blocks.length > 0;
    } : null;
    indexCandidateDescendants(root, selector, candidateSet, candidateDescendantIndex, stopAt);
    if (probeOnly) return blocks;
    for (const element of candidateSet) processCandidate(element);

    sortedBlocks = blocks.sort((left, right) => {
      const first = left.segment?.items[0];
      const second = right.segment?.items[0];
      const a = first?.node ?? left.element;
      const b = second?.node ?? right.element;
      if (a === b) return (first?.index ?? 0) - (second?.index ?? 0);
      const position = a.compareDocumentPosition?.(b) ?? 0;
      if (position & 4) return -1;
      if (position & 2) return 1;
      return 0;
    });
  } finally {
    activeVisibilityCache = previousVisibilityCache;
  }
  return sortedBlocks;
}

export function resetSourceSequence() {
  sourceSequence = 0;
  segmentIds = new WeakMap();
  textSplits = new WeakMap();
}
