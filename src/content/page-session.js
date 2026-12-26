import { collectTranslationBlocks, isPsnProfilesPage, SEGMENT_SELECTOR } from './block-collector.js';
import { CACHE_RESULT_BATCH_SIZE, TranslationQueue } from './translation-queue.js';
import { ChromeTranslateProvider } from '../translation/chrome-provider.js';
import { MODEL_STATE } from '../translation/model-state.js';
import { isTranslationCancelled, TranslationCancelledError } from '../translation/provider.js';
import { TABLE_LINK_GROUP_ATTRIBUTE, TranslationRenderer } from './translation-renderer.js';
import { createDefaultSettings, normalizeSettings, TRANSLATION_MODES } from '../settings.js';
import { isTranslatableTitle } from './language.js';

const DEFAULT_CONCURRENCY = 3;
const MUTATION_BATCH_MS = 100;
const RECOVERY_STABILIZATION_MS = 350;
const MAX_ROUTE_VISIBILITY_CANDIDATES = 128;
const BLOCK_SELECTOR = 'p,h1,h2,h3,h4,h5,h6,li,blockquote,figcaption,div,section,td,th';
const CANDIDATE_SELECTOR = `${BLOCK_SELECTOR},${SEGMENT_SELECTOR}`;
const GENERATED_NODE_SELECTOR = '[data-translight-generated="true"]';
// Keep inline changes in sync with isHidden and its clipped, tiny box check.
const VISIBILITY_DECLARATIONS = /(?:^|;)\s*(display|visibility|opacity|position|width|height|overflow(?:-x|-y)?|clip(?:-path)?|all)\s*:\s*([^;]*)/gi;
const ROUTE_SETTLE_DELAYS = Object.freeze([100, 500]);
let sessionSequence = 0;

function errorPayload(error) {
  return {
    errorCode: error?.code ?? 'TRANSLATION_FAILED',
    errorMessage: error?.message ?? 'The page could not be translated.'
  };
}

function getView(document) {
  return document?.defaultView ?? globalThis.window;
}

function visibilityDeclarations(value, style, writes) {
  let result = '';
  for (const [, name, property] of (value ?? '').matchAll(VISIBILITY_DECLARATIONS)) {
    const key = name.toLowerCase();
    if (writes && Object.hasOwn(writes, key) && style[key] === writes[key]) continue;
    result += `${key}:${property.trim()};`;
  }
  return result;
}

function affectsSource(record, gridWrites) {
  if (record.type !== 'attributes') return true;
  const {target, attributeName, oldValue} = record;
  if (target.closest(GENERATED_NODE_SELECTOR)) return false;
  const current = target.getAttribute(attributeName);
  // Chrome can report a null oldValue when removing an inline style set
  // through CSSOM before observation. The source may just have been revealed.
  if (attributeName === 'style' && oldValue === null && !current) return true;
  if (oldValue === current) return false;
  if (attributeName !== 'style') return true;
  const writes = gridWrites?.get(target);
  return visibilityDeclarations(oldValue, target.style, writes) !== visibilityDeclarations(current, target.style, writes);
}

function sourceKey(block) {
  return block.segment ? block.sourceId : block.element;
}

function getClosestBlock(node) {
  if (!node) return null;
  if (node.nodeType === 1 && node.matches?.(CANDIDATE_SELECTOR)) return node;
  return node.parentElement?.closest?.(CANDIDATE_SELECTOR) ?? null;
}

// Resolve containment at flush time: a descendant can move while the batch
// is pending. Shared parent paths only need to be checked once per batch.
function outermostMutationRoots(roots) {
  if (roots.size < 2) return roots;
  const covered = new Map();
  const result = [];
  for (const root of roots) {
    if (!root.isConnected) continue;
    const path = [];
    let parent = root.parentElement;
    while (parent && !roots.has(parent) && !covered.has(parent)) {
      path.push(parent);
      parent = parent.parentElement;
    }
    const nested = roots.has(parent) || covered.get(parent) === true;
    for (const ancestor of path) covered.set(ancestor, nested);
    if (!nested) result.push(root);
  }
  return result;
}

