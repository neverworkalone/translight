import {
  DEFAULT_SETTINGS,
  TRANSLATION_MODES,
  TRANSLATION_STYLES,
  normalizeColor
} from '../settings.js';
import {
  SEGMENT_ATTRIBUTE,
  SEGMENT_ID_ATTRIBUTE,
  SEGMENT_SELECTOR,
  hasCurrentSegmentBreaks,
  hasVisibleBlockDescendant,
  isCurrentSegment,
  isEligibleSource,
  isExcluded,
  isHidden,
  isPsnProfilesPage,
  PSNPROFILES_OVERVIEW_LABEL_SELECTOR
} from './block-collector.js';
import {hashSourceText} from './translation-queue.js';

export const TRANSLATION_TAG = 'translight-translation';
export const GENERATED_ATTRIBUTE = 'data-translight-generated';
export const SESSION_ATTRIBUTE = 'data-translight-session-id';
export const SOURCE_ATTRIBUTE = 'data-translight-source-id';
export const SOURCE_HASH_ATTRIBUTE = 'data-translight-source-hash';
export const PENDING_SOURCE_HASH_ATTRIBUTE = 'data-translight-pending-source-hash';
export const PRESENTATION_HASH_ATTRIBUTE = 'data-translight-presentation-hash';
export const TRANSLATED_ATTRIBUTE = 'data-translight-translated';
export const HIDDEN_ATTRIBUTE = 'data-translight-original-hidden';
export const HIDDEN_PLACEMENT_ATTRIBUTE = 'data-translight-hidden-placement';
export const REPLACED_ATTRIBUTE = 'data-translight-replaced';
export const STYLED_REPLACEMENT_ATTRIBUTE = 'data-translight-styled-replacement';
export const REPLACEMENT_TEXT_ATTRIBUTE = 'data-translight-replacement-text';
export const TABLE_LINK_GROUP_ATTRIBUTE = 'data-translight-table-link-group';
export const PSNPROFILES_OVERVIEW_ATTRIBUTE = 'data-translight-psnprofiles-overview';

const GENERATED_VALUE = 'true';
const STYLE_ATTRIBUTE = 'data-translight-style';
const MODE_ATTRIBUTE = 'data-translight-mode';
const ROLE_ATTRIBUTE = 'data-translight-role';
const ROLE_TRANSLATION = 'translation';
const ROLE_ORIGINAL = 'original';
const TRANSLATION_TEXT_ATTRIBUTE = 'data-translight-text';
const BLOCK_SELECTOR = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,div,section,td,th';
const GENERATED_SELECTOR = 'translight-translation,[data-translight-generated="true"]';
const LAYOUT_DISPLAYS = new Set(['flex', 'inline-flex', 'grid', 'inline-grid']);
const TABLE_CELL_TAGS = new Set(['td', 'th']);
const TABLE_LINKED_PLACEMENT = 'table-linked-group';
const TABLE_LINK_ITEM_GAP = '0.35em';
const MAX_RECOVERY_ATTEMPTS = 1;
const STABLE_LIST_SIBLING_PLACEMENT = 'stable-list-sibling';
const GRID_LAYOUT_ANCHORED_PLACEMENT = 'grid-layout-anchored';
const GRID_LAYOUT_ANCHORED_HIDDEN_PLACEMENT = 'anchored';
const GRID_LAYOUT_EXTERNAL_PLACEMENT = 'grid-layout-external';
const GRID_LAYOUT_EXTERNAL_HIDDEN_PLACEMENT = 'grid-external';
const COLLAPSED_REVIEW_CARD_PLACEMENT = 'collapsed-review-card-sibling';
const COLLAPSED_REVIEW_TRANSLATION_AFTER_CARD = 'after-card';
const COLLAPSED_REVIEW_TRANSLATION_BEFORE_CARD = 'before-card';
const AMAZON_REVIEW_CONTENT_SELECTOR = '[data-hook="reviewRichContentContainer"]';
const AMAZON_REVIEW_CARD_SELECTOR = '[data-a-card-type="basic"]';
const STEAM_GUIDE_TOC_OPTION_SELECTOR = '#GuideTableOfContents > .rightbox_list_option';
const DOCUMENT_POSITION_PRECEDING = 2;
const DOCUMENT_POSITION_FOLLOWING = 4;
const gridLayoutReservations = new WeakMap();
const gridLayoutSafetyCache = new WeakMap();
const gridLayoutExternalSources = new WeakMap();
const gridLayoutExternalGroups = new WeakMap();
const gridLayoutExternalObservers = new WeakMap();
const GRID_LAYOUT_SAFETY_STYLE_PROPERTIES = [
  'grid-template-columns',
  'grid-template-rows',
  'grid-template-areas',
  'grid-auto-flow',
  'grid-auto-columns',
  'grid-auto-rows',
  'grid-column-gap',
  'grid-row-gap',
  'column-gap',
  'row-gap'
];
const ATTRIBUTE_NAMES = [
  SOURCE_ATTRIBUTE,
  SOURCE_HASH_ATTRIBUTE,
  PENDING_SOURCE_HASH_ATTRIBUTE,
  PRESENTATION_HASH_ATTRIBUTE,
  TRANSLATED_ATTRIBUTE,
  SESSION_ATTRIBUTE,
  REPLACED_ATTRIBUTE,
  STYLED_REPLACEMENT_ATTRIBUTE,
  STYLE_ATTRIBUTE,
  HIDDEN_ATTRIBUTE,
  HIDDEN_PLACEMENT_ATTRIBUTE,
  SEGMENT_ATTRIBUTE,
  SEGMENT_ID_ATTRIBUTE
];
const MIXED_CONTENT_AFTER_DIRECT_TEXT_PLACEMENT = 'inside-after-direct-text';

function isGridLayoutPlacement(placement) {
  return placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT ||
    placement?.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT;
}

function hasMovedSource(record) {
  return record.placementParent !== record.element.parentElement && !isTableLinkedPlacement(record.placement);
}

function isSiblingPlacement(placement) {
  return placement === 'sibling' || placement === 'sibling-before';
}

function hasColumnReverseFlexParent(element) {
  if (!['flex', 'inline-flex'].includes(getDisplay(element))) return false;
  return getComputedStyleValue(element, 'flex-direction') === 'column-reverse';
}

function escapeAttribute(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function getDisplay(element) {
  const view = element?.ownerDocument?.defaultView;
  return view?.getComputedStyle?.(element)?.display || element?.style?.display || '';
}

const SOURCE_TYPOGRAPHY_PROPERTIES = ['font-size', 'line-height'];
const HOST_TRANSFORM_PROPERTIES = ['transform', 'rotate', 'scale', 'translate'];
const SOURCE_LAYOUT_PROPERTIES = [
  'width',
  'margin-left',
  'margin-right'
];
const SOURCE_LAYOUT_CONSTRAINT_PROPERTIES = ['min-width', 'max-width'];
const MAIN_TEXT_RATIO = 0.5;

function getComputedStyleValue(element, property) {
  const view = element?.ownerDocument?.defaultView;
  const computedStyle = view?.getComputedStyle?.(element);
  if (!computedStyle) return '';
  return computedStyle.getPropertyValue?.(property) || computedStyle[property] || '';
}

function isVerticalReflectionTransform(value) {
  const normalized = String(value ?? '').replace(/\s/gu, '').toLowerCase();
  if (normalized === 'scaley(-1)') return true;
  const matrix = normalized.match(/^matrix\(([^)]+)\)$/u);
  if (!matrix) return false;
  const [a, b, c, d, e, f] = matrix[1].split(',').map(Number);
  return Math.abs(a - 1) < 0.001 && Math.abs(b) < 0.001 &&
    Math.abs(c) < 0.001 && Math.abs(d + 1) < 0.001 &&
    Math.abs(e) < 0.001 && Math.abs(f) < 0.001;
}

function hasCounteractingGoogleResultFlip(element) {
  if (!element?.matches?.('.LC20lb')) return false;
  const resultWrapper = element.closest?.('.V9tjod');
  return Boolean(resultWrapper &&
    isVerticalReflectionTransform(getComputedStyleValue(element, 'transform')) &&
    isVerticalReflectionTransform(getComputedStyleValue(resultWrapper, 'transform')));
}

function getStyleValue(style, property) {
  return style?.getPropertyValue?.(property) || style?.[property] || '';
}

function isFixedHeightLayoutHeading(element) {
  const tagName = element?.tagName?.toLowerCase();
  if (!/^h[1-6]$/u.test(tagName ?? '')) return false;
  const parent = element.parentElement;
  if (!parent?.matches?.('div.title,th.title')) return false;
  if (!isPsnProfilesPage(element.ownerDocument)) return false;
  if (!LAYOUT_DISPLAYS.has(getDisplay(parent))) return false;
  return true;
}

function syncFixedHeightHeadingText(record) {
  const {element, translation, placement} = record ?? {};
  const text = translation?.querySelector?.(`[${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`);
  if (!text?.style) return;
  const isFixedHeightHeading = placement === 'inside' && isFixedHeightLayoutHeading(element);
  // An inline span inherits the title h3's line box and paints a taller
  // highlight than its own text. Keep the generated heading highlight tight
  // without changing the normal inline behavior elsewhere.
  setStyleValue(text.style, 'display', isFixedHeightHeading ? 'inline-block' : '');
}

function syncPsnProfilesOverview(record) {
  const {element, translation, placement} = record ?? {};
  if (!translation) return;
  const overview = element?.closest?.('.overview-info');
  const isOverviewLabel = element?.matches?.(PSNPROFILES_OVERVIEW_LABEL_SELECTOR);
  const isOverview = Boolean(overview &&
    (placement === 'inside' || isSiblingPlacement(placement)) &&
    (element === overview || element.matches?.(SEGMENT_SELECTOR) ||
      element.parentElement === overview || isOverviewLabel) &&
    isPsnProfilesPage(element.ownerDocument));
  if (isOverview) translation.setAttribute(PSNPROFILES_OVERVIEW_ATTRIBUTE, GENERATED_VALUE);
  else translation.removeAttribute(PSNPROFILES_OVERVIEW_ATTRIBUTE);
}

function setStyleValue(style, property, value) {
  const currentValue = style?.getPropertyValue?.(property) || '';
  const currentPriority = style?.getPropertyPriority?.(property) || '';
  if (value) {
    if (currentValue !== value || currentPriority !== 'important') {
      style.setProperty(property, value, 'important');
    }
    return;
  }
  if (currentValue) style.removeProperty(property);
}

function insertBeforeIfNeeded(parent, node, reference = null) {
  if (!parent || !node) return;
  if (reference === node && node.parentNode === parent) return;
  if (node.parentNode === parent && node.nextSibling === reference) return;
  parent.insertBefore(node, reference);
}

function appendIfNeeded(parent, node) {
  insertBeforeIfNeeded(parent, node, null);
}

function getSourceTypographyElement(record) {
  const {element, sourceTextNodes, originalTextNodeValues} = record;
  if (!element || !sourceTextNodes?.length) return element;

  const textWeights = new Map();
  let totalWeight = 0;
  for (const [index, node] of sourceTextNodes.entries()) {
    const value = originalTextNodeValues?.[index] ?? node.nodeValue ?? '';
    const weight = Array.from(String(value).replace(/\s/gu, '')).length;
    if (!weight) continue;
    totalWeight += weight;
    let depth = 1;
    for (let parent = node.parentElement; parent && parent !== element; parent = parent.parentElement) {
      const current = textWeights.get(parent) ?? {weight: 0, depth: Number.POSITIVE_INFINITY};
      current.weight += weight;
      current.depth = Math.min(current.depth, depth);
      textWeights.set(parent, current);
      depth += 1;
    }
  }
  if (!totalWeight) return element;

  let typographyElement = element;
  const minimumWeight = totalWeight * MAIN_TEXT_RATIO;
  let bestWeight = minimumWeight;
  let bestDepth = Number.POSITIVE_INFINITY;
  for (const [candidate, {weight, depth}] of textWeights) {
    if (weight <= minimumWeight || weight < bestWeight ||
        (weight === bestWeight && depth >= bestDepth)) continue;
    typographyElement = candidate;
    bestWeight = weight;
    bestDepth = depth;
  }
  return typographyElement;
}

function syncSourceTypography(record) {
  const {translation} = record;
  if (!record?.element || !translation?.style) return;
  const element = getSourceTypographyElement(record);
  for (const property of SOURCE_TYPOGRAPHY_PROPERTIES) {
    const value = getComputedStyleValue(element, property);
    if (value) translation.style.setProperty(property, value, 'important');
    else translation.style.removeProperty(property);
  }
}

function clearSourceLayout(translation) {
  if (!translation?.style) return;
  for (const property of [...SOURCE_LAYOUT_PROPERTIES, ...SOURCE_LAYOUT_CONSTRAINT_PROPERTIES]) {
    setStyleValue(translation.style, property, '');
  }
}

function neutralizeHostTransforms(translation, source) {
  if (!translation?.style) return;
  const generatedText = translation.querySelector?.(`[${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`);
  for (const element of [translation, generatedText]) {
    if (!element?.style) continue;
    for (const property of HOST_TRANSFORM_PROPERTIES) {
      setStyleValue(element.style, property, 'none');
    }
  }
  if (hasCounteractingGoogleResultFlip(source)) {
    // Google flips this result wrapper and its title in opposite layers. Match
    // the source title's local reflection so the translation cancels the
    // wrapper reflection and stays upright.
    setStyleValue(translation.style, 'transform', 'scaleY(-1)');
  }
}

function getSourceLayoutWidth(element, computedStyle) {
  const offsetWidth = Number(element.offsetWidth);
  if (Number.isFinite(offsetWidth) && offsetWidth > 0) return `${offsetWidth}px`;

  const width = Number.parseFloat(getStyleValue(computedStyle, 'width'));
  if (!Number.isFinite(width)) return '';
  if (getStyleValue(computedStyle, 'box-sizing') === 'border-box') return `${width}px`;

  const horizontalExtras = [
    'padding-left',
    'padding-right',
    'border-left-width',
    'border-right-width'
  ].reduce((sum, property) => {
    const value = Number.parseFloat(getStyleValue(computedStyle, property));
    return sum + (Number.isFinite(value) ? value : 0);
  }, 0);
  return `${width + horizontalExtras}px`;
}

