const viewports = new WeakMap();
const gap = 8;
const renderAheadMs = 120;
const maxMountedItems = 60;

export function watchViewport(element, reference) {
    unwatchViewport(element);
    const root = element.closest('#main-content');
    if (!root) return;
    const state = { element, root, reference, keys: [], indices: new Map(), heights: new Map(), offsets: [0],
        generation: 0, enabled: false, canLoadMore: false, loading: false, error: false,
        pending: null, committed: null, geometry: 0,
        frame: 0, measure: true, requested: -1, observed: new Set(), pinned: null, disposed: false,
        width: root.clientWidth, scrollTop: root.scrollTop, lastMotion: -Infinity, velocity: 0, retried: false };
    const schedule = () => { if (!state.frame && !state.disposed) state.frame = requestAnimationFrame(time => update(state, time)); };
    state.schedule = schedule;
    const measure = () => { state.measure = true; schedule(); };
    state.resize = new ResizeObserver(measure);
    state.resize.observe(root);
    state.changes = new MutationObserver(measure);
    state.changes.observe(element, { childList: true, attributes: true, attributeFilter: ['data-window-revision'] });
    state.focus = () => {
        const row = document.activeElement?.closest('[data-track-key]');
        if (row && element.contains(row)) state.pinned = row.dataset.trackKey;
        else if (!document.querySelector('dialog[open]')) state.pinned = null;
        schedule();
    };
    root.addEventListener('scroll', schedule, { passive: true });
    document.addEventListener('focusin', state.focus);
    document.addEventListener('focusout', schedule);
    viewports.set(element, state);
}

export function configureViewport(element, keys, generation, enabled, canLoadMore, loading, error) {
    const state = viewports.get(element);
    if (!state) return;
    if (generation !== state.generation) {
        state.generation = generation; state.pending = null; state.committed = null;
        state.requested = -1; state.pinned = null; state.retried = false;
        state.scrollTop = state.root.scrollTop; state.lastMotion = -Infinity; state.velocity = 0;
        state.heights.clear(); state.keys = []; state.offsets = [0];
    }
    if (keys) {
        const anchor = getAnchor(state);
        state.keys = keys; state.indices = new Map(keys.map((key, index) => [key, index]));
        for (const key of state.heights.keys()) if (!state.indices.has(key)) state.heights.delete(key);
        state.measure = true;
        rebuild(state); restoreAnchor(state, anchor);
    }
    if (state.loading && !loading && !error) state.requested = -1;
    Object.assign(state, { enabled, canLoadMore, loading, error });
    state.schedule();
}
export function refreshViewport(element) { viewports.get(element)?.schedule(); }
export function unwatchViewport(element) {
    const state = viewports.get(element);
    if (!state) return;
    state.disposed = true; cancelAnimationFrame(state.frame);
    state.resize.disconnect(); state.changes.disconnect();
    state.root.removeEventListener('scroll', state.schedule);
    document.removeEventListener('focusin', state.focus); document.removeEventListener('focusout', state.schedule);
    viewports.delete(element);
}

