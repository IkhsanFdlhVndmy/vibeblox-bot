// =====================================================================
// CEK ELIGIBLE "BORONGAN" + MODE TIKET COMMUNITY (Normal / Ketat-War / Pre-Order)
// =====================================================================
// Daftar orang yang JOIN dalam 16 hari terakhir per community diambil di belakang layar (akun dummy,
// lewat antrean prioritas rendah). Cek per username cukup pakai API PUBLIK (tanpa akun dummy) + daftar itu.
// -> 100 tiket bersamaan TIDAK menambah beban akun dummy sama sekali.
const { EmbedBuilder } = require('discord.js');
const CFG = require('./config');

const JOIN_WINDOW_MS = 16 * 24 * 60 * 60 * 1000;   // simpan join 16 hari terakhir (syarat 14 hari + cadangan)
const ELIGIBLE_MS = 14 * 24 * 60 * 60 * 1000;
const REFRESH_MS = 3 * 60 * 1000;
const FULL_MAX_PAGES = 150;
const INCR_MAX_PAGES = 20;

module.exports = function createEligible(ctx, core) {
    const { client, models, h } = ctx;
    const { Ticket, TicketConfig } = models;
    const axios = h.axios;

    // ---------------- Cache join per community ----------------
    const caches = {}; // num -> { map: Map<userId, joinMs>, ready, newestTs, lastOk }
    for (const num of Object.keys(h.RESTOCK_COMMUNITIES)) caches[num] = { map: new Map(), ready: false, newestTs: 0, lastOk: 0 };
    let sampleLogged = false;
    let refreshing = false;

    function entryUserId(e) {
        const u = e?.actor?.user || e?.actor || {};
        const id = u.userId ?? u.id ?? u.UserId;
        return id != null ? String(id) : null;
    }

    async function fetchJoinPage(groupId, cursor, prio = 'low') {
        return h.rbxRun({
            priority: prio,
            gapAfter: prio === 'high' ? 300 : 700,
            run: async () => {
                if (h.rbxIsPaused()) throw new Error('RBX_PAUSED');
                const url = `https://groups.roblox.com/v1/groups/${groupId}/audit-log?actionType=JoinGroup&limit=100&sortOrder=Desc${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
                const res = await axios.get(url, { headers: { Cookie: `.ROBLOSECURITY=${process.env.ROBLOX_COOKIE}` } });
                return res.data || {};
            }
        });
    }

    async function refreshCommunity(num, prio = 'low') {
        const grp = h.RESTOCK_COMMUNITIES[num];
        const c = caches[num];
        const full = !c.ready;
        const stopBefore = full ? Date.now() - JOIN_WINDOW_MS : c.newestTs;
        const maxPages = full ? FULL_MAX_PAGES : INCR_MAX_PAGES;
        const fresh = new Map();
        let newest = c.newestTs;
        let cursor = '';
        let complete = false;
        for (let page = 0; page < maxPages; page++) {
            const data = await fetchJoinPage(grp.groupId, cursor, prio);
            const entries = Array.isArray(data.data) ? data.data : [];
            if (!sampleLogged && entries.length) {
                sampleLogged = true;
                console.log('[ELIGIBLE] Contoh data join audit log:', JSON.stringify(entries[0]).slice(0, 400));
            }
            let reached = false;
            for (const e of entries) {
                const t = new Date(e.created).getTime();
                if (!t) continue;
                if (t <= stopBefore) { reached = true; break; }
                if (t > newest) newest = t;
                const uid = entryUserId(e);
                if (uid && !fresh.has(uid)) fresh.set(uid, t); // urutan terbaru dulu -> join TERAKHIR yang dipakai
            }
            if (reached || !data.nextPageCursor || entries.length === 0) { complete = true; break; }
            cursor = data.nextPageCursor;
        }
        if (full && !complete) {
            console.error(`[ELIGIBLE] Community ${num}: join 16 hari terakhir terlalu banyak (>${FULL_MAX_PAGES * 100}), cache tidak dipakai.`);
            return;
        }
        if (!full && !complete) {
            // Bot lama mati / join sangat ramai: bangun ulang penuh supaya tidak ada yang terlewat
            c.ready = false; c.map.clear(); c.newestTs = 0;
            return refreshCommunity(num);
        }
        for (const [uid, t] of fresh) {
            const old = c.map.get(uid);
            if (!old || t > old) c.map.set(uid, t);
        }
        const cutoff = Date.now() - JOIN_WINDOW_MS;
        for (const [uid, t] of c.map) if (t < cutoff) c.map.delete(uid);
        c.newestTs = Math.max(newest, c.newestTs);
        c.lastOk = Date.now();
        if (!c.ready) console.log(`✅ [ELIGIBLE] Cache join Community ${num} (${grp.name}) siap: ${c.map.size} orang join 16 hari terakhir.`);
        c.ready = true;
    }

    // Satu refresh per community dalam satu waktu (dipakai jadwal rutin & cek on-demand)
    const inflight = {};
    function refreshOne(num, prio = 'low') {
        if (!inflight[num]) inflight[num] = refreshCommunity(num, prio).finally(() => { inflight[num] = null; });
        return inflight[num];
    }
    // Username ADA di grup tapi TIDAK ada di daftar join 16 hari -> bisa jadi dia baru join SETELAH daftar terakhir
    // diperbarui. Ambil join terbaru dulu (biasanya 1 halaman) sebelum menganggapnya "lama / eligible".
    // Return true kalau daftar benar-benar segar (diperbarui setelah pengecekan ini dimulai / < 15 detik lalu).
    const FRESH_MS = 15 * 1000;
    // PENTING: jangan dipanggil dari DALAM pekerjaan antrean akun dummy (mis. /cek-eligible) —
    // pembaruan ini ikut antrean yang sama, jadi baru jalan setelah pekerjaan itu selesai (macet sampai waktu habis).
    // Pembaruan memakai prioritas tinggi (1 halaman terbaru, cepat) dan dibagi bersama oleh semua yang menunggu.
    async function ensureFresh(num, waitMs = CFG.ELIGIBLE_FRESH_WAIT_MS || 6000) {
        const c = caches[num];
        if (!c?.ready) return false;
        if (Date.now() - c.lastOk < FRESH_MS) return true;
        const startedAt = Date.now();
        await Promise.race([refreshOne(num, 'high').catch(() => {}), new Promise(r => setTimeout(r, waitMs))]);
        return c.ready && c.lastOk >= startedAt;
    }

    async function refreshAll() {
        if (refreshing || !client.isReady()) return;
        refreshing = true;
        try {
            for (const num of Object.keys(caches)) {
                try { await refreshOne(num); }
                catch (e) {
                    const st = e.response?.status;
                    if (e.message !== 'RBX_PAUSED') console.error(`[ELIGIBLE] Gagal refresh join Community ${num}:`, st || e.message);
                    if (st === 401 || st === 403) core.alarm(`elig_${num}`, `⚠️ Akun dummy tidak bisa membaca audit log **Community ${num} (${h.RESTOCK_COMMUNITIES[num].name})** (HTTP ${st}). Cek izin rank akun dummy / cookie.`);
                }
                // Data terlalu lama tidak diperbarui -> jangan dipakai (lebih aman cek manual)
                const c = caches[num];
                if (c.ready && Date.now() - c.lastOk > 20 * 60 * 1000) { c.ready = false; c.map.clear(); c.newestTs = 0; }
            }
        } finally { refreshing = false; }
    }

    // Untuk /cek-eligible lama: { joinMs } kalau cache siap, null kalau belum (pakai cara lama)
    function cachedJoin(groupId, userId) {
        const num = Object.keys(h.RESTOCK_COMMUNITIES).find(n => String(h.RESTOCK_COMMUNITIES[n].groupId) === String(groupId));
        const c = num && caches[num];
        if (!c || !c.ready) return null;
        return { joinMs: c.map.get(String(userId)) || null };
    }
    // Versi aman untuk /cek-eligible: kalau tidak ada di daftar, perbarui daftar dulu.
    // null = daftar tidak bisa dipastikan segar -> /cek-eligible memakai cara lama (tanya audit log per orang).
    async function cachedJoinFresh(groupId, userId) {
        const num = Object.keys(h.RESTOCK_COMMUNITIES).find(n => String(h.RESTOCK_COMMUNITIES[n].groupId) === String(groupId));
        const c = num && caches[num];
        if (!c || !c.ready) return null;
        const hit = c.map.get(String(userId));
        if (hit) return { joinMs: hit };
        // Daftar baru diperbarui < 15 dtk lalu -> pasti bukan baru join. Kalau lebih lama: null ->
        // /cek-eligible langsung tanya audit log khusus orang ini (1 panggilan, di pekerjaan yang sama, tanpa menunggu).
        if (Date.now() - c.lastOk < FRESH_MS) return { joinMs: null };
        return null;
    }

    // ---------------- API publik (tanpa akun dummy) dengan pembatas kecepatan ----------------
    const pubQueue = [];
    let pubActive = 0;
    let pubLast = 0;
    function pub(fn) {
        return new Promise((resolve, reject) => { pubQueue.push({ fn, resolve, reject }); pump(); });
    }
    function pump() {
        if (pubActive >= 3 || !pubQueue.length) return;
        const wait = Math.max(0, pubLast + 200 - Date.now());
        if (wait > 0) { setTimeout(pump, wait); return; }
        const job = pubQueue.shift();
        pubActive++; pubLast = Date.now();
        job.fn().then(job.resolve, job.reject).finally(() => { pubActive--; pump(); });
        pump();
    }
    async function getWithProxy(path, method = 'get', body) {
        try {
            return method === 'post' ? await axios.post(`https://${path}`, body) : await axios.get(`https://${path}`);
        } catch (e) {
            const alt = path.replace('.roblox.com', '.roproxy.com');
            return method === 'post' ? await axios.post(`https://${alt}`, body) : await axios.get(`https://${alt}`);
        }
    }
    const userCache = new Map();   // username -> { at, user|null }
    const groupCache = new Map();  // userId -> { at, set }
    async function resolveUser(username) {
        const key = username.toLowerCase();
        const c = userCache.get(key);
        if (c && Date.now() - c.at < 10 * 60 * 1000) return c.user;
        const res = await pub(() => getWithProxy('users.roblox.com/v1/usernames/users', 'post', { usernames: [username], excludeBannedUsers: true }));
        const d = res.data?.data?.[0];
        const user = d ? { id: String(d.id), name: d.name, displayName: d.displayName || d.name } : null;
        userCache.set(key, { at: Date.now(), user });
        if (userCache.size > 2000) userCache.clear();
        return user;
    }
    async function userGroups(userId) {
        const c = groupCache.get(userId);
        if (c && Date.now() - c.at < 5 * 60 * 1000) return c.set;
        const res = await pub(() => getWithProxy(`groups.roblox.com/v2/users/${userId}/groups/roles`));
        const set = new Set((res.data?.data || []).map(g => String(g.group?.id)));
        groupCache.set(userId, { at: Date.now(), set });
        if (groupCache.size > 2000) groupCache.clear();
        return set;
    }

    // Status per community untuk 1 username
    async function checkUsername(username, timeoutMs = 12000) {
        const run = (async () => {
            const user = await resolveUser(username);
            if (!user) return { status: 'notfound', username };
            const groups = await userGroups(user.id);
            // Member tapi tidak ada di daftar join -> perbarui daftar community itu, SEMUA SEKALIGUS (bukan satu-satu)
            const need = Object.entries(h.RESTOCK_COMMUNITIES)
                .filter(([num, grp]) => groups.has(String(grp.groupId)) && caches[num].ready && !caches[num].map.get(user.id))
                .map(([num]) => num);
            const fresh = {};
            await Promise.all(need.map(async (num) => { fresh[num] = await ensureFresh(num); }));
            const rows = [];
            for (const [num, grp] of Object.entries(h.RESTOCK_COMMUNITIES)) {
                let st, eligibleAt = null;
                if (!groups.has(String(grp.groupId))) st = 'notjoin';
                else if (!caches[num].ready) st = 'unknown';
                else {
                    const j = caches[num].map.get(user.id);
                    // tidak ada di daftar & daftar gagal diperbarui -> bisa jadi baru join: jangan dianggap eligible
                    if (!j && need.includes(num) && !fresh[num]) { rows.push({ num, name: grp.name, status: 'unknown', eligibleAt: null }); continue; }
                    if (j && j + ELIGIBLE_MS > Date.now()) { st = 'pending'; eligibleAt = j + ELIGIBLE_MS; }
                    else st = 'eligible';
                }
                rows.push({ num, name: grp.name, status: st, eligibleAt });
            }
            return {
                status: 'ok', user, rows,
                anyEligible: rows.some(r => r.status === 'eligible'),
                allKnown: rows.every(r => r.status !== 'unknown')
            };
        })();
        const timeout = new Promise(resolve => setTimeout(() => resolve({ status: 'error', username, error: 'timeout' }), timeoutMs));
        try { return await Promise.race([run, timeout]); }
        catch (e) { return { status: 'error', username, error: e.message }; }
    }

    const ICON = { eligible: '✅', pending: '⏳', notjoin: '❌', unknown: '❔' };
    function rowText(r) {
        if (r.status === 'eligible') return `${ICON.eligible} **C${r.num} ${r.name}** — Eligible`;
        if (r.status === 'pending') return `${ICON.pending} **C${r.num} ${r.name}** — eligible <t:${Math.floor(r.eligibleAt / 1000)}:R>`;
        if (r.status === 'notjoin') return `${ICON.notjoin} **C${r.num} ${r.name}** — belum join`;
        return `${ICON.unknown} **C${r.num} ${r.name}** — sedang dimuat, cek manual dengan /cek-eligible`;
    }
    function buildEligibilityEmbed(result) {
        const e = new EmbedBuilder().setTitle('🔎 Cek Eligible Otomatis').setTimestamp();
        if (result.status === 'notfound') {
            return e.setColor(0xED4245).setDescription(`Username **\`${result.username}\`** tidak ditemukan di Roblox. Pastikan username benar (bukan display name).`);
        }
        if (result.status !== 'ok') {
            return e.setColor(0x99AAB5).setDescription(`Belum bisa mengecek **\`${result.username}\`** saat ini (Roblox sedang lambat). Staf bisa cek manual dengan /cek-eligible.`);
        }
        const name = result.user.displayName && result.user.displayName !== result.user.name ? `${result.user.name} (${result.user.displayName})` : result.user.name;
        let desc = `👤 **\`${name}\`**\n\n${result.rows.map(rowText).join('\n')}`;
        if (!result.anyEligible && result.allKnown) {
            desc += '\n\n⚠️ **Username ini belum bisa menerima Robux Community.** Wajib sudah join minimal 14 hari di salah satu community di atas. Silakan pilih metode lain atau tunggu sampai eligible.';
        }
        return e.setColor(result.anyEligible ? 0x57F287 : (result.allKnown ? 0xED4245 : 0xFEE75C)).setDescription(desc);
    }

    // ---------------- Mode tiket Community ----------------
    async function getCommunityMode() {
        const ver = core.communityGateVer();
        const cfg = await TicketConfig.findOne({ configId: 'VIBEBLOX_TICKET' }).lean();
        if (!cfg) return 'normal';
        const enabled = cfg.buttonStates ? (cfg.buttonStates instanceof Map ? cfg.buttonStates.get('community') : cfg.buttonStates.community) : true;
        core.syncCommunityClosed(enabled === false, ver); // salinan di memori untuk cek di dalam antrean
        if (enabled === false) return 'disable';
        return cfg.communityMode || 'normal';
    }
    // Pesan untuk form Community saat tombol sudah ditutup (Disable manual / War penuh), termasuk yang sedang antre
    const CLOSED_MSG = '❌ **Tiket Robux Community sudah ditutup karena stok Robux sudah habis.**\nSilakan tunggu stok selanjutnya di pengumuman (announce) ya!';
    const MODE_LABEL = { normal: 'Normal', ketat: 'Ketat (War)', preorder: 'Pre-Order', disable: 'Disable' };
    // Dipanggil /buttonticket: kembalikan { status: boolean, modeLabel } atau { error }
    function applyButtonTicket(config, tipe, rawStatus) {
        const communityOnly = ['normal', 'ketat', 'preorder'];
        if (tipe !== 'community') {
            if (communityOnly.includes(rawStatus)) return { error: '❌ Pilihan Normal / Ketat (War) / Pre-Order hanya untuk tipe **Community**. Untuk tipe lain pilih Enable atau Disable.' };
            return { status: rawStatus === 'enable' };
        }
        const mode = rawStatus === 'enable' ? 'normal' : rawStatus;
        if (mode === 'disable') {
            core.setCommunityClosed(true); // LANGSUNG: yang masih antre ditolak saat gilirannya tiba
            return { status: false, modeLabel: 'Disable' };
        }
        config.communityMode = mode;
        return { status: true, modeLabel: MODE_LABEL[mode] };
    }
    function panelLabel(id, label, config) {
        if (id !== 'community') return label;
        const enabled = config.buttonStates?.get ? config.buttonStates.get('community') !== false : true;
        if (!enabled) return label;
        if (config.communityMode === 'preorder') return '💎 Robux Community (Pre-Order)';
        if (config.communityMode === 'ketat') return '💎 Robux Community (War)';
        return label;
    }

    const norm = (u) => String(u || '').trim().replace(/^@/, '').toLowerCase();

    // Sebelum tiket dibuat (setelah form dikirim). Return { block: pesan } atau { result, mode }
    async function beforeTicket(interaction, type) {
        if (type !== 'community') return {};
        const mode = await getCommunityMode().catch(() => 'normal');
        if (mode === 'disable' || core.communityClosed()) return { block: CLOSED_MSG };
        let username = '';
        try { username = interaction.fields.getTextInputValue('user_roblox').trim(); } catch (e) {}
        const out = { mode, username };
        if (core.isOn('batas_username') && username) {
            // daftar username aktif sudah di memori -> jawab instan (tanpa tanya database)
            const held = unameLoaded ? unameIdx.get(norm(username)) : undefined;
            const existingId = unameLoaded
                ? (held && !String(held).startsWith('pending:') ? held : null)
                : (await Ticket.findOne({ ticketType: 'community', robloxUsername: norm(username) }).lean().catch(() => null))?.channelId;
            if (existingId) return { block: `❌ Username Roblox **\`${username}\`** masih punya tiket Community aktif: <#${existingId}>.\nSelesaikan tiket itu dulu, atau gunakan username lain.` };
        }
        // Cek eligible TIDAK dilakukan di sini lagi (Roblox lambat saat war -> antrean "thinking" lama).
        // Tiket langsung dibuat sesuai urutan form masuk, status eligible dikirim di dalam tiket.
        return out;
    }
    // Di DALAM kunci antrean tiket (anti dobel kalau 2 orang kirim form username sama bersamaan)
    // Daftar username tiket Community yang masih aktif, di MEMORI (username -> channelId / 'pending').
    // Dimuat dari database saat bot menyala; diperbarui saat tiket dibuat / ditutup / username diubah.
    // Dipakai di DALAM antrean tiket supaya tidak perlu tanya database (antrean tetap cepat saat war).
    const unameIdx = new Map();
    let unameLoaded = false;
    async function loadUsernameIndex() {
        try {
            const rows = await Ticket.find({ ticketType: 'community', robloxUsername: { $ne: null } }).select('channelId robloxUsername').lean();
            unameIdx.clear();
            for (const r of rows) if (r.robloxUsername) unameIdx.set(r.robloxUsername, r.channelId);
            unameLoaded = true;
        } catch (e) { console.error('[ELIGIBLE] Gagal memuat daftar username tiket:', e.message); }
    }
    function forgetChannel(channelId) {
        for (const [k, v] of unameIdx) if (v === channelId) unameIdx.delete(k);
    }
    function setChannelUsername(channelId, username) {
        forgetChannel(channelId);
        if (username) unameIdx.set(norm(username), channelId);
    }
    async function inLockCheck(interaction, type) {
        if (type !== 'community' || !core.isOn('batas_username')) return null;
        let username = '';
        try { username = interaction.fields.getTextInputValue('user_roblox').trim(); } catch (e) { return null; }
        if (!username) return null;
        const key = norm(username);
        if (!unameLoaded) {
            // daftar belum termuat (bot baru menyala) -> cara lama lewat database
            const existing = await Ticket.findOne({ ticketType: 'community', robloxUsername: key }).lean();
            if (existing) return `❌ Username Roblox **\`${username}\`** masih punya tiket Community aktif: <#${existing.channelId}>.`;
        }
        const held = unameIdx.get(key);
        if (held && String(held).startsWith('pending:')) return `❌ Username Roblox **\`${username}\`** masih punya tiket Community (sedang dibuat dari form lain). Tunggu tiketnya muncul ya.`;
        if (held) return `❌ Username Roblox **\`${username}\`** masih punya tiket Community aktif: <#${held}>.`;
        unameIdx.set(key, `pending:${interaction.id}`); // dipegang sampai tiketnya jadi / batal
        interaction.__unameKey = key;
        return null;
    }
    function lockCreated(interaction, channelId) {
        if (interaction?.__unameKey) unameIdx.set(interaction.__unameKey, channelId);
    }
    function lockAbort(interaction) {
        const k = interaction?.__unameKey;
        if (k && unameIdx.get(k) === `pending:${interaction.id}`) unameIdx.delete(k);
        if (interaction) interaction.__unameKey = null;
    }
    function ticketExtraFields(interaction, type) {
        try {
            const u = interaction.fields.getTextInputValue('user_roblox');
            return u ? { robloxUsername: norm(u) } : {};
        } catch (e) { return {}; }
    }

    // 1 kartu "Cek Eligible Otomatis" per username per tiket (kartu baru hanya kalau username diganti)
    const posted = new Map(); // channelId -> username (huruf kecil) yang kartunya sudah dikirim / sedang dikirim
    async function cardAlreadyThere(channel, uname) {
        const msgs = await channel.messages.fetch({ limit: 15 }).catch(() => null);
        if (!msgs) return false;
        return msgs.some(m => m.author?.id === client.user.id && m.embeds?.[0]?.title === '🔎 Cek Eligible Otomatis'
            && String(m.embeds[0].description || '').toLowerCase().includes(`\`${uname}`));
    }
    async function postEligibility(channel, gate) {
        if (!core.isOn('eligible_tiket') || !gate?.username) return;
        const uname = norm(gate.username);
        if (posted.get(channel.id) === uname) return; // username sama -> kartu sudah ada
        posted.set(channel.id, uname);
        if (posted.size > 2000) posted.clear();
        let result = gate.result;
        if (!result || result.status === 'error' || (result.status === 'ok' && !result.allKnown)) {
            result = await checkUsername(gate.username, 30000);
        }
        const payload = { embeds: [buildEligibilityEmbed(result)] };
        try {
            await channel.send(payload);
        } catch (e) {
            // Discord lambat: pesan bisa saja SUDAH terkirim walau dilaporkan gagal -> cek dulu, baru kirim ulang (tidak dobel)
            await new Promise(r => setTimeout(r, 2000));
            if (await cardAlreadyThere(channel, uname)) return;
            await channel.send(payload).catch(err => { posted.delete(channel.id); console.error('[ELIGIBLE] Gagal kirim status eligible:', err.message); });
        }
    }

    // Tiket Community yang dibuka SEBELUM fitur ini dipasang: isi username-nya dari form (sekali saat bot nyala),
    // supaya aturan "1 username = 1 tiket" juga berlaku untuk tiket lama.
    async function backfillUsernames() {
        try {
            const list = await Ticket.find({ ticketType: 'community', robloxUsername: null }).lean();
            let n = 0;
            for (const t of list) {
                const ch = client.channels.cache.get(t.channelId);
                if (!ch) continue;
                const msgs = await ch.messages.fetch({ limit: 5, after: ch.id, cache: false }).catch(() => null);
                const form = msgs && [...msgs.values()].find(m => m.author?.id === client.user.id && m.embeds?.[0]?.title?.startsWith('🎫 Order Tiket'));
                const f = form?.embeds?.[0]?.fields?.find(x => x.name.includes('Username Roblox'));
                if (!f) continue;
                await Ticket.updateOne({ channelId: t.channelId }, { $set: { robloxUsername: norm(f.value.replace(/`/g, '')) } });
                unameIdx.set(norm(f.value.replace(/`/g, '')), t.channelId);
                n++;
                await new Promise(r => setTimeout(r, 300));
            }
            if (n) console.log(`✅ [ELIGIBLE] Username ${n} tiket Community lama dicatat.`);
        } catch (e) { console.error('[ELIGIBLE] Gagal mencatat username tiket lama:', e.message); }
    }

    function start() {
        loadUsernameIndex();
        getCommunityMode().catch(() => {}); // status buka/tutup Community langsung ada di memori
        setTimeout(refreshAll, 20000);
        setInterval(refreshAll, REFRESH_MS);
        setTimeout(backfillUsernames, 30000);
    }

    return {
        start, refreshAll, cachedJoin, cachedJoinFresh, ensureFresh, checkUsername, buildEligibilityEmbed, rowText,
        getCommunityMode, applyButtonTicket, panelLabel, beforeTicket, inLockCheck, lockCreated, lockAbort, forgetChannel, setChannelUsername, loadUsernameIndex, ticketExtraFields, postEligibility,
        norm, caches, resolveUser, userGroups, MODE_LABEL, CLOSED_MSG
    };
};