function syncSourceLayout(record, {
  deferGridReservation = false,
  reservationParents
} = {}) {
  const {element, translation, placement} = record ?? {};
  if (!element || !translation?.style) return;
  let isGridOwnedLayout = isGridLayoutPlacement(placement);
  let sourceIsLayout = null;
  if (!isGridOwnedLayout && placement === 'inside') {
    const parentDisplay = getDisplay(element.parentElement);
    if (['grid', 'inline-grid'].includes(parentDisplay)) {
      isGridOwnedLayout = LAYOUT_DISPLAYS.has(getDisplay(element));
    }
  } else if (!isGridOwnedLayout && isSiblingPlacement(placement)) {
    sourceIsLayout = LAYOUT_DISPLAYS.has(getDisplay(element));
    if (sourceIsLayout) isGridOwnedLayout = LAYOUT_DISPLAYS.has(getDisplay(element.parentElement));
  }
  // A layout control that owns a grid cell must not inherit paragraph
  // spacing from the generated-node stylesheet; that spacing would enlarge
  // the grid row even though the source control itself is unchanged.
  // Fixed-height layout headings need the same compact treatment: their host
  // title bar cannot absorb the generated block's default vertical margins.
  const isFixedHeightHeading = placement === 'inside' && isFixedHeightLayoutHeading(element);
  syncFixedHeightHeadingText(record);
  setStyleValue(translation.style, 'margin', isGridOwnedLayout || isFixedHeightHeading ? '0' : '');
  if (placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    const parent = syncGridLayoutReservation(record, {defer: deferGridReservation});
    if (deferGridReservation && parent) reservationParents?.add(parent);
    return;
  }
  if (placement?.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
    clearSourceLayout(translation);
    return;
  }
  // A sibling translation does not receive the source block's width and
  // centering rules because host styles usually target the source class. A
  // source that is itself a flex/grid container is kept content-sized so its
  // constrained children do not force the translation into a narrow column.
  // The other placements already share the source's containing block, so
  // copying a pixel width there would make nested/grid/table layouts less
  // flexible.
  if (!isSiblingPlacement(placement)) {
    clearSourceLayout(translation);
    return;
  }

  // Segment wrappers are implementation nodes created around text fragments.
  // Host CSS can size them for icons, table cells, or other layout details;
  // copying those dimensions to a sibling translation would make the
  // translated text inherit the wrapper's artificial width and margins.
  if (element.matches?.(SEGMENT_SELECTOR)) {
    clearSourceLayout(translation);
    return;
  }

  if (sourceIsLayout ?? LAYOUT_DISPLAYS.has(getDisplay(element))) {
    clearSourceLayout(translation);
    return;
  }

  const view = element.ownerDocument?.defaultView;
  const computedStyle = view?.getComputedStyle?.(element);
  if (!computedStyle) return;

  const values = new Map(SOURCE_LAYOUT_PROPERTIES.map((property) => [
    property,
    getStyleValue(computedStyle, property)
  ]));
  const layoutWidth = getSourceLayoutWidth(element, computedStyle);
  if (layoutWidth) values.set('width', layoutWidth);

  for (const [property, value] of values) {
    setStyleValue(translation.style, property, value);
  }
  // The generated node is always border-box. Its measured width already
  // includes the source's padding and border, so copying content-box
  // min/max constraints would clamp it in a different coordinate space.
  for (const property of SOURCE_LAYOUT_CONSTRAINT_PROPERTIES) {
    setStyleValue(translation.style, property, '');
  }
}

function getResizeObserverInlineSize(entry) {
  const boxSizes = [entry?.borderBoxSize, entry?.contentBoxSize];
  for (const boxSize of boxSizes) {
    const size = Array.isArray(boxSize) ? boxSize[0] : boxSize;
    const inlineSize = Number(size?.inlineSize);
    if (Number.isFinite(inlineSize)) return inlineSize;
  }
  const contentWidth = Number(entry?.contentRect?.width);
  if (Number.isFinite(contentWidth)) return contentWidth;
  const offsetWidth = Number(entry?.target?.offsetWidth);
  return Number.isFinite(offsetWidth) ? offsetWidth : null;
}

function getDirectNestedList(element) {
  return Array.from(element.children ?? []).find((child) => {
    const tagName = child.tagName?.toLowerCase();
    return tagName === 'ul' || tagName === 'ol';
  });
}

function isNestedBlockNode(node) {
  return node?.nodeType === 1 && (
    node.matches?.(BLOCK_SELECTOR) ||
    Boolean(node.querySelector?.(BLOCK_SELECTOR))
  );
}

function getMixedContentDirectChildren(element, sourceTextNodes) {
  const directChildren = new Set();
  const nodes = sourceTextNodes ?? collectSourceTextNodes(element, true);
  for (const node of nodes) {
    if (!(node.nodeValue ?? '').trim()) continue;
    let child = node;
    while (child.parentNode && child.parentNode !== element) child = child.parentNode;
    if (child.parentNode === element) directChildren.add(child);
  }
  return directChildren;
}

function hasDirectTextBeforeNestedBlock(element, sourceTextNodes) {
  const childNodes = Array.from(element?.childNodes ?? []);
  const firstNestedBlockIndex = childNodes.findIndex(isNestedBlockNode);
  if (firstNestedBlockIndex < 0) return false;

  const directChildren = getMixedContentDirectChildren(element, sourceTextNodes);
  const directChildIndexes = childNodes
    .map((child, index) => directChildren.has(child) ? index : -1)
    .filter((index) => index >= 0);
  return directChildIndexes.length > 0 &&
    Math.max(...directChildIndexes) < firstNestedBlockIndex;
}

function placeMixedContentTranslation(element, translation, sourceTextNodes) {
  const childNodes = Array.from(element.childNodes ?? []);
  const firstNestedBlockIndex = childNodes.findIndex(isNestedBlockNode);
  const directChildren = getMixedContentDirectChildren(element, sourceTextNodes);
  const directChildIndexes = childNodes
    .map((child, index) => directChildren.has(child) ? index : -1)
    .filter((index) => index >= 0);

  if (firstNestedBlockIndex >= 0 && directChildIndexes.length &&
      Math.max(...directChildIndexes) > firstNestedBlockIndex) {
    const nextSibling = childNodes[Math.max(...directChildIndexes) + 1] ?? null;
    insertBeforeIfNeeded(element, translation, nextSibling);
    return MIXED_CONTENT_AFTER_DIRECT_TEXT_PLACEMENT;
  }

  const firstNestedBlock = childNodes[firstNestedBlockIndex];
  if (firstNestedBlock) {
    insertBeforeIfNeeded(element, translation, firstNestedBlock);
    return 'inside-before-first-block';
  }

  appendIfNeeded(element, translation);
  return 'inside';
}

function getStableListItem(element) {
  // Responsive cards such as IMDb's Awards block put the translated text in
  // an inline list nested inside a replaceable card. A block translation in
  // that inline list becomes an extra flex row and is removed on every host
  // reconciliation. Keep it beside the containing card instead.
  if (element?.tagName?.toLowerCase() !== 'li') return null;
  const list = element.parentElement;
  const listTagName = list?.tagName?.toLowerCase();
  if (listTagName !== 'ul' && listTagName !== 'ol') return null;
  const listDisplay = getDisplay(list);
  if (!['inline', 'inline-block', 'inline-flex', 'flex'].includes(listDisplay)) return null;
  const containingListItem = list.parentElement?.closest?.('li');
  if (!containingListItem?.parentNode || containingListItem === element) return null;
  return containingListItem;
}

function splitCssTrackList(value) {
  const source = String(value ?? '').trim();
  if (!source || source === 'none') return [];
  const tokens = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(') depth += 1;
    else if (character === ')') depth = Math.max(0, depth - 1);
    else if (/\s/u.test(character) && depth === 0) {
      if (index > start) tokens.push(source.slice(start, index));
      start = index + 1;
    }
  }
  if (start < source.length) tokens.push(source.slice(start));
  return tokens;
}

