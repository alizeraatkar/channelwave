import assert from 'node:assert/strict';
import test from 'node:test';
import { canResume, metadataDuring, metadataMatches } from './list-loading-sample.mjs';

const event = (metadataEvent, trackId, at) => ({ metadataEvent, trackId, at });

test('only paired reads and commits within the idle bounds count', () => {
    const events = [
        event('read', 'started-before-idle', 9), event('commit', 'started-before-idle', 11),
        event('read', 'ended-after-idle', 12), event('commit', 'ended-after-idle', 20),
        event('read', 'entirely-in-idle', 10), event('commit', 'entirely-in-idle', 14),
        event('commit', 'entirely-in-idle', 15), event('commit', 'no-read', 17)
    ];
    assert.equal(metadataDuring(events, 10, 20), 1);
    assert.equal(metadataDuring(events, 20, 40), 0);
});

test('active samples need idle work and paused samples reject all scan activity', () => {
    const active = { metadata: true, idleMetadataCommits: 1, scanned: 3 };
    const paused = { metadata: false, idleMetadataCommits: 0, scanStates: 0, metadataEvents: 0 };
    assert.equal(metadataMatches(active), true);
    assert.equal(metadataMatches({ ...active, idleMetadataCommits: 0 }), false);
    assert.equal(metadataMatches({ ...active, scanned: 0 }), false);
    assert.equal(metadataMatches(paused), true);
    assert.equal(metadataMatches({ ...paused, scanStates: 1 }), false);
    assert.equal(metadataMatches({ ...paused, metadataEvents: 1 }), false);
});

test('resume requires a valid result for the same environment, trial and metadata mode', () => {
    const sample = { valid: true, identity: 'current', trial: 1, metadata: true, idleMetadataCommits: 2,
        expectedCount: 10000, trackCount: 10000, scanned: 2, frames: 10, errors: [] };
    assert.equal(canResume(sample, 'current', 1, true), true);
    assert.equal(canResume({ ...sample, valid: false }, 'current', 1, true), false);
    assert.equal(canResume({ ...sample, trackCount: 1000 }, 'current', 1, true), false);
    assert.equal(canResume(sample, 'changed', 1, true), false);
    assert.equal(canResume(sample, 'current', 2, true), false);
    assert.equal(canResume(sample, 'current', 1, false), false);
    assert.equal(canResume({ metadata: true, scanned: 2, frames: 10, errors: [] }, 'current', 1, true), false);
});
