import {TRANSLATION_MODES} from '../../src/settings.js';
import {TranslationRenderer} from '../../src/content/translation-renderer.js';

const report = document.querySelector('#report');

function rect(element) {
  const value = element?.getBoundingClientRect?.();
  return value ? {
    x: Math.round(value.x * 100) / 100,
    y: Math.round(value.y * 100) / 100,
    width: Math.round(value.width * 100) / 100,
    height: Math.round(value.height * 100) / 100
  } : null;
}

function overlaps(first, second) {
  if (!first || !second) return false;
  return first.x < second.x + second.width &&
    first.x + first.width > second.x &&
    first.y < second.y + second.height &&
    first.y + first.height > second.y;
}

function sameRect(first, second) {
  if (!first || !second) return false;
  return ['x', 'y', 'width', 'height'].every((property) =>
    Math.abs(first[property] - second[property]) <= 1
  );
}

function placementOf(renderer, sourceId) {
  const record = renderer.records.get(sourceId);
  return record?.placement?.kind ?? record?.placement ?? null;
}

function runGridCleanupCase(siteEdit) {
  const host = document.createElement('div');
  host.innerHTML = `
    <div class="grid" style="margin-bottom:7px !important">
      <div class="grid-source" style="position:static !important">News</div>
      <div class="grid-source">Sports</div>
    </div>
    <div>Following content</div>
  `;
  document.body.appendChild(host);
  const grid = host.firstElementChild;
  const sources = [...grid.children];
  const gap = () => host.lastElementChild.getBoundingClientRect().top - grid.getBoundingClientRect().bottom;
  const renderer = new TranslationRenderer({document, sessionId: 'grid-cleanup'});
  const translations = sources.map((element, index) => renderer.insert({
    element, sourceId: `grid-label-${index}`, translatedText: index ? '스포츠' : '뉴스'
  }));
  const reservedGap = gap();
  const anchored = translations.every((label, index) => {
    const box = label.getBoundingClientRect();
    return box.height > 0 && box.width > 0 && getComputedStyle(label).visibility === 'visible' &&
      box.top >= sources[index].getBoundingClientRect().bottom &&
      box.bottom <= host.lastElementChild.getBoundingClientRect().top;
  });
  if (siteEdit) {
    sources[0].style.position = 'sticky';
    grid.style.marginBottom = '57px';
  }
  renderer.removeAll();
  const position = getComputedStyle(sources[0]).position;
  const finalGap = gap();
  const passed = anchored && reservedGap > 7 && finalGap === (siteEdit ? 57 : 7) &&
    position === (siteEdit ? 'sticky' : 'static') && !grid.querySelector('translight-translation') &&
    sources[0].style.getPropertyPriority('position') === (siteEdit ? '' : 'important') &&
    grid.style.getPropertyPriority('margin-bottom') === (siteEdit ? '' : 'important');
  host.remove();
  return {anchored, reservedGap, position, finalGap, passed};
}

function runTailOrderCase(insertionOrder, sessionId, update = false) {
  const host = document.createElement('div');
  const layout = document.createElement('div');
  layout.style.display = 'grid';
  layout.style.gridTemplateColumns = '100px';
  layout.style.gridTemplateRows = '20px 20px 20px';
  const sources = [0, 1, 2].map((index) => {
    const source = document.createElement('div');
    source.style.display = 'flex';
    source.textContent = `Item ${index}`;
    layout.appendChild(source);
    return source;
  });
  host.appendChild(layout);
  document.body.appendChild(host);

  const renderer = new TranslationRenderer({document, sessionId});
  for (const index of insertionOrder) {
    renderer.insert({
      element: sources[index],
      sourceId: `${sessionId}-${index}`,
      translatedText: `T${index}`
    });
  }
  if (update) {
    renderer.insert({
      element: sources[0],
      sourceId: `${sessionId}-0`,
      translatedText: 'T0 updated'
    });
  }
  const order = [...host.children]
    .filter((child) => child.matches('translight-translation'))
    .map((child) => child.textContent);
  renderer.removeAll();
  const restored = host.children.length === 1 && !host.querySelector('translight-translation');
  host.remove();
  return {order, restored};
}

