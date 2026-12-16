import log from 'loglevel';
import * as path from 'path';
import * as fs from 'fs';
import * as net from 'net';
import { once } from 'events';

import nodemailer from 'nodemailer';
import cssInline from '@css-inline/css-inline';
import Handlebars from 'handlebars';

import type Mail from 'nodemailer/lib/mailer/index.js';
import type { SMTPError } from 'nodemailer/lib/smtp-connection/index.js';

import { reportError } from '../errors.ts';

interface SmtpConfig {
    host: string;
    port: number;
    username: string;
    password: string;
    isSecure: boolean;
}

function readSmtpConfig(prefix: string): SmtpConfig | undefined {
    const {
        [`${prefix}_HOST`]: host,
        [`${prefix}_PORT`]: port,
        [`${prefix}_USERNAME`]: username,
        [`${prefix}_PASSWORD`]: password,
        [`${prefix}_IS_SECURE`]: isSecure // True by default
    } = process.env;

    if (!host && !port && !username && !password) return undefined;

    if (!host) throw new Error(`No ${prefix} host configured`);
    if (!port) throw new Error(`No ${prefix} port configured`);
    if (!username) throw new Error(`No ${prefix} user configured`);
    if (!password) throw new Error(`No ${prefix} password configured`);

    return { host, port: Number(port), username, password, isSecure: isSecure !== 'false' };
}

const primaryConfig = readSmtpConfig('SMTP') ?? (() => {
    throw new Error('No SMTP configuration provided');
})();
const fallbackConfig = readSmtpConfig('SMTP_FALLBACK');

const { CONTACT_FORM_DESTINATION } = process.env;
if (!CONTACT_FORM_DESTINATION) throw new Error('No contact form destination configured');

const TEMPLATES_DIR = import.meta.dirname || __dirname;

const buildContactFormEmail = Handlebars.compile(
    fs.readFileSync(path.join(TEMPLATES_DIR, 'contact-form.html'), 'utf8')
);

const buildLoginCodeEmail = Handlebars.compile(
    fs.readFileSync(path.join(TEMPLATES_DIR, 'login-code.html'), 'utf8')
);

const THEME = {
    light: {
        containerBackground:    "#e4e8ed",
        mainBackground:         "#fafafa",
        mainLowlightBackground: "#f2f2f2",
        mainLowlightColor:      "#53565e",
        mainColor:              "#1e2028",
        containerBorder:        "#9a9da8"
    },
    dark: {
        containerBackground:    "#1e2028",
        mainBackground:         "#32343B",
        mainLowlightBackground: "#25262e",
        mainLowlightColor:      "#9a9da8",
        mainColor:              "#ffffff",
        containerBorder:        "#000000"
    }
};


const transportOptions = (config: SmtpConfig) => ({
    host: config.host,
    port: config.port,
    secure: config.isSecure,
    auth: {
        user: config.username,
        pass: config.password
    },
    connectionTimeout: 5_000,
    greetingTimeout: 5_000,
    socketTimeout: 10_000
});

interface SmtpProvider {
    name: string;
    config: SmtpConfig;
    deadlineMs: number;
}

// Overall per-provider limits, so attempts via both providers complete within our CDN's
// 15s origin response timeout.
const primary: SmtpProvider = { name: 'primary', config: primaryConfig, deadlineMs: 5_000 };
const fallback: SmtpProvider | undefined = fallbackConfig
    ? { name: 'fallback', config: fallbackConfig, deadlineMs: 7_000 }
    : undefined;

// Each send gets its own socket, so it can be killed if it exceeds the deadline. Closing
// the connection before the message is fully sent means the server must discard it.
async function sendWithDeadline({ name, config, deadlineMs }: SmtpProvider, message: Mail.Options) {
    const startTime = Date.now();
    const socket = net.connect({ host: config.host, port: config.port });
    socket.on('error', () => {});

    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            const error = new Error(`SMTP send via ${config.host} exceeded ${deadlineMs}ms deadline`);
            socket.destroy(error);
            reject(error);
        }, deadlineMs);
    });

    const send = async () => {
        // Only hand nodemailer a connected socket - it would reconnect a destroyed one.
        await once(socket, 'connect');
        const transport = nodemailer.createTransport({ ...transportOptions(config), connection: socket });
        return await transport.sendMail(message);
    };

    try {
        const result = await Promise.race([send(), deadline]);
        log.info(`Sent email via ${name} SMTP in ${Date.now() - startTime}ms`);
        return result;
    } finally {
        clearTimeout(timer);
        socket.destroy();
    }
}

const errorMessage = (e: unknown) => e instanceof Error ? e.message : String(e);

// Every provider must pass once before we report healthy, so a deployment with any broken
// SMTP config never becomes ready. After that, one working provider is enough.
let allProvidersVerified = false;