export class PageSession {
  constructor({
    generation,
    document = globalThis.document,
    sendStatus,
    provider,
    concurrency = DEFAULT_CONCURRENCY,
    activation = null,
    settings,
    translationCache = new Map(),
    isGenerationCurrent = () => true,
    observe = true,
    onDomMutation = () => false,
    initialRouteGeneration = 0
  }) {
    this.generation = generation;
    this.document = document;
    this.sendStatus = sendStatus ?? (() => {});
    this.concurrency = concurrency;
    this.activation = activation;
    this.settings = normalizeSettings(settings ?? createDefaultSettings());
    this.usesDefaultProvider = provider == null;
    this.provider = provider ?? new ChromeTranslateProvider({
      targetLanguage: this.settings.targetLanguage
    });
    // Sessions created by older embedders did not pass the new title toggle.
    // Keep that API backwards-compatible while extension-created sessions use
    // the explicit setting from storage.
    this.legacyTranslatePageTitle = settings == null;
    this.translationCache = translationCache;
    this.isGenerationCurrent = isGenerationCurrent;
    this.observe = observe;
    this.onDomMutation = onDomMutation;
    this.sessionId = `session-${generation}-${Date.now()}-${++sessionSequence}`;
    this.renderer = null;
    this.queue = null;
    this.retiredQueues = new Set();
    this.observer = null;
    this.titleObserver = null;
    this.mutationTimer = null;
    this.recoveryTimer = null;
    this.pendingMutationRoots = new Set();
    this.pendingRecoveryElements = new Set();
    this.pendingRemovedRecords = new Set();
    this.pendingMutationSourceRecords = new Set();
    this.scrollHandler = null;
    this.resizeHandler = null;
    this.priorityTimer = null;
    this.routeGeneration = Number.isInteger(initialRouteGeneration) ? initialRouteGeneration : 0;
    this.routeDecisionPending = false;
    this.routeMutationSeen = false;
    this.lastRouteRescanGeneration = null;
    this.routeVisibilityCandidates = new Set();
    this.routeVisibilityOverflow = false;
    this.routeSettleTimers = new Set();
    this.routeDecisionWaiters = [];
    this.pendingTitle = null;
    this.appliedTitle = null;
    this.providerReady = false;
    this.paused = false;
    this.running = false;
    this.watchOnly = false;
    this.status = null;
    this.runPromise = null;
    this.translatedCount = 0;
    this.failedCount = 0;
    this.firstError = null;
  }

  pause() {
    if (!this.running || this.paused) return;
    this.paused = true;
    if (this.priorityTimer != null) clearTimeout(this.priorityTimer);
    this.priorityTimer = null;
    this.queue?.pause?.();
  }

  resume() {
    if (!this.running || !this.paused) return;
    this.paused = false;
    this.queue?.resume?.();
  }

  isCurrent() {
    return this.running && !this.controller?.signal.aborted && this.isGenerationCurrent(this.generation);
  }

  isNavigationWatching() {
    return this.running;
  }

  notify(status, payload = {}) {
    this.status = status;
    this.sendStatus({
      status,
      generation: this.generation,
      origin: this.document.location?.origin,
      ...payload
    });
  }

  collectBlocks(root = this.document.body, options = {}) {
    const collect = () => collectTranslationBlocks(root, {
      ...options,
      isActiveSource: options.isActiveSource ?? ((element) => this.renderer?.hasRecord?.(element) ?? false),
      isCurrentPresentation: (element) => this.renderer?.isCurrentPresentation(element, this.settings.targetLanguage),
      onCurrentSource: (element) => this.renderer?.reconcileSourcePosition(element),
      onTableLinkedGroup: (cell, source) => this.renderer?.reconcileTableLinkedGroup(cell, source)
    });
    const blocks = this.renderer ? this.renderer.withSiteVisibility(root, collect, true) : collect();
    if (this.renderer) {
      for (const block of blocks) this.renderer.markPendingSource(block);
    }
    return blocks;
  }

  start() {
    // A newly constructed session has no resources to tear down. In
    // particular, do not close an injected provider before its first use.
    // Watch-only sessions also reuse their unprepared provider when content
    // later makes them translatable.
    if (this.running) this.stop({notify: false, closeProvider: !this.watchOnly});
    this.controller = new AbortController();
    this.running = true;
    this.runPromise = this.run();
    return this.runPromise;
  }

  stop({notify = true, closeProvider = true} = {}) {
    const wasRunning = this.running;
    this.paused = false;
    this.running = false;
    this.watchOnly = false;
    this.routeDecisionPending = false;
    this.routeMutationSeen = false;
    this.clearRouteSettleTimers();
    this.resolveRouteDecisionWaiters();
    this.controller?.abort();
    const retiredQueue = this.queue;
    retiredQueue?.cancel();
    this.retireQueue(retiredQueue);
    this.queue = null;
    this.disconnectObservers();
    this.provider.cancel?.();
    this.providerReady = false;
    this.renderer?.removeAll();
    this.renderer = null;
    if (closeProvider) this.provider.close?.();
    this.restoreTitle();
    if (notify && wasRunning) this.notify('OFF');
  }

