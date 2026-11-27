// models/Partner.js
const mongoose = require('mongoose');

const PartnerSchema = new mongoose.Schema({
    partnerId: { type: String, required: true, unique: true },
    totalUangMasuk: { type: Number, default: 0 },
    doneKeys: { type: [String], default: undefined } // cap invoice yang uangnya SUDAH ditambahkan (anti dobel, 300 terakhir)
});

module.exports = mongoose.model('Partner', PartnerSchema);
