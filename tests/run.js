// Chạy: npm test   (không cần Discord hay MongoDB thật)
const assert = require('node:assert/strict');
const path = require('path');

// ---- Môi trường giả ----
const OWNER = '111111111111111111', STAFF_ROLE = '222222222222222222', SELLER = '777777777777777777';
const SOLD_CAT = '333333333333333333', STOCK_CAT = '444444444444444444', LEGIT_CH = '555555555555555555';
Object.assign(process.env, {
    BOT_PROFILE: 'full',
    DISCORD_TOKEN: 'x', CLIENT_ID: '1', OWNER_ID: OWNER, STAFF_ROLE_ID: STAFF_ROLE,
    MONGODB_URI: 'mongodb://fake', DATA_ENCRYPTION_KEY: 'khoa-test-khoa-test-khoa-test-123',
    SOLD_CATEGORY_ID: SOLD_CAT, STOCK_ID: STOCK_CAT, AUTOREACTER_VOUCH: LEGIT_CH, KENH_VOUCH: LEGIT_CH,
    CONFIRM_USER_ID: '999999999999999999',   // khác Owner để test "Owner cũng bị từ chối Confirm"
    MAX_OPEN_TICKETS: '50', LEGIT_COOLDOWN_SEC: '0',
    MAIN_GUILD_ID: 'G'   // server giả của bộ test là server chính (dữ liệu db.* không kèm server đọc đúng chỗ)
});
delete process.env.TRANSCRIPT_ID;

// Thay thư viện mongodb bằng bản giả lập trước khi nạp utils/db.js
const { FakeMongoClient } = require('./fakeMongo');
const mongoPath = require.resolve('mongodb');
require.cache[mongoPath] = { id: mongoPath, filename: mongoPath, loaded: true, exports: { MongoClient: FakeMongoClient } };

const root = path.join(__dirname, '..');
const db = require(path.join(root, 'utils/db'));
const { parseAmount, formatPriceDisplay } = require(path.join(root, 'utils/money'));
const { encryptJSON, decryptJSON } = require(path.join(root, 'utils/crypto'));
const { parseAccountForm } = require(path.join(root, 'utils/accountForm'));
const { Collection } = require('discord.js');
const runtime = require(path.join(root, 'utils/runtime'));
// Render GIF thật mất vài giây / khung: các test dùng bản giả (test "card stock GIF" bên dưới gọi bản thật)
const cardGifModule = require(path.join(root, 'utils/cardGif'));
const realRenderStockCard = cardGifModule.renderStockCard;
cardGifModule.renderStockCard = async () => ({ buffer: Buffer.from('GIF89a-test'), name: 'card.gif' });
const legitUtil = require(path.join(root, 'utils/legit'));
const C = require(path.join(root, 'utils/constants'));
const { buildStockNote } = require(path.join(root, 'utils/stockNote'));
const { reportDeliveryProblem } = require(path.join(root, 'utils/deliveryAlert'));
const { parseSetQr } = require(path.join(root, 'utils/prefixSetQr'));

const results = [];
async function test(name, fn) {
    try { await fn(); results.push([true, name]); console.log('  ✅', name); }
    catch (e) { results.push([false, name]); console.log('  ❌', name, '\n     ', e.message.split('\n').slice(0, 4).join('\n      ')); }
}

// ---- Đối tượng Discord giả ----
let idc = 900000000000000000n;
const nextId = () => String(idc++);
const registry = new Map();
const botUser = { id: 'BOT', tag: 'bot#0' };

function makeChannel(name, opts = {}) {
    const ch = {
        id: opts.id || nextId(), name, parentId: opts.parentId || null,
        sent: [], renamed: [], parentSet: null, deleted: false, cardMsg: null,
        async send(x) { const m = { id: nextId(), edit: async () => {} }; ch.sent.push(x); return m; },
        async delete() { ch.deleted = true; },
        async setName(n) { ch.renamed.push(n); ch.name = n; },
        async setParent(p) { ch.parentSet = p; ch.parentId = p; },
        messages: {
            async fetch(arg) {
                if (typeof arg === 'string') return ch.cardMsg && ch.cardMsg.id === arg ? ch.cardMsg : (() => { throw new Error('Unknown Message'); })();
                const col = new Collection();
                if (ch.cardMsg) col.set(ch.cardMsg.id, ch.cardMsg);
                return col;
            }
        }
    };
    registry.set(ch.id, ch);
    return ch;
}
function makeCardMessage(username) {
    const m = {
        id: nextId(), author: botUser, edits: [],
        components: [{ components: [{ customId: `buy_acc_${username}` }] }],
        async edit(p) { m.edits.push(p); }
    };
    return m;
}
const makeMember = (id, roles = []) => ({ id, get guild() { return guild; }, roles: { cache: { has: (r) => roles.includes(r) } } });
const users = new Map();
function makeUser(id, { dmFails = false } = {}) {
    const u = { id, username: 'u' + id.slice(-3), dms: [], dmFails, async send(x) { if (u.dmFails) throw new Error('Cannot send messages to this user'); u.dms.push(x); } };
    users.set(id, u);
    return u;
}
const guild = {
    id: 'G', name: 'Shop', iconURL: () => null,
    roles: { everyone: { id: 'EVERYONE' } },
    members: { async fetch(id) { return makeMember(String(id), String(id) === SELLER ? [STAFF_ROLE] : String(id) === '800000000000000088' ? ['950000000000000001'] : []); } },
    channels: {
        cache: new Map(),
        created: [],
        async create(opts) { const ch = makeChannel(opts.name, { parentId: opts.parent }); ch.type = opts.type; guild.channels.created.push({ ch, opts }); return ch; },
        async fetch(id) { const ch = registry.get(String(id)); if (!ch) throw new Error('Unknown Channel'); return ch; }
    }
};

// Danh mục Sold giả (thuộc server G) để bot kiểm tra được trước khi chuyển kênh
registry.set(SOLD_CAT, { id: SOLD_CAT, name: 'Sold', type: require('discord.js').ChannelType.GuildCategory, guildId: 'G' });

const index = require(path.join(root, 'index.js'));
const { client } = index;
client.user = botUser;
client.channels.fetch = async (id) => { const ch = registry.get(String(id)); if (!ch) { const e = new Error('Unknown Channel'); e.code = 10003; throw e; } return ch; };
client.users.fetch = async (id) => users.get(String(id)) || (() => { throw new Error('Unknown User'); })();

function buttonInteraction({ customId, user, member, channel, message }) {
    const it = {
        customId, user, member, guild, channel, channelId: channel.id, message,
        replies: [], edits: [], deferred: false,
        isChatInputCommand: () => false, isModalSubmit: () => false, isButton: () => true,
        async reply(x) { it.replies.push(x); }, async deferReply() { it.deferred = true; },
        async editReply(x) { it.edits.push(x); }, async update(x) { it.edits.push(x); }, async followUp(x) { it.replies.push(x); }
    };
    return it;
}
const lastText = (it) => JSON.stringify([...it.replies, ...it.edits]);

async function seedAccount(name, { dmFails = false } = {}) {
    const cardCh = makeChannel('✅・190k・3-cape', { parentId: STOCK_CAT });
    const cardMsg = makeCardMessage(name);
    cardCh.cardMsg = cardMsg;
    await db.upsertAccount(
        { username: name, capes: 'x', price: '190k', rank: 'MVP', sellerId: SELLER, status: 'AVAILABLE', cardChannelId: cardCh.id, cardMessageId: cardMsg.id },
        { password: 'pw-' + name, primaryEmail: 'a@b.c', securityEmail: 's@b.c', recoveryCode: 'rc', secretKey: 'sk' }
    );
    return { cardCh, cardMsg };
}
async function buy(name, buyerId, cardCh, cardMsg) {
    const it = buttonInteraction({ customId: `buy_acc_${name}`, user: { id: buyerId }, member: makeMember(buyerId), channel: cardCh, message: cardMsg });
    await index.handleInteraction(it);
    return it;
}
const staffMember = () => makeMember(SELLER, [STAFF_ROLE]);
const msgFor = (channel, authorId, content, member) => {
    const m = { guild, author: { id: authorId, bot: false }, member: member || makeMember(authorId), channel, content,
        reacts: [], replies: [], deleted: false, mentions: { users: { first: () => null } },
        async react(e) { m.reacts.push(e); }, async reply(x) { m.replies.push(x); }, async delete() { m.deleted = true; } };
    return m;
};


