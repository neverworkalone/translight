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
import {matchInlineLinks} from './inline-link-matches.js';
import {clearInlineLinks, displayInlineLinks} from './inline-link-presentation.js';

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

function hasColumnReverseFlexParent(style) {
  return ['flex', 'inline-flex'].includes(style?.display) && style.flexDirection === 'column-reverse';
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

function syncSourceTypography(record, {sourceStyle} = {}) {
  const {translation} = record;
  if (!record?.element || !translation?.style) return;
  const element = getSourceTypographyElement(record);
  const style = element === record.element && sourceStyle
    ? sourceStyle
    : element.ownerDocument.defaultView.getComputedStyle(element);
  for (const property of SOURCE_TYPOGRAPHY_PROPERTIES) {
    const value = getStyleValue(style, property);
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

function syncSourceLayout(record, {sourceStyle, parentStyle, borderBox, siblingWrites} = {}) {
  const {element, translation, placement} = record ?? {};
  if (!element || !translation?.style || record.translationSuppressed) return;
  let isGridOwnedLayout = isGridLayoutPlacement(placement);
  let sourceIsLayout = null;
  if (!isGridOwnedLayout && placement === 'inside') {
    const parentDisplay = parentStyle?.display ?? getDisplay(element.parentElement);
    if (['grid', 'inline-grid'].includes(parentDisplay)) {
      isGridOwnedLayout = LAYOUT_DISPLAYS.has(sourceStyle?.display ?? getDisplay(element));
    }
  } else if (!isGridOwnedLayout && isSiblingPlacement(placement)) {
    sourceIsLayout = LAYOUT_DISPLAYS.has(sourceStyle?.display ?? getDisplay(element));
    if (sourceIsLayout) {
      isGridOwnedLayout = LAYOUT_DISPLAYS.has(parentStyle?.display ?? getDisplay(element.parentElement));
    }
  }
  // A layout control that owns a grid cell must not inherit paragraph
  // spacing from the generated-node stylesheet; that spacing would enlarge
  // the grid row even though the source control itself is unchanged.
  // Fixed-height layout headings need the same compact treatment: their host
  // title bar cannot absorb the generated block's default vertical margins.
  const isFixedHeightHeading = placement === 'inside' && isFixedHeightLayoutHeading(element);
  syncFixedHeightHeadingText(record);
  setStyleValue(translation.style, 'margin', isGridOwnedLayout || isFixedHeightHeading ? '0px' : '');
  if (placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    const width = gridAnchorWidth(element);
    setStyleValue(translation.style, 'max-width', width == null ? 'none' : `${width}px`);
    setStyleValue(translation.style, 'white-space', width == null ? 'nowrap' : 'normal');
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
  const computedStyle = sourceStyle ?? view?.getComputedStyle?.(element);
  if (!computedStyle) return;

  const values = new Map(SOURCE_LAYOUT_PROPERTIES.map((property) => [
    property,
    getStyleValue(computedStyle, property)
  ]));
  // A window resize can already have applied this border-box width. A
  // matching horizontal observer entry saves a second offsetWidth read.
  // Still measure margins, which may have changed independently.
  const observedWidth = Math.round(borderBox?.inlineSize);
  const layoutWidth = observedWidth > 0 && (!computedStyle.writingMode || computedStyle.writingMode === 'horizontal-tb') &&
    translation.style.width === `${observedWidth}px`
    ? translation.style.width
    : getSourceLayoutWidth(element, computedStyle);
  if (layoutWidth) values.set('width', layoutWidth);
  if (siblingWrites) siblingWrites.push({translation, values});
  else applySiblingLayout(translation, values);
}

function applySiblingLayout(translation, values) {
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

function mixedContentPosition({element, sourceTextNodes}, before) {
  const children = Array.from(element.childNodes);
  const nested = children.findIndex(isNestedBlockNode);
  const direct = getMixedContentDirectChildren(element, sourceTextNodes);
  const last = children.findLastIndex((child) => direct.has(child));
  if (nested >= 0 && last > nested) {
    return {
      placement: MIXED_CONTENT_AFTER_DIRECT_TEXT_PLACEMENT,
      parent: element,
      reference: before ? direct.values().next().value : children[last + 1] ?? null
    };
  }
  // A wrapper containing both text and nested blocks stays intact.
  const precedesBlock = last >= 0 && last < nested;
  return {
    placement: precedesBlock ? 'inside-before-first-block' : 'inside',
    parent: element,
    reference: before ? element.firstChild : precedesBlock ? children[nested] : null
  };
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

function visualGridRowCount(parent, children, widths) {
  const items = children.map((child) => ({child, rect: child.getBoundingClientRect?.()}))
    .filter(({rect}) => Number.isFinite(rect?.top) && (rect.width > 0 || rect.height > 0));
  if (!items.length) return null;
  const firstTop = items[0].rect.top;
  if (items.some(({rect}) => Math.abs(rect.top - firstTop) > 1)) return 2;

  // Grid placement and order can differ from DOM order. An absolute label
  // starts inside its source border and may use the gap up to the next item.
  const bounds = parent.getBoundingClientRect();
  if (bounds.width > 0) {
    items.sort((a, b) => a.rect.left - b.rect.left);
    for (const [index, {child, rect}] of items.entries()) {
      const right = Math.min(bounds.right, items[index + 1]?.rect.left ?? bounds.right);
      const left = rect.left + child.clientLeft;
      widths.set(child, left < bounds.left ? 0 : right - left);
    }
  }
  return items.length === children.length ? 1 : null;
}

function gridAnchorWidth(element) {
  return gridLayoutSafetyCache.get(element.parentElement)?.widths?.get(element);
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

  const widths = new WeakMap();
  const visualRows = visualGridRowCount(parent, children, widths);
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
  gridLayoutSafetyCache.set(parent, {...signature, result, widths});
  return result;
}

function isGridLayoutSource(element, {sourceStyle, parentStyle} = {}) {
  return LAYOUT_DISPLAYS.has(sourceStyle?.display ?? getDisplay(element)) &&
    ['grid', 'inline-grid'].includes(parentStyle?.display ?? getDisplay(element.parentElement));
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

function applyGridAnchor({element, translation, renderer, placement}, sourcePosition) {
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
  translation.style.setProperty('margin', '0', 'important');
  placement.inlinePosition = inlinePosition;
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

function gridPlacement(record, kind) {
  const {element, placement} = record;
  if (gridLayoutPlacementMatches(record, kind)) return placement;
  const gridParent = element.parentElement;
  if (kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    return {kind, anchor: element, reservationParent: gridParent};
  }
  const point = getGridExternalInsertionPoint(gridParent);
  return point ? {kind, gridParent, anchor: point.container} : 'sibling';
}

function shouldInsertInside(element, {sourceStyle, parentStyle}) {
  const tagName = element.tagName?.toLowerCase();
  if (tagName === 'li' || TABLE_CELL_TAGS.has(tagName)) return true;
  // CSS table-cell elements are layout children just like native table cells.
  // Adding a block translation beside one inside the table creates an
  // anonymous table cell and can change the host's column sizing. Keep the
  // generated content in the existing cell instead.
  if (sourceStyle.display === 'table-cell') return true;
  return !LAYOUT_DISPLAYS.has(sourceStyle.display) && LAYOUT_DISPLAYS.has(parentStyle?.display);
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

function collapsedReviewPosition({element, translation}, card, before) {
  const region = before ? COLLAPSED_REVIEW_TRANSLATION_BEFORE_CARD : COLLAPSED_REVIEW_TRANSLATION_AFTER_CARD;
  const translations = getCollapsedReviewTranslations(card, translation, region);
  const next = translations.find((candidate) => {
    const source = collapsedReviewTranslationSources.get(candidate);
    return Boolean(source && (element.compareDocumentPosition(source) & DOCUMENT_POSITION_FOLLOWING));
  });
  return {
    placement: {kind: COLLAPSED_REVIEW_CARD_PLACEMENT, anchor: card},
    region,
    parent: card.parentNode,
    reference: next ?? (before ? card : (translations.at(-1) ?? card).nextSibling)
  };
}

// In a plain paragraph either bilingual order can keep the site's Text
// untouched. Keep the existing replacement policy for inline markup and for
// paragraphs whose own type or color would change when painted as a sibling.
function canKeepParagraph({element, sourceTextNodes, replacementWrapper, translation}, {sourceStyle, parentStyle}) {
  if (element.tagName !== 'P' || !element.parentElement || sourceTextNodes.length !== 1) return false;
  const child = replacementWrapper ?? sourceTextNodes[0];
  if (child.parentNode !== element || element.childNodes.length !== 1 + Number(translation.parentNode === element)) {
    return false;
  }
  // The generated block inherits alignment but resets letter spacing to
  // normal, even when a non-default spacing comes from the parent.
  return !LAYOUT_DISPLAYS.has(sourceStyle.display) &&
    (!sourceStyle.letterSpacing || sourceStyle.letterSpacing === 'normal') &&
    ['fontFamily', 'fontWeight', 'fontStyle', 'color', 'textAlign']
      .every((name) => sourceStyle[name] === parentStyle[name]);
}

function planPresentation(record, presentation) {
  const mode = presentation.translationMode;
  const translationFirst = mode === TRANSLATION_MODES.TRANSLATION_ORIGINAL;
  const only = mode === TRANSLATION_MODES.TRANSLATION_ONLY;
  // A sentence translation contains no alignment information for a link.
  // Keep bilingual links on the original and request labels only in single mode.
  const linked = !isTableLinkedPlacement(record.placement) && record.inlineLinks.length > 0;
  const parts = !linked && (translationFirst || only)
    ? replacementValuesForNodes(record.originalTextNodeValues, record.translatedText)
    : null;
  const position = planPlacement(record, {before: translationFirst && (linked || parts?.fallback), translationFirst});
  const replacement = parts && !parts.fallback && !position.keepParagraph ? parts : null;
  const showOriginal = translationFirst && Boolean(replacement);
  return {
    ...position,
    mode,
    replacement,
    inlineLinks: only && linked,
    suppress: only && (linked || Boolean(replacement)),
    hideSource: only && !linked && !replacement,
    role: showOriginal ? ROLE_ORIGINAL : ROLE_TRANSLATION,
    text: showOriginal ? record.originalText : record.translatedText,
    style: only || showOriginal ? null : presentation.displayStyle
  };
}

// Resolve site-owned anchors before the common sibling/inside rules. External
// grids and table groups keep their own ordered insertion indexes.
function planPlacement(record, {before, translationFirst = false}) {
  const {element, placement} = record;
  if (isTableLinkedPlacement(placement)) {
    return before ? {placement, parent: element, reference: element.firstChild} : {placement};
  }
  const stable = getStableListItem(element);
  if (stable) {
    // Several labels may share the same outer list item. Leave an already
    // adjacent label in its group instead of moving each one to the front.
    const previous = record.renderer.getRecordForTranslation(record.translation.previousSibling);
    const inGroup = previous?.placement?.anchor === stable && record.translation.parentNode === stable.parentNode;
    return {
      placement: {kind: STABLE_LIST_SIBLING_PLACEMENT, anchor: stable},
      parent: before ? element : stable.parentNode,
      reference: before ? element.firstChild : inGroup ? record.translation : stable.nextSibling
    };
  }
  const card = getCollapsedReviewCard(element);
  if (card) return collapsedReviewPosition(record, card, before);
  if (record.mixedContent) return mixedContentPosition(record, before);

  // Computed styles are live in Chrome. Share them only within this single
  // placement and its layout sync, never across a resize or a site mutation.
  const view = element.ownerDocument.defaultView;
  const layout = {
    sourceStyle: view.getComputedStyle(element),
    parentStyle: element.parentElement && view.getComputedStyle(element.parentElement)
  };
  const kind = desiredGridLayoutPlacementKind(element, layout, before && record.inlineLinks.length > 0);
  if (kind) {
    const grid = gridPlacement(record, kind);
    if (isGridLayoutPlacement(grid)) return {placement: grid, before, layout};
  }

  const flipped = hasCounteractingGoogleResultFlip(element);
  if (flipped || !shouldInsertInside(element, layout)) {
    const reverse = flipped || hasColumnReverseFlexParent(layout.parentStyle);
    const keepParagraph = translationFirst && !reverse && canKeepParagraph(record, layout);
    return {
      layout,
      keepParagraph,
      placement: reverse ? 'sibling-before' : 'sibling',
      parent: element.parentNode,
      reference: (before || keepParagraph) !== reverse ? element : element.nextSibling
    };
  }
  const list = element.tagName === 'LI' && getDirectNestedList(element);
  return {
    layout,
    placement: list ? 'inside-before-nested-list' : 'inside',
    parent: element,
    reference: before ? element.firstChild : list || null
  };
}

function isTableLinkedPlacement(placement) {
  return placement?.kind === TABLE_LINKED_PLACEMENT;
}

function placeTableLinkedGroup(group) {
  const {cell, element, lastItem} = group;
  if (!cell.isConnected) return;
  const reference = lastItem?.parentNode === cell ? lastItem.nextSibling : null;
  insertBeforeIfNeeded(cell, element, reference);
}

function placeTableLinkedRecord(group, record) {
  placeTableLinkedGroup(group);
  const marker = group.markers.get(record.element);
  insertBeforeIfNeeded(group.element, record.translation, marker?.parentNode === group.element ? marker : null);
  group.displayed.add(record);
}

function detachTableLinkedRecord(group, record) {
  group.displayed.delete(record);
  if (!group.displayed.size) group.element.remove();
}

function unregisterTableLinkedRecord(record) {
  const {group} = record.placement;
  detachTableLinkedRecord(group, record);
  group.records.delete(record);
  if (!group.records.size) record.renderer.tableLinkedGroups.delete(group.cell);
}

function hasNestedBlocks(element) {
  return hasVisibleBlockDescendant(element);
}

function detachTranslationForPresentation(record) {
  const translation = record?.translation;
  if (!translation) return;
  if (isTableLinkedPlacement(record.placement)) {
    translation.parentNode?.removeChild(translation);
    detachTableLinkedRecord(record.placement.group, record);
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

function applyPlacement(record, plan, reservationParents) {
  const {element, translation, renderer} = record;
  const {placement, parent, reference, region, before} = plan;
  const changed = record.placement !== placement;
  if (changed) cleanupGridLayoutPlacement(record, reservationParents);
  record.placement = placement;
  record.placementParent = element.parentElement;
  if (plan.suppress) {
    detachTranslationForPresentation(record);
    return;
  }
  record.translationSuppressed = false;
  if (isTableLinkedPlacement(placement)) {
    if (parent) {
      insertBeforeIfNeeded(parent, translation, reference);
      detachTableLinkedRecord(placement.group, record);
    } else {
      placeTableLinkedRecord(placement.group, record);
    }
    return;
  }
  if (placement.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) {
    if (placement.inlinePosition === undefined) applyGridAnchor(record, plan.layout.sourceStyle.position);
    appendIfNeeded(element, translation);
    return;
  }
  if (placement.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
    const {anchor, gridParent} = placement;
    insertGridLayoutExternalTranslation({
      source: element, translation, gridParent, anchor, beforeAnchor: before
    });
    bindGridExternalRecord(record, renderer);
    return;
  }
  if (region) {
    collapsedReviewTranslationSources.set(translation, element);
    collapsedReviewTranslationRegions.set(translation, region);
  }
  insertBeforeIfNeeded(parent, translation, reference);
}

function updateGridLayoutReservation(parent, entry) {
  if (!parent || !entry) return;
  // Insertion only grows the maximum. Scan once after a batch that
  // shrank or removed the previous tallest label.
  if (entry.maxHeight == null) {
    entry.maxHeight = 0;
    for (const height of entry.heights.values()) entry.maxHeight = Math.max(entry.maxHeight, height);
  }
  const reservedHeight = entry.maxHeight;
  if (reservedHeight > 0) {
    const value = `${entry.baseMarginBottom + Math.ceil(reservedHeight)}px`;
    entry.inlineMarginBottom = applyGridStyle(parent.style, 'margin-bottom', value, entry.inlineMarginBottom);
    return;
  }
  restoreGridStyle(parent.style, 'margin-bottom', entry.inlineMarginBottom);
  gridLayoutReservations.delete(parent);
}

function syncGridLayoutReservation(record, reservationParents) {
  if (record?.placement?.kind !== GRID_LAYOUT_ANCHORED_PLACEMENT) return;
  const {translation, placement} = record;
  const parent = placement.reservationParent;
  if (!parent) return;
  let entry = gridLayoutReservations.get(parent);
  const previous = entry?.heights.get(record) ?? 0;
  const height = translation?.isConnected && translation.parentNode === placement.anchor
    ? Number(translation.getBoundingClientRect().height) || Number(translation.offsetHeight) || 0
    : 0;
  if (height === previous) return;
  if (!entry) {
    entry = {
      heights: new Map(),
      maxHeight: 0,
      baseMarginBottom: Number.parseFloat(getComputedStyleValue(parent, 'margin-bottom')) || 0,
      inlineMarginBottom: null
    };
    gridLayoutReservations.set(parent, entry);
  }
  if (height > 0) entry.heights.set(record, height);
  else entry.heights.delete(record);
  if (entry.maxHeight == null || (previous === entry.maxHeight && height < previous)) {
    entry.maxHeight = null;
  } else if (height > entry.maxHeight) {
    entry.maxHeight = height;
  } else {
    return;
  }
  if (reservationParents) reservationParents.add(parent);
  else updateGridLayoutReservation(parent, entry);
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
    syncGridLayoutReservation(record, reservationParents);
    const {inlinePosition} = record.placement;
    if (inlinePosition && matchesGridStyle(element.style, 'position', inlinePosition)) {
      restoreGridStyle(element.style, 'position', inlinePosition);
      record.renderer.rememberGridWrite(element, 'position');
    }
  }
  restoreGridLayoutFallbackDisplay(record);
}

function preserveGridLayoutFallbackDisplay(record, sourceDisplay) {
  const placement = record?.placement;
  const element = record?.element;
  if (!isGridLayoutPlacement(placement) || !element?.style ||
      placement.fallbackDisplay) return;
  const display = sourceDisplay ?? getDisplay(element);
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
  if (translation.textContent === text) return;
  const textNode = translation.querySelector?.(`[${TRANSLATION_TEXT_ATTRIBUTE}="${GENERATED_VALUE}"]`);
  if (textNode) {
    textNode.textContent = text;
    return;
  }
  translation.textContent = text;
}

function syncParagraphStyle(record, style) {
  // An unstyled translation kept before a plain paragraph should inherit
  // the site's typography just like an unwrapped text replacement.
  const inherit = record.keepParagraph && style === TRANSLATION_STYLES.NONE;
  for (const name of ['--translight-text-color', '--translight-font-weight', '--translight-font-style']) {
    setStyleValue(record.translation.style, name, inherit ? 'inherit' : '');
  }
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
  const inlineLinks = [];
  const visit = (parent, readText = includeText) => {
    for (const child of parent.childNodes ?? []) {
      if (child.nodeType === 3) {
        nodes.push(child);
        if (readText) textParts.push(child.nodeValue ?? '');
        continue;
      }
      // A label already placed inside the source is never part of its range.
      if (child.nodeType !== 1 || child.localName === TRANSLATION_TAG) continue;
      if (isHidden(child, {includeAncestors: false})) continue;
      // Only this record's highlight spans may bypass their own translate=no.
      if (replacementWrappers?.has(child)) {
        visit(child, readText);
        continue;
      }
      if (isExcluded(child) || child.matches(GENERATED_SELECTOR)) continue;
      if (child.matches(SEGMENT_SELECTOR)) continue;
      if (mixedContent && child.matches(BLOCK_SELECTOR)) continue;
      if (child.tagName.toLowerCase() === 'br') {
        if (readText) textParts.push(' ');
        continue;
      }
      const link = child.localName === 'a' && child.hasAttribute('href');
      const start = nodes.length;
      const firstPart = textParts.length;
      visit(child, readText || link);
      if (link && nodes.length > start) {
        const label = normalizeSourceText(textParts.slice(firstPart).join(''));
        if (label) inlineLinks.push({anchor: child, start, end: nodes.length, label});
      }
    }
  };
  visit(element);
  return {nodes, inlineLinks, text: includeText ? textParts.join('') : ''};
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

function desiredGridLayoutPlacementKind(element, layout, beforeLink = false) {
  if (!isGridLayoutSource(element, layout)) return null;
  // The anchored layout can only paint a label below its source.
  if (beforeLink) return GRID_LAYOUT_EXTERNAL_PLACEMENT;
  const parent = element.parentElement;
  if (!gridHasSingleRow(parent) || hasHiddenOverflowBetween(element, parent)) {
    return GRID_LAYOUT_EXTERNAL_PLACEMENT;
  }
  const width = gridAnchorWidth(element);
  // Wrapping cannot split a Korean glyph. Choose the external path before
  // insertion so moving the label cannot flip the decision on every resize.
  if (width != null) {
    const fontSize = layout?.sourceStyle?.fontSize ?? getComputedStyleValue(element, 'font-size');
    if (width < (Number.parseFloat(fontSize) || 1)) return GRID_LAYOUT_EXTERNAL_PLACEMENT;
  }
  return GRID_LAYOUT_ANCHORED_PLACEMENT;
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

// Build the index lazily for each parent, and only for this synchronous batch.
// Keep the first match in DOM order, as with the source-local descendant search.
function createTranslationLookup(sessionId) {
  const childrenByParent = new Map();
  const firstByAnchor = new Map();
  function findChild(parent, sourceId) {
    if (!parent?.isConnected) return null;
    let children = childrenByParent.get(parent);
    if (!children) {
      children = new Map();
      for (const child of parent.children) {
        if (!child.matches(TRANSLATION_TAG) || child.getAttribute(SESSION_ATTRIBUTE) !== sessionId) continue;
        const id = child.getAttribute(SOURCE_ATTRIBUTE);
        if (!children.has(id)) children.set(id, child);
      }
      childrenByParent.set(parent, children);
    }
    return children.get(sourceId);
  }
  return ({translation, element, sourceId, placement}) => {
    if (translation.isConnected) return translation;
    const matches = (candidate) => candidate?.isConnected &&
      candidate.getAttribute(SOURCE_ATTRIBUTE) === sourceId &&
      candidate.getAttribute(SESSION_ATTRIBUTE) === sessionId;
    for (const candidate of element.querySelectorAll(TRANSLATION_TAG)) {
      if (matches(candidate)) return candidate;
    }
    const sibling = findChild(element.parentElement, sourceId) ?? findChild(placement?.group?.element, sourceId);
    if (sibling) return sibling;
    const anchor = placement?.anchor;
    if (!anchor?.isConnected) return null;
    if (!firstByAnchor.has(anchor)) firstByAnchor.set(anchor, anchor.querySelector(TRANSLATION_TAG));
    const placed = firstByAnchor.get(anchor);
    return matches(placed) ? placed : findChild(anchor.parentElement, sourceId);
  };
}

export class TranslationRenderer {
  constructor({document = globalThis.document, sessionId, settings = DEFAULT_SETTINGS, requestLinkTranslations}) {
    if (!document) throw new Error('TranslationRenderer requires a document.');
    this.document = document;
    this.sessionId = sessionId;
    this.requestLinkTranslations = requestLinkTranslations;
    this.records = new Map();
    this.segments = new Map();
    this.segmentGroups = new WeakMap();
    this.splitByNode = new WeakMap();
    this.recordsByElement = new WeakMap();
    this.replacementWrites = null;
    this.tableLinkedGroups = new WeakMap();
    this.tableLinkedSources = new WeakMap();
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

  reconcileTableLinkedGroup(cell, source) {
    const group = this.tableLinkedGroups.get(cell);
    // A move between cells is reconciled by the destination. Outside a
    // cell the link belongs to its new paragraph and must lose its old label.
    if (group) {
      for (const record of group.records) {
        const parent = record.element.parentElement;
        if (parent !== cell && !parent?.matches('td,th')) this.removeRecord(record);
      }
    }
    if (!source) {
      if (this.tableLinkedSources.has(cell)) this.tableLinkedSources.set(cell, null);
      if (!this.records.size) return;
      for (const item of Array.from(cell.children)) {
        const record = this.recordsByElement.get(item);
        if (isTableLinkedPlacement(record?.placement)) this.removeRecord(record);
      }
      return;
    }

    // The queue shares pending requests by element and text. A response can
    // still carry its previous cell or order after this collection.
    this.tableLinkedSources.set(cell, source);
    if (group || (this.records.size && source.items.some((item) => this.recordsByElement.has(item)))) {
      this.getTableLinkedGroup(source);
    }
  }

  getTableLinkedGroup(source) {
    const {cell, items} = source;
    let group = this.tableLinkedGroups.get(cell);
    if (!group) {
      const element = this.document.createElement('span');
      element.setAttribute('translate', 'no');
      element.setAttribute(GENERATED_ATTRIBUTE, GENERATED_VALUE);
      element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
      element.setAttribute(TABLE_LINK_GROUP_ATTRIBUTE, GENERATED_VALUE);
      group = {cell, element, markers: new Map(), records: new Set(), displayed: new Set()};
      this.tableLinkedGroups.set(cell, group);
    }
    if (group.source === source) return group;

    // Each marker is a position. Assign those positions to the new source
    // order once per collection and keep pending slots for out-of-order replies.
    const slots = group.markers.values();
    group.source = source;
    group.lastItem = items.at(-1);
    group.markers = new Map();
    if (group.element.isConnected) placeTableLinkedGroup(group);
    for (const item of items) {
      let marker = slots.next().value;
      if (!marker) {
        marker = this.document.createComment('translight-table-link-item');
        group.element.appendChild(marker);
      }
      group.markers.set(item, marker);
      const record = this.recordsByElement.get(item);
      if (!isTableLinkedPlacement(record?.placement)) continue;
      const previous = record.placement.group;
      // Only move live labels. Missing labels belong to bounded recovery.
      const visible = record.translation.isConnected && record.translation.parentNode === previous.element;
      if (previous !== group) {
        unregisterTableLinkedRecord(record);
        record.placement.group = group;
        record.placementParent = cell;
        group.records.add(record);
      }
      if (visible) placeTableLinkedRecord(group, record);
    }
    for (const marker of slots) marker.remove();
    return group;
  }

  updateStyleSheet() {
    this.style.textContent = styleText(this.sessionId, this.presentation);
  }

  updatePresentation(settings = {}) {
    const previous = this.presentation;
    const next = normalizePresentation({...previous, ...settings});
    this.presentation = next;
    // The stylesheet already contains all display styles. Only these four
    // values are interpolated; font reflow is observed by the layout observer.
    if (next.styleColor !== previous.styleColor || next.textColor !== previous.textColor ||
        next.bold !== previous.bold || next.italic !== previous.italic) {
      this.updateStyleSheet();
    }
    const modeChanged = next.translationMode !== previous.translationMode;
    const styleChanged = next.displayStyle !== previous.displayStyle &&
      next.translationMode !== TRANSLATION_MODES.TRANSLATION_ONLY;
    if (!modeChanged && !styleChanged) return;

    const reservationParents = new Set();
    for (const record of this.records.values()) {
      if (modeChanged) this.applyRecordPresentation(record, {reservationParents});
      else this.updateRecordStyle(record, reservationParents);
    }
    flushGridLayoutReservations(reservationParents);
  }

  updateRecordStyle(record, reservationParents) {
    if (record.translationSuppressed) return;
    const {displayStyle} = this.presentation;
    if (record.replaced) {
      // In translation-first replacements the generated label holds the
      // original. Change only the wrappers around the translated text.
      if (displayStyle === TRANSLATION_STYLES.NONE) {
        this.unwrapReplacementText(record);
      } else if (!record.replacementWrappers.length && this.isCurrentPresentation(record.element)) {
        for (const index of record.replacementNodeIndices) {
          this.wrapReplacementText(record, record.sourceTextNodes[index]);
        }
      }
      for (const wrapper of record.replacementWrappers) wrapper.setAttribute(STYLE_ATTRIBUTE, displayStyle);
    } else {
      record.translation.setAttribute(STYLE_ATTRIBUTE, displayStyle);
      if (record.keepParagraph) syncParagraphStyle(record, displayStyle);
    }
    // Borders and padding can change the reserved height without changing
    // the content box watched by ResizeObserver.
    syncGridLayoutReservation(record, reservationParents);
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
    const before = this.presentation.translationMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL && !record.replaced;
    const plan = planPlacement(record, {before});
    if (plan.placement !== record.placement) {
      this.relocateRecord(record);
    } else {
      applyPlacement(record, plan);
    }
  }

  relocateRecord(record, reservationParents) {
    this.applyRecordPresentation(record, {relocate: true, reservationParents});
  }

  reconcileGridLayoutPlacement(record, reservationParents) {
    if (!isGridLayoutPlacement(record?.placement)) return;
    if (record.placement.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT) {
      consumeGridExternalOrderChanges(gridLayoutExternalSources.get(record.translation)?.group);
    }
    const beforeLink = this.presentation.translationMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL &&
      record.inlineLinks.length > 0;
    const kind = desiredGridLayoutPlacementKind(record.element, undefined, beforeLink);
    if (kind && gridLayoutPlacementMatches(record, kind)) return;
    this.relocateRecord(record, reservationParents);
    return true;
  }

  handleLayoutResize(entries) {
    const affectedRecords = new Set();
    const resizedLabels = new Set();
    const grids = new Set();
    const borderBoxes = new Map();
    for (const entry of entries ?? []) {
      const records = this.layoutRecordsByTarget.get(entry?.target);
      if (!records?.size) continue;
      const currentWidth = getResizeObserverInlineSize(entry);
      const previousWidth = this.layoutTargetWidths.get(entry.target);
      this.layoutTargetWidths.set(entry.target, currentWidth);
      if (currentWidth != null && previousWidth != null && currentWidth === previousWidth &&
          ![...records].some((record) => isGridLayoutPlacement(record.placement))) continue;
      if (entry.borderBoxSize?.length === 1) borderBoxes.set(entry.target, entry.borderBoxSize[0]);
      for (const record of records) {
        if (record.translation === entry.target) {
          resizedLabels.add(record);
          continue;
        }
        affectedRecords.add(record);
        if (isGridLayoutPlacement(record.placement)) grids.add(record.element.parentElement);
      }
    }
    // A resized item can move the boundary of its neighbor without resizing
    // the grid. Expand each affected group only once per observer delivery.
    for (const grid of grids) {
      for (const record of this.layoutRecordsByTarget.get(grid) ?? []) affectedRecords.add(record);
    }
    this.syncLayoutRecords(affectedRecords, resizedLabels, borderBoxes);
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

  observeSourceLayout(record, {sourceStyle} = {}) {
    if (!this.layoutObserver || !record?.element) return;
    if (record.translationSuppressed) {
      this.unobserveSourceLayout(record);
      return;
    }
    const nextTargets = isGridLayoutPlacement(record.placement)
      ? [...new Set([record.element, record.placement.reservationParent,
        record.placement.gridParent, record.placement.anchor,
        record.placement.reservationParent && record.translation].filter(Boolean))]
      : isSiblingPlacement(record.placement) && !LAYOUT_DISPLAYS.has(sourceStyle?.display ?? getDisplay(record.element))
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
    this.syncLayoutRecords(new Set(this.records.values()));
  }

  syncLayoutRecords(records, resizedLabels = [], borderBoxes) {
    const reservationParents = new Set();
    const safetyParents = new Set();
    const styles = new Map();
    const siblingWrites = [];
    const anchored = [];
    for (const record of records) {
      const parent = record.element?.parentElement;
      const sourceStyle = this.document.defaultView.getComputedStyle(record.element);
      styles.set(record, sourceStyle);
      if (isGridLayoutSource(record.element, {sourceStyle}) && parent) safetyParents.add(parent);
    }
    for (const parent of safetyParents) invalidateGridLayoutSafety(parent);
    for (const record of records) {
      if (this.records.get(record.sourceId) !== record) continue;
      if (this.reconcileGridLayoutPlacement(record, reservationParents)) continue;
      const sourceStyle = styles.get(record);
      this.observeSourceLayout(record, {sourceStyle});
      syncSourceLayout(record, {sourceStyle, borderBox: borderBoxes?.get(record.element), siblingWrites});
      if (record.placement?.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) anchored.push(record);
    }
    for (const {translation, values} of siblingWrites) applySiblingLayout(translation, values);
    for (const record of anchored) syncGridLayoutReservation(record, reservationParents);
    for (const record of resizedLabels) {
      if (!records.has(record)) syncGridLayoutReservation(record, reservationParents);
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
    const {nodes, text, inlineLinks} = collectSourceText(record.element, record.mixedContent);
    record.inlineLinks = inlineLinks;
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
    const {nodes: currentNodes, inlineLinks} = collectSourceText(record.element, record.mixedContent, {
      includeText: false,
      replacementWrappers: new Set(record.replacementWrappers)
    });
    const layout = record.linkLayout;
    if (layout && (inlineLinks.length !== layout.ordered.length ||
        inlineLinks.some(({anchor}, i) => anchor !== layout.ordered[i].anchor) ||
        layout.generated.some((node) => !element.contains(node)))) return false;
    const values = record.presentedTextNodeValues;
    return currentNodes.length === values.length &&
      currentNodes.every((node, i) => {
        const index = layout?.indices?.[i] ?? i;
        return node === record.sourceTextNodes[index] && node.nodeValue === values[index];
      });
  }

  restoreSourceText(record, {onlyIfChanged = false} = {}) {
    if (!record.replaced || (onlyIfChanged && this.isCurrentPresentation(record.element))) return false;
    if (record.linkLayout) clearInlineLinks(record);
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

  replaceSourceText(record, {values, replacementNodeIndices}, styled) {
    const wrap = styled && this.presentation.displayStyle !== TRANSLATION_STYLES.NONE;
    if (record.replaced && record.presentedText === record.translatedText &&
        Boolean(record.replacementWrappers.length) === wrap) return;
    this.restoreSourceText(record);
    const nodes = record.sourceTextNodes;
    nodes.forEach((node, index) => this.setSourceTextNode(node, values[index]));
    if (wrap) {
      for (const index of replacementNodeIndices) this.wrapReplacementText(record, nodes[index]);
    }
    record.replaced = true;
    record.replacementNodeIndices = replacementNodeIndices;
    record.replacementNodeIndex = replacementNodeIndices[0] ?? null;
    record.presentedTextNodeValues = values;
    record.presentedText = values.join('');
  }

  hideFallbackSource(record, sourceDisplay) {
    const {element, placement} = record;
    if (isGridLayoutPlacement(placement)) {
      preserveGridLayoutFallbackDisplay(record, sourceDisplay);
      const hiddenPlacement = placement.kind === GRID_LAYOUT_ANCHORED_PLACEMENT
        ? GRID_LAYOUT_ANCHORED_HIDDEN_PLACEMENT
        : GRID_LAYOUT_EXTERNAL_HIDDEN_PLACEMENT;
      element.setAttribute(HIDDEN_PLACEMENT_ATTRIBUTE, hiddenPlacement);
    } else if (!isSiblingPlacement(placement) && placement.kind !== COLLAPSED_REVIEW_CARD_PLACEMENT) {
      element.setAttribute(HIDDEN_PLACEMENT_ATTRIBUTE, record.mixedContent ? 'mixed' : 'inside');
    }
    element.setAttribute(HIDDEN_ATTRIBUTE, GENERATED_VALUE);
    record.fallbackMode = TRANSLATION_MODES.TRANSLATION_ONLY;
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
    const findConnected = createTranslationLookup(this.sessionId);
    for (const record of this.records.values()) {
      // Translation-only replacement intentionally removes the generated
      // translation node, so the replaced source text is the live result in
      // that mode. Every other presentation needs its generated node to stay
      // connected; hosts such as SPA renderers may remove it while reusing
      // the source element for a new route.
      const hasLivePresentation = record.replaced || findConnected(record);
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

  requestInlineLinks(record) {
    if (!this.requestLinkTranslations || !record.linkLayout) return;
    const {element, inlineLinks, translatedText} = record;
    const request = {};
    record.linkRequest = request;
    const hrefs = inlineLinks.map(({anchor}) => anchor.getAttribute('href'));
    const labels = inlineLinks.map(({label}) => label);
    this.requestLinkTranslations(record, labels, (results) => {
      if (record.linkRequest !== request) return;
      record.linkRequest = null;
      if (!element.isConnected || record.pendingHash ||
          !this.isCurrentPresentation(element, DEFAULT_SETTINGS.targetLanguage)) return;
      const ranges = matchInlineLinks(translatedText, results);
      for (const [index, {anchor}] of inlineLinks.entries()) {
        if (anchor.getAttribute('href') !== hrefs[index]) ranges[index] = null;
      }
      displayInlineLinks(record, ranges);
    });
  }

  styleTranslation(record, plan) {
    const {element, translation} = record;
    neutralizeHostTransforms(translation, element);
    syncSourceTypography(record, plan.layout);
    syncSourceLayout(record, plan.layout);
    syncPsnProfilesOverview(record);
    syncParagraphStyle(record, plan.style);
  }

  applyRecordPresentation(record, {relocate = false, fresh = false, reservationParents, prepared} = {}) {
    const {element, translation} = record;
    if (record.fallbackMode) {
      restoreGridLayoutFallbackDisplay(record);
      record.fallbackMode = null;
      this.clearReplacementAttributes(record);
    }
    // Read the live site range on a mode switch, including edits made before
    // MutationObserver delivery. A current replacement already owns a snapshot.
    if (!fresh) {
      this.restoreSourceText(record, {onlyIfChanged: true});
      if (!record.replaced && this.presentation.translationMode !== TRANSLATION_MODES.ORIGINAL_TRANSLATION) {
        this.snapshotSourceText(record);
      }
    }
    const plan = prepared ?? planPresentation(record, this.presentation);
    record.keepParagraph = plan.keepParagraph;
    const styled = plan.mode === TRANSLATION_MODES.TRANSLATION_ORIGINAL;
    if (!plan.replacement && !plan.inlineLinks) this.restoreSourceText(record);

    if (!relocate || translation.getAttribute(ROLE_ATTRIBUTE) !== plan.role) {
      translation.setAttribute(MODE_ATTRIBUTE, plan.mode);
      translation.setAttribute(ROLE_ATTRIBUTE, plan.role);
      restoreAttribute(translation, STYLE_ATTRIBUTE, plan.style);
      setTranslationText(translation, plan.text);
    }
    applyPlacement(record, plan, reservationParents);
    this.observeSourceLayout(record, plan.layout);
    if (!prepared && !plan.suppress) this.styleTranslation(record, plan);
    if (!prepared) syncGridLayoutReservation(record, reservationParents);
    if (plan.inlineLinks) {
      if (!record.linkLayout) {
        displayInlineLinks(record);
        this.applyReplacementAttributes(record);
        this.requestInlineLinks(record);
      }
    } else if (plan.replacement) {
      this.replaceSourceText(record, plan.replacement, styled);
      this.applyReplacementAttributes(record, {styled});
    } else if (!relocate || plan.hideSource || element.hasAttribute(REPLACED_ATTRIBUTE)) {
      this.clearReplacementAttributes(record);
      if (plan.hideSource) this.hideFallbackSource(record, plan.layout?.sourceStyle.display);
    }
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

  getRecoveryState(record, targetLanguage = 'ko', findConnected = createTranslationLookup(this.sessionId)) {
    if (!record || (record.replaced && record.translationSuppressed)) return 'not-recoverable';
    if (!record.element?.isConnected) return 'disconnected';
    // While a replacement is detached for a pending edit, retain the
    // original result in case the site reverts the edit.
    if (record.translationSuppressed && record.pendingHash) {
      return 'not-recoverable';
    }
    const connectedTranslation = findConnected(record);
    if (connectedTranslation) {
      if (connectedTranslation !== record.translation) {
        const external = gridLayoutExternalSources.get(record.translation);
        if (external) {
          external.group.nodes.get(record.element).translation = connectedTranslation;
          // A source move may already have rebuilt the order without this label.
          external.group.orderDirty = true;
          this.scheduleGridExternalGroupSync(external.group);
          gridLayoutExternalSources.delete(record.translation);
          gridLayoutExternalSources.set(connectedTranslation, external);
        }
        record.translation = connectedTranslation;
      }
      return 'connected';
    }
    // In translation-first replacement layouts the missing node holds the
    // original. Reuse it only while the site still has our exact replacement.
    if (record.replaced) {
      if (!this.isCurrentPresentation(record.element, targetLanguage)) return 'invalid';
      return record.recoveryAttempts >= MAX_RECOVERY_ATTEMPTS ? 'exhausted' : 'ready';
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
    const findConnected = createTranslationLookup(this.sessionId);
    for (const record of this.records.values()) {
      const state = this.getRecoveryState(record, targetLanguage, findConnected);
      if (state === 'ready' || state === 'invalid' || state === 'changed') {
        missing.push(record.element);
      }
    }
    return missing;
  }

  restoreMissingTranslations({elements, targetLanguage = 'ko'} = {}) {
    const restored = [];
    const invalid = [];
    const ready = [];
    const detachedGridLabels = [];
    const findConnected = createTranslationLookup(this.sessionId);
    const candidates = elements ?? Array.from(this.records.values(), (record) => record.element);
    // Resolve clones and unlink missing grid entries before any insertion can
    // use a detached neighbor as its reference.
    for (const element of candidates) {
      const record = this.recordsByElement.get(element);
      const state = this.getRecoveryState(record, targetLanguage, findConnected);
      if (record?.placement?.kind === GRID_LAYOUT_EXTERNAL_PLACEMENT && !record.translation.isConnected) {
        detachedGridLabels.push(record.translation);
      }
      if (state === 'ready') ready.push(record);
      if (state === 'invalid' || state === 'changed') invalid.push(element);
    }
    // Updating the grid index can reconcile a whole group. Do this after
    // adopting all its clones so the group only needs to be rebuilt once.
    for (const label of detachedGridLabels) removeGridLayoutExternalTranslation(label);
    for (const record of ready) {
      // Restoring one table label can reconnect its entire group.
      if (record.translation.isConnected) continue;
      const {element} = record;
      if (record.translationSuppressed) {
        this.applyRecordPresentation(record);
      } else {
        record.recoveryAttempts = (record.recoveryAttempts ?? 0) + 1;
        this.withSiteVisibility(element, () => this.relocateRecord(record));
      }
      if (record.replaced || record.translation.isConnected) restored.push(element);
    }
    return {restored, invalid};
  }

  markPendingSource({element, sourceHash}) {
    const record = this.recordsByElement.get(element);
    if (record) record.pendingHash = sourceHash;
  }

  insertBatch(blocks, targetLanguage, isCurrent, onError) {
    const pending = [];
    let count = 0;
    const flush = () => {
      if (!pending.length) return;
      const parents = new Set();
      const anchored = [];
      for (const {block, record, plan} of pending) {
        if (!isCurrent(block) || !record.element.isConnected) continue;
        try {
          // The next sibling may itself have acquired a preceding label.
          if (isSiblingPlacement(plan.placement) && plan.reference !== record.element) {
            plan.reference = record.element.nextSibling;
          }
          this.attachSource(record, plan);
          count++;
          if (plan.placement.kind === GRID_LAYOUT_ANCHORED_PLACEMENT) anchored.push(record);
        } catch (error) {
          onError(error, block);
        }
      }
      pending.length = 0;
      // Absolute labels need their final wrapped height. Read all of them
      // before changing the bottom margin of any shared parent.
      for (const record of anchored) syncGridLayoutReservation(record, parents);
      flushGridLayoutReservations(parents);
    };
    for (const block of blocks) {
      try {
        // Splits, linked table groups and updates depend on the current
        // connected DOM. Finish earlier writes before validating their range.
        const immediate = block.segment || block.tableLinked || this.hasRecord(block.element);
        if (immediate) flush();
        if (!isCurrent(block) || !block.element.isConnected ||
            (!block.segment && !this.canApplyResult(block, targetLanguage))) continue;
        if (this.insert({...block, targetLanguage}, immediate ? null : {pending, flush})) count++;
      } catch (error) {
        onError(error, block);
      }
    }
    flush();
    return count;
  }

  insert(block, batch) {
    return block.segment ? this.insertSegment(block) : this.insertSource(block, batch);
  }

  insertSource(block, batch) {
    const {element, sourceId, sourceHash, translatedText, text, mixedContent = false, tableLinked = null} = block;
    if (!element?.parentNode || !sourceId) return null;
    const existing = this.recordsByElement.get(element);
    const pendingHash = existing?.pendingHash;
    if (pendingHash && sourceHash !== pendingHash) return null;
    const currentHash = element.getAttribute(SOURCE_HASH_ATTRIBUTE);
    if (existing && currentHash && sourceHash && currentHash !== sourceHash && !pendingHash &&
        !this.isSourceHashCurrent({element, sourceHash, mixedContent})) return null;
    let tableLinkedGroup = null;
    if (tableLinked) {
      const cell = element.parentElement;
      const source = this.tableLinkedSources.has(cell) ? this.tableLinkedSources.get(cell) : tableLinked.group;
      if (!source || source.cell !== cell || !TABLE_CELL_TAGS.has(cell.tagName.toLowerCase())) return null;
      tableLinkedGroup = this.getTableLinkedGroup(source);
      if (!tableLinkedGroup.markers.has(element)) return null;
    }
    if (existing) {
      if (existing.sourceId !== sourceId) {
        this.records.delete(existing.sourceId);
        existing.sourceId = sourceId;
        this.records.set(sourceId, existing);
      }
      element.setAttribute(SOURCE_ATTRIBUTE, sourceId);
      element.setAttribute(TRANSLATED_ATTRIBUTE, GENERATED_VALUE);
      element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
      existing.translation.setAttribute(SOURCE_ATTRIBUTE, sourceId);
      const nextMixedContent = Boolean(mixedContent);
      const sourceChanged = Boolean(sourceHash && sourceHash !== existing.sourceHash) || Boolean(pendingHash);
      const previousTableGroup = existing.placement?.group ?? null;
      const structureChanged = existing.mixedContent !== nextMixedContent ||
        previousTableGroup !== tableLinkedGroup;
      if (structureChanged) {
        cleanupGridLayoutPlacement(existing);
        existing.translation.parentNode?.removeChild(existing.translation);
        if (previousTableGroup) unregisterTableLinkedRecord(existing);
        existing.mixedContent = nextMixedContent;
        existing.placementParent = element.parentElement;
        existing.placement = tableLinkedGroup
          ? {kind: TABLE_LINKED_PLACEMENT, group: tableLinkedGroup}
          : null;
        if (tableLinkedGroup) tableLinkedGroup.records.add(existing);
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
      this.applyRecordPresentation(existing, {fresh: sourceChanged || structureChanged});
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
    const {nodes: sourceTextNodes, text: rawSourceText, inlineLinks} = collectSourceText(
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
      placement: tableLinkedGroup ? {kind: TABLE_LINKED_PLACEMENT, group: tableLinkedGroup} : null,
      placementParent: element.parentElement,
      originalAttributes: getOriginalAttributes(element),
      inlineLinks,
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
    if (batch) {
      const plan = planPresentation(record, this.presentation);
      // Custom anchors resolve against their live siblings. Link replacement
      // can start more work while committing, so keep it on the direct path.
      if (plan.layout && !plan.inlineLinks) {
        record.placement = plan.placement;
        record.keepParagraph = plan.keepParagraph;
        if (!plan.suppress) this.styleTranslation(record, plan);
        // Chrome computed styles are live. Consume them while the new label
        // is detached and retain only the values needed during placement.
        const {display, position} = plan.layout.sourceStyle;
        plan.layout = {sourceStyle: {display, position}};
        batch.pending.push({block, record, plan});
        return null;
      }
      batch.flush();
    }
    return this.attachSource(record);
  }

  attachSource(record, prepared) {
    const {element, sourceId, sourceHash, translation} = record;
    element.setAttribute(SOURCE_ATTRIBUTE, sourceId);
    if (sourceHash) element.setAttribute(SOURCE_HASH_ATTRIBUTE, sourceHash);
    element.removeAttribute(PENDING_SOURCE_HASH_ATTRIBUTE);
    element.setAttribute(TRANSLATED_ATTRIBUTE, GENERATED_VALUE);
    element.setAttribute(SESSION_ATTRIBUTE, this.sessionId);
    this.records.set(sourceId, record);
    this.recordsByElement.set(element, record);
    if (isTableLinkedPlacement(record.placement)) record.placement.group.records.add(record);
    this.applyRecordPresentation(record, {fresh: true, prepared});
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

  pruneDisconnected(records = this.records.values()) {
    const reservationParents = new Set();
    for (const record of records) {
      if (record.element.isConnected || this.recordsByElement.get(record.element) !== record) continue;
      if (this.rebindDisconnectedRecord(record)) continue;
      this.removeRecord(record, reservationParents);
    }
    flushGridLayoutReservations(reservationParents);
  }

  removeAll() {
    const reservationParents = new Set();
    for (const record of this.records.values()) this.removeRecord(record, reservationParents);
    this.tableLinkedSources = new WeakMap();
    this.tableLinkedGroups = new WeakMap();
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
