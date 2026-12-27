// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest';
import { PageSession } from '../src/content/page-session.js';
import { CACHE_RESULT_BATCH_SIZE } from '../src/content/translation-queue.js';
import { SEGMENT_SELECTOR } from '../src/content/block-collector.js';
import { MODEL_STATE } from '../src/translation/model-state.js';
import { TRANSLATION_MODES } from '../src/settings.js';
import { DummyTranslateProvider } from '../src/translation/dummy-provider.js';

function makeProvider({
  translate = async (text) => `ko:${text}`,
  prepare = async () => {}
} = {}) {
  return {
    getModelState: async () => 'Available',
    prepare,
    translate,
    cancel: () => {},
    close: () => {}
  };
}

function wait(milliseconds = 140) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

describe('PageSession', () => {
  // Track connected DOM writes across microtasks, including style changes.
  // Detached translation preparation does not invalidate document layout.
  it.each([100, 200])('batches layout work for %i cached paragraphs', async (count) => {
    const text = '고정된 한국어 번역입니다.';
    const sources = Array.from({length: count}, (_, i) => `This is English paragraph number ${i}.`);
    document.body.innerHTML = '<main lang="en">' + sources.map((s) => `<p>${s}</p>`).join('') + '</main>';
    const main = document.querySelector('main');
    const translate = vi.fn();
    const translationCache = new Map(sources.map((s) => [`default\u0000${s}`, text]));
    let dirty = false;
    let crossings = 0;
    let writes = 0;
    const collect = (records) => {
      writes += records.length;
      if (records.length) dirty = true;
    };
    const changes = new MutationObserver(collect);
    const read = () => {
      collect(changes.takeRecords());
      if (dirty) crossings++;
      dirty = false;
    };
    const computed = window.getComputedStyle;
    const styles = vi.spyOn(window, 'getComputedStyle').mockImplementation((...args) => {
      read();
      return computed.apply(window, args);
    });
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => {
      read();
      return 420;
    });
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => {
      read();
      return new DOMRect(0, 0, 420, 20);
    });
    const timers = vi.spyOn(globalThis, 'setTimeout');
    const frames = vi.spyOn(window, 'requestAnimationFrame');
    let completed;
    let delivery;
    const session = new PageSession({
      generation: 83, document, translationCache, provider: makeProvider({translate}),
      settings: {translatePageTitle: false},
      sendStatus: ({status, translatedCount}) => {
        if (status === 'TRANSLATING') {
          // Exclude initial collection from the rendering budget.
          for (const spy of [styles, widths, rects, timers, frames]) spy.mockClear();
          changes.observe(main, {attributes: true, childList: true, subtree: true});
          delivery = vi.spyOn(session.queue, 'onResult');
        }
        if (status === 'ACTIVE') completed = [translatedCount, main.querySelectorAll('translight-translation').length];
      }
    });
    try {
      await session.start();
      collect(changes.takeRecords());
      expect(completed).toEqual([count, count]);
      expect(translate).not.toHaveBeenCalled();
      expect([...main.querySelectorAll('p')].every((p) =>
        p.nextElementSibling.textContent === text && p.nextElementSibling.style.width === '420px'
      )).toBe(true);
      // Three concurrent results share a read phase. A cache yield can
      // split the last group in each 16-result slice.
      const slices = Math.ceil(count / CACHE_RESULT_BATCH_SIZE);
      const groups = (slices - 1) * Math.ceil(CACHE_RESULT_BATCH_SIZE / 3) +
        Math.ceil((count - (slices - 1) * CACHE_RESULT_BATCH_SIZE) / 3);
      expect(crossings).toBeLessThan(groups);
      // Four source attributes and one fully styled sibling per paragraph.
      expect(writes).toBeLessThanOrEqual(5 * count);
      expect(styles.mock.calls.length).toBeLessThanOrEqual(6 * count);
      expect(widths.mock.calls.length).toBeLessThanOrEqual(count);
      expect(rects.mock.calls.length).toBeLessThanOrEqual(count);
      // Each scheduled render returns a single completion promise to all
      // participating queue slots. Timer yields are a separate budget.
      const completions = new Set(delivery.mock.results.map(({value}) => value));
      expect(completions.size).toBeLessThanOrEqual(groups);
      expect(timers.mock.calls.length + frames.mock.calls.length).toBe(slices - 1);
    } finally {
      changes.disconnect();
      session.stop({notify: false});
      vi.restoreAllMocks();
    }
  });

  it.each([12, 24])('measures %i simultaneous provider labels together before reserving grid space', async (count) => {
    document.body.innerHTML = `<main lang="en" style="display:grid;grid-template-columns:repeat(${count},1fr);margin-bottom:7px">
      ${Array.from({length: count}, (_, i) => `<p style="display:flex">English item ${i}.</p>`).join('')}
    </main>`;
    const grid = document.querySelector('main');
    const writes = vi.spyOn(grid.style, 'setProperty');
    let dirty = false;
    const changes = new MutationObserver(() => { dirty = true; });
    changes.observe(grid, {subtree: true, childList: true, attributes: true});
    let phases = 0;
    let heights = 0;
    const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function () {
      if (this.localName !== 'translight-translation') return new DOMRect();
      if (changes.takeRecords().length || dirty) phases++;
      dirty = false;
      // Strictly increasing heights require a new maximum in every batch.
      return new DOMRect(0, 0, 120, 20 + ++heights);
    });
    const session = new PageSession({
      generation: 83, document, settings: {translatePageTitle: false},
      provider: makeProvider({translate: async () => '번역'})
    });
    try {
      await session.start();
      expect(grid.querySelectorAll('p > translight-translation')).toHaveLength(count);
      expect(grid.style.marginBottom).toBe(`${27 + count}px`);
      expect(heights).toBe(count);
      expect.soft(phases).toBeLessThanOrEqual(count / 3);
      const margins = writes.mock.calls.filter(([name]) => name === 'margin-bottom');
      expect(margins.length).toBeLessThanOrEqual(count / 3);
    } finally {
      changes.disconnect();
      session.stop({notify: false});
      rects.mockRestore();
      writes.mockRestore();
    }
    expect(grid.style.marginBottom).toBe('7px');
  });

  it.each([12, 24])('bounds reads across window and observer resize for %i siblings', async (count) => {
    document.body.innerHTML = '<main lang="en">' +
      Array.from({length: count}, (_, i) => `<p>English paragraph ${i}.</p>`).join('') + '</main>';
    const main = document.querySelector('main');
    const sources = [...main.children];
    let resize;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback) { resize = callback; }
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.useFakeTimers();
    let width = 720;
    const changes = new MutationObserver(() => {});
    let interleaved = 0;
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(() => {
      interleaved += changes.takeRecords().length;
      return width;
    });
    const session = new PageSession({
      generation: 83, document, provider: makeProvider(), settings: {translatePageTitle: false}
    });
    try {
      await session.start();
      changes.observe(main, {subtree: true, attributeFilter: ['style']});
      const styles = vi.spyOn(window, 'getComputedStyle');
      for (width of [320, 580]) {
        widths.mockClear();
        styles.mockClear();
        window.dispatchEvent(new Event('resize'));
        await vi.advanceTimersByTimeAsync(20);
        resize([main, ...sources].map((target) => ({target, borderBoxSize: [{inlineSize: width}]})));
        expect(sources.every((p) => p.nextElementSibling.style.width === `${width}px`)).toBe(true);
        expect.soft(widths.mock.calls.length).toBeLessThanOrEqual(count);
        expect.soft(styles.mock.calls.length).toBeLessThanOrEqual(2 * count);
        expect.soft(interleaved).toBe(0);
        expect(changes.takeRecords()).toHaveLength(0);
      }
      changes.disconnect();
      // An independent observer delivery must still update its own target.
      width = 240;
      resize([{target: sources[0], borderBoxSize: [{inlineSize: width}]}]);
      expect(sources[0].nextElementSibling.style.width).toBe('240px');
      expect(sources[1].nextElementSibling.style.width).toBe('580px');
    } finally {
      changes.disconnect();
      session.stop({notify: false});
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not close an injected provider before its first start', async () => {
    document.body.innerHTML = '<p>Close-aware provider.</p>';
    const provider = new DummyTranslateProvider({delayMs: 0});
    const session = new PageSession({
      generation: 1,
      document,
      provider,
      settings: {translatePageTitle: false}
    });

    await session.start();

    expect(document.querySelector('translight-translation')?.textContent).toBe(
      'ko:Close-aware provider.'
    );
    session.stop({notify: false});
  });

  it('translates blocks while leaving original DOM text untouched', async () => {
    document.body.innerHTML = '<h1>Title</h1><p>First paragraph.</p>';
    const statuses = [];
    const session = new PageSession({
      generation: 1,
      document,
      provider: makeProvider(),
      sendStatus: (status) => statuses.push(status)
    });

    await session.start();

    expect(document.querySelector('h1').textContent).toBe('Title');
    expect(document.querySelector('p').textContent).toBe('First paragraph.');
    expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent)).toEqual([
      'ko:Title',
      'ko:First paragraph.'
    ]);
    expect(statuses.at(-1).status).toBe('ACTIVE');
    session.stop();
  });

  it('translates linked table values independently and separates their highlights', async () => {
    document.title = '';
    document.body.innerHTML = `
      <table><tbody><tr><td id="linked-values">
        <nobr><a href="#first">First value</a></nobr>
        <nobr><a href="#second">Second value</a></nobr>
      </td></tr></tbody></table>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 141,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      expect(calls).toEqual(['First value', 'Second value']);
      const cell = document.querySelector('#linked-values');
      const group = cell.querySelector('[data-translight-table-link-group="true"]');
      expect([...group.children].map((item) => item.textContent)).toEqual([
        'ko:First value',
        'ko:Second value'
      ]);
      expect(group.children[0].nextElementSibling).toBe(group.children[1]);
    } finally {
      session.stop({notify: false});
    }

    expect(document.querySelector('[data-translight-table-link-group="true"]')).toBeNull();
    expect(document.querySelector('#linked-values').textContent.replace(/[\t\r\n ]+/g, ' ').trim())
      .toBe('First value Second value');
  });

  it('tracks reordered, added and moved table links without duplicating a remaining single value', async () => {
    const link = (i) => `<a href="#${i}">First value ${i}</a>`;
    document.body.innerHTML = `<table><tr><td>${[0, 1, 2].map(link).join(' ')}</td>
      <td>${[3, 4].map(link).join(' ')}</td></tr></table>`;
    const [left, right] = document.querySelectorAll('td');
    const [first, second, third] = left.querySelectorAll('a');
    const translate = vi.fn(async (text) => `번역 ${text.at(-1)}`);
    const session = new PageSession({
      generation: 81, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    const check = async (cell, expected) => {
      await vi.advanceTimersByTimeAsync(500);
      const labels = [...cell.querySelectorAll('translight-translation')];
      expect(labels.map((node) => node.textContent)).toEqual(expected.map((i) => `번역 ${i}`));
      expect(cell.querySelectorAll('[data-translight-table-link-group]')).toHaveLength(expected.length > 1 ? 1 : 0);
    };
    vi.useFakeTimers();
    try {
      await session.start();
      await check(left, [0, 1, 2]);
      left.prepend(third);
      await check(left, [2, 0, 1]);
      second.remove();
      first.insertAdjacentHTML('beforebegin', link(5));
      await check(left, [2, 5, 0]);
      session.applySettings({translationMode: TRANSLATION_MODES.TRANSLATION_ONLY});
      right.prepend(first);
      await vi.advanceTimersByTimeAsync(500);
      session.applySettings({translationMode: TRANSLATION_MODES.ORIGINAL_TRANSLATION});
      await check(left, [2, 5]);
      await check(right, [0, 3, 4]);
      expect(translate).toHaveBeenCalledTimes(6);

      // The destination sentence takes ownership of the moved link.
      const prose = right.parentElement.insertCell();
      prose.append('Read this story ', third);
      await check(left, [5]);
      await check(prose, [2]);
      expect(session.renderer.hasRecord(third)).toBe(false);
      left.querySelector('a').remove();
      await check(left, []);
      const paragraph = document.createElement('p');
      document.body.append(paragraph);
      paragraph.append('Read another story ', first);
      await check(right, [3, 4]);
      expect(session.renderer.hasRecord(first)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
    expect(document.body.innerHTML).not.toContain('translight');
    expect([...right.querySelectorAll('a')].map((item) => item.textContent))
      .toEqual(['First value 3', 'First value 4']);
    expect(first.textContent).toBe('First value 0');
  });

  it('uses the current table cell when a link moves during a shared translation request', async () => {
    const links = (ids) => ids.map((i) => `<a href="#${i}">First value ${i}</a>`).join(' ');
    document.body.innerHTML = `<table><tr><td>${links([0, 1, 2])}</td><td>${links([3, 4])}</td></tr></table>`;
    const [left, right] = document.querySelectorAll('td');
    let finish;
    const translate = vi.fn(async (text) => text.endsWith('0')
      ? new Promise((resolve) => { finish = resolve; })
      : `번역 ${text.at(-1)}`);
    const session = new PageSession({
      generation: 81, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const started = session.start();
      await vi.advanceTimersByTimeAsync(500);
      right.prepend(left.querySelector('a'));
      await vi.advanceTimersByTimeAsync(500);
      finish('번역 0');
      await started;
      await vi.advanceTimersByTimeAsync(500);
      const labels = (cell) => [...cell.querySelectorAll('translight-translation')].map((node) => node.textContent);
      expect(labels(left)).toEqual(['번역 1', '번역 2']);
      expect(labels(right)).toEqual(['번역 0', '번역 3', '번역 4']);
      expect(translate).toHaveBeenCalledTimes(5);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('does not pass a Hangul-mixed block to the translation provider', async () => {
    const mixedText = `${'a'.repeat(18)}가나`; // 2 Hangul / 20 letters.
    const englishText = 'This is a pure English block.';
    document.body.innerHTML = `
      <section lang="en-US">
        <p id="mixed">${mixedText}</p>
        <p id="english">${englishText}</p>
      </section>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 140,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      expect(calls).toEqual([englishText]);
      expect(document.querySelector('#mixed translight-translation')).toBeNull();
      expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual([`ko:${englishText}`]);
    } finally {
      session.stop({notify: false});
    }
  });

  it.each([
    ['translation-only', TRANSLATION_MODES.TRANSLATION_ONLY],
    ['translation-original', TRANSLATION_MODES.TRANSLATION_ORIGINAL]
  ])('keeps excluded inline content untouched in %s mode', async (_label, translationMode) => {
    document.body.innerHTML = `
      <p id="source">
        Read this article.
        <a class="logo replace" href="#brand">Unchanged label</a>
        <span contenteditable="true">Editable label</span>
      </p>
    `;
    const source = document.querySelector('#source');
    const calls = [];
    const session = new PageSession({
      generation: 3,
      document,
      settings: {translatePageTitle: false, translationMode},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();

    expect(calls).toEqual(['Read this article.']);
    expect(source.querySelector('a')?.textContent).toBe('Unchanged label');
    expect(source.querySelector('[contenteditable="true"]')?.textContent).toBe('Editable label');
    expect(source.textContent.replace(/[\t\r\n ]+/g, ' ').trim())
      .toContain('ko:Read this article.');
    if (translationMode === TRANSLATION_MODES.TRANSLATION_ONLY) {
      expect(document.querySelector('translight-translation')).toBeNull();
    } else {
      expect(document.querySelector('translight-translation')?.textContent).toBe('Read this article.');
    }

    session.stop({notify: false});
    expect(source.textContent.replace(/[\t\r\n ]+/g, ' ').trim())
      .toBe('Read this article. Unchanged label Editable label');
    expect(source.querySelector('a')?.textContent).toBe('Unchanged label');
    expect(source.querySelector('[contenteditable="true"]')?.textContent).toBe('Editable label');
    expect(document.querySelector('translight-translation')).toBeNull();
  });

  it('refreshes sibling layouts when the active viewport is resized', async () => {
    document.body.innerHTML = '<p>Article paragraph.</p>';
    const session = new PageSession({
      generation: 2,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    await session.start();
    const scheduleLayoutSync = vi.spyOn(session.renderer, 'scheduleLayoutSync');

    window.dispatchEvent(new Event('resize'));

    expect(scheduleLayoutSync).toHaveBeenCalledTimes(1);
    session.stop({notify: false});
    scheduleLayoutSync.mockClear();
    window.dispatchEvent(new Event('resize'));
    expect(scheduleLayoutSync).not.toHaveBeenCalled();
  });

  it('debounces repeated scroll reprioritization while the page is moving', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p>Long page content that remains in the queue.</p>';
    const session = new PageSession({
      generation: 122,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    try {
      await session.start();
      const reprioritizeSpy = vi.spyOn(session.queue, 'reprioritize');
      for (let index = 0; index < 8; index += 1) {
        window.dispatchEvent(new Event('scroll'));
        await vi.advanceTimersByTimeAsync(10);
      }

      expect(reprioritizeSpy).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(reprioritizeSpy).toHaveBeenCalledTimes(1);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('pauses provider work while a BFCache document is hidden', async () => {
    let resolveActive;
    const calls = [];
    document.body.innerHTML = `
      <p>First hidden-document paragraph.</p>
      <p>Second hidden-document paragraph.</p>
    `;
    const session = new PageSession({
      generation: 123,
      document,
      settings: {translatePageTitle: false},
      concurrency: 1,
      provider: makeProvider({
        translate: (text) => {
          calls.push(text);
          if (text === 'First hidden-document paragraph.') {
            return new Promise((resolve) => { resolveActive = resolve; });
          }
          return Promise.resolve(`ko:${text}`);
        }
      })
    });

    const run = session.start();
    try {
      await wait(0);
      session.pause();
      resolveActive('ko:First hidden-document paragraph.');
      await wait(0);
      expect(calls).toEqual(['First hidden-document paragraph.']);
      expect(session.queue.pending).toHaveLength(1);

      session.resume();
      await run;
      expect(calls).toEqual([
        'First hidden-document paragraph.',
        'Second hidden-document paragraph.'
      ]);
    } finally {
      session.stop({notify: false});
    }
  });

  it('does not overlap retired route translations with the next route', async () => {
    let active = 0;
    let maxActive = 0;
    const resolvers = [];
    const translate = (text) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise((resolve) => {
        const finish = () => {
          active -= 1;
          resolve(`ko:${text}`);
        };
        if (text.includes('next-route')) Promise.resolve().then(finish);
        else resolvers.push(finish);
      });
    };
    document.body.innerHTML = `
      <p>First route paragraph.</p>
      <p>Second route paragraph.</p>
    `;
    const session = new PageSession({
      generation: 124,
      document,
      settings: {translatePageTitle: false},
      concurrency: 2,
      provider: makeProvider({translate})
    });

    const run = session.start();
    try {
      await wait(0);
      expect(active).toBe(2);

      expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
      document.body.innerHTML = `
        <p>First next-route paragraph.</p>
        <p>Second next-route paragraph.</p>
      `;
      expect(session.applyRouteDecision({
        routeGeneration: 1,
        continueTranslation: true
      })).toBe(true);

      await wait(140);
      expect(active).toBe(2);
      expect(maxActive).toBe(2);

      while (resolvers.length) resolvers.shift()();
      await run;
    } finally {
      while (resolvers.length) resolvers.shift()();
      session.stop({notify: false});
    }
  });

  it('translates direct text inside a semantic Craigslist posting body section', async () => {
    document.body.innerHTML = `
      <section class="page-container">
        <section class="body">
          <section class="userbody">
            <section id="postingbody">
              <div class="print-information" hidden>
                <p>QR Code Link to This Post</p>
              </div>
              <br>
              Are you a player looking to join a long established team in Korea?<br>
              <br>
              We have been running since 2011 and are looking for new players for our upcoming league season.<br>
              <br>
              Get in touch with your Kakao ID or phone number.
            </section>
          </section>
        </section>
      </section>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 501,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();

    const postingBody = document.querySelector('#postingbody');
    expect(calls).toEqual([
      'Are you a player looking to join a long established team in Korea?',
      'We have been running since 2011 and are looking for new players for our upcoming league season.',
      'Get in touch with your Kakao ID or phone number.'
    ]);
    const translations = Array.from(postingBody.querySelectorAll('translight-translation'));
    expect(translations).toHaveLength(3);
    expect(translations.map((translation) => translation.textContent)).toEqual(calls.map((text) => `ko:${text}`));
    expect(translations.every((translation) => !translation.textContent.includes('QR Code Link to This Post')))
      .toBe(true);
    session.stop({notify: false});
  });

  it('keeps Amazon review translations outside a collapsed card in paragraph order', async () => {
    document.head.innerHTML = `
      <style>
        [data-a-card-type="basic"] { overflow: hidden; }
      </style>
    `;
    document.body.innerHTML = `
      <div data-hook="reviewContainer">
        <div data-hook="reviewText">
          <div data-a-card-type="basic" class="peek-expand">
            <div class="a-cardui-body">
              <div class="a-reactive-container" style="height:80px">
                <div>
                  <div data-hook="reviewRichContentContainer" lang="en-US">
                    <p id="review-body-first">I absolutely love this bento box! It is the perfect size for packing lunches.</p>
                    <p id="review-body-second">The compartments keep snacks, fruit, and sandwiches organized and fresh.</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div data-hook="reviewActions"></div>
      </div>
    `;
    const card = document.querySelector('[data-a-card-type="basic"]');
    const reviewBodies = Array.from(document.querySelectorAll('[data-hook="reviewRichContentContainer"] p'));
    const originalReviews = reviewBodies.map((reviewBody) => reviewBody.textContent);
    const calls = [];
    const session = new PageSession({
      generation: 604,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          if (text === originalReviews[0]) await wait(20);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      const translations = Array.from(document.querySelectorAll('translight-translation'));
      expect(calls).toEqual(originalReviews);
      expect(translations.map((translation) => translation.textContent)).toEqual(
        originalReviews.map((review) => `ko:${review}`)
      );
      expect(translations.every((translation) => translation.parentElement === card.parentElement)).toBe(true);
      expect(translations[0].previousElementSibling).toBe(card);
      expect(translations[1].previousElementSibling).toBe(translations[0]);
    } finally {
      session.stop({notify: false});
      document.head.innerHTML = '';
    }

    expect(reviewBodies.map((reviewBody) => reviewBody.textContent)).toEqual(originalReviews);
    expect(document.querySelector('translight-translation')).toBeNull();
  });

  it('keeps Amazon fallback review translations before a collapsed card in paragraph order', async () => {
    document.head.innerHTML = `
      <style>
        [data-a-card-type="basic"] { overflow: hidden; }
      </style>
    `;
    document.body.innerHTML = `
      <div data-hook="reviewContainer">
        <div data-hook="reviewText">
          <div data-a-card-type="basic" class="peek-expand">
            <div class="a-cardui-body">
              <div class="a-reactive-container" style="height:80px">
                <div>
                  <div data-hook="reviewRichContentContainer" lang="en-US">
                    <p id="review-body-first"><span>First review paragraph.</span><span>More first paragraph.</span></p>
                    <p id="review-body-second"><span>Second review paragraph.</span><span>More second paragraph.</span></p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
    const card = document.querySelector('[data-a-card-type="basic"]');
    const reviewBodies = Array.from(document.querySelectorAll('[data-hook="reviewRichContentContainer"] p'));
    const originalReviews = reviewBodies.map((reviewBody) => reviewBody.textContent);
    const translatedReviews = ['가', '나'];
    const calls = [];
    const session = new PageSession({
      generation: 605,
      document,
      settings: {
        translatePageTitle: false,
        translationMode: TRANSLATION_MODES.TRANSLATION_ORIGINAL
      },
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          if (text === originalReviews[0]) await wait(20);
          return text === originalReviews[0] ? translatedReviews[0] : translatedReviews[1];
        }
      })
    });

    try {
      await session.start();

      let translations = Array.from(document.querySelectorAll('translight-translation'));
      expect(calls).toEqual(originalReviews);
      expect(translations.map((translation) => translation.textContent)).toEqual(translatedReviews);
      expect(translations.every((translation) => translation.parentElement === card.parentElement)).toBe(true);
      expect(translations[0].nextElementSibling).toBe(translations[1]);
      expect(translations[1].nextElementSibling).toBe(card);
      expect(reviewBodies.map((reviewBody) => reviewBody.textContent)).toEqual(originalReviews);

      session.applySettings({translationMode: TRANSLATION_MODES.ORIGINAL_TRANSLATION});
      translations = Array.from(document.querySelectorAll('translight-translation'));
      expect(translations.map((translation) => translation.textContent)).toEqual(translatedReviews);
      expect(translations[0].previousElementSibling).toBe(card);
      expect(translations[1].previousElementSibling).toBe(translations[0]);
    } finally {
      session.stop({notify: false});
      document.head.innerHTML = '';
    }

    expect(reviewBodies.map((reviewBody) => reviewBody.textContent)).toEqual(originalReviews);
    expect(document.querySelector('translight-translation')).toBeNull();
  });

  it('interleaves translations for blank-line paragraphs in a YouTube description', async () => {
    document.body.innerHTML = `
      <div id="description-inline-expander">
        <div id="expanded">
          <yt-attributed-string>
            <span class="ytAttributedStringHost ytAttributedStringWhiteSpacePreWrap">
              <span class="ytAttributedStringLinkInheritColor">First description paragraph.\n\nSecond description paragraph.\n\nThird description paragraph.</span>
            </span>
          </yt-attributed-string>
        </div>
      </div>
    `;
    const expanded = document.querySelector('#expanded');
    const originalDescription = expanded.textContent;
    const expectedTexts = [
      'First description paragraph.',
      'Second description paragraph.',
      'Third description paragraph.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 601,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();

    const segments = Array.from(expanded.querySelectorAll('[data-translight-segment="true"]'));
    const translations = Array.from(expanded.querySelectorAll('translight-translation'));
    expect(calls.sort()).toEqual(expectedTexts.sort());
    expect(translations.map((translation) => translation.textContent)).toEqual(
      expectedTexts.map((text) => `ko:${text}`)
    );
    expect(segments.every((segment) => segment.nextElementSibling?.matches('translight-translation')))
      .toBe(true);

    session.stop({notify: false});
    expect(expanded.textContent).toBe(originalDescription);
    expect(expanded.querySelector('translight-translation')).toBeNull();
    expect(expanded.querySelector('[data-translight-segment="true"]')).toBeNull();
  });

  it('interleaves translations for Booking property paragraphs across inline labels', async () => {
    document.body.innerHTML = `
      <div data-capla-component-boundary="b-property-web-property-page/PropertyDescriptionDesktop">
        <p data-testid="property-description" class="booking-property-description"><b>Prime Location:</b> OUTRIGGER Waikiki Beachcomber Hotel in Honolulu offers easy access to Waikiki Beach, a 3-minute walk away. Nearby attractions include Royal Hawaiian Shopping Center (984 feet) and Royal Hawaiian Theater (4-minute walk). Honolulu International Airport is 9.3 mi from the property.

<b>Exceptional Facilities:</b> Guests enjoy a swimming pool with stunning views, a sun terrace, and a family-friendly restaurant serving American cuisine. Additional amenities include a hot tub, fitness center, yoga classes, and film nights.

<b>Comfortable Accommodations:</b> Rooms feature air-conditioning, balconies with sea or city views, private bathrooms, and modern amenities such as tea and coffee makers, hairdryers, and free toiletries. Family rooms and sofa beds cater to all travelers.

<b>Dining Experience:</b> The on-site restaurant offers American cuisine with vegetarian and gluten-free options. Breakfast includes local specialties, warm dishes, and fresh fruits. A pool bar and coffee shop provide additional dining options.</p>
      </div>
    `;
    const description = document.querySelector('[data-testid="property-description"]');
    const originalDescription = description.textContent;
    const expectedTexts = [
      'Prime Location: OUTRIGGER Waikiki Beachcomber Hotel in Honolulu offers easy access to Waikiki Beach, a 3-minute walk away. Nearby attractions include Royal Hawaiian Shopping Center (984 feet) and Royal Hawaiian Theater (4-minute walk). Honolulu International Airport is 9.3 mi from the property.',
      'Exceptional Facilities: Guests enjoy a swimming pool with stunning views, a sun terrace, and a family-friendly restaurant serving American cuisine. Additional amenities include a hot tub, fitness center, yoga classes, and film nights.',
      'Comfortable Accommodations: Rooms feature air-conditioning, balconies with sea or city views, private bathrooms, and modern amenities such as tea and coffee makers, hairdryers, and free toiletries. Family rooms and sofa beds cater to all travelers.',
      'Dining Experience: The on-site restaurant offers American cuisine with vegetarian and gluten-free options. Breakfast includes local specialties, warm dishes, and fresh fruits. A pool bar and coffee shop provide additional dining options.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 608,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      const segments = Array.from(description.querySelectorAll('[data-translight-segment="true"]'));
      const translations = Array.from(description.querySelectorAll('translight-translation'));
      expect(calls).toEqual(expectedTexts);
      expect(translations.map((translation) => translation.textContent)).toEqual(
        expectedTexts.map((text) => `ko:${text}`)
      );
      expect(segments).toHaveLength(expectedTexts.length);
      expect(translations).toHaveLength(expectedTexts.length);
      expect(translations.every((translation) => translation.parentElement === description)).toBe(true);
      expect(segments.every((segment) =>
        segment.nextElementSibling?.matches('translight-translation')
      )).toBe(true);
    } finally {
      session.stop({notify: false});
    }

    expect(description.textContent).toBe(originalDescription);
    expect(description.querySelector('[data-translight-segment="true"]')).toBeNull();
    expect(description.querySelector('translight-translation')).toBeNull();
  });

  it('keeps nested inline residual paragraphs across a session restart', async () => {
    document.body.innerHTML = '<p id="description">This introduction explains the hotel location.<span><b>Facilities: </b>Guests can use the hotel swimming pool.\n\n<b>Rooms: </b>Each room has a balcony with sea views.</span> This final note explains the cancellation policy.</p>';
    const description = document.querySelector('#description');
    const originalDescription = description.innerHTML;
    const expectedTexts = [
      'This introduction explains the hotel location.',
      'Facilities: Guests can use the hotel swimming pool.',
      'Rooms: Each room has a balcony with sea views.',
      'This final note explains the cancellation policy.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 609,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });
    const expectRendered = () => {
      const segments = Array.from(description.querySelectorAll(SEGMENT_SELECTOR));
      const translations = Array.from(description.querySelectorAll('translight-translation'));
      expect(segments.map((segment) => segment.textContent.trim())).toEqual(expectedTexts);
      expect(translations.map((translation) => translation.textContent.replace(/^ko:/, '').trim()))
        .toEqual(expectedTexts);
      expect(segments).toHaveLength(expectedTexts.length);
      expect(translations).toHaveLength(expectedTexts.length);
      expect(segments.every((segment) =>
        segment.nextElementSibling?.matches('translight-translation')
      )).toBe(true);
    };

    try {
      await session.start();
      expect(calls).toEqual(expectedTexts);
      expectRendered();

      session.stop({notify: false});
      expect(description.innerHTML).toBe(originalDescription);
      expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
      expect(description.querySelector('translight-translation')).toBeNull();

      await session.start();
      expectRendered();
      expect(calls).toEqual(expectedTexts);
    } finally {
      session.stop({notify: false});
    }

    expect(description.innerHTML).toBe(originalDescription);
    expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
    expect(description.querySelector('translight-translation')).toBeNull();
  });

  it('keeps partially split nested inline labels across a session restart', async () => {
    document.body.innerHTML = '<p id="description">Opening hotel description has enough English words. <span><b>Facilities: </b>Guests can use the hotel swimming pool.\n\nGuests can also use the hotel spa. <b>Rooms: </b>Each room has a balcony with sea views.</span> Final cancellation policy has enough English words.</p>';
    const description = document.querySelector('#description');
    const originalDescription = description.innerHTML;
    const expectedTexts = [
      'Opening hotel description has enough English words.',
      'Facilities: Guests can use the hotel swimming pool.',
      'Guests can also use the hotel spa. Rooms: Each room has a balcony with sea views.',
      'Final cancellation policy has enough English words.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 610,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });
    const expectRendered = () => {
      const segments = Array.from(description.querySelectorAll(SEGMENT_SELECTOR));
      const translations = Array.from(description.querySelectorAll('translight-translation'));
      expect(segments.map((segment) => segment.textContent.trim())).toEqual(expectedTexts);
      expect(translations.map((translation) => translation.textContent.replace(/^ko:/, '').trim()))
        .toEqual(expectedTexts);
      expect(segments).toHaveLength(expectedTexts.length);
      expect(translations).toHaveLength(expectedTexts.length);
      expect(segments.every((segment) =>
        segment.nextElementSibling?.matches('translight-translation')
      )).toBe(true);
    };

    try {
      await session.start();
      expect(calls).toEqual(expectedTexts);
      expectRendered();

      session.stop({notify: false});
      expect(description.innerHTML).toBe(originalDescription);
      expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
      expect(description.querySelector('translight-translation')).toBeNull();

      await session.start();
      expect(calls).toEqual(expectedTexts);
      expectRendered();
    } finally {
      session.stop({notify: false});
    }

    expect(description.innerHTML).toBe(originalDescription);
    expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
    expect(description.querySelector('translight-translation')).toBeNull();
  });

  it('cleans up ancestor and descendant newline segments across a session restart', async () => {
    document.body.innerHTML = '<p id="description">Opening hotel description has enough English words.\n\n<b>Facilities: </b><span>Guests can use the hotel swimming pool.\n\nGuests can also use the hotel spa.</span> Final cancellation policy has enough English words.</p>';
    const description = document.querySelector('#description');
    const originalDescription = description.innerHTML;
    const expectedTexts = [
      'Opening hotel description has enough English words.',
      'Facilities:',
      'Guests can use the hotel swimming pool.',
      'Guests can also use the hotel spa.',
      'Final cancellation policy has enough English words.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 611,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });
    const expectRendered = () => {
      const segments = Array.from(description.querySelectorAll(SEGMENT_SELECTOR));
      const translations = Array.from(description.querySelectorAll('translight-translation'));
      expect(segments.map((segment) => segment.textContent.trim())).toEqual(expectedTexts);
      expect(translations.map((translation) => translation.textContent.replace(/^ko:/, '').trim()))
        .toEqual(expectedTexts);
      expect(segments).toHaveLength(expectedTexts.length);
      expect(translations).toHaveLength(expectedTexts.length);
      expect(segments.every((segment) =>
        segment.querySelector(SEGMENT_SELECTOR) === null &&
        segment.nextElementSibling?.matches('translight-translation')
      )).toBe(true);
    };

    try {
      await session.start();
      expect(calls).toEqual(expectedTexts);
      expectRendered();

      session.stop({notify: false});
      expect(description.innerHTML).toBe(originalDescription);
      expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
      expect(description.querySelector('translight-translation')).toBeNull();

      await session.start();
      expect(calls).toEqual(expectedTexts);
      expectRendered();
    } finally {
      session.stop({notify: false});
    }

    expect(description.innerHTML).toBe(originalDescription);
    expect(description.querySelector(SEGMENT_SELECTOR)).toBeNull();
    expect(description.querySelector('translight-translation')).toBeNull();
  });

  it('keeps Goodreads translations after source paragraphs through nested inline wrappers', async () => {
    document.body.innerHTML = '<div id="review-text"><span class="outer-one">Introductory outer text has enough English words.<span class="outer-two">Introductory inner text has enough English words.<span class="Formatted">First review paragraph has enough English text.<br><br>Second review paragraph has enough English text.</span>Concluding inner text has enough English words.</span>Concluding outer text has enough English words.</span></div>';
    const reviewText = document.querySelector('#review-text');
    const originalReview = reviewText.textContent;
    const expectedTexts = [
      'Introductory outer text has enough English words.',
      'Introductory inner text has enough English words.',
      'First review paragraph has enough English text.',
      'Second review paragraph has enough English text.',
      'Concluding inner text has enough English words.',
      'Concluding outer text has enough English words.'
    ];
    const calls = [];
    const session = new PageSession({
      generation: 607,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      const segments = Array.from(reviewText.querySelectorAll(SEGMENT_SELECTOR));
      const translations = Array.from(reviewText.querySelectorAll('translight-translation'));
      expect(calls.sort()).toEqual([...expectedTexts].sort());
      expect(segments.map((segment) => segment.textContent.trim())).toEqual(expectedTexts);
      expect(translations.map((translation) => translation.textContent.replace(/^ko:/, '').trim()))
        .toEqual(expectedTexts);
      expect(segments.every((segment) =>
        segment.nextElementSibling?.matches('translight-translation')
      )).toBe(true);
    } finally {
      session.stop({notify: false});
    }

    expect(reviewText.textContent).toBe(originalReview);
    expect(reviewText.querySelector(SEGMENT_SELECTOR)).toBeNull();
    expect(reviewText.querySelector('translight-translation')).toBeNull();
  });

  it('places a YouTube comment translation after the original comment', async () => {
    document.body.innerHTML = `
      <div id="main" style="display:flex; flex-direction:column">
        <div id="header"></div>
        <ytd-expander id="expander">
          <div id="content">
            <yt-pdg-comment-chip-renderer id="paid-comment-chip" hidden>
              <div id="comment-chip-container"></div>
            </yt-pdg-comment-chip-renderer>
            <yt-attributed-string id="content-text">
              <span class="ytAttributedStringHost ytAttributedStringWhiteSpacePreWrap">
                China is an incredibly beautiful country. And your videos are simply wonderful!
              </span>
            </yt-attributed-string>
          </div>
        </ytd-expander>
        <div id="actions"></div>
      </div>
    `;
    const comment = document.querySelector('#content-text');
    const originalComment = comment.textContent.trim();
    const calls = [];
    const session = new PageSession({
      generation: 602,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      const translation = document.querySelector('translight-translation');
      expect(calls).toEqual([originalComment]);
      expect(translation).not.toBeNull();
      expect(Boolean(comment.compareDocumentPosition(translation) & Node.DOCUMENT_POSITION_FOLLOWING))
        .toBe(true);
    } finally {
      session.stop({notify: false});
    }

    expect(comment.textContent.trim()).toBe(originalComment);
    expect(document.querySelector('translight-translation')).toBeNull();
  });

  it('does not send a standalone YouTube comment handle to the provider', async () => {
    document.body.innerHTML = `
      <div id="comment-main">
        <div id="author">
          <div id="handle">@dreyaleigh</div>
          <span>11개월 전</span>
        </div>
        <div id="content">WOW. The intro preview shots are remarkable!</div>
      </div>
    `;
    const handle = document.querySelector('#handle');
    const comment = document.querySelector('#content');
    const calls = [];
    const session = new PageSession({
      generation: 603,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();

      expect(calls).toEqual([comment.textContent]);
      expect(handle.textContent).toBe('@dreyaleigh');
      expect(document.querySelectorAll('translight-translation')).toHaveLength(1);
    } finally {
      session.stop({notify: false});
    }
  });

  it('skips a document with no translatable blocks', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = '<p>한국어 문서는 이미 대상 언어로 작성되어 있습니다.</p>';
    let calls = 0;
    let providerChecks = 0;
    const statuses = [];
    const session = new PageSession({
      generation: 11,
      document,
      provider: {
        getModelState: async () => {
          providerChecks += 1;
          return 'Available';
        },
        prepare: async () => {
          providerChecks += 1;
        },
        translate: async (text) => {
          calls += 1;
          return `ko:${text}`;
        },
        cancel: () => {},
        close: () => {}
      },
      sendStatus: (status) => statuses.push(status)
    });

    await session.start();

    expect(calls).toBe(0);
    expect(providerChecks).toBe(0);
    expect(document.querySelector('p').textContent).toBe('한국어 문서는 이미 대상 언어로 작성되어 있습니다.');
    expect(document.querySelector('translight-translation')).toBeNull();
    expect(statuses.at(-1)).toMatchObject({status: 'SKIPPED', reason: 'TARGET_LANGUAGE'});
    document.documentElement.removeAttribute('lang');
    session.stop({notify: false});
  });

  it('waits for English content after an initially Korean-only page', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = '<p>처음에는 한국어 콘텐츠만 있습니다.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 113,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    expect(calls).toEqual([]);

    const added = document.createElement('p');
    added.textContent = 'A new English post arrived after the first route.';
    document.body.appendChild(added);
    await wait(180);

    expect(calls).toEqual(['A new English post arrived after the first route.']);
    expect(added.nextElementSibling?.textContent)
      .toBe('ko:A new English post arrived after the first route.');
    session.stop({notify: false});
    document.documentElement.removeAttribute('lang');
  });

  it('reuses a real Dummy provider when the first English block arrives in watch-only mode', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = '<p>처음에는 한국어 콘텐츠만 있습니다.</p>';
    const provider = new DummyTranslateProvider({delayMs: 0});
    const prepare = vi.spyOn(provider, 'prepare');
    const session = new PageSession({
      generation: 1131,
      document,
      settings: {translatePageTitle: false},
      provider
    });

    await session.start();
    expect(session.watchOnly).toBe(true);

    const added = document.createElement('p');
    added.textContent = 'The first English block arrived after watch-only startup.';
    document.body.appendChild(added);
    await wait(180);

    expect(added.nextElementSibling?.textContent)
      .toBe('ko:The first English block arrived after watch-only startup.');
    const second = document.createElement('p');
    second.textContent = 'The second English block arrived without a restart.';
    document.body.appendChild(second);
    await wait(180);

    expect(second.nextElementSibling?.textContent)
      .toBe('ko:The second English block arrived without a restart.');
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await provider.getModelState()).toBe(MODEL_STATE.AVAILABLE);
    session.stop({notify: false});
    expect(await provider.getModelState()).toBe(MODEL_STATE.UNAVAILABLE);
    document.documentElement.removeAttribute('lang');
  });

  it('does not restart model preparation for consecutive watch-only renders', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = '<p>처음에는 한국어 콘텐츠만 있습니다.</p>';
    let releaseModel;
    const modelReady = new Promise((resolve) => { releaseModel = resolve; });
    let modelChecks = 0;
    const calls = [];
    const session = new PageSession({
      generation: 114,
      document,
      settings: {translatePageTitle: false},
      provider: {
        getModelState: async () => {
          modelChecks += 1;
          return modelReady;
        },
        prepare: async () => {},
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        },
        cancel: () => {},
        close: () => {}
      }
    });

    await session.start();
    const first = document.createElement('p');
    first.textContent = 'The first post arrived.';
    document.body.appendChild(first);
    await wait(130);
    const second = document.createElement('p');
    second.textContent = 'The second post arrived right after it.';
    document.body.appendChild(second);
    await wait(130);

    expect(modelChecks).toBe(1);
    releaseModel('Available');
    await wait(180);
    expect(calls).toEqual(expect.arrayContaining([
      'The first post arrived.',
      'The second post arrived right after it.'
    ]));
    session.stop({notify: false});
    document.documentElement.removeAttribute('lang');
  });

  it('translates an English block when a SPA reveals it by changing attributes', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = '<p id="revealed" hidden>English content revealed later.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 115,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    document.querySelector('#revealed').hidden = false;
    await wait(220);

    expect(calls).toEqual(['English content revealed later.']);
    expect(document.querySelector('#revealed + translight-translation')?.textContent)
      .toBe('ko:English content revealed later.');
    session.stop({notify: false});
    document.documentElement.removeAttribute('lang');
  });

  it('drops all three late results while excluded and shows each latest source once on release', async () => {
    const texts = ['First story.', 'Second story.', 'Third story.'];
    document.body.innerHTML = '<main lang="en">' + texts.map((text) => `<p>${text}</p>`).join('') + '</main>';
    const sources = [...document.querySelectorAll('p')];
    const late = Promise.withResolvers();
    const translate = vi.fn(async (text) => {
      await late.promise;
      return `번역 ${text}`;
    });
    const session = new PageSession({
      generation: 74, document, observe: true, settings: {translatePageTitle: false},
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(translate).toHaveBeenCalledTimes(3);
      const insert = vi.spyOn(session.renderer, 'insert');
      sources[0].hidden = true;
      sources[1].setAttribute('translate', 'no');
      sources[2].setAttribute('contenteditable', 'true');
      await vi.advanceTimersByTimeAsync(150);
      late.resolve();
      await run;
      await vi.advanceTimersByTimeAsync(500);
      expect(insert).not.toHaveBeenCalled();
      expect(document.querySelector('translight-translation')).toBeNull();

      sources[1].textContent = 'Latest story.';
      await vi.advanceTimersByTimeAsync(500);
      expect(translate).toHaveBeenCalledTimes(3);
      sources[0].hidden = false;
      sources[1].removeAttribute('translate');
      sources[2].removeAttribute('contenteditable');
      await vi.advanceTimersByTimeAsync(500);
      expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['번역 First story.', '번역 Latest story.', '번역 Third story.']);
      expect(translate).toHaveBeenCalledTimes(4);
      expect(insert).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      late.resolve();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rechecks ancestor language at cache application before observer delivery', async () => {
    document.body.innerHTML = '<main lang="en"><p>First story.</p></main>';
    const main = document.querySelector('main');
    const translate = vi.fn();
    const translationCache = new Map([['default\u0000First story.', '첫 기사']]);
    vi.spyOn(translationCache, 'get').mockImplementationOnce((key) => {
      main.lang = 'ko';
      return Map.prototype.get.call(translationCache, key);
    });
    const session = new PageSession({
      generation: 74, document, translationCache, settings: {translatePageTitle: false},
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      expect(session.translatedCount).toBe(0);
      expect(main.textContent).toBe('First story.');
      await vi.advanceTimersByTimeAsync(500);
      main.lang = 'en';
      await vi.advanceTimersByTimeAsync(500);
      expect(main.textContent).toBe('First story.첫 기사');
      expect(session.translatedCount).toBe(1);
      expect(translate).not.toHaveBeenCalled();
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each(['edit', 'OFF', 'route'])('rechecks a pending batch after %s before writing anything', async (action) => {
    const texts = ['First English story.', 'Second English story.', 'Third English story.'];
    document.body.innerHTML = texts.map((text) => `<p>${text}</p>`).join('');
    const [first, second] = document.querySelectorAll('p');
    const cache = new Map(texts.map((text) => [`default\u0000${text}`, `번역 ${text}`]));
    const completed = [];
    const session = new PageSession({
      generation: 83, document, translationCache: cache, provider: makeProvider(),
      settings: {translatePageTitle: false},
      sendStatus: ({status, translatedCount}) => {
        if (status === 'ACTIVE') completed.push(translatedCount);
      }
    });
    const inserted = [];
    const observer = new MutationObserver((records) => {
      for (const {addedNodes} of records) {
        for (const node of addedNodes) {
          if (node.localName === 'translight-translation') inserted.push(node.textContent);
        }
      }
    });
    observer.observe(document.body, {childList: true});
    // The first two cache hits are ready before this microtask. Change the
    // site before the shared presentation runs, without an observer rescan.
    vi.spyOn(cache, 'get').mockImplementation((key) => {
      if (key.endsWith(texts[2])) queueMicrotask(() => {
        if (action === 'OFF') session.stop();
        if (action === 'route') {
          session.beginRouteChange({routeGeneration: 1});
          document.body.innerHTML = '<p>New route story.</p>';
          session.applyRouteDecision({routeGeneration: 1, continueTranslation: true});
        }
        if (action === 'edit') {
          first.textContent = 'Latest story.';
          second.hidden = true;
        }
      });
      return Map.prototype.get.call(cache, key);
    });
    try {
      await session.start();
      const expected = {edit: ['번역 Third English story.'], OFF: [], route: ['ko:New route story.']};
      expect(inserted).toEqual(expected[action]);
      expect(completed).toEqual(action === 'OFF' ? [] : [1]);
    } finally {
      observer.disconnect();
      cache.get.mockRestore();
      session.stop({notify: false});
    }
  });

  it.each(Object.values(TRANSLATION_MODES))('retires and restores live sources and short fallbacks in %s', async (translationMode) => {
    const markup = '<p>First story.</p><p>Read <em>this English</em> story.</p>';
    document.body.innerHTML = `<style>.closed { display: none; }</style><main lang="en">${markup}</main>`;
    const main = document.querySelector('main');
    const [source, fallback] = main.querySelectorAll('p');
    const translate = vi.fn(async (text) => text === 'First story.' ? '첫 번째 기사입니다.' : '글');
    const session = new PageSession({
      generation: 74, document, settings: {translationMode, translatePageTitle: false},
      provider: makeProvider({translate})
    });
    const check = () => {
      const expected = {
        'original-translation': ['First story.', '첫 번째 기사입니다.', 'Read this English story.', '글'],
        'translation-original': ['첫 번째 기사입니다.', 'First story.', '글', 'Read this English story.'],
        'translation-only': ['첫 번째 기사입니다.', 'Read this English story.', '글']
      }[translationMode];
      expect([...main.children].map((node) => node.textContent)).toEqual(expected);
      expect(fallback.hasAttribute('data-translight-original-hidden')).toBe(translationMode === 'translation-only');
      expect(vi.getTimerCount()).toBe(0);
    };
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      check();
      source.style.display = 'none';
      await vi.advanceTimersByTimeAsync(500);
      expect(source.textContent).toBe('First story.');
      expect(session.renderer.hasRecord(source)).toBe(false);
      expect(session.renderer.hasRecord(fallback)).toBe(true);
      expect(main.textContent).not.toContain('첫 번째 기사입니다.');
      source.removeAttribute('style');
      await vi.advanceTimersByTimeAsync(500);
      check();

      for (const [attribute, value] of [
        ['class', 'closed'], ['lang', 'ko'], ['translate', 'no'], ['contenteditable', 'true'], ['aria-hidden', 'true']
      ]) {
        main.setAttribute(attribute, value);
        await vi.advanceTimersByTimeAsync(500);
        expect(main.innerHTML).toBe(markup);
        if (attribute === 'lang') main.lang = 'en';
        else main.removeAttribute(attribute);
        await vi.advanceTimersByTimeAsync(500);
        check();
      }
      fallback.className = 'closed';
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.hasRecord(fallback)).toBe(false);
      expect(main.textContent).not.toContain('글');
      fallback.removeAttribute('class');
      await vi.advanceTimersByTimeAsync(500);
      check();
      main.lang = 'en-US';
      await vi.advanceTimersByTimeAsync(500);
      check();
      expect(translate).toHaveBeenCalledTimes(2);
      main.hidden = true;
      await vi.advanceTimersByTimeAsync(0);
      session.stop();
      expect(main.innerHTML).toBe(markup);
      expect(vi.getTimerCount()).toBe(0);
      main.hidden = false;
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      check();
      expect(translate).toHaveBeenCalledTimes(2);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([80, 160])('bounds visibility checks across %i styled sources', async (count) => {
    document.body.innerHTML = '<main lang="en">' + Array.from({length: count}, (_, index) =>
      `<p style="display: block;">English story ${index}.</p>`).join('') + '</main>';
    const main = document.querySelector('main');
    const sources = [...main.children];
    const translate = vi.fn(async () => '기사');
    const session = new PageSession({
      generation: 74, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    const spies = [];
    const track = (...args) => {
      const spy = vi.spyOn(...args);
      spies.push(spy);
      return spy;
    };
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      const collect = track(session, 'collectBlocks');
      const insert = track(session.renderer, 'insert');
      const recover = track(session.renderer, 'getRecoveryState');
      const styles = track(window, 'getComputedStyle');
      const children = track(Node.prototype, 'childNodes', 'get');
      const queries = track(Element.prototype, 'querySelectorAll');
      const timers = track(globalThis, 'setTimeout');
      const attributes = track(Element.prototype, 'getAttribute');
      for (const [index, source] of sources.entries()) {
        source.style.color = 'red';
        main.style.transform = `translateX(${index}px)`;
        await Promise.resolve();
      }
      await vi.advanceTimersByTimeAsync(500);
      const styleReads = attributes.mock.calls.filter(([name]) => name === 'style').length;
      expect(styleReads).toBeGreaterThanOrEqual(2 * count);
      expect(styleReads).toBeLessThanOrEqual(4 * count);
      expect(collect).not.toHaveBeenCalled();
      expect(queries).not.toHaveBeenCalled();
      expect(children).not.toHaveBeenCalled();
      expect(styles).not.toHaveBeenCalled();
      expect(timers).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
      expect(recover).not.toHaveBeenCalled();

      // A real change must inspect only the affected source, even among many siblings.
      const source = sources[0];
      const previousTranslation = source.nextElementSibling;
      source.style.display = 'none';
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.records.size).toBe(count - 1);
      source.style.display = 'block';
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.records.size).toBe(count);
      expect(collect.mock.calls.map(([root]) => root)).toEqual([source, source]);
      expect(queries.mock.contexts.every((root) => root === source || root === previousTranslation)).toBe(true);
      expect(queries.mock.calls.length).toBeLessThanOrEqual(10);
      expect(children.mock.calls.length).toBeLessThanOrEqual(12);
      expect(styles.mock.calls.length).toBeLessThanOrEqual(30);
      expect(timers.mock.calls.length).toBeLessThanOrEqual(2);
      expect(recover).not.toHaveBeenCalled();
      expect(insert).toHaveBeenCalledTimes(1);
      expect(translate).toHaveBeenCalledTimes(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      for (const spy of spies) spy.mockRestore();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('ignores its own grid fallback display while detecting a site class that hides the same source', async () => {
    document.body.innerHTML = `
      <style>.card { display: flex; } .card.closed { display: none; }</style>
      <main style="display:grid;grid-template-columns:1fr" lang="en">
        <div class="card"><span>First</span><span>English</span><span>story</span></div>
      </main>`;
    const source = document.querySelector('.card');
    const session = new PageSession({
      generation: 74, document, settings: {translationMode: 'translation-only', translatePageTitle: false},
      provider: makeProvider({translate: async () => '기사'})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const collect = vi.spyOn(session, 'collectBlocks');
      await vi.advanceTimersByTimeAsync(500);
      expect(source.querySelector('translight-translation')?.textContent).toBe('기사');
      expect(collect).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      source.classList.add('closed');
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelector('translight-translation')).toBeNull();
      expect(source.style.display).toBe('');
      source.classList.remove('closed');
      await vi.advanceTimersByTimeAsync(500);
      expect(source.querySelector('translight-translation')?.textContent).toBe('기사');
      expect(collect).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rechecks every live linked source when the containing cell language changes', async () => {
    const markup = '<a>First story.</a> <a>Second story.</a>';
    document.body.innerHTML = `<table><tbody><tr><td lang="en">${markup}</td></tr></tbody></table>`;
    const cell = document.querySelector('td');
    const session = new PageSession({
      generation: 74, document, settings: {translatePageTitle: false}, provider: makeProvider()
    });
    vi.useFakeTimers();
    try {
      await session.start();
      expect(cell.querySelectorAll('translight-translation')).toHaveLength(2);
      cell.lang = 'ko';
      await vi.advanceTimersByTimeAsync(500);
      expect(cell.innerHTML).toBe(markup);
      cell.lang = 'en';
      await vi.advanceTimersByTimeAsync(500);
      expect(cell.querySelectorAll('translight-translation')).toHaveLength(2);
      cell.hidden = true;
      await vi.advanceTimersByTimeAsync(500);
      expect(cell.innerHTML).toBe(markup);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('recollects the containing paragraph when all its inline text becomes eligible again', async () => {
    document.body.innerHTML = '<p><em>First story.</em></p>';
    const inline = document.querySelector('em');
    const session = new PageSession({
      generation: 74, document, settings: {translatePageTitle: false}, provider: makeProvider()
    });
    vi.useFakeTimers();
    try {
      await session.start();
      inline.setAttribute('translate', 'no');
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelector('translight-translation')).toBeNull();
      inline.textContent = 'Latest story.';
      await vi.advanceTimersByTimeAsync(500);
      inline.removeAttribute('translate');
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelector('translight-translation')?.textContent).toBe('ko:Latest story.');
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('removes and restores visually hidden sources when inline clipping changes', async () => {
    const hidden = 'position:absolute;width:1px;height:1px;overflow:hidden';
    document.body.innerHTML = `<main lang="en"><p>First story.</p><p style="${hidden}">Second story.</p></main>`;
    const [first, second] = document.querySelectorAll('p');
    const translate = vi.fn(async (text) => text === 'First story.' ? '첫 기사' : '다음 기사');
    const session = new PageSession({
      generation: 74, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    const translations = () => [...document.querySelectorAll('translight-translation')].map((node) => node.textContent);
    vi.useFakeTimers();
    try {
      await session.start();
      expect(translations()).toEqual(['첫 기사']);
      const insert = vi.spyOn(session.renderer, 'insert');
      first.style.cssText = hidden;
      await vi.advanceTimersByTimeAsync(500);
      expect(translations()).toEqual([]);
      first.removeAttribute('style');
      second.style.overflow = 'visible';
      await vi.advanceTimersByTimeAsync(500);
      expect(translations()).toEqual(['첫 기사', '다음 기사']);
      expect(insert).toHaveBeenCalledTimes(2);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([null, ''])('rediscovers an unreported old style when Chrome now returns %j', async (current) => {
    document.body.innerHTML = '<p>First story.</p>';
    const source = document.querySelector('p');
    source.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden';
    const session = new PageSession({
      generation: 74, document, settings: {translatePageTitle: false}, provider: makeProvider()
    });
    vi.useFakeTimers();
    // Chrome delivered null for the old style set via CSSOM before observation.
    const oldValue = vi.spyOn(MutationRecord.prototype, 'oldValue', 'get').mockReturnValue(null);
    try {
      await session.start();
      expect(session.watchOnly).toBe(true);
      if (current === null) source.removeAttribute('style');
      else source.setAttribute('style', current);
      await vi.advanceTimersByTimeAsync(500);
      expect(document.querySelector('translight-translation')?.textContent).toBe('ko:First story.');
      expect(session.translatedCount).toBe(1);
    } finally {
      oldValue.mockRestore();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('drops late results from the previous route and reuses the prepared provider', async () => {
    document.body.innerHTML = '<p id="old">Old route content.</p>';
    const resolvers = new Map();
    let prepareCalls = 0;
    const calls = [];
    const session = new PageSession({
      generation: 116,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        prepare: async () => { prepareCalls += 1; },
        translate: (text) => {
          calls.push(text);
          if (text === 'Old route content.') {
            return new Promise((resolve) => resolvers.set(text, resolve));
          }
          return Promise.resolve(`ko:${text}`);
        }
      })
    });

    const run = session.start();
    await wait(20);
    expect(calls).toEqual(['Old route content.']);

    expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
    expect(session.applyRouteDecision({
      routeGeneration: 1,
      continueTranslation: true
    })).toBe(true);
    resolvers.get('Old route content.')('ko:Old route content.');
    document.querySelector('#old').remove();
    const next = document.createElement('p');
    next.id = 'next';
    next.textContent = 'New route content.';
    document.body.appendChild(next);

    await wait(260);
    expect(prepareCalls).toBe(1);
    expect(calls).toEqual(['Old route content.', 'New route content.']);
    expect(document.querySelector('#old + translight-translation')).toBeNull();
    expect(document.querySelector('#next + translight-translation')?.textContent)
      .toBe('ko:New route content.');
    session.stop({notify: false});
    await run;
  });

  it('finds translated blocks after a route replaces the body', async () => {
    document.body.innerHTML = '<p>Initial route content.</p>';
    const session = new PageSession({
      generation: 117,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    await session.start();
    expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
    expect(session.applyRouteDecision({routeGeneration: 1, continueTranslation: true})).toBe(true);

    const replacement = document.createElement('body');
    replacement.innerHTML = '<main><p>Content rendered by the next route.</p></main>';
    document.documentElement.replaceChild(replacement, document.body);
    await wait(260);

    expect(document.querySelector('main p + translight-translation')?.textContent)
      .toBe('ko:Content rendered by the next route.');
    session.stop({notify: false});
  });

  it('does not repeat unchanged route settle scans during back-forward cycles', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p>Stable route content.</p>';
    const session = new PageSession({
      generation: 120,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });
    const collectSpy = vi.spyOn(session, 'collectBlocks');

    try {
      await session.start();
      expect(collectSpy).toHaveBeenCalledTimes(2);

      for (let routeGeneration = 1; routeGeneration <= 8; routeGeneration += 1) {
        expect(session.beginRouteChange({routeGeneration})).toBe(true);
        expect(session.applyRouteDecision({
          routeGeneration,
          continueTranslation: true
        })).toBe(true);

        await vi.advanceTimersByTimeAsync(100);
        await vi.advanceTimersByTimeAsync(400);
      }

      expect(collectSpy).toHaveBeenCalledTimes(2 + 8);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rechecks a route candidate revealed by an unobserved style change', async () => {
    vi.useFakeTimers();
    document.body.innerHTML = `
      <p id="seed">The initial route content keeps the session active.</p>
      <p id="late" style="display: none">The late route content becomes visible after the first settle scan.</p>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 121,
      document,
      settings: {translatePageTitle: false},
      observe: false,
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();
      expect(calls).not.toContain('The late route content becomes visible after the first settle scan.');

      expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
      expect(session.applyRouteDecision({
        routeGeneration: 1,
        continueTranslation: true
      })).toBe(true);

      await vi.advanceTimersByTimeAsync(100);
      document.querySelector('#late').style.display = 'block';
      await vi.advanceTimersByTimeAsync(400);

      expect(calls).toContain('The late route content becomes visible after the first settle scan.');
      expect(document.querySelector('#late + translight-translation')?.textContent)
        .toBe('ko:The late route content becomes visible after the first settle scan.');
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([128, 129])('does not drop an independent hidden route candidate at the visibility limit (%i)', async (candidateCount) => {
    vi.useFakeTimers();
    document.body.innerHTML = '<p id="seed">The initial route content keeps the session active.</p>' +
      Array.from({length: candidateCount}, (_, index) =>
        `<p class="late" hidden>Late independent paragraph ${index} becomes visible.</p>`
      ).join('');
    const calls = [];
    const session = new PageSession({
      generation: 124 + candidateCount,
      document,
      settings: {translatePageTitle: false},
      observe: false,
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    try {
      await session.start();
      expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
      expect(session.applyRouteDecision({
        routeGeneration: 1,
        continueTranslation: true
      })).toBe(true);

      await vi.advanceTimersByTimeAsync(100);
      expect(session.routeVisibilityCandidates.size).toBe(128);
      expect(session.routeVisibilityOverflow).toBe(candidateCount > 128);

      document.querySelectorAll('.late').forEach((element) => { element.hidden = false; });
      await vi.advanceTimersByTimeAsync(400);

      expect(calls.filter((text) => text.startsWith('Late independent paragraph')))
        .toHaveLength(candidateCount);
      expect(document.querySelectorAll('.late + translight-translation'))
        .toHaveLength(candidateCount);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('does not let a previous route title result overwrite the next title', async () => {
    document.title = 'Old route title';
    document.body.innerHTML = '<p>Old route body.</p>';
    const resolvers = [];
    const calls = [];
    const session = new PageSession({
      generation: 118,
      document,
      settings: {translatePageTitle: true},
      provider: makeProvider({
        translate: (text) => {
          calls.push(text);
          if (text === 'Old route title') {
            return new Promise((resolve) => resolvers.push(resolve));
          }
          return Promise.resolve(`ko:${text}`);
        }
      })
    });

    const run = session.start();
    await wait(20);
    expect(calls).toEqual(['Old route title']);
    expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
    expect(session.applyRouteDecision({routeGeneration: 1, continueTranslation: true})).toBe(true);
    resolvers[0]('ko:Old route title');
    document.title = 'New route title';
    document.body.innerHTML = '<p>New route body.</p>';

    await wait(260);
    expect(document.title).toBe('ko:New route title');
    expect(document.body.textContent).toContain('New route body.');
    expect(document.body.textContent).not.toContain('ko:Old route title');
    expect(calls).toEqual(expect.arrayContaining(['Old route title', 'New route title', 'New route body.']));
    session.stop({notify: false});
    await run;
  });

  it.each([true, false])('guards route changes during a cache lookup (hit=%s)', async (hit) => {
    document.body.innerHTML = '<p id="old">Cached old route.</p>';
    const cached = new Map([['default\u0000Cached old route.', 'ko:Cached old route.']]);
    let session;
    let triggered = false;
    class RouteChangingCache extends Map {
      has(key) {
        if (!triggered && key === 'default\u0000Cached old route.') {
          triggered = true;
          session.beginRouteChange({routeGeneration: 1});
          document.body.innerHTML = '<p id="new">Cached new route.</p>';
          session.applyRouteDecision({routeGeneration: 1, continueTranslation: true});
        }
        return super.has(key);
      }
    }
    const translationCache = new RouteChangingCache(hit ? cached : []);
    const calls = [];
    session = new PageSession({
      generation: 119,
      document,
      settings: {translatePageTitle: false},
      translationCache,
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    await wait(220);
    expect(calls).toEqual(['Cached new route.']);
    expect(document.querySelector('#old + translight-translation')).toBeNull();
    expect(document.querySelector('#new + translight-translation')?.textContent)
      .toBe('ko:Cached new route.');
    session.stop({notify: false});
  });

  it('translates English content on a page whose UI declares Korean', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = `
      <nav><a href="#">홈</a><a href="#">알림</a></nav>
      <div lang="ko"><p id="ui">로그인하고 설정을 확인하세요.</p></div>
      <main>
        <article>
          <h1 id="post-title">Why this community keeps growing</h1>
          <p id="post">This is an English post written by a community member.</p>
          <p id="comment">The comments are also written in English.</p>
        </article>
      </main>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 111,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();

    expect(calls).toEqual([
      'Why this community keeps growing',
      'This is an English post written by a community member.',
      'The comments are also written in English.'
    ]);
    expect(document.querySelector('#ui translight-translation')).toBeNull();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(3);
    session.stop();
    document.documentElement.removeAttribute('lang');
  });

  it('translates an English title without trusting the root language', async () => {
    document.documentElement.lang = 'ko-KR';
    document.title = 'An English title for a post';
    document.body.innerHTML = '<p>한국어 본문이 있는 페이지입니다.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 112,
      document,
      settings: {translatePageTitle: true},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();

    expect(calls).toEqual(['An English title for a post']);
    expect(document.title).toBe('ko:An English title for a post');
    expect(document.querySelectorAll('translight-translation')).toHaveLength(0);
    session.stop();
    document.documentElement.removeAttribute('lang');
  });

  it('creates the default provider with the session target language', () => {
    const session = new PageSession({
      generation: 12,
      document,
      settings: {targetLanguage: 'ko'}
    });

    expect(session.provider.targetLanguage).toBe('ko');
    expect(session.provider.pair).toBe('en:ko');
    session.stop({notify: false});
  });

  it('translates table cells and rechecks cells whose text changes', async () => {
    document.body.innerHTML = `
      <article>
        <p>Article introduction.</p>
        <table><tbody><tr><td id="cell">Original cell.</td></tr></tbody></table>
        <pre>const keepThisCode = true;</pre>
      </article>
    `;
    const session = new PageSession({
      generation: 13,
      document,
      provider: makeProvider()
    });

    await session.start();

    expect(document.querySelector('#cell translight-translation')?.textContent).toBe('ko:Original cell.');
    expect(document.querySelector('pre').textContent).toBe('const keepThisCode = true;');

    document.querySelector('#cell').firstChild.data = 'Changed cell.';
    await wait();
    expect(document.querySelector('#cell translight-translation')?.textContent).toBe('ko:Changed cell.');

    session.stop();
  });

  it('does not insert late results after cancellation', async () => {
    document.body.innerHTML = '<p>Pending paragraph.</p>';
    const resolvers = [];
    const session = new PageSession({
      generation: 2,
      document,
      provider: makeProvider({
        translate: () => new Promise((resolve) => resolvers.push(resolve))
      })
    });

    const run = session.start();
    await Promise.resolve();
    session.stop();
    for (const resolve of resolvers) resolve('Late translation');
    await run;

    expect(document.querySelector('translight-translation')).toBeNull();
    expect(document.querySelector('p').textContent).toBe('Pending paragraph.');
  });

  it('does not mutate mixed content before model availability is confirmed', async () => {
    document.body.innerHTML = '<div id="guide">First paragraph.<div><br></div>Second paragraph.</div>';
    const original = document.body.innerHTML;
    const statuses = [];
    const session = new PageSession({
      generation: 15,
      document,
      provider: {
        getModelState: async () => MODEL_STATE.UNAVAILABLE,
        prepare: async () => {},
        translate: async () => '번역',
        cancel: () => {},
        close: () => {}
      },
      sendStatus: (status) => statuses.push(status)
    });

    await session.start();

    expect(document.body.innerHTML).toBe(original);
    expect(document.querySelector('[data-translight-segment="true"]')).toBeNull();
    expect(statuses.at(-1)?.status).toBe('ERROR');
  });

  it.each([
    'First paragraph.\n\nSecond paragraph.',
    '<a>First</a> <a>Second</a><br><br>This is a long paragraph that can be translated.'
  ])('restores the exact source nodes after translating %s', async (html) => {
    document.body.innerHTML = `<div lang="en">${html}</div>`;
    const source = document.body.firstChild;
    const nodes = [...source.childNodes];
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider()
    });
    try {
      await session.start();
      expect(source.querySelectorAll('translight-translation')).toHaveLength(nodes.length === 1 ? 2 : 1);
    } finally {
      session.stop();
    }
    expect(source.innerHTML).toBe(html);
    expect(source.childNodes).toHaveLength(nodes.length);
    nodes.forEach((node, index) => expect(source.childNodes[index]).toBe(node));
  });

  it.each(Object.values(TRANSLATION_MODES))('keeps equal and out-of-order segments distinct in %s', async (translationMode) => {
    document.body.innerHTML = '<p lang="en">First paragraph.\n\nSecond paragraph.\n\nFirst paragraph.</p>';
    const source = document.body.firstChild;
    const original = source.firstChild;
    const first = Promise.withResolvers();
    const translate = vi.fn(async (text) => text === 'First paragraph.' ? first.promise : '두 번째 문단');
    const session = new PageSession({
      generation: 76, document, settings: {translationMode, translatePageTitle: false},
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(source.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(1);
      first.resolve('첫 번째 문단');
      await run;
      await vi.advanceTimersByTimeAsync(500);
      const wrappers = [...source.querySelectorAll(SEGMENT_SELECTOR)];
      const labels = [...source.querySelectorAll('translight-translation')];
      const visible = translationMode === TRANSLATION_MODES.ORIGINAL_TRANSLATION ? labels : wrappers;
      expect(visible.map((node) => node.textContent)).toEqual(['첫 번째 문단', '두 번째 문단', '첫 번째 문단']);
      expect(new Set(wrappers.map((node) => node.dataset.translightSourceId)).size).toBe(3);
      expect(labels).toHaveLength(translationMode === TRANSLATION_MODES.TRANSLATION_ONLY ? 0 : 3);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(session.translatedCount).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop();
      vi.useRealTimers();
    }
    expect(source.childNodes).toHaveLength(1);
    expect(source.firstChild).toBe(original);
    expect(original.data).toBe('First paragraph.\n\nSecond paragraph.\n\nFirst paragraph.');
  });

  it('drops stale ranges and collects the new text while the old batch is in flight', async () => {
    document.body.innerHTML = '<p lang="en">First paragraph.\n\nSecond paragraph.</p>';
    const source = document.body.firstChild;
    const original = source.firstChild;
    const late = Promise.withResolvers();
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false},
      provider: makeProvider({translate: async (text) =>
        text === 'Updated paragraph.' ? '새 번역' : late.promise})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(1);
      original.data = 'First paragraph.\n\nUpdated paragraph.';
      await vi.advanceTimersByTimeAsync(120);
      expect(source.firstChild).toBe(original);
      late.resolve('이전 번역');
      await run;
      await vi.advanceTimersByTimeAsync(500);
      expect([...source.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['이전 번역', '새 번역']);
      expect(session.translatedCount).toBe(2);
      const [first, second] = source.querySelectorAll(SEGMENT_SELECTOR);
      first.firstChild.data = 'Latest revision.';
      const link = document.createElement('a');
      link.textContent = 'Details';
      second.append(link);
      await vi.advanceTimersByTimeAsync(500);
      expect(source.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(2);
      session.stop();
      expect(source.textContent).toBe('Latest revision.\n\nUpdated paragraph.Details');
      expect(source.lastChild).toBe(link);
      expect(source.firstChild).toBe(original);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('discards both pending ranges if a double break becomes a single break', async () => {
    document.body.innerHTML = '<p lang="en">First paragraph.<br><br>Second paragraph.</p>';
    const source = document.body.firstChild;
    const late = Promise.withResolvers();
    const translate = vi.fn(async (text) => text === 'First paragraph. Second paragraph.' ? '통합 번역' : late.promise);
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(1);
      source.querySelector('br').remove();
      late.resolve('분리 번역');
      await run;
      expect(source.querySelector(SEGMENT_SELECTOR)).toBeNull();
      await vi.advanceTimersByTimeAsync(500);
      expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['통합 번역']);
    } finally {
      session.stop();
      vi.useRealTimers();
    }
    expect(source.innerHTML).toBe('First paragraph.<br>Second paragraph.');
  });

  it('revalidates inline nodes even when the replacement has identical text', async () => {
    document.body.innerHTML = '<p lang="en">First <a>link</a>.\n\nSecond paragraph.</p>';
    const source = document.body.firstChild;
    const late = Promise.withResolvers();
    const translate = vi.fn(async () => late.promise);
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(1);
      const old = source.querySelector('a');
      const link = old.cloneNode(true);
      old.replaceWith(link);
      await vi.advanceTimersByTimeAsync(120);
      late.resolve('번역');
      await run;
      await vi.advanceTimersByTimeAsync(500);
      expect(source.querySelectorAll('translight-translation')).toHaveLength(2);
      expect(source.querySelector(SEGMENT_SELECTOR).querySelector('a')).toBe(link);
      expect(translate).toHaveBeenCalledTimes(2);
      session.stop();
      expect(old.isConnected).toBe(false);
      expect(source.querySelector('a')).toBe(link);
      expect(source.innerHTML).toBe('First <a>link</a>.\n\nSecond paragraph.');
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rolls back a rejected wrapper when site CSS hides the new span', async () => {
    document.body.innerHTML = '<style>p > span { display: none }</style><p lang="en">First paragraph.\n\nSecond paragraph.</p>';
    const source = document.querySelector('p');
    const original = source.firstChild;
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider()
    });
    try {
      await session.start();
      expect(session.translatedCount).toBe(0);
      expect(source.childNodes).toHaveLength(1);
      expect(source.firstChild).toBe(original);
      expect(original.data).toBe('First paragraph.\n\nSecond paragraph.');
    } finally {
      session.stop();
    }
  });

  it.each([
    ['\n\n', '\n', 0],
    ['<br><br>', '<br>', 150]
  ])('recollects the whole paragraph when a partially displayed %j boundary collapses',
    async (separator, remaining, delay) => {
      document.body.innerHTML = `<p>First paragraph.${separator}Second paragraph.</p>`;
      const source = document.body.firstChild;
      const original = source.firstChild;
      const late = Promise.withResolvers();
      const translate = vi.fn(async (text) => {
        if (text === 'Second paragraph.') return late.promise;
        return text === 'First paragraph.' ? '첫 번역' : '통합 번역';
      });
      const session = new PageSession({
        generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
      });
      vi.useFakeTimers();
      try {
        const run = session.start();
        await vi.advanceTimersByTimeAsync(10);
        expect(source.querySelector('translight-translation').textContent).toBe('첫 번역');
        expect(source.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(1);
        if (remaining === '\n') source.lastChild.previousSibling.data = remaining;
        else source.querySelector('br').remove();
        await vi.advanceTimersByTimeAsync(delay);
        late.resolve('오래된 번역');
        await run;
        await vi.advanceTimersByTimeAsync(500);
        expect(translate.mock.calls.map(([text]) => text)).toEqual([
          'First paragraph.', 'Second paragraph.', 'First paragraph. Second paragraph.'
        ]);
        expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
          .toEqual(['통합 번역']);
        expect(source.querySelector(SEGMENT_SELECTOR)).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        session.stop();
        vi.useRealTimers();
      }
      expect(source.innerHTML).toBe(`First paragraph.${remaining}Second paragraph.`);
      expect(source.firstChild).toBe(original);
      expect(source.childNodes).toHaveLength(remaining === '\n' ? 1 : 3);
    });

  it('recollects a pending piece edited after its sibling has already appeared', async () => {
    document.body.innerHTML = '<p lang="en">First paragraph.\n\nSecond paragraph.</p>';
    const source = document.body.firstChild;
    const original = source.firstChild;
    const late = Promise.withResolvers();
    const translate = vi.fn(async (text) => text === 'Second paragraph.' ? late.promise : '번역 ' + text);
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(10);
      const first = source.querySelector(SEGMENT_SELECTOR);
      expect(first.textContent).toBe('First paragraph.');
      source.lastChild.data = 'Edited paragraph.';
      await vi.advanceTimersByTimeAsync(150);
      late.resolve('오래된 번역');
      await run;
      await vi.advanceTimersByTimeAsync(500);
      expect([...source.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['번역 First paragraph.', '번역 Edited paragraph.']);
      expect(source.querySelector(SEGMENT_SELECTOR)).toBe(first);
      expect(translate).toHaveBeenCalledTimes(3);
      session.stop();
      expect(source.childNodes).toHaveLength(1);
      expect(source.firstChild).toBe(original);
      expect(original.data).toBe('First paragraph.\n\nEdited paragraph.');
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('releases a partially displayed split before continuing on another route', async () => {
    document.body.innerHTML = '<p lang="en">First paragraph.\n\nSecond paragraph.</p>';
    const source = document.body.firstChild;
    const original = source.firstChild;
    const late = Promise.withResolvers();
    const session = new PageSession({
      generation: 76, document, settings: {translatePageTitle: false},
      provider: makeProvider({translate: async (text) => text.startsWith('Second') ? late.promise : '번역'})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(10);
      expect(source.querySelectorAll('translight-translation')).toHaveLength(1);
      session.beginRouteChange({routeGeneration: 1});
      expect(source.childNodes).toHaveLength(1);
      expect(source.firstChild).toBe(original);
      original.data = 'New first paragraph.\n\nNew second paragraph.';
      session.applyRouteDecision({routeGeneration: 1, continueTranslation: true});
      late.resolve('이전 경로');
      await run;
      await vi.advanceTimersByTimeAsync(700);
      expect([...source.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['번역', '번역']);
      session.stop();
      expect(source.childNodes).toHaveLength(1);
      expect(source.firstChild).toBe(original);
      expect(original.data).toBe('New first paragraph.\n\nNew second paragraph.');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('restores uncommitted mixed-content segments after cancellation', async () => {
    document.body.innerHTML = '<div id="guide">First paragraph.<div><br></div>Second paragraph.</div>';
    const original = document.body.innerHTML;
    const resolvers = [];
    let resolveStarted;
    const started = new Promise((resolve) => { resolveStarted = resolve; });
    const session = new PageSession({
      generation: 16,
      document,
      provider: makeProvider({
        translate: () => {
          resolveStarted();
          return new Promise((resolve) => resolvers.push(resolve));
        }
      })
    });

    const run = session.start();
    await started;
    expect(document.body.innerHTML).toBe(original);
    expect(document.querySelector(SEGMENT_SELECTOR)).toBeNull();

    session.stop({notify: false});
    resolvers.forEach((resolve) => resolve('Late translation'));
    await run;

    expect(document.body.innerHTML).toBe(original);
    expect(document.querySelector('[data-translight-segment="true"]')).toBeNull();
  });

  it.each(['<div><br></div>', '\n\n'])('restores and retries a failed segment across %j', async (separator) => {
    document.body.innerHTML = `<div id="guide">First paragraph.${separator}Second paragraph.</div>`;
    const guide = document.querySelector('#guide');
    const original = guide.innerHTML;
    const nodes = [...guide.childNodes];
    let fail = true;
    const translate = vi.fn(async (text) => {
      if (text.includes('First')) return '첫 번째 번역';
      if (fail) throw new Error('one segment failed');
      return '두 번째 번역';
    });
    const session = new PageSession({
      generation: 17, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    const restored = () => {
      expect(guide.innerHTML).toBe(original);
      expect(guide.childNodes).toHaveLength(nodes.length);
      nodes.forEach((node, index) => expect(guide.childNodes[index]).toBe(node));
    };
    try {
      await session.start();
      expect(guide.querySelectorAll('translight-translation')).toHaveLength(1);
      expect(guide.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(1);
      expect(guide.querySelector(SEGMENT_SELECTOR).textContent).toBe('First paragraph.');
      expect(guide.lastChild.textContent).toBe('Second paragraph.');
      session.stop({notify: false});
      restored();
      fail = false;
      await session.start();
      expect([...guide.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['첫 번째 번역', '두 번째 번역']);
      expect(guide.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(2);
      expect(translate).toHaveBeenCalledTimes(3);
    } finally {
      session.stop({notify: false});
    }
    restored();
  });

  it('removes generated nodes and styles when translation fails', async () => {
    document.body.innerHTML = '<p>Safe failure paragraph.</p>';
    const statuses = [];
    const session = new PageSession({
      generation: 14,
      document,
      provider: makeProvider({
        translate: async () => {
          throw new Error('translator failed');
        }
      }),
      sendStatus: (status) => statuses.push(status)
    });

    await session.start();

    expect(statuses.at(-1).status).toBe('ERROR');
    expect(document.querySelector('p').textContent).toBe('Safe failure paragraph.');
    expect(document.querySelector('translight-translation')).toBeNull();
    expect(document.querySelector('style[data-translight-generated="true"]')).toBeNull();
    session.stop({notify: false});
  });

  it('can be started and stopped repeatedly without accumulating nodes', async () => {
    document.body.innerHTML = '<p>Repeatable paragraph.</p>';
    const session = new PageSession({
      generation: 3,
      document,
      provider: makeProvider()
    });

    await session.start();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(1);
    session.stop();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(0);

    await session.start();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(1);
    session.stop();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(0);
    expect(document.querySelector('p').textContent).toBe('Repeatable paragraph.');
  });

  it('translates the page title and dynamically added or changed blocks', async () => {
    document.title = 'Page title';
    document.body.innerHTML = '<p id="first">First paragraph.</p>';
    const session = new PageSession({
      generation: 4,
      document,
      provider: makeProvider()
    });

    await session.start();
    expect(document.title).toBe('ko:Page title');
    expect(document.querySelectorAll('translight-translation')).toHaveLength(1);

    const added = document.createElement('p');
    added.textContent = 'Added paragraph.';
    document.body.appendChild(added);
    await wait();
    expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
      .toContain('ko:Added paragraph.');

    document.querySelector('#first').firstChild.data = 'Changed paragraph.';
    await wait();
    expect([...document.querySelectorAll('translight-translation')].map((node) => node.textContent))
      .toContain('ko:Changed paragraph.');

    session.stop();
    expect(document.title).toBe('Page title');
    expect(document.querySelectorAll('translight-translation')).toHaveLength(0);
    const afterStop = document.createElement('p');
    afterStop.textContent = 'Must remain original.';
    document.body.appendChild(afterStop);
    await wait();
    expect(document.querySelectorAll('translight-translation')).toHaveLength(0);
  });

  const first = 'First story.';
  const second = 'Second story.';
  const stories = {[first]: '첫째 기사입니다.', [second]: '둘째 기사입니다.'};

  it.each([
    [TRANSLATION_MODES.ORIGINAL_TRANSLATION, '첫 번째 기사입니다.'],
    [TRANSLATION_MODES.TRANSLATION_ORIGINAL, '첫 번째 기사입니다.'],
    [TRANSLATION_MODES.TRANSLATION_ONLY, '첫 번째 기사입니다.'],
    [TRANSLATION_MODES.TRANSLATION_ORIGINAL, '글'],
    [TRANSLATION_MODES.TRANSLATION_ONLY, '글']
  ])('follows a moved paragraph in %s with "%s" without translating again', async (translationMode, korean) => {
    document.body.innerHTML = '<main lang="en"><article><p>First <em>story</em>.</p></article>' +
      '<article><p>Second story.</p></article><article style="display:flex"></article></main>';
    const [old, next, flex] = document.querySelectorAll('article');
    const source = old.firstChild;
    const stable = next.firstChild;
    const translate = vi.fn(async (text) => text === first ? korean : stories[second]);
    const session = new PageSession({
      generation: 75, document, settings: {translationMode, translatePageTitle: false},
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const renderer = session.renderer;
      const record = renderer.getRecordForElement(source);
      const {translation} = record;
      const neighbor = renderer.getRecordForElement(stable).translation;
      const only = translationMode === TRANSLATION_MODES.TRANSLATION_ONLY;
      const fallback = korean === '글';
      const neighborFirst = translationMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL;
      const before = fallback && neighborFirst;
      const visiblePair = (element, label, reversed = false) =>
        only && !label.isConnected ? [element] : reversed ? [label, element] : [element, label];
      const check = async () => {
        await vi.advanceTimersByTimeAsync(500);
        expect(renderer.getRecordForElement(source)).toBe(record);
        expect(record.translation).toBe(translation);
        expect(translation.isConnected).toBe(!only || fallback);
        expect(translation.textContent).toBe(
          !fallback && translationMode === TRANSLATION_MODES.TRANSLATION_ORIGINAL ? first : korean
        );
        expect(document.querySelectorAll('translight-translation')).toHaveLength(only ? Number(fallback) : 2);
        expect(old.children).toHaveLength(0);
        expect(translate).toHaveBeenCalledTimes(2);
        expect(record.recoveryAttempts).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      };

      next.prepend(source);
      await check();
      expect([...next.children]).toEqual([...visiblePair(source, translation, before), ...visiblePair(stable, neighbor, neighborFirst)]);

      // A host inserting after a paragraph may split the other source/translation pair.
      stable.after(source);
      await check();
      expect([...next.children]).toEqual([...visiblePair(stable, neighbor, neighborFirst), ...visiblePair(source, translation, before)]);

      if (neighborFirst) {
        // A translation-first paragraph can also be split just before the source.
        stable.before(source);
        await check();
        expect([...next.children]).toEqual([...visiblePair(source, translation, before), neighbor, stable]);
      }

      flex.append(source);
      await check();
      expect([...flex.children]).toEqual([source]);
      if (!only || fallback) expect(before ? source.firstChild : source.lastChild).toBe(translation);
      if (only && fallback) expect(source.getAttribute('data-translight-hidden-placement')).toBe('inside');
      if (only) {
        session.applySettings({translationMode: TRANSLATION_MODES.ORIGINAL_TRANSLATION});
        await vi.advanceTimersByTimeAsync(500);
        expect(source.lastChild).toBe(translation);
        expect(translation.textContent).toBe(korean);
      }
      next.append(source);
      stable.remove();
      await vi.advanceTimersByTimeAsync(500);
      expect(flex.children).toHaveLength(0);
      expect(renderer.records.size).toBe(1);
      expect([...next.children]).toEqual(before ? [translation, source] : [source, translation]);
      expect(translate).toHaveBeenCalledTimes(2);
      session.stop();
      expect(next.innerHTML).toBe('<p>First <em>story</em>.</p>');
      expect(document.querySelector('translight-translation')).toBeNull();
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('keeps eligibility and the one missing-node recovery separate from moves', async () => {
    document.body.innerHTML = '<main lang="en"><article><p>First story.</p><p>Second story.</p></article>' +
      '<article style="display:flex"></article><article translate="no"></article></main>';
    const [old, flex, excluded] = document.querySelectorAll('article');
    const [source, other] = old.children;
    const translate = vi.fn(async (text) => stories[text]);
    const session = new PageSession({
      generation: 75, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const record = session.renderer.getRecordForElement(source);
      const {translation} = record;
      excluded.append(other);
      old.replaceChildren();
      flex.append(source);
      await vi.advanceTimersByTimeAsync(200);
      expect(session.renderer.hasRecord(other)).toBe(false);
      expect(translation.isConnected).toBe(false);
      await vi.advanceTimersByTimeAsync(300);
      expect(source.lastChild).toBe(translation);
      expect(record.recoveryAttempts).toBe(1);

      old.append(source);
      await vi.advanceTimersByTimeAsync(500);
      expect(source.nextSibling).toBe(translation);
      translation.remove();
      flex.append(source);
      await vi.advanceTimersByTimeAsync(500);
      expect(translation.isConnected).toBe(false);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('transfers shared grid spacing and releases the old fallback display after a move', async () => {
    document.body.innerHTML = `
      <style>.grid { display: grid; grid-template-columns: 1fr 1fr } .grid > p { display: flex }</style>
      <main lang="en">
        <article class="grid" style="margin-bottom:7px"><p>First <em>story</em>.</p><p>Second <em>story</em>.</p></article>
        <article class="grid" style="margin-bottom:3px"></article>
        <article></article>
      </main>`;
    const [home, away, normal] = document.querySelectorAll('article');
    const [source, stable] = home.children;
    const translate = vi.fn(async () => '글');
    const session = new PageSession({
      generation: 75, document, settings: {translationMode: 'translation-only', translatePageTitle: false},
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const renderer = session.renderer;
      const {translation} = renderer.getRecordForElement(source);
      const neighbor = renderer.getRecordForElement(stable).translation;
      vi.spyOn(translation, 'getBoundingClientRect').mockReturnValue({height: 30});
      vi.spyOn(neighbor, 'getBoundingClientRect').mockReturnValue({height: 20});
      renderer.syncLayouts();
      expect(home.style.marginBottom).toBe('37px');
      away.append(source);
      await vi.advanceTimersByTimeAsync(500);
      expect(home.style.marginBottom).toBe('27px');
      expect(away.style.marginBottom).toBe('33px');
      expect(source.lastChild).toBe(translation);
      normal.append(source);
      await vi.advanceTimersByTimeAsync(500);
      expect(away.style.marginBottom).toBe('3px');
      expect(source.nextSibling).toBe(translation);
      expect(translate).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
      session.stop();
      expect(home.style.marginBottom).toBe('7px');
      expect(source.style.display).toBe('');
      expect(source.style.position).toBe('');
      expect(source.parentElement).toBe(normal);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([60, 120])('bounds observed moves among %i translated siblings', async (count) => {
    document.body.innerHTML = '<main lang="en"><div>' + Array.from({length: count}, (_, index) =>
      `<p>English story ${index}.</p>`).join('') + '</div><article></article><div style="display:flex"></div></main>';
    const main = document.querySelector('main');
    const [home, away, flex] = main.children;
    const source = home.firstChild;
    const translate = vi.fn(async () => '기사입니다.');
    const session = new PageSession({
      generation: 75, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    const targets = new Set();
    vi.stubGlobal('ResizeObserver', class {
      observe(node) { targets.add(node); }
      unobserve(node) { targets.delete(node); }
      disconnect() { targets.clear(); }
    });
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      const renderer = session.renderer;
      const record = renderer.getRecordForElement(source);
      const {translation} = record;
      const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get');
      const scans = vi.spyOn(renderer.records, 'values');
      const queries = vi.spyOn(Element.prototype, 'querySelectorAll');
      const children = vi.spyOn(Node.prototype, 'childNodes', 'get');
      const styles = vi.spyOn(window, 'getComputedStyle');
      const timers = vi.spyOn(globalThis, 'setTimeout');
      observer.observe(main, {subtree: true, childList: true, characterData: true, attributes: true});
      const moves = [away, flex, home, away, flex, home];
      for (const parent of moves) {
        parent.append(source);
        await vi.advanceTimersByTimeAsync(500);
        expect(parent === flex ? source.lastChild : source.nextSibling).toBe(translation);
        expect(targets.size).toBe(count + (parent === flex ? 0 : parent === away ? 2 : 1));
        expect(renderer.layoutRecordsByTarget.size).toBe(targets.size);
        for (const candidate of [home, away, flex]) {
          expect(renderer.layoutRecordsByTarget.get(candidate)?.has(record) ?? false)
            .toBe(candidate === parent && parent !== flex);
        }
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(translate).toHaveBeenCalledTimes(count);
      expect(scans).not.toHaveBeenCalled();
      expect(widths.mock.calls.length).toBeLessThanOrEqual(moves.length);
      expect(widths.mock.contexts.every((node) => node === source)).toBe(true);
      expect(queries.mock.contexts.every((node) => source === node || translation === node)).toBe(true);
      expect(queries.mock.calls.length).toBeLessThanOrEqual(6 * moves.length);
      expect(children.mock.calls.length).toBeLessThanOrEqual(8 * moves.length);
      expect(styles.mock.calls.length).toBeLessThanOrEqual(30 * moves.length);
      expect(timers.mock.calls.length).toBeLessThanOrEqual(moves.length);
      // Only the host's move and the corresponding label may change the tree.
      const edits = writes.filter(({type}) => type === 'childList');
      expect(edits).toHaveLength(4 * moves.length);
      expect(edits.every((edit) => [...edit.addedNodes, ...edit.removedNodes]
        .every((node) => node === source || node === translation))).toBe(true);
      expect(writes.every(({type, target}) => type === 'childList' || target === translation)).toBe(true);
      expect(writes.length).toBeLessThanOrEqual(12 * moves.length);
      session.stop();
      expect(targets.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      observer.disconnect();
      vi.restoreAllMocks();
      session.stop({notify: false});
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it.each([18, 36])('reuses cached stories with bounded work across %i observed edits', async (count) => {
    document.body.innerHTML = '<main lang="en"><p>First story.</p></main>';
    const main = document.querySelector('main');
    const source = main.firstChild;
    const translate = vi.fn(async (text) => stories[text]);
    const session = new PageSession({
      generation: 73, document, observe: true, settings: {translatePageTitle: false},
      provider: makeProvider({translate})
    });
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    vi.useFakeTimers();
    let timers;
    try {
      await session.start();
      const translation = source.nextElementSibling;
      expect(translation.textContent).toBe(stories[first]);
      const insert = vi.spyOn(session.renderer, 'insert');
      const collect = vi.spyOn(session, 'collectBlocks');
      timers = vi.spyOn(globalThis, 'setTimeout');
      observer.observe(main, {subtree: true, attributes: true, childList: true, characterData: true});

      for (let index = 0; index < count; index += 1) {
        const text = index % 2 ? first : second;
        source.firstChild.data = text;
        await vi.advanceTimersByTimeAsync(500);
        expect([...main.children].map((node) => node.textContent)).toEqual([text, stories[text]]);
        expect(source.nextElementSibling).toBe(translation);
        expect(source.hasAttribute('data-translight-pending-source-hash')).toBe(false);
        expect(session.queue.isIdle()).toBe(true);
        expect(session.queue.seen.size).toBe(0);
        expect(session.queue.inFlight.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(translate.mock.calls.map(([text]) => text)).toEqual([first, second]);
      expect(insert).toHaveBeenCalledTimes(count);
      expect(collect).toHaveBeenCalledTimes(count);
      // One debounce and one recovery per edit, plus bounded warm-cache yields.
      const yields = Math.floor((count - 2) / CACHE_RESULT_BATCH_SIZE);
      expect(timers.mock.calls.length).toBeLessThanOrEqual(2 * count + yields);
      // At most ten attribute mutations, one site edit and one translated
      // text update per switch. No detach/reinsert of the translation.
      expect(writes.length).toBeLessThanOrEqual(12 * count);
      expect(writes.filter(({type}) => type === 'childList')).toHaveLength(count);
      expect(writes.some(({target}) => target === main)).toBe(false);

      writes.length = 0;
      timers.mockClear();
      for (let index = 0; index < count; index += 1) {
        await session.enqueueBlocks(session.collectBlocks(source));
      }
      await vi.advanceTimersByTimeAsync(500);
      expect(writes).toHaveLength(0);
      expect(timers).not.toHaveBeenCalled();
      expect(insert).toHaveBeenCalledTimes(count);
      expect(translate).toHaveBeenCalledTimes(2);
      session.stop();
      expect(main.innerHTML).toBe('<p>First story.</p>');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      timers?.mockRestore();
      observer.disconnect();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each(Object.values(TRANSLATION_MODES))('returns to the first story before a late response in %s', async (translationMode) => {
    document.body.innerHTML = '<main lang="en"><p>First story.</p></main>';
    const main = document.querySelector('main');
    const source = main.firstChild;
    const late = Promise.withResolvers();
    const translate = vi.fn(async (text) => text === second ? late.promise : stories[text]);
    const session = new PageSession({
      generation: 73, document, observe: true, settings: {translationMode, translatePageTitle: false},
      provider: makeProvider({translate})
    });
    const check = (text) => {
      const expected = {
        'original-translation': [text, stories[text]],
        'translation-original': [stories[text], text],
        'translation-only': [stories[text]]
      }[translationMode];
      expect([...main.children].map((node) => node.textContent)).toEqual(expected);
      expect(source.hasAttribute('data-translight-pending-source-hash')).toBe(false);
    };
    vi.useFakeTimers();
    try {
      await session.start();
      check(first);
      // Revert both before and after the recovery timer with B still pending.
      for (const delay of [150, 500]) {
        source.textContent = second;
        await vi.advanceTimersByTimeAsync(delay);
        expect(session.queue.active).toBe(1);
        const observer = new MutationObserver(() => {});
        observer.observe(main, {subtree: true, attributes: true, childList: true, characterData: true});
        const repeated = session.collectBlocks(source);
        const writes = observer.takeRecords();
        observer.disconnect();
        expect(writes).toHaveLength(0);
        const batch = session.queue.batchChain;
        void session.enqueueBlocks(repeated);
        expect(session.queue.batchChain).toBe(batch);
        source.textContent = first;
        await vi.advanceTimersByTimeAsync(500);
        check(first);
      }
      late.resolve(stories[second]);
      await vi.advanceTimersByTimeAsync(500);
      check(first);
      source.textContent = second;
      await vi.advanceTimersByTimeAsync(500);
      check(second);
      expect(translate.mock.calls.map(([text]) => text)).toEqual([first, second]);
      session.stop();
      expect(main.innerHTML).toBe('<p>Second story.</p>');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      late.resolve(stories[second]);
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('shares a request across elements without queuing repeated scans of pending and active sources', async () => {
    document.body.innerHTML = '<section lang="en"><p>First story.</p><p>First story.</p><p>First story.</p></section>';
    const main = document.querySelector('section');
    const late = Promise.withResolvers();
    const translate = vi.fn(() => late.promise);
    const statuses = [];
    const session = new PageSession({
      generation: 73, document, concurrency: 2, settings: {translatePageTitle: false},
      sendStatus: ({status}) => statuses.push(status),
      provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      const run = session.start();
      await vi.advanceTimersByTimeAsync(0);
      const {queue} = session;
      const insert = vi.spyOn(session.renderer, 'insert');
      const batch = queue.batchChain;
      const collect = vi.spyOn(session, 'collectBlocks');
      for (let index = 0; index < 20; index += 1) {
        main.lang = index % 2 ? 'en' : 'en-US';
        await vi.advanceTimersByTimeAsync(150);
      }
      expect(collect).toHaveBeenCalledTimes(20);
      expect(queue.active).toBe(2);
      expect(queue.pending).toHaveLength(1);
      expect(queue.inFlight.size).toBe(1);
      expect(queue.batchChain).toBe(batch);
      expect(statuses.filter((status) => status === 'TRANSLATING')).toHaveLength(1);
      late.resolve(stories[first]);
      await run;
      await vi.advanceTimersByTimeAsync(500);
      expect(statuses.filter((status) => status === 'ACTIVE')).toHaveLength(1);
      expect(insert).toHaveBeenCalledTimes(3);
      expect(translate).toHaveBeenCalledTimes(1);
      expect([...main.querySelectorAll('p')].map((p) => p.nextElementSibling?.textContent))
        .toEqual(Array(3).fill(stories[first]));
      expect(queue.isIdle()).toBe(true);
      expect(queue.inFlight.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      late.resolve(stories[first]);
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rechecks a block when a SPA appends or removes its text nodes', async () => {
    document.body.innerHTML = '<p id="source">Base text.</p>';
    const session = new PageSession({
      generation: 41,
      document,
      provider: makeProvider()
    });

    await session.start();
    const source = document.querySelector('#source');
    source.appendChild(document.createTextNode(' Added text.'));
    await wait();
    expect(document.querySelector('translight-translation').textContent).toBe('ko:Base text. Added text.');

    source.firstChild.remove();
    await wait();
    expect(document.querySelector('translight-translation').textContent).toBe('ko:Added text.');

    const translation = document.querySelector('translight-translation');
    source.remove();
    await wait(20);
    expect(translation.isConnected).toBe(false);
    session.stop();
  });

  it('retranslates a reused source when a SPA removes its generated translation', async () => {
    document.body.innerHTML = '<p id="source">A reusable post body.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 411,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    const source = document.querySelector('#source');
    const generated = source.nextElementSibling;
    expect(generated?.tagName.toLowerCase()).toBe('translight-translation');
    generated.remove();
    await wait(20);
    expect(source.nextElementSibling).toBeNull();
    await wait(500);

    expect(source.nextElementSibling?.textContent).toBe('ko:A reusable post body.');
    expect(calls).toEqual(['A reusable post body.']);
    session.stop();
  });

  it('restores a translation when a host rerenders the children of a live source', async () => {
    document.body.innerHTML = '<ul><li id="source">A reusable list item.</li></ul>';
    const calls = [];
    const session = new PageSession({
      generation: 412,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    const source = document.querySelector('#source');
    const generated = source.querySelector('translight-translation');
    source.innerHTML = 'A reusable list item.';
    await wait(20);
    expect(source.querySelector('translight-translation')).toBeNull();
    await wait(500);

    expect(source.querySelector('translight-translation')).toBe(generated);
    expect(source.querySelector('translight-translation')?.textContent)
      .toBe('ko:A reusable list item.');
    expect(calls).toEqual(['A reusable list item.']);
    session.stop();
  });

  it('recollects a completely new source element and reuses the translation cache', async () => {
    document.body.innerHTML = '<ul><li id="source">A reusable list item.</li></ul>';
    const calls = [];
    const session = new PageSession({
      generation: 413,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    const source = document.querySelector('#source');
    const generated = source.querySelector('translight-translation');
    const replacement = document.createElement('li');
    replacement.id = 'source';
    replacement.textContent = 'A reusable list item.';
    source.replaceWith(replacement);
    await wait(220);

    expect(replacement.querySelector('translight-translation')).not.toBe(generated);
    expect(replacement.querySelector('translight-translation')?.textContent)
      .toBe('ko:A reusable list item.');
    expect(calls).toEqual(['A reusable list item.']);
    expect(document.querySelectorAll('translight-translation')).toHaveLength(1);
    expect(session.renderer.records.size).toBe(1);
    expect(session.renderer.hasRecord(source)).toBe(false);
    expect(session.renderer.hasRecord(replacement)).toBe(true);
    session.stop();
  });

  it('keeps an inline-list translation through a containing card rerender', async () => {
    document.body.innerHTML = `
      <ul id="awards">
        <li id="card" style="display:flex;flex-wrap:wrap">
          <div>
            <ul id="inline-list" style="display:inline">
              <li id="source"><span>1 win &amp; 3 nominations total</span></li>
            </ul>
          </div>
        </li>
      </ul>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 4131,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    const source = document.querySelector('#source');
    const translation = document.querySelector('translight-translation');
    const card = document.querySelector('#card');
    expect(translation?.parentElement).toBe(document.querySelector('#awards'));
    expect(translation?.previousElementSibling).toBe(card);

    const replacementList = document.createElement('ul');
    replacementList.id = 'inline-list';
    replacementList.style.display = 'inline';
    replacementList.innerHTML = '<li id="replacement"><span>1 win &amp; 3 nominations total</span></li>';
    source.parentElement.replaceWith(replacementList);
    const replacement = replacementList.querySelector('#replacement');
    await wait(220);

    expect(session.renderer.hasRecord(replacement)).toBe(true);
    expect(document.querySelectorAll('translight-translation')).toHaveLength(1);
    expect(document.querySelector('translight-translation')).toBe(translation);
    expect(translation.parentElement).toBe(document.querySelector('#awards'));
    expect(calls).toEqual(['1 win & 3 nominations total']);
    session.stop();
  });

  it('stops recovering a translation after the host removes it twice', async () => {
    document.body.innerHTML = '<p id="source">A stable post body.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 414,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    const source = document.querySelector('#source');
    let hostRemovals = 0;
    const hostObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes ?? []) {
          if (node.nodeType !== 1 || !node.matches('translight-translation') ||
              node.previousElementSibling !== source) continue;
          hostRemovals += 1;
          node.remove();
        }
      }
    });
    hostObserver.observe(document.body, {childList: true, subtree: true});

    try {
      await session.start();
      await wait(900);

      expect(hostRemovals).toBe(2);
      expect(session.recoveryTimer).toBeNull();
      expect(session.pendingRecoveryElements.size).toBe(0);
      expect(source.nextElementSibling).toBeNull();

      const added = document.createElement('p');
      added.textContent = 'A later post body.';
      document.body.appendChild(added);
      await wait(220);

      expect(added.nextElementSibling?.textContent).toBe('ko:A later post body.');
      expect(calls).toEqual(['A stable post body.', 'A later post body.']);
      expect(session.running).toBe(true);
    } finally {
      hostObserver.disconnect();
      session.stop();
    }
  });

  it('stops recovering a YouTube comment after its hidden chip removes the translation twice', async () => {
    document.body.innerHTML = `
      <div id="main" style="display:flex; flex-direction:column">
        <div id="header"></div>
        <ytd-expander id="expander">
          <div id="content">
            <yt-pdg-comment-chip-renderer id="paid-comment-chip" hidden>
              <div id="comment-chip-container"></div>
            </yt-pdg-comment-chip-renderer>
            <yt-attributed-string id="content-text">
              <span class="ytAttributedStringHost ytAttributedStringWhiteSpacePreWrap">
                China is an incredibly beautiful country. And your videos are simply wonderful!
              </span>
            </yt-attributed-string>
          </div>
        </ytd-expander>
        <div id="actions"></div>
      </div>
    `;
    const content = document.querySelector('#content');
    const comment = document.querySelector('#content-text');
    const originalComment = comment.textContent.trim();
    const calls = [];
    let hostRemovals = 0;
    const session = new PageSession({
      generation: 418,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });
    const hostObserver = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes ?? []) {
          if (node.nodeType !== 1 || !node.matches('translight-translation') ||
              node.previousElementSibling !== content) continue;
          hostRemovals += 1;
          node.remove();
        }
      }
    });
    hostObserver.observe(document.body, {childList: true, subtree: true});

    try {
      await session.start();
      await wait(900);

      expect(hostRemovals).toBe(2);
      expect(session.recoveryTimer).toBeNull();
      expect(session.pendingRecoveryElements.size).toBe(0);
      expect(content.nextElementSibling).toBeNull();
      expect(calls).toEqual([originalComment]);
      expect(session.renderer.records.size).toBe(1);
      expect([...session.renderer.records.values()][0].recoveryAttempts).toBe(1);
    } finally {
      hostObserver.disconnect();
      session.stop({notify: false});
    }
  });

  it('waits for the final DOM in a burst of SPA renders', async () => {
    document.body.innerHTML = '<div id="root"><p id="source">Initial post body.</p></div>';
    const calls = [];
    const session = new PageSession({
      generation: 415,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    try {
      let source = document.querySelector('#source');
      for (const text of ['First interim body.', 'Second interim body.', 'Final post body.']) {
        const root = document.querySelector('#root');
        root.innerHTML = `<p id="source">${text}</p>`;
        source = root.querySelector('#source');
        await wait(20);
      }
      expect(calls).toEqual(['Initial post body.']);
      await wait(220);

      expect(source.nextElementSibling?.textContent).toBe('ko:Final post body.');
      expect(calls).toEqual(['Initial post body.', 'Final post body.']);
    } finally {
      session.stop();
    }
  });

  it('clears pending translation recovery when a session stops', async () => {
    document.body.innerHTML = '<p id="source">A pending post body.</p>';
    const session = new PageSession({
      generation: 416,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    await session.start();
    document.querySelector('#source').nextElementSibling.remove();
    await wait(20);
    expect(session.recoveryTimer).not.toBeNull();

    session.stop({notify: false});
    expect(session.recoveryTimer).toBeNull();
    expect(session.pendingRecoveryElements.size).toBe(0);
    await wait(500);
    expect(document.querySelector('translight-translation')).toBeNull();
  });

  it('clears pending translation recovery when a route starts', async () => {
    document.body.innerHTML = '<p id="source">A route-bound post body.</p>';
    const session = new PageSession({
      generation: 417,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    await session.start();
    document.querySelector('#source').nextElementSibling.remove();
    await wait(20);
    expect(session.recoveryTimer).not.toBeNull();

    expect(session.beginRouteChange({routeGeneration: 1})).toBe(true);
    expect(session.recoveryTimer).toBeNull();
    expect(session.pendingRecoveryElements.size).toBe(0);
    session.applyRouteDecision({routeGeneration: 1, continueTranslation: false});
  });

  it('translates Korean-to-English changes and removes English-to-Korean translations', async () => {
    document.documentElement.lang = 'ko-KR';
    document.body.innerHTML = `
      <p id="changing-korean">처음에는 한국어 콘텐츠입니다.</p>
      <p id="changing-english">This block starts in English.</p>
    `;
    const calls = [];
    const session = new PageSession({
      generation: 43,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    expect(calls).toEqual(['This block starts in English.']);

    document.querySelector('#changing-korean').firstChild.data =
      'This block changed from Korean to English.';
    await wait();
    expect(document.querySelector('#changing-korean + translight-translation')?.textContent)
      .toBe('ko:This block changed from Korean to English.');

    document.querySelector('#changing-english').firstChild.data =
      '이 블록은 이제 한국어 콘텐츠입니다.';
    await wait();
    expect(document.querySelector('#changing-english + translight-translation')).toBeNull();
    expect(calls).toEqual([
      'This block starts in English.',
      'This block changed from Korean to English.'
    ]);
    session.stop();
    document.documentElement.removeAttribute('lang');
  });

  it('keeps undeclared PSNProfiles steps separate through link display, edits and restart', async () => {
    const intro = 'This is the first English paragraph.';
    const step = 'For the rest of the case, see the main guide below.';
    const markup = '<div id="sections"><div class="section-original"><div class="fr-view guide">' +
      intro + '<br><br>For the rest of the case, see the <a href="#guide"><strong>main guide</strong></a> below.' +
      '</div></div></div>';
    document.body.innerHTML = markup;
    const guide = document.querySelector('.guide');
    const link = guide.querySelector('a');
    const sentence = '나머지 사건은 아래의 주요 가이드를 참조하세요.';
    const translate = vi.fn(async text => {
      if (text === 'main guide') return '주요 가이드';
      return text === step ? sentence : '첫 문단입니다.';
    });
    const session = new PageSession({
      generation: 64, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      expect(translate.mock.calls.map(([text]) => text)).toEqual([intro, step]);
      expect(guide.textContent).toBe(intro + '첫 문단입니다.' + step + sentence);
      session.applySettings({translationMode: 'translation-original'});
      expect(guide.textContent).toBe('첫 문단입니다.' + intro + sentence + step);
      session.applySettings({translationMode: 'translation-only'});
      await vi.advanceTimersByTimeAsync(500);
      expect(guide.textContent).toBe('첫 문단입니다.' + sentence);
      expect(link.textContent).toBe('주요 가이드');
      expect(link.getAttribute('href')).toBe('#guide');
      expect(translate.mock.calls.map(([text]) => text)).toEqual([intro, step, 'main guide']);
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      session.applySettings({translationMode: 'original-translation'});
      await session.start();
      expect(guide.querySelector('a')).toBe(link);
      expect(guide.textContent).toContain(sentence);
      guide.lang = 'fr';
      await vi.advanceTimersByTimeAsync(500);
      expect(guide.textContent).toBe(intro + step);
      guide.removeAttribute('lang');
      await vi.advanceTimersByTimeAsync(500);
      expect(guide.textContent).toBe(intro + '첫 문단입니다.' + step + sentence);
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('keeps the live link in the original sentence through both bilingual orders and restart', async () => {
    const markup = '<p>You can <a href="/terms">read the policy</a> before signing up.</p>';
    document.body.innerHTML = markup;
    const source = document.querySelector('p');
    const original = source.textContent;
    const link = source.querySelector('a');
    const text = link.firstChild;
    const click = vi.fn((event) => event.preventDefault());
    link.addEventListener('click', click);
    const translated = '가입하기 전에 정책을 읽어 보세요.';
    const translate = vi.fn(async () => translated);
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-original', translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      await session.start();
      for (const mode of ['translation-original', 'original-translation']) {
        session.applySettings({translationMode: mode});
        await vi.advanceTimersByTimeAsync(600);
        const label = document.querySelector('translight-translation');
        expect(link.textContent).toBe('read the policy');
        expect(link.firstChild).toBe(text);
        expect(link.getAttribute('href')).toBe('/terms');
        expect(source.querySelector('a')).toBe(link);
        expect(source.textContent).toBe(original);
        expect(label.textContent).toBe(translated);
        expect(label.querySelector('a')).toBeNull();
        expect([...document.body.children]).toEqual(mode === 'translation-original'
          ? [label, source] : [source, label]);
        link.click();
      }
      expect(click).toHaveBeenCalledTimes(2);
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      await session.start();
      session.applySettings({translationMode: 'translation-original'});
      await vi.advanceTimersByTimeAsync(600);
      expect(source.previousSibling.textContent).toBe(translated);
      expect(link.firstChild).toBe(text);
      expect(link.textContent).toBe('read the policy');
      expect(translate.mock.calls.map(([input]) => input)).toEqual([original]);
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('keeps surrounding translation outside the emphasis of an inline link', async () => {
    const markup = '<p>Before you start, <strong><a href="/guide">read the <em>full guide</em></a></strong> carefully.</p>';
    document.body.innerHTML = markup;
    const source = document.querySelector('p');
    const sentence = '시작하기 전에 전체 안내서를 주의 깊게 읽어 보세요.';
    const translate = async (text) => text === 'read the full guide' ? '전체 안내서' : sentence;
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    try {
      await session.start();
      expect(source.textContent).toBe(sentence);
      expect(source.querySelector('strong').textContent).toBe('전체 안내서');
      expect(source.querySelector('a').textContent).toBe('전체 안내서');
    } finally {
      session.stop();
    }
    expect(document.body.innerHTML).toBe(markup);
  });

  it.each([false, true])('preserves delegated clicks on reordered link wrappers (shared content=%s)', async (shared) => {
    const markup = '<p lang="en">Please review <span id="one">' + (shared ? 'section ' : '') +
      '<a href="/a">alpha</a></span> and <span id="two"><a href="/b">beta</a></span> before continuing.</p>';
    document.body.innerHTML = markup;
    const source = document.querySelector('p');
    const [one, two] = source.querySelectorAll('span');
    const [alpha, beta] = source.querySelectorAll('a');
    const events = [];
    for (const wrapper of [one, two]) {
      wrapper.addEventListener('click', (event) => {
        event.preventDefault();
        events.push([wrapper.id, event.target.closest('a').getAttribute('href')]);
      });
    }
    const sentence = '계속하기 전에 베타와 알파를 확인하세요.';
    const answers = new Map([[source.textContent, sentence], ['alpha', '알파'], ['beta', '베타']]);
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate: async (text) => answers.get(text)}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    const checkClicks = () => {
      events.length = 0;
      alpha.click();
      beta.click();
      expect(events).toEqual([['one', '/a'], ['two', '/b']]);
      expect(alpha.parentNode).toBe(one);
      expect(beta.parentNode).toBe(two);
    };
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(600);
      checkClicks();
      expect(source.textContent).toBe(shared ? sentence + 'alpha beta' : sentence);
      expect(source.querySelector('a')).toBe(shared ? alpha : beta);
      expect(alpha.textContent).toBe(shared ? 'alpha' : '알파');
      expect(beta.textContent).toBe(shared ? 'beta' : '베타');
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      expect(source.querySelector('a')).toBe(alpha);
      checkClicks();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('matches reordered links including nested emphasis and restores their live nodes', async () => {
    const markup = '<p lang="en">Please review <a href="/rules">the rules</a> and ' +
      '<a href="/privacy">the <em>privacy policy</em></a> before continuing.</p>';
    document.body.innerHTML = markup;
    const source = document.querySelector('p');
    const [rules, privacy] = source.querySelectorAll('a');
    const emphasis = privacy.querySelector('em');
    const click = vi.fn((event) => event.preventDefault());
    privacy.addEventListener('click', click);
    const sentence = '계속하기 전에 개인정보 처리방침과 규칙을 확인하세요.';
    const answers = new Map([[source.textContent, sentence], ['the rules', '규칙'],
      ['the privacy policy', '개인정보 처리방침']]);
    const translate = vi.fn(async (text) => answers.get(text));
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(600);
      expect(source.textContent).toBe(sentence);
      expect(privacy.textContent).toBe('개인정보 처리방침');
      expect(rules.textContent).toBe('규칙');
      expect(source.querySelector('a')).toBe(privacy);
      expect(privacy.getAttribute('href')).toBe('/privacy');
      privacy.click();
      expect(click).toHaveBeenCalledOnce();
      session.applySettings({translationMode: 'translation-original'});
      expect(source.previousSibling.textContent).toBe(sentence);
      expect(source.querySelector('a')).toBe(rules);
      expect(privacy.querySelector('em')).toBe(emphasis);
      expect(privacy.textContent).toBe('the privacy policy');
      session.applySettings({translationMode: 'translation-only'});
      await vi.advanceTimersByTimeAsync(600);
      expect(privacy.textContent).toBe('개인정보 처리방침');
      expect(translate.mock.calls.map(([text]) => text)).toEqual([...answers.keys()]);
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
      expect(source.querySelector('a')).toBe(rules);
      expect(privacy.querySelector('em')).toBe(emphasis);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([
    ['missing', '약관', '개인정보', '규칙을 확인하세요.'],
    ['repeated', '규칙', '개인정보', '규칙과 규칙을 확인하세요.'],
    ['same range', '규칙', '규칙', '규칙을 확인하세요.'],
    ['overlapping', '개인정보 처리방침', '처리방침', '개인정보 처리방침을 확인하세요.'],
    ['empty and failed', '', null, '짧']
  ])('keeps the full sentence and original fallback links for %s labels', async (_, first, second, sentence) => {
    const markup = '<p lang="en">Please check <a href="/rules">the rules</a> and ' +
      '<a href="/privacy">the privacy policy</a> before continuing.</p>';
    document.body.innerHTML = markup;
    const source = document.querySelector('p');
    const [rules, privacy] = source.querySelectorAll('a');
    const input = source.textContent;
    const translate = vi.fn(async (text) => {
      if (text === input) return sentence;
      if (text === 'the rules') return first;
      if (second === null) throw new Error('Label unavailable');
      return second;
    });
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    try {
      await session.start();
      expect(source.textContent).toBe(sentence + 'the rules the privacy policy');
      expect([...source.querySelectorAll('a')]).toEqual([rules, privacy]);
      expect(rules.textContent).toBe('the rules');
      expect(privacy.textContent).toBe('the privacy policy');
      expect(translate).toHaveBeenCalledTimes(3);
      expect(session.failedCount).toBe(0);
    } finally {
      session.stop();
    }
    expect(document.body.innerHTML).toBe(markup);
  });

  it.each(['href', 'source', 'mode', 'OFF', 'route'])('discards late link results after %s changes', async (change) => {
    document.body.innerHTML = '<p>You can <a href="/terms">read the policy</a> before signing up.</p>';
    const source = document.querySelector('p');
    const link = source.querySelector('a');
    const input = source.textContent;
    const sentence = '가입하기 전에 정책을 읽어 보세요.';
    const late = Promise.withResolvers();
    const translate = vi.fn(async (text) => text === input ? sentence : late.promise);
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      const started = session.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(translate.mock.calls.map(([text]) => text)).toEqual([input, 'read the policy']);
      expect(source.textContent).toBe(sentence + 'read the policy');
      if (change === 'href') link.href = '/updated';
      if (change === 'source') link.firstChild.data = 'read the latest policy';
      if (change === 'mode') session.applySettings({translationMode: 'translation-original'});
      if (change === 'OFF') session.stop();
      if (change === 'route') session.beginRouteChange({routeGeneration: 1});
      late.resolve('정책을 읽어 보세요');
      await vi.advanceTimersByTimeAsync(1);
      if (change === 'route') session.applyRouteDecision({routeGeneration: 1, continueTranslation: false});
      await started;
      expect(link.textContent).toBe(change === 'source' ? 'read the latest policy' : 'read the policy');
      expect(link.getAttribute('href')).toBe(change === 'href' ? '/updated' : '/terms');
      if (change === 'mode') expect(source.previousSibling.textContent).toBe(sentence);
      session.stop();
      expect(source.querySelector('a')).toBe(link);
      expect(source.textContent).toBe(change === 'source' ? input.replace('the policy', 'the latest policy') : input);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      late.resolve('');
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([true, false])('guards retained inline links after route continuation (switch=%s)', async (switchMode) => {
    document.body.innerHTML = '<p>You can <a href="/terms">read the policy</a> before signing up.</p>';
    const link = document.querySelector('a');
    const late = Promise.withResolvers();
    const sentence = '가입하기 전에 정책을 읽어 보세요.';
    const translate = vi.fn().mockResolvedValueOnce(sentence).mockReturnValueOnce(late.promise)
      .mockResolvedValue('정책을 읽어 보세요');
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      const started = session.start();
      await vi.advanceTimersByTimeAsync(1);
      expect(translate).toHaveBeenCalledTimes(2);
      session.beginRouteChange({routeGeneration: 1});
      session.applyRouteDecision({routeGeneration: 1, continueTranslation: true});
      if (switchMode) session.applySettings({translationMode: 'original-translation'});
      late.resolve('가입하기');
      await vi.advanceTimersByTimeAsync(600);
      await started;
      expect(translate).toHaveBeenCalledTimes(switchMode ? 2 : 3);
      expect(link.textContent).toBe(switchMode ? 'read the policy' : '정책을 읽어 보세요');
    } finally {
      session.stop();
      vi.useRealTimers();
    }
  });

  it.each([16, 32])('bounds observed work for %i reordered inline links', async (count) => {
    const ids = Array.from({length: count}, (_, i) => String(i).padStart(2, '0'));
    const parts = ids.map((id) => `<a href="/${id}">rule ${id}</a>`);
    const markup = `<main lang="en"><p>Check ${parts.join(' before checking ')} today.</p><p>Plain text.</p></main>`;
    document.body.innerHTML = markup;
    const main = document.querySelector('main');
    const source = main.firstChild;
    const input = source.textContent;
    const links = [...source.querySelectorAll('a')];
    const sentence = ids.toReversed().map((id) => '규칙 ' + id).join(', ') + '을 확인하세요.';
    const translate = vi.fn(async (text) => {
      if (text === input) return sentence;
      return text === 'Plain text.' ? '일반 문단입니다.' : text.replace('rule', '규칙');
    });
    const session = new PageSession({
      generation: 78, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    const {get} = Object.getOwnPropertyDescriptor(Node.prototype, 'childNodes');
    let visits = 0;
    vi.useFakeTimers();
    try {
      vi.spyOn(Node.prototype, 'childNodes', 'get').mockImplementation(function () {
        const children = get.call(this);
        visits += children.length;
        return children;
      });
      const elements = vi.spyOn(document, 'createElement');
      const markers = vi.spyOn(document, 'createComment');
      const timers = vi.spyOn(globalThis, 'setTimeout');
      observer.observe(main, {subtree: true, childList: true, characterData: true});
      await session.start();
      await vi.advanceTimersByTimeAsync(600);
      expect(source.textContent).toBe(sentence);
      expect([...source.querySelectorAll('a')].every((a, i) => a === links[count - i - 1])).toBe(true);
      expect(main.lastChild.textContent).toBe('일반 문단입니다.');
      expect(translate).toHaveBeenCalledTimes(count + 2);
      session.stop();
      writes.push(...observer.takeRecords());
      // At most one move per link in each direction, one pass to place
      // fallback labels and one to apply matches, with no per-link timers.
      const moves = writes.flatMap(({addedNodes}) => [...addedNodes]).filter((node) => node.localName === 'a');
      expect(moves.length).toBeLessThanOrEqual(2 * count);
      expect(writes.length).toBeLessThanOrEqual(18 * count + 12);
      expect(visits).toBeLessThanOrEqual(32 * count + 32);
      expect(elements.mock.calls.length + markers.mock.calls.length).toBeLessThanOrEqual(3 * count + 10);
      expect(timers.mock.calls.length).toBeLessThanOrEqual(1);
      expect(vi.getTimerCount()).toBe(0);
      expect(document.body.innerHTML).toBe(markup);
    } finally {
      observer.disconnect();
      vi.restoreAllMocks();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('shares pending label translations and keeps unmatched links after matched links', async () => {
    const markup = '<main lang="en"><p>Review <a href="/a">the policy</a> ' +
      'and then <a href="/b">the rules</a> before joining.</p>' +
      '<p>Check <a href="/c">the policy</a> before submitting.</p></main>';
    document.body.innerHTML = markup;
    const [first, second] = document.querySelectorAll('p');
    const [policy, rules, other] = document.querySelectorAll('a');
    const shared = Promise.withResolvers();
    const answers = new Map([[first.textContent, '가입 전에 규칙을 읽어 보세요.'],
      [second.textContent, '제출 전에 정책을 읽어 보세요.'], ['the rules', '규칙'], ['the policy', shared.promise]]);
    let active = 0;
    let peak = 0;
    const translate = vi.fn(async (text) => {
      peak = Math.max(peak, ++active);
      const value = await answers.get(text);
      active--;
      return value;
    });
    const session = new PageSession({
      generation: 78, document, concurrency: 2, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      const started = session.start();
      await vi.advanceTimersByTimeAsync(1);
      shared.resolve('정책');
      await started;
      await vi.advanceTimersByTimeAsync(600);
      expect(translate.mock.calls.map(([text]) => text).sort()).toEqual([...answers.keys()].sort());
      expect(peak).toBeLessThanOrEqual(2);
      expect(first.textContent).toBe('가입 전에 규칙을 읽어 보세요.the policy');
      expect(first.querySelector('a')).toBe(rules);
      expect(rules.textContent).toBe('규칙');
      expect(policy.textContent).toBe('the policy');
      expect(other.textContent).toBe('정책');
      session.stop();
      expect(document.body.innerHTML).toBe(markup);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('restores the original link and text after a site prepends text immediately before OFF', async () => {
    document.body.innerHTML = '<p>You can <a href="/terms">read the policy</a> before signing up.</p>';
    const source = document.querySelector('p');
    const [start, link, end] = source.childNodes;
    const label = link.firstChild;
    const added = document.createTextNode('Updated: ');
    const translation = '가입하기 전에 정책을 읽어 보세요.';
    const translate = vi.fn(async (text) => text === 'read the policy' ? '정책을 읽어 보세요' : translation);
    const session = new PageSession({
      generation: 71,
      document,
      settings: {translationMode: 'translation-only', translatePageTitle: false},
      provider: makeProvider({translate})
    });

    await session.start();
    expect(source.textContent).toBe(translation);
    expect(link.textContent).toBe('정책을 읽어 보세요');
    expect(link.firstChild).toBe(label);
    expect(translate.mock.calls.map(([text]) => text)).toEqual([
      'You can read the policy before signing up.', 'read the policy'
    ]);
    source.prepend(added);
    session.stop();

    expect(source.textContent).toBe('Updated: You can read the policy before signing up.');
    expect(source.childNodes).toHaveLength(4);
    [added, start, link, end].forEach((node, index) => expect(source.childNodes[index]).toBe(node));
    expect(link.firstChild).toBe(label);
    expect(link.getAttribute('href')).toBe('/terms');
    expect(label.data).toBe('read the policy');
  });

  it.each([
    ['translation-only', '<p>You can read the policy before signing up.</p>'],
    ['translation-original', '<div>First paragraph.<br><br>Second paragraph.</div>']
  ])('cleans detached %s sources before reuse and restart', async (translationMode, markup) => {
    document.body.innerHTML = `<main lang="en">${markup}</main><article lang="en"></article>`;
    const source = document.querySelector('main').firstChild;
    const first = source.firstChild;
    const translated = '가입하기 전에 정책을 읽어 보세요.';
    const session = new PageSession({
      generation: 71,
      document,
      settings: {translationMode, translatePageTitle: false},
      provider: makeProvider({translate: async () => translated})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const initial = source.textContent;
      expect(initial).toContain(translated);
      source.remove();
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.records.size).toBe(0);
      const detached = source.outerHTML;
      document.querySelector('article').append(source);
      for (let run = 0; run < 2; run += 1) {
        if (run) await session.start();
        await vi.advanceTimersByTimeAsync(500);
        expect(source.textContent).toBe(initial);
        const wrapper = '[data-translight-replacement-text]';
        expect(source.querySelector(`${wrapper} ${wrapper}`)).toBeNull();
        expect(source.querySelector(`${SEGMENT_SELECTOR} ${SEGMENT_SELECTOR}`)).toBeNull();
        session.stop();
        expect(source.outerHTML).toBe(markup);
        expect(source.firstChild).toBe(first);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(detached).toBe(markup);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('retranslates the full sentence when a site edits the original link', async () => {
    document.body.innerHTML = '<p id="source">Visit <a href="https://openai.com">OpenAI</a> docs</p>';
    const inputs = [];
    const session = new PageSession({
      generation: 42,
      document,
      settings: {
        translationMode: TRANSLATION_MODES.TRANSLATION_ORIGINAL,
        translatePageTitle: false
      },
      provider: makeProvider({
        translate: async (text) => {
          inputs.push(text);
          return `ko:${text}`;
        }
      })
    });

    const anchor = document.querySelector('a');
    const anchorText = anchor.firstChild;
    await session.start();
    expect(anchor.firstChild).toBe(anchorText);
    anchorText.data = 'OpenAI team';
    anchor.href = '/team';
    await wait();

    expect(inputs).toContain('Visit OpenAI docs');
    expect(inputs).toContain('Visit OpenAI team docs');
    expect(inputs).not.toContain(expect.stringContaining('ko:Visit OpenAI team docs'));
    expect(anchor.textContent).toBe('OpenAI team');
    expect(document.querySelector('translight-translation')?.textContent).toBe('ko:Visit OpenAI team docs');

    session.stop();
    expect(document.body.innerHTML).toBe(
      '<p id="source">Visit <a href="/team">OpenAI team</a> docs</p>'
    );
  });

  it.each([
    ['a characterData change', 'characterData'],
    ['a Text-node addition', 'text-addition']
  ])('retranslates the original link sentence after %s', async (_label, mutationKind) => {
    document.body.innerHTML = '<p id="source">Visit <a href="https://openai.com">OpenAI</a> docs</p>';
    const inputs = [];
    const session = new PageSession({
      generation: 421,
      document,
      observe: false,
      settings: {
        translationMode: TRANSLATION_MODES.TRANSLATION_ORIGINAL,
        translatePageTitle: false
      },
      provider: makeProvider({
        translate: async (text) => {
          inputs.push(text);
          return `ko:${text}`;
        }
      })
    });

    const anchor = document.querySelector('a');
    const anchorText = anchor.firstChild;
    await session.start();
    let mutation;
    if (mutationKind === 'characterData') {
      anchorText.data = 'OpenAI team';
      mutation = {type: 'characterData', target: anchorText};
    } else {
      const addedText = document.createTextNode(' team');
      anchor.appendChild(addedText);
      mutation = {type: 'childList', target: anchor, addedNodes: [addedText], removedNodes: []};
    }
    session.handleMutations([mutation]);
    await wait();

    expect(inputs).toEqual(['Visit OpenAI docs', 'Visit OpenAI team docs']);
    expect(inputs).not.toContain(expect.stringContaining('ko:'));
    expect(anchor.textContent).toBe('OpenAI team');
    session.stop({notify: false});
    expect(document.querySelector('#source').textContent).toBe('Visit OpenAI team docs');
  });

  it.each(Object.values(TRANSLATION_MODES).flatMap((mode) =>
    ['highlight', 'none'].map((style) => [mode, style])
  ))('keeps observed Korean output stable in %s with %s, including cache hits', async (translationMode, displayStyle) => {
    const original = 'This is a beautiful day.';
    const translated = '오늘은 좋은 날입니다.';
    const markup = `<main lang="en"><p>${original}</p></main>`;
    document.body.innerHTML = markup;
    const main = document.querySelector('main');
    const expected = {
      'original-translation': [original, translated],
      'translation-original': [translated, original],
      'translation-only': [translated]
    }[translationMode];
    const displayed = () => [...main.children].map((element) => element.textContent);
    const translate = vi.fn(async () => translated);
    const statuses = [];
    const session = new PageSession({
      generation: 70,
      document,
      observe: true,
      settings: {translationMode, displayStyle, translatePageTitle: false},
      provider: makeProvider({translate}),
      sendStatus: ({status}) => statuses.push(status)
    });
    const writes = [];
    const observer = new MutationObserver((records) => writes.push(...records));
    const recover = vi.spyOn(session, 'recoverMissingTranslations');
    vi.useFakeTimers();
    try {
      for (let run = 0; run < 2; run += 1) {
        statuses.length = 0;
        await session.start();
        expect(displayed()).toEqual(expected);
        expect(session.mutationTimer).toBeNull();
        expect(session.recoveryTimer).toBeNull();
        observer.observe(main, {subtree: true, childList: true, characterData: true, attributes: true});
        const initialStatuses = [...statuses];
        expect(statuses.filter((status) => status === 'ACTIVE')).toHaveLength(1);
        for (const delay of [110, 350, 400]) {
          await vi.advanceTimersByTimeAsync(delay);
          expect(displayed()).toEqual(expected);
        }
        // A wider host rescan must recognize a live replacement, too.
        main.setAttribute('lang', 'en-US');
        await vi.advanceTimersByTimeAsync(500);
        expect(displayed()).toEqual(expected);
        expect(writes.filter((record) => record.target !== main || record.attributeName !== 'lang')).toHaveLength(0);
        expect(translate.mock.calls.map(([text]) => text)).toEqual([original]);
        expect(session.translatedCount).toBe(1);
        expect(statuses).toEqual(initialStatuses);
        expect(recover).not.toHaveBeenCalled();
        observer.disconnect();
        session.stop();
        main.setAttribute('lang', 'en');
        expect(document.body.innerHTML).toBe(markup);
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      observer.disconnect();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([
    ['translation-only', 'highlight'],
    ['translation-original', 'highlight'],
    ['translation-original', 'none']
  ])('handles a site edit in the same observer batch as %s writes with %s', async (translationMode, displayStyle) => {
    const markup = '<main lang="en"><p>This is a <em>beautiful</em> day.<span translate="no">Label</span></p></main>';
    document.body.innerHTML = markup;
    const inline = document.querySelector('em').firstChild;
    const label = document.querySelector('[translate="no"]');
    const calls = [];
    const result = '오늘은 산책하기에 정말 좋은 날입니다.';
    const session = new PageSession({
      generation: 70,
      document,
      settings: {translationMode, displayStyle, translatePageTitle: false},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return calls.length === 1 ? '오늘은 좋은 날입니다.' : result;
        }
      })
    });
    const batches = vi.spyOn(session, 'handleMutations');
    // The first write can be a text replacement without any child insertion.
    const site = new MutationObserver(() => {
      site.disconnect();
      inline.data = 'wonderful';
    });
    site.observe(document.querySelector('main'), {subtree: true, childList: true, characterData: true});
    vi.useFakeTimers();
    try {
      await session.start();
      expect(batches.mock.calls.some(([records]) =>
        records.filter(({type, target}) => type === 'characterData' && target === inline).length >= 2
      )).toBe(true);
      await vi.advanceTimersByTimeAsync(960);
      expect(calls).toEqual(['This is a beautiful day.', 'This is a wonderful day.']);
      expect(session.translatedCount).toBe(2);
      expect(document.querySelector('p').textContent).toBe(result + 'Label');
      expect(label.textContent).toBe('Label');
      expect([...document.querySelectorAll('translight-translation')].map((el) => el.textContent))
        .toEqual(translationMode === 'translation-only' ? [] : ['This is a wonderful day.']);
      session.stop();
      expect(document.body.innerHTML).toBe(markup.replace('beautiful', 'wonderful'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      site.disconnect();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([50, 100])('bounds observer work for %i highlighted inline replacements', async (count) => {
    document.body.innerHTML = `<main lang="en"><p>${'<em>English word </em>'.repeat(count)}</p></main>`;
    const translated = '좋은 날입니다. '.repeat(count).trim();
    const session = new PageSession({
      generation: 70,
      document,
      settings: {translationMode: 'translation-original', displayStyle: 'highlight', translatePageTitle: false},
      provider: makeProvider({translate: async () => translated})
    });
    let observed = 0;
    let reads = 0;
    let styles = 0;
    const handle = session.handleMutations.bind(session);
    const nodeValue = vi.spyOn(Node.prototype, 'nodeValue', 'get');
    const style = vi.spyOn(window, 'getComputedStyle');
    vi.spyOn(session, 'handleMutations').mockImplementation((records) => {
      observed += records.length;
      const before = nodeValue.mock.calls.length;
      const beforeStyles = style.mock.calls.length;
      handle(records);
      reads += nodeValue.mock.calls.length - before;
      styles += style.mock.calls.length - beforeStyles;
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const collect = vi.spyOn(session, 'collectBlocks');
      await vi.advanceTimersByTimeAsync(860);
      expect(observed).toBeGreaterThanOrEqual(count);
      // Per inline node: one text write and three childList records for wrapping.
      expect(observed).toBeLessThanOrEqual(4 * count + 5);
      expect(reads).toBeLessThanOrEqual(2 * count);
      expect(styles).toBe(0);
      for (const displayStyle of ['none', 'highlight']) {
        observed = 0;
        nodeValue.mockClear();
        style.mockClear();
        session.applySettings({displayStyle});
        await vi.advanceTimersByTimeAsync(500);
        // Move the text out of or into its wrapper. No source restoration or recollection.
        expect(observed).toBeLessThanOrEqual(3 * count);
        expect(nodeValue.mock.calls.length).toBeLessThanOrEqual(count);
        expect(style.mock.calls.length).toBeLessThanOrEqual(count);
        expect(document.querySelectorAll('[data-translight-replacement-text]'))
          .toHaveLength(displayStyle === 'none' ? 0 : count);
        expect(document.querySelector('p').textContent).toBe(translated);
        expect(vi.getTimerCount()).toBe(0);
      }
      expect(collect).not.toHaveBeenCalled();
      expect(document.querySelector('p').textContent).toBe(translated);
    } finally {
      nodeValue.mockRestore();
      style.mockRestore();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([4, 8])('plans the final placement for %i sets of observed blocks', async (count) => {
    const row = '<p>This is a paragraph.</p><ul><li>This is a list item.</li></ul>' +
      '<table><tbody><tr><td>This is a table cell.</td></tr></tbody></table>' +
      '<article style="display:flex;flex-direction:column-reverse"><p style="display:flex">This is a card.</p></article>' +
      '<div>This is a mixed block.<p>123</p></div>';
    document.body.innerHTML = `<main lang="en">${row.repeat(count)}</main>`;
    const main = document.querySelector('main');
    const total = 5 * count;
    const translate = vi.fn(async () => '짧은 한국어 문장입니다.');
    const session = new PageSession({
      generation: 77, document, provider: makeProvider({translate}),
      settings: {translationMode: 'translation-only', translatePageTitle: false}
    });
    const changes = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(main, {subtree: true, childList: true, characterData: true});
    const batches = vi.spyOn(session, 'handleMutations');
    const styles = vi.spyOn(window, 'getComputedStyle');
    const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get');
    vi.useFakeTimers();
    try {
      const started = session.start();
      await vi.advanceTimersByTimeAsync(500);
      await started;
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.records.size).toBe(total);
      expect([...session.renderer.records.values()].every(({element}) =>
        element.textContent.startsWith('짧은 한국어 문장입니다.'))).toBe(true);
      const observed = batches.mock.calls.flatMap(([records]) => records);
      // Only the final in-place text write per source, with no label to measure or recover.
      expect(changes.filter(({type}) => type === 'childList')).toHaveLength(0);
      expect(changes).toHaveLength(total);
      expect(widths).not.toHaveBeenCalled();
      expect(styles.mock.calls.length).toBeLessThanOrEqual(15 * total);
      expect(batches.mock.calls.length).toBeLessThanOrEqual(total);
      expect(observed).toHaveLength(total);

      for (const translationMode of ['translation-only', 'original-translation', 'translation-original']) {
        session.applySettings({translationMode});
        await vi.advanceTimersByTimeAsync(500);
        expect(main.querySelectorAll('translight-translation')).toHaveLength(
          translationMode === 'translation-only' ? 0 : total
        );
        changes.length = 0;
        styles.mockClear();
        widths.mockClear();
        session.applySettings({translationMode});
        await vi.advanceTimersByTimeAsync(500);
        expect(changes).toHaveLength(0);
        // Per set, at most twenty computed styles and one ordinary paragraph width.
        expect.soft(styles.mock.calls.length, translationMode).toBeLessThanOrEqual(4 * total);
        expect(widths.mock.calls.length).toBeLessThanOrEqual(count);
      }
      expect(translate).toHaveBeenCalledTimes(5);
      expect(vi.getTimerCount()).toBe(0);
      session.stop();
      expect(main.innerHTML).toBe(row.repeat(count));
    } finally {
      observer.disconnect();
      vi.restoreAllMocks();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([100, 200])('limits settings updates to the affected presentation of %i observed paragraphs', async (count) => {
    document.title = 'An English title';
    document.body.innerHTML = '<main lang="en">' + Array.from({length: count}, (_, i) =>
      `<p>This is English story number ${i}.</p>`).join('') + '</main>';
    const main = document.querySelector('main');
    const translated = '고정된 한국어 번역문입니다.';
    const translate = vi.fn(async (text) => text === 'An English title' ? '한국어 제목' : translated);
    const session = new PageSession({
      generation: 82, document, provider: makeProvider({translate}), settings: {translatePageTitle: false}
    });
    const changes = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      const {renderer} = session;
      const labels = [...main.querySelectorAll('[data-translight-text]')];
      expect(labels).toHaveLength(count);
      expect(translate).toHaveBeenCalledTimes(count);
      const visits = countVisits(renderer.records, 'values');
      const reads = [
        vi.spyOn(window, 'getComputedStyle'),
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get'),
        vi.spyOn(Element.prototype, 'getBoundingClientRect')
      ];
      const timers = vi.spyOn(globalThis, 'setTimeout');
      const frames = vi.spyOn(window, 'requestAnimationFrame');
      observer.observe(main, {subtree: true, attributes: true, childList: true, characterData: true});
      observer.observe(renderer.style, {childList: true});
      const check = async (settings, {sheet = 0, styles = 0, requests = 0} = {}) => {
        const before = visits();
        translate.mockClear();
        changes.length = 0;
        for (const spy of [...reads, timers, frames]) spy.mockClear();
        session.applySettings(settings);
        await vi.advanceTimersByTimeAsync(500);
        const body = changes.filter(({target}) => target !== renderer.style);
        expect.soft({
          visits: visits() - before,
          bodyWrites: body.length,
          styles: body.filter(({attributeName}) => attributeName === 'data-translight-style').length,
          sheet: changes.length - body.length,
          requests: translate.mock.calls.length,
          layout: reads.reduce((sum, spy) => sum + spy.mock.calls.length, 0),
          scheduled: timers.mock.calls.length + frames.mock.calls.length,
          pending: vi.getTimerCount()
        }, JSON.stringify(settings)).toEqual({
          visits: styles, bodyWrites: styles, styles, sheet, requests, layout: 0, scheduled: 0, pending: 0
        });
        expect(labels.every((node) => node.isConnected && node.textContent === translated)).toBe(true);
      };

      await check(session.settings);
      await check({autoTranslateSameSite: true});
      await check({
        styleColor: '  #fff4bf ', bold: 'false', autoTranslateSites: ['https://example.com'], targetLanguage: 'invalid'
      });
      expect(session.settings).toMatchObject({autoTranslateSameSite: true, autoTranslateSites: ['example.com']});
      await check({translatePageTitle: true}, {requests: 1});
      expect(document.title).toBe('한국어 제목');
      await check({translatePageTitle: false});
      expect(document.title).toBe('An English title');
      await check({styleColor: '#ACCDEF', textColor: '#374ABC'}, {sheet: 1});
      await check({bold: true, italic: true}, {sheet: 1});
      await check({displayStyle: 'solid-border'}, {styles: count});
      expect(main.querySelectorAll('translight-translation[data-translight-style="solid-border"]')).toHaveLength(count);
    } finally {
      observer.disconnect();
      vi.restoreAllMocks();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('applies mode changes without calling the provider again', async () => {
    document.body.innerHTML = '<p>Mode paragraph.</p>';
    let calls = 0;
    const session = new PageSession({
      generation: 5,
      document,
      settings: {translationMode: 'original-translation'},
      provider: makeProvider({translate: async (text) => { calls += 1; return `ko:${text}`; }})
    });

    await session.start();
    const before = calls;
    session.applySettings({translationMode: 'translation-only', displayStyle: 'solid-border'});
    expect(calls).toBe(before);
    expect(document.querySelector('p').textContent).toBe('ko:Mode paragraph.');
    expect(document.querySelector('translight-translation')).toBeNull();
    expect(document.querySelector('p').getAttribute('data-translight-replaced')).toBe('true');
    expect(document.querySelector('p').hasAttribute('data-translight-style')).toBe(false);
    session.applySettings({translationMode: 'translation-original'});
    const source = document.querySelector('p');
    expect(source.textContent).toBe('Mode paragraph.');
    expect(source.previousElementSibling?.textContent).toBe('ko:Mode paragraph.');
    expect(source.hasAttribute('data-translight-style')).toBe(false);
    expect(source.previousElementSibling?.getAttribute('data-translight-style')).toBe('solid-border');
    await wait();
    expect(calls).toBe(before);
    session.stop();
    expect(document.querySelector('p').textContent).toBe('Mode paragraph.');
  });

  it('respects the page-title setting and applies it to an open session', async () => {
    document.title = 'Untitled page';
    document.body.innerHTML = '<p>Title setting.</p>';
    const session = new PageSession({
      generation: 51,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    await session.start();
    expect(document.title).toBe('Untitled page');
    session.applySettings({translatePageTitle: true});
    await wait(20);
    expect(document.title).toBe('ko:Untitled page');
    session.applySettings({translatePageTitle: false});
    expect(document.title).toBe('Untitled page');
    session.stop();
  });

  it('keeps page titles translation-only even in translation-original mode', async () => {
    document.title = 'Original title';
    document.body.innerHTML = '<p>Title mode.</p>';
    const session = new PageSession({
      generation: 52,
      document,
      settings: {
        translationMode: TRANSLATION_MODES.TRANSLATION_ORIGINAL,
        translatePageTitle: true
      },
      provider: makeProvider()
    });

    await session.start();

    expect(document.title).toBe('ko:Original title');
    expect(document.title).not.toContain('Original title\n');
    session.stop();
    expect(document.title).toBe('Original title');
  });

  it('retranslates a title when a site replaces the title element', async () => {
    document.title = 'First title';
    document.body.innerHTML = '<p>Title replacement.</p>';
    const session = new PageSession({
      generation: 53,
      document,
      settings: {translatePageTitle: true},
      provider: makeProvider()
    });

    await session.start();
    expect(document.title).toBe('ko:First title');

    const replacement = document.createElement('title');
    replacement.textContent = 'Second title';
    document.head.replaceChild(replacement, document.querySelector('title'));
    await wait();

    expect(document.title).toBe('ko:Second title');
    session.stop();
  });

  async function startWithPendingTitle() {
    document.title = 'First story.';
    document.body.innerHTML = '<p>This is the first story.</p>';
    const requests = [];
    const session = new PageSession({
      generation: 72,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider({
        translate: (text) => {
          if (text === 'This is the first story.') return Promise.resolve('본문입니다.');
          const {promise, resolve} = Promise.withResolvers();
          requests.push({text, resolve});
          return promise;
        }
      })
    });
    await session.start();
    session.applySettings({translatePageTitle: true});
    return {session, requests};
  }

  it.each(['observe', 'disable', 'route', 'stop', 'response queued'])(
    'preserves a site title during the first title request (%s)', async (action) => {
      vi.useFakeTimers();
      const {session, requests} = await startWithPendingTitle();
      const siteTitle = '새로운 제목입니다.';
      const writes = [];
      const observer = new MutationObserver((records) => writes.push(...records));
      observer.observe(document.querySelector('title'), {subtree: true, childList: true, characterData: true});
      try {
        expect(requests.map(({text}) => text)).toEqual(['First story.']);
        // A queued continuation can run before the title observer sees the edit.
        if (action === 'response queued') requests[0].resolve('첫 기사입니다.');
        document.title = siteTitle;
        if (action === 'disable') session.applySettings({translatePageTitle: false});
        if (action === 'route') {
          session.beginRouteChange({routeGeneration: 1});
          session.applyRouteDecision({routeGeneration: 1, continueTranslation: true});
        }
        if (action === 'stop') session.stop();
        await vi.advanceTimersByTimeAsync(500);
        const before = document.title;
        if (action !== 'response queued') requests[0].resolve('첫 기사입니다.');
        await vi.advanceTimersByTimeAsync(500);
        const after = document.title;
        expect(document.body.textContent).toBe(action === 'stop'
          ? 'This is the first story.' : 'This is the first story.본문입니다.');
        session.stop();
        await vi.advanceTimersByTimeAsync(500);
        expect([before, after, document.title]).toEqual([siteTitle, siteTitle, siteTitle]);
        expect(requests.map(({text}) => text)).toEqual(['First story.']);
        expect(writes).toHaveLength(1);
      } finally {
        observer.disconnect();
        session.stop({notify: false});
        vi.useRealTimers();
      }
    }
  );

  it('does not recreate a removed title when the pending response arrives', async () => {
    const {session, requests} = await startWithPendingTitle();
    try {
      document.querySelector('title').remove();
      await wait(0);
      requests[0].resolve('첫 기사입니다.');
      await wait(0);
      expect(document.querySelector('title')).toBeNull();
      session.stop();
      expect(document.querySelector('title')).toBeNull();
    } finally {
      session.stop({notify: false});
    }
  });

  it('applies only the latest English title and restores its source on stop', async () => {
    const {session, requests} = await startWithPendingTitle();
    try {
      const replacement = document.createElement('title');
      replacement.textContent = 'Second story.';
      document.querySelector('title').replaceWith(replacement);
      await wait(0);
      document.title = 'Third story.';
      await wait(0);
      // A new head mutation while the same title is pending must not restart it.
      const meta = document.createElement('meta');
      document.head.append(meta);
      await wait(0);
      meta.remove();
      await wait(0);
      expect(requests.map(({text}) => text)).toEqual(['First story.', 'Second story.', 'Third story.']);
      requests[2].resolve('세 번째 기사입니다.');
      await wait(0);
      expect(document.title).toBe('세 번째 기사입니다.');
      requests[1].resolve('두 번째 기사입니다.');
      requests[0].resolve('첫 기사입니다.');
      await wait(0);
      expect(document.title).toBe('세 번째 기사입니다.');
      expect(requests).toHaveLength(3);
      session.stop();
      expect(document.title).toBe('Third story.');
    } finally {
      session.stop({notify: false});
    }
  });

  it('does not restore a site-owned replacement with the same translated title', async () => {
    const {session, requests} = await startWithPendingTitle();
    try {
      requests[0].resolve('첫 기사입니다.');
      await wait(0);
      expect(document.title).toBe('첫 기사입니다.');
      const title = document.querySelector('title');
      const replacement = title.cloneNode(true);
      title.replaceWith(replacement);
      session.stop();
      expect(document.querySelector('title')).toBe(replacement);
      expect(document.title).toBe('첫 기사입니다.');
    } finally {
      session.stop({notify: false});
    }
  });

  it.each([30, 60])('bounds observer work for %i title updates with as many body records', async (count) => {
    document.title = '새로운 제목입니다.';
    document.body.innerHTML = Array.from({length: count}, (_, index) =>
      `<p>This is the first story number ${index}.</p>`
    ).join('');
    const translate = vi.fn(async () => '이야기입니다.');
    const session = new PageSession({
      generation: 72,
      document,
      settings: {translatePageTitle: true},
      provider: makeProvider({translate})
    });
    let visits = 0;
    const mutations = [];
    const observer = new MutationObserver((records) => mutations.push(...records));
    vi.useFakeTimers();
    let timers;
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      const records = session.renderer.records;
      expect(records.size).toBe(count);
      const values = records.values.bind(records);
      vi.spyOn(records, 'values').mockImplementation(function* () {
        for (const record of values()) {
          visits += 1;
          yield record;
        }
      });
      translate.mockClear();
      observer.observe(document.head, {subtree: true, childList: true, characterData: true});
      timers = vi.spyOn(globalThis, 'setTimeout');
      const collect = vi.spyOn(session, 'collectBlocks');
      for (let index = 0; index < count; index += 1) {
        const source = `This is the new story ${index}.`;
        if (index >= count / 2) {
          const replacement = document.createElement('title');
          replacement.textContent = source;
          document.querySelector('title').replaceWith(replacement);
        } else {
          document.title = source;
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(document.title).toBe('이야기입니다.');
      }
      await vi.advanceTimersByTimeAsync(500);
      // One site write and one translation per update. No body work or timers.
      expect({
        requests: translate.mock.calls.length,
        writes: mutations.length,
        visits,
        timers: timers.mock.calls.length,
        collections: collect.mock.calls.length
      }).toEqual({requests: count, writes: 2 * count, visits: 0, timers: 0, collections: 0});

      // Teardown also removes the renderer's stylesheet from <head>.
      mutations.length = 0;
      const title = document.querySelector('title');
      session.stop();
      await vi.advanceTimersByTimeAsync(500);
      expect(document.title).toBe(`This is the new story ${count - 1}.`);
      expect(mutations.filter(({target}) => target === title)).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      timers?.mockRestore();
      observer.disconnect();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('does not translate a title after its content changes to Korean', async () => {
    document.documentElement.lang = 'ko-KR';
    document.title = 'Initial English title';
    document.body.innerHTML = '<p>English body content keeps the session active.</p>';
    const calls = [];
    const session = new PageSession({
      generation: 54,
      document,
      settings: {translatePageTitle: true},
      provider: makeProvider({
        translate: async (text) => {
          calls.push(text);
          return `ko:${text}`;
        }
      })
    });

    await session.start();
    expect(document.title).toBe('ko:Initial English title');

    document.title = '한국어 제목으로 변경되었습니다.';
    await wait();

    expect(document.title).toBe('한국어 제목으로 변경되었습니다.');
    expect(calls).toEqual(['Initial English title', 'English body content keeps the session active.']);
    session.stop();
    document.documentElement.removeAttribute('lang');
  });

  it('does not schedule recovery for its own generated translation insertions', async () => {
    document.body.innerHTML = Array.from({length: 120}, (_, index) => `
      <div class="metacritic-card-${index}">
        <div class="card-content">
          <p>This is Metacritic card ${index} with enough English content to translate.</p>
        </div>
      </div>
    `).join('');
    const session = new PageSession({
      generation: 55,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });
    const recoverySpy = vi.spyOn(session, 'scheduleTranslationRecovery');

    try {
      await session.start();
      await wait(50);

      expect(recoverySpy).not.toHaveBeenCalled();
    } finally {
      session.stop({notify: false});
    }
  });

  it('does not scan translation records for generated-only insertion batches', async () => {
    document.body.innerHTML = '<p id="seed">The seed paragraph keeps the session active.</p>';
    const session = new PageSession({
      generation: 56,
      document,
      settings: {translatePageTitle: false},
      observe: false,
      provider: makeProvider()
    });

    await session.start();
    const prune = vi.spyOn(session.renderer, 'pruneDisconnected');
    const visits = countVisits(session.renderer.records, 'values');

    const createGeneratedRecords = (count) => Array.from({length: count}, (_, index) => {
      const source = document.createElement('p');
      source.textContent = `Generated batch source ${count}-${index} has enough English text.`;
      document.body.appendChild(source);
      const translation = session.renderer.insert({
        element: source,
        sourceId: `generated-batch-${count}-${index}`,
        text: source.textContent,
        translatedText: `ko:${source.textContent}`
      });
      return {
        type: 'childList',
        target: translation.parentNode,
        addedNodes: [translation],
        removedNodes: []
      };
    });
    const handleGeneratedBatches = (count) => {
      const records = createGeneratedRecords(count);
      for (let index = 0; index < records.length; index += 3) {
        session.handleMutations(records.slice(index, index + 3));
      }
      expect(prune).not.toHaveBeenCalled();
      return visits();
    };

    try {
      expect(handleGeneratedBatches(120)).toBe(0);
      expect(handleGeneratedBatches(240)).toBe(0);

      const hostUpdate = document.createElement('div');
      document.body.appendChild(hostUpdate);
      session.handleMutations([{
        type: 'childList',
        target: document.body,
        addedNodes: [hostUpdate],
        removedNodes: []
      }]);
      const pendingMutationTimer = session.mutationTimer;
      expect(pendingMutationTimer).not.toBeNull();
      const generatedRecord = createGeneratedRecords(1)[0];
      session.handleMutations([generatedRecord]);
      expect(session.mutationTimer).toBe(pendingMutationTimer);

      const seed = document.querySelector('#seed');
      seed.remove();
      session.handleMutations([{
        type: 'childList',
        target: document.body,
        addedNodes: [],
        removedNodes: [seed]
      }]);
      await wait(120);

      expect(prune).toHaveBeenCalledTimes(1);
      expect(visits()).toBe(0);
      expect(session.renderer.hasRecord(seed)).toBe(false);
    } finally {
      prune.mockRestore();
      session.stop({notify: false});
    }
  });

  it.each([
    [120, 40],
    [240, 80]
  ])('does not run a full recovery scan for repeated unrelated host additions (%i records, %i callbacks)', async (recordCount, callbackCount) => {
    document.body.innerHTML = Array.from({length: recordCount}, (_, index) =>
      `<p>Stable host source ${index} with enough English text for recovery.</p>`
    ).join('');
    const session = new PageSession({
      generation: 58 + recordCount,
      document,
      settings: {translatePageTitle: false},
      observe: false,
      provider: makeProvider()
    });

    await session.start();
    const getMissingTranslations = vi.spyOn(session.renderer, 'getMissingTranslations');
    const getRecoveryState = vi.spyOn(session.renderer, 'getRecoveryState');
    const pruneDisconnected = vi.spyOn(session.renderer, 'pruneDisconnected');
    const restoreChangedSources = vi.spyOn(session.renderer, 'restoreChangedSources');

    try {
      for (let index = 0; index < callbackCount; index += 1) {
        const added = document.createElement('meta');
        added.setAttribute('data-host-update', String(index));
        document.body.appendChild(added);
        session.handleMutations([{
          type: 'childList',
          target: document.body,
          addedNodes: [added],
          removedNodes: []
        }]);
      }
      await wait(140);

      expect(getMissingTranslations).not.toHaveBeenCalled();
      expect(getRecoveryState).not.toHaveBeenCalled();
      expect(pruneDisconnected).not.toHaveBeenCalled();
      expect(restoreChangedSources).not.toHaveBeenCalled();
    } finally {
      session.stop({notify: false});
    }
  });

  // Track elements actually enumerated, including labels inserted earlier in a batch.
  function countVisits(collection, method = Symbol.iterator) {
    const iterate = collection[method].bind(collection);
    let visits = 0;
    vi.spyOn(collection, method).mockImplementation(function* () {
      for (const item of iterate()) {
        visits += 1;
        yield item;
      }
    });
    return () => visits;
  }

  it.each([100, 200])('bounds observed batch recovery and local deletions among %i records', async (count) => {
    document.body.innerHTML = '<aside><span>•</span></aside><div><aside><span>•</span></aside></div>' +
      '<main lang="en">' + Array.from({length: count}, (_, i) =>
        `<p>This is English story number ${i}.</p>`).join('') + '</main>';
    const main = document.querySelector('main');
    const sources = [...main.children];
    const translate = vi.fn(async (text) => `한글 번역 ${text.match(/\d+/)[0]}.`);
    const session = new PageSession({
      generation: 80, document, provider: makeProvider({translate}), settings: {translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      await session.start();
      await vi.advanceTimersByTimeAsync(500);
      const {renderer} = session;
      const labels = [...main.querySelectorAll('translight-translation')];
      expect(labels).toHaveLength(count);
      const visits = countVisits(renderer.records, 'values');
      for (const span of document.querySelectorAll('aside > span')) {
        span.remove();
        await vi.advanceTimersByTimeAsync(500);
        expect.soft(visits()).toBe(0);
      }

      const collect = vi.spyOn(session, 'collectBlocks');
      const recovery = vi.spyOn(session, 'recoverMissingTranslations');
      const checked = vi.spyOn(renderer, 'getRecoveryState');
      const siblings = countVisits(main.children);
      const matches = Element.prototype.matches;
      let comparisons = 0;
      vi.spyOn(Element.prototype, 'matches').mockImplementation(function (selector) {
        if (selector === 'translight-translation' && this.tagName === 'P') comparisons += 1;
        return matches.call(this, selector);
      });
      for (const label of labels) label.remove();
      await vi.advanceTimersByTimeAsync(349);
      expect(main.childElementCount).toBe(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(main.childElementCount).toBe(count * 2);
      await vi.advanceTimersByTimeAsync(500);
      // K missing labels and S siblings allow one parent scan plus one lookup per source.
      expect(checked).toHaveBeenCalledTimes(count);
      expect.soft(siblings()).toBeLessThanOrEqual(count);
      expect.soft(comparisons).toBeLessThanOrEqual(count);
      expect(recovery).toHaveBeenCalledTimes(1);
      expect(collect).not.toHaveBeenCalled();
      expect(translate).toHaveBeenCalledTimes(count);
      expect(main.childElementCount).toBe(count * 2);
      expect(sources.every((source, i) =>
        main.children[2 * i] === source && source.nextSibling === labels[i] &&
        source.textContent === `This is English story number ${i}.` &&
        labels[i].textContent === `한글 번역 ${i}.` &&
        source.dataset.translightSourceId === labels[i].dataset.translightSourceId
      )).toBe(true);
      sources[0].remove();
      await vi.advanceTimersByTimeAsync(500);
      expect(labels[0].isConnected).toBe(false);
      expect(renderer.records.size).toBe(count - 1);
      expect(visits()).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it('rechecks detached subtrees after a source reconnects during the debounce', async () => {
    document.body.innerHTML = '<div lang="en"><article><p>First story.</p><p>Second story.</p></article></div>';
    const [firstSource, secondSource] = document.querySelectorAll('p');
    const session = new PageSession({
      generation: 80, document, provider: makeProvider(), settings: {translatePageTitle: false}
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const record = session.renderer.getRecordForElement(firstSource);
      const other = secondSource.nextSibling;
      const host = document.querySelector('div');
      const button = document.createElement('button');
      button.textContent = '사이트 버튼';
      secondSource.append(button);
      host.firstChild.remove();
      await vi.advanceTimersByTimeAsync(20);
      expect(session.renderer.records.size).toBe(2);
      host.append(firstSource);
      await vi.advanceTimersByTimeAsync(500);
      expect(session.renderer.records.size).toBe(1);
      expect(session.renderer.getRecordForElement(firstSource)).toBe(record);
      expect(firstSource.nextSibling).toBe(record.translation);
      expect(other.parentNode).toBeNull();
      expect(secondSource.lastChild).toBe(button);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.stop({notify: false});
      vi.useRealTimers();
    }
  });

  it.each([['grid', 15], ['grid', 30], ['reconnected grid', 3], ['table', 3]])(
    'keeps connected clones in order during %s batch recovery (%i labels)', async (kind, count) => {
      const grid = kind !== 'table';
      const items = Array.from({length: count}, (_, i) => grid
        ? `<div style="display:flex">First source item ${i}.</div>`
        : `<nobr><a href="#item${i}">First source item ${i}.</a></nobr>`).join('');
      document.body.innerHTML = '<article lang="en">' + (grid
        ? `<div style="display:grid;grid-template-columns:300px;grid-template-rows:${'30px '.repeat(count)}">${items}</div>`
        : `<table><tbody><tr><td>${items}</td></tr></tbody></table>`) +
        '<aside translate="no">Tail</aside></article>';
      const host = document.querySelector('article');
      const tail = host.lastChild;
      const sources = [...host.querySelectorAll(grid ? 'div > div' : 'nobr')];
      const translate = vi.fn(async (text) => `번역 ${text.match(/\d+/)[0]}`);
      const session = new PageSession({
        generation: 80, document, provider: makeProvider({translate}), settings: {translatePageTitle: false}
      });
      vi.useFakeTimers();
      try {
        await session.start();
        await vi.advanceTimersByTimeAsync(500);
        const records = sources.map((source) => session.renderer.getRecordForElement(source));
        const labels = records.map((record) => record.translation);
        const parent = labels[0].parentElement;
        expect(parent).toBe(grid ? host : host.querySelector('[data-translight-table-link-group]'));
        const container = sources[0].parentElement;
        const visitSources = countVisits(container.children);
        const visitLabels = countVisits(parent.children);
        const queries = vi.spyOn(container, 'querySelector');
        const order = vi.spyOn(Node.prototype, 'compareDocumentPosition');
        for (const [i, label] of labels.entries()) {
          if (i % 3 === 1) {
            labels[i] = label.cloneNode(true);
            label.replaceWith(labels[i]);
          } else label.remove();
        }
        // Reattaching a source also invalidates the grid order index while the labels are missing.
        if (kind === 'reconnected grid') container.append(sources.at(-1));
        await vi.advanceTimersByTimeAsync(500);
        // The grid host also contains the grid and the site's trailing aside.
        expect(visitSources()).toBeLessThanOrEqual(grid ? count : count + 1);
        expect(visitLabels()).toBeLessThanOrEqual(count / 3 + (grid ? 2 : 0));
        if (grid) {
          expect(queries.mock.calls.filter(([selector]) => selector === 'translight-translation').length)
            .toBeLessThanOrEqual(1);
          expect(order.mock.calls.length).toBeLessThanOrEqual(5 * count * Math.ceil(Math.log2(count + 1)));
        }
        const live = [...host.querySelectorAll('translight-translation')];
        expect(live).toHaveLength(count);
        expect(live.map((label) => label.textContent)).toEqual(sources.map((_, i) => `번역 ${i}`));
        expect(records.every((record, i) =>
          record.translation === labels[i] && live[i] === labels[i] && labels[i].parentElement === parent &&
          record.recoveryAttempts === (i % 3 === 1 ? 0 : 1)
        )).toBe(true);
        expect(host.lastChild).toBe(tail);
        expect(translate).toHaveBeenCalledTimes(count);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.restoreAllMocks();
        session.stop({notify: false});
        vi.useRealTimers();
      }
      expect(host.querySelector('translight-translation')).toBeNull();
      expect(tail.textContent).toBe('Tail');
    }
  );

  it('recovers a removed translation without scanning unrelated records', async () => {
    document.body.innerHTML = Array.from({length: 120}, (_, index) =>
      `<p>Recoverable source paragraph ${index} has enough English text.</p>`
    ).join('');
    const session = new PageSession({
      generation: 57,
      document,
      settings: {translatePageTitle: false},
      provider: makeProvider()
    });

    try {
      await session.start();
      const getMissingTranslations = vi.spyOn(session.renderer, 'getMissingTranslations');
      const translation = document.querySelector('translight-translation');
      translation.remove();
      await wait(500);

      expect(getMissingTranslations).not.toHaveBeenCalled();
      expect(translation.isConnected).toBe(true);
    } finally {
      session.stop({notify: false});
    }
  });

  it('prioritizes visible ranges within one Text while displaying them in document order', async () => {
    document.body.innerHTML = '<p lang="en">Distant paragraph.\n\nVisible paragraph.</p>';
    const source = document.body.firstChild;
    const create = document.createRange.bind(document);
    const range = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const result = create();
      result.getBoundingClientRect = () => {
        const top = result.toString() === 'Visible paragraph.' ? 20 : 2200;
        return {top, bottom: top + 20, left: 0, right: 100};
      };
      return result;
    });
    const translate = vi.fn(async (text) => '번역 ' + text);
    const session = new PageSession({
      generation: 76, document, concurrency: 1, settings: {translatePageTitle: false},
      provider: makeProvider({translate})
    });
    try {
      await session.start();
      expect(translate.mock.calls.map(([text]) => text)).toEqual(['Visible paragraph.', 'Distant paragraph.']);
      expect([...source.querySelectorAll('translight-translation')].map((node) => node.textContent))
        .toEqual(['번역 Distant paragraph.', '번역 Visible paragraph.']);
    } finally {
      range.mockRestore();
      session.stop();
    }
  });

  it('starts with visible blocks, then adjacent blocks, then document-order blocks', async () => {
    document.title = '';
    document.body.innerHTML = `
      <p id="far">Far block</p>
      <p id="adjacent">Adjacent block</p>
      <p id="visible">Visible block</p>
    `;
    document.querySelector('#far').getBoundingClientRect = () => ({top: 2200, bottom: 2250, left: 0, right: 100});
    document.querySelector('#adjacent').getBoundingClientRect = () => ({top: 820, bottom: 870, left: 0, right: 100});
    document.querySelector('#visible').getBoundingClientRect = () => ({top: 100, bottom: 150, left: 0, right: 100});
    const calls = [];
    const session = new PageSession({
      generation: 6,
      document,
      provider: makeProvider({translate: async (text) => { calls.push(text); return `ko:${text}`; }})
    });

    await session.start();
    expect(calls.slice(0, 3)).toEqual(['Visible block', 'Adjacent block', 'Far block']);
    session.stop();
  });
});

describe('Segment processing costs', () => {
  it.each(['display', 'collapse', 'PSNProfiles'])('bounds observed %s and teardown work', async (scenario) => {
    const collapse = scenario === 'collapse';
    const guide = scenario === 'PSNProfiles';
    const measure = async (count) => {
      const ids = Array.from({length: count / 2}, (_, index) => index + 100);
      document.body.innerHTML = guide
        ? '<div id="header"><div class="navigation"></div></div><div id="banner"><div class="guide-info"></div></div>' +
          '<main id="sections"><div class="section-original"><div class="fr-view guide">' +
          ids.map(id => `Here you will solve a <strong>puzzle ${id}</strong> on the wall.`).join('<br><br>') +
          '<ul>' + ids.map(id => `<li><strong>Note ${id}</strong> - Look at the map on the desk.</li>`).join('') +
          '</ul></div></div></main>'
        : '<main lang="en"><p>' +
          ids.map((id) => `English paragraph ${id}.`).join('\n\n') + '</p><p>' +
          ids.map((id) => `<b>Review ${id}</b> from a guest.`).join('<br><br>') + '</p></main>';
      const main = document.querySelector('main');
      const original = main.firstChild.firstChild;
      const size = main.textContent.length;
      const records = [];
      const observer = new MutationObserver((batch) => records.push(...batch));
      let beforeResponse;
      const translate = vi.fn(async () => {
        beforeResponse ??= records.length + observer.takeRecords().length;
        return '검증을 위한 문장입니다.';
      });
      const session = new PageSession({
        generation: 76, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
      });
      const work = {visits: 0, characters: 0, moves: 0, writes: 0};
      // Charge live child lists at read time and text reads by their full length.
      const track = (prototype, key, metric) => {
        const {get} = Object.getOwnPropertyDescriptor(prototype, key);
        vi.spyOn(prototype, key, 'get').mockImplementation(function () {
          const value = get.call(this);
          work[metric] += value?.nodeType ? 1 : value?.length ?? 0;
          return value;
        });
      };
      vi.useFakeTimers();
      try {
        for (const key of ['childNodes', 'firstChild', 'nextSibling', 'previousSibling']) {
          track(Node.prototype, key, 'visits');
        }
        track(Node.prototype, 'nodeValue', 'characters');
        track(Node.prototype, 'textContent', 'characters');
        track(CharacterData.prototype, 'data', 'characters');
        const timers = vi.spyOn(globalThis, 'setTimeout');
        const frames = vi.spyOn(window, 'requestAnimationFrame');
        const styles = vi.spyOn(window, 'getComputedStyle');
        const rects = vi.spyOn(Element.prototype, 'getBoundingClientRect');
        const widths = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get');
        const queries = vi.spyOn(document, 'querySelector');
        if (guide) {
          work.elements = 0;
          track(Element.prototype, 'firstElementChild', 'elements');
          track(Element.prototype, 'nextElementSibling', 'elements');
        }
        observer.observe(main, {subtree: true, childList: true, attributes: true, characterData: true});
        await session.start();
        await vi.advanceTimersByTimeAsync(500);
        const displayed = main.querySelectorAll('translight-translation').length;
        if (collapse) {
          // Measure the edit batch separately. One delivery invalidates both
          // complete groups, even though it contains many separator changes.
          records.length = 0;
          timers.mockClear();
          for (const key of Object.keys(work)) work[key] = 0;
          for (const part of main.firstChild.childNodes) {
            if (part.nodeType === 3) part.data = '\n';
          }
          const breaks = main.lastChild.querySelectorAll('br');
          for (let i = 0; i < breaks.length; i += 2) breaks[i].remove();
          await vi.advanceTimersByTimeAsync(500);
          expect(main.querySelectorAll(SEGMENT_SELECTOR)).toHaveLength(0);
          expect(main.querySelectorAll('translight-translation')).toHaveLength(2);
        }
        session.stop();
        records.push(...observer.takeRecords());
        const removed = new Set();
        for (const {type, addedNodes, removedNodes} of records) {
          work.writes += type === 'childList' ? addedNodes.length + removedNodes.length : 1;
          for (const node of removedNodes) removed.add(node);
          for (const node of addedNodes) if (removed.delete(node)) work.moves += 1;
        }
        expect(translate).toHaveBeenCalledTimes(count + (collapse ? 2 : 0));
        expect(displayed).toBe(count);
        if (guide) {
          work.styles = styles.mock.calls.length;
          work.layout = rects.mock.calls.length + widths.mock.calls.length;
          expect(work.elements).toBeLessThanOrEqual(6 * count);
          expect(work.styles).toBeLessThanOrEqual(24 * count);
          expect(work.layout).toBeLessThanOrEqual(2 * count);
          // The startup probe and collection each check both shell markers once.
          expect(queries.mock.calls.length).toBeLessThanOrEqual(4);
          expect(frames).not.toHaveBeenCalled();
        }
        expect(timers.mock.calls.length).toBeLessThanOrEqual(2);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        observer.disconnect();
        vi.restoreAllMocks();
        session.stop({notify: false});
        vi.useRealTimers();
      }
      expect.soft(beforeResponse).toBe(0);
      expect.soft(main.firstChild.firstChild).toBe(original);
      expect(work.visits).toBeLessThanOrEqual(32 * count);
      expect(work.characters).toBeLessThanOrEqual(12 * size);
      expect(work.moves).toBeLessThanOrEqual(4 * count);
      expect(work.writes).toBeLessThanOrEqual(40 * count);
      return work;
    };

    const small = await measure(24);
    const large = await measure(48);
    for (const key of Object.keys(small)) {
      expect(large[key], key).toBeLessThanOrEqual(small[key] * 2.1);
    }
  });
});

describe('Observed collection costs', () => {
  const translation = '고정된 한국어 번역입니다.';
  const original = 'This is the first English paragraph.';
  const filler = '<p>이 문단은 한국어로 작성되어 있습니다.</p>';

  // Measure the production collector separately from queue and renderer reads.
  function measureCollection(session) {
    const work = {visits: 0, chars: 0, styles: 0, full: 0, blocks: 0};
    const visits = vi.spyOn(Element.prototype, 'firstElementChild', 'get');
    const values = vi.spyOn(Node.prototype, 'nodeValue', 'get');
    const styles = vi.spyOn(window, 'getComputedStyle');
    const collect = session.collectBlocks.bind(session);
    vi.spyOn(session, 'collectBlocks').mockImplementation((root, options) => {
      for (const spy of [visits, values, styles]) spy.mockClear();
      const blocks = collect(root, options);
      if (root === document.body) work.full++;
      work.visits += visits.mock.calls.length;
      work.chars += values.mock.results.reduce((sum, {value}) => sum + (value?.length ?? 0), 0);
      work.styles += styles.mock.calls.length;
      work.blocks += blocks.length;
      return blocks;
    });
    return work;
  }

  it.each([80, 160])('stops at the first target before preparing and rereads %i paragraphs afterwards', async (n) => {
    document.body.innerHTML = `<main><div><p>${original}</p>${filler.repeat(n)}</div></main>`;
    const first = document.querySelector('p');
    const last = first.parentElement.lastChild;
    const latest = 'The latest English story.';
    const added = 'A new English story.';
    const translate = vi.fn(async () => translation);
    const session = new PageSession({
      generation: 84, document, settings: {translatePageTitle: false},
      provider: makeProvider({translate, prepare: async () => {
        first.textContent = latest;
        last.textContent = added;
      }})
    });
    try {
      const work = measureCollection(session);
      const started = session.start();
      const probe = {...work};
      await started;
      expect(translate.mock.calls.map(([text]) => text)).toEqual([latest, added]);
      expect([first, last].every(p => p.nextSibling.textContent === translation)).toBe(true);
      // body, main, div, p and at most one additional style read for html.
      expect.soft(probe.visits).toBeLessThanOrEqual(4);
      expect.soft(probe.styles).toBeLessThanOrEqual(5);
      expect.soft(probe.chars).toBeLessThanOrEqual(2 * original.length);
      expect(work.visits).toBeLessThanOrEqual(n + 8);
    } finally {
      vi.restoreAllMocks();
      session.stop();
    }
  });

  it('detects an English segment even when its containing paragraph is mostly Korean', async () => {
    const html = `<p>한국어 문단은 그대로 둡니다.<br><br>${original}</p>`;
    document.body.innerHTML = html;
    const translate = vi.fn(async () => translation);
    const session = new PageSession({
      generation: 84, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    try {
      await session.start();
      expect(translate.mock.calls.map(([text]) => text)).toEqual([original]);
      expect(document.querySelector('translight-translation')?.textContent).toBe(translation);
    } finally {
      session.stop();
    }
    expect(document.body.innerHTML).toBe(html);
  });

  it.each([
    ['nested', 32], ['nested', 64], ['independent', 65], ['independent', 130], ['burst', 65]
  ])('collects %s changes once per revealed paragraph (%i roots)', async (kind, n) => {
    const nested = kind === 'nested';
    const changes = Array.from({length: n}, (_, i) =>
      nested ? `<section hidden><p>English paragraph ${i}.</p>` : `<p hidden>English paragraph ${i}.</p>`
    ).join('') + (nested ? '</section>'.repeat(n) : '');
    document.body.innerHTML = `<main><p>${original}</p><article>${changes}</article>${filler.repeat(2 * n)}</main>`;
    const roots = [...document.querySelectorAll(nested ? 'section' : 'article p')];
    const sources = [...document.querySelectorAll('article p')];
    const translate = vi.fn(async () => translation);
    const session = new PageSession({
      generation: 84, document, settings: {translatePageTitle: false}, provider: makeProvider({translate})
    });
    vi.useFakeTimers();
    try {
      await session.start();
      const work = measureCollection(session);
      const queries = vi.spyOn(document, 'querySelector');
      const timers = vi.spyOn(globalThis, 'setTimeout');
      for (const [i, root] of roots.entries()) {
        if (kind === 'burst' && i && i % 8 === 0) {
          await vi.advanceTimersByTimeAsync(30);
          if (i === 32) expect.soft(sources[0].nextSibling?.textContent).toBe(translation);
        }
        root.hidden = false;
      }
      await vi.advanceTimersByTimeAsync(500);
      const batches = kind === 'burst' ? 3 : 1;
      expect(translate).toHaveBeenCalledTimes(n + 1);
      expect(sources.every(p => p.nextSibling?.textContent === translation)).toBe(true);
      expect(document.querySelectorAll('translight-translation')).toHaveLength(n + 1);
      expect.soft(work.full).toBe(0);
      expect.soft(work.blocks).toBe(n);
      expect.soft(work.visits).toBeLessThanOrEqual(n * (nested ? 2 : 1));
      expect.soft(work.chars).toBeLessThanOrEqual(2 * sources.reduce((sum, p) => sum + p.textContent.length, 0));
      expect.soft(work.styles).toBeLessThanOrEqual(5 * n);
      expect.soft(queries.mock.calls.filter(([selector]) => selector.includes('#header')).length).toBeLessThanOrEqual(batches);
      expect.soft(timers.mock.calls.filter(([, delay]) => delay === 100).length).toBeLessThanOrEqual(batches);
      expect(session.queue.isIdle()).toBe(true);
      expect(session.pendingMutationRoots.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      session.stop();
      vi.useRealTimers();
    }
  });
});