function position(state) { return state.root.getBoundingClientRect().top - state.element.getBoundingClientRect().top; }
function indexAt(state, offset) {
    let low = 0, high = state.keys.length;
    while (low < high) { const middle = (low + high) >>> 1; if (state.offsets[middle + 1] <= offset) low = middle + 1; else high = middle; }
    return Math.min(low, Math.max(0, state.keys.length - 1));
}
function getAnchor(state) {
    if (!state.keys.length || !state.enabled) return null;
    const top = position(state);
    if (top < 0) return null;
    const index = indexAt(state, top);
    return { key: state.keys[index], offset: state.offsets[index] };
}
function restoreAnchor(state, anchor) {
    if (state.root.dataset.homeRestoring === 'true') return;
    if (!anchor || !state.indices.has(anchor.key)) return;
    const delta = state.offsets[state.indices.get(anchor.key)] - anchor.offset;
    if (Math.abs(delta) > .5) {
        state.root.scrollTop += delta;
        state.scrollTop = state.root.scrollTop;
    }
}
function rebuild(state) {
    const style = getComputedStyle(state.element);
    const grid = state.element.classList.contains('virtual-grid');
    const columns = grid ? Math.max(1, style.gridTemplateColumns.split(' ').length) : 1;
    state.columns = columns;
    const estimate = grid ? state.element.clientWidth / columns + 120
        : parseFloat(style.getPropertyValue('--virtual-row-estimate')) || 124;
    const offsets = new Array(state.keys.length + 1).fill(0);
    let height = 0;
    for (let start = 0; start < state.keys.length; start += columns) {
        let rowHeight = 0;
        for (let i = start; i < Math.min(start + columns, state.keys.length); i++) {
            offsets[i] = height;
            rowHeight = Math.max(rowHeight, state.heights.get(state.keys[i]) ?? estimate);
        }
        height += rowHeight;
    }
    offsets[state.keys.length] = height;
    state.offsets = offsets;
    state.geometry++;
    if (grid) {
        const columnGap = parseFloat(style.columnGap) || 0;
        const cover = (state.element.clientWidth - columnGap * (columns - 1)) / columns;
        state.element.style.setProperty('--virtual-columns', columns);
        state.element.style.setProperty('--virtual-grid-pitch', `${estimate}px`);
        state.element.style.setProperty('--virtual-grid-gap', `${columnGap}px`);
        state.element.style.setProperty('--virtual-grid-cover', `${Math.max(0, cover)}px`);
    }
}
function measureRows(state) {
    state.measure = false;
    const anchor = getAnchor(state), rows = [...state.element.querySelectorAll(':scope > [data-track-key]')];
    const width = state.root.clientWidth;
    let changed = false;
    if (Math.abs(width - state.width) > 1) { state.width = width; state.heights.clear(); changed = true; }
    const next = new Set(rows);
    for (const row of state.observed) if (!next.has(row)) state.resize.unobserve(row);
    let measuredHeight = 0, measuredCount = 0;
    // Read every size before any spacer/scroll write. ResizeObserver only queues
    // this frame; it never measures or invokes .NET inside its delivery loop.
    for (const row of rows) {
        if (!state.observed.has(row)) state.resize.observe(row);
        const key = row.dataset.trackKey, height = row.getBoundingClientRect().height + gap;
        if (height <= gap) continue;
        measuredHeight += height;
        measuredCount++;
        if (Math.abs((state.heights.get(key) ?? 0) - height) > .5) { state.heights.set(key, height); changed = true; }
    }
    state.observed = next;
    if (changed) { rebuild(state); restoreAnchor(state, anchor); }
    const pitch = measuredCount ? Math.round(measuredHeight / measuredCount) : 0;
    if (pitch !== state.placeholderPitch) {
        state.placeholderPitch = pitch;
        if (pitch) state.element.style.setProperty('--virtual-placeholder-pitch', `${pitch}px`);
        else state.element.style.removeProperty('--virtual-placeholder-pitch');
    }
}

function requestedWindow(state, top, height, velocity, pinned) {
    const count = state.keys.length;
    if (!count) {
        const main = { start: 0, end: 0 };
        return { main, ranges: [main] };
    }
    const columns = state.columns;
    const rowAt = offset => Math.floor(indexAt(state, Math.max(0, offset)) / columns);
    const first = rowAt(top), last = rowAt(top + height);
    const ahead = Math.min(height * 3, Math.max(height, Math.abs(velocity) * renderAheadMs));
    const before = first - rowAt(top - (velocity < 0 ? ahead : height));
    const after = rowAt(top + height + (velocity < 0 ? height : ahead)) - last;
    const pinnedRow = pinned === undefined ? -1 : Math.floor(pinned / columns);
    const reserve = pinnedRow >= 0 && (pinnedRow < first || pinnedRow > last) ? 1 : 0;
    const budget = Math.max(0, Math.floor(maxMountedItems / columns) - (last - first + 1) - reserve);
    // Keep room behind the gesture for reversals. Give any remaining budget to its leading edge.
    const backwards = velocity < 0;
    const leading = backwards ? before : after;
    const trailing = backwards ? after : before;
    const leadCount = Math.min(leading, budget - Math.min(trailing, Math.floor(budget / 3)));
    const trailCount = Math.min(trailing, budget - leadCount);
    const addBefore = backwards ? leadCount : trailCount;
    const addAfter = backwards ? trailCount : leadCount;
    const main = { start: (first - addBefore) * columns, end: Math.min(count, (last + addAfter + 1) * columns) };
    if (pinnedRow < 0 || (pinned >= main.start && pinned < main.end)) return { main, ranges: [main] };
    const focus = { start: pinnedRow * columns, end: Math.min(count, (pinnedRow + 1) * columns) };
    return { main, ranges: focus.start < main.start ? [focus, main] : [main, focus] };
}

