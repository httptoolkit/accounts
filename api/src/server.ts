import * as http from 'http';
import express from 'express';
import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import log from 'loglevel';
import rateLimit from 'express-rate-limit';

import { getCorsResponseHeaders } from './cors.ts';
import { configureAppProxyTrust } from './trusted-xff-ip-setup.ts';

import './connectivity-check';
import { reportError } from './errors.ts';

import { initializeDbConnection, testDbConnection, closeDatabase } from './db/database.ts';
import { runMigrations } from './db/migrator.ts';
import { startTokenCleanup } from './db/token-cleanup.ts';
import { testEmailConnection } from './email/mailer.ts';

const app = express();

app.use((req, res, next) => {
    const startTime = Date.now();
    res.on('close', () => {
        const path = req.originalUrl.split('?')[0];
        if (path === '/api/health') return; // Polled every few seconds by k8s

        const status = res.writableFinished ? res.statusCode : 'aborted';
        log.info(`${req.method} ${path} ${status} ${Date.now() - startTime}ms`);
    });
    next();
});

app.use(express.text({ type: '*/*' }));
configureAppProxyTrust(app);

const apiRouter = express.Router();
app.use('/api', apiRouter);

// For historical reasons, most of the API is designed as serverless functions, but we now
// run everything as a simple single server. This converts between the two. Eventually
// we should just migrate each endpoint to normal (req, res) format, but not right now.
function lambdaWrapper(lambdaName: string) {
    const lambdaPromise = import(`./functions/${lambdaName}.ts`) as Promise<{
        handler: (event: APIGatewayProxyEvent, context: {}) => Promise<APIGatewayProxyResult>
    }>;

    return async (req: express.Request, res: express.Response) => {
        try {
            const { handler } = await lambdaPromise;

            const result = await handler(convertReqToLambdaEvent(req), {});

            res
            .status(result.statusCode ?? 200)
            .set(result.headers)
            .send(result.body);
        } catch (error: any) {
            res.status(500).send({ error: error.message });
        }
    }
}

const convertReqToLambdaEvent = (req: express.Request) => ({
    httpMethod: req.method,
    path: req.path,
    headers: req.headers as { [name: string]: string },
    queryStringParameters: req.query as { [name: string]: string },
    // ^ Bit of a simplication, but enough for our purposes
    body: req.body,
    requestContext: { identity: { sourceIp: req.ip } } as any
}) as APIGatewayProxyEvent;

apiRouter.options('*', (req, res) => {
    const event = convertReqToLambdaEvent(req);

    if (req.path === '/api/get-prices') {
        // Pricing data is CORS-accessible anywhere:
        const headers = getCorsResponseHeaders(event, { allowAnyOrigin: true });
        return res.status(204).set(headers).send();
    } else if ([
        '/get-app-data',
        '/get-billing-data',
        '/auth/send-code',
        '/auth/login',
        '/auth/refresh-token',
        '/contact-form',
        '/update-team',
        '/update-team-size',
        '/get-team-size-quote',
        '/cancel-subscription',
        '/log-abuse-report',
        '/request-student-account'
    ].includes(req.path)) {
        // Account APIs are limited to our own hosts:
        const headers = getCorsResponseHeaders(event);
        return res.status(204).set(headers).send();
    } else {
        // Anything else doesn't support CORS requests (it's either for navigation,
        // as a redirect endpoint, or it's server-side only like a webhook).
        res.status(403).send({
            error: 'Cross-origin requests not supported'
        });
    }
});

apiRouter.use((req, _res, next) => {
    log.debug(`Request from ${req.ip}: ${req.method} ${req.url} ${JSON.stringify(req.headers, null, 2)}`);
    next();
});

const RATE_LIMIT_PARAMS = {
    max: 10,
    windowMs: 60 * 60 * 1000, // 1h window
    handler: (req: express.Request, res: express.Response) => {
        res.status(429)
            .set(getCorsResponseHeaders(
                convertReqToLambdaEvent(req),
                { allowAnyOrigin: true }
            ))
            .send('Too many login attempts, please try again after 1 hour');
    },
    standardHeaders: true,
    legacyHeaders: false
};

