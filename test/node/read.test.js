// What the user has read: how marks merge, devices that agree on them, and the
// unread counts the screens show.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { crashAll, startAll, wejureServer } from './harness.js';
import { KIND, publish, query, sign } from 'wejure-nostr/core.js';
import { login, register } from 'wejure-nostr/account.js';
import { cacheOf } from 'wejure-nostr/cache.js';
import { sendDM } from 'wejure-nostr/social.js';
import { flushRead, markRead, marksText, mergeMarks, parseMarks, unreadOf, watchRead } from 'wejure-nostr/read.js';
import * as C from 'wejure-nostr/communities.js';
import * as app from 'wejure-nostr/app.js';

const r1 = wejureServer(7211);
const r2 = wejureServer(7212);
const relays = [r1.url, r2.url];

// What the browser provides for app.js: the tab's storage, the site's servers.
const storage = new Map();
globalThis.sessionStorage = {
    getItem: (k) => storage.get(k) ?? null,
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
};
globalThis.WEJURE_CONFIG = { relays, mediaServers: [r1.http] };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(check, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        if (await check()) return;
        await sleep(50);
    }
    throw new Error('timed out');
}

const key = (n) => n.toString(16).padStart(16, '0');
const group = (all, at) => ({ all, at: new Map(at) });
const stored = (s) => query(s.pool, relays, { kinds: [KIND.APP_DATA], authors: [s.pk], '#d': ['wejure/read'] });

describe('marks', () => {
    test('merging takes the later mark of each, in any order', () => {
        const a = new Map([[key(1), group(5, [[key(1), 10], [key(2), 20]])]]);
        const b = new Map([[key(1), group(12, [[key(2), 15], [key(3), 30]])], [key(2), group(0, [[key(1), 1]])]]);
        const merged = mergeMarks(a, b);
        assert.deepEqual(merged.get(key(1)), group(12, [[key(2), 20], [key(3), 30]]), 'a mark the group\'s covers goes');
        assert.equal(marksText(merged), marksText(mergeMarks(b, a)));
        assert.equal(marksText(merged), marksText(mergeMarks(merged, a)));
        assert.equal(marksText(parseMarks(marksText(merged))), marksText(merged));
    });

    test('past the limit the oldest marks go, but nothing read becomes unread', () => {
        const many = new Map([[key(1), group(0, Array.from({ length: 1005 }, (_, i) => [key(i), i + 1]))]]);
        const { all, at } = mergeMarks(many, new Map()).get(key(1));
        assert.equal(at.size, 1000);
        assert.equal(all, 5);
    });

    test('malformed marks are dropped', () => {
        assert.equal(parseMarks('not json').size, 0);
        assert.equal(parseMarks('null').size, 0);
        const marks = parseMarks(JSON.stringify({ bad: { all: 1 }, [key(1)]: null, [key(2)]: { all: 'x', at: { [key(1)]: 'y', [key(2)]: 7, z: 1 } } }));
        assert.deepEqual([...marks], [[key(2), group(0, [[key(2), 7]])]]);
    });
});