function updateWindow(state, top, height, velocity) {
    const { windowRevision, windowGeneration } = state.element.dataset;
    if (state.pending && Number(windowRevision) >= state.pending.revision
        && (windowGeneration === undefined || Number(windowGeneration) === state.generation)) {
        state.committed = state.pending;
        state.pending = null;
        state.retried = false;
    }
    if (state.pending) return;
    const focused = document.activeElement?.closest('[data-track-key]');
    if (focused && state.element.contains(focused)) state.pinned = focused.dataset.trackKey;
    else if (!document.querySelector('dialog[open]')) state.pinned = null;
    const pinned = state.indices.get(state.pinned);
    const current = state.committed;
    const total = state.offsets.at(-1);
    const clamp = offset => Math.min(total, Math.max(0, offset));
    if (current?.geometry === state.geometry && current.height === height && current.pinned === pinned
        && current.start <= clamp(top - height / 2) && current.end >= clamp(top + height * 1.5)) {
        state.root.dispatchEvent(new Event('channelwaveviewportsettled'));
        return;
    }

    const { main, ranges } = requestedWindow(state, top, height, velocity, pinned);
    let previousEnd = 0;
    const blocks = ranges.map(range => {
        const block = { ...range, before: state.offsets[range.start] - state.offsets[previousEnd] };
        previousEnd = range.end; return block;
    });
    const tail = total - state.offsets[previousEnd];
    const signature = JSON.stringify([blocks, tail]);
    const window = { signature, height, pinned, geometry: state.geometry, start: state.offsets[main.start], end: state.offsets[main.end] };
    if (signature === current?.signature) {
        state.committed = { ...window, revision: current.revision };
        state.root.dispatchEvent(new Event('channelwaveviewportsettled'));
        return;
    }

    // The interop promise can resolve before the matching DOM update. Keep only one request in flight.
    const pending = { ...window, revision: Number(windowRevision || 0) + 1 };
    state.pending = pending;
    state.reference.invokeMethodAsync('WindowChangedAsync', blocks, tail, state.generation).catch(() => {
        if (state.pending !== pending || state.disposed) return;
        state.pending = null;
        if (!state.retried) { state.retried = true; state.schedule(); }
    });
}

function update(state, time) {
    state.frame = 0;
    if (state.disposed || !state.enabled || !state.element.getClientRects().length) return;
    const scrollTop = state.root.scrollTop;
    if (Math.abs(scrollTop - state.scrollTop) > .5) {
        const elapsed = Math.min(renderAheadMs, Math.max(16, time - state.lastMotion));
        state.velocity = (scrollTop - state.scrollTop) / elapsed;
        state.scrollTop = scrollTop;
        state.lastMotion = time;
    }
    if (state.measure) measureRows(state);
    const top = position(state), height = state.root.clientHeight;
    updateWindow(state, top, height, time - state.lastMotion < renderAheadMs ? state.velocity : 0);
    if (state.canLoadMore && !state.loading && !state.error && state.requested !== state.keys.length
        && top + height * 2 >= state.offsets.at(-1)) {
        state.requested = state.keys.length;
        state.reference.invokeMethodAsync('LoadMoreAsync', state.generation).catch(() => {});
    }
}
