const mongoose = require('mongoose');

const UserSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    uangMasuk: { type: Number, default: 0 },
    isAnonymous: { type: Boolean, default: false }, // <--- TAMBAHAN BARU
    doneKeys: { type: [String], default: undefined } // cap invoice yang uangnya SUDAH ditambahkan (anti dobel, 300 terakhir)
});

module.exports = mongoose.model('User', UserSchema);