function countGridTracks(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized === 'none') return 1;
  const tokens = splitCssTrackList(normalized);
  if (!tokens.length) return null;
  let count = 0;
  for (const token of tokens) {
    const repeat = token.match(/^repeat\(\s*(\d+)\s*,/iu);
    if (repeat) {
      count += Number(repeat[1]);
      continue;
    }
    if (/^repeat\(/iu.test(token)) return null;
    count += 1;
  }
  return count || null;
}

function gridLineNumber(value) {
  const normalized = String(value ?? '').trim();
  if (!normalized || normalized === 'auto') return null;
  const match = normalized.match(/^-?\d+/u);
  return match ? Number(match[0]) : null;
}

function gridChildIsInFirstRow(element) {
  const view = element?.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(element);
  if (!style) return true;
  const rowStart = getStyleValue(style, 'grid-row-start');
  const rowEnd = getStyleValue(style, 'grid-row-end');
  for (const [property, value] of [
    ['grid-row-start', rowStart],
    ['grid-row-end', rowEnd]
  ]) {
    const normalized = String(value ?? '').trim();
    if (!normalized || normalized === 'auto') continue;
    const span = normalized.match(/^span\s+(\d+)/iu);
    if (span) {
      if (Number(span[1]) > 1) return false;
      continue;
    }
    const line = gridLineNumber(normalized);
    if (line == null) return false;
    if (property === 'grid-row-start' && line > 1) return false;
    if (property === 'grid-row-end' && line > 2) return false;
  }
  return true;
}

function visualGridRowCount(parent, children) {
  const rects = children.map((child) => child.getBoundingClientRect?.());
  if (!rects.length || rects.some((rect) => {
    const width = Number(rect?.width);
    const height = Number(rect?.height);
    return !Number.isFinite(rect?.top) || (!Number.isFinite(width) || !Number.isFinite(height)) ||
      (width <= 0 && height <= 0);
  })) return null;
  const firstTop = Number(rects[0].top);
  return rects.every((rect) => Math.abs(Number(rect.top) - firstTop) <= 1) ? 1 : 2;
}

function gridLayoutSafetySignature(parent, style) {
  const childCount = Number.isFinite(Number(parent?.childElementCount))
    ? Number(parent.childElementCount)
    : parent?.children?.length ?? 0;
  return {
    childCount,
    styleValues: GRID_LAYOUT_SAFETY_STYLE_PROPERTIES.map((property) =>
      getStyleValue(style, property)
    )
  };
}

function gridLayoutSafetySignatureMatches(cached, signature) {
  return cached?.childCount === signature.childCount &&
    cached.styleValues?.length === signature.styleValues.length &&
    signature.styleValues.every((value, index) => value === cached.styleValues[index]);
}

function invalidateGridLayoutSafety(parent) {
  if (parent) gridLayoutSafetyCache.delete(parent);
}

function gridTemplateHasMultipleTracks(value) {
  const source = String(value ?? '').trim();
  if (!source || source === 'none') return false;
  let depth = 0;
  let start = 0;
  let tokenCount = 0;
  const inspectToken = (end) => {
    if (end <= start) return false;
    tokenCount += 1;
    const token = source.slice(start, end);
    const repeat = token.match(/^repeat\(\s*(\d+)\s*,/iu);
    return tokenCount > 1 || (repeat && Number(repeat[1]) > 1);
  };

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (character === '(') {
      depth += 1;
    } else if (character === ')') {
      depth = Math.max(0, depth - 1);
    } else if (/\s/u.test(character) && depth === 0) {
      if (inspectToken(index)) return true;
      start = index + 1;
    }
  }
  return inspectToken(source.length);
}

function gridHasSingleRow(parent) {
  const view = parent?.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(parent);
  const signature = gridLayoutSafetySignature(parent, style);
  const cached = gridLayoutSafetyCache.get(parent);
  if (gridLayoutSafetySignatureMatches(cached, signature)) return cached.result;

  const rowTemplate = getStyleValue(style, 'grid-template-rows');
  // An explicit multi-row template is enough to reject anchoring. Keep this
  // before any child enumeration because long grids take this path often.
  if (gridTemplateHasMultipleTracks(rowTemplate)) {
    gridLayoutSafetyCache.set(parent, {...signature, result: false});
    return false;
  }
  const rowCount = countGridTracks(rowTemplate);
  if (rowCount != null && rowCount > 1) {
    gridLayoutSafetyCache.set(parent, {...signature, result: false});
    return false;
  }

  const children = Array.from(parent?.children ?? [])
    .filter((child) => !child.matches?.(GENERATED_SELECTOR));
  let result;
  if (children.some((child) => !gridChildIsInFirstRow(child))) {
    result = false;
    gridLayoutSafetyCache.set(parent, {...signature, result});
    return result;
  }

  const visualRows = visualGridRowCount(parent, children);
  if (visualRows != null) {
    result = visualRows === 1;
  } else if (children.length <= 1) {
    result = true;
  } else {
    const columnCount = countGridTracks(getStyleValue(style, 'grid-template-columns'));
    if (columnCount == null) {
      result = false;
    } else {
      const autoFlow = getStyleValue(style, 'grid-auto-flow');
      result = /\bcolumn\b/iu.test(autoFlow) || children.length <= columnCount;
    }
  }
  gridLayoutSafetyCache.set(parent, {...signature, result});
  return result;
}

function isGridLayoutSource(element) {
  if (!LAYOUT_DISPLAYS.has(getDisplay(element))) return false;
  return ['grid', 'inline-grid'].includes(getDisplay(element.parentElement));
}

function shouldAnchorGridLayoutSource(element) {
  if (!isGridLayoutSource(element)) return false;
  const parent = element.parentElement;
  return gridHasSingleRow(parent) && !hasHiddenOverflowBetween(element, parent);
}

function matchesGridStyle(style, property, snapshot) {
  return style.getPropertyValue(property) === snapshot.appliedValue &&
    style.getPropertyPriority(property) === 'important';
}

function applyGridStyle(style, property, value, snapshot) {
  // A shared reservation may be resized or partially released after a site edit.
  if (snapshot && !matchesGridStyle(style, property, snapshot)) return snapshot;
  const original = snapshot ?? {
    value: style.getPropertyValue(property),
    priority: style.getPropertyPriority(property)
  };
  if (original.appliedValue === value) return original;
  style.setProperty(property, value, 'important');
  original.appliedValue = style.getPropertyValue(property);
  return original;
}

function restoreGridStyle(style, property, snapshot) {
  if (!snapshot || !matchesGridStyle(style, property, snapshot)) return;
  if (snapshot.value) style.setProperty(property, snapshot.value, snapshot.priority);
  else style.removeProperty(property);
}

function placeGridLayoutTranslation(element, translation, renderer) {
  const view = element.ownerDocument?.defaultView;
  const sourcePosition = view?.getComputedStyle?.(element)?.position;
  const inlinePosition = !sourcePosition || sourcePosition === 'static'
    ? applyGridStyle(element.style, 'position', 'relative')
    : null;
  if (inlinePosition) renderer.rememberGridWrite(element, 'position');

  // Keep the source as the host's direct grid item. The generated label is an
  // absolutely positioned child, so it can be painted below the source
  // without becoming another grid item and moving the host's following
  // controls. Reparenting the source would break host selectors and explicit
  // grid placement.
  translation.style.setProperty('position', 'absolute', 'important');
  translation.style.setProperty('top', '100%', 'important');
  translation.style.setProperty('left', '0', 'important');
  translation.style.setProperty('width', 'max-content', 'important');
  translation.style.setProperty('max-width', 'none', 'important');
  translation.style.setProperty('white-space', 'nowrap', 'important');
  translation.style.setProperty('margin', '0', 'important');
  appendIfNeeded(element, translation);
  return {
    kind: GRID_LAYOUT_ANCHORED_PLACEMENT,
    anchor: element,
    reservationParent: element.parentElement,
    inlinePosition
  };
}

function resetGridLayoutTranslationStyles(translation) {
  if (!translation?.style) return;
  for (const property of [
    'position',
    'top',
    'right',
    'bottom',
    'left',
    'width',
    'max-width',
    'white-space',
    'margin'
  ]) {
    translation.style.removeProperty(property);
  }
}

function getGridExternalInsertionPoint(gridParent) {
  let container = gridParent;
  let host = container?.parentNode;
  while (host && LAYOUT_DISPLAYS.has(getDisplay(host))) {
    container = host;
    host = container.parentNode;
  }
  if (!container?.parentNode || !host) return null;
  return {container, host};
}

function createGridExternalGroup(host, gridParent, anchor, beforeAnchor) {
  return {
    host,
    gridParent,
    anchor,
    beforeAnchor,
    root: null,
    nodes: new Map(),
    orderDirty: false,
    owners: new Set(),
    observerEntry: null
  };
}

function getGridExternalGroup(host, gridParent, anchor, beforeAnchor, {create = true} = {}) {
  if (!host || !gridParent || !anchor) return null;
  let groupsByAnchor = gridLayoutExternalGroups.get(host);
  if (!groupsByAnchor) {
    if (!create) return null;
    groupsByAnchor = new WeakMap();
    gridLayoutExternalGroups.set(host, groupsByAnchor);
  }
  let groupsByGridParent = groupsByAnchor.get(anchor);
  if (!groupsByGridParent) {
    if (!create) return null;
    groupsByGridParent = new WeakMap();
    groupsByAnchor.set(anchor, groupsByGridParent);
  }
  let groupPair = groupsByGridParent.get(gridParent);
  if (!groupPair) {
    if (!create) return null;
    groupPair = {before: null, after: null};
    groupsByGridParent.set(gridParent, groupPair);
  }
  const key = beforeAnchor ? 'before' : 'after';
  if (!groupPair[key] && create) {
    groupPair[key] = createGridExternalGroup(host, gridParent, anchor, beforeAnchor);
    observeGridExternalGroup(groupPair[key]);
  } else if (groupPair[key] && !groupPair[key].observerEntry) {
    observeGridExternalGroup(groupPair[key]);
  }
  return groupPair[key] ?? null;
}

function mutationIncludesGridExternalSource(record, group) {
  if (record?.type !== 'childList' || record.target !== group?.gridParent) return false;
  for (const node of record.addedNodes ?? []) {
    if (group.nodes.has(node)) return true;
  }
  for (const node of record.removedNodes ?? []) {
    if (group.nodes.has(node)) return true;
  }
  return false;
}

function markGridExternalOrderChanges(entry, records) {
  if (!entry || !records?.length) return [];
  const changedGroups = [];
  for (const group of entry.groups) {
    if (group.orderDirty || !group.nodes.size) continue;
    for (const record of records) {
      if (!mutationIncludesGridExternalSource(record, group)) continue;
      group.orderDirty = true;
      changedGroups.push(group);
      break;
    }
  }
  return changedGroups;
}

function bindGridExternalRecord(record, renderer) {
  const group = gridLayoutExternalSources.get(record?.translation)?.group;
  if (group && renderer) group.owners.add(renderer);
}

function observeGridExternalGroup(group) {
  if (!group?.gridParent || group.observerEntry) return;
  const MutationObserverClass = group.gridParent.ownerDocument?.defaultView?.MutationObserver ??
    globalThis.MutationObserver;
  if (typeof MutationObserverClass !== 'function') return;
  let entry = gridLayoutExternalObservers.get(group.gridParent);
  if (!entry) {
    entry = {groups: new Set(), observer: null};
    entry.observer = new MutationObserverClass((records) => {
      // The observer only invalidates source order. Presentation and DOM
      // placement are applied by the owning renderer on its scoped
      // reconciliation path, which also knows whether a translation is
      // currently visible.
      for (const group of markGridExternalOrderChanges(entry, records)) {
        for (const renderer of group.owners) renderer.scheduleGridExternalGroupSync(group);
      }
    });
    entry.observer.observe(group.gridParent, {childList: true});
    gridLayoutExternalObservers.set(group.gridParent, entry);
  }
  entry.groups.add(group);
  group.observerEntry = entry;
}

function unobserveGridExternalGroup(group) {
  const entry = group?.observerEntry;
  if (!entry) return;
  entry.groups.delete(group);
  if (!entry.groups.size) {
    entry.observer.disconnect();
    gridLayoutExternalObservers.delete(group.gridParent);
  }
  group.observerEntry = null;
}

function releaseGridExternalGroup(group) {
  if (!group?.host || group.nodes.size) return;
  unobserveGridExternalGroup(group);
  group.owners.clear();
  const groupsByAnchor = gridLayoutExternalGroups.get(group.host);
  const groupsByGridParent = groupsByAnchor?.get(group.anchor);
  const groupPair = groupsByGridParent?.get(group.gridParent);
  if (!groupPair) return;
  const key = group.beforeAnchor ? 'before' : 'after';
  if (groupPair[key] === group) groupPair[key] = null;
  if (!groupPair.before && !groupPair.after) groupsByGridParent.delete(group.gridParent);
}

function compareGridExternalSources(first, second) {
  if (first === second) return 0;
  const position = first?.compareDocumentPosition?.(second) ?? 0;
  if (position & DOCUMENT_POSITION_FOLLOWING) return -1;
  if (position & DOCUMENT_POSITION_PRECEDING) return 1;
  return 0;
}

// Keep source order in a per-anchor index instead of rediscovering generated
// siblings from the outer host. A translation may arrive out of order, so the
// index provides its nearest translated neighbors without touching unrelated
// host children.
function gridExternalNodeHeight(node) {
  return node?.height ?? 0;
}

function updateGridExternalNodeHeight(node) {
  if (node) {
    node.height = 1 + Math.max(
      gridExternalNodeHeight(node.left),
      gridExternalNodeHeight(node.right)
    );
  }
  return node;
}

function rebuildGridExternalGroupOrder(group) {
  if (!group?.orderDirty) return;
  let root = null;
  for (const [source, node] of group.nodes) {
    node.left = null;
    node.right = null;
    node.height = 1;
    if (source?.parentNode !== group.gridParent || node.translation?.parentNode !== group.host) continue;
    root = insertGridExternalNode(root, node);
  }
  group.root = root;
  group.orderDirty = false;
}

function forEachGridExternalNode(root, callback) {
  if (!root) return;
  forEachGridExternalNode(root.left, callback);
  callback(root);
  forEachGridExternalNode(root.right, callback);
}

function reconcileGridExternalGroupOrder(group) {
  rebuildGridExternalGroupOrder(group);
  const {host, anchor} = group ?? {};
  if (!host || anchor?.parentNode !== host) return;
  let reference = group.beforeAnchor ? anchor : anchor.nextSibling;
  forEachGridExternalNode(group.root, (node) => {
    insertBeforeIfNeeded(host, node.translation, reference ?? null);
    reference = node.translation.nextSibling;
  });
}

function consumeGridExternalOrderChanges(group) {
  const entry = group?.observerEntry;
  const records = entry?.observer?.takeRecords?.() ?? [];
  markGridExternalOrderChanges(entry, records);
  if (!group?.orderDirty) return;
  reconcileGridExternalGroupOrder(group);
}

function rotateGridExternalLeft(node) {
  const pivot = node.right;
  node.right = pivot.left;
  pivot.left = updateGridExternalNodeHeight(node);
  return updateGridExternalNodeHeight(pivot);
}

function rotateGridExternalRight(node) {
  const pivot = node.left;
  node.left = pivot.right;
  pivot.right = updateGridExternalNodeHeight(node);
  return updateGridExternalNodeHeight(pivot);
}

function rebalanceGridExternalNode(node) {
  updateGridExternalNodeHeight(node);
  const balance = gridExternalNodeHeight(node.left) - gridExternalNodeHeight(node.right);
  if (balance > 1) {
    if (gridExternalNodeHeight(node.left.left) < gridExternalNodeHeight(node.left.right)) {
      node.left = rotateGridExternalLeft(node.left);
    }
    return rotateGridExternalRight(node);
  }
  if (balance < -1) {
    if (gridExternalNodeHeight(node.right.right) < gridExternalNodeHeight(node.right.left)) {
      node.right = rotateGridExternalRight(node.right);
    }
    return rotateGridExternalLeft(node);
  }
  return node;
}

function insertGridExternalNode(root, node) {
  if (!root) return node;
  const comparison = compareGridExternalSources(node.source, root.source);
  if (comparison < 0) root.left = insertGridExternalNode(root.left, node);
  else if (comparison > 0) root.right = insertGridExternalNode(root.right, node);
  else return root;
  return rebalanceGridExternalNode(root);
}

function getMinimumGridExternalNode(root) {
  let node = root;
  while (node?.left) node = node.left;
  return node;
}

function getMaximumGridExternalNode(root) {
  let node = root;
  while (node?.right) node = node.right;
  return node;
}

function removeGridExternalRoot(root) {
  if (!root.left) return root.right;
  if (!root.right) return root.left;
  const successor = getMinimumGridExternalNode(root.right);
  successor.right = removeGridExternalNode(root.right, successor.source);
  successor.left = root.left;
  return rebalanceGridExternalNode(successor);
}

function removeGridExternalNode(root, source) {
  if (!root) return null;
  const comparison = compareGridExternalSources(source, root.source);
  if (comparison < 0) {
    root.left = removeGridExternalNode(root.left, source);
    return rebalanceGridExternalNode(root);
  }
  if (comparison > 0) {
    root.right = removeGridExternalNode(root.right, source);
    return rebalanceGridExternalNode(root);
  }
  return removeGridExternalRoot(root);
}

function removeGridExternalNodeByIdentity(root, target) {
  if (!root) return null;
  if (root === target) return removeGridExternalRoot(root);
  const previousLeft = root.left;
  root.left = removeGridExternalNodeByIdentity(root.left, target);
  if (root.left !== previousLeft) return rebalanceGridExternalNode(root);
  const previousRight = root.right;
  root.right = removeGridExternalNodeByIdentity(root.right, target);
  if (root.right !== previousRight) return rebalanceGridExternalNode(root);
  return root;
}

function getGridExternalNeighbors(root, source) {
  let predecessor = null;
  let successor = null;
  let node = root;
  while (node) {
    const comparison = compareGridExternalSources(source, node.source);
    if (comparison < 0) {
      successor = node;
      node = node.left;
    } else if (comparison > 0) {
      predecessor = node;
      node = node.right;
    } else {
      predecessor = getMaximumGridExternalNode(node.left) ?? predecessor;
      successor = getMinimumGridExternalNode(node.right) ?? successor;
      break;
    }
  }
  return {predecessor, successor};
}

function removeGridLayoutExternalTranslation(translation) {
  const metadata = gridLayoutExternalSources.get(translation);
  if (!metadata) return false;
  const {group, source} = metadata;
  consumeGridExternalOrderChanges(group);
  const node = group?.nodes.get(source);
  if (node) {
    group.root = source.parentNode === group.gridParent
      ? removeGridExternalNode(group.root, source)
      : removeGridExternalNodeByIdentity(group.root, node);
    group.nodes.delete(source);
    releaseGridExternalGroup(group);
  }
  gridLayoutExternalSources.delete(translation);
  return true;
}

function insertGridLayoutExternalTranslation({
  source,
  translation,
  gridParent,
  anchor,
  beforeAnchor = false
}) {
  const host = anchor?.parentNode;
  if (!host || !source || !translation) return false;
  removeGridLayoutExternalTranslation(translation);
  const group = getGridExternalGroup(host, gridParent, anchor, beforeAnchor);
  if (!group) return false;
  consumeGridExternalOrderChanges(group);
  const {predecessor, successor} = getGridExternalNeighbors(group.root, source);
  const insertionReference = beforeAnchor
    ? successor?.translation ?? anchor
    : successor?.translation ?? (predecessor ? predecessor.translation.nextSibling : anchor.nextSibling);
  insertBeforeIfNeeded(host, translation, insertionReference ?? null);
  const node = {
    source,
    translation,
    height: 1,
    left: null,
    right: null
  };
  group.root = insertGridExternalNode(group.root, node);
  group.nodes.set(source, node);
  gridLayoutExternalSources.set(translation, {source, gridParent, anchor, beforeAnchor, group});
  return true;
}

function placeGridLayoutExternalTranslation(element, translation) {
  const gridParent = element?.parentElement;
  const insertionPoint = getGridExternalInsertionPoint(gridParent);
  if (!gridParent || !insertionPoint) {
    insertBeforeIfNeeded(element?.parentNode, translation, element.nextSibling);
    return 'sibling';
  }

  resetGridLayoutTranslationStyles(translation);
  const {container, host} = insertionPoint;
  insertGridLayoutExternalTranslation({
    source: element,
    translation,
    gridParent,
    anchor: container
  });
  return {
    kind: GRID_LAYOUT_EXTERNAL_PLACEMENT,
    gridParent,
    anchor: container
  };
}

function shouldInsertInside(element) {
  const tagName = element.tagName?.toLowerCase();
  if (tagName === 'li' || TABLE_CELL_TAGS.has(tagName)) return true;
  // CSS table-cell elements are layout children just like native table cells.
  // Adding a block translation beside one inside the table creates an
  // anonymous table cell and can change the host's column sizing. Keep the
  // generated content in the existing cell instead.
  if (getDisplay(element) === 'table-cell') return true;
  if (LAYOUT_DISPLAYS.has(getDisplay(element))) return false;
  return LAYOUT_DISPLAYS.has(getDisplay(element.parentElement));
}

function hasHiddenOverflow(element) {
  const view = element?.ownerDocument?.defaultView;
  const style = view?.getComputedStyle?.(element);
  if (!style) return false;
  return [style.overflow, style.overflowX, style.overflowY]
    .some((value) => value === 'hidden' || value === 'clip');
}

function hasHiddenOverflowBetween(element, stopAt) {
  for (let current = element; current; current = current.parentElement) {
    if (hasHiddenOverflow(current)) return true;
    if (current === stopAt) break;
  }
  return false;
}

const collapsedReviewTranslationSources = new WeakMap();
const collapsedReviewTranslationRegions = new WeakMap();

function getCollapsedReviewCard(element) {
  const reviewContent = element.closest?.(AMAZON_REVIEW_CONTENT_SELECTOR);
  if (!reviewContent) return null;
  const card = reviewContent.closest?.(AMAZON_REVIEW_CARD_SELECTOR);
  if (!card?.parentNode || !hasHiddenOverflow(card)) return null;
  return card;
}

function getCollapsedReviewTranslations(card, currentTranslation, region) {
  return Array.from(card?.parentElement?.children ?? [])
    .filter((sibling) => {
      if (sibling === currentTranslation || !sibling.matches?.(TRANSLATION_TAG)) return false;
      const source = collapsedReviewTranslationSources.get(sibling);
      return source?.closest?.(AMAZON_REVIEW_CARD_SELECTOR) === card &&
        collapsedReviewTranslationRegions.get(sibling) === region;
    });
}

function placeCollapsedReviewTranslation(card, element, translation) {
  const translations = getCollapsedReviewTranslations(
    card,
    translation,
    COLLAPSED_REVIEW_TRANSLATION_AFTER_CARD
  );
  const nextTranslation = translations.find((candidate) => {
    const source = collapsedReviewTranslationSources.get(candidate);
    return Boolean(source && (element.compareDocumentPosition(source) & DOCUMENT_POSITION_FOLLOWING));
  });
  const insertionReference = nextTranslation ?? translations.at(-1) ?? card;
  insertBeforeIfNeeded(
    insertionReference.parentNode,
    translation,
    nextTranslation ?? insertionReference.nextSibling
  );
}

function placeCollapsedReviewTranslationBeforeCard(card, element, translation) {
  const translations = getCollapsedReviewTranslations(
    card,
    translation,
    COLLAPSED_REVIEW_TRANSLATION_BEFORE_CARD
  );
  const nextTranslation = translations.find((candidate) => {
    const source = collapsedReviewTranslationSources.get(candidate);
    return Boolean(source && (element.compareDocumentPosition(source) & DOCUMENT_POSITION_FOLLOWING));
  });
  const insertionReference = nextTranslation ?? card;
  insertBeforeIfNeeded(insertionReference.parentNode, translation, insertionReference);
}

function insertAtSafeLocation(renderer, element, translation, mixedContent = false, sourceTextNodes) {
  const stableListItem = getStableListItem(element);
  if (stableListItem) {
    insertBeforeIfNeeded(stableListItem.parentNode, translation, stableListItem.nextSibling);
    return {
      kind: STABLE_LIST_SIBLING_PLACEMENT,
      anchor: stableListItem
    };
  }

  const collapsedReviewCard = getCollapsedReviewCard(element);
  if (collapsedReviewCard) {
    collapsedReviewTranslationSources.set(translation, element);
    collapsedReviewTranslationRegions.set(translation, COLLAPSED_REVIEW_TRANSLATION_AFTER_CARD);
    placeCollapsedReviewTranslation(collapsedReviewCard, element, translation);
    return {
      kind: COLLAPSED_REVIEW_CARD_PLACEMENT,
      anchor: collapsedReviewCard
    };
  }

  if (mixedContent) {
    return placeMixedContentTranslation(element, translation, sourceTextNodes);
  }

  if (isGridLayoutSource(element)) {
    if (shouldAnchorGridLayoutSource(element)) {
      return placeGridLayoutTranslation(element, translation, renderer);
    }
    return placeGridLayoutExternalTranslation(element, translation);
  }

  if (hasCounteractingGoogleResultFlip(element)) {
    insertBeforeIfNeeded(element.parentNode, translation, element);
    return 'sibling-before';
  }

  if (!shouldInsertInside(element)) {
    if (hasColumnReverseFlexParent(element.parentElement)) {
      insertBeforeIfNeeded(element.parentNode, translation, element);
      return 'sibling-before';
    }
    insertBeforeIfNeeded(element.parentNode, translation, element.nextSibling);
    return 'sibling';
  }

  if (element.tagName?.toLowerCase() === 'li') {
    const nestedList = getDirectNestedList(element);
    if (nestedList) {
      insertBeforeIfNeeded(element, translation, nestedList);
      return 'inside-before-nested-list';
    }
  }

  appendIfNeeded(element, translation);
  return 'inside';
}

function isTableLinkedPlacement(placement) {
  return placement?.kind === TABLE_LINKED_PLACEMENT;
}

function tableLinkedRecordIndex(record) {
  const index = Number(record?.tableLinked?.index);
  return Number.isFinite(index) ? index : Number.MAX_SAFE_INTEGER;
}

function placeTableLinkedGroup(group) {
  const {cell, element} = group ?? {};
  if (!cell || !element || !cell.isConnected) return;
  const items = (group.items ?? []).filter((item) => item?.parentNode === cell);
  const lastItem = items.at(-1);
  insertBeforeIfNeeded(cell, element, lastItem?.nextSibling ?? null);
}

function placeTableLinkedRecord(group, record) {
  if (!group?.element || !record?.translation) return;
  placeTableLinkedGroup(group);
  const index = tableLinkedRecordIndex(record);
  const reference = group.markers?.get(index);
  insertBeforeIfNeeded(
    group.element,
    record.translation,
    reference?.parentNode === group.element ? reference : null
  );
}

function removeEmptyTableLinkedGroup(group) {
  if (!group?.element?.querySelector?.(TRANSLATION_TAG)) {
    group.element?.parentNode?.removeChild(group.element);
  }
}

function unregisterTableLinkedRecord(record) {
  const group = record?.placement?.group;
  if (!group) return;
  for (const [sourceId, candidate] of group.records ?? []) {
    if (candidate === record) group.records.delete(sourceId);
  }
  removeEmptyTableLinkedGroup(group);
}

function hasNestedBlocks(element) {
  return hasVisibleBlockDescendant(element);
}

function markTranslationAttached(record) {
  if (record) record.translationSuppressed = false;
}

function detachTranslationForPresentation(record) {
  const translation = record?.translation;
  if (!translation) return;
  if (isTableLinkedPlacement(record.placement)) {
    translation.parentNode?.removeChild(translation);
    removeEmptyTableLinkedGroup(record.placement.group);
    record.translationSuppressed = true;
    return;
  }
  // A translation-only replacement is intentionally represented by the
  // source text. Remove its external order entry along with the DOM node so a
  // later grid mutation cannot infer that it should be visible again.
  removeGridLayoutExternalTranslation(translation);
  translation.parentNode?.removeChild(translation);
  record.translationSuppressed = true;
}

function restorePlacement(record) {
  const {element, translation, placement} = record;
  if (!translation) return;
  markTranslationAttached(record);
  if (isTableLinkedPlacement(placement)) {
    const group = placement.group;
    if (!group?.element) return;
    for (const [sourceId, candidate] of group.records ?? []) {
      if (candidate === record && sourceId !== record.sourceId) group.records.delete(sourceId);
    }
    group.records.set(record.sourceId, record);
    if (translation.parentNode !== group.element) group.element.appendChild(translation);
    placeTableLinkedRecord(group, record);
    return;
  }
  if (placement?.kind === STABLE_LIST_SIBLING_PLACEMENT) {
    const anchor = placement.anchor;
    if (anchor?.parentNode) insertBeforeIfNeeded(anchor.parentNode, translation, anchor.nextSibling);
    return;
  }
  if (placement?.kind === COLLAPSED_REVIEW_CARD_PLACEMENT) {
    const anchor = placement.anchor;
    if (anchor?.parentNode) {
      collapsedReviewTranslationRegions.set(translation, COLLAPSED_REVIEW_TRANSLATION_AFTER_CARD);
      placeCollapsedReviewTranslation(anchor, element, translation);
    }
    return;
  }
  if (placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    const anchor = placement.anchor ?? element;
    if (anchor?.parentNode && translation.parentNode !== anchor) anchor.appendChild(translation);
    return;
  }
  if (placement?.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
    const anchor = placement.anchor;
    const inserted = insertGridLayoutExternalTranslation({
      source: element,
      translation,
      gridParent: placement.gridParent,
      anchor
    });
    if (inserted) bindGridExternalRecord(record, record.renderer);
    return;
  }
  if (!element?.parentNode) return;
  if (isSiblingPlacement(placement)) {
    insertBeforeIfNeeded(
      element.parentNode,
      translation,
      placement === 'sibling-before' ? element : element.nextSibling
    );
    return;
  }
  if (placement === 'inside-before-nested-list') {
    const nestedList = getDirectNestedList(element);
    if (nestedList) {
      insertBeforeIfNeeded(element, translation, nestedList);
      return;
    }
  }
  if (placement === 'inside-before-first-block') {
    const firstNestedBlock = Array.from(element.children ?? []).find((child) =>
      child.matches?.(BLOCK_SELECTOR) || child.querySelector?.(BLOCK_SELECTOR)
    );
    if (firstNestedBlock) {
      insertBeforeIfNeeded(element, translation, firstNestedBlock);
      return;
    }
  }
  if (placement === MIXED_CONTENT_AFTER_DIRECT_TEXT_PLACEMENT) {
    placeMixedContentTranslation(element, translation, record.sourceTextNodes);
    return;
  }
  appendIfNeeded(element, translation);
}

function placeTranslationAfterSource(record) {
  if (record?.placement === 'inside-before-first-block') {
    const {element, translation} = record;
    if (hasDirectTextBeforeNestedBlock(element, record.sourceTextNodes)) {
      const firstNestedBlock = Array.from(element.childNodes ?? []).find(isNestedBlockNode);
      if (firstNestedBlock) {
        markTranslationAttached(record);
        insertBeforeIfNeeded(element, translation, firstNestedBlock);
        return;
      }
    }
    markTranslationAttached(record);
    if (element?.parentNode && translation) appendIfNeeded(element, translation);
    return;
  }
  restorePlacement(record);
}

function updateGridLayoutReservation(parent, entry) {
  if (!parent || !entry) return;
  if (!entry.dirty) return;
  entry.dirty = false;
  let reservedHeight = 0;
  for (const height of entry.heights.values()) reservedHeight = Math.max(reservedHeight, height);
  if (reservedHeight > 0) {
    const value = `${entry.baseMarginBottom + Math.ceil(reservedHeight)}px`;
    entry.inlineMarginBottom = applyGridStyle(parent.style, 'margin-bottom', value, entry.inlineMarginBottom);
    return;
  }
  restoreGridStyle(parent.style, 'margin-bottom', entry.inlineMarginBottom);
  gridLayoutReservations.delete(parent);
}

function syncGridLayoutReservation(record, {defer = false} = {}) {
  if (record?.placement?.kind !== GRID_LAYOUT_ANCHORED_PLACEMENT) return null;
  const {translation} = record;
  const parent = record.placement.reservationParent;
  if (!parent) return null;
  let entry = gridLayoutReservations.get(parent);
  if (!translation?.isConnected || translation.parentNode !== record.placement.anchor) {
    if (entry?.heights.delete(record)) entry.dirty = true;
    if (!defer) updateGridLayoutReservation(parent, entry);
    return parent;
  }
  if (!entry) {
    const view = parent.ownerDocument?.defaultView;
    const computedStyle = view?.getComputedStyle?.(parent);
    entry = {
      heights: new Map(),
      baseMarginBottom: Number.parseFloat(getStyleValue(computedStyle, 'margin-bottom')) || 0,
      inlineMarginBottom: null,
      dirty: true
    };
    gridLayoutReservations.set(parent, entry);
  }
  const rect = translation.getBoundingClientRect?.();
  const height = Number(rect?.height) || Number(translation.offsetHeight) || 0;
  if (height > 0) {
    if (entry.heights.get(record) !== height) {
      entry.heights.set(record, height);
      entry.dirty = true;
    }
  } else if (entry.heights.delete(record)) {
    entry.dirty = true;
  }
  if (!defer) updateGridLayoutReservation(parent, entry);
  return parent;
}

function flushGridLayoutReservations(parents) {
  for (const parent of parents ?? []) {
    updateGridLayoutReservation(parent, gridLayoutReservations.get(parent));
  }
}

function cleanupGridLayoutPlacement(record, reservationParents) {
  if (!isGridLayoutPlacement(record?.placement)) return;
  const {element, translation} = record;
  if (record.placement.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
    removeGridLayoutExternalTranslation(translation);
  } else {
    resetGridLayoutTranslationStyles(translation);
  }
  translation?.parentNode?.removeChild(translation);
  if (record.placement.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    const parent = syncGridLayoutReservation(record, {defer: Boolean(reservationParents)});
    if (parent) reservationParents?.add(parent);
    const {inlinePosition} = record.placement;
    if (inlinePosition && matchesGridStyle(element.style, 'position', inlinePosition)) {
      restoreGridStyle(element.style, 'position', inlinePosition);
      record.renderer.rememberGridWrite(element, 'position');
    }
  }
  restoreGridLayoutFallbackDisplay(record);
}

function preserveGridLayoutFallbackDisplay(record) {
  const placement = record?.placement;
  const element = record?.element;
  if (!isGridLayoutPlacement(placement) || !element?.style ||
      placement.fallbackDisplay) return;
  const display = getDisplay(element);
  if (!display || display === 'none') return;
  placement.fallbackDisplay = applyGridStyle(element.style, 'display', display);
  record.renderer.rememberGridWrite(element, 'display');
}

function restoreGridLayoutFallbackDisplay(record) {
  const placement = record?.placement;
  if (!placement?.fallbackDisplay) return;
  if (matchesGridStyle(record.element.style, 'display', placement.fallbackDisplay)) {
    restoreGridStyle(record.element.style, 'display', placement.fallbackDisplay);
    record.renderer.rememberGridWrite(record.element, 'display');
  }
  placement.fallbackDisplay = null;
}

function getOriginalAttributes(element) {
  return Object.fromEntries(ATTRIBUTE_NAMES.map((name) => [name, element.getAttribute(name)]));
}

function restoreAttribute(element, name, value) {
  if (value == null) element.removeAttribute(name);
  else element.setAttribute(name, value);
}

function setTranslationText(translation, value) {
  const text = String(value ?? '');
  const textNode = translation.querySelector?.(`[${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`);
  if (textNode) {
    textNode.textContent = text;
    return;
  }
  translation.textContent = text;
}

function normalizeSourceText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/[\t\r\n\f ]+/g, ' ')
    .trim();
}

