// Unread counts: direct messages and communities, until read, on every device.
// Bob acts from the test process, through the data layer; alice uses the browser.
const { test, expect } = require('@playwright/test');
const { RELAY, pubkeyOf } = require('./relay');

const BASE = 'http://localhost:8020';
const N = String(Date.now() % 1000000);
const PASSWORD = 'password123';

const problems = [];
test.beforeEach(() => { problems.length = 0; });

async function newPage(browser, who) {
    const context = await browser.newContext({ baseURL: BASE, viewport: { width: 1400, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', (e) => problems.push(`[${who}] page error: ${e.message}`));
    page.on('console', (m) => {
        if (m.type() === 'error' || m.type() === 'warning') problems.push(`[${who}] console.${m.type()}: ${m.text()}`);
    });
    page.on('dialog', async (d) => { problems.push(`[${who}] alert: ${d.message()}`); await d.accept(); });
    return page;
}

// Fills in the registration form (which logs in) or the login form.
async function enter(page, path, name) {
    await page.goto(path);
    const values = path === '/register' ? [name, PASSWORD, PASSWORD] : [name, PASSWORD];
    const inputs = page.locator('input.MuiInputBase-input');
    await expect(inputs).toHaveCount(values.length);
    for (const [i, v] of values.entries()) await inputs.nth(i).fill(v);
    await page.getByRole('button', { name: 'Submit' }).click();
    await expect(page).toHaveURL(BASE + '/home', { timeout: 30000 });
}

// The unread count beside a link or button; null: none is shown.
async function expectUnread(element, count) {
    await expect(element).toBeVisible();
    if (count === null) await expect(element.locator('.unread')).toHaveCount(0);
    else await expect(element.locator('.unread')).toHaveText(String(count));
}

test('unread direct messages are counted until read, on every device', async ({ browser }) => {
    const [ALICE, BOB] = [`ualice${N}`, `ubob${N}`];
    const alice = await newPage(browser, 'alice');
    await enter(alice, '/register', ALICE);
    const { register } = await import('wejure-nostr/account.js');
    const { sendDM } = await import('wejure-nostr/social.js');
    const bob = await register([RELAY], BOB, PASSWORD);
    try {
        const pk = await pubkeyOf(ALICE);
        const link = (page) => page.getByRole('link', { name: 'Message' });
        await expectUnread(link(alice), null);
        await sendDM(bob, pk, 'one');
        await sendDM(bob, pk, 'two');
        await expectUnread(link(alice), 2);                       // live, on the feed page

        const phone = await newPage(browser, 'alice on her phone');
        await enter(phone, '/login', ALICE);
        await expectUnread(link(phone), 2);

        await link(alice).click();
        const contact = alice.locator('ul').getByRole('button', { name: BOB });
        await expectUnread(contact, 2);
        await contact.click();
        await expect(alice.getByText('two', { exact: true })).toBeVisible();
        await expectUnread(contact, null);
        await expectUnread(link(phone), null);                    // read on the other device
        await sendDM(bob, pk, 'three');                           // into the open conversation
        await expect(alice.getByText('three', { exact: true })).toBeVisible();
        await expectUnread(contact, null);
        await alice.reload();
        await expectUnread(contact, null);
    } finally {
        bob.pool.destroy();
    }
    expect(problems).toEqual([]);
});

test('unread community messages are counted per channel and topic until read', async ({ browser }) => {
    const [CAROL, DAVE] = [`ucarol${N}`, `udave${N}`];
    const carol = await newPage(browser, 'carol');
    await enter(carol, '/register', CAROL);
    const { register } = await import('wejure-nostr/account.js');
    const C = await import('wejure-nostr/communities.js');
    const dave = await register([RELAY], DAVE, PASSWORD);
    try {
        const club = await C.createCommunity(dave, { name: 'Counting Club' });
        const general = C.channelByName(club, 'general');
        const trips = await C.createChannel(club, { name: 'trips' });
        await C.addMember(club, await pubkeyOf(CAROL));
        await C.sendMessage(club, general, 'old', 'from before carol joined');

        await carol.getByRole('link', { name: 'Communities' }).click();
        await carol.getByRole('button', { name: 'Accept' }).click();
        const community = carol.getByRole('link', { name: 'Counting Club' });
        await expect(community).toBeVisible();
        const row = carol.locator('.MuiBox-root', { has: community }).last();
        await expectUnread(row, null);
        for (const [channel, topic, text] of [[general, 'hike', 'h1'], [general, 'hike', 'h2'], [general, 'gear', 'g1'], [trips, 'alps', 'a1']]) {
            await C.sendMessage(club, channel, topic, text);
        }
        await expectUnread(row, 4);                               // live

        await community.click();
        const button = (page, name) => page.getByRole('button', { name });
        await expectUnread(button(carol, '# general'), 3);
        await expectUnread(button(carol, '# trips'), 1);
        await expectUnread(button(carol, /^hike/), 2);
        await expectUnread(button(carol, /^gear/), 1);
        await expectUnread(button(carol, /^old/), null);
        await expect(carol.getByText('h2', { exact: true })).toBeVisible();   // among all topics, which marks nothing

        await button(carol, /^hike/).click();
        await expectUnread(button(carol, /^hike/), null);
        await expectUnread(button(carol, '# general'), 1);
        await C.sendMessage(club, general, 'hike', 'h3');         // into the open topic
        await expect(carol.getByText('h3', { exact: true })).toBeVisible();
        await expectUnread(button(carol, '# general'), 1);

        await button(carol, 'Mark all as read').click();
        await expectUnread(button(carol, '# general'), null);
        await expect(button(carol, 'Mark all as read')).toHaveCount(0);
        await C.sendMessage(club, general, 'gear', 'g2');
        await expectUnread(button(carol, /^gear/), 1);

        // a message that arrives while the tab is in the background is unread until she is back
        const show = (state) => carol.evaluate((v) => {
            Object.defineProperty(document, 'visibilityState', { value: v, configurable: true });
            document.dispatchEvent(new Event('visibilitychange'));
        }, state);
        await show('hidden');
        await C.sendMessage(club, general, 'hike', 'h4');
        await expect(carol.getByText('h4', { exact: true })).toBeVisible();
        await expectUnread(button(carol, /^hike/), 1);
        await show('visible');
        await expectUnread(button(carol, /^hike/), null);

        // so is one that arrives below what she is looking at, until she scrolls down
        for (let i = 0; i < 30; i++) await C.sendMessage(club, general, 'hike', `line ${i}`);
        await expect(carol.getByText('line 29', { exact: true })).toBeVisible();
        await expectUnread(button(carol, /^hike/), null);
        await carol.locator('.message-list').hover();
        await carol.mouse.wheel(0, -600);
        await expect(carol.getByText('line 29', { exact: true })).not.toBeInViewport();
        await C.sendMessage(club, general, 'hike', 'below');
        await expectUnread(button(carol, /^hike/), 1);
        await carol.mouse.wheel(0, 100000);
        await expectUnread(button(carol, /^hike/), null);

        const phone = await newPage(browser, 'carol on her phone');
        await enter(phone, '/login', CAROL);
        await phone.getByRole('link', { name: 'Communities' }).click();
        await phone.getByRole('link', { name: 'Counting Club' }).click();
        await expectUnread(button(phone, '# trips'), 1);
        await expectUnread(button(phone, '# general'), 1);
        await expectUnread(button(phone, /^gear/), 1);
        await expectUnread(button(phone, /^hike/), null);
        await phone.screenshot({ path: test.info().outputPath('unread.png') });
    } finally {
        dave.pool.destroy();
    }
    expect(problems).toEqual([]);
});