async function checkEmailConnections() {
    const providers = fallback ? [primary, fallback] : [primary];
    const results = await Promise.allSettled(providers.map((provider) =>
        nodemailer.createTransport(transportOptions(provider.config)).verify()
    ));

    const failures = results.flatMap((result, i) => result.status === 'rejected'
        ? [`${providers[i].name} (${errorMessage(result.reason)})`]
        : []
    );

    if (!failures.length) {
        allProvidersVerified = true;
    } else if (!allProvidersVerified || failures.length === providers.length) {
        throw new Error(`Error verifying SMTP connections: ${failures.join(', ')}`);
    } else {
        log.warn(`SMTP connection check failed for ${failures.join(', ')}`);
    }
}

// Health checks run every few seconds with a short timeout, so we check connections in the
// background at most once per interval, and report the latest completed result.
const CONNECTION_CHECK_INTERVAL = 60_000;
let latestCheckStartedAt = 0;
let latestCheck: Promise<Error | null> | undefined;
let latestCheckResult: Error | null | undefined; // Undefined until the first check completes

export async function testEmailConnection() {
    if (!latestCheck || Date.now() - latestCheckStartedAt > CONNECTION_CHECK_INTERVAL) {
        latestCheckStartedAt = Date.now();
        latestCheck = checkEmailConnections().then(
            () => null,
            (e) => e instanceof Error ? e : new Error(String(e))
        );
        latestCheck.then((result) => { latestCheckResult = result; });
    }

    const result = latestCheckResult === undefined
        ? await latestCheck
        : latestCheckResult;
    if (result) throw result;
}

// Errors where the message itself is unsendable, so another provider would fail identically:
function isPermanentMessageError(e: unknown) {
    if (!(e instanceof Error)) return false;
    const error: Partial<SMTPError> = e;
    if (error.code !== 'EENVELOPE') return false;
    return error.command === 'API' || (
        error.command === 'RCPT TO' &&
        !!error.responseCode &&
        error.responseCode >= 500
    );
}

// After a primary failure, we send via the fallback first for a while. This avoids
// stalling every request on a degraded primary, and the duplicate emails that can result
// when a primary has received a message but times out before confirming it.
const PRIMARY_BYPASS_DURATION = 60 * 60 * 1000;
let primaryBypassedUntil = 0;

function onPrimaryFailure(e: unknown) {
    const alreadyBypassed = Date.now() < primaryBypassedUntil;
    primaryBypassedUntil = Date.now() + PRIMARY_BYPASS_DURATION;

    if (alreadyBypassed) {
        log.warn(`Primary SMTP send failed again: ${errorMessage(e)}`);
    } else {
        reportError(`Primary SMTP send failed, using fallback for the next 60 minutes:${errorMessage(e)}`, {
            cause: e instanceof Error ? e : undefined
        });
    }
}

async function sendMail(message: Mail.Options) {
    if (!fallback) return await sendWithDeadline(primary, message);

    if (primaryBypassedUntil && Date.now() >= primaryBypassedUntil) {
        log.info('Primary SMTP bypass expired, sending via primary first again');
        primaryBypassedUntil = 0;
    }

    const [first, second] = Date.now() < primaryBypassedUntil
        ? [fallback, primary]
        : [primary, fallback];

    try {
        return await sendWithDeadline(first, message);
    } catch (e) {
        if (isPermanentMessageError(e)) throw e;

        if (first === primary) {
            onPrimaryFailure(e);
        } else {
            reportError(`Fallback SMTP send failed, retrying via primary: ${errorMessage(e)}`, {
                cause: e instanceof Error ? e : undefined
            });
        }
    }

    const result = await sendWithDeadline(second, message);
    if (second === primary) {
        log.info('Primary SMTP send succeeded during bypass, sending via primary first again');
        primaryBypassedUntil = 0;
    }
    return result;
}

export function sendContactFormEmail(name: string, email: string, message: string) {
    const html = buildContactFormEmail({
        summary: message,
        name,
        email,
        message
    });

    return sendMail({
        from: 'Contact form <contact-form@httptoolkit.com>',
        to: CONTACT_FORM_DESTINATION,
        replyTo: email,
        subject: 'HTTP Toolkit contact form message',
        html: cssInline.inline(html, { keepStyleTags: true })
    });
}

export function sendLoginCodeEmail(email: string, code: string) {
    const html = buildLoginCodeEmail({
        theme: THEME,
        code
    });

    return sendMail({
        from: 'HTTP Toolkit <login@httptoolkit.com>',
        to: email,
        subject: 'Welcome to HTTP Toolkit',
        text: `Your HTTP Toolkit login code is: ${code}`,
        html: cssInline.inline(html, { keepStyleTags: true })
    });
}