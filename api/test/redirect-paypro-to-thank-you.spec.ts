import * as net from 'net';
import { DestroyableServer } from 'destroyable-server';
import { expect } from 'chai';

import { startAPI } from './test-setup/setup.ts';

const postThankYou = (server: net.Server, returnUrl?: string) => fetch(
    `http://localhost:${(server.address() as net.AddressInfo).port}/api/redirect-paypro-to-thank-you`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            ORDER_CUSTOM_FIELDS: returnUrl !== undefined
                ? `x-source=app.httptoolkit.tech,x-passthrough={"id":"abc","country":"BRA"},x-return-url=${returnUrl}`
                : 'x-source=app.httptoolkit.tech,x-passthrough={"id":"abc","country":"BRA"}'
        }).toString(),
        redirect: 'manual'
    }
);

describe('/redirect-paypro-to-thank-you', () => {

    let apiServer: DestroyableServer;

    beforeEach(async () => {
        apiServer = await startAPI();
    });

    afterEach(async () => {
        await apiServer.destroy();
    });

    it("redirects to allowed return URLs", async () => {
        const response = await postThankYou(apiServer, 'https://httptoolkit.com/app-purchase-thank-you/');

        expect(response.status).to.equal(302);
        expect(response.headers.get('location')).to.equal('https://httptoolkit.com/app-purchase-thank-you/');
    });

    it("redirects to the default page if no return URL is provided", async () => {
        const response = await postThankYou(apiServer);

        expect(response.status).to.equal(302);
        expect(response.headers.get('location')).to.equal('https://httptoolkit.com/web-purchase-thank-you/');
    });

    it("redirects to the default page for disallowed return URLs", async () => {
        for (let returnUrl of [
            'https://evil.example/web-purchase-thank-you/',
            'https://httptoolkitXcom/app-purchase-thank-you/',
            'https://httptoolkit.com.evil.example/app-purchase-thank-you/'
        ]) {
            const response = await postThankYou(apiServer, returnUrl);

            expect(response.status).to.equal(302);
            expect(response.headers.get('location')).to.equal(
                'https://httptoolkit.com/web-purchase-thank-you/',
                `Unexpected result for ${returnUrl}`
            );
        }
    });
});
