// Reliability specs: the configured relays are the ones used, posts confirmed
// by the relay, deletions that reach other users, and a chat page that stops
// listening when left. Console errors and warnings fail them, as elsewhere.
const { test, expect } = require('@playwright/test');
const relay = require('./relay');

const BASE = 'http://localhost:8020';
const N = String(Date.now() % 1000000);
const PASSWORD = 'password123';

const RED = {
    name: 'red.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGO4Y2NDU8QwasGoBaMWjFowasGoBaMWjFowasGoBaMWDBULAG93UEwao5ERAAAAAElFTkSuQmCC', 'base64'),
};

// Console errors and warnings, page errors and alerts fail a test (checked at its end).
const problems = [];
test.beforeEach(() => { problems.length = 0; });

function watch(page, who) {
    page.on('pageerror', (e) => problems.push(`[${who}] page error: ${e.message}`));
    page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${who}] console.${m.type()}: ${m.text()}`);
    });
    page.on('dialog', async (d) => { problems.push(`[${who}] alert: ${d.message()}`); await d.accept(); });
    return page;
}

async function newPage(browser, who) {
    const context = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
    return watch(await context.newPage(), who);
}

async function register(page, name) {
    await page.goto('/register');
    const inputs = page.locator('input.MuiInputBase-input');
    await expect(inputs).toHaveCount(3);
    await inputs.nth(0).fill(name);
    await inputs.nth(1).fill(PASSWORD);
    await inputs.nth(2).fill(PASSWORD);
    await page.setInputFiles('#upload-image', RED);
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page).toHaveURL(BASE + '/home', { timeout: 30000 });            // registering logs in
    await expect(page.getByPlaceholder("What's on your mind?")).toBeVisible();
}

async function login(page, name) {
    const inputs = page.locator('input.MuiInputBase-input');
    await expect(inputs).toHaveCount(2);
    await inputs.nth(0).fill(name);
    await inputs.nth(1).fill(PASSWORD);
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page).toHaveURL(BASE + '/home', { timeout: 30000 });
    await expect(page.getByPlaceholder("What's on your mind?")).toBeVisible();   // login reloads the page
}

async function follow(page, name) {
    await page.goto('/user/' + name);
    await page.getByRole('button', { name: 'Follow' }).click();
    await expect(page.getByRole('button', { name: 'Unfollow' })).toBeVisible();
}

// Opens the chat with name from their profile page (the page's own Message
// button; the nav bar has a Message link too).
async function openChat(page, name) {
    await page.goto('/user/' + name);
    await expect(page.getByRole('button', { name: 'Unfollow' })).toBeVisible();
    await page.getByRole('link', { name: 'Message' }).last().click();
    await expect(page.locator('h6', { hasText: name })).toBeVisible();
}

async function send(page, text) {
    const input = page.getByPlaceholder('Type your message...');
    await input.fill(text);
    await input.press('Enter');
    await expect(page.getByText(text)).toBeVisible();
}

// Client-side navigation to the feed (the logo), which unmounts the current
// page without reloading the app.
async function goHome(page) {
    await page.locator('header a').first().click();
    await expect(page).toHaveURL(BASE + '/home');
}

test('the app uses the relays and media servers listed in config.js', async ({ browser }) => {
    const context = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
    // The same server under another name: if the app used the page's own
    // origin instead of the configuration, it would connect to localhost.
    await context.route('**/config.js', (route) => route.fulfill({
        contentType: 'text/javascript',
        body: 'window.WEJURE_CONFIG = { relays: ["ws://127.0.0.1:8020"], mediaServers: ["http://127.0.0.1:8020"] };',
    }));
    const page = watch(await context.newPage(), 'configured');
    const sockets = [];
    page.on('websocket', (ws) => sockets.push(ws.url()));
    const uploads = [];
    page.on('request', (r) => { if (r.method() === 'PUT') uploads.push(r.url()); });
    await register(page, 'configured' + N);
    expect(sockets.length).toBeGreaterThan(0);
    expect(sockets.every((url) => url.startsWith('ws://127.0.0.1:8020'))).toBe(true);
    expect(uploads.length).toBeGreaterThan(0);                                // the profile picture
    expect(uploads.every((url) => url.startsWith('http://127.0.0.1:8020/'))).toBe(true);
    await context.close();
    expect(problems).toEqual([]);
});

test('a post the relay does not confirm stays in the composer', async ({ browser }) => {
    const writer = 'writer' + N;
    const context = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
    // The relay is the page's only relay, and the test can cut it off: while
    // offline, nothing the page sends reaches it.
    let online = true;
    await context.routeWebSocket(/localhost:8020/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((message) => { if (online) server.send(message); });
        server.onMessage((message) => ws.send(message));
    });
    const page = watch(await context.newPage(), 'writer');
    await register(page, writer);
    const composer = page.getByPlaceholder("What's on your mind?");
    const card = (text) => page.locator('.MuiPaper-root', { hasText: text });   // getByText also sees the composer

    await composer.fill('confirmed post');
    await page.getByRole('button', { name: 'Post' }).click();
    await expect(composer).toHaveValue('');
    await expect(card('confirmed post')).toBeVisible();
    await expect(page.getByText('Sending…')).toHaveCount(0);

    online = false;
    await composer.fill('retried post');
    await page.getByRole('button', { name: 'Post' }).click();
    await expect(page.getByText('Sending…')).toBeVisible();
    await expect(page.getByText(/^The post was not saved:/)).toBeVisible({ timeout: 20000 });
    await expect(composer).toHaveValue('retried post');
    await expect(page.getByText('Sending…')).toHaveCount(0);
    await expect(card('retried post')).toHaveCount(0);                       // the unconfirmed post was withdrawn

    online = true;
    await page.getByRole('button', { name: 'Post' }).click();
    await expect(composer).toHaveValue('');
    await expect(card('retried post')).toBeVisible();
    await expect(page.getByText(/was not saved/)).toHaveCount(0);
    expect(await relay.postTexts(writer)).toEqual(['confirmed post', 'retried post']);
    await context.close();
    expect(problems).toEqual([]);
});

test("a deleted post disappears from followers' feeds without a reload", async ({ browser }) => {
    const author = 'author' + N;
    const reader = 'reader' + N;
    const authorPage = await newPage(browser, 'author');
    const readerPage = await newPage(browser, 'reader');
    await register(authorPage, author);
    await register(readerPage, reader);

    const composer = authorPage.getByPlaceholder("What's on your mind?");
    for (const text of ['short-lived post', 'lasting post']) {
        await composer.fill(text);
        await authorPage.getByRole('button', { name: 'Post' }).click();
        await expect(composer).toHaveValue('');
    }

    await follow(readerPage, author);
    await goHome(readerPage);
    await expect(readerPage.getByText('short-lived post')).toBeVisible();
    await expect(readerPage.getByText('lasting post')).toBeVisible();

    await authorPage.locator('.MuiPaper-root', { hasText: 'short-lived post' })
        .getByRole('button', { name: 'Delete' }).click();
    await expect(readerPage.getByText('short-lived post')).toHaveCount(0);
    await expect(readerPage.getByText('lasting post')).toBeVisible();
    await authorPage.context().close();
    await readerPage.context().close();
    expect(problems).toEqual([]);
});

test('blocking someone takes their posts out of a feed open in another tab, without a reload', async ({ browser }) => {
    const author = 'blocked' + N;
    const friend = 'friend' + N;
    const reader = 'blocker' + N;
    const [authorPage, friendPage, feed] = await Promise.all([author, friend, reader].map((who) => newPage(browser, who)));
    for (const [page, name] of [[authorPage, author], [friendPage, friend], [feed, reader]]) {
        await register(page, name);
    }
    const say = async (page, text) => {
        const composer = page.getByPlaceholder("What's on your mind?");
        await composer.fill(text);
        await page.getByRole('button', { name: 'Post' }).click();
        await expect(composer).toHaveValue('');
    };
    await say(authorPage, 'a post before the block');
    await follow(feed, author);
    await follow(feed, friend);
    await goHome(feed);
    await expect(feed.getByText('a post before the block')).toBeVisible();

    // the reader blocks the author from the chat, in a second tab
    const chat = watch(await feed.context().newPage(), 'reader, second tab');
    await chat.goto('/login');
    await login(chat, reader);
    await openChat(chat, author);
    await chat.getByRole('button', { name: 'Block User' }).click();
    await expect(feed.getByText('a post before the block')).toHaveCount(0);

    await say(authorPage, 'a post after the block');
    await say(friendPage, 'a post by a friend');
    await expect(feed.getByText('a post by a friend')).toBeVisible();
    await expect(feed.getByText('a post after the block')).toHaveCount(0);
    await Promise.all([authorPage, friendPage, feed].map((page) => page.context().close()));
    // the chat page confirms a block with an alert (for now)
    expect(problems.filter((p) => p !== `[reader, second tab] alert: You have blocked ${author}`)).toEqual([]);
});

test('leaving the chat page stops its subscription to incoming messages', async ({ browser }) => {
    const talker = 'talker' + N;
    const listener = 'listener' + N;
    const talkerPage = await newPage(browser, 'talker');
    const listenerContext = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
    // Counts the gift-wrapped messages (kind 1059) the relay pushes to the
    // listener's page, and records what the page asks for: the kinds of each request.
    let wrapsPushed = 0;
    const requests = [];
    await listenerContext.routeWebSocket(/localhost:8020/, (ws) => {
        const server = ws.connectToServer();
        ws.onMessage((message) => {
            if (String(message).startsWith('["REQ"')) requests.push(...JSON.parse(message).slice(2).map((f) => f.kinds?.join() ?? 'none'));
            server.send(message);
        });
        server.onMessage((message) => {
            try {
                const [type, , event] = JSON.parse(message);
                if (type === 'EVENT' && event?.kind === 1059) wrapsPushed++;
            } catch { /* not JSON */ }
            ws.send(message);
        });
    });
    const listenerPage = watch(await listenerContext.newPage(), 'listener');
    await register(talkerPage, talker);
    await register(listenerPage, listener);
    await follow(talkerPage, listener);
    await follow(listenerPage, talker);

    await openChat(talkerPage, listener);
    await openChat(listenerPage, talker);
    await send(talkerPage, 'one');
    await expect(listenerPage.getByText('one', { exact: true })).toBeVisible();

    await goHome(listenerPage);
    // Still the same page: a reload would end every subscription trivially.
    await listenerPage.waitForTimeout(3000);   // what was read is saved after 2 s
    const [wrapsBefore, requestsBefore] = [wrapsPushed, requests.length];
    await send(talkerPage, 'two');
    await listenerPage.waitForTimeout(2000);
    // The message reaches the session's copy of its gift wraps (sync.js),
    // which stays subscribed while the page lives, once; but the chat page no
    // longer listens to it, so nothing reloads the conversation or contacts:
    // only the navigation bar counts what is unread, which asks for the
    // blocklist and for nothing (whether the relay has sent everything).
    expect(wrapsPushed - wrapsBefore).toBe(1);
    expect(requests.slice(requestsBefore).sort()).toEqual(['10000', 'none']);
    await expect(listenerPage.getByRole('link', { name: 'Message' }).locator('.unread')).toHaveText('1');

    // Reopening the conversation reads it in full, each message once.
    await listenerPage.getByRole('link', { name: 'Message' }).click();
    await listenerPage.locator('ul').getByText(talker, { exact: true }).click();
    await expect(listenerPage.getByText('two', { exact: true })).toBeVisible();
    await expect(listenerPage.getByText('one', { exact: true })).toHaveCount(1);
    await expect(listenerPage.getByText('two', { exact: true })).toHaveCount(1);
    await talkerPage.context().close();
    await listenerContext.close();
    expect(problems).toEqual([]);
});
