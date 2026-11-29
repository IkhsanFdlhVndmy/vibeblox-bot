// /audit-keuangan — cek ulang pemasukan & pengeluaran dari riwayat transaksi (per transaksi), dibandingkan /summary.
// Mencari: transaksi dobel (pembeli & nominal sama berdekatan), Done + /adduangmasuk untuk pembelian yang sama,
// Done yang belum selesai, serta selisih total /summary dengan jumlah riwayat.
const { EmbedBuilder, MessageFlags, AttachmentBuilder } = require('discord.js');

module.exports = function setupAudit(ctx, core) {
    const { Transaction, Store } = ctx.models;
    const fmt = (n) => Number(n || 0).toLocaleString('id-ID');
    const WIB = 7 * 3600 * 1000;
    const wib = (d) => { const x = new Date(new Date(d).getTime() + WIB); return `${String(x.getUTCDate()).padStart(2, '0')}/${String(x.getUTCMonth() + 1).padStart(2, '0')} ${String(x.getUTCHours()).padStart(2, '0')}:${String(x.getUTCMinutes()).padStart(2, '0')}`; };
    // "2026-11-25" atau "2026-11-25 11:58" (WIB)
    function parseWib(s) {
        const m = String(s || '').trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2})[:.](\d{2}))?$/);
        if (!m) return null;
        return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) - WIB);
    }
    const label = (t) => t.source === 'invoice' ? `Done ${t.channelName ? `#${t.channelName}` : 'invoice'}`
        : t.source === 'manual' ? `/adduangmasuk${t.direction === -1 ? ' (revisi -)' : ''}${t.category ? ` "${String(t.category).slice(0, 30)}"` : ''}`
        : t.source === 'import' ? 'riwayat lama' : t.source;
    const who = (t) => (t.buyerName ? `@${t.buyerName}` : (t.buyerId ? `<@${t.buyerId}>` : '-'));
    // pemasukan TOKO UTAMA (yang dihitung /summary): Done invoice utama + /adduangmasuk sumber utama (+ impor)
    const isStoreIncome = (t) => t.source !== 'expense' && (t.sumber || 'utama') === 'utama' && t.source !== 'partner';
    const signed = (t) => (t.direction === -1 ? -1 : 1) * (t.amount || 0);

    async function handle(interaction) {
        if (!core.isOwner(interaction.member)) return interaction.reply({ content: '❌ Khusus Vibe Owner.', flags: MessageFlags.Ephemeral });
        const now = new Date();
        const from = parseWib(interaction.options.getString('dari')) || new Date(now.getTime() - 7 * 24 * 3600 * 1000);
        const to = parseWib(interaction.options.getString('sampai')) || now;
        if (from >= to) return interaction.reply({ content: '❌ Tanggal "dari" harus sebelum "sampai". Format: `2026-11-25` atau `2026-11-25 11:58` (WIB).', flags: MessageFlags.Ephemeral });
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });

        const all = await Transaction.find({ createdAt: { $gte: from, $lt: to } }).sort({ createdAt: 1 }).lean();
        const done = all.filter(t => t.counted !== false);
        const pending = all.filter(t => t.counted === false);
        const inc = done.filter(isStoreIncome);
        const exp = done.filter(t => t.source === 'expense');
        const part = done.filter(t => t.source === 'partner' || (t.source === 'manual' && t.sumber === 'partner'));
        const sum = (arr) => arr.reduce((a, t) => a + signed(t), 0);
        const incDone = sum(inc.filter(t => t.source === 'invoice'));
        const incMan = sum(inc.filter(t => t.source === 'manual'));
        const incImp = sum(inc.filter(t => t.source === 'import'));
        const incTotal = incDone + incMan + incImp;
        const expTotal = sum(exp);

        // ---- kemungkinan dobel: pembeli & nominal sama dalam 72 jam (Done/Done atau Done/manual) ----
        const susp = [];
        const pos = inc.filter(t => signed(t) > 0 && (t.buyerId || t.buyerName));
        for (let i = 0; i < pos.length; i++) {
            for (let j = i + 1; j < pos.length; j++) {
                const a = pos[i], b = pos[j];
                if (new Date(b.createdAt) - new Date(a.createdAt) > 72 * 3600 * 1000) break;
                const sameBuyer = (a.buyerId && a.buyerId === b.buyerId) || (a.buyerName && a.buyerName === b.buyerName);
                if (sameBuyer && a.amount === b.amount) susp.push([a, b]);
            }
        }
        const manualNearDone = pos.filter(t => t.source === 'manual').filter(m => pos.some(d => d.source === 'invoice'
            && ((d.buyerId && d.buyerId === m.buyerId) || (d.buyerName && d.buyerName === m.buyerName))
            && Math.abs(new Date(d.createdAt) - new Date(m.createdAt)) < 72 * 3600 * 1000));

        // ---- cocokkan dengan total /summary (sepanjang waktu) ----
        const store = await Store.findOne({ storeId: 'VIBEBLOX_FINANCE' }).select('totalUangMasuk totalUangKeluar').lean();
        const allTime = await Transaction.find({ counted: { $ne: false } }).select('source sumber direction amount createdAt').lean();
        const atInc = allTime.filter(isStoreIncome).reduce((a, t) => a + signed(t), 0);
        const atExp = allTime.filter(t => t.source === 'expense').reduce((a, t) => a + signed(t), 0);
        const first = allTime.reduce((m, t) => (!m || t.createdAt < m ? t.createdAt : m), null);

        const lines = [];
        lines.push(`**Periode:** ${wib(from)} → ${wib(to)} WIB`);
        lines.push('');
        lines.push(`🟢 **Pemasukan toko: Rp ${fmt(incTotal)}**`);
        lines.push(`└ Done invoice: Rp ${fmt(incDone)} (${inc.filter(t => t.source === 'invoice').length} invoice)`);
        lines.push(`└ /adduangmasuk & revisi: Rp ${fmt(incMan)} (${inc.filter(t => t.source === 'manual').length}x)`);
        if (incImp) lines.push(`└ riwayat lama (impor): Rp ${fmt(incImp)}`);
        lines.push(`🔴 **Pengeluaran: Rp ${fmt(expTotal)}** (${exp.length}x)`);
        lines.push(`💵 Selisih periode ini: **${incTotal - expTotal >= 0 ? '+' : '-'}Rp ${fmt(Math.abs(incTotal - expTotal))}**`);
        if (part.length) lines.push(`-# Partner (tidak masuk /summary): Rp ${fmt(sum(part))}`);
        lines.push('');
        lines.push(`🔍 **Kemungkinan dobel** (pembeli & nominal sama ≤72 jam): **${susp.length}**`);
        for (const [a, b] of susp.slice(0, 8)) lines.push(`└ ${who(a)} Rp ${fmt(a.amount)}: ${label(a)} ${wib(a.createdAt)} & ${label(b)} ${wib(b.createdAt)}`);
        lines.push(`🔍 **/adduangmasuk dekat Done pembeli yang sama:** **${manualNearDone.length}**`);
        for (const m of manualNearDone.slice(0, 5)) lines.push(`└ ${who(m)} Rp ${fmt(m.amount)} ${wib(m.createdAt)}`);
        lines.push(`🔍 **Done belum selesai** (uang belum/sebagian dihitung): **${pending.length}**`);
        for (const p of pending.slice(0, 5)) lines.push(`└ ${p.channelName ? `#${p.channelName}` : p.key} Rp ${fmt(p.amount)} ${wib(p.createdAt)}`);
        lines.push('');
        lines.push(`📊 **Cocokkan dengan /summary** (riwayat sejak ${first ? wib(first) : '-'}):`);
        lines.push(`└ Pemasukan /summary Rp ${fmt(store?.totalUangMasuk)} · jumlah riwayat Rp ${fmt(atInc)} · selisih **Rp ${fmt((store?.totalUangMasuk || 0) - atInc)}**`);
        lines.push(`└ Pengeluaran /summary Rp ${fmt(store?.totalUangKeluar)} · jumlah riwayat Rp ${fmt(atExp)} · selisih **Rp ${fmt((store?.totalUangKeluar || 0) - atExp)}**`);
        lines.push('-# Selisih wajar kalau ada transaksi sebelum riwayat mulai dicatat. Yang penting: selisih TIDAK berubah dari waktu ke waktu.');

        // rincian lengkap sebagai file (untuk dicocokkan dengan mutasi)
        const csv = ['waktu_wib;jenis;pembeli;nominal;keterangan;channel;metode;staf']
            .concat(all.map(t => [wib(t.createdAt), t.counted === false ? `${t.source}(BELUM SELESAI)` : (t.source === 'expense' ? 'pengeluaran' : t.source),
                t.buyerName || t.buyerId || '', signed(t), String(t.category || '').replace(/;/g, ','), t.channelName || '', t.method ? `${t.method}${t.qrisVia ? ' ' + t.qrisVia : ''}` : '', t.staffId || ''].join(';')));
        const embed = new EmbedBuilder().setColor(susp.length || manualNearDone.length || pending.length ? 0xFEE75C : 0x57F287)
            .setTitle('🧮 Audit Keuangan').setDescription(lines.join('\n').slice(0, 4000)).setTimestamp();
        return interaction.editReply({ embeds: [embed], files: [new AttachmentBuilder(Buffer.from('﻿' + csv.join('\n'), 'utf8'), { name: 'audit-keuangan.csv' })] });
    }

    const command = {
        name: 'audit-keuangan', description: '[Vibe Owner] Cek ulang pemasukan/pengeluaran per transaksi & cari kemungkinan dobel',
        options: [
            { name: 'dari', description: 'Mulai (WIB), contoh 2026-11-25 atau 2026-11-25 11:58 — kosong = 7 hari terakhir', type: 3, required: false },
            { name: 'sampai', description: 'Sampai (WIB), contoh 2026-11-29 09:58 — kosong = sekarang', type: 3, required: false }
        ]
    };
    return { handle, command, parseWib };
};
