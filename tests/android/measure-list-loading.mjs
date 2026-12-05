import { _android } from 'playwright';
import { expect as playwrightExpect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canResume, metadataDuring, metadataMatches } from './list-loading-sample.mjs';

const app = 'dev.channelwave.app.performance';
const seed = 'cache/list-loading-seed.db';
const database = 'files/ChannelWave/library.db';
const protocol = 2;
const fixtureRows = `FROM Tracks WHERE Account=700 AND EXISTS (
    SELECT 1 FROM Documents WHERE Account=700 AND Key='source:-100123' AND json_extract(Json,'$.Name')='Performance fixture')`;
const serial = process.env.CHANNELWAVE_EMULATOR || 'emulator-5554';
const adbPort = Number(process.env.CHANNELWAVE_ADB_PORT || 5037);
const trials = Number(process.env.CHANNELWAVE_PERF_RUNS || 5);
const expectedCount = Number(process.env.CHANNELWAVE_PERF_TRACKS || 10000);
const output = process.argv[2] || 'artifacts/android-list-loading';
if (!/^(?:emulator-\d+|127\.0\.0\.1:55\d{2})$/.test(serial) || !Number.isInteger(trials) || trials < 1
    || !Number.isInteger(adbPort) || adbPort < 1 || adbPort > 65535
    || !Number.isSafeInteger(expectedCount) || expectedCount < 100) throw new Error('Select an emulator, ADB port, positive run count, and fixture size of at least 100.');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const shellFor = device => async command => (await device.shell(command)).toString().trim();
const connect = () => _android.devices({ port: adbPort, omitDriverInstall: true });
const sql = (shell, file, query) => shell(`run-as ${app} sqlite3 -readonly ${file} ${quote(query)}`);

async function environment() {
    const devices = await connect();
    try {
        const device = devices.find(d => d.serial() === serial);
        if (!device) throw new Error(`Missing ${serial}`);
        const shell = shellFor(device);
        if (await shell('getprop ro.kernel.qemu') !== '1') throw new Error('This fixture runs only on an Android emulator.');
        const packages = (await shell(`pm path ${app}`)).split(/\r?\n/).sort();
        if (packages.some(line => !line.startsWith('package:/'))) throw new Error('Install the isolated fixture APK.');
        const apk = await shell(`sha256sum ${packages.map(line => quote(line.slice(8))).join(' ')}`);
        const hashes = apk.split(/\r?\n/).map(line => line.split(/\s+/)[0]);
        if (hashes.length !== packages.length || hashes.some(hash => !/^[0-9a-f]{64}$/.test(hash)))
            throw new Error(`Could not fingerprint the installed APK: ${apk}`);
        const seedHash = (await shell(`run-as ${app} sha256sum ${seed}`)).split(/\s+/)[0];
        if (!/^[0-9a-f]{64}$/.test(seedHash)) throw new Error('Prepare the shared seed database using the Android README.');
        const seedCounts = await sql(shell, seed, `SELECT count(*), coalesce(sum(json_extract(Json,'$.MetadataScan') IS NOT NULL),0) ${fixtureRows};`);
        if (seedCounts !== `${expectedCount}|0`) throw new Error(`The seed needs ${expectedCount} tracks without scan state, found ${seedCounts}.`);
        return { protocol, serial, adbPort, expectedCount, apk: hashes, seed: seedHash,
            android: await shell('getprop ro.build.fingerprint'), webView: await shell('dumpsys webviewupdate'),
            screen: await shell('wm size'), density: await shell('wm density') };
    } finally {
        await Promise.all(devices.map(d => d.close()));
    }
}

const run = process.env.CHANNELWAVE_LIST_TRIAL;
if (!run) {
    await mkdir(output, { recursive: true });
    const samples = [];
    await writeFile(join(output, 'samples.json'), JSON.stringify(samples));
    const configuration = await environment();
    const identity = createHash('sha256').update(JSON.stringify(configuration)).digest('hex');
    await writeFile(join(output, 'environment.json'), JSON.stringify({ identity, ...configuration }, null, 2));
    const resume = process.env.CHANNELWAVE_PERF_RESUME === '1';
    for (let trial = 1; trial <= trials; trial++) {
        for (const condition of trial % 2 ? ['paused', 'metadata'] : ['metadata', 'paused']) {
            const tag = `${condition}-${trial}`;
            const file = join(output, `${tag}.json`);
            let sample;
            if (resume) {
                try { sample = JSON.parse(await readFile(file, 'utf8')); }
                catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
            }
            const metadata = condition === 'metadata';
            if (!canResume(sample, identity, trial, metadata)) {
                // A new Playwright process per launch prevents stale WebView sockets from crossing force-stop.
                const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), output], {
                    env: { ...process.env, CHANNELWAVE_LIST_TRIAL: tag, CHANNELWAVE_LIST_IDENTITY: identity },
                    stdio: ['inherit', 'inherit', 'pipe'], encoding: 'utf8'
                });
                if (child.stderr) {
                    process.stderr.write(child.stderr);
                    await writeFile(join(output, `${tag}-stderr.txt`), child.stderr);
                }
                if (child.error || child.status !== 0) throw child.error || new Error(`Android sample ${tag} failed.`);
                sample = JSON.parse(await readFile(file, 'utf8'));
                if (!canResume(sample, identity, trial, metadata)) throw new Error(`Invalid result for Android sample ${tag}.`);
            }
            samples.push(sample);
            await writeFile(join(output, 'samples.json'), JSON.stringify(samples, null, 2));
        }
    }
    process.exit(0);
}