  async run() {
    const signal = this.controller.signal;
    try {
      const startupRouteGeneration = this.routeGeneration;
      const initialBlocks = this.collectBlocks(this.document.body, {
        targetLanguage: this.settings.targetLanguage,
        probeOnly: true
      });
      const shouldTranslateTitle = this.settings.translatePageTitle || this.legacyTranslatePageTitle;
      const hasTranslatableTitle = shouldTranslateTitle &&
        isTranslatableTitle(this.document, this.settings.targetLanguage);
      if (!initialBlocks.length && !hasTranslatableTitle) {
        this.watchOnly = true;
        this.installObservers();
        this.notify('SKIPPED', {reason: 'TARGET_LANGUAGE'});
        return;
      }

      this.notify('CHECKING');
      const modelState = await this.provider.getModelState();
      if (!this.isCurrent()) throw new TranslationCancelledError();
      this.notify('CHECKING', {modelState});

      if (modelState === MODEL_STATE.UNAVAILABLE) {
        const error = new Error('Chrome Translator is unavailable in this environment.');
        error.code = 'UNAVAILABLE';
        error.openOptions = true;
        throw error;
      }

      this.renderer = new TranslationRenderer({
        document: this.document,
        sessionId: this.sessionId,
        settings: this.settings,
        requestLinkTranslations: (record, labels, complete) => this.requestLinkTranslations(record, labels, complete)
      });
      await this.provider.prepare({
        signal,
        onStateChange: ({state, progress}) => {
          if (!this.isCurrent()) return;
          if (state === MODEL_STATE.DOWNLOADING) {
            this.notify('DOWNLOADING', {modelState: state, progress});
          }
        }
      });
      if (!this.isCurrent()) throw new TranslationCancelledError();
      this.providerReady = true;

      const blocks = this.collectBlocks(this.document.body, {
        targetLanguage: this.settings.targetLanguage,
        onExcluded: (element) => this.renderer?.remove(element)
      });
      this.installObservers();
      // A route may have been discovered while the model was preparing. Do
      // not collect or enqueue the old route until the background policy has
      // approved continuation.
      await this.waitForRouteDecision(signal);
      if (!this.isCurrent()) throw new TranslationCancelledError();
      await this.translateCurrentRoute(
        signal,
        shouldTranslateTitle,
        startupRouteGeneration === this.routeGeneration && !this.routeDecisionPending ? blocks : null
      );
    } catch (error) {
      if (!this.isCurrent() || isTranslationCancelled(error)) {
        return;
      }
      this.renderer?.removeAll();
      this.renderer = null;
      this.disconnectObservers();
      this.running = false;
      this.providerReady = false;
      this.routeDecisionPending = false;
      this.clearRouteSettleTimers();
      this.resolveRouteDecisionWaiters();
      this.provider.close?.();
      this.restoreTitle();
      this.notify('ERROR', {...errorPayload(error), openOptions: Boolean(error?.openOptions)});
    }
  }

  async translateCurrentRoute(signal, shouldTranslateTitle, initialBlocks = null) {
    let blocks = initialBlocks;
    while (this.isCurrent()) {
      await this.waitForRouteDecision(signal);
      if (!this.isCurrent()) throw new TranslationCancelledError();
      const routeGeneration = this.routeGeneration;
      if (!blocks || routeGeneration !== this.routeGeneration) {
        this.renderer?.pruneMissingTranslations?.();
        this.renderer?.pruneDisconnected?.();
        this.renderer?.restoreChangedSources?.();
        blocks = this.collectBlocks(this.document.body, {
          targetLanguage: this.settings.targetLanguage,
          onExcluded: (element) => this.renderer?.remove(element)
        });
      }
      if (!this.queue) this.createQueue(signal);
      this.notify('TRANSLATING', {count: blocks.length});
      // Translate the title before the document queue so a long page cannot
      // leave the browser tab showing the original title for a long time.
      if (shouldTranslateTitle) {
        await this.translateTitle(signal, routeGeneration);
      }
      if (!this.isCurrent()) throw new TranslationCancelledError();
      if (this.routeDecisionPending || routeGeneration !== this.routeGeneration) {
        blocks = null;
        continue;
      }
      const queue = this.queue;
      await queue.enqueueAll(this.tagBlocks(blocks, routeGeneration));
      // A continued route can retain a completed sentence whose labels
      // still need translation, even if no body blocks were collected.
      if (!blocks.length) await queue.whenIdle();
      if (!this.isCurrent()) throw new TranslationCancelledError();
      if (this.routeDecisionPending || routeGeneration !== this.routeGeneration) {
        blocks = null;
        continue;
      }
      if (this.translatedCount === 0 && this.firstError) throw this.firstError;

      this.notify('ACTIVE', {
        count: this.translatedCount + this.failedCount,
        translatedCount: this.translatedCount,
        failedCount: this.failedCount
      });
      return;
    }
    throw new TranslationCancelledError();
  }

  createQueue(signal) {
    this.translatedCount = 0;
    this.failedCount = 0;
    this.firstError = null;
    let queue;
    let batch;
    const isCurrent = (block) => this.queue === queue && !queue.cancelled && !signal?.aborted &&
      this.isCurrent() && !this.routeDecisionPending && block.routeGeneration === this.routeGeneration;
    const onError = (error, block) => {
      if (!isCurrent(block) || isTranslationCancelled(error)) return;
      this.firstError ??= error;
      this.failedCount += 1;
    };
    queue = new TranslationQueue({
      waitForProvider: () => this.waitForRetiredQueues(signal),
      translate: async (text, {signal}) => this.provider.translate(text, {signal}),
      concurrency: this.concurrency,
      cache: this.translationCache,
      document: this.document,
      getViewport: () => getView(this.document),
      cacheKey: (text) => `${this.provider?.pair ?? 'default'}\u0000${text}`,
      signal,
      isCurrent: () => this.isCurrent(),
      onResult: (block, translatedText) => {
        // Share one microtask among ready results. Never hold the first
        // visible paragraph for a slower request or a background-tab frame.
        if (!batch) {
          const results = [];
          const done = Promise.resolve().then(() => {
            if (batch?.results === results) batch = null;
            if (!isCurrent(results[0])) return;
            const count = this.renderer.insertBatch(results, this.settings.targetLanguage, isCurrent, onError);
            if (count && isCurrent(results[0])) {
              queue.invalidateLayout();
              this.translatedCount += count;
            }
          });
          batch = {results, done};
        }
        const {results, done} = batch;
        results.push({...block, translatedText});
        if (results.length === CACHE_RESULT_BATCH_SIZE) batch = null;
        return done;
      },
      onError
    });
    this.queue = queue;
    if (this.paused) this.queue.pause();
  }

