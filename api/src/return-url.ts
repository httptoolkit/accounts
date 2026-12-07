import { reportError } from './errors.ts';

const DEFAULT_RETURN_URL = 'https://httptoolkit.com/web-purchase-thank-you/';

function isAllowedReturnUrl(url: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }

    return parsed.origin === 'https://httptoolkit.com' &&
        !parsed.username &&
        !parsed.password &&
        /^\/(web|app)-purchase-thank-you(\/|$)/.test(parsed.pathname);
}

export function getSafeReturnUrl(url: string | undefined, context: string, metadata?: Record<string, unknown>): string {
    if (!url) {
        reportError(`Received ${context} without a return URL defined`, { extraMetadata: metadata });
        return DEFAULT_RETURN_URL;
    }

    if (!isAllowedReturnUrl(url)) {
        reportError(`Received ${context} with an unrecognized return URL: ${url}`, { extraMetadata: metadata });
        return DEFAULT_RETURN_URL;
    }

    return new URL(url).href;
}