function collectSourceText(
  element,
  mixedContent = false,
  {replacementWrappers, includeText = true} = {}
) {
  const nodes = [];
  const textParts = [];
  const visit = (parent) => {
    for (const child of parent.childNodes ?? []) {
      if (child.nodeType === 3) {
        nodes.push(child);
        if (includeText) textParts.push(child.nodeValue ?? '');
        continue;
      }
      if (child.nodeType !== 1) continue;
      if (isHidden(child, {includeAncestors: false})) continue;
      // Only this record's highlight spans may bypass their own translate=no.
      if (replacementWrappers?.has(child)) {
        visit(child);
        continue;
      }
      if (isExcluded(child) || child.matches(GENERATED_SELECTOR)) continue;
      if (child.matches(SEGMENT_SELECTOR)) continue;
      if (mixedContent && child.matches(BLOCK_SELECTOR)) continue;
      if (child.tagName.toLowerCase() === 'br') {
        if (includeText) textParts.push(' ');
        continue;
      }
      visit(child);
    }
  };
  visit(element);
  return {nodes, text: includeText ? textParts.join('') : ''};
}

function collectSourceTextNodes(element, mixedContent = false, options = {}) {
  return collectSourceText(element, mixedContent, {...options, includeText: false}).nodes;
}

function textNodeShape(value) {
  const text = String(value ?? '');
  const leading = text.match(/^\s*/u)?.[0] ?? '';
  const trailing = text.match(/\s*$/u)?.[0] ?? '';
  const coreEnd = Math.max(leading.length, text.length - trailing.length);
  return {
    leading,
    trailing,
    core: text.slice(leading.length, coreEnd),
    raw: text
  };
}

function distributeReplacementText(text, weights) {
  const characters = Array.from(String(text ?? ''));
  if (!weights.length) return [];
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  const parts = [];
  let offset = 0;
  let accumulatedWeight = 0;
  for (let index = 0; index < weights.length; index += 1) {
    accumulatedWeight += weights[index];
    const isLast = index === weights.length - 1;
    const idealEnd = Math.round(characters.length * accumulatedWeight / totalWeight);
    const minimumEnd = characters.length >= weights.length ? offset + 1 : offset;
    const remainingSlots = weights.length - index - 1;
    const maximumEnd = characters.length - remainingSlots;
    const end = isLast
      ? characters.length
      : Math.min(maximumEnd, Math.max(minimumEnd, idealEnd));
    parts.push(characters.slice(offset, end).join(''));
    offset = end;
  }
  return parts;
}