(async () => {
    await db.connect();
    await require(path.join(root, 'utils/config')).setLegitChannel(guild.id, LEGIT_CH);
    console.log('\n[1] Tiền, mã hóa, form');
    await test('parseAmount hiểu định dạng tiền kiểu Việt', () => {
        const cases = { '140k': 140000, '250000': 250000, '1.2M': 1200000, '1.500.000': 1500000, '1.500.000đ': 1500000, '1,5tr': 1500000, '2tr': 2000000, '140': 140000, '100.000': 100000, '': 0 };
        for (const [input, want] of Object.entries(cases)) assert.equal(parseAmount(input), want, `parseAmount(${JSON.stringify(input)})`);
    });
    await test('formatPriceDisplay đặt tên kênh đúng (1.2M không còn thành "1k")', () => {
        assert.equal(formatPriceDisplay('190k'), '190k');
        assert.equal(formatPriceDisplay('1.2M'), '1.2M');
        assert.equal(formatPriceDisplay('1.500.000'), '1.5M');
    });
    await test('mã hóa AES-GCM: giải mã đúng, sửa dữ liệu thì báo lỗi', () => {
        const enc = encryptJSON({ password: 'bí-mật' });
        assert.ok(!enc.includes('bí-mật'));
        assert.deepEqual(decryptJSON(enc), { password: 'bí-mật' });
        const tampered = enc.slice(0, -3) + (enc.endsWith('AAA') ? 'BBB' : 'AAA');
        assert.throws(() => decryptJSON(tampered));
    });
    await test('mã hóa v2 (scrypt) và vẫn đọc được dữ liệu v1 cũ', () => {
        assert.ok(encryptJSON({ a: 1 }).startsWith('v2.'));
        const nodeCrypto = require('crypto');
        const iv = nodeCrypto.randomBytes(12);
        const c = nodeCrypto.createCipheriv('aes-256-gcm', nodeCrypto.createHash('sha256').update(process.env.DATA_ENCRYPTION_KEY).digest(), iv);
        const enc = Buffer.concat([c.update(JSON.stringify({ old: 'v1' }), 'utf8'), c.final()]);
        const v1 = ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), enc.toString('base64url')].join('.');
        assert.deepEqual(decryptJSON(v1), { old: 'v1' });
    });
    await test('parseAccountForm tách thông tin đăng nhập, không giữ nguyên văn', () => {
        const p = parseAccountForm('Username: Foo\nCapes: <:a:1>\nPassword: pw\nPrimary Email: x@y.z\nSecret Key: sk');
        assert.equal(p.username, 'Foo');
        assert.equal(p.credentials.password, 'pw');
        assert.ok(p.hasCredentials);
        assert.equal(p.raw, undefined);
    });

    console.log('\n[2] Lệnh slash hợp lệ');
    await test('mọi lệnh nạp được và toJSON() không lỗi', () => {
        for (const cmd of client.commands.values()) assert.ok(cmd.data.toJSON().name);
        assert.ok(client.commands.has('sticky') && client.commands.has('done'));
        assert.ok(client.commands.has('staff') && client.commands.has('config') && client.commands.has('owner'));
    });

    console.log('\n[3] Tên kênh');
    await test('đổi tên ✅ / ⌛ / ❌ giữ nguyên phần còn lại', () => {
        assert.equal(index.toSoldName('✅・190k・3-cape'), '❌・190k・3-cape');
        assert.equal(index.toSoldName('⌛・190k・3-cape'), '❌・190k・3-cape');
        assert.equal(index.toSoldName('❌・190k'), '❌・190k');
        assert.equal(index.toSoldName('acc-1'), '❌-acc-1');
        assert.equal(index.toPendingName('✅・190k'), '⌛・190k');
        assert.equal(index.toAvailableName('⌛・190k'), '✅・190k');
    });

    console.log('\n[4] Chống mua trùng');
    makeUser('800000000000000001'); makeUser('800000000000000002');
    await test('giữ chỗ nguyên tử: 5 yêu cầu cùng lúc chỉ 1 người thắng', async () => {
        await seedAccount('race1');
        const rs = await Promise.all(Array.from({ length: 5 }, () => db.claimAccount('race1', {})));
        assert.equal(rs.filter(Boolean).length, 1);
    });
    await test('QR lưu theo từng người gõ /set_qr; ticket dùng QR của đúng người bán, người chưa cài không dùng nhầm QR người khác', async () => {
        const setQr = require(path.join(root, 'commands/set_qr'));
        const S1 = '800000000000000101', S2 = '800000000000000102', S3 = '800000000000000103';
        const run = async (uid, bank, acc, name) => {
            const it = { member: makeMember(uid, [STAFF_ROLE]), user: { id: uid }, replies: [],
                options: { getString: (k) => ({ bank_name: bank, account_number: acc, bank_type: name }[k]) },
                async reply(x) { this.replies.push(x); } };
            // Người thường /set_qr phải chờ Owner xác nhận (xem test riêng); ở đây chỉ kiểm tra lưu / dùng QR theo từng người
            await db.saveStaffQR(uid, { bankName: require(path.join(root, 'utils/vietqr')).resolveBankCode(bank), accountNumber: acc, bankType: name });
        };
        await run(S1, 'MB', '1111111111', 'SELLER ONE');
        await run(S2, 'VCB', '2222222222', 'SELLER TWO');
        assert.equal((await db.getStaffQR(S1)).accountNumber, '1111111111');
        assert.equal((await db.getStaffQR(S2)).accountNumber, '2222222222');
        assert.equal(await db.getStaffQR(S3), null);
        const mk = async (name, sellerId) => {
            const cardCh = makeChannel('✅・190k・3-cape', { parentId: STOCK_CAT });
            const cardMsg = makeCardMessage(name); cardCh.cardMsg = cardMsg;
            await db.upsertAccount({ username: name, capes: 'x', price: '190k', rank: 'MVP', sellerId, status: 'AVAILABLE', cardChannelId: cardCh.id, cardMessageId: cardMsg.id },
                { password: 'pw', primaryEmail: 'a@b.c', securityEmail: 's@b.c', recoveryCode: 'rc', secretKey: 'sk' });
            return { cardCh, cardMsg };
        };
        const ticketText = async (name, sellerId, buyerId) => {
            const { cardCh, cardMsg } = await mk(name, sellerId);
            await buy(name, buyerId, cardCh, cardMsg);
            return JSON.stringify(guild.channels.created.at(-1).ch.sent);
        };
        const t1 = await ticketText('qrsel1', S1, '800000000000000201');
        const t2 = await ticketText('qrsel2', S2, '800000000000000202');
        const t3 = await ticketText('qrsel3', S3, '800000000000000203');
        assert.ok(t1.includes('1111111111') && !t1.includes('2222222222'), 'acc của seller 1 phải ra QR seller 1');
        assert.ok(t2.includes('2222222222') && !t2.includes('1111111111'), 'acc của seller 2 phải ra QR seller 2');
        assert.ok(!t3.includes('1111111111') && !t3.includes('2222222222'), 'seller chưa cài QR không được dùng QR của người khác');
    });
    await test('1 khách bấm BUY nhiều acc cùng lúc: chỉ xử lý 1 lượt, không vượt giới hạn đơn mở', async () => {
        const A = await seedAccount('lock1'), B = await seedAccount('lock2');
        const before = guild.channels.created.length;
        const [x, y] = await Promise.all([
            buy('lock1', '800000000000000077', A.cardCh, A.cardMsg),
            buy('lock2', '800000000000000077', B.cardCh, B.cardMsg)
        ]);
        assert.equal(guild.channels.created.length - before, 1, 'phải đúng 1 ticket');
        assert.equal([lastText(x), lastText(y)].filter(t => t.includes('đang được tạo')).length, 1);
    });
    await test('2 khách bấm BUY cùng lúc: chỉ tạo 1 ticket, người kia được báo', async () => {
        const { cardCh, cardMsg } = await seedAccount('race2');
        const before = guild.channels.created.length;
        const [a, b] = await Promise.all([
            buy('race2', '800000000000000001', cardCh, cardMsg),
            buy('race2', '800000000000000002', cardCh, cardMsg)
        ]);
        assert.equal(guild.channels.created.length - before, 1, 'phải đúng 1 kênh ticket mới');
        const texts = [lastText(a), lastText(b)];
        assert.equal(texts.filter(t => t.includes('vừa có người khác')).length, 1);
        assert.equal((await db.getAccount('race2')).status, 'PROCESSING');
        assert.deepEqual(cardCh.renamed.at(-1), '⌛・190k・3-cape');
    });
    await test('tạo kênh ticket lỗi thì tài khoản được trả về AVAILABLE', async () => {
        const { cardCh, cardMsg } = await seedAccount('fail1');
        const original = guild.channels.create;
        guild.channels.create = async () => { throw new Error('Missing Permissions'); };
        const it = await buy('fail1', '800000000000000001', cardCh, cardMsg);
        guild.channels.create = original;
        assert.ok(lastText(it).includes('Missing Permissions'));
        assert.equal((await db.getAccount('fail1')).status, 'AVAILABLE');
    });

    console.log('\n[5] Confirm đúng 1 lần + giao hàng + xóa thông tin đăng nhập');
    const buyer1 = users.get('800000000000000001');
    let topBefore = 0;
    await test('Confirm: DM đủ thông tin, SOLD, ghi doanh thu, xóa credential, card sang SOLD', async () => {
        const { cardCh, cardMsg } = await seedAccount('conf1');
        await buy('conf1', buyer1.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const ticket = await db.getTicket(ticketCh.id);
        assert.ok(ticket && ticket.buyerId === buyer1.id);

        const it = buttonInteraction({ customId: 'ticket_confirm_conf1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh });
        await index.handleInteraction(it);

        const dm = buyer1.dms.at(-1);
        assert.ok(dm.embeds[0].data.description.includes('`pw-conf1`'), 'DM phải có mật khẩu');
        assert.equal((await db.getAccount('conf1')).status, 'SOLD');
        assert.equal(await db.getAccountCredentials('conf1'), null, 'credential phải bị xóa sau khi giao');
        assert.equal((await db.getTicket(ticketCh.id)).delivery, 'dm');
        const top = await db.getTopCustomers(10);
        const me = top.find(c => c._id === buyer1.id);
        assert.equal(me.totalSpent, 190000); assert.equal(me.totalOrders, 1);
        topBefore = me.totalSpent;
        assert.ok(cardMsg.edits.at(-1).components[0].components[0].data.custom_id.startsWith('sold_acc_'));
        assert.equal(cardCh.renamed.at(-1), '❌・190k・3-cape');
        assert.equal(cardCh.parentSet, SOLD_CAT);
        assert.equal(db.isTicketChannel(ticketCh.id), true);
        assert.equal(registry.size > 0, true);
        const reminder = FakeMongoClient.last.db('autobuy').collection('reminders').docs[0];
        assert.ok(reminder && reminder.buyerId === buyer1.id, 'phải có lịch nhắc vouch');
    });
    await test('Confirm lần 2 bị chặn, doanh thu KHÔNG bị cộng thêm', async () => {
        const ticketCh = guild.channels.created.at(-1).ch;
        const it = buttonInteraction({ customId: 'ticket_confirm_conf1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh });
        await index.handleInteraction(it);
        assert.ok(lastText(it).includes('đã được xác nhận trước đó'));
        const me = (await db.getTopCustomers(10)).find(c => c._id === buyer1.id);
        assert.equal(me.totalSpent, topBefore); assert.equal(me.totalOrders, 1);
    });
    await test('2 người bấm Confirm cùng lúc: chỉ ghi doanh thu 1 lần, chỉ DM 1 lần', async () => {
        const buyer2 = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('conf2');
        await buy('conf2', buyer2.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const dmsBefore = buyer2.dms.length;
        await Promise.all([1, 2].map(() => index.handleInteraction(
            buttonInteraction({ customId: 'ticket_confirm_conf2', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }))));
        const me = (await db.getTopCustomers(10)).find(c => c._id === buyer2.id);
        assert.equal(me.totalOrders, 1); assert.equal(me.totalSpent, 190000);
        assert.equal(buyer2.dms.length - dmsBefore, 1);
    });
    await test('người lạ không có quyền thì không Confirm được', async () => {
        const buyer2 = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('conf3');
        await buy('conf3', buyer2.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const it = buttonInteraction({ customId: 'ticket_confirm_conf3', user: { id: buyer2.id }, member: makeMember(buyer2.id), channel: ticketCh });
        await index.handleInteraction(it);
        assert.ok(lastText(it).includes('Từ chối'));
        assert.equal((await db.getAccount('conf3')).status, 'PROCESSING');
    });

    await test('chỉ đúng CONFIRM_USER_ID được Confirm: Owner, Staff, Seller đều bị từ chối', async () => {
        const { cardCh, cardMsg } = await seedAccount('conf4');
        await buy('conf4', '800000000000000002', cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        for (const id of [OWNER, SELLER]) {
            const it = buttonInteraction({ customId: 'ticket_confirm_conf4', user: { id }, member: staffMember(), channel: ticketCh });
            await index.handleInteraction(it);
            assert.ok(lastText(it).includes('Từ chối'), `id ${id} phải bị từ chối`);
        }
        assert.equal((await db.getAccount('conf4')).status, 'PROCESSING');
    });

    await test('tự đóng ticket 1 giờ sau khi xác nhận: chưa tới hạn thì giữ, quá hạn thì đóng, DM lỗi (pending) thì hẹn lại', async () => {
        assert.equal(C.AUTO_CLOSE_MS, 3600000, 'mặc định 1 giờ');
        const { cardCh, cardMsg } = await seedAccount('auto1');
        await buy('auto1', '800000000000000002', cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_auto1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const t = await db.getTicket(ticketCh.id);
        assert.ok(t.autoCloseAt > Date.now() + C.AUTO_CLOSE_MS - 60000 && t.autoCloseAt <= Date.now() + C.AUTO_CLOSE_MS, 'hẹn đóng sau 1 giờ');

        await index.runAutoCloseTickets();
        assert.ok(await db.getTicket(ticketCh.id), 'chưa tới hạn thì chưa đóng');

        // DM lỗi / chưa giao được thông tin: không tự đóng, hẹn lại
        await db.updateTicket(ticketCh.id, { autoCloseAt: Date.now() - 1000, delivery: 'pending' });
        await index.runAutoCloseTickets();
        const again = await db.getTicket(ticketCh.id);
        assert.ok(again && again.autoCloseAt > Date.now(), 'pending thì hẹn lại');

        await db.updateTicket(ticketCh.id, { autoCloseAt: Date.now() - 1000, delivery: 'dm' });
        await index.runAutoCloseTickets();
        assert.equal(await db.getTicket(ticketCh.id), null, 'quá hạn thì đóng ticket');
        assert.ok(JSON.stringify(ticketCh.sent).includes('tự đóng'), 'báo trong kênh trước khi đóng');
        await new Promise(r => setTimeout(r, C.CLOSE_DELAY_MS + 50));
        assert.equal(ticketCh.deleted, true);
    });

    await test('giao acc: DM buyer có ảnh stock + thông tin acc + Seller / Buyer / Đơn giá', async () => {
        const buyerId = '800000000000000002';
        const buyer = users.get(buyerId);
        const { cardCh, cardMsg } = await seedAccount('dmcard1');
        await buy('dmcard1', buyerId, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const before = buyer.dms.length;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_dmcard1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const dm = buyer.dms.slice(before).find(x => x.embeds?.length);
        assert.ok(dm, 'có DM giao acc');
        assert.equal(dm.files.length, 1, 'DM kèm ảnh stock');
        assert.equal(dm.files[0].name, 'card.gif');
        const e = dm.embeds[0].toJSON();
        assert.equal(e.image.url, 'attachment://card.gif', 'embed hiển thị ảnh stock');
        const f = Object.fromEntries(e.fields.map(x => [x.name, x.value]));
        assert.ok(f['🧑‍💼 Seller'] && f['🧑‍💼 Seller'] !== 'N/A', 'có tên seller');
        assert.equal(f['👤 Buyer'], buyer.username, 'có tên buyer');
        assert.ok(/\d/.test(f['💰 Đơn giá']) && f['💰 Đơn giá'].includes('đ'), 'có đơn giá: ' + f['💰 Đơn giá']);
        for (const v of ['`dmcard1`', '`pw-dmcard1`', '`a@b.c`', '`s@b.c`', '`rc`', '`sk`', 'MVP', '+1 legit <@']) {
            assert.ok(e.description.includes(v), 'DM buyer phải đủ thông tin: ' + v);
        }
    });

    await test('bill: có ảnh stock nhưng KHÔNG có password / email / recovery code / secret key', async () => {
        const BILL = '900000000000000998';
        const billCh = makeChannel('bill');
        billCh.id = BILL;
        registry.set(BILL, billCh);
        runtime.setOverride('BILL_ID@G', BILL);
        try {
            const { cardCh, cardMsg } = await seedAccount('bill1');
            await buy('bill1', '800000000000000002', cardCh, cardMsg);
            const ticketCh = guild.channels.created.at(-1).ch;
            await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_bill1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
            const bill = billCh.sent.at(-1);
            assert.ok(bill, 'có gửi bill');
            assert.equal(bill.files.length, 1); assert.equal(bill.files[0].name, 'bill_card.gif');
            assert.equal(bill.embeds[0].toJSON().image.url, 'attachment://bill_card.gif');
            const text = JSON.stringify(bill.embeds[0].toJSON()) + bill.content;
            for (const secret of ['pw-bill1', 'a@b.c', 's@b.c', 'Recovery', 'Secret', 'Password', 'rc"', 'sk"']) {
                assert.ok(!text.includes(secret), 'bill không được lộ: ' + secret);
            }
        } finally { runtime.setOverride('BILL_ID@G', '-'); }
    });

    await test('card stock GIF: nền random 1 trong 2 GIF, đúng định dạng GIF động, dưới giới hạn dung lượng', async () => {
        const renderStockCard = realRenderStockCard;
        const r = await renderStockCard({ username: 'VuaRauMa', price: '145k', rank: 'NON', capes: '', botName: 'Test Bot' });
        assert.equal(r.name, 'card.gif');
        assert.equal(r.buffer.subarray(0, 6).toString(), 'GIF89a');
        assert.ok(r.buffer.length < C.CARD_GIF_MAX_BYTES, 'dung lượng ' + r.buffer.length);
        const { GifReader } = require('omggif');
        const rd = new GifReader(r.buffer);
        assert.ok(rd.numFrames() >= 20, 'GIF động nhiều khung: ' + rd.numFrames());
        // nền phải THỰC SỰ chuyển động: các khung không được giống hệt nhau (lỗi cũ: mọi khung trùng khung cuối)
        const px = (i) => { const a = new Uint8Array(rd.width * rd.height * 4); rd.decodeAndBlitFrameRGBA(i, a); return a; };
        const f0 = px(0), fMid = px(Math.floor(rd.numFrames() / 2));
        let diff = 0;
        for (let i = 0; i < f0.length; i += 4) if (f0[i] !== fMid[i] || f0[i + 1] !== fMid[i + 1] || f0[i + 2] !== fMid[i + 2]) diff++;
        assert.ok(diff > f0.length / 4 * 0.01, 'nền GIF phải chuyển động, số điểm ảnh khác nhau: ' + diff);
        assert.equal(require('fs').readdirSync(path.join(root, 'assets/card_bg')).filter(f => f.endsWith('.gif')).length, 2, 'giữ 2 GIF nền');
    });

    await test('card stock GIF: nhân vật 3D xoay (vùng skin thay đổi giữa các khung), skin tay to/mảnh đều vẽ được', async () => {
        const { createCanvas } = require('@napi-rs/canvas');
        const skin3d = require(path.join(root, 'utils/skin3d'));
        const tex = createCanvas(64, 64); const tx = tex.getContext('2d');
        tx.fillStyle = '#c8946a'; tx.fillRect(0, 0, 32, 16); tx.fillRect(40, 16, 16, 16);
        tx.fillStyle = '#3a6fd8'; tx.fillRect(16, 16, 24, 16);
        tx.fillStyle = '#222'; tx.fillRect(8, 8, 8, 8);
        for (const slim of [false, true]) {
            const t2 = createCanvas(64, 64); const x2 = t2.getContext('2d'); x2.drawImage(tex, 0, 0);
            if (slim) x2.clearRect(54, 16, 2, 16);
            const sk = skin3d.prepareSkin(t2, createCanvas);
            assert.equal(sk.slim, slim);
            const shot = (yaw) => { const c = createCanvas(300, 420); skin3d.drawPlayer(c.getContext('2d'), sk, { cx: 150, ground: 400, s: 11, yaw }); return Buffer.from(c.getContext('2d').getImageData(0, 0, 300, 420).data); };
            assert.ok(shot(0).some(v => v !== 0), 'có vẽ nhân vật');
            assert.ok(!shot(0).equals(shot(Math.PI / 3)), 'xoay thì hình thay đổi');
            assert.ok(shot(0).equals(shot(Math.PI * 2)), 'xoay đủ vòng về lại như cũ');
        }
    });

    console.log('\n[6] DM thất bại: giữ thông tin, cho gửi lại, chặn đóng ticket');
    await test('DM lỗi -> delivery=pending, vẫn giữ credential, Close bị chặn, Gửi lại xong thì xóa', async () => {
        const buyer3 = makeUser('800000000000000003', { dmFails: true });
        const { cardCh, cardMsg } = await seedAccount('dm1');
        await buy('dm1', buyer3.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_dm1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        assert.equal((await db.getTicket(ticketCh.id)).delivery, 'pending');
        assert.ok(await db.getAccountCredentials('dm1'), 'credential phải còn để gửi lại');
        const alerts = ticketCh.sent.filter(m => JSON.stringify(m).includes('LỖI KHI XỬ LÝ ĐƠN'));
        assert.equal(alerts.length, 1, 'DM lỗi không rõ nguyên nhân: đăng cảnh báo trong ticket');
        const alertText = JSON.stringify(alerts[0]);
        assert.ok(alertText.includes('dm1') && alertText.includes('Cannot send messages to this user'), 'cảnh báo nêu tài khoản và lý do');
        assert.ok(!/password|Recovery Code|Secret Key/i.test(alertText), 'cảnh báo không chứa thông tin đăng nhập');

        const close = msgFor(ticketCh, SELLER, '.close', staffMember());
        await index.handleMessage(close);
        assert.ok(JSON.stringify(close.replies).includes('Chưa gửi được thông tin'));
        assert.equal(ticketCh.deleted, false);

        const still = buttonInteraction({ customId: 'ticket_resend_dm1', user: { id: SELLER }, member: staffMember(), channel: ticketCh, message: { edit: async () => {} } });
        await index.handleInteraction(still);
        assert.ok(lastText(still).includes('Vẫn chưa gửi được'));

        buyer3.dmFails = false;
        const ok = buttonInteraction({ customId: 'ticket_resend_dm1', user: { id: SELLER }, member: staffMember(), channel: ticketCh, message: { edit: async () => {} } });
        await index.handleInteraction(ok);
        assert.equal(buyer3.dms.length, 1);
        assert.equal(await db.getAccountCredentials('dm1'), null);
        assert.equal((await db.getTicket(ticketCh.id)).delivery, 'dm');
    });

    await test('reportDeliveryProblem: quiet không đăng trong ticket, báo Owner + người bán, không ném lỗi', async () => {
        const dms = [];
        const client = { users: { fetch: async (id) => (id === 'BAD' ? Promise.reject(new Error('x')) : { send: async (x) => { dms.push([id, x]); } }) } };
        const ch = { id: '123456789012345678', sent: [], async send(x) { this.sent.push(x); } };
        const ticket = { username: 'abc', buyerId: '800000000000000009', sellerId: SELLER };
        await reportDeliveryProblem({ client, guild, channel: ch, ticket, stage: 'Bước thử', err: Object.assign(new Error('boom'), { code: 50007 }), quiet: true });
        assert.equal(ch.sent.length, 0);
        assert.deepEqual(dms.map(d => d[0]).sort(), [OWNER, SELLER].sort());
        assert.ok(JSON.stringify(dms[0][1]).includes('tắt tin nhắn riêng'));
        await reportDeliveryProblem({ client, guild, channel: ch, ticket, stage: 'Bước thử 2' });
        assert.equal(ch.sent.length, 1);
        await reportDeliveryProblem({ client: { users: { fetch: async () => { throw new Error('mạng'); } } }, channel: { send: async () => { throw new Error('thiếu quyền'); } }, ticket, stage: 'Không được ném lỗi' });
    });

    await test('/dang_anh: chỉ ảnh + giá; tạo kênh theo giá, nút Buy, lưu kho, không Note', async () => {
        const { ChannelType } = require('discord.js');
        registry.set(STOCK_CAT, { id: STOCK_CAT, name: 'Stock', type: ChannelType.GuildCategory, guildId: 'G' });
        const cardRenderer = require(path.join(root, 'utils/cardRenderer'));
        const realFetch = cardRenderer.fetchBuffer;
        cardRenderer.fetchBuffer = async () => Buffer.from('png');
        const before = guild.channels.created.length;
        const mk = (img) => ({
            isChatInputCommand: () => true, commandName: 'dang_anh', user: { id: OWNER, bot: false }, member: makeMember(OWNER), client, guild, guildId: guild.id,
            channelId: 'CUR', channel: makeChannel('lenh'), replies: [], edits: [], deferred: false,
            options: { getString: (k) => (k === 'price' ? '150k' : null), getAttachment: () => img },
            async reply(x) { this.replies.push(x); }, async deferReply() { this.deferred = true; },
            async editReply(x) { this.edits.push(x); return { id: 'M1', channelId: 'CUR' }; }, async followUp(x) { this.replies.push(x); }
        });
        try {
            const bad = mk({ url: 'http://x/a.txt', contentType: 'text/plain' });
            await index.handleInteraction(bad);
            assert.ok(JSON.stringify(bad.replies).includes('phải là ảnh'));
            assert.equal(guild.channels.created.length, before);

            const it = mk({ url: 'http://x/a.png', contentType: 'image/png' });
            await index.handleInteraction(it);
            assert.equal(guild.channels.created.length, before + 1, 'phải tạo 1 kênh mới ' + JSON.stringify(it.edits) + JSON.stringify(it.replies));
            const { ch, opts } = guild.channels.created.at(-1);
            assert.equal(opts.name, '✅・150k・lien-quan');
            assert.equal(opts.parent, STOCK_CAT);
            const posted = ch.sent.at(-1);
            const json = JSON.stringify(posted.embeds[0].toJSON());
            assert.ok(json.includes('Seller') && json.includes('150k'), 'có Seller và giá');
            assert.ok(!json.includes('Note'), 'không có Note');
            assert.ok(/buy_acc_lq[0-9a-f]{6}/.test(JSON.stringify(posted.components)), 'có nút Buy');
            assert.equal(posted.components[0].components.length, 2, '2 nút như /stock');
            const key = JSON.stringify(posted.components).match(/buy_acc_(lq[0-9a-f]{6})/)[1];
            const acc = await db.getAccount(key);
            assert.equal(acc.status, 'AVAILABLE'); assert.equal(acc.price, '150k');
            assert.ok(acc.cardMessageId, 'lưu id tin card để cập nhật SOLD sau này');
        } finally { cardRenderer.fetchBuffer = realFetch; }
    });

    await test('/stock acc: bắt buộc sotien + seller; tùy chọn rỗng = NON; ô riêng ưu tiên hơn nhapnhanh; credential được mã hóa', async () => {
        const { ChannelType } = require('discord.js');
        registry.set(STOCK_CAT, { id: STOCK_CAT, name: 'Stock', type: ChannelType.GuildCategory, guildId: 'G' });
        const json = require(path.join(root, 'commands/stock')).data.toJSON();
        const sub = json.options[0];
        assert.equal(sub.name, 'acc');
        const req = sub.options.filter(o => o.required).map(o => o.name);
        assert.deepEqual(req, ['sotien', 'seller']);
        const optNames = sub.options.filter(o => !o.required).map(o => o.name);
        for (const n of ['kenh', 'nhapnhanh', 'username', 'primaryemail', 'recoverycode', 'securityemail', 'password', 'secretkey', 'capes', 'rank']) assert.ok(optNames.includes(n), 'thiếu ô ' + n);
        assert.ok(!optNames.includes('statshpx') && !optNames.includes('statsdonut'));

        const mk = (strings, sellerId = SELLER, kenh = null) => ({
            isChatInputCommand: () => true, commandName: 'stock', user: { id: OWNER, bot: false }, member: makeMember(OWNER), client, guild, guildId: guild.id,
            channelId: 'CUR', channel: makeChannel('lenh'), replies: [], edits: [], deferred: false,
            options: { getSubcommand: () => 'acc', getString: (k) => strings[k] ?? null, getUser: () => ({ id: sellerId }), getBoolean: () => kenh },
            async reply(x) { this.replies.push(x); }, async deferReply() { this.deferred = true; },
            async editReply(x) { this.edits.push(x); return { id: 'M2', channelId: 'CUR' }; }, async followUp(x) { this.replies.push(x); }
        });

        // seller không phải Owner / Staff -> từ chối, không tạo kênh
        const before = guild.channels.created.length;
        const bad = mk({ sotien: '100k', username: 'stk1' }, '800000000000000077');
        await index.handleInteraction(bad);
        assert.ok(JSON.stringify(bad.edits).includes('không thể đứng bán'));
        assert.equal(guild.channels.created.length, before);

        // role Seller (đặt bằng /staff role loai:Seller): đứng tên seller được, và tự gõ /stock acc được dù không phải Staff
        await runtime.setOverride('SELLER_ROLE_ID@G', '950000000000000001');
        const SELLER_ROLE_USER = '800000000000000088';
        const bySellerRole = mk({ sotien: '30k', username: 'stk2' }, SELLER_ROLE_USER, false);
        await index.handleInteraction(bySellerRole);
        assert.equal((await db.getAccount('stk2'))?.sellerId, SELLER_ROLE_USER, 'người có role Seller đứng tên được ');
        const selfSell = mk({ sotien: '30k', username: 'stk3' }, SELLER_ROLE_USER, false);
        selfSell.user = { id: SELLER_ROLE_USER, bot: false }; selfSell.member = makeMember(SELLER_ROLE_USER, ['950000000000000001']);
        await index.handleInteraction(selfSell);
        assert.ok(await db.getAccount('stk3'), 'Seller tự đăng bán được');
        const noRole = mk({ sotien: '30k', username: 'stk4' }, SELLER);
        noRole.user = { id: '800000000000000099', bot: false }; noRole.member = makeMember('800000000000000099');
        await index.handleInteraction(noRole);
        assert.equal(await db.getAccount('stk4'), null, 'người không có role không đăng bán được');
        runtime.setOverride('SELLER_ROLE_ID@G', '-');

        // đủ thông tin: nhapnhanh + ô riêng (ô riêng thắng)
        const it = mk({
            sotien: '120k', username: 'stk1', password: 'RIENG',
            nhapnhanh: 'Username: sai\nPassword: NHAPNHANH\nPrimary Email: a@b.c\nCapes: Migrator, Vanilla'
        });
        await index.handleInteraction(it);
        assert.equal(guild.channels.created.length, before + 1, JSON.stringify(it.edits) + JSON.stringify(it.replies));
        const { ch, opts } = guild.channels.created.at(-1);
        assert.equal(opts.name, '✅・120k・2-cape');
        const posted = ch.sent.at(-1);
        assert.ok(JSON.stringify(posted.embeds[0].toJSON()).includes(`<@${SELLER}>`), 'Seller = người được chọn');
        const acc = await db.getAccount('stk1');
        assert.equal(acc.sellerId, SELLER); assert.equal(acc.rank, 'NON'); assert.equal(acc.hasCredentials, true);
        const creds = await db.getAccountCredentials('stk1');
        assert.equal(creds.password, 'RIENG'); assert.equal(creds.primaryEmail, 'a@b.c');
        assert.ok(!JSON.stringify(it.edits).includes('RIENG') && !JSON.stringify(posted).includes('RIENG'), 'không lộ mật khẩu');

        // bỏ trống username: card hiện NON, mã acc riêng; kenh=false thì đăng ngay kênh đang gõ lệnh
        const n = guild.channels.created.length;
        const it2 = mk({ sotien: '50k' }, SELLER, false);
        await index.handleInteraction(it2);
        assert.equal(guild.channels.created.length, n, 'kenh=false không tạo kênh');
        const key = JSON.stringify(it2.edits.at(-1).components).match(/buy_acc_(non[0-9a-f]{6})/)?.[1];
        assert.ok(key, 'mã acc non******');
        assert.equal((await db.getAccount(key)).rank, 'NON');
    });

    await test('.setqr: Owner cài / xem VietQR hộ người khác, người thường bị từ chối, sai cú pháp báo rõ', async () => {
        assert.deepEqual(parseSetQr('.setqr <@800000000000000050> MB 0123456789 Nguyen Van A'),
            { action: 'set', userId: '800000000000000050', bankName: 'MB', accountNumber: '0123456789', holder: 'NGUYEN VAN A' });
        assert.equal(parseSetQr('.setqr 800000000000000050 mbbank 1234-5678-90 tran thi b').accountNumber, '1234567890');
        assert.ok(parseSetQr('.setqr <@800000000000000050> MB abc TEN').error);
        assert.ok(parseSetQr('.setqr').error);
        assert.equal(parseSetQr('hello'), null);

        const ch = makeChannel('chat');
        const deny = msgFor(ch, SELLER, '.setqr <@800000000000000051> MB 0123456789 NGUYEN VAN A', staffMember());
        await index.handleMessage(deny);
        assert.ok(JSON.stringify(deny.replies).includes('chỉ dành riêng cho Owner'));
        assert.equal(await db.getStaffQR('800000000000000051'), null);

        const ok = msgFor(ch, OWNER, '.setqr <@800000000000000051> MB 0123456789 Nguyen Van A');
        await index.handleMessage(ok);
        const saved = await db.getStaffQR('800000000000000051');
        assert.equal(saved.bankName, 'MB'); assert.equal(saved.accountNumber, '0123456789'); assert.equal(saved.bankType, 'NGUYEN VAN A');
        assert.ok(JSON.stringify(ok.replies).includes('Đã cài thông tin VietQR'));

        const view = msgFor(ch, OWNER, '.setqr xem <@800000000000000051>');
        await index.handleMessage(view);
        assert.ok(JSON.stringify(view.replies).includes('0123456789'));
        const bad = msgFor(ch, OWNER, '.setqr <@800000000000000051> MB 12 X');
        await index.handleMessage(bad);
        assert.ok(JSON.stringify(bad.replies).includes('không hợp lệ'));
    });

    await test('/set_qr người thường: gửi Owner xác nhận, 5 phút chưa xác nhận thì sang Owner kế, hết Owner thì chờ; xác nhận mới lưu', async () => {
        const qrReq = require(path.join(root, 'utils/qrRequests'));
        const OWNER2 = '111111111111111112', OWNER3 = '111111111111111113', REQ = '800000000000000070';
        const dmMsgs = new Map();   // ownerId -> tin DM đã gửi (giả lập)
        const mkOwner = (id, opts) => {
            const u = makeUser(id, opts);
            u.send = async (x) => {
                if (u.dmFails) throw new Error('Cannot send messages to this user');
                u.dms.push(x);
                const msg = { id: nextId(), channelId: 'DM' + id, edits: [], async edit(p) { msg.edits.push(p); } };
                dmMsgs.set(id, msg);
                registry.set('DM' + id, { id: 'DM' + id, messages: { fetch: async () => msg } });
                return msg;
            };
            return u;
        };
        const o1 = mkOwner(OWNER), o2 = mkOwner(OWNER2), o3 = mkOwner(OWNER3);
        const requester = makeUser(REQ);
        runtime.setExtraOwners('G', [OWNER2, OWNER3]);
        const realNow = Date.now;
        try {
            const vals = { bank_name: 'MB', account_number: '0123 456 789', bank_type: 'nguyen van a' };
            const it = {
                isChatInputCommand: () => true, commandName: 'set_qr', user: { id: REQ, bot: false }, member: makeMember(REQ), client, guild, guildId: guild.id,
                channelId: 'CUR', channel: makeChannel('lenh'), replies: [], edits: [],
                options: { getString: (k) => vals[k] ?? null },
                async reply(x) { this.replies.push(x); }, async deferReply() {}, async editReply(x) { this.edits.push(x); return {}; }, async followUp(x) { this.replies.push(x); }
            };
            await index.handleInteraction(it);   // người thường dùng được (không cần Staff)
            assert.ok(JSON.stringify(it.edits).includes('Đã gửi yêu cầu cho Owner xác nhận'));
            assert.equal(await db.getStaffQR(REQ), null, 'chưa xác nhận thì chưa lưu');
            assert.equal(o1.dms.length, 1, 'gửi Owner đầu tiên'); assert.equal(o2.dms.length, 0);
            const emb = JSON.stringify(o1.dms[0].embeds[0].toJSON());
            assert.ok(emb.includes('0123456789') && emb.includes('NGUYEN VAN A'));
            const customIds = o1.dms[0].components[0].components.map(c => c.toJSON().custom_id);
            assert.ok(customIds[0].startsWith('qrreq_ok_G_') && customIds[1].startsWith('qrreq_no_G_'));

            await qrReq.advanceDueQrRequests(client, guild);
            assert.equal(o2.dms.length, 0, 'chưa đủ 5 phút thì chưa chuyển');
            Date.now = () => realNow() + 6 * 60_000;
            await qrReq.advanceDueQrRequests(client, guild);
            assert.equal(o2.dms.length, 1, 'quá 5 phút: chuyển Owner kế tiếp'); assert.equal(o3.dms.length, 0);
            Date.now = () => realNow() + 12 * 60_000;
            await qrReq.advanceDueQrRequests(client, guild);
            assert.equal(o3.dms.length, 1, 'tiếp 5 phút: Owner cuối');
            Date.now = () => realNow() + 60 * 60_000;
            await qrReq.advanceDueQrRequests(client, guild);
            assert.equal(o1.dms.length + o2.dms.length + o3.dms.length, 3, 'gửi hết Owner rồi thì chỉ chờ, không gửi lại');
            Date.now = realNow;

            const click = (userId, cid) => ({
                isChatInputCommand: () => false, isModalSubmit: () => false, isButton: () => true,
                customId: cid, user: { id: userId }, guildId: null, guild: null, replies: [],
                async reply(x) { this.replies.push(x); }
            });
            const okId = customIds[0];
            const stranger = click('800000000000000099', okId);
            await index.handleInteraction(stranger);
            assert.ok(JSON.stringify(stranger.replies).includes('Chỉ Owner'));
            assert.equal(await db.getStaffQR(REQ), null);

            const approve = click(OWNER3, okId);   // Owner thứ 3 xác nhận (đã nhận được ở bước chuyển tiếp)
            await index.handleInteraction(approve);
            const saved = await db.getStaffQR(REQ);
            assert.equal(saved.accountNumber, '0123456789'); assert.equal(saved.bankType, 'NGUYEN VAN A'); assert.equal(saved.bankName, 'MB');
            for (const msg of dmMsgs.values()) assert.deepEqual(msg.edits.at(-1).components, [], 'mọi tin gửi Owner được bỏ nút');
            assert.ok(requester.dms.some(d => String(d.content).includes('đã xác nhận')), 'báo lại cho người yêu cầu');

            const again = click(OWNER, customIds[1]);
            await index.handleInteraction(again);
            assert.ok(JSON.stringify(again.replies).includes('đã được xử lý'), 'bấm lần 2 / Owner khác bấm sau không ghi đè');
            assert.equal((await db.getStaffQR(REQ)).accountNumber, '0123456789');

            // Owner đầu tắt DM: bỏ qua ngay, sang Owner kế
            o1.dmFails = true; o1.dms.length = 0; o2.dms.length = 0;
            vals.account_number = '0987654321';
            const it2 = { ...it, edits: [], replies: [] };
            await index.handleInteraction(it2);
            assert.equal(o2.dms.length, 1, 'Owner 1 tắt DM: gửi ngay cho Owner 2');
            // Gửi yêu cầu mới thì yêu cầu cũ còn chờ bị thay thế (nút cũ không dùng được nữa)
            const oldId = o2.dms[0].components[0].components[0].toJSON().custom_id;
            o1.dmFails = false;
            vals.account_number = '0555555555';
            await index.handleInteraction({ ...it, edits: [], replies: [] });
            const stale = click(OWNER2, oldId);
            await index.handleInteraction(stale);
            assert.ok(JSON.stringify(stale.replies).includes('đã được xử lý'), 'yêu cầu cũ đã bị thay thế');

            // Owner tự dùng /set_qr: có hiệu lực ngay, không cần xác nhận
            const itOwner = { ...it, user: { id: OWNER }, member: makeMember(OWNER), replies: [], edits: [] };
            vals.account_number = '0111222333';
            await index.handleInteraction(itOwner);
            assert.equal((await db.getStaffQR(OWNER)).accountNumber, '0111222333');
            vals.account_number = 'abc';
            const bad = { ...it, replies: [], edits: [] };
            await index.handleInteraction(bad);
            assert.ok(JSON.stringify(bad.replies).includes('không hợp lệ'));
        } finally { Date.now = realNow; runtime.setExtraOwners('G', []); }
    });

    console.log('\n[7] Close / hủy đơn / dọn dẹp');
    await test('Close đơn chưa thanh toán: trả tài khoản về AVAILABLE, khôi phục nút BUY', async () => {
        const { cardCh, cardMsg } = await seedAccount('close1');
        await buy('close1', '800000000000000001', cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const closeMsg = msgFor(ticketCh, SELLER, '.close', staffMember());
        await index.handleMessage(closeMsg);
        await new Promise(r => setTimeout(r, 20));
        assert.equal((await db.getAccount('close1')).status, 'AVAILABLE');
        assert.equal(await db.getTicket(ticketCh.id), null);
        assert.ok(cardMsg.edits.at(-1).components[0].components[0].data.custom_id.startsWith('buy_acc_'));
        assert.equal(cardCh.renamed.at(-1), '✅・190k・3-cape');
    });
    await test('khởi động lại: ticket mà kênh đã bị xóa lúc bot tắt -> trả tài khoản về AVAILABLE', async () => {
        const { cardCh, cardMsg } = await seedAccount('orphan1');
        await db.claimAccount('orphan1', { cardChannelId: cardCh.id, cardMessageId: cardMsg.id });
        await db.saveTicket('999999999999999999', { username: 'orphan1', buyerId: '800000000000000001', sellerId: SELLER, cardChannelId: cardCh.id, cardMessageId: cardMsg.id });
        await index.reconcileOnStartup();
        assert.equal((await db.getAccount('orphan1')).status, 'AVAILABLE');
        assert.equal(await db.getTicket('999999999999999999'), null);
    });
    await test('khởi động lại: tài khoản kẹt PROCESSING không còn ticket -> được giải phóng', async () => {
        await seedAccount('stuck1');
        await db.claimAccount('stuck1', {});
        await index.reconcileOnStartup();
        assert.equal((await db.getAccount('stuck1')).status, 'AVAILABLE');
    });

    console.log('\n[8] Ticket chỉ đóng bằng .close, kênh legit, sold');
    await test('khách nhắn "legit" trong ticket: KHÔNG bị đóng; khách gõ .close bị từ chối; staff gõ .close thì đóng', async () => {
        const buyer = users.get('800000000000000001');
        const { cardCh, cardMsg } = await seedAccount('auto1');
        await buy('auto1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_auto1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));

        for (const text of ['shop này legit không?', '+1 legit mfa', 'vouch nhé']) {
            await index.handleMessage(msgFor(ticketCh, buyer.id, text));
        }
        assert.ok(await db.getTicket(ticketCh.id), 'ticket phải còn');
        assert.equal(ticketCh.deleted, false);

        const byBuyer = msgFor(ticketCh, buyer.id, '.close');
        await index.handleMessage(byBuyer);
        assert.ok(JSON.stringify(byBuyer.replies).includes('Chỉ Staff hoặc Owner'));
        assert.ok(await db.getTicket(ticketCh.id), 'khách không đóng được ticket');

        await index.handleMessage(msgFor(ticketCh, SELLER, '.close', staffMember()));
        assert.equal(await db.getTicket(ticketCh.id), null, 'staff .close thì ticket bị đóng');
        await new Promise(r => setTimeout(r, C.CLOSE_DELAY_MS + 50));
        assert.equal(ticketCh.deleted, true);
    });
    await test('ticket giao thủ công (manual): khách nói "legit" cũng không mất kênh', async () => {
        const buyer = users.get('800000000000000001');
        const { cardCh, cardMsg } = await seedAccount('manual1');
        await db.wipeCredentials('manual1');
        await buy('manual1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_manual1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        assert.equal((await db.getTicket(ticketCh.id)).delivery, 'manual');
        await index.handleMessage(msgFor(ticketCh, buyer.id, 'legit không shop?'));
        assert.ok(await db.getTicket(ticketCh.id));
    });
    await test('Owner đóng cưỡng bức được khi DM chưa gửi; staff thường thì không', async () => {
        const buyer = makeUser('800000000000000004', { dmFails: true });
        const { cardCh, cardMsg } = await seedAccount('force1');
        await buy('force1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_force1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        await index.handleMessage(msgFor(ticketCh, SELLER, '.close', staffMember()));
        assert.ok(await db.getTicket(ticketCh.id), 'staff bị chặn');
        await index.handleMessage(msgFor(ticketCh, OWNER, '.close', makeMember(OWNER)));
        assert.equal(await db.getTicket(ticketCh.id), null, 'owner đóng được');
    });
    await test('kênh legit: đúng mẫu thì +1, react đúng 3 emoji, đổi tên 『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-<số>', async () => {
        legitUtil.resetLegitRenameState();
        const legitCh = makeChannel('legit', { id: LEGIT_CH });
        const a = msgFor(legitCh, '800000000000000001', 'chào mọi người');
        await index.handleMessage(a);
        assert.equal(a.reacts.length, 0, 'tin không đúng mẫu không được đếm');

        const b = msgFor(legitCh, '800000000000000001', `+1 legit <@${SELLER}> mfa`);
        await index.handleMessage(b);
        // khách 800...001 đã có đơn (Confirm ở các bước trước) nên được thả thêm emoji tiền ở cuối
        assert.deepEqual(b.reacts, [
            '<a:CanhXanh:1556987445437014116>',
            '<:minecraft_accept:1556987449996218409>',
            '<a:CanhXanh:1541014174312828968>',
            '💰'
        ]);
        assert.equal(legitCh.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-633');

        const c = msgFor(legitCh, '800000000000000777', `+1 legit <@${SELLER}> acc`);
        await index.handleMessage(c);
        assert.equal(c.reacts.length, 3, 'khách chưa mua thì không có emoji tiền');
        // lần 2 nằm trong khoảng giãn cách đổi tên: chưa đổi ngay (tránh bị Discord giới hạn), nhưng đã nhớ số mới nhất
        assert.equal(legitCh.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-633');
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), 635, 'bộ đếm (riêng theo server) tăng đúng +1 mỗi lần');
        legitUtil.scheduleLegitRename(legitCh, 634, { force: true });
        assert.equal(legitCh.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-634');
    });
    await test('1 emoji legit lỗi: thử emoji custom dự phòng, không crash', async () => {
        legitUtil.resetLegitRenameState();
        const legitCh = registry.get(LEGIT_CH);
        const m = msgFor(legitCh, '800000000000000090', `+1 legit <@${SELLER}> x`);
        m.react = async (e) => {
            if (e.includes('1541014174312828968')) throw Object.assign(new Error('Unknown Emoji'), { code: 10014 });
            m.reacts.push(e);
        };
        const warn = console.warn; console.warn = () => {};
        await index.handleMessage(m);
        console.warn = warn;
        assert.equal(m.reacts.length, 3);
        assert.equal(m.reacts[0], '<a:CanhXanh:1556987445437014116>');
        assert.equal(m.reacts[2], '<a:CanhXanh:1561268756850937876>', 'emoji 3 lỗi -> dùng emoji dự phòng thứ nhất');
    });
    await test('emoji thứ 3 lỗi + dự phòng 1 lỗi -> dùng dự phòng 2; cả 3 lỗi -> bỏ qua vị trí', async () => {
        legitUtil.resetLegitRenameState();
        const legitCh = registry.get(LEGIT_CH);
        const bad = (...ids) => async function (e) {
            if (ids.some(id => e.includes(id))) throw Object.assign(new Error('Unknown Emoji'), { code: 10014 });
            this.reacts.push(e);
        };
        const warn = console.warn, err = console.error; console.warn = () => {}; console.error = () => {};
        const m1 = msgFor(legitCh, '800000000000000091', `+1 legit <@${SELLER}> x`);
        m1.react = bad('1541014174312828968', '1561268756850937876');
        await index.handleMessage(m1);
        const m2 = msgFor(legitCh, '800000000000000092', `+1 legit <@${SELLER}> y`);
        m2.react = bad('1541014174312828968', '1561268756850937876', '1519732018215129090');
        await index.handleMessage(m2);
        console.warn = warn; console.error = err;
        assert.equal(m1.reacts.length, 3);
        assert.equal(m1.reacts[2], '<a:canhxanh2:1519732018215129090>');
        assert.equal(m2.reacts.length, 2, 'không thay bằng emoji thường');
    });
    await test('không react được emoji nào: không có emoji thường, ghi nhớ tin đã đếm để không đếm lại khi khởi động', async () => {
        legitUtil.resetLegitRenameState();
        const m = msgFor(registry.get(LEGIT_CH), '800000000000000093', `+1 legit <@${SELLER}> z`);
        m.id = 'noreact-1';
        m.react = async () => { throw Object.assign(new Error('Unknown Emoji'), { code: 10014 }); };
        const warn = console.warn, err = console.error; console.warn = () => {}; console.error = () => {};
        await index.handleMessage(m);
        console.warn = warn; console.error = err;
        assert.equal(m.reacts.length, 0);
        assert.ok((await db.getSetting('LEGIT_NOREACT_' + guild.id)).includes(m.id));
    });
    await test('chống spam kênh legit: cùng 1 người gửi liên tiếp chỉ đếm 1 lần', async () => {
        const old = C.LEGIT_COOLDOWN_SEC; C.LEGIT_COOLDOWN_SEC = 60;
        const legitCh = registry.get(LEGIT_CH);
        const before = await db.getSetting('LEGIT_COUNT_' + guild.id);
        const m1 = msgFor(legitCh, '800000000000000077', `+1 legit <@${SELLER}> a`);
        const m2 = msgFor(legitCh, '800000000000000077', `+1 legit <@${SELLER}> b`);
        await index.handleMessage(m1); await index.handleMessage(m2);
        C.LEGIT_COOLDOWN_SEC = old;
        assert.equal(m1.reacts.length, 3); assert.equal(m2.reacts.length, 0);
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), before + 1);
    });
    await test('legit xong thì lịch nhắc vouch của khách bị hủy', async () => {
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('rem0');
        await buy('rem0', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_rem0', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const col = FakeMongoClient.last.db('autobuy').collection('reminders');
        assert.ok(col.docs.some(d => d.buyerId === buyer.id));
        await index.handleMessage(msgFor(registry.get(LEGIT_CH), buyer.id, `+1 legit <@${SELLER}> mfa`));
        assert.ok(!col.docs.some(d => d.buyerId === buyer.id));
    });
    await test('"sold" ở kênh KHÁC (không phải kênh bán hàng) bị bỏ qua', async () => {
        const general = makeChannel('general');
        const m = msgFor(general, SELLER, 'sold', staffMember());
        await index.handleMessage(m);
        assert.equal(general.parentSet, null); assert.equal(general.renamed.length, 0); assert.equal(m.deleted, false);
    });
    await test('"sold" của người không có quyền bị bỏ qua', async () => {
        const { cardCh } = await seedAccount('sold0');
        const m = msgFor(cardCh, '800000000000000001', 'sold');
        await index.handleMessage(m);
        assert.equal(cardCh.parentSet, null);
        assert.equal((await db.getAccount('sold0')).status, 'AVAILABLE');
    });
    await test('"sold" ở kênh bán hàng: đổi ❌, sang danh mục Sold, đánh dấu SOLD, xóa credential', async () => {
        const { cardCh, cardMsg } = await seedAccount('sold1');
        const m = msgFor(cardCh, SELLER, 'Sold', staffMember());
        await index.handleMessage(m);
        assert.equal(cardCh.renamed.at(-1), '❌・190k・3-cape');
        assert.equal(cardCh.parentSet, SOLD_CAT);
        assert.equal((await db.getAccount('sold1')).status, 'SOLD');
        assert.equal(await db.getAccountCredentials('sold1'), null);
        assert.ok(m.deleted);
        assert.ok(cardMsg.edits.at(-1).components[0].components[0].data.custom_id.startsWith('sold_acc_'));
        assert.ok(JSON.stringify(cardCh.sent).includes('Acc đã được bán'));
    });

    await test('"sold": danh mục Sold không thuộc server / danh mục đầy -> vẫn đánh dấu SOLD và báo rõ lý do trong kênh', async () => {
        const old = process.env.SOLD_CATEGORY_ID;
        // (a) danh mục không tồn tại trong server này
        process.env.SOLD_CATEGORY_ID = '999999999999999999';
        runtime.clearOverrides();
        const a = await seedAccount('sold2');
        await index.handleMessage(msgFor(a.cardCh, SELLER, 'sold', staffMember()));
        assert.equal(a.cardCh.parentSet, null);
        assert.equal((await db.getAccount('sold2')).status, 'SOLD');
        assert.ok(JSON.stringify(a.cardCh.sent).includes('không thuộc server này'), 'phải báo danh mục Sold không thuộc server');
        // (b) danh mục đầy 50 kênh (Discord trả 50035)
        process.env.SOLD_CATEGORY_ID = SOLD_CAT;
        const b = await seedAccount('sold3');
        b.cardCh.setParent = async () => { throw Object.assign(new Error('Maximum number of channels in category reached (50)'), { code: 50035 }); };
        const logErr = console.error; console.error = () => {};
        await index.handleMessage(msgFor(b.cardCh, SELLER, 'sold', staffMember()));
        console.error = logErr;
        assert.equal((await db.getAccount('sold3')).status, 'SOLD');
        assert.ok(JSON.stringify(b.cardCh.sent).includes('đã đầy'), 'phải báo danh mục đầy');
        process.env.SOLD_CATEGORY_ID = old;
    });

    console.log('\n[8b] payOS: kênh riêng từng seller, tự kiểm tra thanh toán và tự giao acc');
    const payosMod = require(path.join(root, 'utils/payos'));
    const payosOrig = { c: payosMod.createPaymentLink, g: payosMod.getPaymentInfo, x: payosMod.cancelPaymentLink, t: payosMod.testChannel };
    let payosStatus = 'PENDING', payosCalls = [], payosCancelled = [], payosCreateFails = false, payosPaidAmount = null, payosInfoFails = false;
    payosMod.createPaymentLink = async (creds, p) => {
        payosCalls.push({ creds, p });
        if (payosCreateFails) throw new Error('payOS từ chối: sai khóa');
        return { ...p, paymentLinkId: 'pl_' + p.orderCode, qrCode: '00020101021238' + p.orderCode, accountNumber: '9999888', accountName: 'SHOP TEST' };
    };
    payosMod.getPaymentInfo = async (creds, orderCode) => {
        if (payosInfoFails) throw new Error('payOS timeout');
        return { status: payosStatus, amount: 190000, amountPaid: payosStatus === 'PAID' ? (payosPaidAmount ?? 190000) : 0, orderCode };
    };
    payosMod.cancelPaymentLink = async (creds, orderCode) => { payosCancelled.push(orderCode); return {}; };
    payosMod.testChannel = async (creds) => { if (creds.apiKey === 'bad') throw new Error('payOS từ chối: Invalid api key'); return {}; };
    const ticketWith = (ch) => db.getTicket(ch.id);

    await test('chữ ký tạo link payOS đúng định dạng HMAC-SHA256 theo thứ tự chữ cái', async () => {
        const crypto = require('crypto');
        const body = { amount: 3000, cancelUrl: 'https://c', description: 'VQRIO123', orderCode: 123, returnUrl: 'https://r' };
        const expected = crypto.createHmac('sha256', 'key').update('amount=3000&cancelUrl=https://c&description=VQRIO123&orderCode=123&returnUrl=https://r').digest('hex');
        assert.equal(payosMod.signCreateBody(body, 'key'), expected);
    });
    await test('seller KHÔNG có kênh payOS: giữ nguyên VietQR + Confirm tay, không gọi payOS', async () => {
        payosCalls = [];
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay0');
        await buy('pay0', buyer.id, cardCh, cardMsg);
        const t = await ticketWith(guild.channels.created.at(-1).ch);
        assert.equal(payosCalls.length, 0);
        assert.ok(!t.payos);
    });
    await db.savePayosChannel(SELLER, { clientId: 'cid', apiKey: 'ak', checksumKey: 'ck' }, OWNER);
    await test('seller có kênh payOS: tạo link bằng khóa của seller, gửi QR đính kèm, lưu payos vào ticket', async () => {
        payosCalls = []; payosStatus = 'PENDING';
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay1');
        await buy('pay1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        assert.equal(payosCalls.length, 1);
        assert.deepEqual(payosCalls[0].creds, { clientId: 'cid', apiKey: 'ak', checksumKey: 'ck' });
        assert.equal(payosCalls[0].p.amount, 190000);
        assert.ok(payosCalls[0].p.description.length <= 25);
        const sent = ticketCh.sent[0];
        assert.equal(sent.files.length, 1);
        assert.ok(JSON.stringify(sent.embeds[0].data).includes('tự động giao tài khoản'));
        const t = await ticketWith(ticketCh);
        assert.equal(t.payos.state, 'pending'); assert.equal(t.payos.sellerId, SELLER); assert.equal(t.payos.amount, 190000);
        assert.equal(t.confirmed, false);
    });
    await test('khóa payOS được lưu MÃ HÓA, không có khóa dạng rõ trong DB', async () => {
        const raw = JSON.stringify(FakeMongoClient.last.db('autobuy').collection('payos_channels').docs);
        assert.ok(raw.includes('enc') && !raw.includes('"ak"') && !raw.includes('checksumKey'));
    });
    await test('chưa thanh toán: bot không giao; khi payOS báo PAID đủ tiền: tự giao acc, ghi doanh thu, hẹn nhắc legit trong kênh', async () => {
        const ticketCh = guild.channels.created.at(-1).ch; ticketCh.guild = guild;
        const buyer = users.get('800000000000000002');
        const dmBefore = buyer.dms.length;
        await index.runPayosChecks();
        assert.equal((await ticketWith(ticketCh)).confirmed, false);
        assert.equal(buyer.dms.length, dmBefore);
        payosStatus = 'PAID';
        await index.runPayosChecks();
        const t = await ticketWith(ticketCh);
        assert.equal(t.confirmed, true); assert.equal(t.payos.state, 'paid'); assert.equal(t.delivery, 'dm');
        assert.equal(buyer.dms.length, dmBefore + 1);
        assert.ok(buyer.dms.at(-1).embeds[0].data.description.includes('`pw-pay1`'));
        assert.equal((await db.getAccount('pay1')).status, 'SOLD');
        assert.ok(JSON.stringify(ticketCh.sent).includes('qua payOS'));
        assert.ok(FakeMongoClient.last.db('autobuy').collection('reminders').docs.some(d => d._id === ticketCh.id));
        await index.runPayosChecks();   // chạy lại: không giao lần 2
        assert.equal(buyer.dms.length, dmBefore + 1);
    });
    await test('link hết hạn: ngừng theo dõi, báo staff bấm Confirm tay, không tự giao', async () => {
        payosStatus = 'PENDING';
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay2');
        await buy('pay2', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        payosStatus = 'EXPIRED';
        await index.runPayosChecks();
        const t = await ticketWith(ticketCh);
        assert.equal(t.payos.state, 'expired'); assert.equal(t.confirmed, false);
        assert.ok(JSON.stringify(ticketCh.sent).includes('hết hạn'));
        const n = ticketCh.sent.length;
        await index.runPayosChecks();
        assert.equal(ticketCh.sent.length, n, 'không báo lặp');
    });
    await test('payOS báo PAID nhưng thiếu tiền: KHÔNG tự giao, báo staff, không báo lặp', async () => {
        payosStatus = 'PENDING'; payosPaidAmount = null;
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay2b');
        await buy('pay2b', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const dmBefore = buyer.dms.length;
        payosStatus = 'PAID'; payosPaidAmount = 100000;
        await index.runPayosChecks();
        const t = await ticketWith(ticketCh);
        payosPaidAmount = null;
        assert.equal(t.payos.state, 'underpaid'); assert.equal(t.confirmed, false);
        assert.equal(buyer.dms.length, dmBefore, 'thiếu tiền thì không được gửi acc');
        assert.equal((await db.getAccount('pay2b')).status, 'PROCESSING');
        assert.ok(JSON.stringify(ticketCh.sent).includes('Confirm'));
        const n = ticketCh.sent.length;
        await index.runPayosChecks();
        assert.equal(ticketCh.sent.length, n, 'không báo lặp');
    });
    await test('link payOS bị hủy: ngừng theo dõi, báo staff, không tự giao', async () => {
        payosStatus = 'PENDING';
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay2c');
        await buy('pay2c', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        payosStatus = 'CANCELLED';
        await index.runPayosChecks();
        const t = await ticketWith(ticketCh);
        assert.equal(t.payos.state, 'cancelled'); assert.equal(t.confirmed, false);
        assert.ok(JSON.stringify(ticketCh.sent).includes('đã bị hủy'));
    });
    await test('hỏi payOS lỗi liên tục: báo 1 lần trong ticket, vẫn không giao; hết lỗi thì chạy lại bình thường', async () => {
        payosStatus = 'PENDING';
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay2d');
        await buy('pay2d', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        payosInfoFails = true;
        for (let i = 0; i < 15; i++) await index.runPayosChecks();
        payosInfoFails = false;
        const alerts = ticketCh.sent.filter(m => JSON.stringify(m).includes('không hỏi được trạng thái thanh toán'));
        assert.equal(alerts.length, 1, 'chỉ báo đúng 1 lần');
        assert.equal((await ticketWith(ticketCh)).confirmed, false);
        payosStatus = 'PAID';
        await index.runPayosChecks();
        assert.equal((await ticketWith(ticketCh)).confirmed, true, 'hết lỗi thì tự giao bình thường');
        payosStatus = 'PENDING';
    });
    await test('tạo link payOS lỗi: ticket vẫn tạo bằng VietQR, báo xác nhận thủ công', async () => {
        payosStatus = 'PENDING'; payosCreateFails = true;
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay3');
        await buy('pay3', buyer.id, cardCh, cardMsg);
        payosCreateFails = false;
        const ticketCh = guild.channels.created.at(-1).ch;
        const t = await ticketWith(ticketCh);
        assert.ok(t && !t.payos);
        assert.ok(JSON.stringify(ticketCh.sent).includes('xác nhận thủ công'));
    });
    await test('đóng ticket đang chờ payOS: hủy link payOS', async () => {
        payosCancelled = []; payosStatus = 'PENDING';
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('pay4');
        await buy('pay4', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const t = await ticketWith(ticketCh);
        await index.handleCancelTicket(ticketCh.id);
        await new Promise(r => setTimeout(r, 20));
        assert.deepEqual(payosCancelled, [t.payos.orderCode]);
    });
    const modalIt = (userId, targetId, vals, member) => {
        const it = {
            customId: 'modal_payos_' + targetId, user: { id: userId }, member, guild, guildId: guild.id, replies: [], edits: [],
            fields: { getTextInputValue: (k) => vals[k] },
            isChatInputCommand: () => false, isModalSubmit: () => true, isButton: () => false,
            async reply(x) { it.replies.push(x); }, async deferReply() {}, async editReply(x) { it.edits.push(x); }
        };
        return it;
    };
    await test('form /payos set: khóa sai thì KHÔNG lưu; khóa đúng thì lưu cho chính mình; staff không cài hộ người khác được', async () => {
        const S2 = '800000000000000555';
        const bad = modalIt(S2, S2, { client_id: 'client-xx', api_key: 'bad', checksum_key: 'checksum-xx' }, makeMember(S2, [STAFF_ROLE]));
        await index.handleInteraction(bad);
        assert.ok(lastText(bad).includes('Chưa lưu'));
        assert.equal(await db.hasPayosChannel(S2), false);
        const ok = modalIt(S2, S2, { client_id: 'client-xx', api_key: 'good-key', checksum_key: 'checksum-xx' }, makeMember(S2, [STAFF_ROLE]));
        await index.handleInteraction(ok);
        assert.ok(lastText(ok).includes('Đã lưu kênh payOS'));
        assert.equal((await db.getPayosChannel(S2)).apiKey, 'good-key');
        const other = modalIt(S2, '800000000000000556', { client_id: 'client-xx', api_key: 'good-key', checksum_key: 'checksum-xx' }, makeMember(S2, [STAFF_ROLE]));
        await index.handleInteraction(other);
        assert.ok(lastText(other).includes('chính mình'));
        assert.equal(await db.hasPayosChannel('800000000000000556'), false);
        await db.deletePayosChannel(S2);
    });
    await db.deletePayosChannel(SELLER);
    Object.assign(payosMod, { createPaymentLink: payosOrig.c, getPaymentInfo: payosOrig.g, cancelPaymentLink: payosOrig.x, testChannel: payosOrig.t });

    console.log('\n[9] Nhắc vouch (lưu DB, tối đa 3 lần) và /done');
    await test('nhắc vouch: gửi đúng 3 lần rồi dừng, không spam', async () => {
        const u = makeUser('800000000000000009');
        const remCh = makeChannel('ticket-rem', { id: 'remtest' });
        await db.scheduleVouchReminder({ channelId: 'remtest', buyerId: u.id, sellerId: SELLER, username: 'x' }, -1000);
        const col = FakeMongoClient.last.db('autobuy').collection('reminders');
        for (let i = 0; i < 6; i++) {
            await index.runVouchReminders();
            const d = col.docs.find(r => r._id === 'remtest');
            if (d) d.nextAt = 0;   // giả lập thời gian trôi qua
        }
        assert.equal(remCh.sent.length, 3);
        assert.equal(u.dms.length, 0);
        assert.ok(!col.docs.some(r => r._id === 'remtest'));
    });
    await test('nhắc vouch: nhắc trong kênh ticket, KHÔNG DM; kênh đã xóa thì bỏ lịch', async () => {
        const u = makeUser('800000000000000019');
        const tk = makeChannel('ticket-lq');
        await db.scheduleVouchReminder({ channelId: tk.id, buyerId: u.id, sellerId: SELLER, username: 'lqx' }, -1000);
        await index.runVouchReminders();
        assert.equal(u.dms.length, 0, 'không được DM');
        assert.equal(tk.sent.length, 1);
        assert.ok(String(tk.sent[0].content).includes(`<@${u.id}>`) && String(tk.sent[0].content).includes('+1 legit'));
        const col = FakeMongoClient.last.db('autobuy').collection('reminders');
        await db.scheduleVouchReminder({ channelId: 'kenh-da-xoa', buyerId: u.id, sellerId: SELLER, username: 'lqy' }, -1000);
        await index.runVouchReminders();
        assert.equal(u.dms.length, 0);
        assert.ok(!col.docs.some(r => r._id === 'kenh-da-xoa'));
    });
    await test('/done bị chặn nếu ticket đã Confirm (tránh cộng trùng), dùng được ở kênh khác', async () => {
        const done = require(path.join(root, 'commands/done'));
        const buyer = users.get('800000000000000001');
        const { cardCh, cardMsg } = await seedAccount('done1');
        await buy('done1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_done1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const mk = (channelId) => ({
            member: staffMember(), channelId, client, user: { id: SELLER, username: 's', displayAvatarURL: () => null }, replies: [],
            options: { getUser: () => ({ id: '800000000000000050' }), getString: () => '1.500.000đ', getInteger: () => null },
            async reply(x) { this.replies.push(x); }
        });
        const blocked = mk(ticketCh.id); await done.execute(blocked);
        assert.ok(JSON.stringify(blocked.replies).includes('đã được ghi'));
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === '800000000000000050'), undefined);

        const ok = mk('123123123123123123'); await done.execute(ok);
        const rec = (await db.getTopCustomers(50)).find(c => c._id === '800000000000000050');
        assert.equal(rec.totalSpent, 1500000);
    });
    await test('/done cộng được tiền khi ticket đã Confirm nhưng doanh thu chưa ghi (Confirm lỗi giữa chừng), và chỉ cộng 1 lần', async () => {
        const done = require(path.join(root, 'commands/done'));
        const buyer = users.get('800000000000000001');
        const { cardCh, cardMsg } = await seedAccount('done2');
        await buy('done2', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_done2', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        await db.updateTicket(ticketCh.id, { revenueRecorded: false });   // giả lập: Confirm đã khóa đơn nhưng chưa ghi được doanh thu
        const CUST = '800000000000000051';
        const mk = () => ({
            member: staffMember(), channelId: ticketCh.id, client, user: { id: SELLER, username: 's', displayAvatarURL: () => null }, replies: [],
            options: { getUser: () => ({ id: CUST }), getString: () => '200k', getInteger: () => null },
            async reply(x) { this.replies.push(x); }
        });
        const first = mk(); await done.execute(first);
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === CUST).totalSpent, 200000, '/done phải cộng tiền');
        const second = mk(); await done.execute(second);
        assert.ok(JSON.stringify(second.replies).includes('đã được ghi'));
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === CUST).totalSpent, 200000, 'không cộng trùng');
    });
    await test('/done trong ticket CHƯA Confirm: ghi doanh thu và Confirm sau đó không cộng trùng', async () => {
        const done = require(path.join(root, 'commands/done'));
        const buyer = users.get('800000000000000002');
        const { cardCh, cardMsg } = await seedAccount('done3');
        await buy('done3', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        const CUST = '800000000000000052';
        const it = { member: staffMember(), channelId: ticketCh.id, client, user: { id: SELLER, username: 's', displayAvatarURL: () => null }, replies: [],
            options: { getUser: () => ({ id: CUST }), getString: () => '300k', getInteger: () => null }, async reply(x) { this.replies.push(x); } };
        await done.execute(it);
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === CUST).totalSpent, 300000);
        const before = (await db.getTopCustomers(50)).find(c => c._id === buyer.id)?.totalSpent || 0;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_done3', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const after = (await db.getTopCustomers(50)).find(c => c._id === buyer.id)?.totalSpent || 0;
        assert.equal(after, before, 'Confirm sau /done không cộng thêm lần nữa');
    });
    await test('bảng xếp hạng: mỗi lần /done là sửa lại bảng của TẤT CẢ server (mỗi server 1 bảng)', async () => {
        const done = require(path.join(root, 'commands/done'));
        const mkBoard = (key) => {
            const ch = makeChannel('bxh-' + key); ch.guild = guild;
            const msg = { id: nextId(), edits: [], async edit(p) { msg.edits.push(p); } };
            ch.messages.fetch = async () => msg;
            return { ch, msg };
        };
        const A = mkBoard('a'), B = mkBoard('b');
        await db.saveSetting('LEADERBOARD_MESSAGE_SERVER_A', { channelId: A.ch.id, messageId: A.msg.id });
        await db.saveSetting('LEADERBOARD_MESSAGE_SERVER_B', { channelId: B.ch.id, messageId: B.msg.id });
        const it = { member: staffMember(), channelId: '123123123123123124', client, user: { id: SELLER, username: 's', displayAvatarURL: () => null }, replies: [],
            options: { getUser: () => ({ id: '800000000000000053' }), getString: () => '9.9M', getInteger: () => null }, async reply(x) { this.replies.push(x); } };
        await done.execute(it);
        assert.equal(A.msg.edits.length, 1); assert.equal(B.msg.edits.length, 1);
        assert.ok(JSON.stringify(A.msg.edits[0]).includes('800000000000000053'), 'bảng có khách vừa done');
        // tin bảng bị xóa: bot quên bảng đó, không crash
        B.ch.messages.fetch = async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); };
        await done.execute(it);
        assert.equal(await db.getSetting('LEADERBOARD_MESSAGE_SERVER_B'), null);
        assert.equal(A.msg.edits.length, 2);
        await db.saveSetting('LEADERBOARD_MESSAGE_SERVER_A', null);
    });
    await test('.done @khách số_tiền [số_đơn]: Staff cộng tiền + sửa bảng xếp hạng; khách thường bị từ chối; sai cú pháp báo hướng dẫn', async () => {
        const here = makeChannel('chat-done', { id: '123123123123123199' });
        const CUST = '800000000000000054';
        const board = makeChannel('bxh-prefix'); board.guild = guild;
        const bmsg = { id: nextId(), edits: [], async edit(p) { bmsg.edits.push(p); } };
        board.messages.fetch = async () => bmsg;
        await db.saveSetting('LEADERBOARD_MESSAGE_PFX', { channelId: board.id, messageId: bmsg.id });

        const m = msgFor(here, SELLER, `.done <@${CUST}> 150k 2`, staffMember());
        await index.handleMessage(m);
        const rec = (await db.getTopCustomers(50)).find(c => c._id === CUST);
        assert.equal(rec.totalSpent, 150000); assert.equal(rec.totalOrders, 2);
        assert.ok(JSON.stringify(here.sent).includes('GHI NHẬN ĐƠN HÀNG'));
        assert.equal(bmsg.edits.length, 1, 'bảng xếp hạng được sửa ngay');

        await index.handleMessage(msgFor(here, SELLER, `.done ${CUST} 50k`, staffMember()));   // id trần, mặc định 1 đơn
        const rec2 = (await db.getTopCustomers(50)).find(c => c._id === CUST);
        assert.equal(rec2.totalSpent, 200000); assert.equal(rec2.totalOrders, 3);

        const guest = msgFor(here, '800000000000000001', `.done <@${CUST}> 1M`);
        await index.handleMessage(guest);
        assert.ok(JSON.stringify(guest.replies).includes('Staff'));
        for (const bad of ['.done', '.done abc 50k', `.done <@${CUST}>`, `.done <@${CUST}> 50k x`]) {
            const b = msgFor(here, SELLER, bad, staffMember());
            await index.handleMessage(b);
            assert.ok(JSON.stringify(b.replies).includes('Cú pháp'), bad);
        }
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === CUST).totalSpent, 200000, 'sai cú pháp không cộng tiền');
        await db.saveSetting('LEADERBOARD_MESSAGE_PFX', null);
    });
    await test('.bxh: nhớ tin mới nhất, chỉ cập nhật tin đó, có nút Làm mới', async () => {
        const { refreshLeaderboardMessage } = require(path.join(root, 'commands/leaderboard'));
        const ch = makeChannel('bxh-latest'); ch.guild = guild;
        const boards = [];
        ch.send = async (p) => {
            const b = { id: nextId(), channelId: ch.id, payload: p, edits: [], async edit(x) { b.edits.push(x); } };
            boards.push(b);
            return b;
        };
        ch.messages.fetch = async (id) => boards.find(b => b.id === id);
        const post = async () => {
            const m = msgFor(ch, SELLER, '.bxh', staffMember());
            m.guild = guild;
            await index.handleMessage(m);
        };
        await post(); await post();
        assert.equal(boards.length, 2);
        assert.ok(JSON.stringify(boards[1].payload).includes('btn_refresh_leaderboard'));
        assert.equal((await db.getSetting(`LEADERBOARD_MESSAGE_${guild.id}`)).messageId, boards[1].id);
        await refreshLeaderboardMessage(client);
        assert.equal(boards[0].edits.length, 0, 'bảng cũ không còn được cập nhật');
        assert.equal(boards[1].edits.length, 1);
        await db.saveSetting(`LEADERBOARD_MESSAGE_${guild.id}`, null);
    });
    await test('/test_stock: Staff nhận ảnh thử; người thường bị từ chối', async () => {
        const cmd = require(path.join(root, 'commands/test_stock'));
        const mk = (member, opts = {}) => {
            const out = { replies: [], edits: [] };
            return { out, it: { member, client, options: { getString: k => opts[k] ?? null },
                async reply(p) { out.replies.push(p); }, async deferReply() {}, async editReply(p) { out.edits.push(p); } } };
        };
        const a = mk(staffMember(), { username: 'abc', price: '200k' });
        await cmd.execute(a.it);
        assert.equal(a.out.edits.length, 1);
        assert.equal(a.out.edits[0].files[0].name, 'card.gif');
        const b = mk(makeMember('800000000000000001', []));
        await cmd.execute(b.it);
        assert.ok(JSON.stringify(b.out.replies).includes('Staff'));
        assert.equal(b.out.edits.length, 0);
    });
    await test('.tien @user +số / -số: Staff cộng trừ tổng chi tiêu, không âm; khách thường bị từ chối; sai cú pháp báo hướng dẫn', async () => {
        const here = makeChannel('chat-tien', { id: '123123123123123198' });
        const CUST = '800000000000000077';
        const tot = async () => (await db.getTopCustomers(100)).find(c => c._id === CUST)?.totalSpent;
        await index.handleMessage(msgFor(here, SELLER, `.tien <@${CUST}> +200k`, staffMember()));
        assert.equal(await tot(), 200000);
        await index.handleMessage(msgFor(here, SELLER, `.tien <@${CUST}> -50k`, staffMember()));
        assert.equal(await tot(), 150000);
        await index.handleMessage(msgFor(here, SELLER, `.tien <@${CUST}> -1M`, staffMember()));
        assert.equal(await tot(), 0, 'trừ quá số có thì về 0, không âm');
        await index.handleMessage(msgFor(here, SELLER, `.tien ${CUST} 500k`, staffMember()));
        assert.equal(await tot(), 500000, 'không dấu = đặt số tiền');
        await index.handleMessage(msgFor(here, SELLER, `.tien <@${CUST}> 120k`, staffMember()));
        assert.equal(await tot(), 120000, 'đặt lại ghi đè, không cộng dồn');
        await index.handleMessage(msgFor(here, SELLER, `.tien <@${CUST}> 0`, staffMember()));
        assert.equal(await tot(), 0);
        const guest = msgFor(here, '800000000000000001', `.tien <@${CUST}> +1M`);
        await index.handleMessage(guest);
        assert.ok(JSON.stringify(guest.replies).includes('Staff'));
        assert.equal(await tot(), 0);
        for (const bad of ['.tien', `.tien <@${CUST}>`, '.tien abc +50k']) {
            const b = msgFor(here, SELLER, bad, staffMember());
            await index.handleMessage(b);
            assert.ok(JSON.stringify(b.replies).includes('Cú pháp'), bad);
        }
        assert.equal(await tot(), 0);
    });
    await test('.done trong ticket đã Confirm: bị chặn, không cộng trùng', async () => {
        const buyer = users.get('800000000000000001');
        const { cardCh, cardMsg } = await seedAccount('done4');
        await buy('done4', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;
        await index.handleInteraction(buttonInteraction({ customId: 'ticket_confirm_done4', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh }));
        const m = msgFor(ticketCh, SELLER, '.done <@800000000000000055> 100k', staffMember());
        await index.handleMessage(m);
        assert.ok(JSON.stringify(m.replies).includes('đã được ghi'));
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === '800000000000000055'), undefined);
    });
    await test('/sticky đã nằm trong danh sách lệnh chỉ dành cho Staff', async () => {
        const it = { isChatInputCommand: () => true, commandName: 'sticky', member: makeMember('800000000000000001'), replies: [], async reply(x) { this.replies.push(x); } };
        await index.handleInteraction(it);
        assert.ok(JSON.stringify(it.replies).includes('Từ chối'));
    });


    console.log('\n[10] Sửa lỗi: giới hạn đơn, upsert không ghi đè PROCESSING, khôi phục khi Confirm lỗi, nhắc vouch nguyên tử');
    await test('mỗi khách chỉ mở được tối đa MAX_OPEN_TICKETS đơn chưa xác nhận (staff không bị giới hạn)', async () => {
        process.env.MAX_OPEN_TICKETS = '2';
        const greedy = '800000000000000020';
        makeUser(greedy);
        const outs = [];
        for (const n of ['lim1', 'lim2', 'lim3']) {
            const { cardCh, cardMsg } = await seedAccount(n);
            outs.push(await buy(n, greedy, cardCh, cardMsg));
        }
        process.env.MAX_OPEN_TICKETS = '50';
        assert.ok(lastText(outs[2]).includes('chưa hoàn tất'));
        assert.equal((await db.getAccount('lim3')).status, 'AVAILABLE', 'đơn bị từ chối không được giữ chỗ');
        assert.equal((await db.getAccount('lim1')).status, 'PROCESSING');
    });
    await test('upsertAccount không ghi đè tài khoản đang PROCESSING (không bán trùng khi đăng lại card / nạp lại)', async () => {
        await seedAccount('guard1');
        await db.claimAccount('guard1', {});
        assert.equal(await db.upsertAccount({ username: 'guard1', price: '1', status: 'AVAILABLE' }), null);
        assert.equal((await db.getAccount('guard1')).status, 'PROCESSING');
        assert.equal(await db.upsertAccount({ username: 'brandnew1', price: '1', status: 'AVAILABLE' }), 'brandnew1');
        assert.equal(await db.upsertAccount({ username: 'brandnew1', price: '2', status: 'AVAILABLE' }), 'brandnew1');
    });
    await test('Confirm lỗi giữa chừng: đơn không bị kẹt, .resend làm nốt (SOLD, doanh thu đúng 1 lần, gửi DM)', async () => {
        const buyer = makeUser('800000000000000005');
        const { cardCh, cardMsg } = await seedAccount('crash1');
        await buy('crash1', buyer.id, cardCh, cardMsg);
        const ticketCh = guild.channels.created.at(-1).ch;

        const original = db.recordCustomerPurchase;
        db.recordCustomerPurchase = async () => { throw new Error('mongo down'); };
        const it = buttonInteraction({ customId: 'ticket_confirm_crash1', user: { id: C.CONFIRM_USER_ID }, member: staffMember(), channel: ticketCh });
        await index.handleInteraction(it);
        db.recordCustomerPurchase = original;

        assert.ok(lastText(it).includes('Gửi lại thông tin'));
        const t = await db.getTicket(ticketCh.id);
        assert.equal(t.confirmed, true); assert.equal(t.delivery, 'pending');
        assert.ok(JSON.stringify(ticketCh.sent).includes('ticket_resend_crash1'), 'phải có nút gửi lại');
        assert.equal(buyer.dms.length, 0);

        const cmd = msgFor(ticketCh, SELLER, '.resend', staffMember());
        await index.handleMessage(cmd);
        assert.equal(buyer.dms.length, 1);
        assert.equal((await db.getAccount('crash1')).status, 'SOLD');
        assert.equal((await db.getTicket(ticketCh.id)).delivery, 'dm');
        const me = (await db.getTopCustomers(50)).find(c => c._id === buyer.id);
        assert.equal(me.totalSpent, 190000); assert.equal(me.totalOrders, 1);

        await index.handleMessage(msgFor(ticketCh, SELLER, '.resend', staffMember()));
        assert.equal(buyer.dms.length, 1, 'gửi lại lần 2 không được DM trùng');
        assert.equal((await db.getTopCustomers(50)).find(c => c._id === buyer.id).totalOrders, 1);
    });
    await test('nhắc vouch: 2 instance chạy cùng lúc chỉ nhắc 1 lần', async () => {
        const u = makeUser('800000000000000030');
        const dupCh = makeChannel('ticket-dup', { id: 'dup1' });
        await db.scheduleVouchReminder({ channelId: 'dup1', buyerId: u.id, sellerId: SELLER, username: 'x' }, -1000);
        await Promise.all([index.runVouchReminders(), index.runVouchReminders()]);
        assert.equal(dupCh.sent.length, 1);
    });

    console.log('\n[11] Quản lý Staff và kênh (Owner)');
    const mkCmd = (name, sub, { user = OWNER, opts = {} } = {}) => ({
        isChatInputCommand: () => true, commandName: name, user: { id: user, bot: false }, member: makeMember(user), client, guild, guildId: guild.id,
        replies: [], edits: [],
        options: {
            getSubcommand: () => sub,
            getUser: () => opts.user, getRole: () => opts.role, getChannel: () => opts.channel,
            getString: () => opts.str, getInteger: () => opts.int
        },
        async reply(x) { this.replies.push(x); }, async deferReply() {}, async editReply(x) { this.edits.push(x); }
    });
    await test('/staff chỉ Owner dùng được; add/remove có hiệu lực ngay và được lưu DB', async () => {
        const target = { id: '800000000000000040', bot: false };
        const denied = mkCmd('staff', 'add', { user: SELLER, opts: { user: target } });
        await index.handleInteraction(denied);
        assert.ok(JSON.stringify(denied.replies).includes('chỉ dành riêng cho Owner'));
        assert.equal(runtime.isExtraStaff(target.id, guild), false);

        const { checkStaffOrOwner } = require(path.join(root, 'utils/permissions'));
        assert.equal(checkStaffOrOwner(makeMember(target.id)), false);
        await index.handleInteraction(mkCmd('staff', 'add', { opts: { user: target } }));
        assert.equal(checkStaffOrOwner(makeMember(target.id)), true);
        assert.deepEqual(await db.getSetting('STAFF_USERS@' + guild.id), [target.id]);

        await index.handleInteraction(mkCmd('staff', 'remove', { opts: { user: target } }));
        assert.equal(checkStaffOrOwner(makeMember(target.id)), false);
    });
    await test('ticket mua acc riêng tư: Staff (role, /staff add) không được thêm; người mua, người bán, Owner có quyền', async () => {
        const target = { id: '800000000000000041', bot: false };
        await index.handleInteraction(mkCmd('staff', 'add', { opts: { user: target } }));
        const { cardCh, cardMsg } = await seedAccount('extra1');
        await buy('extra1', '800000000000000001', cardCh, cardMsg);
        const created = guild.channels.created.at(-1);
        const ids = created.opts.permissionOverwrites.map(o => o.id);
        assert.ok(!ids.includes(target.id) && !ids.includes(STAFF_ROLE), 'staff không được thấy ticket mua');
        const ticket = await db.getTicket(created.ch.id);
        for (const id of ['800000000000000001', ticket.sellerId, OWNER]) assert.ok(ids.includes(id), 'thiếu quyền cho ' + id);
        await index.handleMessage(msgFor(created.ch, OWNER, '.close', makeMember(OWNER)));
        assert.equal(await db.getTicket(created.ch.id), null);
        await index.handleInteraction(mkCmd('staff', 'remove', { opts: { user: target } }));
    });
    await test('/add_acc: giữ người bán đã chọn; acc mới hoặc đã SOLD thì lấy người nạp', async () => {
        const add = async (name) => index.handleInteraction({
            customId: 'modal_add_acc', user: { id: OWNER }, member: makeMember(OWNER), guild, guildId: guild.id,
            fields: { getTextInputValue: () => `Username: ${name}\nPassword: pw` },
            isChatInputCommand: () => false, isModalSubmit: () => true, isButton: () => false, async reply() {}
        });
        await seedAccount('keepseller');
        await add('keepseller');
        assert.equal((await db.getAccount('keepseller')).sellerId, SELLER);
        await add('newseller');
        assert.equal((await db.getAccount('newseller')).sellerId, OWNER);
        await db.updateAccount('keepseller', { status: 'SOLD' });
        await add('keepseller');
        assert.equal((await db.getAccount('keepseller')).sellerId, OWNER);
    });
    await test('Note (embed stock): không có dòng Card, 4 kênh + kênh bill mặc định chỉ nhận khi nằm trong server', async () => {
        const IDS = { dk: '1574315404644454410', dtt: '1574309755428675634', fa: '1574313118517956618', ly: '1574313882846101524', bill: '1574382993567522826' };
        const has = (ids) => ({ id: 'GN', channels: { cache: new Map(ids.map(i => [i, {}])) } });
        const full = has(Object.values(IDS));
        const note = buildStockNote({ guild: full });
        assert.ok(!/Card/i.test(note), 'không còn dòng Card');
        assert.ok(note.includes(`**Điều khoản:** <#${IDS.dk}>`));
        assert.ok(note.includes(`**Cách đổi thông tin:** <#${IDS.dtt}>`));
        assert.ok(note.includes(`**Nếu có 2fa:** <#${IDS.fa}>`));
        assert.ok(note.includes(`**Lưu ý:** <#${IDS.ly}>`));
        assert.equal(runtime.cfg('BILL_ID', full), IDS.bill, 'kênh bill mặc định');
        const other = has(['999999999999999999']);
        assert.equal(runtime.cfg('BILL_ID', other), '', 'server không có kênh đó thì không mượn');
        const bare = buildStockNote({ guild: other });
        assert.equal(bare, '', 'server khác không hiện kênh của server này');
        // biến môi trường luôn thắng mặc định
        process.env.BILL_KENH_LUUY = '123456789012345678';
        try { assert.ok(buildStockNote({ guild: full }).includes('<#123456789012345678>')); } finally { delete process.env.BILL_KENH_LUUY; }
    });
    await test('/config: đặt / xóa kênh ghi đè biến môi trường, chỉ Owner; legit_count đổi tên kênh', async () => {
        const NEW_BILL = '666666666666666666';
        const denied = mkCmd('config', 'set', { user: SELLER, opts: { str: 'BILL_ID', channel: { id: NEW_BILL } } });
        await index.handleInteraction(denied);
        assert.ok(JSON.stringify(denied.replies).includes('chỉ dành riêng cho Owner'));

        assert.equal(runtime.cfg('BILL_ID', guild), '');
        await index.handleInteraction(mkCmd('config', 'set', { opts: { str: 'BILL_ID', channel: { id: NEW_BILL } } }));
        assert.equal(runtime.cfg('BILL_ID', guild), NEW_BILL);
        assert.equal(await db.getSetting('CFG_BILL_ID@' + guild.id), NEW_BILL);
        assert.equal(runtime.cfg('BILL_ID', 'OTHER_GUILD'), '', 'server khác không thấy cấu hình này');
        await index.handleInteraction(mkCmd('config', 'clear', { opts: { str: 'BILL_ID' } }));
        assert.equal(runtime.cfg('BILL_ID', guild), '');

        legitUtil.resetLegitRenameState();
        const legitCh = registry.get(LEGIT_CH);
        await index.handleInteraction(mkCmd('config', 'legit_count', { opts: { int: 632 } }));
        assert.equal(legitCh.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-632');
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), 633);
    });
    await test('/config set: mục Danh mục Sold chọn nhầm kênh thường bị từ chối, chọn đúng danh mục thì lưu', async () => {
        const bad = mkCmd('config', 'set', { opts: { str: 'SOLD_CATEGORY_ID', channel: { id: '666666666666666601', type: 0 } } });
        await index.handleInteraction(bad);
        assert.ok(JSON.stringify(bad.replies).includes('phải là một **danh mục'), 'phải từ chối kênh thường');
        assert.notEqual(runtime.cfg('SOLD_CATEGORY_ID', guild), '666666666666666601');
        const good = mkCmd('config', 'set', { opts: { str: 'SOLD_CATEGORY_ID', channel: { id: SOLD_CAT, type: 4 } } });
        await index.handleInteraction(good);
        assert.equal(runtime.cfg('SOLD_CATEGORY_ID', guild), SOLD_CAT);
    });
    await test('/owner: chỉ Owner gốc thêm/bớt; Owner phụ có đủ quyền Owner nhưng không tự thêm Owner khác', async () => {
        const { isOwnerId, checkStaffOrOwner } = require(path.join(root, 'utils/permissions'));
        const co = { id: '800000000000000060', bot: false };
        const other = { id: '800000000000000061', bot: false };

        const denied = mkCmd('owner', 'add', { user: SELLER, opts: { user: co } });
        await index.handleInteraction(denied);
        assert.ok(JSON.stringify(denied.replies).includes('chỉ dành riêng cho Owner'));
        assert.equal(isOwnerId(co.id, guild), false);

        await index.handleInteraction(mkCmd('owner', 'add', { opts: { user: co } }));
        assert.equal(isOwnerId(co.id, guild), true);
        assert.equal(isOwnerId(co.id, 'GB'), false, 'Owner phụ chỉ có quyền ở server được thêm');
        assert.equal(checkStaffOrOwner(makeMember(co.id)), true);
        assert.deepEqual(await db.getSetting('OWNER_USERS@' + guild.id), [co.id]);

        // Owner phụ dùng được /config, nhưng không thêm được Owner khác
        const cfgUse = mkCmd('config', 'set', { user: co.id, opts: { str: 'BILL_ID', channel: { id: '666666666666666666' } } });
        await index.handleInteraction(cfgUse);
        assert.equal(runtime.cfg('BILL_ID', guild), '666666666666666666');
        await index.handleInteraction(mkCmd('config', 'clear', { user: co.id, opts: { str: 'BILL_ID' } }));
        const tryAdd = mkCmd('owner', 'add', { user: co.id, opts: { user: other } });
        await index.handleInteraction(tryAdd);
        assert.ok(JSON.stringify(tryAdd.replies).includes('Owner gốc'));
        assert.equal(isOwnerId(other.id, guild), false);

        // Không bỏ được Owner gốc
        const rmRoot = mkCmd('owner', 'remove', { opts: { user: { id: OWNER, bot: false } } });
        await index.handleInteraction(rmRoot);
        assert.ok(JSON.stringify(rmRoot.replies).includes('Không thể bỏ Owner gốc'));
        assert.equal(isOwnerId(OWNER, guild), true);
        assert.equal(isOwnerId(OWNER, 'GB'), true, 'Owner gốc có quyền ở mọi server');

        await index.handleInteraction(mkCmd('owner', 'remove', { opts: { user: co } }));
        assert.equal(isOwnerId(co.id, guild), false);
    });
    await test('/config check_emoji báo emoji nào bot thấy / không thấy, và quyền trong kênh legit', async () => {
        const fakeEmoji = { id: '1556987445437014116', guild: { name: 'Drew Store' } };
        client.guilds.cache.set('GFAKE', { id: 'GFAKE', available: true, emojis: { cache: new Collection([[fakeEmoji.id, fakeEmoji]]) } });
        const it = mkCmd('config', 'check_emoji');
        await index.handleInteraction(it);
        client.guilds.cache.delete('GFAKE');
        const out = JSON.stringify(it.edits);
        assert.ok(out.includes('thuộc server **Drew Store**'));
        assert.ok(out.includes('1541014174312828968') && out.includes('không thấy'));
    });
    await test('.help: Staff thấy đủ lệnh prefix + slash, Owner thấy thêm lệnh Owner, nội dung không vượt giới hạn Discord', async () => {
        const { buildHelpEmbed } = require(path.join(root, 'utils/help'));
        const text = (m) => JSON.stringify(buildHelpEmbed(m).toJSON());
        const guest = text(makeMember('800000000000000001'));
        assert.ok(!guest.includes('.close') && !guest.includes('/staff'));
        const staff = text(staffMember());
        for (const c of ['.close', '.resend', '.vietqr', 'sold', '/add_acc', '/stock', '/set_qr', '/restock', '/done', '/leaderboard', '/sticky', '/skin', '.done', '.taokenh', '.xoakenh', '/taokenh', '/xoakenh']) assert.ok(staff.includes(c), c);
        assert.ok(!staff.includes('/owner'));
        const owner = buildHelpEmbed(makeMember(OWNER)).toJSON();
        const ownerText = JSON.stringify(owner);
        for (const c of ['/owner', '/staff', '/config', 'check_emoji', '/set_kenhsold', 'legit_dem']) assert.ok(ownerText.includes(c), c);
        for (const f of owner.fields) assert.ok(f.value.length <= 1024, f.name);
    });
    await test('loadConfig nạp lại cấu hình + staff từ DB sau khi khởi động lại', async () => {
        const { loadConfig } = require(path.join(root, 'utils/config'));
        await db.saveSetting('CFG_KENH_2FA@' + guild.id, '123456789012345678');
        await db.saveSetting('STAFF_USERS@' + guild.id, ['800000000000000050']);
        await loadConfig();
        assert.equal(runtime.cfg('KENH_2FA', guild), '123456789012345678');
        assert.equal(runtime.cfg('KENH_2FA', 'OTHER_GUILD'), '');
        assert.equal(runtime.isExtraStaff('800000000000000050', guild), true);
        assert.equal(runtime.isExtraStaff('800000000000000050', 'GB'), false, 'staff không lan sang server khác');
        await db.saveSetting('CFG_KENH_2FA@' + guild.id, null); await db.saveSetting('STAFF_USERS@' + guild.id, null);
        await loadConfig();
        assert.equal(runtime.cfg('KENH_2FA', guild), '');
    });
    await test('cấu hình RIÊNG từng server: server A đặt không ảnh hưởng B; giá trị chung cũ chỉ áp dụng cho server chứa kênh đó; clear không rơi về giá trị chung', async () => {
        const { setConfig } = require(path.join(root, 'utils/config'));
        const CH_A = '777777777777777701', CH_B = '777777777777777702', LEGACY = '777777777777777799';
        const gA = { id: 'GA', channels: { cache: new Map([[CH_A, {}], [LEGACY, {}]]) }, roles: { cache: new Map() } };
        const gB = { id: 'GB', channels: { cache: new Map([[CH_B, {}]]) }, roles: { cache: new Map() } };
        runtime.setGuildResolver(id => ({ GA: gA, GB: gB })[id]);
        try {
            await setConfig('SOLD_CATEGORY_ID', CH_A, 'GA');
            await setConfig('SOLD_CATEGORY_ID', CH_B, 'GB');
            assert.equal(runtime.cfg('SOLD_CATEGORY_ID', gA), CH_A);
            assert.equal(runtime.cfg('SOLD_CATEGORY_ID', gB), CH_B);
            assert.equal(runtime.cfg('SOLD_CATEGORY_ID', 'GA'), CH_A);
            // giá trị chung cũ (chưa từng /config set theo server): chỉ server nào chứa kênh đó mới dùng
            runtime.setOverride('STOCK_ID', LEGACY);
            assert.equal(runtime.cfg('STOCK_ID', gA), LEGACY);
            assert.equal(runtime.cfg('STOCK_ID', gB), '', 'server B không chứa kênh nên không mượn');
            assert.equal(runtime.cfgSource('STOCK_ID', gA), 'db');
            // server A xóa mục: không rơi về giá trị chung cũ
            await setConfig('STOCK_ID', null, 'GA');
            assert.equal(runtime.cfg('STOCK_ID', gA), '');
            assert.equal(runtime.cfgSource('STOCK_ID', gA), 'none');
        } finally {
            runtime.setGuildResolver(null);
            runtime.clearOverrides();
            for (const k of ['SOLD_CATEGORY_ID@GA', 'SOLD_CATEGORY_ID@GB', 'STOCK_ID@GA']) await db.saveSetting('CFG_' + k, null);
        }
    });


    console.log('\n[X] Tạo / xóa kênh');
    const { ChannelType: CT } = require('discord.js');
    const pickerId = (m) => m.replies[0].components[0].components[0].data.custom_id;
    const pickIt = (customId, member, values) => {
        const it = { customId, values, user: { id: member.id }, member, guild, replies: [], edits: [],
            isChatInputCommand: () => false, isModalSubmit: () => false, isButton: () => false, isStringSelectMenu: () => true,
            async reply(x) { it.replies.push(x); }, async update(x) { it.edits.push(x); } };
        return it;
    };
    const CAT_A = '650000000000000001';
    const catA = makeChannel('Danh mục A', { id: CAT_A }); catA.type = CT.GuildCategory; guild.channels.cache.set(CAT_A, catA);

    await test('.taokenh: bot gửi menu chọn danh mục, chọn xong mới tạo kênh ✅・tên (đúng danh mục đã chọn)', async () => {
        const here = makeChannel('chat', { parentId: '600000000000000001' });
        const before = guild.channels.created.length;
        const m = msgFor(here, SELLER, '.taokenh Kênh Mới 123', staffMember());
        await index.handleMessage(m);
        assert.equal(guild.channels.created.length, before, 'chưa được tạo trước khi chọn');
        const menu = m.replies[0].components[0].components[0].toJSON();
        assert.ok(menu.options.some(o => o.value === CAT_A) && menu.options.some(o => o.value === '__none__'));
        const pick = pickIt(pickerId(m), staffMember(), [CAT_A]);
        pick.user.id = SELLER;
        await index.handleInteraction(pick);
        assert.equal(guild.channels.created.length, before + 1);
        const { ch, opts } = guild.channels.created[before];
        assert.equal(opts.name, '✅・kênh-mới-123');
        assert.equal(opts.parent, CAT_A);
        assert.ok(JSON.stringify(pick.edits).includes(ch.id));
    });
    await test('taokenh (không dấu chấm): Owner chọn "Không đặt danh mục" -> kênh không có parent', async () => {
        const here = makeChannel('chat2');
        const before = guild.channels.created.length;
        const m = msgFor(here, OWNER, 'taokenh abc', makeMember(OWNER));
        await index.handleMessage(m);
        await index.handleInteraction(pickIt(pickerId(m), makeMember(OWNER), ['__none__']));
        assert.equal(guild.channels.created.length, before + 1);
        assert.equal(guild.channels.created[before].opts.name, '✅・abc');
        assert.equal(guild.channels.created[before].opts.parent, undefined);
    });
    await test('menu chọn danh mục: người khác bấm bị từ chối, bấm lại sau khi đã dùng thì báo hết hạn', async () => {
        const here = makeChannel('chat2b');
        const before = guild.channels.created.length;
        const m = msgFor(here, SELLER, '.taokenh xyz', staffMember());
        await index.handleMessage(m);
        const other = pickIt(pickerId(m), makeMember('800000000000000001'), [CAT_A]);
        await index.handleInteraction(other);
        assert.ok(JSON.stringify(other.replies).includes('không phải của bạn'));
        assert.equal(guild.channels.created.length, before);
        const own = pickIt(pickerId(m), staffMember(), [CAT_A]); own.user.id = SELLER;
        await index.handleInteraction(own);
        assert.equal(guild.channels.created.length, before + 1);
        const again = pickIt(pickerId(m), staffMember(), [CAT_A]); again.user.id = SELLER;
        await index.handleInteraction(again);
        assert.equal(guild.channels.created.length, before + 1);
        assert.ok(JSON.stringify(again.edits).includes('hết hạn'));
    });
    await test('taokenh: khách thường không tạo được (có dấu chấm thì báo lỗi, không dấu chấm thì bỏ qua)', async () => {
        const here = makeChannel('chat3');
        const before = guild.channels.created.length;
        const a = msgFor(here, '800000000000000001', '.taokenh abc');
        await index.handleMessage(a);
        const b = msgFor(here, '800000000000000001', 'taokenh abc');
        await index.handleMessage(b);
        assert.equal(guild.channels.created.length, before);
        assert.ok(JSON.stringify(a.replies).includes('Staff'));
        assert.equal(b.replies.length, 0);
    });
    await test('.taokenh thiếu tên: báo cú pháp, không tạo kênh', async () => {
        const here = makeChannel('chat4');
        const before = guild.channels.created.length;
        const m = msgFor(here, SELLER, '.taokenh', staffMember());
        await index.handleMessage(m);
        assert.equal(guild.channels.created.length, before);
        assert.ok(JSON.stringify(m.replies).includes('Cú pháp'));
    });
    await test('.xoakenh: xóa theo #mention và theo id; khách thường không xóa được', async () => {
        const here = makeChannel('chat5');
        const t1 = makeChannel('can-xoa-1'), t2 = makeChannel('can-xoa-2'), t3 = makeChannel('giu-lai');
        await index.handleMessage(msgFor(here, SELLER, `.xoakenh <#${t1.id}>`, staffMember()));
        assert.equal(t1.deleted, true);
        await index.handleMessage(msgFor(here, OWNER, `xoakenh ${t2.id}`, makeMember(OWNER)));
        assert.equal(t2.deleted, true);
        await index.handleMessage(msgFor(here, '800000000000000001', `.xoakenh ${t3.id}`));
        assert.equal(t3.deleted, false);
    });
    await test('.xoakenh: chặn kênh hệ thống, danh mục, card còn hàng; cho xóa card đã bán', async () => {
        const here = makeChannel('chat6');
        const sys = makeChannel('legit', { id: LEGIT_CH });
        const cat = makeChannel('danh-muc'); cat.type = require('discord.js').ChannelType.GuildCategory;
        const { cardCh } = await seedAccount('XoaKenhAcc');
        for (const t of [sys, cat, cardCh]) {
            const m = msgFor(here, SELLER, `.xoakenh ${t.id}`, staffMember());
            await index.handleMessage(m);
            assert.equal(t.deleted, false, t.name);
            assert.ok(JSON.stringify(m.replies).includes('❌'), t.name);
        }
        await db.markAccountSold('XoaKenhAcc', {});
        await index.handleMessage(msgFor(here, SELLER, `.xoakenh ${cardCh.id}`, staffMember()));
        assert.equal(cardCh.deleted, true);
    });
    await test('.xoakenh: id sai / không có kênh -> báo lỗi, không crash', async () => {
        const here = makeChannel('chat7');
        const a = msgFor(here, SELLER, '.xoakenh abc', staffMember());
        const b = msgFor(here, SELLER, '.xoakenh 123456789012345678', staffMember());
        const c = msgFor(here, SELLER, '.xoakenh', staffMember());
        for (const m of [a, b, c]) await index.handleMessage(m);
        for (const m of [a, b, c]) assert.equal(m.replies.length, 1);
    });
    await test('/taokenh và /xoakenh (slash): Staff dùng được, khách bị từ chối', async () => {
        const mkIt = (name, member, opts) => {
            const it = { commandName: name, user: { id: member.id }, member, guild, channel: makeChannel('slash-here', { parentId: '600000000000000002' }),
                replies: [], isChatInputCommand: () => true, isModalSubmit: () => false, isButton: () => false,
                options: { getString: (k) => opts[k] ?? null, getChannel: (k) => opts[k] ?? null },
                async reply(x) { it.replies.push(x); } };
            it.channelId = it.channel.id;
            return it;
        };
        const before = guild.channels.created.length;
        const guest = mkIt('taokenh', makeMember('800000000000000001'), { ten: 'zzz' });
        await index.handleInteraction(guest);
        assert.equal(guild.channels.created.length, before);
        const ok = mkIt('taokenh', staffMember(), { ten: 'slash kenh' });
        await index.handleInteraction(ok);
        assert.equal(guild.channels.created.length, before + 1);
        assert.equal(guild.channels.created[before].opts.name, 'slash-kenh');
        assert.equal(guild.channels.created[before].opts.parent, '600000000000000002');
        const withCat = mkIt('taokenh', staffMember(), { ten: 'co danh muc', danhmuc: catA });
        await index.handleInteraction(withCat);
        assert.equal(guild.channels.created[before + 1].opts.name, 'co-danh-muc');
        assert.equal(guild.channels.created[before + 1].opts.parent, CAT_A);
        const target = makeChannel('xoa-slash'); target.guildId = guild.id;
        const del = mkIt('xoakenh', staffMember(), { kenh: target });
        await index.handleInteraction(del);
        assert.equal(target.deleted, true);
        const guestDel = mkIt('xoakenh', makeMember('800000000000000001'), { id: makeChannel('khong-xoa').id });
        await index.handleInteraction(guestDel);
        assert.ok(JSON.stringify(guestDel.replies).includes('Staff'));
    });


    console.log('\n[Y] Legit theo server: bật / tắt đếm, quét lại khi khởi động');
    const guildB = { id: 'GB', name: 'Shop B', iconURL: () => null, channels: guild.channels };
    const legitB = makeChannel('legit-b', { id: '700000000000000002' }); legitB.guildId = 'GB'; legitB.guild = guildB;
    const legitMsg = (g, channel, authorId, content) => { const m = msgFor(channel, authorId, content); m.guild = g; return m; };
    const cfgIt = (value, g, userId = OWNER) => {
        const it = { commandName: 'config', user: { id: userId }, member: makeMember(userId), guild: g, guildId: g.id,
            replies: [], isChatInputCommand: () => true, isModalSubmit: () => false, isButton: () => false,
            options: { getSubcommand: () => 'legit_dem', getString: () => value },
            async reply(x) { it.replies.push(x); } };
        return it;
    };
    await test('/config legit_dem: server A tắt -> chỉ react (không đếm, không đổi tên); server B mặc định -> đếm + đổi tên như thường', async () => {
        legitUtil.resetLegitRenameState();
        const { setLegitChannel } = require(path.join(root, 'utils/config'));
        await setLegitChannel('GB', legitB.id);
        const legitA = registry.get(LEGIT_CH);
        const countA = await db.getSetting('LEGIT_COUNT_' + guild.id);

        const off = cfgIt('off', guild);
        await index.handleInteraction(off);
        assert.ok(JSON.stringify(off.replies).includes('TẮT'));
        assert.equal(await db.getSetting('LEGIT_ENABLED_' + guild.id), false);
        assert.equal(runtime.isLegitEnabled(guild.id), false);
        assert.equal(runtime.isLegitEnabled('GB'), true, 'server B không bị ảnh hưởng');

        const nameA = legitA.name, renA = legitA.renamed.length;
        const mA = legitMsg(guild, legitA, '800000000000000201', `+1 legit <@${SELLER}> mfa`);
        await index.handleMessage(mA);
        assert.equal(mA.reacts.length, 3, 'server tắt vẫn react emoji');
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), countA, 'server tắt không đếm số');
        assert.equal(legitA.renamed.length, renA); assert.equal(legitA.name, nameA, 'server tắt không đụng tên kênh');

        const mB = legitMsg(guildB, legitB, '800000000000000202', `+1 legit <@${SELLER}> mfa`);
        await index.handleMessage(mB);
        assert.equal(mB.reacts.length, 3);
        assert.equal(await db.getSetting('LEGIT_COUNT_GB'), 634, 'server B đếm riêng, bắt đầu từ 633');
        assert.equal(legitB.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-633');
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), countA, 'số của server B không lẫn sang server A');
    });
    await test('legit_dem lưu theo ID server: khởi động lại vẫn giữ; bật lại thì đếm và đổi tên lại', async () => {
        const legitA = registry.get(LEGIT_CH);
        const { loadConfig } = require(path.join(root, 'utils/config'));
        await loadConfig();
        assert.equal(runtime.isLegitEnabled(guild.id), false);
        assert.equal(runtime.isLegitEnabled('GB'), true);
        assert.equal(runtime.legitChannelFor('GB'), legitB.id, 'kênh legit theo server cũng được nạp lại');

        const on = cfgIt('on', guild);
        await index.handleInteraction(on);
        assert.ok(JSON.stringify(on.replies).includes('BẬT'));
        const countA = await db.getSetting('LEGIT_COUNT_' + guild.id);
        const renA = legitA.renamed.length;
        legitUtil.resetLegitRenameState();
        const mA = legitMsg(guild, legitA, '800000000000000203', `+1 legit <@${SELLER}> mfa`);
        await index.handleMessage(mA);
        assert.equal(mA.reacts.length, 3);
        assert.equal(await db.getSetting('LEGIT_COUNT_' + guild.id), countA + 1);
        assert.equal(legitA.renamed.length, renA + 1);
    });
    await test('/config legit_dem: chỉ Owner dùng được (Staff bị từ chối, trạng thái không đổi)', async () => {
        const it = cfgIt('off', guild, SELLER); it.member = staffMember();
        await index.handleInteraction(it);
        assert.ok(JSON.stringify(it.replies).includes('Owner'));
        assert.equal(runtime.isLegitEnabled(guild.id), true);
    });
    await test('khởi động: quét lại kênh legit, react tin chưa react (cũ -> mới), bỏ qua tin đã react / sai mẫu / của bot', async () => {
        legitUtil.resetLegitRenameState();
        const { Collection: Col } = require('discord.js');
        const SCAN_ID = '710000000000000001';
        const gS = { id: 'S1', name: 'Shop S1' };
        const ch = makeChannel('legit-scan', { id: SCAN_ID }); ch.guildId = 'S1'; ch.guild = gS;
        const mkMsg = (ts, content, { reacted = false, bot = false } = {}) => {
            const m = { id: nextId(), createdTimestamp: ts, content, author: { id: '8100000000000000' + String(ts).padStart(2, '0'), bot }, guild: gS, channel: ch, reacts: [],
                reactions: { cache: reacted ? new Col([['x', { me: true }]]) : new Col() }, async react(e) { m.reacts.push(e); } };
            return m;
        };
        const m1 = mkMsg(10, `+1 legit <@${SELLER}> a`), m2 = mkMsg(20, `+1 legit <@${SELLER}> b`, { reacted: true });
        const m3 = mkMsg(30, `+1 legit <@${SELLER}> c`), m4 = mkMsg(40, 'chào shop'), m5 = mkMsg(50, `+1 legit <@${SELLER}> d`, { bot: true });
        ch.messages.fetch = async () => new Col([m3, m4, m1, m5, m2].map(m => [m.id, m]));   // thứ tự lộn xộn
        runtime.setLegitChannel('S1', SCAN_ID);

        const log = console.log; console.log = () => {};
        await index.scanLegitChannels();
        console.log = log;
        assert.equal(m1.reacts.length, 3); assert.equal(m3.reacts.length, 3);
        for (const m of [m2, m4, m5]) assert.equal(m.reacts.length, 0);
        assert.equal(await db.getSetting('LEGIT_COUNT_S1'), 635, 'm1=633, m3=634 (đúng thứ tự cũ -> mới)');
        assert.equal(ch.name, '『✅』𝙑𝙤𝙪𝙘𝙝𝙚𝙨-634', 'server bật đếm: đổi tên kênh theo số cuối');

        // quét lần nữa trong cùng tiến trình: không react / đếm trùng
        console.log = () => {}; await index.scanLegitChannels(); console.log = log;
        assert.equal(m1.reacts.length, 3); assert.equal(await db.getSetting('LEGIT_COUNT_S1'), 635);
    });
    await test('khởi động: server TẮT đếm vẫn react emoji nhưng không đếm số, không đổi tên kênh', async () => {
        const { Collection: Col } = require('discord.js');
        const SCAN_ID = '710000000000000002';
        const gS = { id: 'S2', name: 'Shop S2' };
        const ch = makeChannel('legit-scan-off', { id: SCAN_ID }); ch.guildId = 'S2'; ch.guild = gS;
        const m = { id: nextId(), createdTimestamp: 5, content: `+1 legit <@${SELLER}> x`, author: { id: '800000000000000099', bot: false }, guild: gS, channel: ch, reacts: [],
            reactions: { cache: new Col() }, async react(e) { m.reacts.push(e); } };
        ch.messages.fetch = async () => new Col([[m.id, m]]);
        runtime.setLegitChannel('S2', SCAN_ID);
        runtime.setLegitEnabled('S2', false);
        const log = console.log; console.log = () => {};
        await index.scanLegitChannels();
        console.log = log;
        assert.equal(m.reacts.length, 3);
        assert.equal(await db.getSetting('LEGIT_COUNT_S2'), null, 'không đếm số');
        assert.equal(ch.renamed.length, 0, 'không đổi tên kênh');
    });
    await test('khởi động: kênh legit đặt bằng biến môi trường được gắn vào đúng server (để đặt kênh server khác không làm mất)', async () => {
        const legitA = registry.get(LEGIT_CH); legitA.guildId = guild.id;
        runtime.clearLegitChannels();
        const log = console.log; console.log = () => {};
        await index.scanLegitChannels();
        console.log = log;
        assert.equal(runtime.getLegitChannelMap().get(guild.id), LEGIT_CH);
        assert.equal(await db.getSetting('LEGIT_CH_' + guild.id), LEGIT_CH);
    });
    await test('đếm legit: bộ đếm cũ dùng chung (LEGIT_COUNT) được chuyển cho server đầu tiên đếm, rồi xóa khóa cũ', async () => {
        await db.saveSetting('LEGIT_COUNT', 900);
        assert.equal(await db.nextLegitNumber(633, 'GNEW1'), 900);
        assert.equal(await db.getSetting('LEGIT_COUNT'), null);
        assert.equal(await db.nextLegitNumber(633, 'GNEW1'), 901);
        assert.equal(await db.nextLegitNumber(633, 'GNEW2'), 633, 'server thứ hai bắt đầu từ LEGIT_START');
    });

    const failed = results.filter(r => !r[0]).length;
    console.log(`\n${results.length - failed}/${results.length} kiểm thử đạt${failed ? `, ${failed} LỖI` : ''}`);
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error('Test crash:', e); process.exit(1); });
