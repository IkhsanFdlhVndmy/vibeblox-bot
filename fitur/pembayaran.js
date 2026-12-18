// =====================================================================
// PEMBAYARAN: kode unik, QRIS bernominal, draft invoice 1 klik, antrean "Sudah Bayar"
// =====================================================================
const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, AttachmentBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, MessageFlags } = require('discord.js');
const QR = require('./qris');

const TYPE_LABEL = { community: 'Community', gamepass_after: 'Gamepass After', gamepass_before: 'Gamepass Before', gig: 'GIG', vilog: 'Vilog', robux_plus: 'Robux Plus' };
const DRAFT_TYPE = { community: 'community', robux_plus: 'robux_plus', vilog: 'vilog', gamepass: 'gamepass_after', gig: 'gig' };
// Kata yang boleh diketik staf di kolom "Tipe" (huruf besar/kecil & spasi bebas)
const TYPE_ALIASES = {
    community: 'community', commun: 'community', komunitas: 'community', payout: 'community', c: 'community',
    robux_plus: 'robux_plus', plus: 'robux_plus', send: 'robux_plus', sendplus: 'robux_plus', send_plus: 'robux_plus', send_username: 'robux_plus', visend: 'robux_plus',
    vilog: 'vilog', login: 'vilog', via_login: 'vilog',
    gig: 'gig', gift: 'gig', gift_in_game: 'gig', giftingame: 'gig',
    gamepass_after: 'gamepass_after', gamepass: 'gamepass_after', gp: 'gamepass_after', after: 'gamepass_after', gp_after: 'gamepass_after', gamepassafter: 'gamepass_after',
    gamepass_before: 'gamepass_before', before: 'gamepass_before', gp_before: 'gamepass_before', gamepassbefore: 'gamepass_before'
};
const TYPE_HELP = 'community · plus · vilog · gig · gamepass (after) · before';
function parseType(raw) {
    const key = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
    return TYPE_ALIASES[key] || TYPE_ALIASES[key.replace(/_/g, '')] || null;
}
const IMAGE_EXT = /\.(png|jpe?g|webp|gif|heic|bmp)(\?|$)/i;