function replacementValuesForNodes(originalValues, translatedText) {
  const shapes = originalValues.map(textNodeShape);
  const replacementNodeIndices = [];
  const weights = [];
  shapes.forEach((shape, index) => {
    if (!shape.core) return;
    replacementNodeIndices.push(index);
    weights.push(Math.max(1, Array.from(shape.core).length));
  });
  const characters = Array.from(String(translatedText ?? ''));
  if (!replacementNodeIndices.length || characters.length < replacementNodeIndices.length) {
    return {fallback: true, values: [], replacementNodeIndices: []};
  }
  const parts = distributeReplacementText(characters.join(''), weights);
  const partByNode = new Map(replacementNodeIndices.map((index, partIndex) => [index, parts[partIndex] ?? '']));
  const values = shapes.map((shape, index) => {
    if (!partByNode.has(index)) return '';
    return partByNode.get(index);
  });
  return {fallback: false, values, replacementNodeIndices};
}

function snapshotTextNodes(nodes) {
  return nodes.map((node) => node.nodeValue ?? '');
}

function normalizePresentation(settings = {}) {
  const mode = Object.values(TRANSLATION_MODES).includes(settings.translationMode)
    ? settings.translationMode
    : DEFAULT_SETTINGS.translationMode;
  const style = Object.values(TRANSLATION_STYLES).includes(settings.displayStyle)
    ? settings.displayStyle
    : DEFAULT_SETTINGS.displayStyle;
  return {
    translationMode: mode,
    displayStyle: style,
    styleColor: normalizeColor(settings.styleColor, DEFAULT_SETTINGS.styleColor),
    textColor: normalizeColor(settings.textColor, DEFAULT_SETTINGS.textColor),
    bold: settings.bold === true,
    italic: settings.italic === true
  };
}

function styleText(sessionId, presentation) {
  const selector = `${TRANSLATION_TAG}[${SESSION_ATTRIBUTE}="${escapeAttribute(sessionId)}"]`;
  const replacementTextSelector = `[${REPLACEMENT_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"][${SESSION_ATTRIBUTE}="${escapeAttribute(sessionId)}"]`;
  const styledSelector = `${selector}:not([${ROLE_ATTRIBUTE}="${ROLE_ORIGINAL}"])`;
  const styleSelector = (style) =>
    `${styledSelector}[${STYLE_ATTRIBUTE}="${style}"], ${replacementTextSelector}[${STYLE_ATTRIBUTE}="${style}"]`;
  const tableCellSelector = `td > ${selector}, th > ${selector}`;
  const tableLinkGroupSelector = `[${TABLE_LINK_GROUP_ATTRIBUTE}="${GENERATED_VALUE}"][${SESSION_ATTRIBUTE}="${escapeAttribute(sessionId)}"]`;
  const tableLinkTranslationSelector = `${tableLinkGroupSelector} > ${selector}`;
  const translationTextSelector = `${selector} > [${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`;
  const styledTranslationTextSelector = `${styledSelector} > [${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`;
  const psnProfilesOverviewTranslationSelector = `${styledSelector}[${PSNPROFILES_OVERVIEW_ATTRIBUTE}="${GENERATED_VALUE}"]`;
  const steamGuideTocOptionSelector = `${STEAM_GUIDE_TOC_OPTION_SELECTOR}:has(> ${selector})`;
  const textStyleSelector = (style) =>
    `${styledSelector}[${STYLE_ATTRIBUTE}="${style}"], ${replacementTextSelector}[${STYLE_ATTRIBUTE}="${style}"]`;
  const hiddenSelector = `[${HIDDEN_ATTRIBUTE}="true"][${SESSION_ATTRIBUTE}="${escapeAttribute(sessionId)}"]`;
  const highlightTextSelector = `${selector}[${STYLE_ATTRIBUTE}="${TRANSLATION_STYLES.HIGHLIGHT}"] > [${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`;
  const miniHighlightTextSelector = `${selector}[${STYLE_ATTRIBUTE}="${TRANSLATION_STYLES.MINI_HIGHLIGHT}"] > [${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`;
  const replacementHighlightSelector = `${replacementTextSelector}[${STYLE_ATTRIBUTE}="${TRANSLATION_STYLES.HIGHLIGHT}"]`;
  const replacementMiniHighlightSelector = `${replacementTextSelector}[${STYLE_ATTRIBUTE}="${TRANSLATION_STYLES.MINI_HIGHLIGHT}"]`;
  const weight = presentation.bold ? '700' : '400';
  const fontStyle = presentation.italic ? 'italic' : 'normal';

  return `
    ${selector} {
      --translight-style-color: ${presentation.styleColor};
      --translight-text-color: ${presentation.textColor};
      --translight-font-weight: ${weight};
      --translight-font-style: ${fontStyle};
      overflow-anchor: none !important;
      box-sizing: border-box !important;
      display: block !important;
      position: static !important;
      inset: auto !important;
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      min-height: 0 !important;
      max-height: none !important;
      margin: 0.45em 0 1em !important;
      padding: 0 !important;
      border: 0 !important;
      outline: 0 !important;
      background: transparent !important;
      color: var(--translight-text-color) !important;
      font-family: inherit !important;
      font-size: 0.95em !important;
      font-weight: var(--translight-font-weight) !important;
      font-style: var(--translight-font-style) !important;
      font-synthesis: style !important;
      flex: 0 0 auto !important;
      line-height: inherit !important;
      letter-spacing: normal !important;
      text-align: inherit !important;
      text-decoration: none !important;
      text-transform: none !important;
      white-space: pre-wrap !important;
      word-break: normal !important;
      overflow-wrap: anywhere !important;
      overflow: visible !important;
      text-overflow: clip !important;
      float: none !important;
      clear: none !important;
      vertical-align: baseline !important;
      visibility: visible !important;
    }

    ${translationTextSelector},
    ${replacementTextSelector} {
      box-sizing: border-box !important;
      display: inline !important;
      position: static !important;
      inset: auto !important;
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      height: auto !important;
      min-height: 0 !important;
      max-height: none !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      outline: 0 !important;
      background: transparent !important;
      font-family: inherit !important;
      font-size: inherit !important;
      font-weight: inherit !important;
      font-style: inherit !important;
      font-synthesis: inherit !important;
      line-height: inherit !important;
      letter-spacing: inherit !important;
      text-align: inherit !important;
      text-decoration: inherit !important;
      text-transform: inherit !important;
      white-space: inherit !important;
      word-break: normal !important;
      overflow-wrap: inherit !important;
      overflow: visible !important;
      text-overflow: clip !important;
      float: none !important;
      clear: none !important;
      vertical-align: baseline !important;
    }

    ${replacementTextSelector} {
      --translight-style-color: ${presentation.styleColor};
      --translight-text-color: ${presentation.textColor};
      --translight-font-weight: ${weight};
      --translight-font-style: ${fontStyle};
      overflow-anchor: none !important;
      box-sizing: border-box !important;
      border: 0 !important;
      outline: 0 !important;
      background: transparent !important;
      color: var(--translight-text-color) !important;
      font-family: inherit !important;
      font-size: inherit !important;
      font-weight: var(--translight-font-weight) !important;
      font-style: var(--translight-font-style) !important;
      font-synthesis: style !important;
      line-height: inherit !important;
    }
    ${styledTranslationTextSelector},
    ${replacementTextSelector} {
      color: var(--translight-text-color) !important;
      font-weight: var(--translight-font-weight) !important;
      font-style: var(--translight-font-style) !important;
      font-synthesis: style !important;
    }
    ${selector}[${ROLE_ATTRIBUTE}="${ROLE_ORIGINAL}"] {
      color: inherit !important;
      font-family: inherit !important;
      font-size: inherit !important;
      font-weight: inherit !important;
      font-style: inherit !important;
      font-synthesis: inherit !important;
      line-height: inherit !important;
      margin: 0.45em 0 1em !important;
    }

    ${tableCellSelector} {
      width: 100% !important;
      max-width: 100% !important;
      margin: 0.25em 0 0 !important;
    }

    ${tableLinkGroupSelector} {
      display: block !important;
      position: static !important;
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      margin: 0.25em 0 0 !important;
      padding: 0 !important;
      border: 0 !important;
      outline: 0 !important;
      background: transparent !important;
      color: inherit !important;
      font: inherit !important;
      line-height: inherit !important;
      text-align: inherit !important;
      white-space: normal !important;
      vertical-align: baseline !important;
    }
    ${tableLinkTranslationSelector} {
      display: inline !important;
      width: auto !important;
      min-width: 0 !important;
      max-width: none !important;
      margin: 0 !important;
      padding: 0 !important;
      vertical-align: baseline !important;
    }
    ${tableLinkTranslationSelector}:not(:first-of-type) {
      margin-left: ${TABLE_LINK_ITEM_GAP} !important;
    }

    ${psnProfilesOverviewTranslationSelector} {
      display: block !important;
      margin: 0.2em 0 0 !important;
      font-size: inherit !important;
      white-space: normal !important;
    }

    ${steamGuideTocOptionSelector} {
      height: auto !important;
    }

    ${styleSelector(TRANSLATION_STYLES.LEFT_BORDER)} {
      border-left: 3px solid var(--translight-style-color) !important;
      padding-left: 0.7em !important;
    }
    ${styleSelector(TRANSLATION_STYLES.DOTTED_BORDER)} {
      border: 1px dotted var(--translight-style-color) !important;
      padding: 0.35em 0.6em !important;
    }
    ${styleSelector(TRANSLATION_STYLES.SOLID_BORDER)} {
      border: 1px solid var(--translight-style-color) !important;
      padding: 0.35em 0.6em !important;
    }
    ${textStyleSelector(TRANSLATION_STYLES.DOTTED_UNDERLINE)} {
      text-decoration: underline dotted var(--translight-style-color) !important;
      text-decoration-thickness: 2px !important;
      text-underline-offset: 0.2em !important;
    }
    ${textStyleSelector(TRANSLATION_STYLES.SOLID_UNDERLINE)} {
      text-decoration: underline solid var(--translight-style-color) !important;
      text-decoration-thickness: 2px !important;
      text-underline-offset: 0.2em !important;
    }
    ${styleSelector(TRANSLATION_STYLES.SEPARATOR)} {
      border-top: 1px solid var(--translight-style-color) !important;
      padding-top: 0.55em !important;
    }
    ${styleSelector(TRANSLATION_STYLES.BACKGROUND)} {
      background: var(--translight-style-color) !important;
      padding: 0.3em 0.5em !important;
    }
    ${highlightTextSelector},
    ${miniHighlightTextSelector},
    ${replacementHighlightSelector},
    ${replacementMiniHighlightSelector} {
      -webkit-box-decoration-break: clone !important;
      box-decoration-break: clone !important;
      line-height: 1.5 !important;
    }
    ${highlightTextSelector},
    ${replacementHighlightSelector} {
      background: var(--translight-style-color) !important;
      border-radius: 0.12em !important;
      padding: 0 0.12em !important;
    }
    ${miniHighlightTextSelector},
    ${replacementMiniHighlightSelector} {
      background: linear-gradient(to bottom, transparent 50%, var(--translight-style-color) 50%) !important;
      border-radius: 0.1em !important;
      padding: 0 0.06em !important;
    }
    ${hiddenSelector} {
      display: none !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="inside"] {
      display: block !important;
      visibility: hidden !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="inside"] > ${TRANSLATION_TAG} {
      visibility: visible !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="mixed"] {
      display: block !important;
      visibility: hidden !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="${GRID_LAYOUT_ANCHORED_HIDDEN_PLACEMENT}"] {
      visibility: hidden !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="${GRID_LAYOUT_ANCHORED_HIDDEN_PLACEMENT}"] > ${TRANSLATION_TAG} {
      visibility: visible !important;
    }
    ${hiddenSelector}[${HIDDEN_PLACEMENT_ATTRIBUTE}="${GRID_LAYOUT_EXTERNAL_HIDDEN_PLACEMENT}"] {
      visibility: hidden !important;
    }
  `;
}

function desiredGridLayoutPlacementKind(element) {
  if (!isGridLayoutSource(element)) return null;
  return shouldAnchorGridLayoutSource(element)
    ? GRID_LAYOUT_ANCHORED_PLACEMENT
    : GRID_LAYOUT_EXTERNAL_PLACEMENT;
}

function gridLayoutPlacementMatches(record, kind) {
  const placement = record?.placement;
  const element = record?.element;
  if (!placement || placement.kind !== kind || !element) return false;
  if (kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    return placement.anchor === element && placement.reservationParent === element.parentElement;
  }
  return placement.gridParent === element.parentElement && placement.anchor?.parentNode;
}

export class TranslationRenderer {
  constructor({document = globalThis.document, sessionId, settings = DEFAULT_SETTINGS}) {
    if (!document) throw new Error('TranslationRenderer requires a document.');
    this.document = document;
    this.sessionId = sessionId;
    this.records = new Map();
    this.segments = new Map();
    this.segmentGroups = new WeakMap();
    this.splitByNode = new WeakMap();
    this.recordsByElement = new WeakMap();
    this.replacementWrites = null;
    this.tableLinkedGroups = new WeakMap();
    const ResizeObserverClass = document.defaultView?.ResizeObserver ?? globalThis.ResizeObserver;
    this.layoutRecordsByTarget = new Map();
    this.layoutTargetWidths = new Map();
    this.layoutSyncHandle = null;
    this.layoutSyncUsesAnimationFrame = false;
    this.pendingGridExternalGroups = new Set();
    this.gridExternalSyncScheduled = false;
    this.layoutObserver = typeof ResizeObserverClass === 'function'
      ? new ResizeObserverClass((entries) => this.handleLayoutResize(entries))
      : null;
    this.presentation = normalizePresentation(settings);
    this.style = document.createElement('style');
    this.style.setAttribute(GENERATED_ATTRIBUTE, GENERATED_VALUE);
    this.style.setAttribute(SESSION_ATTRIBUTE, sessionId);
    this.style.setAttribute(STYLE_ATTRIBUTE, GENERATED_VALUE);
    (document.head ?? document.documentElement ?? document.body).appendChild(this.style);
    this.updateStyleSheet();
  }

  getTableLinkedGroup(tableLinked) {
    const sourceGroup = tableLinked?.group;
    const cell = sourceGroup?.cell;
    if (!cell || !TABLE_CELL_TAGS.has(cell.tagName?.toLowerCase())) return null;

    let group = this.tableLinkedGroups.get(cell);
    if (!group) {
      const element = this.document.createElement('span');
      element.setAttribute('translate', 'no');
      element.setAttribute(GENERATED_ATTRIBUTE, GENERATED_VALUE);
      element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
      element.setAttribute(TABLE_LINK_GROUP_ATTRIBUTE, GENERATED_VALUE);
      const markers = new Map();
      for (let index = 0; index < (sourceGroup.items ?? []).length; index += 1) {
        const marker = this.document.createComment('translight-table-link-item');
        markers.set(index, marker);
        element.appendChild(marker);
      }
      group = {
        cell,
        items: sourceGroup.items ?? [],
        element,
        markers,
        records: new Map()
      };
      this.tableLinkedGroups.set(cell, group);
    } else if (sourceGroup.items?.length) {
      group.items = sourceGroup.items;
      group.markers ??= new Map();
      for (let index = group.markers.size; index < sourceGroup.items.length; index += 1) {
        const marker = this.document.createComment('translight-table-link-item');
        group.markers.set(index, marker);
        group.element.appendChild(marker);
      }
    }
    return group;
  }