const [condition, trialNumber] = run.split('-');
const identity = process.env.CHANNELWAVE_LIST_IDENTITY;
if (!/^(paused|metadata)-[1-9]\d*$/.test(run) || !/^[0-9a-f]{64}$/.test(identity)) throw new Error('Invalid trial.');
const trial = Number(trialNumber);
const metadata = condition === 'metadata';
const expect = playwrightExpect.configure({ timeout: 60000 });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function firstRow(page, button, ready) {
    await button.evaluate((element, selector) => {
        const start = performance.now();
        window.listLoadingSample = null;
        const observer = new MutationObserver(check);
        function check() {
            const row = document.querySelector(selector);
            if (!row?.getClientRects().length) return;
            observer.disconnect();
            requestAnimationFrame(() => requestAnimationFrame(() => {
                window.listLoadingSample = { start: performance.timeOrigin + start, elapsedMs: performance.now() - start };
            }));
        }
        observer.observe(document.getElementById('main-content'), { subtree: true, attributes: true, childList: true });
        element.click();
    }, ready);
    await page.waitForFunction(() => window.listLoadingSample !== null, undefined, { timeout: 90000, polling: 100 });
    return page.evaluate(() => window.listLoadingSample);
}

const sample = { protocol, identity, trial, metadata, expectedCount, valid: false, errors: [] };
const devices = [];
let shell, pid, page, launched, logs, frames;
const saveSample = () => writeFile(join(output, `${run}.json`), JSON.stringify(sample, null, 2));
await mkdir(output, { recursive: true });
await saveSample();
try {
    devices.push(...await connect());
    const device = devices.find(d => d.serial() === serial);
    if (!device) throw new Error(`Missing ${serial}`);
    shell = shellFor(device);
    await shell('input keyevent KEYCODE_WAKEUP');
    await shell('wm dismiss-keyguard');
    if (await shell('getprop ro.kernel.qemu') !== '1') throw new Error('This fixture runs only on an Android emulator.');
    const component = (await shell(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${app}`)).split(/\r?\n/).at(-1);
    if (!component.startsWith(`${app}/`)) throw new Error('Install the isolated fixture APK.');
    await shell(`am force-stop ${app}`);
    const restore = await shell(`run-as ${app} sqlite3 ${database} '.restore ${seed}' && echo restored`);
    if (restore !== 'restored') throw new Error(`Fixture restore failed: ${restore}`);
    launched = true;
    sample.launch = await shell(`am start -n ${component} --ez channelwave.performance.reuse true --ez channelwave.performance.metadata ${metadata}`);
    for (let attempt = 0; attempt < 100; attempt++) {
        pid = await shell(`pidof ${app}`);
        if (/^\d+$/.test(pid)) break;
        await wait(100);
    }
    if (!/^\d+$/.test(pid)) throw new Error('Fixture process did not launch.');
    const matches = view => view.pkg() === app && view.pid() === Number(pid);
    const view = device.webViews().find(matches) || await device.waitForEvent('webview', { predicate: matches, timeout: 180000 });
    page = await view.page();
    page.setDefaultTimeout(90000);
    page.on('pageerror', error => sample.errors.push(error.message));
    const nav = name => page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('button', { name, exact: true });
    const homeNew = page.getByRole('tab', { name: 'New', exact: true });
    const tracks = page.locator('.library-landing .library-tile').filter({ has: page.getByText('Tracks', { exact: true }) });
    const homeRow = '#home-tab-content[aria-labelledby=home-tab-new] .home-track';
    const trackRow = '.music-results .music-track';
    await expect(homeNew).toBeVisible();
    sample.coldHome = await firstRow(page, homeNew, homeRow);
    await page.getByRole('tab', { name: 'Liked', exact: true }).click();
    await expect(page.locator('#home-tab-content')).toHaveAttribute('aria-labelledby', 'home-tab-liked');
    sample.warmHome = await firstRow(page, homeNew, homeRow);
    await nav('Library').click();
    await expect(tracks).toBeVisible();
    sample.firstTracks = await firstRow(page, tracks, trackRow);
    await page.getByRole('button', { name: 'Go back', exact: true }).click();
    await expect(tracks).toBeVisible();
    sample.warmTracks = await firstRow(page, tracks, trackRow);
    Object.assign(sample, await page.evaluate(async () => {
        const idleStart = Date.now();
        await new Promise(resolve => setTimeout(resolve, 20000));
        return { idleStart, idleEnd: Date.now() };
    }));
    const { idleStart, idleEnd } = sample;
    await shell(`dumpsys gfxinfo ${app} reset`);
    const position = (await shell('wm size')).match(/(?:Override|Physical) size: (\d+)x(\d+)/g)?.at(-1).match(/(\d+)x(\d+)/);
    const [, width, height] = position.map(Number);
    for (let swipe = 0; swipe < 4; swipe++)
        await shell(`input swipe ${Math.round(width / 2)} ${Math.round(height * .8)} ${Math.round(width / 2)} ${Math.round(height * .35)} 400`);
    frames = await shell(`dumpsys gfxinfo ${app} framestats`);
    logs = await shell(`logcat -d --pid=${pid} -v epoch -s ChannelWavePerf:I chromium:E monodroid:E`);
    // Validate the live database after launch, without warming it before the UI measurements.
    const trackCount = await sql(shell, database, `SELECT count(*) ${fixtureRows};`);
    const scanCounts = await sql(shell, database, `SELECT count(*), coalesce(sum(json_extract(Json,'$.MetadataScan.Status')=0),0)
        FROM Tracks WHERE Account=700 AND json_extract(Json,'$.MetadataScan') IS NOT NULL;`);
    sample.trackCount = /^\d+$/.test(trackCount) ? Number(trackCount) : trackCount;
    if (/^\d+\|\d+$/.test(scanCounts)) [sample.scanStates, sample.scanned] = scanCounts.split('|').map(Number);
    else sample.errors.push(`Unreadable scan counts: ${scanCounts}`);
    const events = logs.split(/\r?\n/).flatMap(line => {
        const start = line.indexOf('{');
        if (!line.includes('ChannelWavePerf') || start < 0) return [];
        try { return [JSON.parse(line.slice(start))]; }
        catch { return []; }
    });
    const ready = events.find(event => event.fixtureProtocol === protocol);
    const activities = events.filter(event => event.startedUtc);
    const idleActivities = activities.filter(item => Date.parse(item.startedUtc) >= idleStart && Date.parse(item.startedUtc) < idleEnd);
    const frameDelays = frames.split('---PROFILEDATA---').filter(section => section.trimStart().startsWith('Flags,')).flatMap(section => {
        const [header, ...rows] = section.trim().split(/\r?\n/);
        const columns = header.split(',');
        const deadline = columns.indexOf('FrameDeadline'), completed = columns.indexOf('FrameCompleted');
        return rows.map(row => row.split(',').map(Number))
            .filter(row => row[0] === 0 && row[deadline] > 0 && row[completed] > 0 && row[completed] < Number.MAX_SAFE_INTEGER)
            .map(row => (row[completed] - row[deadline]) / 1e6);
    });
    Object.assign(sample, {
        fixtureToFirstHomeMs: ready ? sample.coldHome.start + sample.coldHome.elapsedMs - ready.readyAt : null,
        idleMs: idleEnd - idleStart, idleTrackQueries: idleActivities.filter(item => item.operation === 'Search tracks').length,
        idleRefreshes: idleActivities.filter(item => item.operation === 'Refresh after background changes').length,
        idleMetadataCommits: metadataDuring(events, idleStart, idleEnd),
        metadataEvents: events.filter(event => event.metadataEvent).length,
        frames: frameDelays.length, missed: frameDelays.filter(delay => delay > 0).length
    });
    if (ready?.reuseLibrary !== true || ready.metadata !== metadata || !Number.isSafeInteger(ready.readyAt))
        sample.errors.push('Fixture did not confirm the requested reuse and metadata modes.');
    if (sample.trackCount !== expectedCount) sample.errors.push(`Expected ${expectedCount} tracks after startup, found ${trackCount}.`);
    if (sample.idleMs < 20000 || !sample.frames) sample.errors.push('Missing idle interval or swipe frame data.');
    if (!metadataMatches(sample))
        sample.errors.push(metadata ? 'No confirmed metadata read and commit inside idle.' : 'Metadata ran in a paused trial.');
    if (await shell(`pidof ${app}`) !== pid) sample.errors.push('The fixture process changed during the trial.');
    if (sample.errors.length) throw new Error(`Incomplete Android sample ${run}. See its JSON and raw logs.`);
    sample.valid = true;
} catch (error) {
    sample.errors.push(error.message);
    await writeFile(join(output, `${run}-failure.txt`), error.stack || String(error));
    if (page) await page.screenshot({ path: join(output, `${run}-failure.png`), timeout: 5000 }).catch(() => {});
    throw error;
} finally {
    if (launched && !logs) {
        const filter = /^\d+$/.test(pid) ? `--pid=${pid}` : '-t 300';
        logs = await shell(`logcat -d ${filter} -v epoch -s ChannelWavePerf:I chromium:E monodroid:E`).catch(() => null);
    }
    if (launched && !frames) frames = await shell(`dumpsys gfxinfo ${app} framestats`).catch(() => null);
    if (logs !== undefined && logs !== null) await writeFile(join(output, `${run}-managed.txt`), logs);
    if (frames !== undefined && frames !== null) await writeFile(join(output, `${run}-frames.txt`), frames);
    await saveSample();
    console.log(JSON.stringify(sample));
    if (launched) await shell(`am force-stop ${app}`).catch(() => {});
    await Promise.all(devices.map(d => d.close()));
}
