import { _android } from 'playwright';
import { expect as playwrightExpect } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = 'dev.channelwave.app.performance';
const serial = process.env.CHANNELWAVE_EMULATOR || 'emulator-5554';
const adbPort = Number(process.env.CHANNELWAVE_ADB_PORT || 5037);
const trials = Number(process.env.CHANNELWAVE_PERF_RUNS || 5);
const output = process.argv[2] || 'artifacts/android-list-loading';
if (!/^(?:emulator-\d+|127\.0\.0\.1:55\d{2})$/.test(serial) || !Number.isInteger(trials) || trials < 1
    || !Number.isInteger(adbPort) || adbPort < 1 || adbPort > 65535) throw new Error('Select an emulator, ADB port, and positive run count.');
const run = process.env.CHANNELWAVE_LIST_TRIAL;
if (!run) {
    const samples = [];
    const resume = process.env.CHANNELWAVE_PERF_RESUME === '1';
    for (let trial = 1; trial <= trials; trial++) {
        for (const condition of trial % 2 ? ['paused', 'metadata'] : ['metadata', 'paused']) {
            const tag = `${condition}-${trial}`;
            const file = join(output, `${tag}.json`);
            let sample;
            if (resume) {
                try { sample = JSON.parse(await readFile(file, 'utf8')); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
            }
            if (!sample?.frames || sample.errors.length || (condition === 'metadata' ? !sample.scanned : sample.scanned !== 0)) {
                // A new Playwright process per launch prevents stale WebView sockets from crossing force-stop.
                const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), output], {
                    env: { ...process.env, CHANNELWAVE_LIST_TRIAL: tag }, stdio: 'inherit'
                });
                if (child.error || child.status !== 0) throw child.error || new Error(`Android sample ${tag} failed.`);
                sample = JSON.parse(await readFile(file, 'utf8'));
            }
            samples.push(sample);
            await writeFile(join(output, 'samples.json'), JSON.stringify(samples, null, 2));
        }
    }
    process.exit(0);
}

const [condition, trialNumber] = run.split('-');
if (!['paused', 'metadata'].includes(condition) || !/^\d+$/.test(trialNumber)) throw new Error('Invalid trial.');
const trial = Number(trialNumber);
const metadata = condition === 'metadata';
const devices = await _android.devices({ port: adbPort, omitDriverInstall: true });
const device = devices.find(d => d.serial() === serial);
const expect = playwrightExpect.configure({ timeout: 60000 });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const shell = async command => (await device.shell(command)).toString().trim();
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const sql = query => shell(`run-as ${app} sqlite3 files/ChannelWave/library.db ${quote(query)}`);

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