function runMovedOrderCase(removeMovedSource, sessionId) {
  const host = document.createElement('div');
  const layout = document.createElement('div');
  layout.style.display = 'grid';
  layout.style.gridTemplateColumns = '100px';
  layout.style.gridTemplateRows = '20px 20px 20px 20px';
  const sources = {};
  for (const id of ['A', 'B', 'C']) {
    const source = document.createElement('div');
    source.style.display = 'flex';
    source.textContent = id;
    layout.appendChild(source);
    sources[id] = source;
  }
  host.appendChild(layout);
  const following = document.createElement('p');
  following.textContent = 'Following content';
  host.appendChild(following);
  document.body.appendChild(host);

  const renderer = new TranslationRenderer({document, sessionId});
  for (const id of ['A', 'B', 'C']) {
    renderer.insert({element: sources[id], sourceId: id, translatedText: id});
  }
  layout.appendChild(sources.A);
  if (removeMovedSource) {
    renderer.remove(sources.A);
  } else {
    renderer.insert({element: sources.A, sourceId: 'A', translatedText: 'A updated'});
  }
  const sourceX = document.createElement('div');
  sourceX.style.display = 'flex';
  sourceX.textContent = 'X';
  layout.insertBefore(sourceX, sources.B);
  renderer.insert({element: sourceX, sourceId: 'X', translatedText: 'X'});

  const order = [...host.children]
    .filter((child) => child.matches('translight-translation'))
    .map((child) => child.textContent);
  const sourceOrder = [...layout.children].map((child) => child.textContent);
  renderer.removeAll();
  const restored = host.children.length === 2 && !host.querySelector('translight-translation');
  host.remove();
  return {order, sourceOrder, restored};
}

async function runObserverMoveCase(sessionId) {
  const host = document.createElement('div');
  const layout = document.createElement('div');
  layout.style.display = 'grid';
  layout.style.gridTemplateColumns = '100px';
  layout.style.gridTemplateRows = '20px 20px 20px';
  const sources = {};
  for (const id of ['A', 'B', 'C']) {
    const source = document.createElement('div');
    source.style.display = 'flex';
    source.textContent = id;
    layout.appendChild(source);
    sources[id] = source;
  }
  host.appendChild(layout);
  document.body.appendChild(host);

  const renderer = new TranslationRenderer({document, sessionId});
  for (const id of ['A', 'B', 'C']) {
    renderer.insert({element: sources[id], sourceId: `${sessionId}-${id}`, translatedText: id});
  }

  layout.appendChild(sources.A);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const order = [...host.children]
    .filter((child) => child.matches('translight-translation'))
    .map((child) => child.textContent);
  const sourceOrder = [...layout.children].map((child) => child.textContent);
  renderer.removeAll();
  const restored = host.children.length === 1 && !host.querySelector('translight-translation');
  host.remove();
  return {order, sourceOrder, restored};
}

async function runSuppressedExternalCase(sessionId) {
  const layout = document.querySelector('#suppressed-grid');
  const source = document.querySelector('#suppressed-source');
  const control = document.querySelector('#suppressed-control');
  const renderer = new TranslationRenderer({
    document,
    sessionId,
    settings: {translationMode: TRANSLATION_MODES.TRANSLATION_ONLY}
  });
  const translation = renderer.insert({
    element: source,
    sourceId: `${sessionId}-source`,
    translatedText: 'Translated'
  });
  const initiallySuppressed = !translation?.isConnected;

  layout.appendChild(source);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const suppressedAfterSourceMove = !translation?.isConnected;

  renderer.updatePresentation({translationMode: TRANSLATION_MODES.ORIGINAL_TRANSLATION});
  const restoredAfterModeSwitch = translation?.isConnected === true;
  renderer.updatePresentation({translationMode: TRANSLATION_MODES.TRANSLATION_ONLY});
  const suppressedAfterSecondModeSwitch = !translation?.isConnected;
  const placement = renderer.records.get(`${sessionId}-source`)?.placement?.kind ?? null;

  layout.insertBefore(source, control);
  renderer.removeAll();
  return {
    placement,
    initiallySuppressed,
    suppressedAfterSourceMove,
    restoredAfterModeSwitch,
    suppressedAfterSecondModeSwitch,
    restoredAfterStop: source.textContent === 'Original' &&
      layout.children[0] === source && layout.children[1] === control
  };
}

const originals = ['First item', 'Second item'];
const longLabels = ['여기에 첫 번째 항목의 아주 긴 번역이 표시됩니다.', '두 번째 항목입니다.'];
const shortLabels = ['라이브', '둘째'];

function intersection(a, b) {
  if (!a || !b || !overlaps(a, b)) return [0, 0];
  return [
    Math.min(a.right, b.right) - Math.max(a.left, b.left),
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
  ];
}

