// Card stock kiểu "Listed Account" cho bot Drew: header logo + tên shop, khung skin, ô cape, 6 ô thông số màu, thanh giá có đồng xu.
// Vẽ trên khung thiết kế 1036x600 (phần trong suốt để thấy nền GIF), nhân vật 3D xoay được vẽ sau trong từng khung GIF.
const { createCanvas, loadImage, GlobalFonts } = require('@napi-rs/canvas');
const path = require('path');
const fs = require('fs');
const C = require('./constants');
const cardRenderer = require('./cardRenderer');
const skin3d = require('./skin3d');

const DESIGN_W = 1036;
const DESIGN_H = 600;

let FONT_DIR = path.join(__dirname, '../assets/fonts');
if (!fs.existsSync(FONT_DIR)) FONT_DIR = path.join(process.cwd(), 'assets', 'fonts');
const pixelFont = path.join(FONT_DIR, 'PixelifySans-Bold.ttf');
if (fs.existsSync(pixelFont)) {
    try { GlobalFonts.registerFromPath(pixelFont, 'DrewPixel'); } catch (e) {}
}
const FONT = '"DrewPixel", "CardFallback", "Segoe UI", Arial, sans-serif';
const BODY_FONT = '"CardFallback", "Segoe UI", Arial, sans-serif';

// Màu chủ đạo của card (thêm vào bảng màu GIF để chữ / viền không bị lệch màu)
const COLORS = {
    level: '#ffe14d', achievements: '#2ee6d6', rank: '#d65cff',
    playtime: '#38d9f5', money: '#2ee8b4', shards: '#ff59dc', gold: '#f5c542'
};
const PALETTE_COLORS = [[255, 255, 255], [255, 225, 77], [46, 230, 214], [214, 92, 255], [56, 217, 245], [46, 232, 180], [255, 89, 220], [245, 197, 66], [190, 196, 210]];

function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
}

function fitFont(ctx, text, startSize, maxW, minSize = 10, family = FONT) {
    let size = startSize;
    ctx.font = `bold ${size}px ${family}`;
    while (ctx.measureText(text).width > maxW && size > minSize) {
        size -= 1;
        ctx.font = `bold ${size}px ${family}`;
    }
    return size;
}

// 165000 -> "165K", 1650000 -> "1.65M"
function shortPrice(n) {
    if (!n || n <= 0) return 'N/A';
    const fmt = (v) => String(Math.round(v * 100) / 100);
    if (n >= 1_000_000) return `${fmt(n / 1_000_000)}M`;
    if (n >= 1000) return `${fmt(n / 1000)}K`;
    return String(n);
}
const fullPrice = (n) => (n > 0 ? `${n.toLocaleString('vi-VN')} VND` : 'Thoả thuận');

function capeItemsOf(capesRaw) {
    const raw = String(capesRaw || '').trim();
    if (!raw || raw.toUpperCase() === 'NON') return [];
    const emojis = cardRenderer.extractAllEmojis(raw);
    if (emojis.length) return emojis.slice(0, 7).map(e => ({ name: e.name, url: e.url }));
    return raw.split(/[,\n]+/).map(s => s.trim()).filter(Boolean).slice(0, 7).map(name => ({ name, url: null }));
}

function wrapWords(ctx, text, maxW) {
    const words = String(text).split(/\s+/).filter(Boolean);
    const lines = [];
    let cur = '';
    for (const w of words) {
        const next = cur ? `${cur} ${w}` : w;
        if (ctx.measureText(next).width > maxW && cur) { lines.push(cur); cur = w; } else cur = next;
    }
    if (cur) lines.push(cur);
    return lines.slice(0, 4);
}

// Đồng xu vàng có dấu $
function drawCoin(ctx, cx, cy, r) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fillStyle = '#c98a12';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.86, 0, Math.PI * 2);
    ctx.fillStyle = COLORS.gold;
    ctx.fill();
    ctx.lineWidth = r * 0.1;
    ctx.strokeStyle = '#a86d0a';
    ctx.stroke();
    ctx.font = `bold ${Math.round(r * 1.2)}px ${FONT}`;
    ctx.fillStyle = '#7a4a05';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('$', cx, cy + r * 0.05);
    ctx.restore();
}