try {
    if (!device) throw new Error(`Missing ${serial}`);
    await mkdir(output, { recursive: true });
    await shell('input keyevent KEYCODE_WAKEUP');
    await shell('wm dismiss-keyguard');
    if (await shell('getprop ro.kernel.qemu') !== '1') throw new Error('This fixture runs only on an Android emulator.');
    const component = (await shell(`cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${app}`)).split(/\r?\n/).at(-1);
    if (!component.startsWith(`${app}/`)) throw new Error('Install the isolated fixture APK.');
    const count = Number(await sql(`SELECT count(*) FROM Tracks WHERE Account=700 AND EXISTS (
        SELECT 1 FROM Documents WHERE Account=700 AND Key='source:-100123' AND json_extract(Json,'$.Name')='Performance fixture');`));
    if (!Number.isInteger(count) || count < 100) throw new Error('Prepare an isolated synthetic database with at least 100 tracks.');
    await writeFile(join(output, 'environment.txt'), [await shell('getprop ro.build.fingerprint'), await shell('dumpsys webviewupdate'), `Tracks: ${count}`].join('\n'));
    await shell(`am force-stop ${app}`);
    const reset = await sql(`UPDATE Tracks SET Json=json_set(Json,'$.Title',json_extract(Json,'$.OriginalTitle'),'$.Performer',json_extract(Json,'$.OriginalPerformer'),'$.MetadataScan',NULL,'$.EmbeddedMetadata',NULL) WHERE Account=700 AND json_extract(Json,'$.MetadataScan') IS NOT NULL; SELECT count(*) FROM Tracks WHERE Account=700;`);
    if (reset !== String(count)) throw new Error(`Fixture reset failed: ${reset}`);
    await shell(`am start -n ${component} --ez channelwave.performance.reuse true --ez channelwave.performance.metadata ${metadata}`);
    let pid;
    for (let attempt = 0; attempt < 100; attempt++) {
        pid = await shell(`pidof ${app}`);
        if (/^\d+$/.test(pid)) break;
        await wait(100);
    }
    if (!/^\d+$/.test(pid)) throw new Error('Fixture process did not launch.');
    const matches = view => view.pkg() === app && view.pid() === Number(pid);
    const view = device.webViews().find(matches) || await device.waitForEvent('webview', { predicate: matches, timeout: 180000 });
    const page = await view.page();
    page.setDefaultTimeout(90000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const nav = name => page.getByRole('navigation', { name: 'Mobile navigation' }).getByRole('button', { name, exact: true });
    const homeNew = page.getByRole('tab', { name: 'New', exact: true });
    const tracks = page.locator('.library-landing .library-tile').filter({ has: page.getByText('Tracks', { exact: true }) });
    const homeRow = '#home-tab-content[aria-labelledby=home-tab-new] .home-track';
    const trackRow = '.music-results .music-track';
    await expect(homeNew).toBeVisible();
    const coldHome = await firstRow(page, homeNew, homeRow);
    await page.getByRole('tab', { name: 'Liked', exact: true }).click();
    await expect(page.locator('#home-tab-content')).toHaveAttribute('aria-labelledby', 'home-tab-liked');
    const warmHome = await firstRow(page, homeNew, homeRow);
    await nav('Library').click();
    await expect(tracks).toBeVisible();
    const firstTracks = await firstRow(page, tracks, trackRow);
    await page.getByRole('button', { name: 'Go back', exact: true }).click();
    await expect(tracks).toBeVisible();
    const warmTracks = await firstRow(page, tracks, trackRow);
    const idleStart = await page.evaluate(() => Date.now());
    await wait(20000);
    const idleEnd = await page.evaluate(() => Date.now());
    await shell(`dumpsys gfxinfo ${app} reset`);
    const position = (await shell('wm size')).match(/(?:Override|Physical) size: (\d+)x(\d+)/g)?.at(-1).match(/(\d+)x(\d+)/);
    const [, width, height] = position.map(Number);
    for (let swipe = 0; swipe < 4; swipe++)
        await shell(`input swipe ${Math.round(width / 2)} ${Math.round(height * .8)} ${Math.round(width / 2)} ${Math.round(height * .35)} 400`);
    const frames = await shell(`dumpsys gfxinfo ${app} framestats`);
    const logs = await shell(`logcat -d --pid=${pid} -v epoch -s ChannelWavePerf:I`);
    const scanned = Number(await sql(`SELECT count(*) FROM Tracks WHERE Account=700 AND json_extract(Json,'$.MetadataScan.Status')=0;`));
    const activities = logs.split(/\r?\n/).flatMap(line => line.includes('{') ? [JSON.parse(line.slice(line.indexOf('{')))] : []);
    const idleActivities = activities.filter(item => Date.parse(item.startedUtc) >= idleStart && Date.parse(item.startedUtc) < idleEnd);
    const frameDelays = frames.split('---PROFILEDATA---').filter(section => section.trimStart().startsWith('Flags,')).flatMap(section => {
        const [header, ...rows] = section.trim().split(/\r?\n/);
        const columns = header.split(',');
        const deadline = columns.indexOf('FrameDeadline'), completed = columns.indexOf('FrameCompleted');
        return rows.map(row => row.split(',').map(Number))
            .filter(row => row[0] === 0 && row[deadline] > 0 && row[completed] > 0 && row[completed] < Number.MAX_SAFE_INTEGER)
            .map(row => (row[completed] - row[deadline]) / 1e6);
    });
    const tag = run;
    const ready = logs.split(/\r?\n/).find(line => line.includes('Fixture ready.'))?.trim().split(/\s+/)[0];
    await writeFile(join(output, `${tag}-managed.txt`), logs);
    await writeFile(join(output, `${tag}-frames.txt`), frames);
    const sample = { trial, metadata, scanned, coldHome, warmHome, firstTracks, warmTracks,
        fixtureToFirstHomeMs: ready ? coldHome.start + coldHome.elapsedMs - Number(ready) * 1000 : null,
        idleMs: idleEnd - idleStart, idleTrackQueries: idleActivities.filter(item => item.operation === 'Search tracks').length,
        idleRefreshes: idleActivities.filter(item => item.operation === 'Refresh after background changes').length,
        frames: frameDelays.length, missed: frameDelays.filter(delay => delay > 0).length, errors };
    await writeFile(join(output, `${tag}.json`), JSON.stringify(sample, null, 2));
    console.log(JSON.stringify(sample));
    if (!frameDelays.length || errors.length || !Number.isInteger(scanned) || (metadata ? scanned === 0 : scanned !== 0))
        throw new Error(`Incomplete Android sample ${tag}.`);
} finally {
    await Promise.all(devices.map(d => d.close()));
}