  updateStyleSheet() {
    this.style.textContent = styleText(this.sessionId, this.presentation);
  }

  updatePresentation(settings = {}) {
    this.presentation = normalizePresentation({...this.presentation, ...settings});
    this.updateStyleSheet();
    for (const record of this.records.values()) this.applyRecordPresentation(record);
  }

  reconcileSourcePosition(element) {
    const record = this.recordsByElement.get(element);
    if (!record) return;
    record.pendingHash = null;
    if (hasMovedSource(record)) {
      // Leave detached labels to the bounded recovery path or a mode switch.
      if (record.translation.isConnected) {
        this.relocateRecord(record);
      } else {
        this.unobserveSourceLayout(record);
        record.placementParent = null;
      }
      return;
    }
    // In-place reordering can separate siblings without disconnecting either
    // one. Grouped placements have their own anchors and ordering rules.
    if (!record.translation.isConnected ||
        !(isSiblingPlacement(record.placement) || record.placement === 'inside')) return;
    if (record.fallbackMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL) {
      this.placeTranslationBeforeSource(record);
    } else {
      restorePlacement(record);
    }
  }

  relocateRecord(record) {
    this.resetPlacement(record);
    this.observeSourceLayout(record);
    neutralizeHostTransforms(record.translation, record.element);
    syncSourceLayout(record);
    syncSourceTypography(record);
    syncPsnProfilesOverview(record);
  }

  reconcileGridLayoutPlacement(record) {
    if (!isGridLayoutPlacement(record?.placement)) return false;
    if (record.placement.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
      consumeGridExternalOrderChanges(gridLayoutExternalSources.get(record.translation)?.group);
      bindGridExternalRecord(record, this);
    }
    const desiredKind = desiredGridLayoutPlacementKind(record.element);
    if (desiredKind && gridLayoutPlacementMatches(record, desiredKind)) return false;
    return this.resetPlacement(record, desiredKind);
  }

  resetPlacement(record, desiredKind) {
    record.placementParent = record.element.parentElement;
    const fallbackMode = record.fallbackMode;
    cleanupGridLayoutPlacement(record);
    record.placement = desiredKind === GRID_LAYOUT_ANCHORED_PLACEMENT
      ? placeGridLayoutTranslation(record.element, record.translation, this)
      : desiredKind === GRID_LAYOUT_EXTERNAL_PLACEMENT
        ? placeGridLayoutExternalTranslation(record.element, record.translation)
        : insertAtSafeLocation(
          this,
          record.element,
          record.translation,
          record.mixedContent,
          record.sourceTextNodes
        );
    if (record.placement.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
      bindGridExternalRecord(record, this);
    }

    const translationOnlyReplacement = record.replaced &&
      this.presentation.translationMode === TRANSLATION_MODES.TRANSLATION_ONLY;
    if (translationOnlyReplacement) detachTranslationForPresentation(record);
    if (fallbackMode) {
      this.applyFallbackPresentation(record, fallbackMode);
    } else if (!translationOnlyReplacement) {
      restorePlacement(record);
    }
    return true;
  }

  handleLayoutResize(entries) {
    const affectedRecords = new Set();
    for (const entry of entries ?? []) {
      const records = this.layoutRecordsByTarget.get(entry?.target);
      if (!records?.size) continue;
      const currentWidth = getResizeObserverInlineSize(entry);
      const previousWidth = this.layoutTargetWidths.get(entry.target);
      this.layoutTargetWidths.set(entry.target, currentWidth);
      if (currentWidth != null && previousWidth != null && currentWidth === previousWidth &&
          ![...records].some((record) => isGridLayoutPlacement(record.placement))) continue;
      for (const record of records) affectedRecords.add(record);
    }
    const reservationParents = new Set();
    const safetyParents = new Set();
    for (const record of affectedRecords) {
      const parent = record.element?.parentElement;
      if (isGridLayoutSource(record.element) && parent) safetyParents.add(parent);
    }
    for (const parent of safetyParents) invalidateGridLayoutSafety(parent);
    for (const record of affectedRecords) {
      if (this.records.get(record.sourceId) !== record) continue;
      this.reconcileGridLayoutPlacement(record);
      this.observeSourceLayout(record);
      syncSourceLayout(record, {deferGridReservation: true, reservationParents});
    }
    flushGridLayoutReservations(reservationParents);
  }

  observeLayoutTarget(element, record) {
    if (!this.layoutObserver || !element || !record) return;
    let records = this.layoutRecordsByTarget.get(element);
    if (!records) {
      records = new Set();
      this.layoutRecordsByTarget.set(element, records);
      this.layoutObserver.observe(element);
    }
    records.add(record);
  }

  unobserveLayoutTarget(element, record) {
    if (!this.layoutObserver || !element || !record) return;
    const records = this.layoutRecordsByTarget.get(element);
    if (!records) return;
    records.delete(record);
    if (!records.size) {
      this.layoutObserver.unobserve(element);
      this.layoutRecordsByTarget.delete(element);
      this.layoutTargetWidths.delete(element);
    }
  }

  observeSourceLayout(record) {
    if (!this.layoutObserver || !record?.element) return;
    const nextTargets = isGridLayoutPlacement(record.placement)
      ? [...new Set([record.element, record.placement.reservationParent,
        record.placement.gridParent, record.placement.anchor].filter(Boolean))]
      : isSiblingPlacement(record.placement) && !LAYOUT_DISPLAYS.has(getDisplay(record.element))
        ? [record.element, record.element.parentElement].filter(Boolean)
        : [];
    const previousTargets = record.layoutTargets ?? [];
    for (const target of previousTargets) {
      if (!nextTargets.includes(target)) this.unobserveLayoutTarget(target, record);
    }
    for (const target of nextTargets) {
      if (!previousTargets.includes(target)) this.observeLayoutTarget(target, record);
    }
    record.layoutTargets = nextTargets;
  }

  unobserveSourceLayout(record) {
    for (const target of record?.layoutTargets ?? []) this.unobserveLayoutTarget(target, record);
    if (record) record.layoutTargets = [];
  }

  syncLayouts() {
    const reservationParents = new Set();
    const safetyParents = new Set();
    for (const record of this.records.values()) {
      const parent = record.element?.parentElement;
      if (isGridLayoutSource(record.element) && parent) safetyParents.add(parent);
    }
    for (const parent of safetyParents) invalidateGridLayoutSafety(parent);
    for (const record of this.records.values()) {
      this.reconcileGridLayoutPlacement(record);
      this.observeSourceLayout(record);
      syncSourceLayout(record, {deferGridReservation: true, reservationParents});
    }
    flushGridLayoutReservations(reservationParents);
  }

  scheduleGridExternalGroupSync(group) {
    if (!group?.owners?.has(this) || !this.records.size) return;
    this.pendingGridExternalGroups.add(group);
    if (this.gridExternalSyncScheduled) return;
    this.gridExternalSyncScheduled = true;
    const sync = () => {
      this.gridExternalSyncScheduled = false;
      const groups = [...this.pendingGridExternalGroups];
      this.pendingGridExternalGroups.clear();
      if (!this.records.size) return;
      for (const pendingGroup of groups) {
        if (!pendingGroup?.owners?.has(this)) continue;
        consumeGridExternalOrderChanges(pendingGroup);
      }
    };
    const view = this.document.defaultView ?? globalThis.window;
    const queue = view?.queueMicrotask ?? globalThis.queueMicrotask;
    if (typeof queue === 'function') queue(sync);
    else Promise.resolve().then(sync);
  }

  cancelScheduledGridExternalGroupSync() {
    this.pendingGridExternalGroups.clear();
  }

  scheduleLayoutSync() {
    if (this.layoutSyncHandle != null) return;
    const view = this.document.defaultView ?? globalThis.window;
    const sync = () => {
      this.layoutSyncHandle = null;
      this.layoutSyncUsesAnimationFrame = false;
      this.syncLayouts();
    };
    if (typeof view?.requestAnimationFrame === 'function') {
      this.layoutSyncUsesAnimationFrame = true;
      this.layoutSyncHandle = view.requestAnimationFrame(sync);
      return;
    }
    this.layoutSyncHandle = setTimeout(sync, 0);
  }

  cancelScheduledLayoutSync() {
    if (this.layoutSyncHandle == null) return;
    const view = this.document.defaultView ?? globalThis.window;
    if (this.layoutSyncUsesAnimationFrame && typeof view?.cancelAnimationFrame === 'function') {
      view.cancelAnimationFrame(this.layoutSyncHandle);
    } else {
      clearTimeout(this.layoutSyncHandle);
    }
    this.layoutSyncHandle = null;
    this.layoutSyncUsesAnimationFrame = false;
  }

  snapshotSourceText(record, sourceText) {
    const {nodes, text} = collectSourceText(record.element, record.mixedContent);
    record.sourceTextNodes = nodes;
    record.originalTextNodeValues = snapshotTextNodes(nodes);
    record.originalText = normalizeSourceText(sourceText ?? text);
  }

  isSourceHashCurrent({element, sourceHash, mixedContent = false} = {}) {
    if (!element?.isConnected) return false;
    if (!sourceHash) return true;
    const {text} = collectSourceText(element, Boolean(mixedContent));
    const sourceText = normalizeSourceText(text);
    return hashSourceText(sourceText) === sourceHash;
  }

  // A short translation can leave the original in place, hidden by our
  // stylesheet. Read the site's cascade synchronously, before the next paint.
  withSiteVisibility(root, read, includeDescendants = false) {
    if (this.presentation.translationMode !== TRANSLATION_MODES.TRANSLATION_ONLY ||
        !this.records.size) return read();
    const hidden = [];
    const reveal = (element) => {
      const record = this.recordsByElement.get(element);
      if (record?.fallbackMode !== TRANSLATION_MODES.TRANSLATION_ONLY ||
          element.getAttribute(HIDDEN_ATTRIBUTE) !== GENERATED_VALUE ||
          element.getAttribute(SESSION_ATTRIBUTE) !== this.sessionId) return;
      const display = record.placement?.fallbackDisplay;
      const owned = display && matchesGridStyle(element.style, 'display', display);
      hidden.push({record, display: owned ? display : null});
      element.removeAttribute(HIDDEN_ATTRIBUTE);
      if (owned) {
        restoreGridStyle(element.style, 'display', display);
        this.rememberGridWrite(element, 'display');
      }
    };
    try {
      reveal(root);
      if (includeDescendants) {
        for (const element of root.querySelectorAll(`[${HIDDEN_ATTRIBUTE}="true"]`)) reveal(element);
      }
      return read();
    } finally {
      for (const {record, display} of hidden) {
        const {element} = record;
        if (this.recordsByElement.get(element) !== record) continue;
        // Collection can move a live label off the grid that owned this override.
        if (display && record.placement?.fallbackDisplay === display) {
          element.style.setProperty('display', display.appliedValue, 'important');
          this.rememberGridWrite(element, 'display');
        }
        element.setAttribute(HIDDEN_ATTRIBUTE, GENERATED_VALUE);
      }
    }
  }

  canApplyResult(block, targetLanguage) {
    return this.withSiteVisibility(block.element, () =>
      isEligibleSource(block.element, block.text, targetLanguage, block.mixedContent) &&
      this.isSourceHashCurrent(block)
    );
  }

  rememberGridWrite(element, property) {
    this.gridWrites ??= new WeakMap();
    const writes = this.gridWrites.get(element) ?? {};
    writes[property] = element.style[property];
    this.gridWrites.set(element, writes);
  }

  takeGridWrites() {
    const writes = this.gridWrites;
    this.gridWrites = null;
    return writes;
  }

  setSourceTextNode(node, value) {
    this.replacementWrites ??= new WeakMap();
    this.replacementWrites.set(node, {...this.replacementWrites.get(node), value});
    node.nodeValue = value;
  }

  moveReplacementNode(node, parent, before = null) {
    this.replacementWrites ??= new WeakMap();
    // Splitting, wrapping and highlighting may move the same Text several
    // times before the observer runs. Consume each edge exactly once.
    const writes = this.replacementWrites.get(node) ?? {};
    if (node.parentNode) (writes.from ??= []).push(node.parentNode);
    if (parent) (writes.to ??= []).push(parent);
    this.replacementWrites.set(node, writes);
    if (parent) parent.insertBefore(node, before);
    else node.remove();
  }

  // Match individual writes only for the next observer delivery. A site can
  // overwrite the very same text node before that delivery.
  takeReplacementWrites() {
    const writes = this.replacementWrites;
    this.replacementWrites = null;
    if (!writes) return null;
    return ({type, target, addedNodes, removedNodes}) => {
      if (type === 'characterData') {
        const value = writes.get(target)?.value;
        return value !== undefined && value === target.nodeValue;
      }
      if (type !== 'childList' || addedNodes.length + removedNodes.length !== 1) return false;
      const parents = addedNodes.length
        ? writes.get(addedNodes[0])?.to
        : writes.get(removedNodes[0])?.from;
      if (parents?.[0] !== target) return false;
      parents.shift();
      return true;
    };
  }

  unwrapReplacementText(record) {
    const wrappers = record.replacementWrappers?.length
      ? record.replacementWrappers
      : record.replacementWrapper
        ? [record.replacementWrapper]
        : [];
    for (const wrapper of wrappers) {
      if (!wrapper?.parentNode) continue;
      const parent = wrapper.parentNode;
      while (wrapper.firstChild) this.moveReplacementNode(wrapper.firstChild, parent, wrapper);
      this.moveReplacementNode(wrapper, null);
    }
    record.replacementWrappers = [];
    record.replacementWrapper = null;
  }

  wrapReplacementText(record, node) {
    if (!node?.parentNode) return null;
    const wrapper = this.document.createElement('span');
    wrapper.setAttribute('translate', 'no');
    wrapper.setAttribute(REPLACEMENT_TEXT_ATTRIBUTE, GENERATED_VALUE);
    wrapper.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
    this.moveReplacementNode(wrapper, node.parentNode, node);
    this.moveReplacementNode(node, wrapper);
    record.replacementWrappers ??= [];
    record.replacementWrappers.push(wrapper);
    record.replacementWrapper ??= wrapper;
    return wrapper;
  }