async function buildOverlay(data, W, H) {
    const sx = W / DESIGN_W, sy = H / DESIGN_H;
    const canvas = createCanvas(W, H);
    const ctx = canvas.getContext('2d');
    ctx.scale(sx, sy);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';

    const shadow = (blur = 6) => { ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = blur; ctx.shadowOffsetY = 2; };
    const glass = (x, y, w, h, r, fill, stroke, lw = 1.5) => {
        ctx.save();
        roundRect(ctx, x, y, w, h, r);
        ctx.fillStyle = fill;
        ctx.fill();
        if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw; ctx.stroke(); }
        ctx.restore();
    };

    // Khung ngoài + header
    glass(28, 26, 982, 531, 20, 'rgba(25,35,55,0.28)', 'rgba(255,255,255,0.35)');
    ctx.save();
    roundRect(ctx, 28, 26, 982, 531, 20);
    ctx.clip();
    ctx.fillStyle = 'rgba(12,18,32,0.55)';
    ctx.fillRect(28, 26, 982, 54);
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillRect(28, 80, 982, 1.2);
    ctx.restore();

    // Logo (avatar bot, tròn)
    let avatarImg = null;
    if (data.botAvatarUrl) {
        const buf = await cardRenderer.fetchBuffer(data.botAvatarUrl);
        if (buf) avatarImg = await loadImage(buf).catch(() => null);
    }
    ctx.save();
    ctx.beginPath();
    ctx.arc(76, 54, 24, 0, Math.PI * 2);
    ctx.clip();
    if (avatarImg) ctx.drawImage(avatarImg, 52, 30, 48, 48);
    else { ctx.fillStyle = 'rgba(255,255,255,0.2)'; ctx.fillRect(52, 30, 48, 48); }
    ctx.restore();

    // "Drew Store - MFA"
    const brand = String(data.brand || 'Drew Store').slice(0, 24);
    const tag = String(data.tag || 'MFA').slice(0, 12);
    ctx.save();
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    fitFont(ctx, brand, 24, 300, 14);
    shadow(4);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(brand, 123, 55);
    const bw = ctx.measureText(brand).width;
    ctx.font = `bold 20px ${FONT}`;
    ctx.fillStyle = 'rgba(200,205,215,0.75)';
    ctx.fillText(` - ${tag}`, 123 + bw + 4, 56);
    ctx.restore();

    // "Listed Account" + gạch chân vàng
    ctx.save();
    ctx.font = `bold 15px ${FONT}`;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#ffffff';
    ctx.fillText('Listed Account', 992, 50);
    const lw = ctx.measureText('Listed Account').width;
    ctx.fillStyle = COLORS.level;
    ctx.fillRect(992 - lw, 64, lw, 2);
    ctx.restore();

    // Khung skin + tên acc
    glass(52, 93, 197, 327, 10, 'rgba(30,40,58,0.42)', 'rgba(255,255,255,0.3)', 1.2);
    const accountName = String(data.username || 'NameAccount');
    ctx.save();
    fitFont(ctx, accountName, 17, 180, 10, BODY_FONT);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    shadow(6);
    ctx.fillText(accountName, 150, 366);
    ctx.restore();

    // Ô cape
    const capes = capeItemsOf(data.capes);
    const TILE_W = 76, TILE_H = 113, GAP = 18;
    if (!capes.length) {
        glass(296, 104, TILE_W, TILE_H, 6, 'rgba(255,255,255,0.12)', 'rgba(255,255,255,0.25)', 1);
        ctx.save();
        ctx.font = `bold 16px ${FONT}`;
        ctx.fillStyle = 'rgba(235,240,255,0.75)';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('NON', 296 + TILE_W / 2, 104 + TILE_H / 2);
        ctx.restore();
    }
    for (let i = 0; i < capes.length; i++) {
        const cape = capes[i];
        const x = 296 + i * (TILE_W + GAP), y = 104;
        glass(x, y, TILE_W, TILE_H, 6, 'rgba(200,225,240,0.22)', null);
        let drawn = false;
        if (cape.url) {
            const buf = await cardRenderer.fetchBuffer(cape.url);
            const img = buf ? await loadImage(buf).catch(() => null) : null;
            if (img) { cardRenderer.drawFittedCape(ctx, img, x, y, TILE_W, TILE_H, 6); drawn = true; }
        }
        if (!drawn) {
            ctx.save();
            ctx.font = `bold 13px ${BODY_FONT}`;
            ctx.fillStyle = '#ffffff';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const lines = wrapWords(ctx, cape.name, TILE_W - 10);
            lines.forEach((ln, idx) => ctx.fillText(ln, x + TILE_W / 2, y + TILE_H / 2 + (idx - (lines.length - 1) / 2) * 16));
            ctx.restore();
        }
    }

    // 6 ô thông số
    const rankRaw = cardRenderer.stripEmojis(data.rank || '').toUpperCase().trim();
    const rankText = !rankRaw || rankRaw === 'NON' ? 'NON-RANK' : rankRaw.slice(0, 16);
    const stats = [
        { label: 'LEVEL', color: COLORS.level, value: data.level },
        { label: 'ACHIEVEMENTS', color: COLORS.achievements, value: data.achievements },
        { label: 'RANK', color: COLORS.rank, value: rankText },
        { label: 'PLAYTIME', color: COLORS.playtime, value: data.playtime },
        { label: 'MONEY', color: COLORS.money, value: data.money },
        { label: 'SHARDS', color: COLORS.shards, value: data.shards }
    ];
    const COLS = [[296, 216], [527, 216], [758, 219]];
    stats.forEach((st, i) => {
        const [x, w] = COLS[i % 3];
        const y = i < 3 ? 250 : 345, h = 79;
        glass(x, y, w, h, 8, 'rgba(14,20,34,0.55)', st.color, 2);
        ctx.save();
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `bold 16px ${FONT}`;
        ctx.fillStyle = st.color;
        shadow(4);
        ctx.fillText(st.label, x + w / 2, y + 19);
        const val = String(st.value ?? '').trim() || '-';
        fitFont(ctx, val, 20, w - 24, 10, BODY_FONT);
        ctx.fillStyle = '#ffffff';
        ctx.fillText(val, x + w / 2, y + 52);
        ctx.restore();
    });

    // Thanh giá
    const amount = cardRenderer.parsePrice(data.price);
    glass(52, 448, 943, 82, 10, 'rgba(14,20,34,0.5)', 'rgba(255,255,255,0.28)', 1.2);
    ctx.save();
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    shadow(6);
    ctx.font = `bold 28px ${BODY_FONT}`;
    ctx.fillStyle = '#ffffff';
    ctx.fillText(shortPrice(amount), 88, 482);
    ctx.font = `bold 14px ${BODY_FONT}`;
    ctx.fillStyle = 'rgba(205,210,220,0.85)';
    ctx.fillText(fullPrice(amount), 88, 510);
    ctx.restore();
    drawCoin(ctx, 961, 492, 23);

    // Credit nhỏ dưới khung
    ctx.save();
    ctx.font = `bold 11px ${BODY_FONT}`;
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    shadow(4);
    ctx.fillText(C.CARD_CREDIT, 1006, 578);
    ctx.restore();

    // Skin: 3D xoay (canvas._skin) hoặc ảnh tĩnh
    const hasName = accountName.toUpperCase() !== 'NON';
    const skinName = hasName ? accountName : 'MHF_Steve';
    const cx = 150, ground = 338, maxW = 170, maxH = 232;
    const texture = await cardRenderer.fetchSkinTexture(skinName);
    const prepared = texture ? skin3d.prepareSkin(texture, createCanvas) : null;
    if (prepared) {
        // drawPlayer dùng 1 tỉ lệ: lấy trung bình 2 trục (chênh lệch rất nhỏ)
        const s = (sx + sy) / 2;
        canvas._skin = { skin: prepared, cx: cx * sx, ground: ground * sy, unit: (maxH / 32) * s };
    } else {
        const { skinImg } = await cardRenderer.fetchSkinData(skinName);
        if (skinImg) {
            const ratio = Math.min(maxW / skinImg.width, maxH / skinImg.height);
            const dw = Math.round(skinImg.width * ratio), dh = Math.round(skinImg.height * ratio);
            ctx.drawImage(skinImg, cx - Math.round(dw / 2), ground - dh, dw, dh);
        }
    }

    return canvas;
}

module.exports = { DESIGN_W, DESIGN_H, PALETTE_COLORS, buildOverlay, shortPrice, fullPrice };
