// What the user has read, the same on all their devices: per direct-message
// partner and per topic of a channel, the time of the newest message read.
// Messages dated after it are unread.
//
// The marks are one app-data event, encrypted to the user, so relays see that
// something was read, but not what. Marks only move forward, and two versions
// merge by taking the later mark of each, so devices that write at the same
// time cannot undo each other for long: one that receives a version lacking
// something it knows writes the merged one. They are also kept in the device
// cache, so a page closed before they were written loses nothing.
//
// Marks are grouped (a channel's topics; the direct messages), and a group can
// have a mark for everything in it. Names are hashed to a fixed length and
// the number of marks is limited, so the event always fits: past the limit
// the oldest marks go, and their group's own mark moves up to them. Whatever
// is older than the oldest of a thousand marks then counts as read. (Of more
// than 300 groups, those read longest ago are forgotten.)
import { getConversationKey, v2 as nip44 } from 'nostr-tools/nip44';
import { KIND, after, publish, query, sha256Hex, sign } from './core.js';
import { cacheOf } from './cache.js';
import { subscribe } from './live.js';

const NAME = 'wejure/read';      // the event's d tag, and the entry in the device cache
const MAX_MARKS = 1000;          // with MAX_GROUPS, under NIP-44's 64 KB
const MAX_GROUPS = 300;
const WRITE_AFTER = 2000;        // ms: marks set meanwhile are written together
const RETRY_AFTER = 30000;       // ms: after a write that reached no relay
const FLUSH_WAIT = 1000;         // ms: how long the end of a session waits for relays
const AHEAD = 60000;             // ms: how far a sender's clock may run ahead of ours

// ---- marks: Map group -> {all, at: Map item -> time}, times in ms ----

const isKey = (k) => /^[0-9a-f]{16}$/.test(k);
const isTime = (t) => typeof t === 'number' && Number.isFinite(t) && t > 0;

export function parseMarks(text) {
    let x;
    try { x = JSON.parse(text); } catch { return new Map(); }
    if (!x || typeof x !== 'object') return new Map();
    return new Map(Object.entries(x).filter(([g, v]) => isKey(g) && v && typeof v === 'object').map(([g, v]) => [g, {
        all: isTime(v.all) ? v.all : 0,
        at: new Map(Object.entries(v.at ?? {}).filter(([k, t]) => isKey(k) && isTime(t))),
    }]));
}

// Equal marks give equal texts.
export function marksText(marks) {
    const sorted = (entries) => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));
    return JSON.stringify(sorted([...marks].map(([g, { all, at }]) => [g, { all, at: sorted(at) }])));
}

const latestIn = ({ all, at }) => [...at.values()].reduce((a, b) => Math.max(a, b), all);

// The later mark of each in a and b, within the limits.
export function mergeMarks(a, b) {
    const out = new Map();
    for (const [g, { all, at }] of [...a, ...b]) {
        const group = out.get(g) ?? { all: 0, at: new Map() };
        group.all = Math.max(group.all, all);
        for (const [k, t] of at) group.at.set(k, Math.max(group.at.get(k) ?? 0, t));
        out.set(g, group);
    }
    const settle = (group) => { for (const [k, t] of group.at) if (t <= group.all) group.at.delete(k); };
    out.forEach(settle);
    const marks = [...out.values()].flatMap((group) => [...group.at].map(([k, t]) => ({ group, k, t })))
        .sort((x, y) => x.t - y.t || (x.k < y.k ? -1 : 1));
    for (const { group, t } of marks.slice(0, Math.max(0, marks.length - MAX_MARKS))) {
        group.all = Math.max(group.all, t);
        settle(group);
    }
    return new Map([...out].filter(([, group]) => latestIn(group) > 0)
        .sort(([g, x], [h, y]) => latestIn(y) - latestIn(x) || (g < h ? -1 : 1))
        .slice(0, MAX_GROUPS));
}

// ---- a session's marks ----

const keys = new Map();   // name -> promise of its key
function keyOf(name) {
    if (!keys.has(name)) keys.set(name, sha256Hex(new TextEncoder().encode(name)).then((h) => h.slice(0, 16)));
    return keys.get(name);
}