  // Cut a Text only on the first accepted result that uses it. Retaining
  // the first piece in the site's own node preserves references and lets
  // edits to that node participate in the normal replacement safeguards.
  acquirePart({node, split, index}, cuts) {
    if (!split) {
      // Recollection can adopt a piece that was edited between results.
      const existing = this.splitByNode.get(node);
      if (existing && !cuts.has(existing)) {
        cuts.add(existing);
        existing.users++;
      }
      return node;
    }
    cuts.add(split);
    if (!split.nodes) {
      const before = node.nextSibling;
      split.users = 0;
      split.nodes = split.parts.map(({text}, i) => i ? this.document.createTextNode(text) : node);
      for (const part of split.nodes) this.splitByNode.set(part, split);
      this.setSourceTextNode(node, split.parts[0].text);
      for (let i = 1; i < split.nodes.length; i++) {
        this.moveReplacementNode(split.nodes[i], node.parentNode, before);
      }
    }
    split.users++;
    return split.nodes[index];
  }

  removeInvalidSegmentGroup(parent) {
    const group = this.segmentGroups.get(parent);
    if (!group) return;
    for (const wrapper of group) {
      if (wrapper.parentNode === parent && !hasCurrentSegmentBreaks(wrapper, this.segments.get(wrapper).segment)) {
        this.removeSegments(group);
        return;
      }
    }
  }

  removeSegments(wrappers = this.segments.keys()) {
    for (const wrapper of wrappers) {
      if (!this.remove(wrapper)) this.releaseSegment(wrapper);
    }
  }

  releaseSegment(wrapper) {
    const entry = this.segments.get(wrapper);
    if (!entry) return;
    const {cuts, group} = entry;
    group.delete(wrapper);
    this.segments.delete(wrapper);
    const parent = wrapper.parentNode;
    if (parent) {
      while (wrapper.firstChild) this.moveReplacementNode(wrapper.firstChild, parent, wrapper);
      this.moveReplacementNode(wrapper, null);
    }

    for (const split of cuts) {
      if (--split.users) continue;
      const {nodes, node} = split;
      for (const part of nodes) this.splitByNode.delete(part);
      split.nodes = null;
      // A site can insert, remove or move a piece. Never normalize unrelated
      // siblings or reconstruct an old snapshot over the site's current text.
      if (!node.parentNode || !nodes.every((part, i) => !i || nodes[i - 1].nextSibling === part)) continue;
      this.setSourceTextNode(node, nodes.map((part) => part.nodeValue).join(''));
      for (let i = 1; i < nodes.length; i++) this.moveReplacementNode(nodes[i], null);
    }
  }

  insertSegment(block) {
    const {element, segment, sourceId, targetLanguage} = block;
    if (this.records.has(sourceId) || !isCurrentSegment(block, targetLanguage)) return null;

    const wrapper = this.document.createElement('span');
    const cuts = new Set();
    const group = this.segmentGroups.get(element) ?? new Set();
    this.segmentGroups.set(element, group);
    group.add(wrapper);
    this.segments.set(wrapper, {cuts, group, segment});
    let translation;
    try {
      wrapper.setAttribute(SEGMENT_ATTRIBUTE, GENERATED_VALUE);
      wrapper.setAttribute(SEGMENT_ID_ATTRIBUTE, sourceId);
      // PSNProfiles constrains every TOC span to a 14px trophy icon box.
      if (element.closest('.tableofcontents li')) {
        wrapper.style.setProperty('display', 'contents', 'important');
      }
      const nodes = segment.items.map((item) => this.acquirePart(item, cuts));
      this.moveReplacementNode(wrapper, element, nodes[0]);
      for (const node of nodes) this.moveReplacementNode(node, wrapper);
      const source = {...block, element: wrapper, segment: null};
      // Site CSS may hide the new span or change which descendants are visible.
      if (this.canApplyResult(source, targetLanguage)) translation = this.insertSource(source);
      return translation ?? null;
    } finally {
      if (!translation && !this.remove(wrapper)) this.releaseSegment(wrapper);
    }
  }

  isCurrentPresentation(element, targetLanguage) {
    const record = this.recordsByElement.get(element);
    if (!record?.replaced) return false;
    if (targetLanguage && !isEligibleSource(element, record.originalText, targetLanguage, record.mixedContent)) {
      return false;
    }
    const currentNodes = collectSourceTextNodes(record.element, record.mixedContent, {
      replacementWrappers: new Set(record.replacementWrappers)
    });
    const values = record.presentedTextNodeValues;
    return currentNodes.length === values.length &&
      currentNodes.every((node, index) =>
        node === record.sourceTextNodes[index] && node.nodeValue === values[index]
      );
  }

  restoreSourceText(record, {onlyIfChanged = false} = {}) {
    if (!record.replaced || (onlyIfChanged && this.isCurrentPresentation(record.element))) return false;
    // The site can reorder, replace or detach nodes before the observer runs.
    // Restore only our writes, without inserting any old nodes into the DOM.
    record.sourceTextNodes.forEach((node, index) => {
      const original = record.originalTextNodeValues[index];
      const applied = record.presentedTextNodeValues[index];
      if (original !== applied && node.nodeValue === applied) this.setSourceTextNode(node, original);
    });
    this.unwrapReplacementText(record);
    record.replaced = false;
    record.presentedText = null;
    record.presentedTextNodeValues = null;
    return true;
  }

  replaceSourceText(record, {styled = false} = {}) {
    this.restoreSourceText(record);
    this.snapshotSourceText(record);
    const nodes = record.sourceTextNodes;
    const {fallback, values: presentedValues, replacementNodeIndices} = replacementValuesForNodes(
      record.originalTextNodeValues,
      record.translatedText
    );
    if (fallback) {
      record.replaced = false;
      record.presentedText = null;
      record.presentedTextNodeValues = null;
      record.replacementNodeIndices = [];
      record.replacementNodeIndex = null;
      return false;
    }
    nodes.forEach((node, index) => this.setSourceTextNode(node, presentedValues[index]));
    const shouldWrap = styled && this.presentation.displayStyle !== TRANSLATION_STYLES.NONE;
    if (shouldWrap) {
      for (const index of replacementNodeIndices) this.wrapReplacementText(record, nodes[index]);
    }
    record.replaced = true;
    record.replacementNodeIndices = replacementNodeIndices;
    record.replacementNodeIndex = replacementNodeIndices[0] ?? null;
    record.presentedTextNodeValues = presentedValues;
    record.presentedText = record.presentedTextNodeValues.join('');
    return true;
  }

  clearFallbackPresentation(record) {
    if (!record.fallbackMode) return;
    if (record.fallbackMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL) {
      restorePlacement(record);
    }
    restoreGridLayoutFallbackDisplay(record);
    record.fallbackMode = null;
    this.clearReplacementAttributes(record);
  }

  placeTranslationBeforeSource(record) {
    const {element, translation} = record;
    if (!element?.parentNode || !translation) return;
    markTranslationAttached(record);
    if (record.placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
      if (translation.parentNode !== element) element.appendChild(translation);
      return;
    }
    if (record.placement?.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
      const anchor = record.placement.anchor;
      const inserted = insertGridLayoutExternalTranslation({
        source: element,
        translation,
        gridParent: record.placement.gridParent,
        anchor,
        beforeAnchor: true
      });
      if (inserted) bindGridExternalRecord(record, this);
      return;
    }
    if (isSiblingPlacement(record.placement)) {
      insertBeforeIfNeeded(
        element.parentNode,
        translation,
        record.placement === 'sibling-before' ? element.nextSibling : element
      );
      return;
    }
    if (record.placement === MIXED_CONTENT_AFTER_DIRECT_TEXT_PLACEMENT) {
      const directChild = [...getMixedContentDirectChildren(element, record.sourceTextNodes)][0];
      if (directChild) {
        insertBeforeIfNeeded(element, translation, directChild);
        return;
      }
    }
    if (record.placement?.kind === COLLAPSED_REVIEW_CARD_PLACEMENT) {
      const anchor = record.placement.anchor;
      if (anchor?.parentNode) {
        collapsedReviewTranslationRegions.set(translation, COLLAPSED_REVIEW_TRANSLATION_BEFORE_CARD);
        placeCollapsedReviewTranslationBeforeCard(anchor, element, translation);
      }
      return;
    }
    insertBeforeIfNeeded(element, translation, element.firstChild);
  }

  applyFallbackPresentation(record, mode) {
    const {element} = record;
    this.clearReplacementAttributes(record);
    if (mode === TRANSLATION_MODES.TRANSLATION_ONLY) {
      restorePlacement(record);
      if (isGridLayoutPlacement(record.placement)) {
        preserveGridLayoutFallbackDisplay(record);
      }
      element.setAttribute(HIDDEN_ATTRIBUTE, GENERATED_VALUE);
      const hasExternalPlacement = isSiblingPlacement(record.placement) ||
        record.placement?.kind === COLLAPSED_REVIEW_CARD_PLACEMENT ||
        isGridLayoutPlacement(record.placement);
      if (!hasExternalPlacement) {
        element.setAttribute(
          HIDDEN_PLACEMENT_ATTRIBUTE,
          record.mixedContent ? 'mixed' : 'inside'
        );
      } else if (isGridLayoutPlacement(record.placement)) {
        const hiddenPlacement = record.placement.kind === GRID_LAYOUT_ANCHORED_PLACEMENT
          ? GRID_LAYOUT_ANCHORED_HIDDEN_PLACEMENT
          : GRID_LAYOUT_EXTERNAL_HIDDEN_PLACEMENT;
        element.setAttribute(HIDDEN_PLACEMENT_ATTRIBUTE, hiddenPlacement);
      }
    } else if (mode === TRANSLATION_MODES.TRANSLATION_ORIGINAL) {
      this.placeTranslationBeforeSource(record);
    } else {
      placeTranslationAfterSource(record);
    }
    record.fallbackMode = mode;
  }

  restoreChangedSources(records = null) {
    const candidates = records ?? this.records.values();
    for (const record of candidates) {
      if (records && this.records.get(record?.sourceId) !== record) continue;
      if (!this.restoreSourceText(record, {onlyIfChanged: true})) continue;
      this.snapshotSourceText(record);
      detachTranslationForPresentation(record);
      this.clearReplacementAttributes(record);
    }
  }

  pruneMissingTranslations() {
    const missing = [];
    for (const record of this.records.values()) {
      // Translation-only replacement intentionally removes the generated
      // translation node, so the replaced source text is the live result in
      // that mode. Every other presentation needs its generated node to stay
      // connected; hosts such as SPA renderers may remove it while reusing
      // the source element for a new route.
      const hasLivePresentation = record.replaced || this.getConnectedTranslation(record);
      if (record.element?.isConnected !== false && !hasLivePresentation) {
        missing.push(record.element);
      }
    }
    for (const element of missing) this.remove(element);
    return missing;
  }

  refreshOriginalSnapshot(record, sourceText) {
    const wasReplaced = this.restoreSourceText(record);
    this.snapshotSourceText(record, wasReplaced ? undefined : sourceText);
    record.recoveryAttempts = 0;
  }

  applyReplacementAttributes(record, {styled = false} = {}) {
    const {element} = record;
    element.setAttribute(REPLACED_ATTRIBUTE, GENERATED_VALUE);
    element.setAttribute(
      PRESENTATION_HASH_ATTRIBUTE,
      hashSourceText(normalizeSourceText(record.presentedText ?? record.translatedText))
    );
    const replacementWrappers = record.replacementWrappers?.length
      ? record.replacementWrappers
      : record.replacementWrapper
        ? [record.replacementWrapper]
        : [];
    if (styled) {
      element.setAttribute(STYLED_REPLACEMENT_ATTRIBUTE, GENERATED_VALUE);
      restoreAttribute(element, STYLE_ATTRIBUTE, record.originalAttributes?.[STYLE_ATTRIBUTE]);
      replacementWrappers.forEach((wrapper) => wrapper.setAttribute(STYLE_ATTRIBUTE, this.presentation.displayStyle));
    } else {
      restoreAttribute(element, STYLED_REPLACEMENT_ATTRIBUTE, record.originalAttributes?.[STYLED_REPLACEMENT_ATTRIBUTE]);
      restoreAttribute(element, STYLE_ATTRIBUTE, record.originalAttributes?.[STYLE_ATTRIBUTE]);
      replacementWrappers.forEach((wrapper) => wrapper.removeAttribute(STYLE_ATTRIBUTE));
    }
    element.removeAttribute(HIDDEN_ATTRIBUTE);
    element.removeAttribute(HIDDEN_PLACEMENT_ATTRIBUTE);
  }

  clearReplacementAttributes(record) {
    const {element} = record;
    element.removeAttribute(REPLACED_ATTRIBUTE);
    element.removeAttribute(PRESENTATION_HASH_ATTRIBUTE);
    restoreAttribute(element, STYLED_REPLACEMENT_ATTRIBUTE, record.originalAttributes?.[STYLED_REPLACEMENT_ATTRIBUTE]);
    restoreAttribute(element, STYLE_ATTRIBUTE, record.originalAttributes?.[STYLE_ATTRIBUTE]);
    restoreAttribute(element, HIDDEN_ATTRIBUTE, record.originalAttributes?.[HIDDEN_ATTRIBUTE]);
    restoreAttribute(element, HIDDEN_PLACEMENT_ATTRIBUTE, record.originalAttributes?.[HIDDEN_PLACEMENT_ATTRIBUTE]);
  }

  applyRecordPresentation(record) {
    const {element, translation} = record;
    if (!element || !translation) return;
    const mode = this.presentation.translationMode;
    neutralizeHostTransforms(translation, element);
    if (hasMovedSource(record)) {
      this.resetPlacement(record);
    } else {
      this.reconcileGridLayoutPlacement(record);
    }
    this.observeSourceLayout(record);
    syncSourceLayout(record);
    syncSourceTypography(record);
    syncPsnProfilesOverview(record);
    this.clearFallbackPresentation(record);
    translation.setAttribute(MODE_ATTRIBUTE, mode);
    if (mode === TRANSLATION_MODES.ORIGINAL_TRANSLATION) {
      if (this.restoreSourceText(record)) this.snapshotSourceText(record);
      translation.setAttribute(ROLE_ATTRIBUTE, ROLE_TRANSLATION);
      translation.setAttribute(STYLE_ATTRIBUTE, this.presentation.displayStyle);
      setTranslationText(translation, record.translatedText);
      placeTranslationAfterSource(record);
      this.clearReplacementAttributes(record);
      syncGridLayoutReservation(record);
      return;
    }

    const styledReplacement = mode === TRANSLATION_MODES.TRANSLATION_ORIGINAL;
    const replacementApplied = this.replaceSourceText(record, {styled: styledReplacement});
    if (!replacementApplied) {
      translation.setAttribute(ROLE_ATTRIBUTE, ROLE_TRANSLATION);
      if (mode === TRANSLATION_MODES.TRANSLATION_ONLY) translation.removeAttribute(STYLE_ATTRIBUTE);
      else translation.setAttribute(STYLE_ATTRIBUTE, this.presentation.displayStyle);
      setTranslationText(translation, record.translatedText);
      this.applyFallbackPresentation(record, mode);
      syncGridLayoutReservation(record);
      return;
    }
    if (mode === TRANSLATION_MODES.TRANSLATION_ORIGINAL) {
      translation.setAttribute(ROLE_ATTRIBUTE, ROLE_ORIGINAL);
      translation.removeAttribute(STYLE_ATTRIBUTE);
      setTranslationText(translation, record.originalText);
      placeTranslationAfterSource(record);
    } else {
      translation.setAttribute(ROLE_ATTRIBUTE, ROLE_TRANSLATION);
      translation.removeAttribute(STYLE_ATTRIBUTE);
      setTranslationText(translation, record.translatedText);
      detachTranslationForPresentation(record);
    }
    this.applyReplacementAttributes(record, {styled: styledReplacement});
    syncGridLayoutReservation(record);
  }

