export function metadataDuring(events, start, end) {
    const reads = new Map();
    const commits = new Set();
    for (const { metadataEvent, trackId, at } of events) {
        if (typeof trackId !== 'string' || !Number.isSafeInteger(at) || at < start || at >= end) continue;
        if (metadataEvent === 'read') reads.set(trackId, at);
        if (metadataEvent === 'commit' && reads.get(trackId) <= at) commits.add(trackId);
    }
    return commits.size;
}

export function canResume(sample, identity, trial, metadata) {
    return sample?.valid === true && sample.identity === identity
        && sample.trial === trial && sample.metadata === metadata
        && Number.isSafeInteger(sample.trackCount) && sample.trackCount === sample.expectedCount && metadataMatches(sample)
        && sample.frames > 0 && sample.errors?.length === 0;
}

export function metadataMatches({ metadata, idleMetadataCommits, scanned, scanStates, metadataEvents }) {
    return metadata
        ? idleMetadataCommits > 0 && scanned >= idleMetadataCommits
        : idleMetadataCommits === 0 && scanStates === 0 && metadataEvents === 0;
}