function createStore(s) {
    let marks = new Map();
    let newest = null;         // the newest version seen: {created_at, text}
    let signedAt = 0;          // the date of the last version signed here, maybe still on its way
    let ready = false;         // whether relays have been asked (see loaded)
    let timer = null;          // of the next write
    let retrying = false;      // that write is a retry, with its long wait
    const listeners = new Set();
    const secret = getConversationKey(s.sk, s.pk);
    const filter = { kinds: [KIND.APP_DATA], authors: [s.pk], '#d': [NAME] };
    const unwritten = () => marksText(marks) !== (newest?.text ?? marksText(new Map()));

    function add(more) {
        const before = marksText(marks);
        marks = mergeMarks(marks, more);
        const text = marksText(marks);
        if (text === before) return;
        cacheOf(s).setMany([[NAME, text]]).catch((e) => console.warn('could not cache what was read:', e));
        for (const fn of listeners) fn();
    }

    // Takes in a version from a relay (which may send anything).
    function take(e) {
        if (e.pubkey !== s.pk || e.kind !== KIND.APP_DATA || !e.tags.some((t) => t[0] === 'd' && t[1] === NAME)) return;
        let theirs = new Map();
        try { theirs = parseMarks(nip44.decrypt(e.content, secret)); } catch { /* unreadable: written anew */ }
        if (!newest || e.created_at > newest.created_at) newest = { created_at: e.created_at, text: marksText(theirs) };
        add(theirs);
        if (unwritten()) writeLater();
    }

    const fetch = async () => { (await query(s.pool, s.relays, filter)).forEach(take); };

    // Signs the marks as they are now.
    function version() {
        const text = marksText(marks);
        signedAt = Math.max(after(newest), signedAt + 1);
        const event = sign(s, { kind: KIND.APP_DATA, tags: [['d', NAME]], content: nip44.encrypt(text, secret), created_at: signedAt });
        return { event, text };
    }

    function cancel() {
        clearTimeout(timer);
        timer = null;
        retrying = false;
    }

    function writeLater() {
        if (retrying) cancel();   // something new: no need to wait that long
        timer ??= setTimeout(write, WRITE_AFTER);
    }

    async function write() {
        retrying = false;
        try {
            await fetch();   // merge what other devices wrote before replacing it
            timer = null;    // marks set from here on are for the next write
            if (s.pool.closed || !unwritten()) return;
            const { event, text } = version();
            await publish(s.pool, s.relays, event);
            if (!newest || event.created_at > newest.created_at) newest = { created_at: event.created_at, text };
            if (unwritten()) writeLater();
        } catch (e) {
            if (s.pool.closed) return;
            console.warn('could not save what was read, trying again later:', e.message);
            cancel();
            timer = setTimeout(write, RETRY_AFTER);
            retrying = true;
        }
    }

    const loaded = (async () => {
        add(parseMarks((await cacheOf(s).getMany([NAME])).get(NAME)));
        if (s.pool.closed) return;
        subscribe(s, [filter], take);   // for as long as the session lives
        await fetch();
        ready = true;
        if (unwritten()) writeLater();
    })().catch((e) => console.warn('could not load what was read:', e));

    return {
        loaded, add,
        marks: () => marks,
        changed: () => { if (unwritten()) writeLater(); },
        listen: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        flush() {
            cancel();
            // before relays were asked, nothing new is marked yet, and what the
            // device cache held may be older than what they have
            if (!ready || !unwritten()) return null;
            return Promise.race([
                publish(s.pool, s.relays, version().event).catch(() => {}),
                new Promise((resolve) => setTimeout(resolve, FLUSH_WAIT)),
            ]);
        },
    };
}

const storeOf = (s) => (s.readMarks ??= createStore(s));

// The time to mark as read when messages dated `times` (ms) were shown: the
// newest, but for those dated ahead of now. Senders date their messages, and
// one dated next year must not mark everything until then as read.
const newestOf = (times) => times.filter((t) => isTime(t) && t <= Date.now() + AHEAD).reduce((a, b) => Math.max(a, b), 0);

// Marks an item of a group as read (item null: everything in the group) up to
// the newest of times.
export async function markRead(s, group, item, times) {
    const store = storeOf(s);
    await store.loaded;
    const t = newestOf(times);
    if (!t) return;
    store.add(new Map([[await keyOf(group), item === null ? { all: t, at: new Map() } : { all: 0, at: new Map([[await keyOf(item), t]]) }]]));
    store.changed();
}

// How many of messages ([{item, ms}], other people's) are unread: Map item ->
// count, without items that have none. Those dated before `since` count as
// read, and those dated ahead of now do not count until their time comes.
export async function unreadOf(s, group, messages, since = 0) {
    const store = storeOf(s);
    await store.loaded;
    const items = [...new Set(messages.map((m) => m.item))];
    const itemKeys = new Map(await Promise.all(items.map(async (i) => [i, await keyOf(i)])));
    const { all, at } = store.marks().get(await keyOf(group)) ?? { all: 0, at: new Map() };
    const limit = Date.now() + AHEAD;
    const out = new Map();
    for (const { item, ms } of messages) {
        if (ms > Math.max(since, all, at.get(itemKeys.get(item)) ?? 0) && ms <= limit) out.set(item, (out.get(item) ?? 0) + 1);
    }
    return out;
}

// Calls fn whenever something was marked as read, here or on another device.
// Returns a function that stops it.
export const watchRead = (s, fn) => storeOf(s).listen(fn);

// Writes what is not written yet at once, before the session's connections
// close: null if there is nothing, or a promise that resolves once relays have
// answered, or have not in time.
export const flushRead = (s) => s.readMarks?.flush() ?? null;