  hasRecord(element) {
    return Boolean(element && this.recordsByElement.has(element));
  }

  getRecordForElement(element) {
    return element ? this.recordsByElement.get(element) ?? null : null;
  }

  getRecordForTranslation(element) {
    if (!element?.matches?.(TRANSLATION_TAG)) return null;
    const sourceId = element.getAttribute(SOURCE_ATTRIBUTE);
    const record = sourceId ? this.records.get(sourceId) : null;
    return record?.translation === element ? record : null;
  }

  resetRecoveryAttempts() {
    for (const record of this.records.values()) record.recoveryAttempts = 0;
  }

  getConnectedTranslation(record) {
    if (record?.translation?.isConnected) return record.translation;
    const isMatchingTranslation = (candidate) => candidate?.isConnected &&
      candidate.matches?.(TRANSLATION_TAG) &&
      candidate.getAttribute?.(SOURCE_ATTRIBUTE) === record?.sourceId &&
      candidate.getAttribute?.(SESSION_ATTRIBUTE) === this.sessionId;
    const descendant = Array.from(record?.element?.querySelectorAll?.(TRANSLATION_TAG) ?? [])
      .find(isMatchingTranslation);
    if (descendant) return descendant;
    const sourceSibling = Array.from(record?.element?.parentElement?.children ?? []).find(isMatchingTranslation);
    if (sourceSibling) return sourceSibling;
    const tableLinkedTranslation = Array.from(
      record?.placement?.group?.element?.children ?? []
    ).find(isMatchingTranslation);
    if (tableLinkedTranslation) return tableLinkedTranslation;
    const placedTranslation = record?.placement?.anchor?.querySelector?.(TRANSLATION_TAG);
    if (placedTranslation && isMatchingTranslation(placedTranslation)) return placedTranslation;
    return Array.from(record?.placement?.anchor?.parentElement?.children ?? []).find(isMatchingTranslation) ?? null;
  }

  rebindDisconnectedRecord(record) {
    if (record?.placement?.kind !== STABLE_LIST_SIBLING_PLACEMENT) return null;
    const anchor = record.placement.anchor;
    if (!anchor?.isConnected) return null;
    const candidates = Array.from(anchor.querySelectorAll(`${BLOCK_SELECTOR},${SEGMENT_SELECTOR}`));
    const replacement = candidates.find((candidate) => {
      if (candidate === record.element || this.recordsByElement.has(candidate) ||
          candidate.matches?.(GENERATED_SELECTOR) || !candidate.isConnected) {
        return false;
      }
      if (!isEligibleSource(candidate, record.originalText, DEFAULT_SETTINGS.targetLanguage, record.mixedContent)) return false;
      if (!this.isSourceHashCurrent({
        element: candidate,
        sourceHash: record.sourceHash,
        mixedContent: record.mixedContent
      })) return false;
      return hasNestedBlocks(candidate) === Boolean(record.mixedContent);
    });
    if (!replacement) return null;

    this.releaseSource(record);
    record.element = replacement;
    record.placementParent = replacement.parentElement;
    record.originalAttributes = getOriginalAttributes(replacement);
    this.snapshotSourceText(record);
    replacement.setAttribute(SOURCE_ATTRIBUTE, record.sourceId);
    replacement.setAttribute(TRANSLATED_ATTRIBUTE, GENERATED_VALUE);
    replacement.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
    if (record.sourceHash) replacement.setAttribute(SOURCE_HASH_ATTRIBUTE, record.sourceHash);
    replacement.removeAttribute(PENDING_SOURCE_HASH_ATTRIBUTE);
    this.recordsByElement.set(replacement, record);
    if (this.presentation.translationMode === TRANSLATION_MODES.ORIGINAL_TRANSLATION) {
      this.observeSourceLayout(record);
    } else {
      this.applyRecordPresentation(record);
    }
    return replacement;
  }

  getRecoveryState(record, targetLanguage = 'ko') {
    if (!record || record.replaced) return 'not-recoverable';
    if (!record.element?.isConnected) return 'disconnected';
    // While a replacement is detached for a pending edit, retain the
    // original result in case the site reverts the edit.
    if (record.translationSuppressed && record.pendingHash) {
      return 'not-recoverable';
    }
    const connectedTranslation = this.getConnectedTranslation(record);
    if (connectedTranslation) {
      record.translation = connectedTranslation;
      return 'connected';
    }
    return this.withSiteVisibility(record.element, () => this.checkMissingSource(record, targetLanguage));
  }

  checkMissingSource(record, targetLanguage) {
    const {nodes: sourceTextNodes, text: rawSourceText} = collectSourceText(
      record.element,
      record.mixedContent
    );
    const sourceText = normalizeSourceText(rawSourceText);
    if (!isEligibleSource(record.element, sourceText, targetLanguage, record.mixedContent)) return 'invalid';
    if (record.sourceHash) {
      if (hashSourceText(sourceText) !== record.sourceHash) return 'changed';
    } else if (normalizeSourceText(record.originalText) !== sourceText) {
      return 'changed';
    }
    if (hasNestedBlocks(record.element) !== Boolean(record.mixedContent)) return 'changed';
    record.sourceTextNodes = sourceTextNodes;
    if (!record.translationSuppressed && (record.recoveryAttempts ?? 0) >= MAX_RECOVERY_ATTEMPTS) {
      return 'exhausted';
    }
    return 'ready';
  }

  getMissingTranslations({targetLanguage = 'ko'} = {}) {
    const missing = [];
    for (const record of this.records.values()) {
      const state = this.getRecoveryState(record, targetLanguage);
      if (state === 'ready' || state === 'invalid' || state === 'changed') {
        missing.push(record.element);
      }
    }
    return missing;
  }

  restoreMissingTranslations({elements, targetLanguage = 'ko'} = {}) {
    const restored = [];
    const invalid = [];
    const candidates = elements ?? this.getMissingTranslations({targetLanguage});
    for (const element of candidates) {
      const record = this.recordsByElement.get(element);
      const state = this.getRecoveryState(record, targetLanguage);
      if (state === 'connected') continue;
      if (state === 'ready') {
        if (record.translationSuppressed) {
          this.applyRecordPresentation(record);
        } else {
          record.recoveryAttempts = (record.recoveryAttempts ?? 0) + 1;
          if (hasMovedSource(record)) {
            this.withSiteVisibility(element, () => this.relocateRecord(record));
          } else {
            restorePlacement(record);
          }
        }
        if (record.replaced || record.translation?.isConnected) restored.push(element);
        continue;
      }
      if (state === 'invalid' || state === 'changed') invalid.push(element);
    }
    return {restored, invalid};
  }

  markPendingSource({element, sourceHash}) {
    const record = this.recordsByElement.get(element);
    if (record) record.pendingHash = sourceHash;
  }

  insert(block) {
    return block.segment ? this.insertSegment(block) : this.insertSource(block);
  }

  insertSource({element, sourceId, sourceHash, translatedText, text, mixedContent = false, tableLinked = null}) {
    if (!element?.parentNode || !sourceId) return null;
    const existing = this.recordsByElement.get(element);
    const pendingHash = existing?.pendingHash;
    if (pendingHash && sourceHash !== pendingHash) return null;
    const currentHash = element.getAttribute(SOURCE_HASH_ATTRIBUTE);
    if (existing && currentHash && sourceHash && currentHash !== sourceHash && !pendingHash &&
        !this.isSourceHashCurrent({element, sourceHash, mixedContent})) return null;
    if (existing) {
      const previousSourceId = existing.sourceId;
      const nextTableGroup = tableLinked ? this.getTableLinkedGroup(tableLinked) : null;
      if (existing.sourceId !== sourceId) {
        this.records.delete(existing.sourceId);
        existing.sourceId = sourceId;
        this.records.set(sourceId, existing);
        const currentTableGroup = existing.placement?.group;
        if (currentTableGroup?.records?.get(previousSourceId) === existing) {
          currentTableGroup.records.delete(previousSourceId);
          currentTableGroup.records.set(sourceId, existing);
        }
      }
      element.setAttribute(SOURCE_ATTRIBUTE, sourceId);
      element.setAttribute(TRANSLATED_ATTRIBUTE, GENERATED_VALUE);
      element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
      existing.translation.setAttribute(SOURCE_ATTRIBUTE, sourceId);
      const nextMixedContent = Boolean(mixedContent);
      const sourceChanged = Boolean(sourceHash && sourceHash !== existing.sourceHash) || Boolean(pendingHash);
      const previousTableGroup = existing.placement?.group ?? null;
      const structureChanged = existing.mixedContent !== nextMixedContent ||
        previousTableGroup !== nextTableGroup;
      if (structureChanged) {
        cleanupGridLayoutPlacement(existing);
        existing.translation.parentNode?.removeChild(existing.translation);
        if (previousTableGroup) unregisterTableLinkedRecord(existing);
        existing.mixedContent = nextMixedContent;
        existing.tableLinked = nextTableGroup ? tableLinked : null;
        existing.placementParent = element.parentElement;
        existing.placement = nextTableGroup
          ? {kind: TABLE_LINKED_PLACEMENT, group: nextTableGroup}
          : insertAtSafeLocation(this, element, existing.translation, nextMixedContent);
        if (nextTableGroup) nextTableGroup.records.set(sourceId, existing);
      } else {
        existing.tableLinked = nextTableGroup ? tableLinked : null;
      }
      if (sourceChanged || structureChanged) {
        this.refreshOriginalSnapshot(existing, text);
      }
      existing.translatedText = String(translatedText ?? '');
      if (sourceChanged || structureChanged) {
        existing.sourceHash = hashSourceText(existing.originalText);
      } else {
        existing.sourceHash = sourceHash ?? existing.sourceHash;
      }
      if (existing.sourceHash) element.setAttribute(SOURCE_HASH_ATTRIBUTE, existing.sourceHash);
      existing.pendingHash = null;
      this.applyRecordPresentation(existing);
      return existing.translation;
    }
    if (element.getAttribute(SOURCE_ATTRIBUTE) &&
        element.getAttribute(SESSION_ATTRIBUTE) !== this.sessionId) return null;

    const translation = this.document.createElement(TRANSLATION_TAG);
    translation.setAttribute('translate', 'no');
    translation.setAttribute(GENERATED_ATTRIBUTE, GENERATED_VALUE);
    translation.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
    translation.setAttribute(SOURCE_ATTRIBUTE, sourceId);
    translation.setAttribute(ROLE_ATTRIBUTE, ROLE_TRANSLATION);
    const translationText = this.document.createElement('span');
    translationText.setAttribute(TRANSLATION_TEXT_ATTRIBUTE, GENERATED_VALUE);
    translationText.textContent = String(translatedText ?? '');
    translation.appendChild(translationText);
    const tableLinkedGroup = tableLinked ? this.getTableLinkedGroup(tableLinked) : null;
    const {nodes: sourceTextNodes, text: rawSourceText} = collectSourceText(
      element,
      Boolean(mixedContent)
    );
    const sourceText = text ?? normalizeSourceText(rawSourceText);
    const record = {
      element,
      translation,
      sourceId,
      sourceHash: sourceHash ?? '',
      mixedContent: Boolean(mixedContent),
      tableLinked: tableLinkedGroup ? tableLinked : null,
      placement: null,
      placementParent: element.parentElement,
      originalAttributes: getOriginalAttributes(element),
      sourceTextNodes,
      originalTextNodeValues: snapshotTextNodes(sourceTextNodes),
      originalText: normalizeSourceText(sourceText),
      translatedText: String(translatedText ?? ''),
      replaced: false,
      presentedText: null,
      presentedTextNodeValues: null,
      replacementNodeIndex: null,
      replacementNodeIndices: [],
      fallbackMode: null,
      replacementWrappers: [],
      translationSuppressed: false,
      renderer: this,
      recoveryAttempts: 0
    };
    record.placement = tableLinkedGroup
      ? {kind: TABLE_LINKED_PLACEMENT, group: tableLinkedGroup}
      : insertAtSafeLocation(this, element, translation, mixedContent, sourceTextNodes);

    element.setAttribute(SOURCE_ATTRIBUTE, sourceId);
    if (sourceHash) element.setAttribute(SOURCE_HASH_ATTRIBUTE, sourceHash);
    element.removeAttribute(PENDING_SOURCE_HASH_ATTRIBUTE);
    element.setAttribute(TRANSLATED_ATTRIBUTE, GENERATED_VALUE);
    element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
    this.records.set(sourceId, record);
    this.recordsByElement.set(element, record);
    if (tableLinkedGroup) tableLinkedGroup.records.set(sourceId, record);
    this.observeSourceLayout(record);
    this.applyRecordPresentation(record);
    return translation;
  }

  releaseSource(record) {
    const {element} = record;
    this.unobserveSourceLayout(record);
    if (element.getAttribute(SESSION_ATTRIBUTE) === this.sessionId) {
      this.restoreSourceText(record);
      for (const name of ATTRIBUTE_NAMES) restoreAttribute(element, name, record.originalAttributes[name]);
    }
    this.releaseSegment(element);
    this.recordsByElement.delete(element);
  }

  removeRecord(record, reservationParents) {
    if (isGridLayoutPlacement(record.placement)) {
      cleanupGridLayoutPlacement(record, reservationParents);
    } else {
      record.translation?.parentNode?.removeChild(record.translation);
      if (isTableLinkedPlacement(record.placement)) unregisterTableLinkedRecord(record);
    }
    this.releaseSource(record);
    this.records.delete(record.sourceId);
  }

  remove(element) {
    const record = this.recordsByElement.get(element);
    if (!record) return false;
    this.removeRecord(record);
    return true;
  }

  pruneDisconnected() {
    const reservationParents = new Set();
    for (const record of this.records.values()) {
      if (record.element?.isConnected !== false) continue;
      if (this.rebindDisconnectedRecord(record)) continue;
      this.removeRecord(record, reservationParents);
    }
    flushGridLayoutReservations(reservationParents);
  }

  removeAll() {
    const reservationParents = new Set();
    for (const record of this.records.values()) this.removeRecord(record, reservationParents);
    flushGridLayoutReservations(reservationParents);

    this.removeSegments();
    this.cancelScheduledGridExternalGroupSync();
    this.cancelScheduledLayoutSync();
    this.layoutObserver?.disconnect?.();
    this.layoutObserver = null;
    this.layoutRecordsByTarget.clear();
    this.layoutTargetWidths.clear();
    const generatedNodes = this.document.querySelectorAll(`[${SESSION_ATTRIBUTE}]`);
    for (const node of generatedNodes) {
      if (node.getAttribute(SESSION_ATTRIBUTE) !== this.sessionId) continue;
      if (node.getAttribute(GENERATED_ATTRIBUTE) === GENERATED_VALUE) {
        node.parentNode?.removeChild(node);
      }
    }

    this.style?.parentNode?.removeChild(this.style);
  }
}

export {normalizePresentation};
