import { initSentry, catchErrors } from '../errors.ts';
initSentry();

import * as querystring from 'querystring';

import { getSafeReturnUrl } from '../return-url.ts';
import { parsePayProCustomFields } from '../paypro.ts';

interface PostCheckoutParams {
    ORDER_ID?: string;
    ORDER_CUSTOM_FIELDS?: string;
}

export const handler = catchErrors(async (event) => {
    const checkoutData = querystring.parse(event.body || '') as PostCheckoutParams;
    const customFields = parsePayProCustomFields(checkoutData.ORDER_CUSTOM_FIELDS ?? '');

    // Metadata is deliberately minimal: checkoutData includes customer PII.
    const returnUrl = getSafeReturnUrl(customFields['return-url'], 'paypro-thank-you', {
        orderId: checkoutData.ORDER_ID,
        customFields: checkoutData.ORDER_CUSTOM_FIELDS
    });

    return {
        statusCode: 302,
        headers: { location: returnUrl },
        body: ''
    };
});