  requestLinkTranslations(record, labels, complete) {
    if (!this.isCurrent() || this.routeDecisionPending) return;
    if (!this.queue) this.createQueue(this.controller.signal);
    const {queue, routeGeneration} = this;
    const token = record.linkRequest;
    const current = () => this.queue === queue && this.routeGeneration === routeGeneration &&
      !this.routeDecisionPending && this.settings.translationMode === TRANSLATION_MODES.TRANSLATION_ONLY &&
      record.linkRequest === token && record.element.isConnected &&
      this.renderer?.getRecordForElement(record.element) === record;
    queue.enqueueLinkLabels(labels, current, (results) => {
      complete(results);
      queue.invalidateLayout();
    });
  }

  retireQueue(queue) {
    if (!queue) return;
    // Chrome's Translator API does not expose per-request cancellation. Keep
    // a canceled queue until its provider promises settle so a new route
    // cannot build another native translation backlog on top of it.
    this.retiredQueues.add(queue);
    void queue.whenSettled().then(() => this.retiredQueues.delete(queue));
  }

  waitForSignalOrSettled(promise, signal) {
    if (!signal?.addEventListener) return promise;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new TranslationCancelledError());
      };
      signal.addEventListener('abort', onAbort, {once: true});
      if (signal.aborted) {
        onAbort();
        return;
      }
      promise.then((value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }, (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });
    });
  }

  waitForRetiredQueues(signal) {
    if (!this.retiredQueues.size) return null;
    return this.waitForSignalOrSettled(
      Promise.all([...this.retiredQueues].map((queue) => queue.whenSettled())),
      signal
    );
  }

  async translateBlocks(blocks, signal) {
    if (!this.queue) this.createQueue(signal ?? this.controller?.signal);
    const routeGeneration = this.routeGeneration;
    await this.queue.enqueueAll(this.tagBlocks(blocks, routeGeneration));
    if (this.translatedCount === 0 && this.firstError) throw this.firstError;
    return {
      translatedCount: this.translatedCount,
      failedCount: this.failedCount
    };
  }

  tagBlocks(blocks, routeGeneration = this.routeGeneration) {
    return Array.from(blocks ?? [], (block) => ({...block, routeGeneration}));
  }

  async enqueueBlocks(blocks, routeGeneration = this.routeGeneration) {
    if (!this.isCurrent() || this.routeDecisionPending ||
        routeGeneration !== this.routeGeneration || !blocks.length) return;
    if (!this.queue) this.createQueue(this.controller?.signal);
    const fresh = this.tagBlocks(blocks, routeGeneration).filter((block) => !this.queue.isScheduled(block));
    if (!fresh.length) return;
    this.notify('TRANSLATING', {count: fresh.length});
    await this.queue.enqueueAll(fresh);
    if (!this.isCurrent() || this.routeDecisionPending || routeGeneration !== this.routeGeneration) return;
    this.notify('ACTIVE', {
      count: this.translatedCount + this.failedCount,
      translatedCount: this.translatedCount,
      failedCount: this.failedCount
    });
  }

  installObservers() {
    if (!this.observe) return;
    const view = getView(this.document);
    const MutationObserverClass = view?.MutationObserver ?? globalThis.MutationObserver;
    const observationRoot = this.document.documentElement ?? this.document;
    if (typeof MutationObserverClass === 'function' && observationRoot) {
      this.observer = new MutationObserverClass((records) => {
        const gridWrites = this.renderer?.takeGridWrites();
        const relevant = records.filter((record) => affectsSource(record, gridWrites));
        if (relevant.length) this.handleMutations(relevant);
      });
      this.observer.observe(observationRoot, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ['hidden', 'aria-hidden', 'lang', 'translate', 'contenteditable', 'class', 'style']
      });
    }

    this.scrollHandler = () => {
      if (this.paused) return;
      if (this.priorityTimer != null) clearTimeout(this.priorityTimer);
      this.priorityTimer = setTimeout(() => {
        this.priorityTimer = null;
        this.queue?.reprioritize();
      }, 100);
    };
    this.resizeHandler = () => {
      this.queue?.invalidateLayout?.();
      this.renderer?.scheduleLayoutSync?.();
      this.scrollHandler?.();
    };
    view?.addEventListener?.('scroll', this.scrollHandler, {passive: true});
    view?.addEventListener?.('resize', this.resizeHandler, {passive: true});

    this.installTitleObserver();
  }

  installTitleObserver() {
    if (!this.observe || this.titleObserver ||
        !(this.settings.translatePageTitle || this.legacyTranslatePageTitle)) return;
    const view = getView(this.document);
    const MutationObserverClass = view?.MutationObserver ?? globalThis.MutationObserver;
    const titleRoot = this.document.head ?? this.document.documentElement;
    if (!titleRoot || typeof MutationObserverClass !== 'function') return;
    this.titleObserver = new MutationObserverClass(() => {
      const routeChanged = this.onDomMutation?.();
      if (routeChanged || this.routeDecisionPending) {
        if (this.routeDecisionPending) {
          this.routeMutationSeen = true;
        }
        return;
      }
      if (this.watchOnly) {
        if (isTranslatableTitle(this.document, this.settings.targetLanguage)) void this.start();
        return;
      }
      void this.translateTitle(this.controller.signal, this.routeGeneration);
    });
    // Observe the head rather than only the initial <title> node. SPA sites
    // commonly replace the node itself when updating their document title.
    this.titleObserver.observe(titleRoot, {childList: true, characterData: true, subtree: true});
  }

  disconnectObservers() {
    this.observer?.disconnect();
    this.titleObserver?.disconnect();
    this.observer = null;
    this.titleObserver = null;
    if (this.mutationTimer != null) clearTimeout(this.mutationTimer);
    this.mutationTimer = null;
    if (this.recoveryTimer != null) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    if (this.priorityTimer != null) clearTimeout(this.priorityTimer);
    this.priorityTimer = null;
    this.pendingMutationRoots.clear();
    this.pendingRecoveryElements.clear();
    this.routeVisibilityCandidates.clear();
    this.routeVisibilityOverflow = false;
    this.pendingRemovedRecords.clear();
    this.pendingMutationSourceRecords.clear();
    const view = getView(this.document);
    if (this.scrollHandler) {
      view?.removeEventListener?.('scroll', this.scrollHandler);
    }
    if (this.resizeHandler) {
      view?.removeEventListener?.('resize', this.resizeHandler);
    }
    this.scrollHandler = null;
    this.resizeHandler = null;
  }

  scheduleTranslationRecovery(elements = null) {
    if (!this.isCurrent() || this.routeDecisionPending || !this.renderer) return;
    const missing = elements ?? this.renderer.getMissingTranslations?.({
      targetLanguage: this.settings.targetLanguage
    }) ?? [];
    for (const element of missing) this.pendingRecoveryElements.add(element);
    if (!this.pendingRecoveryElements.size) return;
    if (this.recoveryTimer != null) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      const elements = [...this.pendingRecoveryElements];
      this.pendingRecoveryElements.clear();
      this.recoverMissingTranslations(elements);
    }, RECOVERY_STABILIZATION_MS);
  }

  recoverMissingTranslations(elements) {
    if (!this.isCurrent() || this.routeDecisionPending || !this.renderer || !elements?.length) return;
    const result = this.renderer.restoreMissingTranslations?.({
      elements,
      targetLanguage: this.settings.targetLanguage
    }) ?? {restored: [], invalid: []};
    if (result.restored?.length) this.queue?.invalidateLayout?.();
    const roots = new Set();
    for (const element of result.invalid ?? []) {
      const root = element?.parentElement;
      if (root) roots.add(root);
      this.renderer.remove?.(element);
    }
    if (!roots.size) return;

    const blocks = [];
    const seen = new Set();
    for (const root of roots) {
      for (const block of this.collectBlocks(root, {
        targetLanguage: this.settings.targetLanguage,
        onExcluded: (element) => this.renderer?.remove(element)
      })) {
        if (seen.has(sourceKey(block))) continue;
        seen.add(sourceKey(block));
        blocks.push(block);
      }
    }
    if (blocks.length) void this.enqueueBlocks(blocks);
  }

  handleMutations(records) {
    const isReplacementWrite = this.renderer?.takeReplacementWrites();
    if (!this.isCurrent() || this.paused) return;
    const routeChanged = this.onDomMutation?.();
    if (routeChanged || this.routeDecisionPending) {
      if (this.routeDecisionPending) this.routeMutationSeen = true;
      this.pendingMutationRoots.clear();
      this.pendingRemovedRecords.clear();
      this.pendingMutationSourceRecords.clear();
      if (this.mutationTimer != null) clearTimeout(this.mutationTimer);
      this.mutationTimer = null;
      if (this.recoveryTimer != null) clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
      this.pendingRecoveryElements.clear();
      return;
    }
    const addMutationRoot = (root) => {
      if (root) this.pendingMutationRoots.add(root);
    };
    let hasRelevantMutation = false;
    const targetedRecoveryElements = new Set();
    const targetedSourceRecords = new Set();
    const changedParents = new Set();
    const addTargetedRecovery = (element) => {
      const record = this.renderer?.getRecordForElement?.(element);
      if (record?.element) targetedRecoveryElements.add(record.element);
    };
    const addTargetedSourceRestore = (element) => {
      const record = this.renderer?.getRecordForElement?.(element);
      if (record?.replaced) targetedSourceRecords.add(record);
    };
    const addRemovedTranslation = (element) => {
      const record = this.renderer?.getRecordForTranslation(element);
      if (record && !record.translationSuppressed) targetedRecoveryElements.add(record.element);
    };
    const trackRemoval = (node) => {
      if (node.nodeType !== 1 || node.isConnected || !this.renderer) return;
      // A site may strip source attributes before removal. Match by identity
      // within the detached subtree, including its root and linked table items.
      const walker = this.document.createTreeWalker(node, getView(this.document).NodeFilter.SHOW_ELEMENT);
      for (let element = node; element; element = walker.nextNode()) {
        const source = this.renderer.getRecordForElement(element);
        if (source) this.pendingRemovedRecords.add(source);
        else if (element.matches(GENERATED_NODE_SELECTOR)) addRemovedTranslation(element);
      }
    };
    const isGeneratedMutationNode = (node) =>
      node?.nodeType === 1 && node.matches?.(GENERATED_NODE_SELECTOR);
    for (const record of records) {
      if (isReplacementWrite?.(record)) continue;
      const mutationTarget = record.target?.nodeType === 1
        ? record.target
        : record.target?.parentElement;
      // Title edits cannot disconnect body sources. Keep them out of body
      // recovery even when a site replaces the entire <title> in <head>.
      if (mutationTarget?.tagName === 'TITLE' && mutationTarget.parentElement === this.document.head) continue;
      if (mutationTarget?.tagName === 'HEAD' && record.type === 'childList' &&
          [...record.addedNodes, ...record.removedNodes].every((node) => node.tagName === 'TITLE')) continue;
      if (mutationTarget?.closest?.(GENERATED_NODE_SELECTOR)) {
        // A generated table group can lose individual labels while staying connected.
        if (record.type === 'childList' && mutationTarget.hasAttribute(TABLE_LINK_GROUP_ATTRIBUTE)) {
          for (const node of record.removedNodes) {
            if (!node.isConnected) addRemovedTranslation(node);
          }
        }
        continue;
      }
      if (record.type === 'childList') {
        const added = Array.from(record.addedNodes ?? []).filter((node) => !isGeneratedMutationNode(node));
        const removed = [];
        for (const node of record.removedNodes ?? []) {
          const generated = isGeneratedMutationNode(node);
          if (!generated) removed.push(node);
          trackRemoval(node);
        }
        if (!added.length && !removed.length) continue;
        hasRelevantMutation = true;
        changedParents.add(record.target);
        const changedBlock = getClosestBlock(record.target);
        // Moving a whole translated block does not edit the direct text of
        // an untranslated container. Avoid recollecting all of its siblings.
        const movedBlocksOnly = changedBlock?.matches('div,section') && !this.renderer?.hasRecord(changedBlock) &&
          [...removed, ...added].every((node) =>
            node.isConnected && this.renderer?.hasRecord(node) && node.matches(BLOCK_SELECTOR));
        if (!movedBlocksOnly) {
          addMutationRoot(changedBlock);
          addTargetedRecovery(changedBlock);
          addTargetedSourceRestore(changedBlock);
        }
        // Inserting next to another source can split its pair, in either order.
        const {previousSibling, nextSibling} = record;
        if (added.length && previousSibling && nextSibling) {
          if (this.renderer?.getRecordForTranslation(nextSibling)?.element === previousSibling) {
            addMutationRoot(previousSibling);
          } else if (this.renderer?.getRecordForTranslation(previousSibling)?.element === nextSibling) {
            addMutationRoot(nextSibling);
          }
        }
        for (const node of added) {
          if (node.nodeType === 1) addMutationRoot(node);
        }
        continue;
      }
      if (record.type === 'characterData') {
        hasRelevantMutation = true;
        changedParents.add(mutationTarget);
        const block = getClosestBlock(record.target);
        addMutationRoot(block);
        addTargetedRecovery(block);
        addTargetedSourceRestore(block);
        continue;
      }
      // Attribute changes can exclude or reveal a whole subtree, including
      // non-block ancestors such as main and article. Recollect that scope
      // directly, without scheduling recovery for every live translation.
      hasRelevantMutation = true;
      const block = getClosestBlock(record.target);
      // An inline exclusion can retire the entire block. Use that same
      // containing block on release even after its record is gone.
      const containsBlocks = block && block !== record.target && !this.renderer?.hasRecord(block) &&
        record.target.querySelector(CANDIDATE_SELECTOR);
      addMutationRoot(containsBlocks ? record.target : block ?? record.target);
      addTargetedSourceRestore(block);
    }
    // Restore a broken split before recollecting its parent. A pending
    // response can be rejected before or after the observer is delivered.
    for (const parent of changedParents) this.renderer?.removeInvalidSegmentGroup(parent);
    if (hasRelevantMutation) this.queue?.invalidateLayout?.();
    for (const record of targetedSourceRecords) this.pendingMutationSourceRecords.add(record);
    if (targetedRecoveryElements.size) this.scheduleTranslationRecovery(targetedRecoveryElements);
    // Generated-only records cannot disconnect a source or require a new
    // collection. Return before touching a pending host mutation.
    if (!hasRelevantMutation) return;
    if (!this.pendingMutationRoots.size) {
      this.pruneRemovedSources();
      if (this.pendingMutationSourceRecords.size) {
        const sourceRecords = new Set(this.pendingMutationSourceRecords);
        this.pendingMutationSourceRecords.clear();
        this.renderer?.restoreChangedSources?.(sourceRecords);
      }
      return;
    }
    // A continuous stream must not postpone the first batch indefinitely
    // or retain detached roots until the entire page stops changing.
    if (this.mutationTimer != null) return;
    this.mutationTimer = setTimeout(() => {
      this.mutationTimer = null;
      const roots = this.pendingMutationRoots;
      this.pendingMutationRoots = new Set();
      const sourceRecords = new Set(this.pendingMutationSourceRecords);
      this.pendingMutationSourceRecords.clear();
      // Replacement modes can leave translated segments in unchanged inline
      // nodes while a site updates one sibling. Restore changed records before
      // collecting text so the provider receives the real source text.
      this.pruneRemovedSources();
      if (sourceRecords.size) this.renderer?.restoreChangedSources?.(sourceRecords);
      const blocks = [];
      const seen = new Set();
      const isPsnProfilesDocument = isPsnProfilesPage(this.document);
      for (const root of outermostMutationRoots(roots)) {
        if (!root.isConnected) continue;
        for (const block of this.collectBlocks(root, {
          targetLanguage: this.settings.targetLanguage,
          isPsnProfilesDocument,
          onExcluded: (element) => this.renderer?.remove(element)
        })) {
          if (!block.element?.isConnected) continue;
          if (seen.has(sourceKey(block))) continue;
          seen.add(sourceKey(block));
          blocks.push(block);
        }
      }
      if (blocks.length) {
        if (this.watchOnly) {
          // Let start() observe watchOnly before stop() clears it so the
          // unprepared provider survives this promotion. Reddit can deliver
          // many mutation batches while the model is preparing; without this
          // transition every batch would cancel and restart the same session.
          void this.start();
        }
        else void this.enqueueBlocks(blocks);
      }
    }, MUTATION_BATCH_MS);
  }

  pruneRemovedSources() {
    if (!this.pendingRemovedRecords.size) return;
    this.renderer?.pruneDisconnected(this.pendingRemovedRecords);
    this.pendingRemovedRecords.clear();
  }

  clearRouteSettleTimers() {
    for (const timer of this.routeSettleTimers) clearTimeout(timer);
    this.routeSettleTimers.clear();
  }

  rememberRouteVisibilityCandidate(element) {
    if (!element?.isConnected || this.routeVisibilityCandidates.has(element)) return;
    for (const candidate of this.routeVisibilityCandidates) {
      if (!candidate?.isConnected) {
        this.routeVisibilityCandidates.delete(candidate);
        continue;
      }
      if (candidate.contains?.(element)) return;
      if (element.contains?.(candidate)) this.routeVisibilityCandidates.delete(candidate);
    }
    if (this.routeVisibilityCandidates.size < MAX_ROUTE_VISIBILITY_CANDIDATES) {
      this.routeVisibilityCandidates.add(element);
    } else {
      this.routeVisibilityOverflow = true;
    }
  }

  resolveRouteDecisionWaiters() {
    for (const resolve of this.routeDecisionWaiters.splice(0)) resolve();
  }

  waitForRouteDecision(signal) {
    if (!this.routeDecisionPending || signal?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', finish);
        resolve();
      };
      this.routeDecisionWaiters.push(finish);
      signal?.addEventListener?.('abort', finish, {once: true});
    });
  }

  beginRouteChange({routeGeneration} = {}) {
    if (!this.isCurrent() || !Number.isInteger(routeGeneration) ||
        routeGeneration <= this.routeGeneration) return false;
    this.routeGeneration = routeGeneration;
    this.routeDecisionPending = true;
    this.routeMutationSeen = false;
    this.clearRouteSettleTimers();
    if (this.mutationTimer != null) clearTimeout(this.mutationTimer);
    this.mutationTimer = null;
    if (this.recoveryTimer != null) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = null;
    this.pendingMutationRoots.clear();
    this.pendingRecoveryElements.clear();
    this.routeVisibilityCandidates.clear();
    this.routeVisibilityOverflow = false;
    this.pendingRemovedRecords.clear();
    this.pendingMutationSourceRecords.clear();
    const retiredQueue = this.queue;
    retiredQueue?.cancel();
    this.retireQueue(retiredQueue);
    this.queue = null;
    if (this.queue || this.providerReady) this.provider.cancel?.();
    this.restoreTitle();
    // The new route must collect the site's actual text and boundaries,
    // including any part whose old request was cancelled.
    this.renderer?.removeSegments();
    this.renderer?.resetRecoveryAttempts?.();
    this.renderer?.pruneMissingTranslations?.();
    this.renderer?.pruneDisconnected?.();
    return true;
  }

  applyRouteDecision({routeGeneration, continueTranslation} = {}) {
    if (!this.routeDecisionPending || routeGeneration !== this.routeGeneration) return false;
    this.routeDecisionPending = false;
    const hadMutation = this.routeMutationSeen;
    this.routeMutationSeen = false;
    this.resolveRouteDecisionWaiters();
    if (!continueTranslation) {
      this.stop({notify: false});
      return true;
    }
    // The canceled queue cannot deliver labels for retained sentences.
    // This also covers switches to translation-only during the decision.
    if (this.renderer && this.settings.translationMode === TRANSLATION_MODES.TRANSLATION_ONLY) {
      for (const record of this.renderer.records.values()) {
        if (record.linkRequest && record.element.isConnected) this.renderer.requestInlineLinks(record);
      }
    }
    this.scheduleRouteRescans(routeGeneration, hadMutation);
    return true;
  }

  scheduleRouteRescans(routeGeneration, includeImmediate = false) {
    this.clearRouteSettleTimers();
    const delays = includeImmediate ? [0, ...ROUTE_SETTLE_DELAYS] : ROUTE_SETTLE_DELAYS;
    for (const delay of delays) {
      const timer = setTimeout(() => {
        this.routeSettleTimers.delete(timer);
        this.rescanRoute(routeGeneration);
      }, delay);
      this.routeSettleTimers.add(timer);
    }
  }

  rescanRoute(routeGeneration) {
    if (!this.isCurrent() || this.routeDecisionPending || routeGeneration !== this.routeGeneration) return;
    const isFirstRescan = this.lastRouteRescanGeneration !== routeGeneration;
    const roots = isFirstRescan
      ? [this.document.body]
      : this.routeVisibilityOverflow
        ? [this.document.body]
        : [...this.routeVisibilityCandidates].filter((element) => element?.isConnected);
    // The first settle pass covers the route. A later pass is retained only
    // for candidates that were hidden during that pass. This catches content
    // revealed by an unobserved class/style change without rescanning the
    // entire document on every back/forward settle timer.
    if (!isFirstRescan && !roots.length) return;
    this.lastRouteRescanGeneration = routeGeneration;
    this.routeVisibilityCandidates.clear();
    this.routeVisibilityOverflow = false;
    this.renderer?.pruneMissingTranslations?.();
    this.renderer?.pruneDisconnected?.();
    this.renderer?.restoreChangedSources?.();
    const shouldTranslateTitle = this.settings.translatePageTitle || this.legacyTranslatePageTitle;
    const blocks = [];
    const seen = new Set();
    for (const root of roots) {
      for (const block of this.collectBlocks(root, {
        targetLanguage: this.settings.targetLanguage,
        onExcluded: (element) => this.renderer?.remove(element),
        onHidden: (element) => this.rememberRouteVisibilityCandidate(element)
      })) {
        if (seen.has(sourceKey(block))) continue;
        seen.add(sourceKey(block));
        blocks.push(block);
      }
    }
    const hasTranslatableTitle = shouldTranslateTitle &&
      isTranslatableTitle(this.document, this.settings.targetLanguage);
    if (!blocks.length && !hasTranslatableTitle) return;
    if (this.watchOnly) {
      // start() snapshots watchOnly before stop() clears it, preserving the
      // unprepared provider during this one-time promotion. Subsequent route
      // rescans reuse the prepared provider and queue instead.
      void this.start();
      return;
    }
    if (!this.renderer || !this.providerReady) return;
    if (shouldTranslateTitle) {
      void this.translateTitle(this.controller.signal, routeGeneration);
    }
    if (blocks.length) void this.enqueueBlocks(blocks, routeGeneration);
  }

  async translateTitle(signal, expectedRouteGeneration = this.routeGeneration) {
    if (!this.isCurrent() || this.routeDecisionPending ||
        expectedRouteGeneration !== this.routeGeneration ||
        !(this.settings.translatePageTitle || this.legacyTranslatePageTitle)) return;
    const source = this.document.title;
    const element = source ? this.document.querySelector('title') : null;
    if (this.appliedTitle?.element === element && this.appliedTitle.translated === source) return;
    if (this.pendingTitle?.element === element && this.pendingTitle.source === source) return;

    // A site edit supersedes both the old request and any right to restore.
    this.pendingTitle = null;
    this.appliedTitle = null;
    if (!element || !isTranslatableTitle(this.document, this.settings.targetLanguage)) return;

    const request = {element, source};
    this.pendingTitle = request;
    // The response can run before the observer delivers the site's edit.
    const isCurrentRequest = () => this.pendingTitle === request && this.isCurrent() &&
      !this.routeDecisionPending && expectedRouteGeneration === this.routeGeneration &&
      this.document.title === source && this.document.querySelector('title') === element;
    try {
      const translated = String(await this.provider.translate(source, {signal}) ?? '').trim();
      if (!translated || translated === source || !isCurrentRequest()) return;
      this.document.title = translated;
      this.appliedTitle = {element, source, translated: this.document.title};
    } catch (error) {
      if (!isTranslationCancelled(error) && isCurrentRequest()) this.firstError ??= error;
    } finally {
      if (this.pendingTitle === request) this.pendingTitle = null;
    }
  }

  restoreTitle() {
    this.pendingTitle = null;
    const applied = this.appliedTitle;
    this.appliedTitle = null;
    if (applied && this.document.title === applied.translated &&
        this.document.querySelector('title') === applied.element) {
      this.document.title = applied.source;
    }
  }

  applySettings(settings) {
    const previousTargetLanguage = this.settings.targetLanguage;
    const wasTranslatingTitle = this.settings.translatePageTitle || this.legacyTranslatePageTitle;
    this.legacyTranslatePageTitle = false;
    this.settings = normalizeSettings({...this.settings, ...settings});

    if (this.usesDefaultProvider && previousTargetLanguage !== this.settings.targetLanguage) {
      const shouldRestart = this.running || Boolean(this.controller);
      this.stop({notify: false});
      this.provider = new ChromeTranslateProvider({targetLanguage: this.settings.targetLanguage});
      this.translationCache.clear();
      if (shouldRestart) this.start();
      return;
    }

    this.renderer?.updatePresentation(this.settings);
    const shouldTranslateTitle = this.settings.translatePageTitle;
    if (wasTranslatingTitle && !shouldTranslateTitle) {
      this.titleObserver?.disconnect();
      this.titleObserver = null;
      this.restoreTitle();
    }
    if (!wasTranslatingTitle && shouldTranslateTitle && this.isCurrent()) {
      this.installTitleObserver();
      // During startup the provider may not be prepared yet. The main run
      // translates the title after preparation; avoid recording a spurious
      // NOT_READY error from this settings update.
      if (this.renderer) void this.translateTitle(this.controller.signal);
      else if (this.watchOnly && isTranslatableTitle(this.document, this.settings.targetLanguage)) {
        void this.start();
      }
    }
  }
}