apiRouter.get('/get-prices', lambdaWrapper('get-prices'));
apiRouter.get('/get-app-data', lambdaWrapper('get-app-data'));
apiRouter.get('/get-billing-data', lambdaWrapper('get-billing-data'));
apiRouter.get('/get-team-size-quote', lambdaWrapper('get-team-size-quote'));

apiRouter.post('/paddle-webhook', lambdaWrapper('paddle-webhook'));
apiRouter.post('/paypro-webhook', lambdaWrapper('paypro-webhook'));
apiRouter.post('/paddle-purchase-webhook', lambdaWrapper('paddle-purchase-webhook'));

apiRouter.get('/redirect-to-checkout', lambdaWrapper('redirect-to-checkout'));
// PayPro may send users here with either method, so we accept both:
apiRouter.get('/redirect-paypro-to-thank-you', lambdaWrapper('redirect-paypro-to-thank-you'));
apiRouter.post('/redirect-paypro-to-thank-you', lambdaWrapper('redirect-paypro-to-thank-you'));

const sendCodeRateLimiter = rateLimit(RATE_LIMIT_PARAMS);
apiRouter.post('/auth/send-code', sendCodeRateLimiter, lambdaWrapper('auth/send-code'));

const loginRateLimiter = rateLimit({ ...RATE_LIMIT_PARAMS, skipSuccessfulRequests: true }); // Just limiting failed codes
apiRouter.post('/auth/login', loginRateLimiter, lambdaWrapper('auth/login'));

const refreshTokenRateLimiter = rateLimit({ ...RATE_LIMIT_PARAMS });
apiRouter.post('/auth/refresh-token', refreshTokenRateLimiter, lambdaWrapper('auth/refresh-token'));

apiRouter.post('/contact-form', lambdaWrapper('contact-form'));

apiRouter.post('/update-team', lambdaWrapper('update-team'));
apiRouter.post('/update-team-size', lambdaWrapper('update-team-size'));
apiRouter.post('/cancel-subscription', lambdaWrapper('cancel-subscription'));

apiRouter.post('/request-student-account', lambdaWrapper('request-student-account'));
apiRouter.post('/log-abuse-report', (req, res) => {
    reportError(`Abuse report`, {
        extraMetadata: {
            from: req.ip?.replace(/\./g, '-'),
            body: req.body
        }
    });

    return res.status(204).send();
});
apiRouter.get('/health', async (req, res) => {
    let ip = req.ip?.replace('::ffff:', '') ?? '';

    if (
        ip !== '127.0.0.1' &&
        ip !== '::1' &&
        !ip?.startsWith('172.16.4.') &&
        !ip?.startsWith('100.64.')
    ) {
        res.status(404).send();
        log.warn(`Health check attempt from unrecognized IP: ${req.ip}`);
        return;
    }

    try {
        await testEmailConnection();
        await testDbConnection();
        res.status(200).send('OK');
    } catch (e: any) {
        reportError(e);
        res.status(500).send('UNHEALTHY');
    }
});

export async function startApiServer() {
    const db = await initializeDbConnection();
    await runMigrations(db);
    startTokenCleanup();

    const server = app.listen(process.env.PORT ?? 4000, () => {
        log.info(`Server (version ${process.env.VERSION}) listening on port ${(server.address() as any).port}`);
    });

    server.on('close', () => {
        closeDatabase(db);
    });

    return new Promise<http.Server>((resolve) =>
        server.on('listening', () => resolve(server))
    );
}

export function resetRateLimits(key: string) {
    [
        sendCodeRateLimiter,
        loginRateLimiter,
        refreshTokenRateLimiter
    ].forEach(limiter => {
        limiter.resetKey(key);
    });
}

// Start the server if run directly (this is how things work normally). When run
// in tests, this is imported and the server is started & stopped manually instead.
if ((import.meta as any).main) {
    const serverStartDelay = parseInt(process.env.SERVER_START_DELAY || '', 10);
    if (serverStartDelay) {
        // We add a delay in some environments, where it's useful to ensure the
        // server is totally 100% ready before we accept requests.
        setTimeout(startApiServer, serverStartDelay);
    } else {
        startApiServer();
    }
}