async function runNarrowGrid(labels) {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'border:0;width:320px;height:204px;vertical-align:top';
  report.before(frame);
  const doc = frame.contentDocument;
  doc.head.innerHTML = `<style>
    body { font: 16px/24px Arial, sans-serif; }
    main { display: grid; width: 240px; grid-template-columns: 120px 120px; }
    p { display: flex; margin: 0; }
    @media (min-width: 800px) { main { width: 800px; grid-template-columns: 400px 400px; } }
    @media (max-width: 280px) { main { grid-template-columns: 240px; } }
  </style>`;
  doc.body.innerHTML = `<div>Before</div>
    <main style="margin-bottom:7px !important"><p>First item</p><p>Second item</p></main>
    <div>Following content</div>`;
  const grid = doc.querySelector('main');
  const sources = [...grid.children];
  const following = doc.body.lastElementChild;
  const initial = [...sources, following].map(rect);
  const renderer = new TranslationRenderer({document: doc, sessionId: 'narrow-grid'});
  const nodes = sources.map((element, i) => renderer.insert({
    element, sourceId: `narrow-${i}`, translatedText: labels[i]
  }));
  const steps = [];
  const {ORIGINAL_TRANSLATION, TRANSLATION_ORIGINAL, TRANSLATION_ONLY} = TRANSLATION_MODES;
  const tick = () => new Promise((resolve) => requestAnimationFrame(resolve));
  async function check(name, mode = ORIGINAL_TRANSLATION) {
    // Let ResizeObserver settle without explicitly calling syncLayouts.
    await tick();
    await tick();
    let lateWrites = 0;
    const observer = new MutationObserver((records) => { lateWrites += records.length; });
    observer.observe(doc.body, {subtree: true, childList: true, attributeFilter: ['style']});
    await tick();
    observer.disconnect();
    const viewport = doc.defaultView.innerWidth;
    const multi = viewport <= 280;
    const only = mode === TRANSLATION_ONLY;
    const bounds = grid.getBoundingClientRect();
    const host = doc.body.getBoundingClientRect();
    const cells = sources.map((element) => element.getBoundingClientRect());
    const boxes = nodes.map((node) => node.getBoundingClientRect());
    const spans = nodes.map((node) => node.firstElementChild.getBoundingClientRect());
    const bottom = following.getBoundingClientRect().top;
    const external = nodes.map((_, i) => multi || (name === 'edge' && i === 1));
    const gap = (external.includes(true) ? boxes[external.indexOf(true)].top : bottom) - bounds.bottom;
    const boxOverlap = intersection(...boxes);
    const textOverlap = intersection(...spans);
    const lineCounts = [];
    function visibleText(element, text, left, right, top, end) {
      const range = doc.createRange();
      range.selectNodeContents(element);
      const lines = [...range.getClientRects()].filter((line) => line.width > 0);
      lineCounts.push(lines.length);
      return element.textContent === text && lines.length > 0 && lines.every((line) => {
        const hit = doc.elementFromPoint(line.x + line.width / 2, line.y + line.height / 2);
        return line.left >= left - 0.5 && line.right <= right + 0.5 &&
          line.top >= top - 0.5 && line.bottom <= end + 0.5 &&
          (element.nodeType === Node.TEXT_NODE ? element.parentNode === hit : element.contains(hit));
      });
    }
    const safe = sources.every((source, i) => {
      const cell = cells[i];
      const box = boxes[i];
      const mainText = source.firstChild;
      const expected = mode === ORIGINAL_TRANSLATION ? originals[i] : labels[i];
      const column = name === 'reversed' ? 1 - i : i;
      const right = Math.min(bounds.right, cells[1 - i].left > cell.left ? cells[1 - i].left : Infinity);
      const track = ['compact', 'edge'].includes(name) ? 60 : bounds.width / 2;
      if (grid.children[i] !== source || cell.x !== bounds.left + (multi ? 0 : column * track) ||
          !visibleText(mainText, expected, cell.left, cell.right, cell.top, cell.bottom)) return false;
      if (only) return !nodes[i].isConnected;
      const outside = external[i];
      const caption = mode === TRANSLATION_ORIGINAL ? originals[i] : labels[i];
      return nodes[i].parentNode === (outside ? grid.parentNode : source) &&
        box.top >= (outside ? bounds.bottom : cell.bottom) && box.bottom <= bottom &&
        box.left >= (outside ? host.left : cell.left) && box.right <= (outside ? host.right : right) &&
        visibleText(nodes[i].firstElementChild, caption, box.left, box.right, box.top, box.bottom);
    });
    const tallest = Math.max(...boxes.map((box, i) => external[i] ? 0 : box.height));
    const reserved = gap === 7 + Math.ceil(tallest);
    const wraps = labels === longLabels && viewport < 800;
    const passed = safe && reserved && !lateWrites && !boxOverlap[0] && !textOverlap[0] &&
      (mode !== ORIGINAL_TRANSLATION || multi || (wraps ? lineCounts[1] > 1 : lineCounts[1] === 1)) &&
      (name !== 'label-height' || gap > steps.at(-1).gap) &&
      (name !== 'compact' || (cells[0].width === 50 && boxes[0].width > 50));
    steps.push({name, viewport, mode, boxOverlap, textOverlap, gap, lineCounts, lateWrites,
      placements: nodes.map((_, i) => placementOf(renderer, `narrow-${i}`)), passed});
  }
  await check('initial');
  // Keep a static copy of the measured state in the runner's screenshot.
  const preview = doc.documentElement.outerHTML;
  if (labels === longLabels) {
    for (const width of [840, 320, 270, 320]) {
      frame.style.width = `${width}px`;
      await check('resize');
    }
    for (const translationMode of [TRANSLATION_ORIGINAL, TRANSLATION_ONLY, ORIGINAL_TRANSLATION]) {
      renderer.updatePresentation({translationMode});
      await check('switch', translationMode);
    }
    // Explicit visual order differs from DOM order. Both boxes extend
    // beyond their tracks, so a percentage of the source alone is unsafe.
    sources[0].style.gridColumn = '2';
    sources[1].style.gridColumn = '1';
    for (const source of sources) {
      source.style.gridRow = '1';
      source.style.width = '150px';
    }
    await check('reversed');
    for (const source of sources) {
      source.style.gridColumn = '';
      source.style.gridRow = '';
      source.style.width = '';
    }
    await check('reset');
    nodes[0].firstElementChild.style.setProperty('line-height', '32px', 'important');
    await check('label-height');
    sources[0].style.position = 'sticky';
    grid.style.marginBottom = '107px';
  } else {
    // Compact controls can use the gap between a 50px source and the
    // following item in a 60px track without splitting a short label.
    grid.style.gridTemplateColumns = '60px 180px';
    sources[0].style.marginRight = '10px';
    sources[0].style.fontSize = '19.8px';
    renderer.insert({element: sources[0], sourceId: 'narrow-0', translatedText: labels[0]});
    await check('compact');
    // At the container edge only 10px remain for the second label.
    grid.style.width = '70px';
    await check('edge');
    grid.style.width = '';
    grid.style.gridTemplateColumns = '';
    sources[0].style.marginRight = '';
    sources[0].style.fontSize = '';
  }
  renderer.removeAll();
  const edited = labels === longLabels;
  const restored = !doc.querySelector('translight-translation') &&
    sources.every((source, i) => grid.children[i] === source && source.textContent === originals[i] &&
      sameRect(rect(source), initial[i])) &&
    sources[0].style.position === (edited ? 'sticky' : '') &&
    grid.style.getPropertyPriority('margin-bottom') === (edited ? '' : 'important') &&
    sameRect(rect(following), {...initial[2], y: initial[2].y + (edited ? 100 : 0)});
  frame.srcdoc = preview;
  return {steps, restored, passed: restored && steps.every((step) => step.passed)};
}