module.exports = function createPembayaran(ctx, core, riwayat, stok, eligible) {
    const { client, models, h } = ctx;
    const { InvoiceRecord, InvoiceDraft, RobuxRate, InvoiceTracker, Ticket } = models;
    const CFG = core.CFG;
    const fmt = core.fmt;

    // ---------------- Kode unik ----------------
    async function allocKode() {
        const used = new Set((await InvoiceRecord.find({ codeActive: true }).select('kodeUnik').lean()).map(r => r.kodeUnik));
        const ranges = [[CFG.KODE_UNIK_MIN, CFG.KODE_UNIK_MAX], [CFG.KODE_UNIK_MAX + 1, 299]];
        for (const [a, b] of ranges) {
            const free = [];
            for (let k = a; k <= b; k++) if (!used.has(k)) free.push(k);
            if (free.length) return free;
        }
        return [];
    }

    // Dipanggil saat invoice dibuat (ID pesan sudah diketahui). Return { kode, total }
    async function prepareInvoice({ messageId, channel, buyerId, type, robux, price }) {
        const base = { messageId, channelId: channel.id, buyerId, type, robux, price, total: price, kodeUnik: 0, codeActive: false, status: 'open' };
        if (core.isOn('kode_unik')) {
            for (let attempt = 0; attempt < 6; attempt++) {
                const free = await allocKode();
                if (!free.length) break;
                const kode = free[Math.floor(Math.random() * free.length)];
                try {
                    await InvoiceRecord.create({ ...base, kodeUnik: kode, total: price + kode, codeActive: true });
                    return { kode, total: price + kode };
                } catch (e) {
                    if (e?.code !== 11000) { console.error('[BAYAR] Gagal simpan kode unik:', e.message); break; }
                    // bentrok dengan invoice lain yang dibuat bersamaan -> coba kode lain
                }
            }
        }
        try { await InvoiceRecord.create(base); } catch (e) { if (e?.code !== 11000) console.error('[BAYAR] Gagal simpan data invoice:', e.message); }
        return { kode: 0, total: price };
    }
    function applyKodeToEmbed(embed, price, kode) {
        if (!kode) return embed;
        // PENTING: isi field "Total Bayar" harus tetap 1 angka saja (dibaca ulang oleh tombol QRIS & Done)
        const total = price + kode;
        const fields = [];
        for (const f of embed.data.fields || []) {
            if (f.name.includes('Perhitungan')) {
                // ringkas: hitungan + 1 baris kecil kode unik (tanpa penjelasan panjang)
                fields.push({ name: f.name, value: `${f.value} = Rp ${fmt(price)}\n-# + Rp ${fmt(kode)} kode unik`, inline: f.inline });
            } else if (f.name.includes('Total Bayar')) {
                // nilai HANYA 1 angka (dibaca ulang tombol QRIS & Done) -> petunjuk ditaruh di judul kolom
                fields.push({ name: '💰 Total Bayar (transfer persis)', value: `**Rp ${fmt(total)}**`, inline: f.inline });
            } else fields.push(f);
        }
        embed.setFields(fields);
        return embed;
    }
    async function closeRecord(messageId, status) {
        const rec = await InvoiceRecord.findOneAndUpdate(
            { messageId, status: { $in: ['open', 'waiting', 'paid'] } },
            { $set: { status, codeActive: false, closedAt: new Date() } },
            { returnDocument: 'before' }
        ).lean().catch(() => null);
        if (rec?.status === 'waiting' || rec?.status === 'paid') scheduleVerifPanel();
        return rec;
    }
    const onInvoiceDone = (messageId) => closeRecord(messageId, 'done');
    const onInvoiceCancelled = async (messageId) => {
        const r = await closeRecord(messageId, 'cancelled');
        if (r) {
            core.stat('invoice_batal');
            const ch = await client.channels.fetch(r.channelId).catch(() => null);
            if (ch) syncFormWithInvoices(ch).catch(() => {});
        }
        return r;
    };
    async function getRecord(messageId) { return InvoiceRecord.findOne({ messageId }).lean().catch(() => null); }

    // ---------------- Setelah invoice utama berhasil dibuat ----------------
    async function afterMainInvoice({ channel, messageId, type, robux }) {
        markDraftUsed(channel.id).catch(() => {});
        syncFormWithInvoices(channel).catch(() => {});
        core.stat('invoice_dibuat');
        if (type === 'community') return stok.invoiceStockWarning(channel, robux);
        return null;
    }

    // ---------------- QRIS bernominal ----------------
    function totalFromEmbed(embed) {
        const f = (embed?.fields || []).find(x => x.name.includes('Total Bayar') || x.name.includes('Total Harga'));
        if (!f) return 0;
        const firstLine = String(f.value).split('\n')[0];
        return parseInt(firstLine.replace(/[^\d]/g, ''), 10) || 0;
    }
    // ---------------- Penanda "-ver" di nama tiket (pembayaran sudah diverifikasi admin) ----------------
    // Sumber kebenaran = database (invoice TERAKHIR di tiket yang tidak dibatalkan sudah ditandai "Dibayar").
    // Nama channel hanya mengikuti. Discord membatasi ganti nama (±2x / 10 menit per channel) -> kalau tertahan,
    // dicoba lagi otomatis (tiap 2 menit & saat bot nyala) sampai nama sesuai. Urutan akhiran: ...-po-ver-done
    const VER_TAG = /-ver(?=-|$)/;
    function nameWithVer(name, on) {
        if (!on) return name.replace(VER_TAG, '');
        if (VER_TAG.test(name)) return name;
        return /-done$/.test(name) ? name.replace(/-done$/, '-ver-done') : `${name}-ver`;
    }
    // invoice BARU di tiket: lepas "-done" & "-ver" (belum dibayar / belum selesai) -> 1x ganti nama saja
    const nameForNewInvoice = (name) => name.replace(/-done$/, '').replace(VER_TAG, '');
    const verInflight = new Map();   // channelId -> ganti nama yang sedang menunggu Discord (tidak ditumpuk)
    // invoice baru baru saja dibuat (datanya belum tentu tersimpan) -> jangan tambahkan "-ver" dulu
    const verHold = new Map();       // channelId -> sampai kapan
    function holdVer(channelId, ms = 3 * 60 * 1000) { verHold.set(channelId, Date.now() + ms); }
    const verPending = new Set();    // channel yang namanya belum sesuai -> dicoba lagi
    async function wantVer(channelId) {
        const rec = await InvoiceRecord.findOne({ channelId, status: { $ne: 'cancelled' }, messageId: { $not: /^tmp:/ } }).sort({ createdAt: -1 }).lean();
        return !!rec?.paidAt;
    }
    async function syncVerName(channelId) {
        if (verInflight.has(channelId)) { verPending.add(channelId); return; }
        const ch = await client.channels.fetch(channelId).catch(() => null);
        if (!ch || typeof ch.setName !== 'function') { verPending.delete(channelId); return; }
        let want;
        try { want = await wantVer(channelId); } catch (e) { verPending.add(channelId); return; } // database lambat -> nanti
        if (want && (verHold.get(channelId) || 0) > Date.now()) { verPending.add(channelId); return; } // tunggu invoice baru tersimpan
        const target = nameWithVer(ch.name, want);
        if (target === ch.name) { verPending.delete(channelId); return; }
        verPending.add(channelId); // dianggap belum beres sampai Discord benar-benar mengganti nama
        const p = ch.setName(target)
            .then(() => { console.log(`[VER] ${ch.name} -> ${target}`); })
            .catch(e => { console.log(`[VER] Ganti nama ${ch.name} tertunda (${e.code || e.message}), dicoba lagi nanti.`); })
            .finally(() => { verInflight.delete(channelId); });
        verInflight.set(channelId, p);
        // tunggu sebentar saja (rate limit Discord bisa menahan sampai 10 menit); sisanya dicek ulang oleh pengecek berkala
        await Promise.race([p, new Promise(r => setTimeout(r, 5000))]);
    }
    async function sweepVerNames() {
        // 1) channel yang tercatat belum sesuai
        for (const id of [...verPending]) await syncVerName(id).catch(() => {});
        // 2) dari database: invoice "Dibayar" 14 hari terakhir (aman setelah bot restart)
        const paid = await InvoiceRecord.find({ paidAt: { $ne: null }, status: { $in: ['paid', 'done'] }, createdAt: { $gte: new Date(Date.now() - 14 * 24 * 3600 * 1000) } })
            .select('channelId').lean().catch(() => []);
        for (const id of new Set(paid.map(r => r.channelId))) {
            const ch = client.channels.cache.get(id);
            if (ch && !VER_TAG.test(ch.name) && !verInflight.has(id)) await syncVerName(id).catch(() => {});
        }
        // 3) channel bertanda -ver yang invoice terakhirnya belum dibayar (mis. ada invoice baru)
        for (const ch of client.channels.cache.values()) {
            if (ch?.name && VER_TAG.test(ch.name) && (h.TICKET_CATEGORY_IDS || []).includes(ch.parentId) && !verInflight.has(ch.id)) await syncVerName(ch.id).catch(() => {});
        }
    }

    // ---------------- QRIS aktif (utama DANA / cadangan ShopeePay) ----------------
    let qrisActive = CFG.QRIS_DEFAULT;
    const qrisProfile = (key = qrisActive) => CFG.QRIS_PROFILES[key] || CFG.QRIS_PROFILES[CFG.QRIS_DEFAULT];
    // Pilihan QRIS tersimpan di database. Kalau gagal dibaca saat bot nyala, dicoba lagi (tiap 30 dtk & sebelum QR dibuat)
    // -> bot TIDAK diam-diam kembali ke DANA saat yang aktif sebenarnya ShopeePay.
    let qrisLoaded = false;
    async function loadQrisActive() {
        try {
            const v = await core.getState('qris_active', CFG.QRIS_DEFAULT);
            if (CFG.QRIS_PROFILES[v]) qrisActive = v;
            qrisLoaded = true;
        } catch (e) { console.error('[QRIS] Gagal baca QRIS aktif (dicoba lagi):', e.message); }
    }
    async function ensureQrisLoaded() { if (!qrisLoaded) await loadQrisActive(); return qrisLoaded; }
    async function setQrisActive(key) {
        if (!CFG.QRIS_PROFILES[key]) throw new Error('QRIS tidak dikenal');
        await core.setState('qris_active', key); // simpan dulu -> kalau gagal, QRIS aktif TIDAK berubah
        qrisActive = key;
        qrisLoaded = true;
    }
    // /qrisdana & /qrisshopee
    async function handleQrisSwitch(interaction, key) {
        if (!core.isInvoiceStaff(interaction.member)) return interaction.reply({ content: '❌ Khusus Owner dan Handler.', flags: MessageFlags.Ephemeral });
        const p = qrisProfile(key);
        const before = qrisActive;
        try { await setQrisActive(key); }
        catch (e) { return interaction.reply({ content: `❌ Gagal mengganti QRIS (${e.message}). QRIS aktif tetap **${qrisProfile(before).label}**.`, flags: MessageFlags.Ephemeral }); }
        console.log(`[QRIS] QRIS aktif: ${qrisProfile(before).label} -> ${p.label} (oleh ${interaction.user.tag || interaction.user.id})`);
        const same = before === key;
        return interaction.reply({
            content: `${same ? 'ℹ️ QRIS aktif memang sudah' : '✅ QRIS aktif sekarang'} **${p.label}** (penerima **${p.merchant}**, NMID \`${p.nmid}\`).\n` +
                `-# Berlaku untuk tombol QRIS & /qris mulai sekarang. QR yang sudah terkirim sebelumnya tetap ke QRIS lamanya — cek mutasi di aplikasi masing-masing.`,
            flags: MessageFlags.Ephemeral
        });
    }
    // Gambar QRIS STATIS dari QRIS aktif (untuk /qris & tombol QRIS saat QR bernominal tidak dipakai)
    async function buildStaticQrisPayment(description) {
        if (!(await ensureQrisLoaded())) return null; // belum tahu QRIS mana yang aktif -> jangan tebak
        const p = qrisProfile();
        const key = qrisActive;
        try {
            const { buffer } = await QR.makeStaticQris(p.payload, p.nmid, p.merchant);
            const name = `qris-vibeblox-${key}.png`;
            const embed = new EmbedBuilder().setColor(0x4F4580).setTitle('💳 Pembayaran QRIS VibeBlox')
                .setDescription(`${description || 'Silakan scan QRIS di bawah ini untuk melakukan pembayaran.'}\nPastikan penerima di aplikasimu **${p.merchant}**.`)
                .setImage(`attachment://${name}`)
                .setFooter({ text: `VibeBlox Payment • QRIS ${p.label}` })
                .setTimestamp();
            return { embeds: [embed], files: [new AttachmentBuilder(buffer, { name })] };
        } catch (e) {
            console.error('[QRIS] Gagal membuat QRIS statis:', e.message);
            return null;
        }
    }

    async function buildQrisPayment(invoiceMessage) {
        if (!core.isOn('qris_otomatis')) return null;
        try {
            const amount = totalFromEmbed(invoiceMessage.embeds?.[0]);
            if (!amount) return null;
            if (amount >= CFG.QRIS_NOMINAL_LIMIT) return null; // >= 300k (dibuka admin, mis. pembeli luar negeri) -> QRIS statis
            const rec = await getRecord(invoiceMessage.id);
            if (rec && rec.total && rec.total !== amount) {
                console.error(`[QRIS] Nominal invoice (${amount}) beda dengan data (${rec.total}) -> pakai QRIS statis`);
                return null;
            }
            if (!(await ensureQrisLoaded())) return null; // belum tahu QRIS mana yang aktif -> jangan tebak
            const key = qrisActive; // dikunci di awal: 1 QR = 1 QRIS, walau QRIS aktif diganti di tengah jalan
            const p = qrisProfile(key);
            const { buffer } = await QR.makeQris(p.payload, amount, p.nmid, p.merchant);
            const name = `qris-vibeblox-${amount}.png`;
            const embed = new EmbedBuilder().setColor(0x4F4580).setTitle('💳 Pembayaran QRIS VibeBlox')
                .setDescription(`Scan QRIS di bawah ini. **Nominal sudah terisi otomatis:**\n# Rp ${fmt(amount)}\nSebelum bayar, pastikan di aplikasimu tertulis penerima **${p.merchant}** dan nominal **Rp ${fmt(amount)}**.`)
                .setImage(`attachment://${name}`)
                .setFooter({ text: `VibeBlox Payment • QRIS ${p.label}` })
                .setTimestamp();
            // catat QR mana yang DIKIRIM (data internal saja, tidak ditampilkan; metode bayar sebenarnya dipilih staf saat Done)
            InvoiceRecord.updateOne({ messageId: invoiceMessage.id }, { $set: { qrisVia: key } }).catch(() => {});
            return { embeds: [embed], files: [new AttachmentBuilder(buffer, { name })] };
        } catch (e) {
            console.error('[QRIS] QRIS otomatis gagal, pakai QRIS statis:', e.message);
            return null;
        }
    }
    async function qrisTest(interaction) {
        const amount = interaction.options.getInteger('nominal');
        const key = interaction.options.getString?.('qris') || qrisActive;
        const p = qrisProfile(key);
        try {
            const { buffer, payload } = await QR.makeQris(p.payload, amount, p.nmid, p.merchant);
            const name = `qris-tes-${amount}.png`;
            const embed = new EmbedBuilder().setColor(0xFEE75C).setTitle('🧪 QRIS Tes (hanya terlihat olehmu)')
                .setDescription(`QRIS: **${p.label}** · Nominal: **Rp ${fmt(amount)}**\nScan dengan aplikasi e-wallet/m-banking. Pastikan penerima **${p.merchant}** & nominal sama, bayar, lalu cek uangnya masuk di aplikasi **${p.label}**.\n\nSetelah berhasil, aktifkan dengan \`/pengaturan fitur:QRIS bernominal otomatis status:ON\`.\n-# Pemeriksaan otomatis: CRC ✅ · nominal ✅ · merchant & NMID ✅ · baca ulang gambar ✅\n-# Kode: \`${payload.slice(0, 40)}…\``)
                .setImage(`attachment://${name}`);
            return interaction.reply({ embeds: [embed], files: [new AttachmentBuilder(buffer, { name })], flags: MessageFlags.Ephemeral });
        } catch (e) {
            return interaction.reply({ content: `❌ QRIS tes gagal dibuat: ${e.message}`, flags: MessageFlags.Ephemeral });
        }
    }

    // ---------------- Tombol "💳 Sudah Dibayar" (pembayaran dicek, Robux belum dikirim — mis. Pre-Order) ----------------
    function paidButton(invoiceMessageId) {
        return new ButtonBuilder().setCustomId(`vx_paid_${invoiceMessageId}`).setLabel('💳 Sudah Dibayar').setStyle(ButtonStyle.Secondary);
    }
    async function handlePaidButton(interaction) {
        if (!core.isInvoiceStaff(interaction.member)) return interaction.reply({ content: '❌ Hanya Owner dan Handler.', flags: MessageFlags.Ephemeral });
        const id = interaction.customId.replace('vx_paid_', '');
        const msg = interaction.message;
        let rec = await InvoiceRecord.findOne({ messageId: id }).lean();
        if (!rec) {
            // invoice lama (dibuat sebelum fitur ini) -> buat datanya dulu
            const total = totalFromEmbed(msg?.embeds?.[0]);
            const robux = parseInt(String((msg?.embeds?.[0]?.fields || []).find(f => f.name.includes('Jumlah Robux'))?.value || '').replace(/[^\d]/g, ''), 10) || 0;
            await InvoiceRecord.create({ messageId: id, channelId: interaction.channel.id, robux, price: total, total, status: 'open' }).catch(() => {});
            rec = await InvoiceRecord.findOne({ messageId: id }).lean();
        }
        if (!rec || !['open', 'waiting'].includes(rec.status)) return interaction.reply({ content: rec?.status === 'paid' ? '✅ Sudah ditandai dibayar.' : '❌ Invoice ini sudah selesai / dibatalkan.', flags: MessageFlags.Ephemeral });
        await InvoiceRecord.updateOne({ _id: rec._id }, { $set: { status: 'paid', paidAt: new Date(), paidBy: interaction.user.id } });
        verHold.delete(interaction.channel.id); // invoice ini memang sudah dibayar -> boleh langsung "-ver"
        syncVerName(interaction.channel.id).catch(() => {}); // tiket ditandai "-ver" (dicoba lagi otomatis kalau tertahan Discord)
        const done = /^✅/.test(msg?.embeds?.[0]?.footer?.text || '');
        const components = (msg?.components || []).map(row => {
            const r = ActionRowBuilder.from(row);
            r.components.forEach(b => { if (b.data.custom_id === interaction.customId) b.setDisabled(true).setLabel('💳 Dibayar ✓'); });
            return r;
        });
        await interaction.update({
            embeds: done ? msg.embeds : [EmbedBuilder.from(msg.embeds[0]).setColor(0x5865F2).setFooter({ text: `💳 Pembayaran diterima — menunggu Robux dikirim • VibeBlox Invoice` })],
            components
        });
        scheduleVerifPanel();
        return null;
    }

    // ---------------- Antrean "Sudah Bayar" ----------------
    function isImage(att) {
        return (att.contentType || '').startsWith('image/') || IMAGE_EXT.test(att.name || '') || IMAGE_EXT.test(att.url || '');
    }
    let newProofCount = 0;
    let onWaitingCb = null;
    const setOnWaiting = (fn) => { onWaitingCb = fn; };
    let planButtonFn = null;
    const setPlanButton = (fn) => { planButtonFn = fn; };
    async function markWaiting(rec, message) {
        const upd = await InvoiceRecord.findOneAndUpdate(
            { _id: rec._id, status: 'open' },
            { $set: { status: 'waiting', proofAt: message.createdAt, proofMessageId: message.id, proofUrl: message.url } },
            { returnDocument: 'after' }
        ).lean();
        if (!upd) return false;
        if (onWaitingCb) Promise.resolve(onWaitingCb(upd, message.channel)).catch(() => {});
        // Invoice TIDAK diubah: gambar dari pembeli belum tentu bukti bayar (bisa saja pertanyaan),
        // jadi cukup masuk daftar di #verifikasi-pembayaran untuk dicek staf.
        return true;
    }
    async function onTicketMessage(message) {
        if (!core.isOn('antrean_bayar') || !message.guild || message.author?.bot) return;
        if (!h.TICKET_CATEGORY_IDS.includes(message.channel?.parentId)) return;
        const images = [...(message.attachments?.values?.() || [])].filter(isImage);
        if (!images.length) return;
        if (core.isStaff(message.member)) return;
        const open = await InvoiceRecord.find({ channelId: message.channel.id, status: 'open' }).lean();
        if (!open.length) {
            const cancelled = await InvoiceRecord.findOne({ channelId: message.channel.id, status: 'cancelled', closedAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } }).lean();
            if (cancelled) {
                core.sendTo(CFG.CHANNEL_VERIFIKASI, { content: `⚠️ Ada gambar (kemungkinan bukti bayar) di <#${message.channel.id}> untuk invoice yang **sudah dibatalkan** (Rp ${fmt(cancelled.total)}). Mohon dicek. ${message.url}` }).catch(() => {});
            }
            return;
        }
        let changed = false;
        for (const rec of open) if (await markWaiting(rec, message)) changed = true;
        if (changed) {
            newProofCount++;
            core.stat('bukti_bayar');
            scheduleVerifPanel();
        }
    }

    let panelTimer = null;
    function scheduleVerifPanel() {
        if (panelTimer) clearTimeout(panelTimer);
        panelTimer = setTimeout(() => { panelTimer = null; rebuildVerifPanel().catch(e => console.error('[BAYAR] Panel verifikasi gagal:', e.message)); }, 3000);
    }
    let panelBusy = false;
    async function rebuildVerifPanel() {
        if (panelBusy) { scheduleVerifPanel(); return; }
        panelBusy = true;
        try {
            // 🟡 menunggu dicek -> ✅ sudah dibayar (tetap tampil sampai invoice di-Done / dibatalkan)
            const waiting = await InvoiceRecord.find({ status: 'waiting' }).sort({ proofAt: 1 }).lean();
            const paid = await InvoiceRecord.find({ status: 'paid' }).sort({ paidAt: 1 }).lean();
            const bukti = (r) => (r.proofUrl ? ` · [bukti](${r.proofUrl})` : '');
            const lines = [
                ...waiting.map(r => `🟡 <#${r.channelId}> · **Rp ${fmt(r.total)}**\n└ ${r.kodeUnik ? `kode ${r.kodeUnik} · ` : ''}<@${r.buyerId}> · <t:${core.ts(r.proofAt)}:R>${bukti(r)}`),
                ...paid.map(r => `✅ <#${r.channelId}> · **Rp ${fmt(r.total)}** · **Dibayar**\n└ ${r.buyerId ? `<@${r.buyerId}> · ` : ''}<t:${core.ts(r.paidAt || new Date())}:R>`)
            ];
            // Daftar TIDAK dipotong: kalau satu pesan penuh, lanjut ke pesan berikutnya (lanjutan 2, 3, …)
            const chunks = [];
            let cur = '';
            for (const l of lines) {
                if (cur && cur.length + l.length + 2 > 3800) { chunks.push(cur); cur = ''; }
                cur += (cur ? '\n\n' : '') + l;
            }
            if (cur || !chunks.length) chunks.push(cur);
            const color = waiting.length ? 0xFEE75C : 0x57F287;
            const embeds = chunks.map((d, i) => {
                const e = new EmbedBuilder().setColor(color)
                    .setTitle(i === 0 ? `🟡 Menunggu Verifikasi (${waiting.length}) · ✅ Dibayar (${paid.length})` : `↪️ Lanjutan ${i + 1}/${chunks.length}`)
                    .setDescription(d || '✅ Tidak ada pembayaran yang perlu dicek.');
                if (i === chunks.length - 1) e.setTimestamp();
                return e;
            });
            const state = (await core.getState('verif_panel')) || {};
            const ids = state.messageIds || (state.messageId ? [state.messageId] : []);
            const ch = await client.channels.fetch(CFG.CHANNEL_VERIFIKASI).catch(() => null);
            if (!ch) return;
            const newIds = [];
            for (let i = 0; i < embeds.length; i++) {
                let ok = false;
                if (ids[i]) {
                    try { await ch.messages.edit(ids[i], { embeds: [embeds[i]] }); ok = true; newIds.push(ids[i]); }
                    catch (e) { if (e?.code !== 10008) throw e; }
                }
                if (!ok) { const m = await ch.send({ embeds: [embeds[i]] }); newIds.push(m.id); }
            }
            for (const extra of ids.slice(embeds.length)) await ch.messages.delete(extra).catch(() => {}); // daftar memendek
            await core.setState('verif_panel', { messageId: newIds[0], messageIds: newIds });
            if (!waiting.length && !paid.length) await clearPing(ch);
        } finally { panelBusy = false; }
    }
    // Semua pembayaran sudah diverifikasi -> pesan ping lama dihapus supaya tidak membingungkan
    async function clearPing(ch) {
        const prev = await core.getState('verif_ping');
        if (!prev?.messageId) return;
        await ch.messages.delete(prev.messageId).catch(() => {});
        await core.setState('verif_ping', { messageId: null });
    }
    // Tidak ada ping lagi: daftar di #verifikasi-pembayaran sudah diperbarui realtime.
    // (Gambar dari pembeli belum tentu bukti bayar, jadi tidak perlu memanggil staf.)
    // Sisa pesan ping versi lama dibersihkan sekali.
    async function flushPing() {
        newProofCount = 0;
        const prev = await core.getState('verif_ping').catch(() => null);
        if (!prev?.messageId) return;
        const ch = await client.channels.fetch(CFG.CHANNEL_VERIFIKASI).catch(() => null);
        if (ch) await ch.messages.delete(prev.messageId).catch(() => {});
        await core.setState('verif_ping', { messageId: null });
    }

    // Saat bot nyala: cari bukti bayar yang dikirim selama bot mati
    async function catchUpProofs() {
        if (!core.isOn('antrean_bayar')) return;
        const open = await InvoiceRecord.find({ status: 'open', messageId: { $not: /^tmp:/ } }).lean().catch(() => []);
        let found = 0;
        for (const rec of open) {
            try {
                const ch = await client.channels.fetch(rec.channelId).catch(() => null);
                if (!ch) continue;
                const msgs = await ch.messages.fetch({ after: rec.messageId, limit: 50, cache: false });
                const sorted = [...msgs.values()].sort((a, b) => a.createdTimestamp - b.createdTimestamp);
                for (const m of sorted) {
                    if (m.author.bot || ![...m.attachments.values()].some(isImage)) continue;
                    const member = m.member || await ch.guild.members.fetch(m.author.id).catch(() => null);
                    if (core.isStaff(member)) continue;
                    if (await markWaiting(rec, m)) { found++; break; }
                }
                await new Promise(r => setTimeout(r, 800));
            } catch (e) { /* lanjut tiket lain */ }
        }
        if (found) { newProofCount += found; scheduleVerifPanel(); console.log(`✅ [BAYAR] ${found} bukti bayar susulan masuk antrean.`); }
    }
    // Bersihkan data invoice yang pesannya sudah hilang (dihapus saat bot mati)
    async function cleanupStale() {
        const list = await InvoiceRecord.find({ status: { $in: ['open', 'waiting', 'paid'] }, updatedAt: { $lt: new Date(Date.now() - 2 * 60 * 60 * 1000) } }).limit(50).lean().catch(() => []);
        for (const rec of list) {
            if (rec.messageId.startsWith('tmp:')) { await closeRecord(rec.messageId, 'cancelled'); continue; }
            let gone = false;
            const ch = await client.channels.fetch(rec.channelId).catch(e => { if (e?.code === 10003) gone = true; return null; });
            if (ch) await ch.messages.fetch(rec.messageId).catch(e => { if (e?.code === 10008) gone = true; });
            if (gone) {
                await closeRecord(rec.messageId, 'cancelled');
                if (ch) syncFormWithInvoices(ch).catch(() => {}); // form Support ikut (invoice hilang)
            } else await InvoiceRecord.updateOne({ _id: rec._id }, { $set: { updatedAt: new Date() } }).catch(() => {});
            await new Promise(r => setTimeout(r, 500));
        }
    }

    // ---------------- Draft invoice ----------------
    async function priceFor(type, robux, customTotal) {
        if (!TYPE_LABEL[type]) return { error: `Tipe \`${type}\` tidak dikenal.` };
        if (!Number.isInteger(robux) || robux <= 0) return { error: 'Jumlah Robux belum valid.' };
        const rateData = await RobuxRate.findOne({ type }).lean();
        if (!rateData) return { error: 'Rate untuk tipe ini belum diatur.' };
        if (type === 'vilog' && robux % 500 !== 0) return { error: 'Untuk Vilog, jumlah Robux harus kelipatan 500.' };
        let price, detail;
        if (type === 'vilog') { const k = robux / 500; price = k * rateData.rate; detail = `${k}x Rp ${fmt(rateData.rate)} (per 500 Robux)`; }
        else { price = rateData.rate * robux; detail = `Rp ${fmt(rateData.rate)} × ${fmt(robux)} Robux`; }
        if (customTotal && customTotal > 0) { price = customTotal; detail = `Harga khusus (diatur staf): Rp ${fmt(customTotal)}`; }
        return { price, detail };
    }
    // Jumlah Robux dari pembeli bisa ditulis macam-macam:
    //   "1000" "1.000" "1,000" "1k" "1.5k" "2rb" "1 ribu" "500 R$" "109 + 119" "2x500" "500 + 1.2k"
    function parseRobuxTerm(term) {
        let t = term.replace(/r\$|robux|rbx/g, '');
        let mult = 1;
        const suf = t.match(/^(.*?)(k|rb|ribu|jt|juta)$/);
        if (suf) { t = suf[1]; mult = /^(jt|juta)$/.test(suf[2]) ? 1e6 : 1000; }
        if (!/^\d[\d.,]*$/.test(t)) return NaN;
        // tanpa k/rb: "1.000" / "1,000" / "1.000.000" = pemisah ribuan
        if (mult === 1 && /^\d{1,3}([.,]\d{3})+$/.test(t)) return parseInt(t.replace(/[.,]/g, ''), 10);
        // selain itu: angka biasa atau desimal ("1.5k", "2,5rb")
        const m = t.match(/^(\d+)(?:[.,](\d+))?$/);
        if (!m) return NaN;
        return Math.round(parseFloat(`${m[1]}.${m[2] || 0}`) * mult);
    }
    function parseRobux(raw) {
        const s = String(raw || '').toLowerCase().replace(/\s+/g, '');
        if (!s) return 0;
        let total = 0;
        for (const part of s.split(/\+|&|dan/).filter(Boolean)) {
            const factors = part.split(/[x×*]/).filter(Boolean);
            if (!factors.length) continue;
            let v = 1;
            for (const f of factors) { const n = parseRobuxTerm(f); if (!Number.isFinite(n)) { v = NaN; break; } v *= n; }
            if (!Number.isFinite(v)) {
                // tidak terbaca rapi -> ambil angkanya saja (perilaku lama)
                const n = parseInt(part.replace(/[^\d]/g, ''), 10);
                v = Number.isFinite(n) ? n : 0;
            }
            total += v;
        }
        return Math.max(0, Math.round(total));
    }
    // Versi KETAT untuk form tiket Community: setiap bagian harus angka yang jelas
    // ("1000", "1.000", "1,000 robux", "1k", "1k rbx", "1.5k", "2rb", "109 + 119"). Tidak jelas -> null.
    function parseRobuxStrict(raw) {
        const s = String(raw || '').toLowerCase().replace(/\s+/g, '').replace(/robux|rbx|r\$/g, '');
        if (!s || !/\d/.test(s)) return null;
        let total = 0;
        for (const part of s.split(/\+|&|dan/)) {
            if (!part) return null;
            let v = 1;
            for (const f of part.split(/[x×*]/)) {
                if (!f) return null;
                const n = parseRobuxTerm(f);
                if (!Number.isFinite(n)) return null;
                v *= n;
            }
            total += v;
        }
        total = Math.round(total);
        return total > 0 ? total : null;
    }
    // Teks "Jumlah Robux" di form tiket: kalau ditulis tidak biasa, tampilkan juga hasil hitungnya
    function robuxFormText(raw) {
        const txt = String(raw || '').trim();
        const n = parseRobux(txt);
        const plain = /^\d{1,3}([.,]\d{3})*$|^\d+$/.test(txt.replace(/\s*(r\$|robux)$/i, ''));
        if (!n || plain) return `**${txt} R$**`;
        return `${txt.replace(/\s*(r\$|robux)$/i, '')} = **${fmt(n)} R$**`;
    }

    async function draftPayload(draft) {
        const p = await priceFor(draft.type, draft.robux, draft.customTotal);
        const embed = new EmbedBuilder().setColor(0x99AAB5).setTitle('📝 Draft Pesanan (belum ditagih)') // JANGAN pakai kata "invoice" di judul: auto-close menganggap judul ber-"invoice" sebagai tagihan aktif
            .addFields(
                { name: '👤 Pembeli', value: `<@${draft.buyerId}>`, inline: true },
                { name: '📦 Tipe', value: `**${TYPE_LABEL[draft.type] || draft.type}**`, inline: true },
                { name: '💎 Jumlah Robux', value: `**${fmt(draft.robux)} R$**`, inline: true },
                { name: '📝 Perhitungan', value: p.error ? `⚠️ ${p.error}` : p.detail, inline: false },
                { name: '💰 Perkiraan Total', value: p.error ? '-' : `**Rp ${fmt(p.price)}**${core.isOn('kode_unik') ? ' + kode unik' : ''}`, inline: false }
            )
            .setFooter({ text: 'Belum perlu bayar — tunggu invoice dari staf' });
        if (draft.used) {
            embed.setColor(0x57F287).setTitle('📝 Draft Pesanan — ✅ sudah ditagih');
            return { embeds: [embed], components: [] };
        }
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`vx_dr_ok_${draft.channelId}`).setLabel('✅ Buat Invoice').setStyle(ButtonStyle.Success).setDisabled(!!p.error),
            new ButtonBuilder().setCustomId(`vx_dr_edit_${draft.channelId}`).setLabel('✏️ Ubah (Staf)').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`vx_dr_buyer_${draft.channelId}`).setLabel('📝 Ubah Pesanan').setStyle(ButtonStyle.Secondary)
        );
        return { embeds: [embed], components: [row] };
    }
    async function refreshDraftMessage(draft, channel) {
        if (!draft?.messageId) return;
        const ch = channel || await client.channels.fetch(draft.channelId).catch(() => null);
        if (!ch) return;
        await ch.messages.edit(draft.messageId, await draftPayload(draft)).catch(() => {});
    }
    async function createDraft(channel, interaction, ticketType) {
        if (!core.isOn('draft_invoice')) return;
        const type = DRAFT_TYPE[ticketType];
        if (!type) return;
        let robux = 0;
        try { robux = parseRobux(interaction.fields.getTextInputValue('jml_robux')); } catch (e) {}
        try {
            const draft = await InvoiceDraft.findOneAndUpdate(
                { channelId: channel.id },
                { $setOnInsert: { channelId: channel.id, buyerId: interaction.user.id, type, robux, used: false } },
                { upsert: true, returnDocument: 'after' }
            ).lean();
            if (!draft || draft.messageId) return;
            const sent = await h.discordRetry(async () => channel.send(await draftPayload(draft)));
            await InvoiceDraft.updateOne({ channelId: channel.id }, { $set: { messageId: sent.id } });
        } catch (e) { console.error('[DRAFT] Gagal membuat draft invoice:', e.message); }
    }
    async function markDraftUsed(channelId, by = null) {
        const d = await InvoiceDraft.findOneAndUpdate({ channelId, used: false }, { $set: { used: true, usedBy: by } }, { returnDocument: 'after' }).lean();
        if (d) await refreshDraftMessage(d);
    }

    // Membuat invoice dari draft (SAMA dengan /invoice: tampilan, tombol, panel stock, tag pembeli)
    // Invoice dikirim SEKALI JALAN (embed + tombol bersamaan) lewat balasan interaksi yang sudah di-defer,
    // sama seperti /invoice -> tombol tidak telat / hilang karena menunggu edit.
    async function createInvoiceFromDraft(interaction, draft) {
        const channel = interaction.channel;
        const p = await priceFor(draft.type, draft.robux, draft.customTotal);
        if (p.error) return { error: p.error };
        let msgId;
        try { msgId = (await h.discordRetry(() => interaction.fetchReply())).id; }
        catch (e) { return { error: 'Gangguan koneksi Discord, invoice dibatalkan. Coba lagi.' }; }
        const msg = { id: msgId };
        holdVer(channel.id);
        if (nameForNewInvoice(channel.name) !== channel.name) channel.setName(nameForNewInvoice(channel.name)).catch(() => {}); // invoice baru: lepas -done & -ver

        const embed = new EmbedBuilder().setColor(0xFF0000).setTitle('🧾 Invoice VibeBlox')
            .addFields(
                { name: '👤 Pembeli', value: `<@${draft.buyerId}>`, inline: true },
                { name: '📦 Tipe', value: `**${TYPE_LABEL[draft.type]}**`, inline: true },
                { name: '<:robux:1497884445494087752> Jumlah Robux', value: `**${fmt(draft.robux)} R$**`, inline: true },
                { name: '📝 Perhitungan', value: p.detail, inline: false },
                { name: '💰 Total Bayar', value: `**Rp ${fmt(p.price)}**`, inline: false }
            )
            .setFooter({ text: '⏳ Belum Selesai • VibeBlox Invoice' })
            .setTimestamp();

        const pay = await prepareInvoice({ messageId: msg.id, channel, buyerId: draft.buyerId, type: draft.type, robux: draft.robux, price: p.price });
        applyKodeToEmbed(embed, p.price, pay.kode);
        const row1 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`inv_bca_${msg.id}`).setLabel('BCA').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_qris_${msg.id}`).setLabel('QRIS').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_dana_${msg.id}`).setLabel('DANA').setStyle(ButtonStyle.Secondary),
            new ButtonBuilder().setCustomId(`inv_gopay_${msg.id}`).setLabel('GOPAY').setStyle(ButtonStyle.Secondary)
        );
        const row2 = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`inv_cancel_${msg.id}`).setLabel('❌ Close').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`inv_done_${draft.type}_${msg.id}`).setLabel('✅ Done').setStyle(ButtonStyle.Success),
            paidButton(msg.id),
            ...(draft.type === 'community' && planButtonFn ? [planButtonFn(msg.id)] : [])
        );
        try {
            await h.discordRetry(() => interaction.editReply({ content: null, embeds: [embed], components: [row1, row2] }));
        } catch (e) {
            await closeRecord(msg.id, 'cancelled');
            return { error: 'Gangguan koneksi Discord, invoice dibatalkan. Coba lagi.' };
        }
        h.autoCloseDisarm(channel.id, 'ada invoice baru').catch(() => {});
        channel.send({
            content: `🔔 <@${draft.buyerId}> invoice kamu sudah dibuat! Silakan cek detail di atas & lakukan pembayaran sesuai **Total Bayar**.`,
            reply: { messageReference: msg.id, failIfNotExists: false },
            allowedMentions: { users: [draft.buyerId], repliedUser: false }
        }).catch(() => {});
        if (draft.type === 'community') {
            try {
                await InvoiceTracker.create({ messageId: msg.id, channelId: channel.id, channelName: channel.name, amount: draft.robux, createdBy: interaction.user.id });
                h.schedulePanelStockUpdate();
            } catch (e) { console.error('[DRAFT] Gagal catat InvoiceTracker:', e.message); }
        }
        core.stat('invoice_dibuat');
        syncFormWithInvoices(channel).catch(() => {});
        const warning = draft.type === 'community' ? await stok.invoiceStockWarning(channel, draft.robux) : null;
        return { ok: true, messageId: msg.id, warning };
    }

    async function handleDraftButton(interaction) {
        const parts = interaction.customId.split('_'); // vx_dr_<aksi>_<channelId>
        const action = parts[2];
        const channelId = parts[3];
        const draft = await InvoiceDraft.findOne({ channelId }).lean();
        if (!draft) return interaction.reply({ content: '❌ Draft tidak ditemukan.', flags: MessageFlags.Ephemeral });
        if (draft.used) return interaction.reply({ content: '✅ Invoice untuk draft ini sudah dibuat.', flags: MessageFlags.Ephemeral });

        if (action === 'ok') {
            if (!core.isInvoiceStaff(interaction.member)) return interaction.reply({ content: '❌ Hanya Owner dan Handler yang bisa membuat invoice.', flags: MessageFlags.Ephemeral });
            const claimed = await InvoiceDraft.findOneAndUpdate({ channelId, used: false }, { $set: { used: true, usedBy: interaction.user.id } }, { returnDocument: 'after' }).lean();
            if (!claimed) return interaction.reply({ content: '✅ Invoice sudah dibuat oleh staf lain.', flags: MessageFlags.Ephemeral });
            await interaction.deferReply(); // balasan ini nanti BERUBAH menjadi invoice-nya (sekali kirim, langsung bertombol)
            let res;
            try { res = await createInvoiceFromDraft(interaction, claimed); }
            catch (e) { res = { error: e.message }; }
            if (res.error) {
                await InvoiceDraft.updateOne({ channelId }, { $set: { used: false, usedBy: null } });
                await interaction.deleteReply().catch(() => {});
                return interaction.followUp({ content: `❌ ${res.error}`, flags: MessageFlags.Ephemeral }).catch(() => {});
            }
            await refreshDraftMessage(claimed, interaction.channel);
            if (res.warning) interaction.followUp({ content: res.warning, flags: MessageFlags.Ephemeral }).catch(() => {});
            return;
        }
        if (action === 'edit') {
            if (!core.isInvoiceStaff(interaction.member)) return interaction.reply({ content: '❌ Khusus Owner dan Handler.', flags: MessageFlags.Ephemeral });
            const modal = new ModalBuilder().setCustomId(`vx_drm_${channelId}`).setTitle('Ubah Draft Pesanan');
            modal.addComponents(
                new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('tipe').setLabel('Tipe (community/plus/vilog/gig/gamepass)').setStyle(TextInputStyle.Short).setRequired(true).setValue(draft.type).setPlaceholder(TYPE_HELP)),
                new ActionRowBuilder().addComponents((() => { const t = new TextInputBuilder().setCustomId('jumlah').setLabel('Jumlah Robux').setStyle(TextInputStyle.Short).setRequired(true); if (draft.robux) t.setValue(String(draft.robux)); return t; })()),
                new ActionRowBuilder().addComponents((() => { const t = new TextInputBuilder().setCustomId('harga').setLabel('Harga total khusus (kosong = pakai rate)').setStyle(TextInputStyle.Short).setRequired(false); if (draft.customTotal) t.setValue(String(draft.customTotal)); return t; })())
            );
            return interaction.showModal(modal);
        }
        if (action === 'buyer') {
            const ticket = await Ticket.findOne({ channelId }).lean();
            const isOwner = ticket?.creatorId === interaction.user.id;
            if (!isOwner && !core.isStaff(interaction.member)) return interaction.reply({ content: '❌ Hanya pembuat tiket yang bisa mengubah pesanan.', flags: MessageFlags.Ephemeral });
            const modal = new ModalBuilder().setCustomId(`vx_drb_${channelId}`).setTitle('Ubah Pesanan');
            const rows = [];
            if (['community', 'robux_plus', 'vilog', 'gig'].includes(ticket?.ticketType)) {
                const input = new TextInputBuilder().setCustomId('username').setLabel('Username Roblox').setStyle(TextInputStyle.Short).setRequired(true);
                if (ticket.robloxUsername) input.setValue(ticket.robloxUsername);
                rows.push(new ActionRowBuilder().addComponents(input));
            }
            const jml = new TextInputBuilder().setCustomId('jumlah').setLabel('Jumlah Robux').setStyle(TextInputStyle.Short).setRequired(true);
            if (draft.robux) jml.setValue(String(draft.robux));
            rows.push(new ActionRowBuilder().addComponents(jml));
            modal.addComponents(...rows);
            return interaction.showModal(modal);
        }
        return interaction.reply({ content: '❌ Aksi tidak dikenal.', flags: MessageFlags.Ephemeral });
    }

    async function handleDraftModal(interaction) {
        const isStaffModal = interaction.customId.startsWith('vx_drm_');
        const channelId = interaction.customId.slice(7);
        const draft = await InvoiceDraft.findOne({ channelId }).lean();
        if (!draft || draft.used) return interaction.reply({ content: '❌ Draft sudah tidak bisa diubah (invoice sudah dibuat).', flags: MessageFlags.Ephemeral });
        const robux = parseRobux(interaction.fields.getTextInputValue('jumlah'));
        if (!robux) return interaction.reply({ content: '❌ Jumlah Robux tidak valid.', flags: MessageFlags.Ephemeral });

        if (isStaffModal) {
            if (!core.isInvoiceStaff(interaction.member)) return interaction.reply({ content: '❌ Khusus Owner dan Handler.', flags: MessageFlags.Ephemeral });
            const type = parseType(interaction.fields.getTextInputValue('tipe'));
            if (!type) return interaction.reply({ content: '❌ Tipe tidak dikenal. Ketik salah satu:\n• `community`\n• `plus` (Robux Send Username)\n• `vilog`\n• `gig` (Gift In-Game)\n• `gamepass` atau `after` (Gamepass After)\n• `before` (Gamepass Before)', flags: MessageFlags.Ephemeral });
            const hargaRaw = interaction.fields.getTextInputValue('harga') || '';
            const customTotal = hargaRaw.trim() ? parseInt(hargaRaw.replace(/[^\d]/g, ''), 10) || null : null;
            const updated = await InvoiceDraft.findOneAndUpdate({ channelId, used: false }, { $set: { type, robux, customTotal } }, { returnDocument: 'after' }).lean();
            if (!updated) return interaction.reply({ content: '❌ Draft sudah dipakai.', flags: MessageFlags.Ephemeral });
            await refreshDraftMessage(updated, interaction.channel);
            await updateFormFields(interaction.channel, null, robux);
            return interaction.reply({ content: '✅ Draft & form tiket diperbarui.', flags: MessageFlags.Ephemeral });
        }

        // Pembeli mengubah pesanan sendiri (hanya selama invoice belum dibuat)
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const ticket = await Ticket.findOne({ channelId });
        let newUsername = null;
        let usernameChanged = false;
        try { newUsername = interaction.fields.getTextInputValue('username').trim(); } catch (e) {}
        if (newUsername && ticket) {
            const normName = eligible.norm(newUsername);
            usernameChanged = normName !== ticket.robloxUsername;
            if (ticket.ticketType === 'community' && core.isOn('batas_username') && normName !== ticket.robloxUsername) {
                const other = await Ticket.findOne({ ticketType: 'community', robloxUsername: normName, channelId: { $ne: channelId } }).lean();
                if (other) return interaction.editReply({ content: `❌ Username \`${newUsername}\` sudah punya tiket Community aktif: <#${other.channelId}>.` });
            }
            ticket.robloxUsername = normName;
            await ticket.save();
        }
        const updated = await InvoiceDraft.findOneAndUpdate({ channelId, used: false }, { $set: { robux } }, { returnDocument: 'after' }).lean();
        if (!updated) return interaction.editReply({ content: '❌ Invoice sudah dibuat, hubungi staf untuk perubahan.' });
        await updateFormFields(interaction.channel, newUsername, robux);
        await refreshDraftMessage(updated, interaction.channel);
        // cek eligible ulang HANYA kalau username diganti (ubah jumlah Robux saja -> tidak dikirim lagi)
        if (usernameChanged && ticket?.ticketType === 'community') {
            eligible.setChannelUsername(channelId, newUsername);
            eligible.postEligibility(interaction.channel, { username: newUsername }).catch(() => {});
        }
        return interaction.editReply({ content: '✅ Pesanan diperbarui. Staf akan mengecek sebelum invoice dibuat.' });
    }

    async function fetchFormMessage(channel) {
        const messages = await channel.messages.fetch({ limit: 5, after: channel.id });
        return messages.find(m => m.author.id === client.user.id && m.embeds[0]?.title?.startsWith('🎫 Order Tiket')) || null;
    }
    async function updateFormFields(channel, username, robux, robuxText = null) {
        try {
            await core.formLock(channel.id, async () => {
                const formMsg = await fetchFormMessage(channel);
                if (!formMsg) return;
                const fields = formMsg.embeds[0].fields.map(f => {
                    if (username && f.name.includes('Username Roblox')) return { name: f.name, value: `\`${username}\``, inline: f.inline };
                    if ((robux || robuxText) && f.name.includes('Jumlah Robux')) return { name: f.name, value: robuxText || `**${fmt(robux)} R$**`, inline: f.inline };
                    return f;
                });
                await formMsg.edit({ embeds: [EmbedBuilder.from(formMsg.embeds[0]).setFields(fields)] });
            });
        } catch (e) { /* tampilan saja */ }
    }

    // ---------------- Support Ticket: form ikut kategori invoice di tiket ----------------
    // Sumber kebenaran = data invoice (yang tidak dibatalkan). Dihitung ulang penuh setiap kali, jadi
    // 2 invoice / beberapa kategori / invoice dibatalkan selalu menghasilkan form yang benar.
    const SUPPORT_TITLE = '🎫 Order Tiket: 🛟 Support Ticket';
    const INV_LABEL = { community: '💎 Robux Community', robux_plus: '🏷️ Robux Send Plus', vilog: '💳 Robux Vilog', gamepass_after: '💰 Robux Gamepass (After)', gamepass_before: '💰 Robux Gamepass (Before)', gig: '🎁 Gift In-Game' };
    const invLabel = (t) => INV_LABEL[t] || `🧾 ${TYPE_LABEL[t] || 'Lainnya'}`;
    function buildSupportForm(oldEmbed, recs) {
        const groups = new Map(); // tipe -> { robux, count } (urut invoice pertama)
        for (const r of [...recs].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))) {
            const k = r.type || 'lainnya';
            const g = groups.get(k) || { robux: 0, count: 0 };
            g.robux += r.robux || 0; g.count++;
            groups.set(k, g);
        }
        const old = oldEmbed.fields || [];
        const isOrder = (f) => f.name.includes('Jumlah Robux');
        const isStatus = (f) => f.name.includes('Status Tiket'); // claim, selalu paling bawah
        const userF = old.filter(f => f.name.includes('Username Roblox'));
        const otherF = old.filter(f => !isOrder(f) && !isStatus(f) && !f.name.includes('Username Roblox'));
        const statusF = old.filter(isStatus);
        const order = [];
        let title = SUPPORT_TITLE;
        if (groups.size === 1) {
            const [[t, g]] = [...groups];
            title = `🎫 Order Tiket: ${invLabel(t)}`;
            order.push({ name: '💰 Jumlah Robux', value: `**${fmt(g.robux)} R$**${g.count > 1 ? `\n-# total dari ${g.count} invoice` : ''}`, inline: true });
        } else if (groups.size > 1) {
            title = `🎫 Order Tiket: ${[...groups.keys()].map(invLabel).join(' + ')}`.slice(0, 256);
            const lines = [...groups].map(([t, g]) => `${invLabel(t)}: **${fmt(g.robux)} R$**${g.count > 1 ? ` (${g.count} invoice)` : ''}`);
            order.push({ name: '💰 Jumlah Robux', value: lines.join('\n').slice(0, 1024), inline: false });
        }
        const e = EmbedBuilder.from(oldEmbed).setTitle(title).setFields([...userF, ...order, ...otherF, ...statusF]);
        if (groups.size) e.setFooter({ text: '🛟 Dibuka sebagai Support Ticket • form mengikuti invoice' });
        else e.setFooter(null);
        return e;
    }
    async function syncSupportForm(channel) {
        return core.formLock(channel.id, async () => {
            // dibaca DI DALAM antrean -> selalu data terbaru (invoice yang dibuat/dibatalkan bersamaan tetap benar)
            const recs = await InvoiceRecord.find({ channelId: channel.id, status: { $in: ['open', 'waiting', 'paid', 'done'] }, messageId: { $not: /^tmp:/ } }).lean();
            const formMsg = await fetchFormMessage(channel);
            if (!formMsg) return;
            const next = buildSupportForm(formMsg.embeds[0], recs);
            const cur = formMsg.embeds[0];
            const same = cur.title === next.data.title && (cur.footer?.text || null) === (next.data.footer?.text || null)
                && JSON.stringify((cur.fields || []).map(f => [f.name, f.value, !!f.inline])) === JSON.stringify((next.data.fields || []).map(f => [f.name, f.value, !!f.inline]));
            if (same) return; // tidak ada perubahan -> tidak edit (hemat batas Discord)
            await formMsg.edit({ embeds: [next] });
        });
    }

    // Form tiket mengikuti invoice: "Jumlah Robux" = total invoice yang masih berlaku di tiket ini
    let onRobuxChanged = null; // diisi fitur War
    function setOnRobuxChanged(fn) { onRobuxChanged = fn; }
    async function syncFormWithInvoices(channel) {
        try {
            const ticket = await Ticket.findOne({ channelId: channel.id }).select('ticketType').lean().catch(() => null);
            if (ticket?.ticketType === 'support') return await syncSupportForm(channel);
            const recs = await InvoiceRecord.find({ channelId: channel.id, status: { $in: ['open', 'waiting', 'paid', 'done'] }, messageId: { $not: /^tmp:/ } }).lean();
            if (!recs.length) return;
            const total = recs.reduce((s2, r) => s2 + (r.robux || 0), 0);
            if (!total) return;
            if (onRobuxChanged) onRobuxChanged(channel.id, total); // War: hitungan ikut jumlah invoice
            const text = recs.length === 1 ? `**${fmt(total)} R$**` : `**${fmt(total)} R$**\n-# total dari ${recs.length} invoice`;
            await updateFormFields(channel, null, null, text);
        } catch (e) { /* tampilan saja */ }
    }

    // Dipanggil setelah /editform berhasil
    async function onFormEdited(channel, { username, robux }) {
        try {
            if (username) {
                const ticket = await Ticket.findOne({ channelId: channel.id });
                const changed = !!ticket && eligible.norm(username) !== ticket.robloxUsername;
                if (ticket && changed) { ticket.robloxUsername = eligible.norm(username); await ticket.save(); }
                if (ticket?.ticketType === 'community') eligible.setChannelUsername(channel.id, username);
                if (changed && ticket?.ticketType === 'community') eligible.postEligibility(channel, { username }).catch(() => {});
            }
            if (robux) {
                // War: belum ada invoice di tiket ini -> hitungan War ikut jumlah form yang baru
                const hasInv = await InvoiceRecord.exists({ channelId: channel.id, status: { $in: ['open', 'waiting', 'paid', 'done'] } }).catch(() => null);
                const n = parseRobux(robux);
                if (!hasInv && n && onRobuxChanged) onRobuxChanged(channel.id, n);
                const d = await InvoiceDraft.findOneAndUpdate({ channelId: channel.id, used: false }, { $set: { robux } }, { returnDocument: 'after' }).lean();
                if (d) await refreshDraftMessage(d, channel);
            }
        } catch (e) { console.error('[DRAFT] Sinkron editform gagal:', e.message); }
    }

    async function onChannelDelete(channelId) {
        const res = await InvoiceRecord.updateMany({ channelId, status: { $in: ['open', 'waiting', 'paid'] } }, { $set: { status: 'cancelled', codeActive: false, closedAt: new Date() } }).catch(() => null);
        await InvoiceDraft.deleteOne({ channelId }).catch(() => {});
        if (res?.modifiedCount) scheduleVerifPanel();
    }
    async function onMessageDelete(messageId) {
        const rec = await InvoiceRecord.findOne({ messageId, status: { $in: ['open', 'waiting', 'paid'] } }).lean().catch(() => null);
        if (rec) await onInvoiceCancelled(messageId);
        await InvoiceDraft.updateOne({ messageId }, { $set: { messageId: null } }).catch(() => {});
    }

    function start() {
        setTimeout(() => sweepVerNames().catch(() => {}), 45 * 1000);
        setInterval(() => sweepVerNames().catch(() => {}), +process.env.VER_SWEEP_MS || 2 * 60 * 1000);
        loadQrisActive();
        const qt = setInterval(() => { if (qrisLoaded) clearInterval(qt); else loadQrisActive(); }, 30 * 1000);
        setTimeout(() => { catchUpProofs().catch(() => {}); scheduleVerifPanel(); }, 25000);
        setTimeout(() => { flushPing().catch(() => {}); }, 30000);
        setInterval(() => { cleanupStale().catch(() => {}); }, 30 * 60 * 1000);
    }

    return {
        start, prepareInvoice, applyKodeToEmbed, nameForNewInvoice, nameWithVer, syncVerName, sweepVerNames, holdVer, onInvoiceDone, onInvoiceCancelled, getRecord, afterMainInvoice,
        buildQrisPayment, buildStaticQrisPayment, handleQrisSwitch, qrisProfile, getQrisActive: () => qrisActive, qrisTest, onTicketMessage, rebuildVerifPanel, scheduleVerifPanel, flushPing, catchUpProofs, cleanupStale,
        createDraft, markDraftUsed, handleDraftButton, handleDraftModal, onFormEdited, onChannelDelete, onMessageDelete,
        createInvoiceFromDraft, paidButton, handlePaidButton, setOnWaiting, setPlanButton, syncFormWithInvoices, buildSupportForm, updateFormFields, setOnRobuxChanged, priceFor, parseRobux, parseRobuxStrict, robuxFormText, parseType, totalFromEmbed, isImage
    };
};