describe('devices and counts', () => {
    let laptop, phone, bob;
    const now = Date.now();
    const messages = [{ item: 'a', ms: now - 3000 }, { item: 'a', ms: now - 2000 }, { item: 'b', ms: now - 1000 }];
    const counts = async (s, g) => Object.fromEntries(await unreadOf(s, g, messages));

    before(async () => {
        await startAll([r1, r2]);
        laptop = await register(relays, 'alice', 'alice-pw');
        phone = await login(relays, 'alice', 'alice-pw');
        bob = await register(relays, 'bob', 'bob-pw');
    });
    after(async () => {
        app.logout();
        [laptop, phone, bob].forEach((s) => s.pool.destroy());
        await crashAll([r1, r2]);
    });

    test('what one device marks as read is read on the other, live, and relays cannot see what it is', async () => {
        assert.deepEqual(await counts(phone, 'g1'), { a: 2, b: 1 });
        await markRead(laptop, 'g1', 'a', [now - 3000]);
        assert.deepEqual(await counts(laptop, 'g1'), { a: 1, b: 1 });
        await eventually(async () => (await counts(phone, 'g1')).a === 1);
        await markRead(laptop, 'g1', 'a', [now - 9000]);
        assert.deepEqual(await counts(laptop, 'g1'), { a: 1, b: 1 }, 'marks never move back');
        await markRead(phone, 'g1', null, [now - 1000]);
        assert.deepEqual(await counts(phone, 'g1'), {});
        await eventually(async () => !Object.keys(await counts(laptop, 'g1')).length);
        assert.ok((await stored(laptop)).every((e) => !e.content.includes(String(now).slice(0, 6)) && e.tags.length === 1));
    });

    test('two devices that write at the same moment both keep their marks', async () => {
        await Promise.all([markRead(laptop, 'g2', 'a', [now - 2000]), markRead(phone, 'g2', 'b', [now - 1000])]);
        flushRead(laptop);   // neither has seen the other's version
        flushRead(phone);
        for (const s of [laptop, phone]) await eventually(async () => !Object.keys(await counts(s, 'g2')).length);
        const fresh = await login(relays, 'alice', 'alice-pw');
        await eventually(async () => !Object.keys(await counts(fresh, 'g2')).length);
        fresh.pool.destroy();
        await sleep(2500);
        const versions = (await stored(laptop)).map((e) => e.id);
        await sleep(3000);
        assert.deepEqual((await stored(laptop)).map((e) => e.id), versions, 'they agree and stop writing');
    });

    test('a session that ends while a write is on its way, or before it has loaded, loses nothing', async () => {
        const { getConversationKey, v2 } = await import('nostr-tools/nip44');
        const secret = getConversationKey(bob.sk, bob.pk);
        const saved = async () => v2.decrypt((await stored(bob))[0].content, secret);
        for (let i = 0; i < 6; i++) {
            await markRead(bob, 'busy', `a${i}`, [now]);
            const first = flushRead(bob);
            await markRead(bob, 'busy', `b${i}`, [now]);
            await Promise.all([first, flushRead(bob)]);
            const marks = [...parseMarks(await saved()).values()][0];
            assert.equal(marks.at.size, 2 * (i + 1), 'the later version replaced the earlier one');
        }
        // a device whose cache is behind the relays, logged out while it loads
        const old = await login(relays, 'bob', 'bob-pw');
        await cacheOf(old).setMany([['wejure/read', marksText(new Map([[key(9), group(now, [])]]))]]);
        const before = await saved();
        let flushed;
        watchRead(old, () => { flushed ??= [flushRead(old)]; });   // called as soon as the cache is read
        await eventually(() => flushed);
        assert.deepEqual(flushed, [null]);
        assert.equal(await saved(), before);
        old.pool.destroy();
    });

    test('messages dated ahead of now neither count nor mark later ones as read; those before since are read', async () => {
        const future = [{ item: 'a', ms: now - 1000 }, { item: 'a', ms: now + 3600000 }, { item: 'a', ms: Infinity }];
        assert.equal((await unreadOf(laptop, 'g3', future)).get('a'), 1);
        await markRead(laptop, 'g3', 'a', future.map((m) => m.ms));
        assert.equal((await unreadOf(laptop, 'g3', future)).size, 0);
        assert.equal((await unreadOf(laptop, 'g3', [{ item: 'a', ms: now }])).get('a'), 1, 'the next message is unread');
        assert.equal((await unreadOf(laptop, 'g4', messages, now - 1500)).get('a'), undefined);
        assert.equal((await unreadOf(laptop, 'g4', messages, now - 1500)).get('b'), 1);
    });

    test('marks at the limit still fit in an event that relays take', async () => {
        const full = new Map(Array.from({ length: 300 }, (_, g) =>
            [key(g), group(now, Array.from({ length: g < 100 ? 10 : 0 }, (_, i) => [key(i), now + 1 + i]))]));
        assert.equal(marksText(mergeMarks(full, new Map())), marksText(full), 'within the limits');
        const { getConversationKey, v2 } = await import('nostr-tools/nip44');
        const content = v2.encrypt(marksText(full), getConversationKey(bob.sk, bob.pk));
        const { stored: on } = await publish(bob.pool, relays, sign(bob, { kind: KIND.APP_DATA, tags: [['d', 'wejure/read']], content }));
        assert.equal(on.length, 2);
        await markRead(bob, 'g', 'a', [now + 5000]);   // merges it; the newest mark, so not the one that goes
        assert.equal((await unreadOf(bob, 'g', [{ item: 'a', ms: now }])).size, 0);
        await eventually(async () => (await stored(bob))[0].content !== content);   // and the merged one is stored
    });

    test('direct messages: the partner\'s unread ones are counted until read, also after logging out at once', async () => {
        assert.equal(await app.login('alice', 'alice-pw'), null);
        await sendDM(bob, laptop.pk, 'one');
        await sendDM(bob, laptop.pk, 'two');
        await sendDM(laptop, bob.pk, 'my own do not count');
        const unread = async () => (await app.contacts()).find((c) => c.pk === bob.pk)?.unread;
        await eventually(async () => (await unread()) === 2);
        assert.equal(await app.unreadMessages(), 2);
        let changes = 0;
        const stop = app.watchRead(() => { changes++; });
        const theirs = (await app.conversation(bob.pk)).filter((m) => !m.own).map((m) => m.time);
        await app.markChatRead(bob.pk, theirs);
        assert.equal(await unread(), 0);
        await eventually(() => changes === 1);
        stop();
        // the relays confirm it before the connection closes, every time
        for (let i = 0; i < 6; i++) {
            app.logout();
            assert.equal(app.loggedIn(), false);
            assert.equal(await app.login('alice', 'alice-pw'), null);
            assert.equal(await app.unreadMessages(), 0, `after logout ${i}`);
            await sendDM(bob, laptop.pk, `more ${i}`);
            const all = (await app.conversation(bob.pk)).filter((m) => !m.own).map((m) => m.time);
            await app.markChatRead(bob.pk, all);
        }
        await app.block(bob.pk);
        await sendDM(bob, laptop.pk, 'three');
        assert.equal(await app.unreadMessages(), 0, 'blocked people do not count');
    });

    test('communities: unread per channel and topic, from joining on, until read', async () => {
        const club = await C.createCommunity(bob, { name: 'Club' });
        const general = C.channelByName(club, 'general');
        const trips = await C.createChannel(club, { name: 'trips' });
        await C.addMember(club, laptop.pk);
        await C.sendMessage(club, general, 'old', 'before alice accepted');
        await sleep(20);
        const { ref } = (await app.myCommunities()).invitations[0];
        assert.equal(await app.acceptInvitation(ref), null);
        assert.deepEqual(await app.unread(ref), { total: 0, channels: { [general]: 0, [trips]: 0 } });

        await C.sendMessage(club, general, 'hike', 'one');
        await C.sendMessage(club, general, 'hike', 'two');
        await C.sendMessage(club, general, 'gear', 'three');
        await C.sendMessage(club, trips, 'alps', 'four');
        assert.equal(await app.sendCommunityMessage(ref, general, 'hike', 'my own'), null);
        assert.deepEqual(await app.unread(ref), { total: 4, channels: { [general]: 3, [trips]: 1 } });

        const shown = await app.messages(ref, general, 'hike');
        await app.markTopicRead(ref, general, 'hike', shown.filter((m) => !m.mine).map((m) => m.time));
        const topics = Object.fromEntries((await app.topics(ref, general)).map((t) => [t.topic, t.unread]));
        assert.deepEqual(topics, { old: 0, hike: 0, gear: 1 });

        await app.markChannelRead(ref, general);
        assert.deepEqual(await app.unread(ref), { total: 1, channels: { [general]: 0, [trips]: 1 } });
        await C.sendMessage(club, general, 'gear', 'five');
        assert.equal((await app.unread(ref)).channels[general], 1);
    });

    test('marks set while every relay is down count at once, and are saved when one is back', async () => {
        await crashAll([r1, r2]);
        await markRead(laptop, 'g5', 'a', [now - 2000]);
        assert.deepEqual(await counts(laptop, 'g5'), { b: 1 });
        await sleep(3000);   // the write fails, and is due again only after 30 s
        await startAll([r1, r2]);
        await markRead(laptop, 'g5', 'b', [now - 1000]);   // which a new mark cuts short
        await eventually(async () => !Object.keys(await counts(phone, 'g5')).length, 15000);
    });
});