async function run() {
  const narrowGrid = {long: await runNarrowGrid(longLabels), short: await runNarrowGrid(shortLabels)};
  const multiRenderer = new TranslationRenderer({document, sessionId: 'grid-safety-multi'});
  const multiSource = document.querySelector('#multi-row-source');
  const multiTranslation = multiRenderer.insert({
    element: multiSource,
    sourceId: 'multi-row-source',
    translatedText: '첫 번째'
  });

  const clippedRenderer = new TranslationRenderer({document, sessionId: 'grid-safety-clipped'});
  const clippedSource = document.querySelector('#clipped-source');
  const clippedControl = document.querySelector('#clipped-control');
  const clippedBefore = {
    source: rect(clippedSource),
    control: rect(clippedControl)
  };
  const clippedTranslation = clippedRenderer.insert({
    element: clippedSource,
    sourceId: 'clipped-source',
    translatedText: '라이브'
  });

  const fallbackRenderer = new TranslationRenderer({
    document,
    sessionId: 'grid-safety-fallback',
    settings: {translationMode: TRANSLATION_MODES.TRANSLATION_ONLY}
  });
  const fallbackSource = document.querySelector('#fallback-source');
  const fallbackTranslation = fallbackRenderer.insert({
    element: fallbackSource,
    sourceId: 'fallback-source',
    translatedText: '번역'
  });

  const transitionRenderer = new TranslationRenderer({
    document,
    sessionId: 'grid-safety-transition'
  });
  const transitionGrid = document.querySelector('#transition-grid');
  const transitionSource = document.querySelector('#transition-source');
  const transitionControl = document.querySelector('#transition-control');
  const transitionTranslation = transitionRenderer.insert({
    element: transitionSource,
    sourceId: 'transition-source',
    translatedText: '라이브'
  });
  const transitionInitialPlacement = placementOf(transitionRenderer, 'transition-source');
  const transitionBefore = {
    source: rect(transitionSource),
    control: rect(transitionControl)
  };
  transitionGrid.style.gridTemplateColumns = '120px';
  transitionGrid.style.gridTemplateRows = '36px 36px';
  transitionRenderer.syncLayouts();
  const transitionAfterTranslation = rect(transitionTranslation);
  const transitionAfter = {
    source: rect(transitionSource),
    control: rect(transitionControl)
  };
  const tailOrder = {
    forward: runTailOrderCase([0, 1, 2], 'grid-safety-tail-forward'),
    reverse: runTailOrderCase([2, 1, 0], 'grid-safety-tail-reverse'),
    asyncUpdate: runTailOrderCase([2, 0, 1], 'grid-safety-tail-async-update', true)
  };
  const movedOrder = {
    update: runMovedOrderCase(false, 'grid-safety-moved-update'),
    remove: runMovedOrderCase(true, 'grid-safety-moved-remove')
  };
  const observerMove = await runObserverMoveCase('grid-safety-observer-move');
  const suppressedExternal = await runSuppressedExternalCase('grid-safety-suppressed-external');

  const multiSourceRect = rect(multiSource);
  const multiTranslationRect = rect(multiTranslation);
  const result = {
    fixture: 'grid-layout-safety-repro',
    narrowGrid,
    gridCleanup: {unchanged: runGridCleanupCase(false), edited: runGridCleanupCase(true)},
    twoRowGrid: {
      placement: placementOf(multiRenderer, 'multi-row-source'),
      translationParent: multiTranslation?.parentElement?.id ||
        multiTranslation?.parentElement?.tagName || null,
      translationPosition: getComputedStyle(multiTranslation).position,
      sourceRect: multiSourceRect,
      translationRect: multiTranslationRect,
      noOverlap: !overlaps(multiSourceRect, multiTranslationRect),
      outsideGrid: multiTranslation?.parentElement !== document.querySelector('#multi-row')
    },
    clippedSource: {
      placement: placementOf(clippedRenderer, 'clipped-source'),
      translationParent: clippedTranslation?.parentElement?.id ||
        clippedTranslation?.parentElement?.tagName || null,
      translationPosition: getComputedStyle(clippedTranslation).position,
      sourceOverflow: getComputedStyle(clippedSource).overflow,
      outsideSource: clippedTranslation?.parentElement !== clippedSource,
      outsideGrid: clippedTranslation?.parentElement !== document.querySelector('#clipped'),
      sourceRect: clippedBefore.source,
      sourceRectAfter: rect(clippedSource),
      controlRect: clippedBefore.control,
      controlRectAfter: rect(clippedControl),
      hostLayoutStable: sameRect(clippedBefore.source, rect(clippedSource)) &&
        sameRect(clippedBefore.control, rect(clippedControl)),
      noControlOverlap: !overlaps(rect(clippedTranslation), rect(clippedControl))
    },
    anchoredFallback: {
      placement: placementOf(fallbackRenderer, 'fallback-source'),
      translationParent: fallbackTranslation?.parentElement?.id ?? null,
      hiddenPlacement: fallbackSource.getAttribute('data-translight-hidden-placement'),
      sourceDisplay: getComputedStyle(fallbackSource).display,
      sourceVisibility: getComputedStyle(fallbackSource).visibility,
      translationVisibility: getComputedStyle(fallbackTranslation).visibility,
      sourceText: Array.from(fallbackSource.querySelectorAll('span:not([data-translight-text])'))
        .map((node) => node.textContent).join(''),
      translationText: fallbackTranslation.textContent
    },
    responsiveTransition: {
      initialPlacement: transitionInitialPlacement,
      placement: placementOf(transitionRenderer, 'transition-source'),
      translationParent: transitionTranslation?.parentElement?.id ||
        transitionTranslation?.parentElement?.tagName || null,
      outsideGrid: transitionTranslation?.parentElement !== transitionGrid,
      sourceRect: transitionBefore.source,
      sourceRectAfter: transitionAfter.source,
      controlRect: transitionBefore.control,
      controlRectAfter: transitionAfter.control,
      translationRect: transitionAfterTranslation,
      hostLayoutSafe: !overlaps(transitionAfterTranslation, transitionAfter.source) &&
        !overlaps(transitionAfterTranslation, transitionAfter.control)
    },
    tailOrder,
    movedOrder,
    observerMove,
    suppressedExternal
  };

  const passed = narrowGrid.long.passed && narrowGrid.short.passed &&
    result.gridCleanup.unchanged.passed && result.gridCleanup.edited.passed &&
    result.twoRowGrid.placement === 'grid-layout-external' &&
    result.twoRowGrid.translationPosition !== 'absolute' &&
    result.twoRowGrid.noOverlap && result.twoRowGrid.outsideGrid &&
    result.clippedSource.placement === 'grid-layout-external' &&
    result.clippedSource.outsideSource &&
    result.clippedSource.outsideGrid &&
    result.clippedSource.translationPosition !== 'absolute' &&
    result.clippedSource.hostLayoutStable &&
    result.clippedSource.noControlOverlap &&
    result.anchoredFallback.placement === 'grid-layout-anchored' &&
    result.anchoredFallback.translationParent === 'fallback-source' &&
    result.anchoredFallback.hiddenPlacement === 'anchored' &&
    result.anchoredFallback.sourceDisplay === 'flex' &&
    result.anchoredFallback.sourceVisibility === 'hidden' &&
    result.anchoredFallback.translationVisibility === 'visible' &&
    result.anchoredFallback.sourceText === 'LIVE' &&
    result.anchoredFallback.translationText === '번역' &&
    result.responsiveTransition.initialPlacement === 'grid-layout-anchored' &&
    result.responsiveTransition.placement === 'grid-layout-external' &&
    result.responsiveTransition.outsideGrid &&
    result.responsiveTransition.hostLayoutSafe &&
    Object.entries(result.tailOrder).every(([name, {order, restored}]) => {
      const expected = name === 'asyncUpdate' ? 'T0 updated|T1|T2' : 'T0|T1|T2';
      return restored && order.join('|') === expected;
    }) &&
    result.movedOrder.update.restored &&
    result.movedOrder.update.order.join('|') === 'X|B|C|A updated' &&
    result.movedOrder.update.sourceOrder.join('|') === 'X|B|C|A' &&
    result.movedOrder.remove.restored &&
    result.movedOrder.remove.order.join('|') === 'X|B|C' &&
    result.movedOrder.remove.sourceOrder.join('|') === 'X|B|C|A' &&
    result.observerMove.restored &&
    result.observerMove.order.join('|') === 'B|C|A' &&
    result.observerMove.sourceOrder.join('|') === 'B|C|A' &&
    result.suppressedExternal.placement === 'grid-layout-external' &&
    result.suppressedExternal.initiallySuppressed &&
    result.suppressedExternal.suppressedAfterSourceMove &&
    result.suppressedExternal.restoredAfterModeSwitch &&
    result.suppressedExternal.suppressedAfterSecondModeSwitch &&
    result.suppressedExternal.restoredAfterStop;

  multiRenderer.removeAll();
  clippedRenderer.removeAll();
  fallbackRenderer.removeAll();
  transitionRenderer.removeAll();
  result.restoredAfterStop = document.querySelectorAll('translight-translation').length === 0 &&
    multiSource.textContent === 'One' &&
    clippedSource.textContent === 'LIVE' &&
    fallbackSource.textContent.replace(/\s+/gu, '') === 'LIVE' &&
    transitionSource.textContent === 'LIVE';
  result.testPassed = passed && result.restoredAfterStop;
  report.textContent = JSON.stringify(result, null, 2);
}

run().catch((error) => {
  report.textContent = JSON.stringify({error: error.message, stack: error.stack}, null, 2);
});
