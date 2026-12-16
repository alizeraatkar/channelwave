import { test as base, expect } from '@playwright/test';

export { expect };

export const test = base.extend({
    networkDiagnostics: [async ({ browser, baseURL }, use, testInfo) => {
        const failures = new Set();
        const origin = new URL(baseURL).origin;
        function record(request, reason) {
            if (failures.size >= 20) return;
            const url = URL.parse(request.url());
            if (!url || url.origin === 'null') return;
            // Keep local asset paths, but omit credentials, query strings and external paths.
            const target = url.origin === origin ? url.pathname : url.origin;
            failures.add(`${request.method()} ${request.resourceType()} ${target} — ${reason}`);
        }
        function observe(context) {
            context.on('requestfailed', request => record(request, request.failure()?.errorText ?? 'Request failed'));
            context.on('response', response => {
                if (response.status() >= 400) record(response.request(), `HTTP ${response.status()}`);
            });
        }

        browser.on('context', observe);
        try {
            await use();
        } finally {
            browser.off('context', observe);
            if (testInfo.status !== testInfo.expectedStatus && failures.size) {
                const body = [...failures].join('\n');
                console.warn(`Network failures (first 20 distinct):\n${body}`);
                await testInfo.attach('network-failures', { body, contentType: 'text/plain' });
            }
        }
    }, { auto: true }]
});
