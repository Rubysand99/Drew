// Chạy toàn bộ bộ kiểm thử lần lượt: node tests/all.js (npm test). Dừng ở file đầu tiên lỗi.
const { spawnSync } = require('child_process');
const path = require('path');
const FILES = [
    'run.js', 'milestones.test.js', 'guild-isolation.test.js', 'permissions-guild.test.js', 'profile.test.js',
    'profile-behavior.test.js', 'legit-detect.test.js', 'card-emoji.test.js', 'emoji.test.js', 'version.test.js',
    'update-notice.test.js', 'sold-move.test.js', 'done-rewards.test.js', 'bot-avatar.test.js', 'payos-order.test.js'
];
for (const file of FILES) {
    const r = spawnSync(process.execPath, [path.join(__dirname, file)], { stdio: 'inherit' });
    if (r.status !== 0) { console.error(`\n❌ Bộ test "${file}" KHÔNG đạt (mã ${r.status})`); process.exit(r.status || 1); }
}
console.log('\n✅ Tất cả bộ kiểm thử đạt');
