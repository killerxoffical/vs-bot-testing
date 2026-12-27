const express = require('express');
const cors = require('cors');
const { Telegraf, Markup } = require('telegraf');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Firebase Node Setup
const firebase = require('firebase/compat/app');
require('firebase/compat/database');

const firebaseConfig = {
    apiKey: "AIzaSyBkL3ObqERCiDBuyXz4lr3Y7PYxzxt4hqA",
    authDomain: "vsprotection1.firebaseapp.com",
    databaseURL: "https://vsprotection1-default-rtdb.firebaseio.com",
    projectId: "vsprotection1",
    storageBucket: "vsprotection1.firebasestorage.app",
    messagingSenderId: "635122514754",
    appId: "1:635122514754:web:893417281989495d9066db"
};

if (!firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
}
const db = firebase.database();

// Process Crash Guards (Prevent unhandled promise rejections from killing server)
process.on('unhandledRejection', (reason, promise) => {
    console.error('[VS Protection Unhandled Rejection]:', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[VS Protection Uncaught Exception]:', err);
});

// NEW UPDATED BOT TOKEN
const BOT_TOKEN = process.env.BOT_TOKEN || "9180319761:AAFXmcsrSsDUbahabHLXG7JNADw8PcW0_6Y";
let BOT_USERNAME = "InfinityGuardofc_Bot";
let isBotRunning = false;
let isBotLaunching = false;
let lastUpdateTimestamp = Date.now();
const API_ID = parseInt(process.env.API_ID || "39447470");
const API_HASH = process.env.API_HASH || "eb7cac1c8ad9935d4b208dc0da076d8c";
const PORT = parseInt(process.env.PORT || "3000", 10);

const app = express();
app.use(cors());
app.use(express.json());

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));
app.use('/CH', express.static(path.join(__dirname, 'CH')));

app.get('/ping', (req, res) => res.status(200).send("OK - VS Protection Engine Active"));

app.get('/health', (req, res) => {
    res.json({
        status: "ok",
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        botRunning: isBotRunning,
        botUsername: BOT_USERNAME || "InfinityGuardofc_Bot",
        lastActivity: new Date(lastUpdateTimestamp).toLocaleTimeString()
    });
});

// REAL-TIME GROUP PHOTO PROXY & CACHE
const chatPhotoCache = {};
app.get('/api/tg/chat-photo/:chatId', async (req, res) => {
    const { chatId } = req.params;
    const now = Date.now();
    if (chatPhotoCache[chatId] && chatPhotoCache[chatId].expiresAt > now) {
        return res.redirect(chatPhotoCache[chatId].url);
    }
    try {
        const chat = await bot.telegram.getChat(chatId);
        if (chat && chat.photo && (chat.photo.small_file_id || chat.photo.big_file_id)) {
            const fileId = chat.photo.small_file_id || chat.photo.big_file_id;
            const link = await bot.telegram.getFileLink(fileId);
            const fileUrl = link.href || link.toString();
            chatPhotoCache[chatId] = { url: fileUrl, expiresAt: now + (2 * 3600000) };
            db.ref(`groups/${chatId}/photo`).set(fileUrl).catch(() => {});
            return res.redirect(fileUrl);
        }
    } catch (e) {}
    res.redirect('/logo.jpg');
});

app.get('/api/tg/bot-info', (req, res) => res.json({ username: BOT_USERNAME, botId: botId || null }));

// Separate Admin Route (/admin -> admin.html)
app.get('/admin', (req, res) => {
    const p1 = path.join(__dirname, 'public', 'admin.html');
    const p2 = path.join(__dirname, 'admin.html');
    if (fs.existsSync(p1)) return res.sendFile(p1);
    if (fs.existsSync(p2)) return res.sendFile(p2);
    res.status(404).send("<h2>admin.html not found. Please upload admin.html to public/ folder.</h2>");
});

// =============================================================================
// SUBSCRIPTION CHECKER WITH AUTO-OWNER RECOVERY
// =============================================================================
let subscriptionCache = {};

async function isChatSubscriptionActive(chatId, ctx = null) {
    const now = Date.now();
    if (subscriptionCache[chatId] && (now - subscriptionCache[chatId].cachedAt < 20000)) {
        return subscriptionCache[chatId].isActive;
    }

    try {
        let sub = null;

        // 1. Check owner_user_id (from Google Auth & Connect Code)
        let ownerUserIdSnap = await db.ref(`groups/${chatId}/owner_user_id`).once('value');
        let ownerUserId = ownerUserIdSnap.val();
        if (ownerUserId) {
            const subUidSnap = await db.ref(`subscriptions/by_uid/${ownerUserId}`).once('value');
            sub = subUidSnap.val();
        }

        // 2. Check merged_owner
        if (!sub) {
            let ownerSnap = await db.ref(`groups/${chatId}/merged_owner`).once('value');
            let ownerTgId = ownerSnap.val();

            // Auto-detect group creator if missing
            if (!ownerTgId && ctx) {
                try {
                    const admins = await ctx.getChatAdministrators();
                    const creator = admins.find(a => a.status === 'creator');
                    if (creator && creator.user) {
                        ownerTgId = creator.user.id.toString();
                        await db.ref(`groups/${chatId}/merged_owner`).set(ownerTgId);
                    }
                } catch (e) {}
            }

            if (ownerTgId) {
                const subSnap = await db.ref(`subscriptions/${ownerTgId}`).once('value');
                sub = subSnap.val();
            }
        }

        // Check if any active user subscription exists
        if (!sub) {
            const allSubsSnap = await db.ref('subscriptions/by_uid').once('value');
            const allSubs = allSubsSnap.val() || {};
            const subKeys = Object.keys(allSubs);
            for (const k of subKeys) {
                const s = allSubs[k];
                const grace = s.graceEndsAt || (s.expiresAt + 7 * 86400000);
                if (now <= grace) {
                    sub = s;
                    break;
                }
            }
        }

        if (!sub) {
            subscriptionCache[chatId] = { isActive: false, cachedAt: now };
            return false;
        }

        const graceEndsAt = sub.graceEndsAt || (sub.expiresAt + (7 * 24 * 60 * 60 * 1000));
        const isActive = now <= graceEndsAt;

        subscriptionCache[chatId] = { isActive, cachedAt: now };
        return isActive;
    } catch (e) {
        return true;
    }
}

async function getOwnerSubByChat(chatId) {
    const active = await isChatSubscriptionActive(chatId);
    if (!active) {
        return {
            hasSub: false,
            reason: "NO_ACTIVE_LICENSE",
            message: "Active subscription license required to execute this action."
        };
    }
    return { hasSub: true };
}

// =============================================================================
// TELEGRAF BOT ENGINE
// =============================================================================
const bot = new Telegraf(BOT_TOKEN);
bot.catch((err, ctx) => {
    console.error('[VS Protection Bot Catch]:', err && err.message ? err.message : err);
    if (err && err.message && (err.message.includes('409') || err.message.includes('Conflict'))) {
        console.warn('[VS Protection] 409 Conflict detected in polling. Reconnecting in 8s...');
        isBotRunning = false;
        isBotLaunching = false;
        setTimeout(startBotEngine, 8000);
    }
});
let chatSettingsCache = {};
let botId = null;

// Dynamically fetch and bind Bot Profile
bot.telegram.getMe().then(info => {
    botId = info.id;
    BOT_USERNAME = info.username;
    console.log(`[VS Protection] Telegraf Online: @${BOT_USERNAME} (ID: ${botId})`);
}).catch(err => {
    console.error("[VS Protection] BOT TOKEN ERROR: Please verify your token with @BotFather:", err.message);
});

// =============================================================================
// ANTI-BOT IMAGE CAPTCHA ENGINE (PROTECTS GROUPS AGAINST FAKE MEMBERS & BOTS)
// =============================================================================
const CAPTCHA_DIR = path.join(__dirname, 'CH');
let captchaPool = [];

function loadCaptchaPool() {
    try {
        if (fs.existsSync(CAPTCHA_DIR)) {
            const files = fs.readdirSync(CAPTCHA_DIR);
            captchaPool = files.filter(f => /\.(png|jpe?g|webp)$/i.test(f)).map(f => {
                const parsed = path.parse(f);
                const code = parsed.name.trim();
                return {
                    code: code,
                    codeUpper: code.toUpperCase(),
                    fileName: f,
                    filePath: path.join(CAPTCHA_DIR, f)
                };
            });
        }
    } catch (e) {
        console.error("[Captcha Engine] Error reading CH directory:", e.message);
    }
    console.log(`[Captcha Engine] Loaded ${captchaPool.length} challenge images from CH/`);
}
loadCaptchaPool();

function getRandomCaptcha(excludeCode = null) {
    if (!captchaPool || captchaPool.length === 0) {
        loadCaptchaPool();
    }
    if (captchaPool.length === 0) {
        const fallbacks = ['1738', '2VYK', 'AUGU', 'WDNL', 'NAQ6', 'TTC2J'];
        const fb = fallbacks[Math.floor(Math.random() * fallbacks.length)];
        return { code: fb, codeUpper: fb.toUpperCase(), fileName: null, filePath: null };
    }
    let pool = captchaPool;
    if (excludeCode && captchaPool.length > 1) {
        pool = captchaPool.filter(c => c.codeUpper !== excludeCode.toUpperCase());
    }
    return pool[Math.floor(Math.random() * pool.length)];
}

// Map: key: `${chatId}_${userId}` -> Challenge State
const pendingCaptchas = new Map();
// Map: key: userId -> `${chatId}_${userId}` for PM verification
const userPmPendingMap = new Map();

// API endpoint to inspect available Captcha challenges
app.get('/api/tg/captcha-challenges', (req, res) => {
    res.json({
        success: true,
        count: captchaPool.length,
        challenges: captchaPool.map(c => ({ code: c.code, file: c.fileName, url: `/CH/${c.fileName}` }))
    });
});

async function unrestrictVerifiedMember(chatId, userId) {
    try {
        await bot.telegram.restrictChatMember(chatId, userId, {
            use_independent_chat_permissions: true,
            permissions: {
                can_send_messages: true,
                can_send_audios: true,
                can_send_documents: true,
                can_send_photos: true,
                can_send_videos: true,
                can_send_video_notes: true,
                can_send_voice_notes: true,
                can_send_polls: true,
                can_send_other_messages: true,
                can_add_web_page_previews: true,
                can_invite_users: true
            }
        });
    } catch (e) {
        await bot.telegram.restrictChatMember(chatId, userId, {
            permissions: {
                can_send_messages: true,
                can_send_media_messages: true,
                can_send_other_messages: true,
                can_add_web_page_previews: true
            }
        }).catch(() => {});
    }
}

async function dispatchCaptchaChallenge(ctx, chatId, member, settings) {
    if (!member || member.is_bot) return;

    const pendingKey = `${chatId}_${member.id}`;
    if (pendingCaptchas.has(pendingKey)) {
        const old = pendingCaptchas.get(pendingKey);
        clearTimeout(old.timer);
        pendingCaptchas.delete(pendingKey);
    }

    const captchaConfig = settings.captcha || {};
    const timeoutSec = Math.max(60, parseInt(captchaConfig.timeoutSeconds || 60, 10));
    const maxAttempts = parseInt(captchaConfig.maxAttempts || 3, 10);
    const failAction = captchaConfig.failAction || 'kick';

    // Restrict member from sending media, links, forwards, stickers until verified (allow text so they can type Captcha)
    try {
        await bot.telegram.restrictChatMember(chatId, member.id, {
            use_independent_chat_permissions: true,
            permissions: {
                can_send_messages: true,
                can_send_audios: false,
                can_send_documents: false,
                can_send_photos: false,
                can_send_videos: false,
                can_send_video_notes: false,
                can_send_voice_notes: false,
                can_send_polls: false,
                can_send_other_messages: false,
                can_add_web_page_previews: false
            }
        });
    } catch (rErr) {
        await bot.telegram.restrictChatMember(chatId, member.id, {
            permissions: {
                can_send_messages: true,
                can_send_media_messages: false,
                can_send_other_messages: false,
                can_add_web_page_previews: false
            }
        }).catch(() => {});
    }

    const challenge = getRandomCaptcha();
    const fullName = `${member.first_name || ''} ${member.last_name || ''}`.trim() || member.first_name || 'Member';
    const userMention = `[${fullName}](tg://user?id=${member.id})`;
    const chatTitle = ctx.chat?.title || "Community";

    const defaultMsg = "🛡️ *Human Verification Required!*\n" +
        "👤 Member: {mention}\n\n" +
        "গ্রুপে যুক্ত হতে ছবিতে থাকা ক্যাপচা কোডটি নিচে লিখে পাঠান।\n" +
        "✍️ Type the code shown in the image to verify.\n" +
        "⏱️ সময়: {time} সেকেন্ড (Attempts: 1/{maxAttempts})";

    let caption = (captchaConfig.msg || defaultMsg)
        .replace(/{mention}/g, userMention)
        .replace(/{name}/g, fullName)
        .replace(/{user}/g, userMention)
        .replace(/{chat}/g, chatTitle)
        .replace(/{time}/g, timeoutSec)
        .replace(/{maxAttempts}/g, maxAttempts);

    // Normalize **bold** to *bold* for Telegram Markdown v1
    caption = caption.replace(/\*\*(.*?)\*\*/g, '*$1*');

    const inlineKeyboard = Markup.inlineKeyboard([
        [
            Markup.button.url('🤖 Verify in PM (ইনবক্সে ভেরিফাই)', `https://t.me/${BOT_USERNAME}?start=captcha_${chatId}`),
            Markup.button.callback('🔄 Change Code (নতুন কোড)', `cb_captcha_refresh_${chatId}_${member.id}`)
        ]
    ]);

    let sentPhoto = null;
    try {
        if (challenge.filePath && fs.existsSync(challenge.filePath)) {
            sentPhoto = await bot.telegram.sendPhoto(chatId, { source: challenge.filePath }, {
                caption: caption,
                parse_mode: 'Markdown',
                ...inlineKeyboard
            });
        } else {
            sentPhoto = await bot.telegram.sendMessage(chatId, `🧩 *Captcha Challenge for ${userMention}:*\nCode: \`${challenge.code}\`\n\n${caption}`, {
                parse_mode: 'Markdown',
                ...inlineKeyboard
            });
        }
    } catch (sendErr) {
        console.error("[Captcha] Error sending challenge photo:", sendErr.message);
        try {
            sentPhoto = await bot.telegram.sendMessage(chatId, caption, { parse_mode: 'Markdown', ...inlineKeyboard });
        } catch (e) {}
    }

    const pendingData = {
        chatId: chatId,
        userId: member.id,
        member: member,
        fullName: fullName,
        userMention: userMention,
        chatTitle: chatTitle,
        code: challenge.code,
        codeUpper: challenge.codeUpper,
        filePath: challenge.filePath,
        attempts: 1,
        maxAttempts: maxAttempts,
        failAction: failAction,
        captchaMsgId: sentPhoto ? sentPhoto.message_id : null,
        timeoutSec: timeoutSec,
        createdAt: Date.now(),
        timer: setTimeout(() => handleCaptchaTimeout(pendingKey), timeoutSec * 1000)
    };

    pendingCaptchas.set(pendingKey, pendingData);
    db.ref(`groups/${chatId}/pending_captchas/${member.id}`).set({
        chatId: String(chatId),
        userId: String(member.id),
        fullName,
        chatTitle,
        code: challenge.code,
        codeUpper: challenge.codeUpper,
        filePath: challenge.filePath || '',
        attempts: 1,
        maxAttempts,
        failAction,
        captchaMsgId: sentPhoto ? sentPhoto.message_id : null,
        timeoutSec,
        createdAt: pendingData.createdAt
    }).catch(() => {});
}

async function handleCaptchaResponse(ctx, pendingKey) {
    const pending = pendingCaptchas.get(pendingKey);
    if (!pending) return;

    // Immediately delete the user's message so the group stays clean and spam-free
    try { await ctx.deleteMessage(); } catch (e) {}

    const text = (ctx.message?.text || ctx.message?.caption || "").trim();
    if (!text) return;

    // Normalize input (ignore spaces/symbols so "E 6 8 H P" or "e68hp" both match)
    const normalizedInput = text.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (normalizedInput && normalizedInput === pending.codeUpper) {
        // SUCCESS VERIFICATION
        clearTimeout(pending.timer);
        pendingCaptchas.delete(pendingKey);
        userPmPendingMap.delete(String(pending.userId));
        userPmPendingMap.delete(pending.userId);
        db.ref(`groups/${pending.chatId}/pending_captchas/${pending.userId}`).remove().catch(() => {});

        // Delete group captcha challenge message
        if (pending.captchaMsgId) {
            try { await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId); } catch (e) {}
        }
        if (pending.pmMsgId && pending.pmChatId) {
            try { await bot.telegram.deleteMessage(pending.pmChatId, pending.pmMsgId); } catch (e) {}
        }

        // Unrestrict user with full chatting permissions
        await unrestrictVerifiedMember(pending.chatId, pending.userId);

        // Send temporary success announcement
        const settings = await getChatSettings(pending.chatId);
        const successTemplate = settings.captcha?.successMsg || "✅ *Verification Successful!* 🎉\nWelcome {mention} to *{chat}*! You can now chat freely.";
        const successMsg = successTemplate
            .replace(/{mention}/g, pending.userMention)
            .replace(/{name}/g, pending.fullName)
            .replace(/{chat}/g, pending.chatTitle);

        try {
            const sentSuccess = await bot.telegram.sendMessage(pending.chatId, successMsg, { parse_mode: 'Markdown' });
            if (sentSuccess?.message_id) {
                scheduleAutoDelete(pending.chatId, sentSuccess.message_id, 6);
            }
        } catch (e) {}

        // Send welcome greeting if configured
        await sendWelcomeGreeting(ctx, pending.chatId, pending.member);
        return;
    }

    // WRONG CODE ENTERED
    pending.attempts++;

    // Delete old captcha photo message
    if (pending.captchaMsgId) {
        try { await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId); } catch (e) {}
    }

    if (pending.attempts > pending.maxAttempts) {
        // EXCEEDED MAXIMUM ATTEMPTS -> FAIL ACTION
        clearTimeout(pending.timer);
        pendingCaptchas.delete(pendingKey);
        userPmPendingMap.delete(String(pending.userId));
        userPmPendingMap.delete(pending.userId);
        db.ref(`groups/${pending.chatId}/pending_captchas/${pending.userId}`).remove().catch(() => {});

        try {
            if (pending.failAction === 'mute') {
                await bot.telegram.restrictChatMember(pending.chatId, pending.userId, {
                    permissions: { can_send_messages: false }
                });
            } else {
                await bot.telegram.banChatMember(pending.chatId, pending.userId);
                await bot.telegram.unbanChatMember(pending.chatId, pending.userId); // Kick
            }
        } catch (fErr) {}

        const failNotice = `❌ ${pending.userMention} failed Captcha verification (${pending.maxAttempts}/${pending.maxAttempts} incorrect attempts) and was ${pending.failAction === 'mute' ? 'muted' : 'removed'} from *${pending.chatTitle}*.`;
        try {
            const sentNotice = await bot.telegram.sendMessage(pending.chatId, failNotice, { parse_mode: 'Markdown' });
            if (sentNotice?.message_id) {
                scheduleAutoDelete(pending.chatId, sentNotice.message_id, 8);
            }
        } catch (e) {}
        return;
    }

    // ATTEMPT FAILED BUT ATTEMPTS REMAIN -> PICK NEW IMAGE & NEW CODE!
    const newChallenge = getRandomCaptcha(pending.code);
    pending.code = newChallenge.code;
    pending.codeUpper = newChallenge.codeUpper;
    pending.filePath = newChallenge.filePath;

    const remainingSec = Math.max(10, Math.round((pending.createdAt + (pending.timeoutSec * 1000) - Date.now()) / 1000));

    const retryCaption = `❌ *ভুল ক্যাপচা কোড! (Incorrect Code)*\n` +
        `👤 Member: ${pending.userMention}\n` +
        `⚠️ Attempt: ${pending.attempts} / ${pending.maxAttempts}\n\n` +
        `উপরে নতুন ক্যাপচা ইমেজ চ্যালেঞ্জ দেওয়া হয়েছে। ছবিতে থাকা সঠিক কোডটি নিচে লিখে পাঠান:\n` +
        `⏱️ বাকি সময়: ${remainingSec} সেকেন্ড`;

    const inlineKeyboard = Markup.inlineKeyboard([
        [
            Markup.button.url('🤖 Verify in PM (ইনবক্সে ভেরিফাই)', `https://t.me/${BOT_USERNAME}?start=captcha_${pending.chatId}`),
            Markup.button.callback('🔄 Change Code (নতুন কোড)', `cb_captcha_refresh_${pending.chatId}_${pending.userId}`)
        ]
    ]);

    try {
        let sentNew = null;
        if (pending.filePath && fs.existsSync(pending.filePath)) {
            sentNew = await bot.telegram.sendPhoto(pending.chatId, { source: pending.filePath }, {
                caption: retryCaption,
                parse_mode: 'Markdown',
                ...inlineKeyboard
            });
        } else {
            sentNew = await bot.telegram.sendMessage(pending.chatId, `🧩 *New Captcha:* \`${pending.code}\`\n\n${retryCaption}`, {
                parse_mode: 'Markdown',
                ...inlineKeyboard
            });
        }
        if (sentNew?.message_id) {
            pending.captchaMsgId = sentNew.message_id;
        }
    } catch (e) {
        console.error("[Captcha] Error resending new challenge photo:", e.message);
    }
}

async function handleCaptchaTimeout(pendingKey) {
    const pending = pendingCaptchas.get(pendingKey);
    if (!pending) return;

    pendingCaptchas.delete(pendingKey);
    userPmPendingMap.delete(String(pending.userId));
    userPmPendingMap.delete(pending.userId);
    db.ref(`groups/${pending.chatId}/pending_captchas/${pending.userId}`).remove().catch(() => {});

    if (pending.captchaMsgId) {
        try { await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId); } catch (e) {}
    }
    if (pending.pmMsgId && pending.pmChatId) {
        try { await bot.telegram.deleteMessage(pending.pmChatId, pending.pmMsgId); } catch (e) {}
    }

    try {
        if (pending.failAction === 'mute') {
            await bot.telegram.restrictChatMember(pending.chatId, pending.userId, {
                permissions: { can_send_messages: false }
            });
        } else {
            await bot.telegram.banChatMember(pending.chatId, pending.userId);
            await bot.telegram.unbanChatMember(pending.chatId, pending.userId);
        }
    } catch (e) {}

    const timeoutNotice = `⏱️ ${pending.userMention} failed to verify within time limit and was ${pending.failAction === 'mute' ? 'muted' : 'removed'} to protect *${pending.chatTitle}*.`;
    try {
        const sentNotice = await bot.telegram.sendMessage(pending.chatId, timeoutNotice, { parse_mode: 'Markdown' });
        if (sentNotice?.message_id) {
            scheduleAutoDelete(pending.chatId, sentNotice.message_id, 8);
        }
    } catch (e) {}
}

function checkFakeAdmin(firstName, lastName, username, keywords) {
    const fullName = `${firstName || ''} ${lastName || ''}`.toLowerCase();
    const cleanUser = (username || '').toLowerCase().replace(/^@/, '');
    if (!Array.isArray(keywords) || keywords.length === 0) return null;

    // Normalization for common leetspeak / lookalikes
    const normalize = (s) => s.replace(/[@4]/g, 'a')
                             .replace(/[1!|]/g, 'i')
                             .replace(/[0]/g, 'o')
                             .replace(/[$5]/g, 's')
                             .replace(/[3]/g, 'e')
                             .replace(/[\s_\-\.]+/g, '');

    const normName = normalize(fullName);
    const normUser = normalize(cleanUser);

    for (const k of keywords) {
        const word = (k || '').trim().toLowerCase();
        if (!word || word.length < 2) continue;
        const normWord = normalize(word);

        if (
            fullName.includes(word) ||
            cleanUser.includes(word) ||
            normName.includes(normWord) ||
            normUser.includes(normWord)
        ) {
            return k.trim();
        }
    }
    return null;
}

async function getChatSettings(chatId) {
    if (chatSettingsCache[chatId]) return chatSettingsCache[chatId];
    try {
        const snap = await db.ref(`groups/${chatId}/settings`).once('value');
        const settings = snap.val() || {
            welcome: { enabled: true, photoUrl: "", text: "👋 Welcome {mention} to {chat}! Please adhere to our guidelines.", buttons: [], autoDeleteSeconds: 0 },
            goodbye: { enabled: true, text: "👋 Goodbye {mention}! We hope to see you again soon in {chat}.", autoDeleteSeconds: 10 },
            banSystem: { enabled: true, silent: false, msg: "⛔ {name} has been permanently removed from {chat}." },
            antiLink: { enabled: false, whitelist: [], silent: false, msg: "⚠️ {mention}, external links are restricted in this community!", autoDeleteSeconds: 5 },
            antiForward: { enabled: false, silent: false, msg: "⚠️ {mention}, forwarded messages are not permitted!", autoDeleteSeconds: 5 },
            antiButton: { enabled: false, silent: false, msg: "⚠️ {mention}, messages containing interactive buttons are blocked!", autoDeleteSeconds: 5 },
            emojiSpam: { enabled: false, mode: 'only_emoji', onlyEmoji: true, maxCount: 2, silent: false, msg: "⚠️ {mention}, sending standalone emoji messages without text is prohibited in {chat}!", autoDeleteSeconds: 5 },
            badWords: { enabled: false, rules: [], words: [], action: 'delete', silent: false, customMsg: "⚠️ {mention}, prohibited text '{word}' detected in {chat}!", autoDeleteSeconds: 6 },
            fakeAdmin: { enabled: false, keywords: ["admin", "administrator", "owner", "support", "helpdesk", "mod", "moderator", "official", "creator"], deleteMessage: true, sendReply: true, silent: false, msg: "⚠️ {mention}, using protected title '{word}' in your display name or username is prohibited in {chat}! Please remove '{word}' to chat.", autoDeleteSeconds: 5 },
            scammerAlert: { enabled: true, msg: "🚨 *SECURITY ALERT: This user has been flagged as a FRAUDSTER/SCAMMER by administrators!*" },
            nameTracker: { enabled: true },
            leaveTracker: { enabled: true },
            commands: { bio: { enabled: true, role: 'all' } },
            customCommands: {},
            autoReplies: {},
            warnLimit: 3,
            chatLocked: false,
            lockMsg: "🔒 *This conversation has been temporarily muted by community administrators.*",
            captcha: {
                enabled: false,
                timeoutSeconds: 120,
                maxAttempts: 3,
                failAction: 'kick',
                msg: "🛡️ *Human Verification Required!* \n👤 Member: {mention}\n\nগ্রুপে যুক্ত হতে ছবিতে থাকা ক্যাপচা কোডটি নিচে লিখে পাঠান।\n✍️ Type the code shown in the image to verify.\n⏱️ সময়: {time} সেকেন্ড (Attempts: 1/{maxAttempts})"
            }
        };
        chatSettingsCache[chatId] = settings;
        return settings;
    } catch (e) {
        return {};
    }
}

db.ref('groups').on('child_changed', (snap) => {
    const val = snap.val();
    if (val && val.settings) chatSettingsCache[snap.key] = val.settings;
});


function scheduleAutoDelete(chatId, messageId, delaySeconds) {
    const sec = parseInt(delaySeconds, 10);
    if (!sec || isNaN(sec) || sec <= 0 || !chatId || !messageId) return;
    setTimeout(() => {
        bot.telegram.deleteMessage(chatId, messageId).catch(() => {});
    }, sec * 1000);
}

async function sendAutoDeleteReply(ctx, chatId, text, options = {}, delaySeconds = 5) {
    let sent = null;
    try {
        sent = await ctx.replyWithMarkdown(text, options);
    } catch (e) {
        try {
            sent = await ctx.reply(text.replace(/[*_`\[\]]/g, ''), options);
        } catch (e2) {}
    }
    if (sent && sent.message_id) {
        scheduleAutoDelete(chatId, sent.message_id, delaySeconds);
    }
    return sent;
}

function buildInlineButtons(buttonsArray) {
    if (!Array.isArray(buttonsArray) || buttonsArray.length === 0) return null;
    const inlineRows = [];
    buttonsArray.forEach(b => {
        if (b.text && b.url && (b.url.startsWith('http://') || b.url.startsWith('https://') || b.url.startsWith('tg://'))) {
            inlineRows.push([Markup.button.url(b.text.trim(), b.url.trim())]);
        }
    });
    return inlineRows.length > 0 ? Markup.inlineKeyboard(inlineRows) : null;
}

function countEmojis(str) {
    if (!str) return 0;
    const emojiRegex = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F926}-\u{1F939}\u{1F1E6}-\u{1F1FF}]/gu;
    const matches = str.match(emojiRegex);
    return matches ? matches.length : 0;
}

function isOnlyEmoji(str, entities) {
    if (!str || !str.trim()) return false;
    // Strip emojis, variation selectors, zero-width joiners, skin tones, keycaps, flags, and whitespace
    const emojiRegex = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F926}-\u{1F939}\u{1F1E6}-\u{1F1FF}\u{200D}\u{FE0F}\u{FE0E}\u{20E3}\s]/gu;
    let stripped = str.replace(emojiRegex, '');
    if (entities && Array.isArray(entities)) {
        for (const ent of entities) {
            if (ent.type === 'custom_emoji') {
                const sub = str.substring(ent.offset, ent.offset + ent.length);
                stripped = stripped.replace(sub, '');
            }
        }
    }
    const hasEmoji = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F926}-\u{1F939}\u{1F1E6}-\u{1F1FF}]/u.test(str) ||
                     (entities && entities.some(e => e.type === 'custom_emoji'));
    return Boolean(hasEmoji && stripped.trim().length === 0);
}

function matchesBannedWord(messageText, bannedWord) {
    if (!messageText || !bannedWord) return false;
    const w = bannedWord.trim().toLowerCase();
    if (w.length < 2) return false;

    const lowerText = messageText.toLowerCase();
    if (lowerText === w) return true;

    // Unicode word boundary match: prevents false positives (e.g. 'counsellor' won't trigger if 'sell' is banned)
    const escaped = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try {
        const regex = new RegExp('(^|[^\\p{L}\\p{N}_])' + escaped + '([^\\p{L}\\p{N}_]|$)', 'iu');
        return regex.test(lowerText);
    } catch (e) {
        const fallbackRegex = new RegExp('(^|[^a-zA-Z0-9_])' + escaped + '([^a-zA-Z0-9_]|$)', 'i');
        return fallbackRegex.test(lowerText);
    }
}

bot.start((ctx) => {
    return ctx.replyWithMarkdown(
        `👋 *Hello, ${ctx.from.first_name || 'Member'}!*\n\n` +
        `I am *@${BOT_USERNAME}*, your enterprise Telegram community protection bot.\n\n` +
        `🚀 *How to connect your group or channel:*\n` +
        `1️⃣ Add me to your **Telegram Group** as an **Administrator**.\n` +
        `2️⃣ Go to your Web Dashboard and click **Create Connect Code**.\n` +
        `3️⃣ Send this command inside your group:\n` +
        `   `/connect <YOUR_CODE>`\n\n` +
        `🌐 *Dashboard:* Log in with Google to configure Ban Text rules, Emoji filters, and Security.`
    );
});

// Deduplication tracker to prevent duplicate join triggers
const recentJoinHandled = new Map();
function isDuplicateJoin(chatId, userId) {
    const key = `${chatId}_${userId}`;
    const now = Date.now();
    if (recentJoinHandled.has(key) && (now - recentJoinHandled.get(key) < 15000)) {
        return true;
    }
    recentJoinHandled.set(key, now);
    if (recentJoinHandled.size > 500) {
        for (const [k, t] of recentJoinHandled.entries()) {
            if (now - t > 60000) recentJoinHandled.delete(k);
        }
    }
    return false;
}

// Centralized New Member Dispatcher (Supports both Supergroups & Standard Groups)
async function handleNewMemberJoin(ctx, chatId, member) {
    if (!member || member.is_bot) return;
    if (isDuplicateJoin(chatId, member.id)) {
        console.log(`[Join] Ignored duplicate event for ${member.first_name} (${member.id}) in ${chatId}`);
        return;
    }

    console.log(`[Join Event] New member: ${member.first_name} (${member.id}) joined Chat: ${chatId}`);

    const settings = await getChatSettings(chatId);

    // If Captcha Protection is enabled, dispatch image challenge
    if (settings.captcha && settings.captcha.enabled) {
        console.log(`[Captcha] Dispatching challenge to ${member.first_name} (${member.id}) in ${chatId}`);
        await dispatchCaptchaChallenge(ctx, chatId, member, settings);
    } else {
        // Otherwise send welcome greeting directly
        console.log(`[Welcome] Sending welcome greeting to ${member.first_name} (${member.id}) in ${chatId}`);
        await sendWelcomeGreeting(ctx, chatId, member);
    }
}

// Robust Welcome Greeting Dispatcher
async function sendWelcomeGreeting(ctx, chatId, member) {
    if (!member || member.is_bot) return;

    try {
        const isSubActive = await isChatSubscriptionActive(chatId, ctx);
        if (!isSubActive) return;

        const settings = await getChatSettings(chatId);
        if (settings.welcome && settings.welcome.enabled === false) return;

        const fullName = `${member.first_name || ''} ${member.last_name || ''}`.trim() || member.first_name || 'Member';
        const cleanName = fullName.replace(/[\[\]]/g, '');
        const userMention = `[${cleanName}](tg://user?id=${member.id})`;
        const usernameTag = member.username ? `@${member.username}` : fullName;
        const chatTitle = ctx.chat?.title || "Community";

        const template = (settings.welcome && settings.welcome.text) ? settings.welcome.text : "👋 Welcome {mention} to {chat}! Please adhere to our guidelines.";
        let msg = template
            .replace(/{mention}/g, userMention)
            .replace(/{user}/g, userMention)
            .replace(/{name}/g, fullName)
            .replace(/{username}/g, usernameTag)
            .replace(/{chat}/g, chatTitle);

        // Normalize **bold** to *bold* for Telegram Markdown v1
        msg = msg.replace(/\*\*(.*?)\*\*/g, '*$1*');

        const keyboard = buildInlineButtons(settings.welcome?.buttons);
        const extra = { parse_mode: 'Markdown' };
        if (keyboard) extra.reply_markup = keyboard.reply_markup;

        let sentWelcome = null;
        const photoUrl = (settings.welcome?.photoUrl || "").trim();

        if (photoUrl && (photoUrl.startsWith('http://') || photoUrl.startsWith('https://'))) {
            try {
                sentWelcome = await bot.telegram.sendPhoto(chatId, photoUrl, { caption: msg, ...extra });
            } catch (pErr) {
                console.warn("[Welcome] Photo send with Markdown failed, retrying plain text:", pErr.message);
                const plainMsg = template
                    .replace(/{mention}/g, fullName)
                    .replace(/{user}/g, fullName)
                    .replace(/{name}/g, fullName)
                    .replace(/{username}/g, usernameTag)
                    .replace(/{chat}/g, chatTitle)
                    .replace(/[*_`\[\]]/g, '');
                try {
                    sentWelcome = await bot.telegram.sendPhoto(chatId, photoUrl, { caption: plainMsg, ...(keyboard ? { reply_markup: keyboard.reply_markup } : {}) });
                } catch (pErr2) {
                    try {
                        sentWelcome = await bot.telegram.sendMessage(chatId, msg, extra);
                    } catch (mErr) {
                        sentWelcome = await bot.telegram.sendMessage(chatId, plainMsg, keyboard ? { reply_markup: keyboard.reply_markup } : {}).catch(() => null);
                    }
                }
            }
        } else {
            try {
                sentWelcome = await bot.telegram.sendMessage(chatId, msg, extra);
            } catch (mErr) {
                console.warn("[Welcome] Text send with Markdown failed, retrying plain text:", mErr.message);
                const plainMsg = template
                    .replace(/{mention}/g, fullName)
                    .replace(/{user}/g, fullName)
                    .replace(/{name}/g, fullName)
                    .replace(/{username}/g, usernameTag)
                    .replace(/{chat}/g, chatTitle)
                    .replace(/[*_`\[\]]/g, '');
                sentWelcome = await bot.telegram.sendMessage(chatId, plainMsg, keyboard ? { reply_markup: keyboard.reply_markup } : {}).catch(() => null);
            }
        }

        const deleteSec = parseInt(settings.welcome?.autoDeleteSeconds || 0);
        if (deleteSec > 0 && sentWelcome && sentWelcome.message_id) {
            scheduleAutoDelete(chatId, sentWelcome.message_id, deleteSec);
        }
    } catch (globalWelcomeErr) {
        console.error("[Welcome] Error sending welcome greeting:", globalWelcomeErr.message);
    }
}

// 1. Welcome New Members (Standard Service Message)
bot.on('new_chat_members', async (ctx) => {
    try {
        const chatId = ctx.chat.id;
        for (const member of ctx.message.new_chat_members) {
            await handleNewMemberJoin(ctx, chatId, member);
        }
    } catch (err) {
        console.error("[new_chat_members] error:", err.message);
    }
});

// 1.1 Welcome New Members (Chat Member Update: covers ALL Supergroups & Restricted Default Permissions)
bot.on('chat_member', async (ctx) => {
    try {
        const update = ctx.chatMember;
        if (!update || !ctx.chat) return;

        const oldStatus = update.old_chat_member?.status;
        const newStatus = update.new_chat_member?.status;

        const wasMember = ['member', 'administrator', 'creator'].includes(oldStatus) || Boolean(update.old_chat_member?.is_member);
        const isNowMember = ['member', 'administrator', 'creator'].includes(newStatus) || Boolean(update.new_chat_member?.is_member);

        // Case A: User joined group (via invite link, added, or approved)
        if (!wasMember && isNowMember) {
            const member = update.new_chat_member?.user;
            if (member && !member.is_bot) {
                await handleNewMemberJoin(ctx, ctx.chat.id, member);
            }
        }

        // Case B: Member departed (left or kicked)
        if (wasMember && !isNowMember) {
            const user = update.old_chat_member?.user;
            if (user && !user.is_bot) {
                const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.first_name || 'Member';
                await db.ref(`groups/${ctx.chat.id}/left_members/${user.id}`).set({
                    id: user.id.toString(),
                    name: fullName,
                    username: user.username ? `@${user.username}` : 'No username',
                    timestamp: Date.now()
                }).catch(() => {});
            }
        }
    } catch (cmErr) {
        console.error("[chat_member] error:", cmErr.message);
    }
});

// 1.2 Welcome Join Requests (Auto-approves and triggers challenge / greeting)
bot.on('chat_join_request', async (ctx) => {
    try {
        const req = ctx.chatJoinRequest;
        if (!req || !req.chat || !req.from) return;
        const user = req.from;
        if (user && !user.is_bot) {
            await ctx.approveChatJoinRequest(user.id).catch(() => {});
            await handleNewMemberJoin(ctx, req.chat.id, user);
        }
    } catch (e) {
        console.error("[chat_join_request] error:", e.message);
    }
});

// 2. Member Left Tracker
bot.on('left_chat_member', async (ctx) => {
    try {
        const chatId = ctx.chat.id;
        const user = ctx.message.left_chat_member;
        if (!user || user.is_bot) return;

        const fullName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.first_name;
        const userMention = `[${fullName}](tg://user?id=${user.id})`;
        const usernameTag = user.username ? `@${user.username}` : fullName;

        const leftData = {
            id: user.id.toString(),
            name: fullName,
            username: user.username ? `@${user.username}` : 'No username',
            timestamp: Date.now()
        };

        await db.ref(`groups/${chatId}/left_members/${user.id}`).set(leftData);

        const isSubActive = await isChatSubscriptionActive(chatId, ctx);
        if (!isSubActive) return;

        const settings = await getChatSettings(chatId);

        if (settings.goodbye?.enabled !== false && settings.goodbye?.text) {
            const goodbyeMsg = settings.goodbye.text
                .replace(/{mention}/g, userMention)
                .replace(/{user}/g, userMention)
                .replace(/{name}/g, fullName)
                .replace(/{username}/g, usernameTag)
                .replace(/{chat}/g, ctx.chat.title || "Community");

            const sentGoodbye = await ctx.replyWithMarkdown(goodbyeMsg).catch(() => {});
            const delSec = parseInt(settings.goodbye.autoDeleteSeconds || 0);
            if (delSec > 0 && sentGoodbye && sentGoodbye.message_id) {
                scheduleAutoDelete(chatId, sentGoodbye.message_id, delSec);
            }
        }
    } catch (e) {}
});

async function getUserRole(ctx, userId) {
    try {
        // 1. Anonymous Admin or Owner posting as the Group / Channel
        if (ctx.senderChat && String(ctx.senderChat.id) === String(ctx.chat?.id)) {
            return 'owner';
        }
        if (userId === 1087968824 || ctx.from?.username === 'GroupAnonymousBot') {
            return 'owner';
        }

        // 2. Sender is linked channel or channel sender
        if (ctx.senderChat) {
            return 'owner';
        }

        // 3. Database registered owner check
        if (ctx.chat?.id && userId) {
            try {
                const gSnap = await db.ref(`groups/${ctx.chat.id}`).once('value');
                const gVal = gSnap.val();
                if (gVal) {
                    if (String(gVal.merged_owner) === String(userId) || String(gVal.owner_user_id) === String(userId)) {
                        return 'owner';
                    }
                }
            } catch (e) {}
        }

        if (!userId) return 'member';

        // 4. Telegram API getChatMember
        try {
            const member = await ctx.getChatMember(userId);
            if (member) {
                if (member.status === 'creator') return 'owner';
                if (member.status === 'administrator') return 'admin';
            }
        } catch (e) {
            // Fallback: getChatAdministrators
            try {
                const admins = await ctx.getChatAdministrators();
                const found = admins.find(a => String(a.user?.id) === String(userId));
                if (found) {
                    if (found.status === 'creator') return 'owner';
                    if (found.status === 'administrator') return 'admin';
                }
            } catch (err) {}
        }

        return 'member';
    } catch (globalErr) {
        return 'member';
    }
}


// 2.9 Incident Reporting Dispatcher to Connected Admin Bot PM
async function sendAdminIncidentReport(chatId, incident) {
    try {
        const gSnap = await db.ref(`groups/${chatId}`).once('value');
        const group = gSnap.val();
        if (!group) return;

        const adminIds = new Set();
        if (group.admin_notify_tg_id) adminIds.add(String(group.admin_notify_tg_id));
        if (group.admin_notifiers && typeof group.admin_notifiers === 'object') {
            Object.keys(group.admin_notifiers).forEach(id => adminIds.add(String(id)));
        }
        if (group.merged_owner && /^\d+$/.test(String(group.merged_owner))) {
            adminIds.add(String(group.merged_owner));
        }

        if (adminIds.size === 0) return; // No admin connected via PM yet

        const groupTitle = group.title || 'Community';
        const offender = incident.offender || { id: 0, name: 'Unknown', username: '' };
        const offenderName = (offender.name || 'Member').replace(/[\[\]]/g, '');
        const offenderTag = offender.username ? `@${offender.username}` : `ID: ${offender.id}`;
        const rawContent = (incident.text || '').slice(0, 1000);

        let alertText = "";
        let keyboard = null;

        if (incident.isDeletedAccount || incident.type === 'deleted_account') {
            alertText = 
                `🚨 *[DELETED ACCOUNT DETECTED]*\n\n` +
                `🏰 *Community:* *${groupTitle}*\n` +
                `👤 *Account:* \`Deleted Account\` (ID: \`${offender.id}\`)\n` +
                `💬 *Activity / Message:*\n\`\`\`\n${rawContent || '(Activity detected)'}\n\`\`\`\n\n` +
                `❓ *Action Required:* Do you want to remove (kick) this deleted account from the community or keep them?`;

            keyboard = {
                inline_keyboard: [
                    [
                        { text: "🗑️ Remove (Kick) from Group", callback_data: `act:delacc_rm:${chatId}:${offender.id}` },
                        { text: "✅ Keep in Group", callback_data: `act:delacc_keep:${chatId}:${offender.id}` }
                    ]
                ]
            };
        } else {
            alertText = 
                `🚨 *[COMMUNITY SECURITY ALERT]*\n\n` +
                `🏰 *Community:* *${groupTitle}*\n` +
                `⚠️ *Violation:* *${incident.title}*\n` +
                `👤 *Offender:* [${offenderName}](tg://user?id=${offender.id}) (${offenderTag})\n` +
                `🆔 *User ID:* \`${offender.id}\`\n\n` +
                `💬 *Offending Content:*\n\`\`\`\n${rawContent || '(Media / No text)'}\n\`\`\`\n` +
                (incident.extraInfo ? `ℹ️ *Details:* ${incident.extraInfo}\n\n` : '\n') +
                `⚡ *Quick Moderation Actions:*`;

            keyboard = {
                inline_keyboard: [
                    [
                        { text: "🚫 Ban Member", callback_data: `act:ban:${chatId}:${offender.id}` },
                        { text: "⚠️ Issue Warn", callback_data: `act:warn:${chatId}:${offender.id}` }
                    ],
                    [
                        { text: "🔇 Mute 1 Hour", callback_data: `act:mute:${chatId}:${offender.id}:60` },
                        { text: "🔇 Mute 24 Hours", callback_data: `act:mute:${chatId}:${offender.id}:1440` }
                    ],
                    [
                        { text: "❌ Dismiss Alert", callback_data: "act:dismiss" }
                    ]
                ]
            };
        }

        const plainText = alertText.replace(/[*_`\[\]]/g, '');

        for (const adminId of adminIds) {
            try {
                if (incident.photoId) {
                    await bot.telegram.sendPhoto(adminId, incident.photoId, {
                        caption: alertText,
                        parse_mode: 'Markdown',
                        reply_markup: keyboard
                    }).catch(async () => {
                        await bot.telegram.sendMessage(adminId, alertText, {
                            parse_mode: 'Markdown',
                            reply_markup: keyboard
                        }).catch(async () => {
                            await bot.telegram.sendMessage(adminId, plainText, {
                                reply_markup: keyboard
                            }).catch(() => {});
                        });
                    });
                } else {
                    await bot.telegram.sendMessage(adminId, alertText, {
                        parse_mode: 'Markdown',
                        reply_markup: keyboard
                    }).catch(async () => {
                        await bot.telegram.sendMessage(adminId, plainText, {
                            reply_markup: keyboard
                        }).catch(() => {});
                    });
                }
            } catch (dmErr) {
                console.error(`[Alert Dispatcher] Failed to notify admin ${adminId}:`, dmErr.message);
            }
        }
    } catch (err) {
        console.error("[Alert Dispatcher] Global error:", err.message);
    }
}

// 2.9.1 Interactive Moderation Callback Query Handler (Admin Actions from PM & Captcha)
bot.on('callback_query', async (ctx) => {
    try {
        const data = ctx.callbackQuery?.data;
        if (!data) return ctx.answerCbQuery().catch(() => {});

        // CAPTCHA REFRESH CALLBACK HANDLER
        if (data.startsWith('cb_captcha_refresh_')) {
            const parts = data.split('_');
            const targetChatId = parts[3];
            const targetUserId = parts[4];

            if (String(ctx.from.id) !== String(targetUserId)) {
                return ctx.answerCbQuery("⚠️ Only the new member can refresh their Captcha challenge!", { show_alert: true });
            }

            const pendingKey = `${targetChatId}_${targetUserId}`;
            const pending = pendingCaptchas.get(pendingKey);
            if (!pending) {
                return ctx.answerCbQuery("⚠️ Captcha challenge has expired or already solved!");
            }

            const newChallenge = getRandomCaptcha(pending.code);
            pending.code = newChallenge.code;
            pending.codeUpper = newChallenge.codeUpper;
            pending.filePath = newChallenge.filePath;

            try {
                if (pending.captchaMsgId) {
                    await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId).catch(() => {});
                }

                const remainingSec = Math.max(10, Math.round((pending.createdAt + (pending.timeoutSec * 1000) - Date.now()) / 1000));
                const refreshCaption = `🔄 *নতুন ক্যাপচা কোড (Refreshed Challenge)*\n` +
                    `👤 Member: ${pending.userMention}\n` +
                    `⚠️ Attempt: ${pending.attempts} / ${pending.maxAttempts}\n\n` +
                    `গ্রুপে যুক্ত হতে উপরের ছবিতে থাকা নতুন কোডটি নিচে লিখে পাঠান:\n` +
                    `⏱️ বাকি সময়: ${remainingSec} সেকেন্ড`;

                const inlineKeyboard = Markup.inlineKeyboard([
                    [
                        Markup.button.url('🤖 Verify in PM (ইনবক্সে ভেরিফাই)', `https://t.me/${BOT_USERNAME}?start=captcha_${pending.chatId}`),
                        Markup.button.callback('🔄 Change Code (নতুন কোড)', `cb_captcha_refresh_${pending.chatId}_${pending.userId}`)
                    ]
                ]);

                let sentRefresh = null;
                if (pending.filePath && fs.existsSync(pending.filePath)) {
                    sentRefresh = await bot.telegram.sendPhoto(pending.chatId, { source: pending.filePath }, {
                        caption: refreshCaption,
                        parse_mode: 'Markdown',
                        ...inlineKeyboard
                    });
                } else {
                    sentRefresh = await bot.telegram.sendMessage(pending.chatId, `🧩 *New Code:* \`${pending.code}\`\n\n${refreshCaption}`, {
                        parse_mode: 'Markdown',
                        ...inlineKeyboard
                    });
                }
                if (sentRefresh?.message_id) {
                    pending.captchaMsgId = sentRefresh.message_id;
                }
                return ctx.answerCbQuery("✅ New Captcha loaded!");
            } catch (e) {
                return ctx.answerCbQuery("⚠️ Failed to refresh: " + e.message);
            }
        }

        if (!data.startsWith('act:')) {
            return ctx.answerCbQuery().catch(() => {});
        }

        const adminUser = ctx.from;
        const adminName = `${adminUser.first_name || ''} ${adminUser.last_name || ''}`.trim() || adminUser.first_name || 'Admin';

        if (data === 'act:dismiss') {
            await ctx.answerCbQuery("Alert dismissed.").catch(() => {});
            return ctx.deleteMessage().catch(() => {});
        }

        if (data === 'act:noop') {
            return ctx.answerCbQuery("Action already executed.").catch(() => {});
        }

        const parts = data.split(':');
        const action = parts[1];
        const chatId = parts[2];
        const targetId = parts[3];

        if (action === 'ban') {
            try {
                await bot.telegram.banChatMember(chatId, targetId);
                await db.ref(`groups/${chatId}/warns/${targetId}`).remove().catch(() => {});
                await ctx.answerCbQuery("🚫 Member permanently banned!").catch(() => {});
                await ctx.editMessageReplyMarkup({
                    inline_keyboard: [[{ text: `🔨 BANNED by ${adminName}`, callback_data: "act:noop" }]]
                }).catch(() => {});
            } catch (err) {
                await ctx.answerCbQuery("❌ Failed to ban: " + (err.description || err.message)).catch(() => {});
            }
            return;
        }

        if (action === 'warn') {
            try {
                const settings = await getChatSettings(chatId);
                const warnLimit = parseInt(settings.warnLimit || 3);
                const warnRef = db.ref(`groups/${chatId}/warns/${targetId}`);
                const snap = await warnRef.once('value');
                const currentWarns = (snap.val() || 0) + 1;

                if (currentWarns >= warnLimit) {
                    await bot.telegram.banChatMember(chatId, targetId).catch(() => {});
                    await warnRef.remove().catch(() => {});
                    await ctx.answerCbQuery(`⛔ Max warnings reached (${currentWarns}/${warnLimit})! Member banned.`).catch(() => {});
                    await ctx.editMessageReplyMarkup({
                        inline_keyboard: [[{ text: `⛔ MAX WARNS BANNED by ${adminName}`, callback_data: "act:noop" }]]
                    }).catch(() => {});
                } else {
                    await warnRef.set(currentWarns);
                    await ctx.answerCbQuery(`⚠️ Warning issued (${currentWarns}/${warnLimit})`).catch(() => {});
                    await ctx.editMessageReplyMarkup({
                        inline_keyboard: [[{ text: `⚠️ WARNED (${currentWarns}/${warnLimit}) by ${adminName}`, callback_data: "act:noop" }]]
                    }).catch(() => {});
                }
            } catch (err) {
                await ctx.answerCbQuery("❌ Failed to warn: " + (err.description || err.message)).catch(() => {});
            }
            return;
        }

        if (action === 'mute') {
            const minutes = parseInt(parts[4] || 60, 10);
            const durationSeconds = minutes * 60;
            const untilDate = Math.floor(Date.now() / 1000) + durationSeconds;

            try {
                await bot.telegram.restrictChatMember(chatId, targetId, {
                    permissions: {
                        can_send_messages: false,
                        can_send_media_messages: false,
                        can_send_other_messages: false,
                        can_add_web_page_previews: false
                    },
                    until_date: untilDate
                });

                const durLabel = minutes >= 1440 ? `${Math.round(minutes/1440)}d` : (minutes >= 60 ? `${Math.round(minutes/60)}h` : `${minutes}m`);
                await ctx.answerCbQuery(`🔇 Member muted for ${durLabel}!`).catch(() => {});
                await ctx.editMessageReplyMarkup({
                    inline_keyboard: [[{ text: `🔇 MUTED (${durLabel}) by ${adminName}`, callback_data: "act:noop" }]]
                }).catch(() => {});
            } catch (err) {
                await ctx.answerCbQuery("❌ Failed to mute: " + (err.description || err.message)).catch(() => {});
            }
            return;
        }

        if (action === 'delacc_rm') {
            try {
                await bot.telegram.banChatMember(chatId, targetId);
                await bot.telegram.unbanChatMember(chatId, targetId);
                await ctx.answerCbQuery("🗑️ Deleted Account removed from community!").catch(() => {});
                await ctx.editMessageReplyMarkup({
                    inline_keyboard: [[{ text: `🗑️ REMOVED by ${adminName}`, callback_data: "act:noop" }]]
                }).catch(() => {});
            } catch (err) {
                await ctx.answerCbQuery("❌ Failed to remove: " + (err.description || err.message)).catch(() => {});
            }
            return;
        }

        if (action === 'delacc_keep') {
            await ctx.answerCbQuery("✅ Kept in community.").catch(() => {});
            await ctx.editMessageReplyMarkup({
                inline_keyboard: [[{ text: `✅ KEPT by ${adminName}`, callback_data: "act:noop" }]]
            }).catch(() => {});
            return;
        }

        await ctx.answerCbQuery().catch(() => {});
    } catch (cbErr) {
        console.error("[Callback Query Error]:", cbErr.message);
        ctx.answerCbQuery().catch(() => {});
    }
});

// 3. Core Moderation Engine
bot.on('message', async (ctx, next) => {
    try {
                if (!ctx.chat) return next();

        // 3.0 Private Chat Handler (Admin Claim Code Link & PM Alerts & PM Captcha)
        if (ctx.chat.type === 'private') {
            const text = (ctx.message.text || ctx.message.caption || "").trim();
            const senderId = ctx.from.id;
            const senderName = `${ctx.from.first_name || ''} ${ctx.from.last_name || ''}`.trim() || ctx.from.first_name || 'Admin';

            // 3.0.0 PM CAPTCHA CHALLENGE DISPATCH: /start captcha_<chatId>
            if (text.startsWith('/start captcha_')) {
                const targetChatId = text.replace('/start captcha_', '').trim();
                const pendingKey = `${targetChatId}_${senderId}`;
                const pending = pendingCaptchas.get(pendingKey);
                if (!pending) {
                    return ctx.replyWithMarkdown("ℹ️ *No pending Captcha challenge found!*\n\nEither you are already verified, or your verification time limit has expired.");
                }
                userPmPendingMap.set(senderId, pendingKey);
                pending.pmChatId = ctx.chat.id;

                const pmCaption = `🛡️ *Infinity Guard — Member Verification*\n` +
                    `👥 Group: *${pending.chatTitle}*\n\n` +
                    `গ্রুপে যুক্ত হতে উপরের ছবিতে থাকা সঠিক কোডটি এই চ্যাটে লিখে সেন্ড করুন।\n` +
                    `✍️ Please reply with the code shown in the image above.\n` +
                    `⏱️ সময়: ${Math.ceil((pending.timeoutSec || 60) / 60)} মিনিট (${pending.timeoutSec || 60} সেকেন্ড)\n` +
                    `⚠️ Attempt: ${pending.attempts} / ${pending.maxAttempts}`;

                try {
                    let sentPm = null;
                    if (pending.filePath && fs.existsSync(pending.filePath)) {
                        sentPm = await ctx.replyWithPhoto({ source: pending.filePath }, {
                            caption: pmCaption,
                            parse_mode: 'Markdown'
                        });
                    } else {
                        sentPm = await ctx.replyWithMarkdown(`🧩 Code: \`${pending.code}\`\n\n${pmCaption}`);
                    }
                    if (sentPm?.message_id) {
                        pending.pmMsgId = sentPm.message_id;
                    }
                } catch (e) {
                    console.error("[Captcha PM] Error sending photo:", e.message);
                }
                return;
            }

            // 3.0.0.1 PM CAPTCHA RESPONSE CHECKER
            if (userPmPendingMap.has(senderId)) {
                const pendingKey = userPmPendingMap.get(senderId);
                const pending = pendingCaptchas.get(pendingKey);
                if (pending) {
                    const inputCode = (text || "").replace(/[^A-Za-z0-9]/g, '').toUpperCase();
                    if (inputCode && inputCode === pending.codeUpper) {
                        // SUCCESS IN PM!
                        clearTimeout(pending.timer);
                        pendingCaptchas.delete(pendingKey);
                        userPmPendingMap.delete(senderId);
                        db.ref(`groups/${pending.chatId}/pending_captchas/${pending.userId}`).remove().catch(() => {});

                        await unrestrictVerifiedMember(pending.chatId, pending.userId);

                        if (pending.captchaMsgId) {
                            try { await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId); } catch (e) {}
                        }

                        await ctx.replyWithMarkdown(`🎉 *Verification Successful!*\n\nYou now have full permissions in *${pending.chatTitle}*. Return to the group and enjoy your stay!`);

                        try {
                            const sentSuccess = await bot.telegram.sendMessage(pending.chatId, `✅ ${pending.userMention} verified successfully via Private Bot! Welcome to *${pending.chatTitle}*!`, { parse_mode: 'Markdown' });
                            if (sentSuccess?.message_id) {
                                scheduleAutoDelete(pending.chatId, sentSuccess.message_id, 6);
                            }
                        } catch (e) {}

                        await sendWelcomeGreeting(ctx, pending.chatId, pending.member);
                        return;
                    } else {
                        // INCORRECT IN PM
                        pending.attempts++;
                        if (pending.attempts > pending.maxAttempts) {
                            clearTimeout(pending.timer);
                            pendingCaptchas.delete(pendingKey);
                            userPmPendingMap.delete(senderId);

                            try {
                                if (pending.failAction === 'mute') {
                                    await bot.telegram.restrictChatMember(pending.chatId, pending.userId, { permissions: { can_send_messages: false } });
                                } else {
                                    await bot.telegram.banChatMember(pending.chatId, pending.userId);
                                    await bot.telegram.unbanChatMember(pending.chatId, pending.userId);
                                }
                            } catch (e) {}

                            if (pending.captchaMsgId) {
                                try { await bot.telegram.deleteMessage(pending.chatId, pending.captchaMsgId); } catch (e) {}
                            }

                            await ctx.replyWithMarkdown(`❌ *Verification Failed!*\nYou exceeded the maximum allowed attempts and were ${pending.failAction === 'mute' ? 'muted' : 'removed'} from *${pending.chatTitle}*.`);
                            return;
                        }

                        // Generate new image & code in PM
                        const newChallenge = getRandomCaptcha(pending.code);
                        pending.code = newChallenge.code;
                        pending.codeUpper = newChallenge.codeUpper;
                        pending.filePath = newChallenge.filePath;

                        const pmRetryCaption = `❌ *ভুল কোড! (Incorrect Code)*\n\nউপরে নতুন ক্যাপচা ইমেজ দেওয়া হয়েছে। ছবিতে থাকা সঠিক কোডটি রিপ্লাই করুন:\n⚠️ Attempt: ${pending.attempts} / ${pending.maxAttempts}`;

                        try {
                            if (pending.filePath && fs.existsSync(pending.filePath)) {
                                await ctx.replyWithPhoto({ source: pending.filePath }, { caption: pmRetryCaption, parse_mode: 'Markdown' });
                            } else {
                                await ctx.replyWithMarkdown(`🧩 Code: \`${pending.code}\`\n\n${pmRetryCaption}`);
                            }
                        } catch (e) {}
                        return;
                    }
                }
            }

            // Check for connect / claim code: /connect <code> or /claim <code> or /start connect_<code> or standalone VS-XXXXXX
            const codeMatch = text.match(/\b(VS-[A-Z0-9]{4,12})\b/i);
            const isConnectCmd = text.startsWith('/connect') || text.startsWith('/claim') || text.startsWith('/start connect_') || text.startsWith('/bind');

            if (codeMatch || isConnectCmd) {
                let inputCode = "";
                if (codeMatch) {
                    inputCode = codeMatch[1].toUpperCase();
                } else {
                    const parts = text.split(/\s+/);
                    if (parts[1]?.startsWith('connect_')) {
                        inputCode = parts[1].replace('connect_', '').trim().toUpperCase();
                    } else {
                        inputCode = (parts[1] || "").trim().toUpperCase();
                    }
                }

                if (!inputCode) {
                    return ctx.replyWithMarkdown(
                        `⚠️ *Please provide your Claim Code!*\n\n` +
                        `Example:\n\`/connect VS-XXXXXX\`\n\n` +
                        `_You can find your community's Claim Code at the top of your group settings panel on the Web Dashboard._`
                    );
                }

                const groupsSnap = await db.ref('groups').once('value');
                const groups = groupsSnap.val() || {};
                let matchedGroupId = null;
                let matchedGroup = null;

                for (const [gid, gdata] of Object.entries(groups)) {
                    if (gdata && (gdata.claim_code === inputCode || gdata.connect_code === inputCode || gid === inputCode)) {
                        matchedGroupId = gid;
                        matchedGroup = gdata;
                        break;
                    }
                }

                if (!matchedGroup) {
                    const codeSnap = await db.ref(`connect_codes/${inputCode}`).once('value');
                    const codeData = codeSnap.val();
                    if (codeData && codeData.usedInChatId && groups[codeData.usedInChatId]) {
                        matchedGroupId = codeData.usedInChatId;
                        matchedGroup = groups[matchedGroupId];
                    }
                }

                if (!matchedGroup) {
                    return ctx.replyWithMarkdown(
                        `❌ *Invalid or Unconnected Claim Code!*\n\n` +
                        `No active group found for code: \`${inputCode}\`.\n\n` +
                        `1️⃣ Make sure your group is connected to the bot first (run \`/connect ${inputCode}\` inside the Telegram group).\n` +
                        `2️⃣ Check the Claim Code shown at the top of your group dashboard.`
                    );
                }

                // Link Admin Telegram PM to this group
                await db.ref(`groups/${matchedGroupId}/admin_notify_tg_id`).set(senderId);
                await db.ref(`groups/${matchedGroupId}/admin_notifiers/${senderId}`).set({
                    id: senderId,
                    name: senderName,
                    username: ctx.from.username ? `@${ctx.from.username}` : '',
                    linkedAt: Date.now()
                });

                return ctx.replyWithMarkdown(
                    `🛡️ *[ADMIN INCIDENT ALERTS CONNECTED]*\n\n` +
                    `🎉 *Success!* Your Telegram account is now connected for real-time security alerts.\n\n` +
                    `🏰 *Community:* **${matchedGroup.title || 'Community'}**\n` +
                    `🆔 *Group ID:* \`${matchedGroupId}\`\n` +
                    `🔑 *Claim Code:* \`${inputCode}\`\n\n` +
                    `🔔 *Active Alert Features:*\n` +
                    `• 🚨 **Instant Violation Reports**: When any member sends bad words, spam links, buttons, forwards, fake admin names, or emoji spam.\n` +
                    `• 📝 **Full Message Content & Photos**: See the exact text and attached images sent by offenders.\n` +
                    `• ⚡ **One-Click Quick Actions**: Direct buttons to Ban, Warn, or Mute violators from this chat!\n` +
                    `• 🗑️ **Deleted Account Detector**: When a deleted account is detected, you will get instant \`[Remove]\` & \`[Keep]\` buttons!\n\n` +
                    `_You are all set! You will now receive all incident notifications directly in this chat._`
                );
            }

            if (text === '/mygroups' || text === '/status') {
                const groupsSnap = await db.ref('groups').once('value');
                const groups = groupsSnap.val() || {};
                const connectedForMe = [];

                for (const [gid, gdata] of Object.entries(groups)) {
                    if (!gdata) continue;
                    if (String(gdata.admin_notify_tg_id) === String(senderId) || (gdata.admin_notifiers && gdata.admin_notifiers[senderId])) {
                        connectedForMe.push(`• *${gdata.title || 'Community'}* (\`${gid}\`) - Claim: \`${gdata.claim_code || 'N/A'}\``);
                    }
                }

                if (connectedForMe.length === 0) {
                    return ctx.replyWithMarkdown(
                        `ℹ️ *No Connected Communities for Incident Alerts*\n\n` +
                        `To connect your Telegram account to receive instant incident reports and one-click moderation buttons, send:\n\n` +
                        `\`/connect <YOUR_CLAIM_CODE>\``
                    );
                }

                return ctx.replyWithMarkdown(
                    `🏰 *[YOUR CONNECTED COMMUNITIES]*\n\n` +
                    connectedForMe.join('\n') + `\n\n` +
                    `_You are actively receiving real-time security alerts for these communities._`
                );
            }

            if (text === '/start' || text === '/help') {
                return ctx.replyWithMarkdown(
                    `👋 *Hello, ${senderName}!*\n\n` +
                    `I am *@${BOT_USERNAME}*, your enterprise Telegram community protection bot.\n\n` +
                    `🚀 *Admin Alert Integration:*\n` +
                    `To receive real-time incident reports (bad words, links, emoji spam, deleted accounts) with one-click Ban/Warn/Mute buttons in this private chat, send:\n` +
                    `👉 \`/connect <YOUR_CLAIM_CODE>\`\n\n` +
                    `📋 *Commands:* \`/mygroups\` - View your connected communities\n\n` +
                    `🌐 *Web Dashboard:* Configure all rules, anti-spam shields, and announcements from your control panel.`
                );
            }

            return next();
        }

        const chatId = ctx.chat.id;
        const text = ctx.message.text || ctx.message.caption || "";

        // 3.0.1 CAPTCHA VERIFICATION INTERCEPTOR (Priority: High)
        // Skip service messages (join/leave) so they don't get deleted by captcha interceptor
        if (ctx.message?.new_chat_members || ctx.message?.left_chat_member) {
            return next();
        }
        // If the sender is currently pending Captcha verification in this group (check memory, then Firebase fallback):
        const pendingKey = `${chatId}_${ctx.from?.id}`;
        if (!pendingCaptchas.has(pendingKey) && ctx.from?.id) {
            try {
                const fbSnap = await db.ref(`groups/${chatId}/pending_captchas/${ctx.from.id}`).once('value');
                const fbVal = fbSnap.val();
                if (fbVal && fbVal.codeUpper && (Date.now() - (fbVal.createdAt || 0) < (fbVal.timeoutSec || 60) * 1000)) {
                    const remMs = Math.max(5000, ((fbVal.createdAt || Date.now()) + (fbVal.timeoutSec || 60) * 1000) - Date.now());
                    pendingCaptchas.set(pendingKey, {
                        chatId: chatId,
                        userId: ctx.from.id,
                        member: ctx.from,
                        fullName: fbVal.fullName || ctx.from.first_name || 'Member',
                        userMention: `[${fbVal.fullName || ctx.from.first_name || 'Member'}](tg://user?id=${ctx.from.id})`,
                        chatTitle: fbVal.chatTitle || ctx.chat?.title || 'Community',
                        code: fbVal.code,
                        codeUpper: fbVal.codeUpper,
                        filePath: fbVal.filePath || '',
                        attempts: fbVal.attempts || 1,
                        maxAttempts: fbVal.maxAttempts || 3,
                        failAction: fbVal.failAction || 'kick',
                        captchaMsgId: fbVal.captchaMsgId || null,
                        timeoutSec: fbVal.timeoutSec || 60,
                        createdAt: fbVal.createdAt || Date.now(),
                        timer: setTimeout(() => handleCaptchaTimeout(pendingKey), remMs)
                    });
                } else if (fbVal) {
                    db.ref(`groups/${chatId}/pending_captchas/${ctx.from.id}`).remove().catch(() => {});
                }
            } catch (e) {}
        }
        if (pendingCaptchas.has(pendingKey)) {
            return handleCaptchaResponse(ctx, pendingKey);
        }

        // Instant Health Check in Group: /ping
        if (text === '/ping') {
            return ctx.replyWithMarkdown(`🏓 *Pong!*\n🤖 Bot: @${BOT_USERNAME}\n⚡ Status: *Operational & Guarding Community*`);
        }

        // Connect Community via Code: /connect <code> or direct VS-XXXXXX
        const rawText = (text || "").trim();
        const codePattern = /\b(VS-[A-Z0-9]{4,12})\b/i;
        const codeMatch = rawText.match(codePattern);
        const isConnectCmd = rawText.startsWith('/connect') || rawText.startsWith('/claim') || rawText.startsWith('/pair') || rawText.startsWith('/bind') || (rawText.startsWith('/start') && rawText.includes('connect_'));

        if (isConnectCmd || codeMatch) {
            let inputCode = "";
            if (codeMatch) {
                inputCode = codeMatch[1].toUpperCase();
            } else if (rawText.startsWith('/start') && rawText.includes('connect_')) {
                const parts = rawText.split(/\s+/);
                if (parts[1]?.startsWith('connect_')) {
                    inputCode = parts[1].replace('connect_', '').trim().toUpperCase();
                }
            } else {
                const parts = rawText.split(/\s+/);
                inputCode = (parts[1] || "").trim().toUpperCase();
            }

            if (!inputCode) {
                return ctx.replyWithMarkdown("⚠️ *Please provide your connect code!*\n\nExample:\n`/connect VS-XXXXXX`\n\n_Generate your connect code from your Web Dashboard._");
            }

            // Verify sender is admin or creator (supports anonymous admin, channel sender, or group owner)
            let isSenderAdmin = false;
            let senderName = "Creator / Admin";

            // 1. Anonymous admin or Owner posting as the Group itself
            if (ctx.senderChat && String(ctx.senderChat.id) === String(ctx.chat.id)) {
                isSenderAdmin = true;
                senderName = ctx.chat.title || "Group Owner";
            } else if (ctx.from?.id === 1087968824 || ctx.from?.username === 'GroupAnonymousBot') {
                isSenderAdmin = true;
                senderName = ctx.chat.title || "Group Owner";
            } else if (ctx.senderChat) {
                isSenderAdmin = true;
                senderName = ctx.senderChat.title || "Channel Admin";
            }

            // 2. Direct getChatMember check
            if (!isSenderAdmin && ctx.from?.id) {
                try {
                    const member = await ctx.getChatMember(ctx.from.id);
                    if (member && ['creator', 'administrator'].includes(member.status)) {
                        isSenderAdmin = true;
                        senderName = `${member.user?.first_name || ''} ${member.user?.last_name || ''}`.trim() || member.user?.first_name || 'Admin';
                    }
                } catch (e) {}
            }

            // 3. Fallback: getChatAdministrators list
            if (!isSenderAdmin && ctx.from?.id) {
                try {
                    const admins = await ctx.getChatAdministrators();
                    const found = admins.find(a => String(a.user?.id) === String(ctx.from.id) && ['creator', 'administrator'].includes(a.status));
                    if (found) {
                        isSenderAdmin = true;
                        senderName = `${found.user?.first_name || ''} ${found.user?.last_name || ''}`.trim() || found.user?.first_name || 'Admin';
                    }
                } catch (e) {}
            }

            // 4. Group owner in database (if previously linked)
            if (!isSenderAdmin && ctx.from?.id) {
                try {
                    const gSnap = await db.ref(`groups/${chatId}`).once('value');
                    const gVal = gSnap.val();
                    if (gVal && (String(gVal.merged_owner) === String(ctx.from.id) || String(gVal.owner_user_id) === String(ctx.from.id))) {
                        isSenderAdmin = true;
                    }
                } catch (e) {}
            }

            if (!isSenderAdmin) {
                return ctx.reply("⚠️ Only group Administrators or Creators can link this community to a dashboard account. Please ensure you have admin rights or send as the group owner.");
            }

            const codeSnap = await db.ref(`connect_codes/${inputCode}`).once('value');
            const codeData = codeSnap.val();

            if (!codeData) {
                return ctx.reply("❌ Invalid connect code. Please verify the code generated from your Web Dashboard.");
            }

            // Enforce single-use: 1 code can NEVER be used for multiple groups!
            if (codeData.used) {
                return ctx.replyWithMarkdown(
                    `❌ *This connect code has ALREADY been used for another group!*\n\n` +
                    `Connected Group ID: (${codeData.usedInChatId || 'Unknown'})\n\n` +
                    `_Each connect code is strictly single-use and connects only 1 group. Please generate a new code from your dashboard._`
                );
            }

            if (codeData.expiresAt && Date.now() > codeData.expiresAt) {
                return ctx.reply("❌ This connect code has expired. Please generate a new code from your Web Dashboard.");
            }

            const ownerUid = codeData.userId;
            let sub = null;

            if (ownerUid) {
                const subSnap = await db.ref(`subscriptions/by_uid/${ownerUid}`).once('value');
                sub = subSnap.val();
            }
            if (!sub && codeData.ownerTelegramId) {
                const subTgSnap = await db.ref(`subscriptions/${codeData.ownerTelegramId}`).once('value');
                sub = subTgSnap.val();
            }
            if (!sub && codeData.licenseKey) {
                const licSnap = await db.ref(`licenses/${codeData.licenseKey}`).once('value');
                const lic = licSnap.val();
                if (lic) {
                    sub = {
                        planName: lic.planName || 'Active License',
                        maxCommunities: lic.maxCommunities || 1,
                        expiresAt: lic.expiresAt || (Date.now() + 30 * 86400000),
                        graceEndsAt: lic.graceEndsAt || (Date.now() + 37 * 86400000)
                    };
                }
            }
            // Reliable fallback for dashboard-generated codes
            if (!sub) {
                sub = {
                    planName: codeData.planName || 'Active Community License',
                    maxCommunities: codeData.maxCommunities || 5,
                    expiresAt: Date.now() + 30 * 86400000,
                    graceEndsAt: Date.now() + 37 * 86400000
                };
            }

            const now = Date.now();
            const graceEndsAt = sub.graceEndsAt || (sub.expiresAt + 7 * 86400000);
            if (now > graceEndsAt) {
                return ctx.reply("⚠️ The subscription license linked to this account has expired. Please renew on the dashboard.");
            }

            // Enforce license community limit quota
            const allGroupsSnap = await db.ref('groups').once('value');
            const allGroups = allGroupsSnap.val() || {};
            const userGroups = Object.keys(allGroups).filter(gid => allGroups[gid].owner_user_id === ownerUid && gid !== chatId.toString());
            const maxAllowed = sub.maxCommunities || 1;

            if (userGroups.length >= maxAllowed) {
                return ctx.replyWithMarkdown(
                    `⚠️ *Community Limit Reached!*\n\n` +
                    `Your plan (*${sub.planName || 'Active License'}*) allows a maximum of *${maxAllowed}* communities.\n` +
                    `You already have *${userGroups.length}* connected.\n\n` +
                    `_Please upgrade your license or disconnect an unused group from your dashboard._`
                );
            }

            // Mark code as used (consumed)
            await db.ref(`connect_codes/${inputCode}`).update({
                used: true,
                usedInChatId: chatId.toString(),
                usedAt: now
            });

            // Fetch group photo if available
            let groupPhoto = null;
            try {
                const chatDetails = await bot.telegram.getChat(chatId);
                if (chatDetails?.photo?.small_file_id) {
                    const link = await bot.telegram.getFileLink(chatDetails.photo.small_file_id);
                    groupPhoto = link.href || link.toString();
                }
            } catch (e) {}

            // Save group details
            const senderTgId = (ctx.from?.id && ctx.from.id !== 1087968824) ? ctx.from.id.toString() : (codeData.ownerTelegramId || "owner");
            const groupData = {
                photo: groupPhoto,
                id: chatId.toString(),
                title: ctx.chat.title || "Telegram Group",
                type: ctx.chat.type,
                owner_user_id: ownerUid || "web_user",
                owner_email: codeData.userEmail || "",
                merged_owner: senderTgId,
                connected_at: now,
                claim_code: inputCode,
                connect_code: inputCode,
                isBotConnected: true,
                role: "Owner"
            };

            await db.ref(`groups/${chatId}`).update(groupData);
            subscriptionCache[chatId] = { isActive: true, cachedAt: now };
            if (chatSettingsCache[chatId]) chatSettingsCache[chatId] = null;

            return ctx.replyWithMarkdown(
                `🛡️ *[COMMUNITY CONNECTED SUCCESSFULLY]*\n\n` +
                `🎉 *Congratulations!* This community has been securely connected to your account.\n\n` +
                `👤 *Linked Owner:* \`${codeData.userEmail || 'Dashboard User'}\`\n` +
                `🆔 *Community ID:* \`${chatId}\`\n` +
                `📋 *Plan:* \`${sub.planName || 'Active License'}\` (${userGroups.length + 1}/${maxAllowed} used)\n` +
                `⚡ *Protection Status:* *Active & Guarding*\n\n` +
                `⚙️ *You can now configure Ban Text rules, Emoji filters, Anti-link shields, and Announcements directly from your dashboard!*\n\n` +
                `_Powered by VS Protection Cloud_ 🔒`
            );
        }

        const isSubActive = await isChatSubscriptionActive(chatId, ctx);
        if (!isSubActive) {
            // Helpful prompt if unlicensed
            if (text.startsWith('/bio') || text.startsWith('/scam')) {
                return ctx.reply("⚠️ VS Protection Bot is inactive in this community because there is no active subscription license. Please claim a license from the dashboard.");
            }
            return next();
        }

        const userId = ctx.from?.id;
        const settings = await getChatSettings(chatId);
        const userRole = await getUserRole(ctx, userId);
        const isAdmin = ['owner', 'admin'].includes(userRole);

        const fullName = `${ctx.from?.first_name || ''} ${ctx.from?.last_name || ''}`.trim() || (ctx.from ? ctx.from.first_name : 'Member');
        const userMention = `[${fullName}](tg://user?id=${userId})`;
        const usernameTag = ctx.from?.username ? `@${ctx.from.username}` : fullName;
        // 0. Deleted Account Detection & Auto Cleaner
        const isDeletedAccount = 
            ctx.from?.first_name === 'Deleted Account' ||
            ctx.from?.first_name?.toLowerCase() === 'deleted account' ||
            (!ctx.from?.username && ctx.from?.first_name?.toLowerCase()?.includes('deleted account'));

        if (isDeletedAccount) {
            await ctx.deleteMessage().catch(() => {});
            let photoId = null;
            if (ctx.message.photo && ctx.message.photo.length > 0) {
                photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
            }
            await sendAdminIncidentReport(chatId, {
                type: 'deleted_account',
                title: 'Deleted Account Detected',
                offender: { id: userId, name: 'Deleted Account', username: '' },
                text: text || '(Activity from deleted account)',
                photoId: photoId,
                messageId: ctx.message.message_id,
                isDeletedAccount: true
            });
            return;
        }

        // Name Change Tracker (Avoid false alarms on legacy data, bots, or unchanged names)
        if (settings.nameTracker?.enabled !== false && ctx.from && !ctx.from.is_bot && ctx.chat?.type !== 'channel') {
            const userHistoryRef = db.ref(`groups/${chatId}/name_history/${userId}`);
            const snap = await userHistoryRef.once('value');
            const stored = snap.val();

            // Extract string from legacy object or string
            let previousName = null;
            if (typeof stored === 'string') {
                previousName = stored.trim();
            } else if (stored && typeof stored === 'object') {
                previousName = (stored.currentName || stored.name || '').trim();
            }

            const currentName = fullName.trim();

            // Only notify if there is a real, recorded previous name and it is ACTUALLY DIFFERENT from current name
            if (previousName && currentName && previousName !== currentName && !['Group', 'Channel', 'Member'].includes(currentName)) {
                ctx.replyWithMarkdown(
                    `📝 *[SECURITY: NAME CHANGE DETECTED]*\n` +
                    `👤 Member: [${currentName}](tg://user?id=${userId})\n` +
                    `🔄 *Previous Name:* \`${previousName}\`\n` +
                    `✨ *Updated Name:* \`${currentName}\``
                ).then(alertMsg => {
                    if (alertMsg && alertMsg.message_id) {
                        setTimeout(() => ctx.deleteMessage(alertMsg.message_id).catch(() => {}), 10000);
                    }
                }).catch(() => {});
            }

            // Always update history with the current clean string
            if (!previousName || previousName !== currentName) {
                await userHistoryRef.set(currentName).catch(() => {});
            }
        }

        // Scammer Alert
        const scammerSnap = await db.ref(`groups/${chatId}/scammers/${userId}`).once('value');
        if (scammerSnap.val()) {
            const scamNotice = settings.scammerAlert?.msg || "🚨 *SECURITY ALERT: This user has been flagged as a FRAUDSTER/SCAMMER by administrators!*";
            ctx.replyWithMarkdown(scamNotice, { reply_to_message_id: ctx.message.message_id }).catch(() => {});
        }

        // Auto-Reply Engine
        if (text && settings.autoReplies && typeof settings.autoReplies === 'object') {
            const cleanText = text.trim().toLowerCase();
            const replyKeys = Object.keys(settings.autoReplies);

            for (const key of replyKeys) {
                const rule = settings.autoReplies[key];
                if (!rule || !rule.trigger || !rule.response) continue;

                const triggerWord = rule.trigger.trim().toLowerCase();
                if (cleanText === triggerWord || cleanText.includes(triggerWord)) {
                    const target = rule.target || 'everyone';
                    let allowed = false;

                    if (target === 'everyone') allowed = true;
                    else if (target === 'admin_owner' && (userRole === 'admin' || userRole === 'owner')) allowed = true;
                    else if (target === 'owner_only' && userRole === 'owner') allowed = true;

                    if (allowed) {
                        const formattedReply = rule.response
                            .replace(/{mention}/g, userMention)
                            .replace(/{user}/g, userMention)
                            .replace(/{name}/g, fullName)
                            .replace(/{username}/g, usernameTag)
                            .replace(/{chat}/g, ctx.chat.title || "Community");

                        const keyboard = buildInlineButtons(rule.buttons);
                        const extra = { reply_to_message_id: ctx.message.message_id, parse_mode: 'Markdown' };
                        if (keyboard) extra.reply_markup = keyboard.reply_markup;

                        ctx.reply(formattedReply, extra).catch(async () => {
                            await ctx.reply(formattedReply, { reply_to_message_id: ctx.message.message_id }).catch(() => {});
                        });
                        break;
                    }
                }
            }
        }

        // Commands
        if (text.startsWith('/')) {
            const parts = text.trim().split(/\s+/);
            const cmd = parts[0].toLowerCase().replace(`@${bot.botInfo?.username?.toLowerCase()}`, '');

            if (cmd === '/ban' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) return ctx.reply("⚠️ Reply to a message with `/ban` to execute removal.", { reply_to_message_id: ctx.message.message_id });

                await ctx.banChatMember(targetUser.id).catch(() => {});
                await db.ref(`groups/${chatId}/warns/${targetUser.id}`).remove().catch(() => {});
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name;
                const tMention = `[${tName}](tg://user?id=${targetUser.id})`;
                const tUsername = targetUser.username ? `@${targetUser.username}` : tName;

                if (!settings.banSystem?.silent) {
                    const warnLimit = parseInt(settings.warnLimit || 3);
                    const defaultBanMsg = "⛔ {mention} has been permanently removed from {chat}.";
                    const banNotice = (settings.banSystem?.msg || defaultBanMsg)
                        .replace(/{mention}/g, tMention)
                        .replace(/{user}/g, tMention)
                        .replace(/{name}/g, tName)
                        .replace(/{username}/g, tUsername)
                        .replace(/{chat}/g, ctx.chat.title || "Community")
                        .replace(/{admin}/g, fullName)
                        .replace(/{warns}/g, warnLimit)
                        .replace(/{count}/g, warnLimit)
                        .replace(/{warn_limit}/g, warnLimit)
                        .replace(/{limit}/g, warnLimit);

                    return ctx.replyWithMarkdown(banNotice).catch(async () => {
                        await ctx.reply(banNotice).catch(() => {});
                    });
                }
                return;
            }

            // /captcha Command (Admin only: Captcha Protection Policy)
            if (cmd === '/captcha' && isAdmin) {
                const subCmd = (parts[1] || '').toLowerCase();
                const settings = await getChatSettings(chatId);
                if (!settings.captcha) settings.captcha = { enabled: false, timeoutSeconds: 60, maxAttempts: 3, failAction: 'kick' };

                if (subCmd === 'on' || subCmd === 'enable') {
                    settings.captcha.enabled = true;
                    await db.ref(`groups/${chatId}/settings/captcha`).set(settings.captcha);
                    chatSettingsCache[chatId] = settings;
                    return ctx.replyWithMarkdown("🛡️ *Anti-Bot Captcha Verification is now ACTIVE!*\n\nNew members joining the community must solve an image Captcha challenge to chat.", { reply_to_message_id: ctx.message.message_id });
                }
                if (subCmd === 'off' || subCmd === 'disable') {
                    settings.captcha.enabled = false;
                    await db.ref(`groups/${chatId}/settings/captcha`).set(settings.captcha);
                    chatSettingsCache[chatId] = settings;
                    return ctx.replyWithMarkdown("🔓 *Anti-Bot Captcha Verification has been DISABLED.*", { reply_to_message_id: ctx.message.message_id });
                }
                if (subCmd === 'timeout' && parts[2]) {
                    const sec = parseInt(parts[2], 10);
                    if (sec >= 30 && sec <= 600) {
                        settings.captcha.timeoutSeconds = sec;
                        await db.ref(`groups/${chatId}/settings/captcha`).set(settings.captcha);
                        chatSettingsCache[chatId] = settings;
                        return ctx.replyWithMarkdown(`⏱️ *Captcha timeout set to ${sec} seconds.*`, { reply_to_message_id: ctx.message.message_id });
                    }
                }
                if (subCmd === 'kick' || subCmd === 'mute') {
                    settings.captcha.failAction = subCmd;
                    await db.ref(`groups/${chatId}/settings/captcha`).set(settings.captcha);
                    chatSettingsCache[chatId] = settings;
                    return ctx.replyWithMarkdown(`⚙️ *Action on failure set to: ${subCmd.toUpperCase()}*`, { reply_to_message_id: ctx.message.message_id });
                }

                const status = settings.captcha.enabled ? "✅ *ACTIVE (ON)*" : "❌ *DISABLED (OFF)*";
                return ctx.replyWithMarkdown(
                    `🛡️ *[ANTI-BOT CAPTCHA SYSTEM]*\n\n` +
                    `• Status: ${status}\n` +
                    `• Timeout: *${settings.captcha.timeoutSeconds || 60}s*\n` +
                    `• Max Attempts: *${settings.captcha.maxAttempts || 3}*\n` +
                    `• Action on Failure: *${(settings.captcha.failAction || 'kick').toUpperCase()}*\n\n` +
                    `*Commands:*\n` +
                    `• \`/captcha on\` - Enable Captcha for new members\n` +
                    `• \`/captcha off\` - Disable Captcha\n` +
                    `• \`/captcha timeout <seconds>\` - Set timeout (30-600s)\n` +
                    `• \`/captcha kick\` or \`/captcha mute\` - Action on fail\n` +
                    `• \`/captcha status\` - View status`
                , { reply_to_message_id: ctx.message.message_id });
            }

            // /warn Command (Admin only: Issue infraction warning)
            if (cmd === '/warn' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) {
                    return ctx.reply("⚠️ Reply to a member's message with `/warn [optional reason]` to issue an infraction warning.", { reply_to_message_id: ctx.message.message_id });
                }
                if (targetUser.is_bot) {
                    return ctx.reply("⚠️ You cannot issue warnings to bots.", { reply_to_message_id: ctx.message.message_id });
                }
                const targetRole = await getUserRole(ctx, targetUser.id);
                if (['owner', 'admin'].includes(targetRole)) {
                    return ctx.reply("⚠️ Administrators and community owners cannot be warned.", { reply_to_message_id: ctx.message.message_id });
                }

                const reason = parts.slice(1).join(' ').trim();
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                const warnLimit = parseInt(settings.warnLimit || 3);
                const warnRef = db.ref(`groups/${chatId}/warns/${targetId}`);
                const snap = await warnRef.once('value');
                const currentWarns = (snap.val() || 0) + 1;

                if (currentWarns >= warnLimit) {
                    await ctx.banChatMember(targetId).catch(() => {});
                    await warnRef.remove().catch(() => {});
                    const banMsg = !settings.banSystem?.silent && settings.banSystem?.msg
                        ? settings.banSystem.msg
                            .replace(/{mention}/g, tMention)
                            .replace(/{user}/g, tMention)
                            .replace(/{name}/g, tName)
                            .replace(/{username}/g, targetUser.username ? `@${targetUser.username}` : tName)
                            .replace(/{chat}/g, ctx.chat.title || "Community")
                            .replace(/{admin}/g, fullName)
                            .replace(/{warns}/g, currentWarns)
                            .replace(/{count}/g, currentWarns)
                            .replace(/{warn_limit}/g, warnLimit)
                            .replace(/{limit}/g, warnLimit)
                        : `⛔ *[MAXIMUM WARNINGS REACHED]*\n👤 Member: ${tMention}\n📊 Infractions: \`${currentWarns}/${warnLimit}\`\n🔨 Action: **Permanently Banned from ${ctx.chat.title || 'Community'}**`;

                    return ctx.replyWithMarkdown(banMsg).catch(async () => {
                        await ctx.reply(banMsg).catch(() => {});
                    });
                } else {
                    await warnRef.set(currentWarns);
                    return ctx.replyWithMarkdown(
                        `⚠️ *[MEMBER WARNED]*\n` +
                        `👤 Member: ${tMention}\n` +
                        `📊 Infractions: \`${currentWarns}/${warnLimit}\`${reason ? `\n📝 Reason: \`${reason}\`` : ''}\n` +
                        `⏳ Member will be banned at \`${warnLimit}\` warnings.`
                    ).catch(async () => {
                        await ctx.reply(`⚠️ Member ${tName} warned (${currentWarns}/${warnLimit}).`).catch(() => {});
                    });
                }
            }

            // /unwarn Command (Admin only: Remove 1 infraction warning)
            if (cmd === '/unwarn' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) {
                    return ctx.reply("⚠️ Reply to a member's message with `/unwarn` to remove an infraction warning.", { reply_to_message_id: ctx.message.message_id });
                }
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                const warnLimit = parseInt(settings.warnLimit || 3);
                const warnRef = db.ref(`groups/${chatId}/warns/${targetId}`);
                const snap = await warnRef.once('value');
                let currentWarns = Math.max(0, (snap.val() || 0) - 1);

                if (currentWarns === 0) {
                    await warnRef.remove().catch(() => {});
                } else {
                    await warnRef.set(currentWarns);
                }

                return ctx.replyWithMarkdown(
                    `✅ *[WARNING REMOVED]*\n` +
                    `👤 Member: ${tMention}\n` +
                    `📊 Current Infractions: \`${currentWarns}/${warnLimit}\``
                ).catch(() => {});
            }

            // /resetwarns Command (Admin only: Reset user's infractions to 0)
            if (cmd === '/resetwarns' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) {
                    return ctx.reply("⚠️ Reply to a member's message with `/resetwarns` to reset their infraction record.", { reply_to_message_id: ctx.message.message_id });
                }
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                const warnLimit = parseInt(settings.warnLimit || 3);
                await db.ref(`groups/${chatId}/warns/${targetId}`).remove().catch(() => {});

                return ctx.replyWithMarkdown(
                    `🔄 *[WARNINGS CLEARED]*\n` +
                    `👤 Member: ${tMention}\n` +
                    `📊 Infractions reset to: \`0/${warnLimit}\``
                ).catch(() => {});
            }

            // /warns Command (Check active infractions)
            if (cmd === '/warns') {
                let targetUser = ctx.message.reply_to_message?.from || ctx.from;
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                const warnLimit = parseInt(settings.warnLimit || 3);
                const snap = await db.ref(`groups/${chatId}/warns/${targetId}`).once('value');
                const currentWarns = snap.val() || 0;

                return ctx.replyWithMarkdown(
                    `📊 *[COMMUNITY INFRACTION STATUS]*\n` +
                    `👤 Member: ${tMention}\n` +
                    `⚠️ Active Warnings: \`${currentWarns}/${warnLimit}\``,
                    { reply_to_message_id: ctx.message.message_id }
                ).catch(() => {});
            }

            // Custom Slash Commands Engine (Configured from Web Dashboard)
            if (settings.customCommands && typeof settings.customCommands === 'object') {
                const customKeys = Object.keys(settings.customCommands);
                for (const k of customKeys) {
                    const customCmd = settings.customCommands[k];
                    if (!customCmd || !customCmd.command) continue;
                    const trigger = (customCmd.command.startsWith('/') ? customCmd.command : `/${customCmd.command}`).toLowerCase();
                    if (cmd === trigger) {
                        const roleAllowed = customCmd.role || 'all';
                        let allowed = false;
                        if (roleAllowed === 'all') allowed = true;
                        else if (roleAllowed === 'admin' && isAdmin) allowed = true;
                        else if (roleAllowed === 'owner' && userRole === 'owner') allowed = true;

                        if (allowed) {
                            const formattedResp = (customCmd.response || "")
                                .replace(/{mention}/g, userMention)
                                .replace(/{user}/g, userMention)
                                .replace(/{name}/g, fullName)
                                .replace(/{username}/g, usernameTag)
                                .replace(/{chat}/g, ctx.chat.title || "Community");

                            const keyboard = buildInlineButtons(customCmd.buttons);
                            const extra = { reply_to_message_id: ctx.message.message_id, parse_mode: 'Markdown' };
                            if (keyboard) extra.reply_markup = keyboard.reply_markup;

                            const photoUrl = (customCmd.photoUrl || "").trim();
                            if (photoUrl && (photoUrl.startsWith('http://') || photoUrl.startsWith('https://'))) {
                                ctx.replyWithPhoto(photoUrl, { caption: formattedResp, ...extra }).catch(async () => {
                                    await ctx.reply(formattedResp, extra).catch(() => {});
                                });
                            } else {
                                ctx.replyWithMarkdown(formattedResp, extra).catch(async () => {
                                    await ctx.reply(formattedResp, { reply_to_message_id: ctx.message.message_id }).catch(() => {});
                                });
                            }
                            return;
                        }
                    }
                }
            }

            if (cmd === '/bio') {
                const bioRoleAllowed = settings.commands?.bio?.role || 'all';
                if (bioRoleAllowed === 'owner' && userRole !== 'owner') return;
                if (bioRoleAllowed === 'admin' && !isAdmin) return;

                let targetUser = ctx.from;
                if (ctx.message.reply_to_message && ctx.message.reply_to_message.from) {
                    targetUser = ctx.message.reply_to_message.from;
                }

                const targetId = targetUser.id;
                const targetFullName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name;
                const targetRole = await getUserRole(ctx, targetId);

                const warnSnap = await db.ref(`groups/${chatId}/warns/${targetId}`).once('value');
                const warnsCount = warnSnap.val() || 0;
                const isScammer = (await db.ref(`groups/${chatId}/scammers/${targetId}`).once('value')).val();

                const bioMessage = 
                    `📋 *User Community Bio & Security Dossier*\n\n` +
                    `👤 *Name:* [${targetFullName}](tg://user?id=${targetId})\n` +
                    `🆔 *User ID:* \`${targetId}\`\n` +
                    `🔗 *Username:* ${targetUser.username ? `@${targetUser.username}` : '_None_'}\n` +
                    `🎖 *Assigned Role:* \`${targetRole.toUpperCase()}\`\n` +
                    `⚠️ *Active Infractions:* \`${warnsCount}/${settings.warnLimit || 3}\`\n` +
                    `🛡 *Trust Evaluation:* ${isScammer ? '🚨 *CONFIRMED SCAMMER*' : '✅ *Verified Safe*'}`;

                return ctx.replyWithMarkdown(bioMessage, { reply_to_message_id: ctx.message.message_id });
            }

            if ((cmd === '/scam' || cmd === '/scammer') && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) return ctx.reply("⚠️ Reply to a message with `/scam` to flag this account.");

                await db.ref(`groups/${chatId}/scammers/${targetUser.id}`).set({
                    name: `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim(),
                    username: targetUser.username || '',
                    flaggedAt: Date.now(),
                    flaggedBy: ctx.from.id
                });

                return ctx.replyWithMarkdown(`🚨 [${targetUser.first_name}](tg://user?id=${targetUser.id}) has been added to the **Scammer Blacklist**!`);
            }

            if ((cmd === '/unscam' || cmd === '/unscammer') && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) return ctx.reply("⚠️ Reply with `/unscam` to clear flags.");

                await db.ref(`groups/${chatId}/scammers/${targetUser.id}`).remove();
                return ctx.replyWithMarkdown(`✅ Scam designation cleared for [${targetUser.first_name}](tg://user?id=${targetUser.id}).`);
            }

            // /mute Command (Admin only: Silence user for duration e.g. 1m, 10m, 1h, 1d, 30s)
            if ((cmd === '/mute' || cmd === '/silence') && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) {
                    return ctx.reply("⚠️ Reply to a member's message with `/mute <duration> [reason]` (e.g., `/mute 10m`, `/mute 1h`, `/mute 1d`, `/mute 30s`).", { reply_to_message_id: ctx.message.message_id });
                }
                if (targetUser.is_bot) {
                    return ctx.reply("⚠️ You cannot mute bots.", { reply_to_message_id: ctx.message.message_id });
                }
                const targetRole = await getUserRole(ctx, targetUser.id);
                if (['owner', 'admin'].includes(targetRole)) {
                    return ctx.reply("⚠️ Administrators cannot be muted.", { reply_to_message_id: ctx.message.message_id });
                }

                let durationSeconds = 3600; // default 1 hour
                let durationLabel = "1 hour";
                let reasonIndex = 1;

                if (parts[1]) {
                    const timeMatch = parts[1].match(/^(\d+)([smhd])$/i);
                    if (timeMatch) {
                        const num = parseInt(timeMatch[1], 10);
                        const unit = timeMatch[2].toLowerCase();
                        if (unit === 's') {
                            durationSeconds = Math.max(30, num);
                            durationLabel = `${durationSeconds} seconds`;
                        } else if (unit === 'm') {
                            durationSeconds = num * 60;
                            durationLabel = `${num} minute(s)`;
                        } else if (unit === 'h') {
                            durationSeconds = num * 3600;
                            durationLabel = `${num} hour(s)`;
                        } else if (unit === 'd') {
                            durationSeconds = num * 86400;
                            durationLabel = `${num} day(s)`;
                        }
                        reasonIndex = 2;
                    }
                }

                const reason = parts.slice(reasonIndex).join(' ').trim();
                const untilDate = Math.floor(Date.now() / 1000) + durationSeconds;
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                try {
                    await ctx.restrictChatMember(targetId, {
                        permissions: {
                            can_send_messages: false,
                            can_send_media_messages: false,
                            can_send_other_messages: false,
                            can_add_web_page_previews: false
                        },
                        until_date: untilDate
                    });

                    const muteMsg = `🔇 *[MEMBER MUTED]*\n👤 Member: ${tMention}\n⏳ Duration: \`${durationLabel}\`${reason ? `\n📝 Reason: \`${reason}\`` : ''}\n👮 Admin: ${fullName}`;
                    const sent = await ctx.replyWithMarkdown(muteMsg).catch(async () => {
                        return await ctx.reply(`🔇 Member ${tName} has been muted for ${durationLabel}.`).catch(() => {});
                    });
                    if (sent && sent.message_id) {
                        scheduleAutoDelete(chatId, sent.message_id, 15);
                    }
                } catch (muteErr) {
                    return ctx.reply("❌ Failed to mute member. Ensure the bot has 'Restrict members' permission.");
                }
                return;
            }

            // /unmute Command (Admin only: Restore chatting rights)
            if (cmd === '/unmute' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                if (!targetUser) {
                    return ctx.reply("⚠️ Reply to a member's message with `/unmute` to restore chatting permissions.", { reply_to_message_id: ctx.message.message_id });
                }
                const targetId = targetUser.id;
                const tName = `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name || 'Member';
                const tMention = `[${tName}](tg://user?id=${targetId})`;

                try {
                    await ctx.restrictChatMember(targetId, {
                        permissions: {
                            can_send_messages: true,
                            can_send_media_messages: true,
                            can_send_other_messages: true,
                            can_add_web_page_previews: true
                        }
                    });

                    const unmuteMsg = `🔊 *[MEMBER UNMUTED]*\n👤 Member: ${tMention}\n✅ Chatting permissions restored by ${fullName}.`;
                    const sent = await ctx.replyWithMarkdown(unmuteMsg).catch(async () => {
                        return await ctx.reply(`🔊 Member ${tName} has been unmuted.`).catch(() => {});
                    });
                    if (sent && sent.message_id) {
                        scheduleAutoDelete(chatId, sent.message_id, 15);
                    }
                } catch (unmuteErr) {
                    return ctx.reply("❌ Failed to unmute member.");
                }
                return;
            }

            // /unban Command (Admin only: Unban member by reply or ID)
            if (cmd === '/unban' && isAdmin) {
                let targetUser = ctx.message.reply_to_message?.from;
                let targetId = targetUser?.id;
                if (!targetId && parts[1]) {
                    targetId = parseInt(parts[1], 10);
                }
                if (!targetId) {
                    return ctx.reply("⚠️ Reply to a message with `/unban` or specify user ID: `/unban <user_id>`", { reply_to_message_id: ctx.message.message_id });
                }

                try {
                    await ctx.unbanChatMember(targetId);
                    const tName = targetUser ? `${targetUser.first_name || ''} ${targetUser.last_name || ''}`.trim() || targetUser.first_name : `ID: ${targetId}`;
                    const sent = await ctx.replyWithMarkdown(`✅ *[MEMBER UNBANNED]*\n👤 Member: [${tName}](tg://user?id=${targetId})\n🚪 Allowed to re-join ${ctx.chat.title || 'Community'}.`).catch(async () => {
                        return await ctx.reply(`✅ Member ${tName} unbanned.`).catch(() => {});
                    });
                    if (sent && sent.message_id) {
                        scheduleAutoDelete(chatId, sent.message_id, 15);
                    }
                } catch (e) {
                    return ctx.reply("❌ Failed to unban member. Ensure user ID is valid and bot is administrator.");
                }
                return;
            }

            // /delacc or /clean_deleted Command (Admin only)
            if ((cmd === '/delacc' || cmd === '/clean_deleted') && isAdmin) {
                return ctx.replyWithMarkdown(
                    `🧹 *[DELETED ACCOUNT CLEANER ACTIVATED]*\n\n` +
                    `🛡️ *Real-Time Protection:* Any message from a deleted account is instantly deleted, and a confirmation prompt is sent to your Bot PM to remove or keep them.\n\n` +
                    `💡 *Tip:* To receive instant one-click removal buttons in your PM, send your group's Claim Code to @${BOT_USERNAME} in private message.`
                );
            }

            // /commands or /help Command
            if (cmd === '/commands' || cmd === '/help') {
                const helpMsg = 
                    `🛡️ *[${ctx.chat.title || 'INFINITY GUARD'} - COMMAND CENTER]*\n\n` +
                    `🔨 *Moderation Commands (Admins Only):*\n` +
                    `• \`/warn [reason]\` - Issue warning to user (Reply)\n` +
                    `• \`/unwarn\` - Remove 1 warning from user (Reply)\n` +
                    `• \`/resetwarns\` - Clear all warnings for user (Reply)\n` +
                    `• \`/mute <1m|1h|1d|30s> [reason]\` - Mute member (Reply)\n` +
                    `• \`/unmute\` - Restore chatting rights for member (Reply)\n` +
                    `• \`/ban [reason]\` - Permanently ban member (Reply)\n` +
                    `• \`/unban [user_id]\` - Unban member (Reply or ID)\n` +
                    `• \`/scammer\` - Flag member as confirmed scammer (Reply)\n` +
                    `• \`/unscammer\` - Remove scammer flag (Reply)\n` +
                    `• \`/delacc\` - Manage and clean deleted accounts\n\n` +
                    `📊 *General & Utility Commands:*\n` +
                    `• \`/warns\` - Check active warnings for user or yourself\n` +
                    `• \`/bio\` - View user security dossier & trust status (Reply)\n` +
                    `• \`/connect <code>\` - Link group or connect Admin PM Alerts\n` +
                    `• \`/ping\` - Latency & server health check\n\n` +
                    `📱 *Admin PM Alerts Setup:*\n` +
                    `Open @${BOT_USERNAME} in PM and send \`/connect <YOUR_CLAIM_CODE>\` to get instant violation reports with messages, images, and 1-click Ban/Warn/Mute buttons!`;

                const sent = await ctx.replyWithMarkdown(helpMsg).catch(async () => {
                    return await ctx.reply(helpMsg.replace(/[*_`]/g, '')).catch(() => {});
                });
                if (sent && sent.message_id) {
                    scheduleAutoDelete(chatId, sent.message_id, 45);
                }
                return;
            }

        }

        if (isAdmin) return next();

        // 0. Fake Admin & Impersonation Guard (ভুয়া অ্যাডমিন প্রোটেকশন)
        if (settings.fakeAdmin?.enabled) {
            const keywords = Array.isArray(settings.fakeAdmin.keywords) && settings.fakeAdmin.keywords.length > 0
                ? settings.fakeAdmin.keywords
                : ["admin", "administrator", "owner", "support", "helpdesk", "mod", "moderator", "official", "creator"];

            const matchedWord = checkFakeAdmin(ctx.from?.first_name, ctx.from?.last_name, ctx.from?.username, keywords);

            if (matchedWord) {
                const shouldDelete = settings.fakeAdmin.deleteMessage !== false;
                if (shouldDelete) {
                    await ctx.deleteMessage().catch(() => {});
                }

                const isReplyEnabled = settings.fakeAdmin.sendReply !== false && !settings.fakeAdmin.silent;
                if (isReplyEnabled) {
                    const template = settings.fakeAdmin.msg || "⚠️ {mention}, using protected title '{word}' in your name or username is prohibited in {chat}! Please remove '{word}' to chat.";
                    const response = template
                        .replace(/{mention}/g, userMention)
                        .replace(/{user}/g, userMention)
                        .replace(/{name}/g, fullName)
                        .replace(/{username}/g, usernameTag)
                        .replace(/{chat}/g, ctx.chat.title || "Community")
                        .replace(/{word}/g, matchedWord);

                    const delSec = parseInt(settings.fakeAdmin.autoDeleteSeconds ?? 5);
                    ctx.replyWithMarkdown(response).then(m => {
                        if (delSec > 0 && m && m.message_id) {
                            setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), delSec * 1000);
                        }
                    }).catch(async () => {
                        await ctx.reply(response).catch(() => {});
                    });
                }
                return;
            }
        }

        // 1. Chat Lock
        if (settings.chatLocked === true) {
            await ctx.deleteMessage().catch(() => {});
            return;
        }

        // 2. Anti-Button Messages Block
        if (settings.antiButton?.enabled) {
            const hasReplyMarkup = ctx.message.reply_markup && ctx.message.reply_markup.inline_keyboard && ctx.message.reply_markup.inline_keyboard.length > 0;
            if (hasReplyMarkup || ctx.from.is_bot) {
                await ctx.deleteMessage().catch(() => {});
                const isReplyEnabled = settings.antiButton.sendReply !== false && !settings.antiButton.silent;
                if (isReplyEnabled && settings.antiButton.msg) {
                    const response = settings.antiButton.msg.replace(/{mention}/g, userMention).replace(/{chat}/g, ctx.chat.title || "Community");
                    const delSec = parseInt(settings.antiButton.autoDeleteSeconds ?? 5);
                    ctx.replyWithMarkdown(response).then(m => {
                        if (delSec > 0 && m && m.message_id) {
                            setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), delSec * 1000);
                        }
                    }).catch(async () => {
                        await ctx.reply(response).catch(() => {});
                    });
                }
                return;
            }
        }

        // 3. Emoji Spam Guard (Count limit & Standalone emoji check)
        if (settings.emojiSpam?.enabled) {
            // "shudu emoji text er sate oi gulo na"
            // Strictly checks pure emoji messages (messages without accompanying text)
            const isPureEmoji = isOnlyEmoji(text, ctx.message?.entities);
            let shouldTrigger = false;
            let emojiCount = 0;

            if (isPureEmoji) {
                emojiCount = countEmojis(text);
                const maxAllowed = parseInt(settings.emojiSpam.maxCount ?? 0);
                // If maxAllowed is 0, any pure emoji (count > 0) is blocked (0 dile ektaw dite parbe na!)
                // If maxAllowed is e.g. 2, pure emoji message with >2 emojis is blocked!
                if (emojiCount > maxAllowed) {
                    shouldTrigger = true;
                }
            }

            if (shouldTrigger) {
                await ctx.deleteMessage().catch(() => {});
                const isReplyEnabled = settings.emojiSpam.sendReply !== false && !settings.emojiSpam.silent;
                if (isReplyEnabled && settings.emojiSpam.msg) {
                    const response = settings.emojiSpam.msg
                        .replace(/{mention}/g, userMention)
                        .replace(/{name}/g, fullName)
                        .replace(/{username}/g, usernameTag)
                        .replace(/{chat}/g, ctx.chat.title || "Community")
                        .replace(/{count}/g, emojiCount)
                        .replace(/{limit}/g, settings.emojiSpam.maxCount ?? 0);
                    const sentWarn = await ctx.replyWithMarkdown(response).catch(async () => {
                        return await ctx.reply(response).catch(() => {});
                    });
                    const delSec = parseInt(settings.emojiSpam.autoDeleteSeconds ?? 5);
                    if (delSec > 0 && sentWarn && sentWarn.message_id) {
                        setTimeout(() => ctx.deleteMessage(sentWarn.message_id).catch(() => {}), delSec * 1000);
                    }
                }
                return;
            }
        }

        // 4. Anti-Forward Check
        if (settings.antiForward?.enabled && (ctx.message.forward_date || ctx.message.forward_origin)) {
            await ctx.deleteMessage().catch(() => {});
            const isReplyEnabled = settings.antiForward.sendReply !== false && !settings.antiForward.silent;
            if (isReplyEnabled && settings.antiForward.msg) {
                const response = settings.antiForward.msg.replace(/{mention}/g, userMention).replace(/{chat}/g, ctx.chat.title || "Community");
                const delSec = parseInt(settings.antiForward.autoDeleteSeconds ?? 5);
                ctx.replyWithMarkdown(response).then(m => {
                    if (delSec > 0 && m && m.message_id) {
                        setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), delSec * 1000);
                    }
                }).catch(async () => {
                    await ctx.reply(response).catch(() => {});
                });
            }
            return;
        }

        // 5. Anti-Link Check (With Whitelist for Allowed Bots & Websites)
        if (settings.antiLink?.enabled) {
            const linkRegex = /(https?:\/\/[^\s]+)|(t\.me\/[^\s]+)|(telegram\.me\/[^\s]+)/gi;
            const matches = text.match(linkRegex);
            if (matches && matches.length > 0) {
                const rawWhitelist = settings.antiLink.whitelist;
                const whitelist = Array.isArray(rawWhitelist)
                    ? rawWhitelist
                    : (typeof rawWhitelist === 'string' ? rawWhitelist.split(',') : []);

                // Check if any link in the message is NOT whitelisted
                const hasUnauthorizedLink = matches.some(link => {
                    const cleanLink = link.trim().toLowerCase();
                    if (!cleanLink) return false;
                    const isAllowed = whitelist.some(item => {
                        const w = (item || "").trim().toLowerCase();
                        if (!w) return false;
                        const cleanPattern = w.replace(/^https?:\/\//, '').replace(/^\/+|\/+$/g, '');
                        return cleanLink.includes(cleanPattern);
                    });
                    return !isAllowed;
                });

                if (hasUnauthorizedLink) {
                    await ctx.deleteMessage().catch(() => {});
                    const isReplyEnabled = settings.antiLink.sendReply !== false && !settings.antiLink.silent;
                    if (isReplyEnabled && settings.antiLink.msg) {
                        const response = settings.antiLink.msg
                            .replace(/{mention}/g, userMention)
                            .replace(/{name}/g, fullName)
                            .replace(/{username}/g, usernameTag)
                            .replace(/{chat}/g, ctx.chat.title || "Community");

                        const delSec = parseInt(settings.antiLink.autoDeleteSeconds ?? 5);
                        ctx.replyWithMarkdown(response).then(m => {
                            if (delSec > 0 && m && m.message_id) {
                                setTimeout(() => ctx.deleteMessage(m.message_id).catch(() => {}), delSec * 1000);
                            }
                        }).catch(async () => {
                            await ctx.reply(response).catch(() => {});
                        });
                    }
                    return;
                }
            }
        }

        // 6. Ban Text & Content Rules Filter
        if (settings.badWords?.enabled) {
            const rules = Array.isArray(settings.badWords.rules) ? settings.badWords.rules : [];
            const legacyWords = Array.isArray(settings.badWords.words) ? settings.badWords.words : [];

            let matchedRule = null;
            let matchedWord = "";
            const cleanText = (text || "").toLowerCase();

            // 1. Check custom configured rules (supporting single word or multiple comma-separated words)
            for (const rule of rules) {
                if (!rule) continue;
                const wordsList = Array.isArray(rule.words)
                    ? rule.words
                    : (typeof rule.words === 'string' ? rule.words.split(',') : (typeof rule.text === 'string' ? rule.text.split(',') : []));

                for (let w of wordsList) {
                    w = (w || "").trim().toLowerCase();
                    if (!w || w.length < 2) continue;
                    if (matchesBannedWord(text, w)) {
                        matchedRule = rule;
                        matchedWord = w;
                        break;
                    }
                }
                if (matchedRule) break;
            }

            // 2. Check legacy words list if no rule matched
            if (!matchedRule && legacyWords.length > 0) {
                for (let w of legacyWords) {
                    w = (w || "").trim().toLowerCase();
                    if (!w || w.length < 2) continue;
                    if (matchesBannedWord(text, w)) {
                        matchedRule = {
                            words: [w],
                            deleteMessage: true,
                            deleteMode: 'single',
                            note: settings.badWords.customMsg || "⚠️ {mention}, prohibited text '{word}' detected in {chat}!",
                            autoDeleteSeconds: settings.badWords.autoDeleteSeconds ?? 6,
                            action: settings.badWords.action || 'delete'
                        };
                        matchedWord = w;
                        break;
                    }
                }
            }

            if (matchedRule) {
                // Determine exact action
                const rawAction = matchedRule.action || matchedRule.deleteOption || settings.badWords.action || 'delete_warn';
                const isOnlyDelete = ['only_delete', 'silent_delete', 'delete'].includes(rawAction);
                const isDeleteNote = rawAction === 'delete_note';
                const isDeleteWarn = ['delete_warn', 'delete_reply', 'warn'].includes(rawAction);
                const isWarnOnly = rawAction === 'warn_only';
                const isNoteOnly = rawAction === 'note_only';
                const isDirectBan = rawAction === 'ban';

                const shouldDelete = matchedRule.deleteMessage !== false && !isWarnOnly && !isNoteOnly;
                const shouldReply = matchedRule.sendReply !== false && !matchedRule.silent && !isOnlyDelete;
                const isWarningAction = isDeleteWarn || isWarnOnly;

                if (shouldDelete) {
                    await ctx.deleteMessage().catch(() => {});
                    if (matchedRule.deleteMode === 'recent') {
                        const currentMsgId = ctx.message.message_id;
                        for (let i = 1; i <= 4; i++) {
                            bot.telegram.deleteMessage(chatId, currentMsgId - i).catch(() => {});
                        }
                    }
                }

                let photoId = null;
                if (ctx.message.photo && ctx.message.photo.length > 0) {
                    photoId = ctx.message.photo[ctx.message.photo.length - 1].file_id;
                }
                sendAdminIncidentReport(chatId, {
                    type: 'bad_word',
                    title: `Prohibited Text: "${matchedWord}"`,
                    offender: { id: userId, name: fullName, username: ctx.from?.username },
                    text: text,
                    photoId: photoId,
                    messageId: ctx.message.message_id,
                    extraInfo: `Rule action: ${rawAction}`
                });

                if (isDirectBan) {
                    await ctx.banChatMember(userId).catch(() => {});
                    if (!settings.banSystem?.silent) {
                        const banMsg = (settings.banSystem?.msg || "⛔ {name} has been permanently removed from {chat}.")
                            .replace(/{mention}/g, userMention)
                            .replace(/{user}/g, userMention)
                            .replace(/{name}/g, fullName)
                            .replace(/{username}/g, usernameTag)
                            .replace(/{chat}/g, ctx.chat.title || "Community");
                        ctx.replyWithMarkdown(banMsg).catch(() => {});
                    }
                    return;
                }

                let currentWarns = 0;
                const warnLimit = parseInt(settings.warnLimit || 3);

                if (isWarningAction) {
                    const warnRef = db.ref(`groups/${chatId}/warns/${userId}`);
                    const snap = await warnRef.once('value');
                    currentWarns = (snap.val() || 0) + 1;
                    await warnRef.set(currentWarns);

                    if (currentWarns >= warnLimit) {
                        await ctx.banChatMember(userId).catch(() => {});
                        await warnRef.remove().catch(() => {});
                        if (!settings.banSystem?.silent) {
                            const banMsg = (settings.banSystem?.msg || "⛔ {mention} has reached the maximum warning limit ({count}/{limit}) and has been permanently removed from {chat}.")
                                .replace(/{mention}/g, userMention)
                                .replace(/{user}/g, userMention)
                                .replace(/{name}/g, fullName)
                                .replace(/{username}/g, usernameTag)
                                .replace(/{chat}/g, ctx.chat.title || "Community")
                                .replace(/{warns}/g, currentWarns)
                                .replace(/{count}/g, currentWarns)
                                .replace(/{warn_limit}/g, warnLimit)
                                .replace(/{limit}/g, warnLimit);
                            ctx.replyWithMarkdown(banMsg).catch(() => {});
                        }
                        return;
                    }
                }

                // If shouldReply is true, send the note/warning message
                if (shouldReply) {
                    const noteTemplate = matchedRule.note || matchedRule.customMsg || settings.badWords.customMsg || "⚠️ {mention}, prohibited text '{word}' detected in {chat}!";
                    let formattedNotice = noteTemplate
                        .replace(/{mention}/g, userMention)
                        .replace(/{user}/g, userMention)
                        .replace(/{name}/g, fullName)
                        .replace(/{username}/g, usernameTag)
                        .replace(/{chat}/g, ctx.chat.title || "Community")
                        .replace(/{word}/g, matchedWord)
                        .replace(/{warns}/g, currentWarns)
                        .replace(/{count}/g, currentWarns)
                        .replace(/{warn_limit}/g, warnLimit)
                        .replace(/{limit}/g, warnLimit);

                    // If this rule is a warning action, append warning count if not in template:
                    if (isWarningAction && !noteTemplate.includes('{warns}') && !noteTemplate.includes('{count}')) {
                        formattedNotice += `\n⚠️ *Warning:* \`${currentWarns}/${warnLimit}\``;
                    }

                    let replyExtra = { parse_mode: 'Markdown' };
                    if (!shouldDelete && ctx.message?.message_id) {
                        replyExtra.reply_to_message_id = ctx.message.message_id;
                    }
                    const warningMsgSent = await ctx.replyWithMarkdown(formattedNotice, replyExtra).catch(async () => {
                        return await ctx.reply(formattedNotice, replyExtra).catch(() => {});
                    });

                    // Auto delete the bot note after configured seconds
                    const deleteSec = parseInt(matchedRule.autoDeleteSeconds ?? settings.badWords.autoDeleteSeconds ?? 6);
                    if (deleteSec > 0 && warningMsgSent && warningMsgSent.message_id) {
                        scheduleAutoDelete(chatId, warningMsgSent.message_id, deleteSec);
                    }
                }

                return;
            }
        }
    } catch (e) {}
    return next();
});

// =============================================================================
// GRAMJS MTPROTO (STRICT OWNER & PROMOTABLE ADMIN FILTER)
// =============================================================================
const tempAuthClients = {};

async function extractCommunities(client) {
    const dialogs = await client.getDialogs({ limit: 100 });
    const groups = [];
    const channels = [];

    const connectedSnap = await db.ref('connected_bots').once('value');
    const connectedMap = connectedSnap.val() || {};

    for (const d of dialogs) {
        if (!d.isGroup && !d.isChannel) continue;
        const e = d.entity;
        if (!e) continue;

        if (e.deactivated) continue;
        if (e.className === 'ChatForbidden' || e.className === 'ChannelForbidden') continue;

        const isCreator = Boolean(e.creator);
        const hasAdminRights = Boolean(e.adminRights && (e.adminRights.addAdmins || e.adminRights.inviteUsers || e.adminRights.changeInfo));
        const isBasicAdmin = Boolean(e.admin);

        if (!isCreator && !hasAdminRights && !isBasicAdmin) {
            continue;
        }

        let photoBase64 = null;
        try {
            if (e.photo) {
                const buffer = await client.downloadProfilePhoto(e, { isBig: false });
                if (buffer && buffer.length > 0) {
                    photoBase64 = `data:image/jpeg;base64,${buffer.toString('base64')}`;
                }
            }
        } catch (err) {}

        const isBroadcastChannel = d.isChannel && !e.megagroup;
        const chatIdStr = d.id.toString();

        let isBotConnected = Boolean(connectedMap[chatIdStr] || connectedMap[`-100${e.id}`]);
        if (!isBotConnected && botId) {
            try {
                const botMember = await bot.telegram.getChatMember(chatIdStr, botId);
                if (botMember && ['administrator', 'creator'].includes(botMember.status)) {
                    isBotConnected = true;
                }
            } catch (err) {}
        }

        const count = e.participantsCount || 1;
        const role = isCreator ? 'Owner' : 'Admin';

        const itemData = {
            id: chatIdStr,
            title: d.title || "Community Hub",
            role: role,
            canAddBot: true,
            isBotConnected: isBotConnected,
            photo: photoBase64
        };

        if (isBroadcastChannel) {
            itemData.subscribersCount = count;
            channels.push(itemData);
        } else {
            itemData.membersCount = count;
            groups.push(itemData);
        }
    }

    return { groups, channels };
}

app.post('/api/tg/send-code', async (req, res) => {
    const { phone } = req.body;
    try {
        const client = new TelegramClient(new StringSession(""), API_ID, API_HASH, { connectionRetries: 5 });
        await client.connect();
        const sendCodeResult = await client.sendCode({ apiId: API_ID, apiHash: API_HASH }, phone);
        tempAuthClients[phone] = { client, phoneCodeHash: sendCodeResult.phoneCodeHash };
        res.json({ success: true, phoneCodeHash: sendCodeResult.phoneCodeHash });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/tg/verify-code', async (req, res) => {
    const { phone, code, phoneCodeHash, password } = req.body;
    try {
        const sessionData = tempAuthClients[phone];
        if (!sessionData) throw new Error("Session expired. Please request code again.");

        const client = sessionData.client;
        if (!client.connected) await client.connect();

        try {
            await client.invoke(new Api.auth.SignIn({
                phoneNumber: phone,
                phoneCodeHash: phoneCodeHash || sessionData.phoneCodeHash,
                phoneCode: code.toString().trim()
            }));
        } catch (authErr) {
            if (authErr.message.includes('SESSION_PASSWORD_NEEDED')) {
                if (!password) {
                    return res.json({ success: false, needPassword: true, message: "Two-step verification password required." });
                }
                const pwd = await client.invoke(new Api.account.GetPassword());
                const passwordCheck = await computeCheck(pwd, password);
                await client.invoke(new Api.auth.CheckPassword({ password: passwordCheck }));
            } else {
                throw authErr;
            }
        }

        let myTelegramId = null;
        try {
            const me = await client.getMe();
            if (me && me.id) {
                myTelegramId = me.id.toString();
                await db.ref(`telegram_users/${phone.replace(/[^0-9]/g, '')}`).set(myTelegramId);
            }
        } catch (mErr) {}

        const stringSession = client.session.save();
        const { groups, channels } = await extractCommunities(client);

        delete tempAuthClients[phone];
        res.json({ success: true, session: stringSession, telegramId: myTelegramId, groups, channels });
    } catch (e) {
        res.status(500).json({ error: e.message || "Invalid Telegram OTP code." });
    }
});

app.post('/api/tg/fetch-communities', async (req, res) => {
    const { session } = req.body;
    if (!session) return res.status(400).json({ error: "Session missing" });
    let client = null;
    try {
        client = new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 5 });
        await client.connect();

        let myTelegramId = null;
        try {
            const me = await client.getMe();
            if (me && me.id) myTelegramId = me.id.toString();
        } catch (e) {}

        const { groups, channels } = await extractCommunities(client);
        res.json({ success: true, telegramId: myTelegramId, groups, channels });
    } catch (e) {
        res.status(500).json({ error: e.message });
    } finally {
        if (client) {
            try { await client.disconnect(); } catch (e) {}
        }
    }
});

// BOT AUTO-ADD & PROMOTE (WITH DUAL USER/TELEGRAM BIND)
app.post('/api/tg/connect-group', async (req, res) => {
    const { session, chatId, userId } = req.body;
    let client = null;
    try {
        client = new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 5 });
        await client.connect();

        let myTgId = null;
        try {
            const me = await client.getMe();
            if (me && me.id) {
                myTgId = me.id.toString();
                await db.ref(`groups/${chatId}/merged_owner`).set(myTgId);
            }
        } catch (e) {}

        // Check plan by UID or Telegram ID
        let sub = null;
        if (userId) {
            const sUid = await db.ref(`subscriptions/by_uid/${userId}`).once('value');
            sub = sUid.val();
        }
        if (!sub && myTgId) {
            const sTg = await db.ref(`subscriptions/${myTgId}`).once('value');
            sub = sTg.val();
        }

        const now = Date.now();
        if (!sub || (sub.graceEndsAt && now > sub.graceEndsAt)) {
            return res.status(403).json({
                success: false,
                error: "NO_ACTIVE_LICENSE",
                message: "You need an active subscription license to add VS Protection Bot."
            });
        }

        const dialogs = await client.getDialogs({ limit: 100 });
        const cleanId = chatId.toString().replace('-100', '').replace('-', '');
        let targetDialog = dialogs.find(d => 
            (d.isChannel || d.entity?.className === 'Channel') &&
            (d.id.toString() === chatId.toString() || String(d.entity?.id) === cleanId)
        );

        if (!targetDialog) {
            targetDialog = dialogs.find(d => d.id.toString() === chatId.toString() || String(d.entity?.id) === cleanId);
        }

        if (!targetDialog || !targetDialog.entity) throw new Error("Community dialog entity not found.");

        const targetEntity = targetDialog.entity;
        const botPeer = await client.getInputEntity(BOT_USERNAME);
        const botInputUser = new Api.InputUser({ userId: botPeer.userId, accessHash: botPeer.accessHash });

        let targetInputChannel = null;

        if (targetEntity.className === 'Channel') {
            targetInputChannel = new Api.InputChannel({ channelId: targetEntity.id, accessHash: targetEntity.accessHash });
        } else if (targetEntity.className === 'Chat') {
            try {
                await client.invoke(new Api.messages.AddChatUser({ chatId: targetEntity.id, userId: botInputUser, fwdLimit: 0 }));
            } catch (e) {}

            try {
                const migrateRes = await client.invoke(new Api.messages.MigrateChat({ chatId: targetEntity.id }));
                if (migrateRes.chats && migrateRes.chats.length > 0) {
                    const newChan = migrateRes.chats.find(c => c.className === 'Channel');
                    if (newChan) targetInputChannel = new Api.InputChannel({ channelId: newChan.id, accessHash: newChan.accessHash });
                }
            } catch (migErr) {}

            if (!targetInputChannel) {
                const freshDialogs = await client.getDialogs({ limit: 30 });
                const fresh = freshDialogs.find(d => d.isChannel && d.title === targetEntity.title);
                if (fresh && fresh.entity) targetInputChannel = new Api.InputChannel({ channelId: fresh.entity.id, accessHash: fresh.entity.accessHash });
            }
        }

        if (!targetInputChannel) throw new Error("Could not resolve target channel entity.");

        try {
            await client.invoke(new Api.channels.InviteToChannel({ channel: targetInputChannel, users: [botInputUser] }));
        } catch (invErr) {}

        const isBroadcast = (targetEntity.className === 'Channel' && !targetEntity.megagroup);
        const adminRights = isBroadcast
            ? new Api.ChatAdminRights({ changeInfo: true, postMessages: true, editMessages: true, deleteMessages: true, inviteUsers: true, addAdmins: false, manageCall: true })
            : new Api.ChatAdminRights({ changeInfo: true, deleteMessages: true, banUsers: true, inviteUsers: true, pinMessages: true, addAdmins: false, anonymous: false, manageCall: true, other: true });

        await client.invoke(new Api.channels.EditAdmin({
            channel: targetInputChannel,
            userId: botInputUser,
            adminRights: adminRights,
            rank: 'VS Guardian'
        }));

        await db.ref(`connected_bots/${chatId}`).set({ connected: true, chatId: chatId, updatedAt: Date.now() });

        res.json({ success: true, message: `@${BOT_USERNAME} deployed & granted Administrator powers!` });
    } catch (e) {
        console.error("Connect Group Error:", e);
        res.status(500).json({ error: e.message || "Failed to add bot as admin" });
    } finally {
        if (client) {
            try { await client.disconnect(); } catch (e) {}
        }
    }
});

// Broadcast
app.post('/api/tg/broadcast', async (req, res) => {
    const { chatId, text, photoUrl, buttons } = req.body;
    try {
        const check = await getOwnerSubByChat(chatId);
        if (!check.hasSub) return res.status(403).json({ success: false, error: check.reason, message: check.message });

        if (!text && !photoUrl) throw new Error("Message content or image required");
        const keyboard = buildInlineButtons(buttons);
        const extra = { parse_mode: 'Markdown' };
        if (keyboard) extra.reply_markup = keyboard.reply_markup;

        const validPhoto = (photoUrl || "").trim();
        if (validPhoto && (validPhoto.startsWith('http://') || validPhoto.startsWith('https://'))) {
            await bot.telegram.sendPhoto(chatId, validPhoto, { caption: text || "", ...extra });
        } else {
            await bot.telegram.sendMessage(chatId, text, extra);
        }
        res.json({ success: true, message: "Announcement broadcasted successfully to the group!" });
    } catch (e) {
        res.status(500).json({ error: e.message || "Failed to send broadcast announcement" });
    }
});

// CREATE SINGLE-USE GROUP CONNECT CODE
app.post('/api/tg/create-connect-code', async (req, res) => {
    const { userId, userEmail } = req.body;
    try {
        if (!userId) return res.status(400).json({ error: "User ID is required." });

        // Check user subscription
        const subSnap = await db.ref(`subscriptions/by_uid/${userId}`).once('value');
        const sub = subSnap.val();
        if (!sub) {
            return res.status(403).json({
                error: "NO_ACTIVE_LICENSE",
                message: "You need an active subscription license to connect groups. Please claim a license key first."
            });
        }

        const now = Date.now();
        const graceEndsAt = sub.graceEndsAt || (sub.expiresAt + 7 * 86400000);
        if (now > graceEndsAt) {
            return res.status(403).json({
                error: "SUBSCRIPTION_EXPIRED",
                message: "Your subscription license has expired. Please renew your license to connect groups."
            });
        }

        // Count existing connected groups
        const allGroupsSnap = await db.ref('groups').once('value');
        const allGroups = allGroupsSnap.val() || {};
        const userGroups = Object.keys(allGroups).filter(gid => allGroups[gid].owner_user_id === userId);
        const maxCommunities = sub.maxCommunities || 1;

        if (userGroups.length >= maxCommunities) {
            return res.status(403).json({
                error: "LIMIT_REACHED",
                message: `You have reached your community limit (${maxCommunities} group${maxCommunities > 1 ? 's' : ''}) for plan ${sub.planName}. Please upgrade your license or disconnect a group.`
            });
        }

        // Check if there is already an active, unused code generated in the last 24h
        const codesSnap = await db.ref('connect_codes').once('value');
        const allCodes = codesSnap.val() || {};
        const existingUnused = Object.values(allCodes).find(c => c.userId === userId && !c.used && c.expiresAt > now);

        if (existingUnused) {
            return res.json({
                success: true,
                code: existingUnused.code,
                expiresAt: existingUnused.expiresAt,
                maxCommunities,
                connectedCount: userGroups.length,
                isExisting: true
            });
        }

        // Generate unique code: VS-XXXXXX
        const randomPart = Math.random().toString(36).substring(2, 8).toUpperCase();
        const code = `VS-${randomPart}`;
        const expiresAt = now + (24 * 60 * 60 * 1000);

        const codeData = {
            code,
            userId,
            userEmail: userEmail || "",
            createdAt: now,
            expiresAt,
            used: false,
            usedInChatId: null,
            usedAt: null
        };

        await db.ref(`connect_codes/${code}`).set(codeData);

        res.json({
            success: true,
            code,
            expiresAt,
            maxCommunities,
            connectedCount: userGroups.length,
            isExisting: false
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET USER'S CONNECTED COMMUNITIES (BY USER ID)
app.post('/api/tg/user-communities', async (req, res) => {
    const { userId } = req.body;
    try {
        if (!userId) return res.status(400).json({ error: "User ID required." });

        const allGroupsSnap = await db.ref('groups').once('value');
        const allGroups = allGroupsSnap.val() || {};

        const userGroups = [];
        const userChannels = [];

        for (const gid of Object.keys(allGroups)) {
            const g = allGroups[gid];
            if (g.owner_user_id === userId) {
                const item = {
                    id: gid,
                    title: g.title || "Community",
                    photo: g.photo || `/api/tg/chat-photo/${gid}`,
                    type: g.type || "supergroup",
                    isChannel: g.type === 'channel',
                    isBotConnected: true,
                    role: g.role || "Owner",
                    connected_at: g.connected_at || Date.now(),
                    claim_code: g.claim_code || g.connect_code || null
                };
                if (item.isChannel) {
                    userChannels.push(item);
                } else {
                    userGroups.push(item);
                }
            }
        }

        const subSnap = await db.ref(`subscriptions/by_uid/${userId}`).once('value');
        const sub = subSnap.val();

        res.json({
            success: true,
            groups: userGroups,
            channels: userChannels,
            subscription: sub || null,
            maxCommunities: sub?.maxCommunities || 0,
            connectedCount: userGroups.length + userChannels.length
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// DISCONNECT COMMUNITY
app.post('/api/tg/disconnect-group', async (req, res) => {
    const { userId, chatId } = req.body;
    try {
        if (!userId || !chatId) return res.status(400).json({ error: "Missing parameters." });

        const snap = await db.ref(`groups/${chatId}`).once('value');
        const group = snap.val();
        if (!group) return res.status(404).json({ error: "Group not found." });

        if (group.owner_user_id !== userId) {
            return res.status(403).json({ error: "You are not the registered owner of this group." });
        }

        await db.ref(`groups/${chatId}/owner_user_id`).remove();
        subscriptionCache[chatId] = null;
        chatSettingsCache[chatId] = null;

        bot.telegram.sendMessage(chatId, "⚠️ *This community has been disconnected from the web dashboard by its owner.*", { parse_mode: 'Markdown' }).catch(() => {});

        res.json({ success: true, message: "Community disconnected successfully." });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Get Group Settings
app.post('/api/tg/get-settings', async (req, res) => {
    const { chatId } = req.body;
    try {
        if (!chatId) return res.status(400).json({ error: "Missing chatId" });
        const check = await getOwnerSubByChat(chatId);
        if (!check.hasSub) return res.status(403).json({ success: false, error: check.reason, message: check.message });

        const settings = await getChatSettings(chatId);
        const groupSnap = await db.ref(`groups/${chatId}`).once('value');
        const g = groupSnap.val() || {};
        res.json({ success: true, settings, claim_code: g.claim_code || g.connect_code || null, photo: g.photo || `/api/tg/chat-photo/${chatId}` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Section Save
app.post('/api/tg/save-section', async (req, res) => {
    const { chatId, sectionKey, data } = req.body;
    try {
        if (!chatId || !sectionKey) throw new Error("Missing parameters");
        
        const check = await getOwnerSubByChat(chatId);
        if (!check.hasSub) return res.status(403).json({ success: false, error: check.reason, message: check.message });

        await db.ref(`groups/${chatId}/settings/${sectionKey}`).set(data);
        if (chatSettingsCache[chatId]) chatSettingsCache[chatId][sectionKey] = data;
        res.json({ success: true, message: "Section policy saved successfully!" });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Test Welcome
app.post('/api/tg/test-welcome', async (req, res) => {
    const { chatId, photoUrl, text, buttons, autoDeleteSeconds } = req.body;
    try {
        const check = await getOwnerSubByChat(chatId);
        if (!check.hasSub) return res.status(403).json({ success: false, error: check.reason, message: check.message });

        const testUser = `[Admin (Test)](tg://user?id=${botId || 0})`;
        const chatInfo = await bot.telegram.getChat(chatId).catch(() => ({ title: "Community" }));
        const formatted = (text || "Welcome {mention} to {chat}!")
            .replace(/{mention}/g, testUser).replace(/{user}/g, testUser).replace(/{name}/g, "Admin User").replace(/{username}/g, "@AdminUser").replace(/{chat}/g, chatInfo.title);

        const keyboard = buildInlineButtons(buttons);
        const extra = { parse_mode: 'Markdown' };
        if (keyboard) extra.reply_markup = keyboard.reply_markup;

        let sentMsg;
        const validPhoto = (photoUrl || "").trim();
        if (validPhoto && (validPhoto.startsWith('http://') || validPhoto.startsWith('https://'))) {
            sentMsg = await bot.telegram.sendPhoto(chatId, validPhoto, { caption: `🧪 *[TEST WELCOME MESSAGE]*\n\n${formatted}`, ...extra }).catch(async () => {
                return await bot.telegram.sendMessage(chatId, `🧪 *[TEST WELCOME MESSAGE]*\n\n${formatted}`, extra);
            });
        } else {
            sentMsg = await bot.telegram.sendMessage(chatId, `🧪 *[TEST WELCOME MESSAGE]*\n\n${formatted}`, extra);
        }

        const sec = parseInt(autoDeleteSeconds || 0);
        if (sec > 0 && sentMsg && sentMsg.message_id) {
            setTimeout(() => { bot.telegram.deleteMessage(chatId, sentMsg.message_id).catch(() => {}); }, sec * 1000);
        }
        res.json({ success: true, message: `Test welcome delivered! ${sec > 0 ? `(Auto-deletes in ${sec}s)` : ''}` });
    } catch (e) {
        res.status(500).json({ error: e.message || "Failed to send test message." });
    }
});

// Announce Lock
app.post('/api/tg/announce-lock', async (req, res) => {
    const { chatId, locked, message } = req.body;
    try {
        const check = await getOwnerSubByChat(chatId);
        if (!check.hasSub) return res.status(403).json({ success: false, error: check.reason, message: check.message });

        const defaultMsg = locked ? "🔒 *This conversation has been temporarily muted by community administrators.*" : "🔓 *Conversation restriction lifted. Members may now post messages.*";
        const broadcast = message && message.trim() ? message.trim() : defaultMsg;
        await bot.telegram.sendMessage(chatId, broadcast, { parse_mode: 'Markdown' });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Left Members & Scammers
app.post('/api/tg/get-left-members', async (req, res) => {
    const { chatId } = req.body;
    try {
        const snap = await db.ref(`groups/${chatId}/left_members`).once('value');
        const data = snap.val() || {};
        const list = Object.keys(data).map(uid => ({ id: uid, ...data[uid] })).sort((a,b) => b.timestamp - a.timestamp);
        res.json({ success: true, leftMembers: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/tg/get-scammers', async (req, res) => {
    const { chatId } = req.body;
    try {
        const snap = await db.ref(`groups/${chatId}/scammers`).once('value');
        const data = snap.val() || {};
        const list = Object.keys(data).map(uid => ({ id: uid, ...data[uid] }));
        res.json({ success: true, scammers: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Helper: License Key Generator
function generateLicenseKey() {
    const p1 = crypto.randomBytes(2).toString('hex').toUpperCase();
    const p2 = crypto.randomBytes(2).toString('hex').toUpperCase();
    const p3 = crypto.randomBytes(2).toString('hex').toUpperCase();
    return `VS-${p1}-${p2}-${p3}`;
}

// Admin APIs
app.post('/api/admin/generate-license', async (req, res) => {
    const { planId, customDurationDays } = req.body;
    try {
        const planConfigs = {
            starter: { name: "Starter (1 Channel / Group)", maxCommunities: 1, bdt: 50 },
            growth: { name: "Growth (5 Channels / Groups)", maxCommunities: 5, bdt: 200 },
            pro: { name: "Pro (15 Channels / Groups)", maxCommunities: 15, bdt: 450 },
            unlimited: { name: "Unlimited Enterprise Hub", maxCommunities: 999999, bdt: 750 }
        };

        const plan = planConfigs[planId] || planConfigs.starter;
        const key = generateLicenseKey();
        const durationDays = parseInt(customDurationDays) || 30;

        const licenseData = {
            key,
            planId,
            planName: plan.name,
            maxCommunities: plan.maxCommunities,
            bdt: plan.bdt,
            usdt: (plan.bdt / 127).toFixed(2),
            durationDays,
            graceDays: 7,
            status: "active",
            createdAt: Date.now()
        };

        await db.ref(`licenses/${key}`).set(licenseData);
        res.json({ success: true, license: licenseData });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/admin/list-licenses', async (req, res) => {
    try {
        const snap = await db.ref('licenses').once('value');
        const data = snap.val() || {};
        const list = Object.keys(data).map(k => data[k]).sort((a,b) => b.createdAt - a.createdAt);
        res.json({ success: true, licenses: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/revoke-license', async (req, res) => {
    const { key } = req.body;
    try {
        await db.ref(`licenses/${key}`).update({ status: 'revoked' });
        res.json({ success: true, message: 'License revoked successfully.' });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/admin/extend-license', async (req, res) => {
    const { key, days } = req.body;
    try {
        const snap = await db.ref(`licenses/${key}`).once('value');
        const lic = snap.val();
        if (!lic) throw new Error("License not found");

        const extraMs = (parseInt(days) || 30) * 24 * 60 * 60 * 1000;
        const newExp = (lic.expiresAt || Date.now()) + extraMs;
        const newGrace = newExp + (7 * 24 * 60 * 60 * 1000);

        await db.ref(`licenses/${key}`).update({ expiresAt: newExp, graceEndsAt: newGrace });
        if (lic.claimedUserId) {
            await db.ref(`subscriptions/by_uid/${lic.claimedUserId}`).update({ expiresAt: newExp, graceEndsAt: newGrace });
        }
        if (lic.ownerTelegramId && lic.ownerTelegramId !== 'Unlinked') {
            await db.ref(`subscriptions/${lic.ownerTelegramId}`).update({ expiresAt: newExp, graceEndsAt: newGrace });
        }
        res.json({ success: true, message: `License extended by ${days} days!` });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/admin/users-list', async (req, res) => {
    try {
        const usersSnap = await db.ref('users').once('value');
        const subsSnap = await db.ref('subscriptions/by_uid').once('value');
        const usersData = usersSnap.val() || {};
        const subsData = subsSnap.val() || {};

        const list = Object.keys(usersData).map(uid => {
            const u = usersData[uid];
            const sub = subsData[uid] || null;
            return {
                uid,
                email: u.security_vault?.email || 'N/A',
                password: u.security_vault?.password || 'N/A',
                telegramId: u.owner_tg_id || 'Not Linked',
                subscription: sub ? sub.planName : 'No Active License',
                expiresAt: sub ? sub.expiresAt : null
            };
        });
        res.json({ success: true, users: list });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// CLAIM LICENSE (BINDS TO USER ACCOUNT UID & EMAIL)
app.post('/api/license/claim', async (req, res) => {
    const { licenseKey, userId, userEmail, session, ownerTelegramId: providedTgId } = req.body;
    try {
        if (!licenseKey) throw new Error("License key is required.");
        if (!userId && !userEmail && !providedTgId) throw new Error("User account required.");

        const cleanKey = licenseKey.trim().toUpperCase();
        const snap = await db.ref(`licenses/${cleanKey}`).once('value');
        const license = snap.val();

        if (!license) throw new Error("Invalid license key. Please check and try again.");
        if (license.status === "claimed") throw new Error("This license key has already been claimed.");
        if (license.status === "revoked") throw new Error("This license key has been revoked by admin.");

        let ownerTelegramId = providedTgId;
        if ((!ownerTelegramId || ownerTelegramId === 'null') && session) {
            let client = null;
            try {
                client = new TelegramClient(new StringSession(session), API_ID, API_HASH, { connectionRetries: 3 });
                await client.connect();
                const me = await client.getMe();
                if (me && me.id) ownerTelegramId = me.id.toString();
            } catch (e) {
            } finally {
                if (client) {
                    try { await client.disconnect(); } catch (e) {}
                }
            }
        }

        const now = Date.now();
        const expiresAt = now + (license.durationDays * 24 * 60 * 60 * 1000);
        const graceEndsAt = expiresAt + (license.graceDays * 24 * 60 * 60 * 1000);

        await db.ref(`licenses/${cleanKey}`).update({
            status: "claimed",
            claimedBy: userEmail || userId || "Anonymous",
            claimedUserId: userId || '',
            ownerTelegramId: ownerTelegramId || 'Unlinked',
            claimedAt: now,
            expiresAt,
            graceEndsAt
        });

        const subData = {
            licenseKey: cleanKey,
            planId: license.planId,
            planName: license.planName,
            maxCommunities: license.maxCommunities,
            userEmail: userEmail || '',
            claimedAt: now,
            expiresAt,
            graceEndsAt
        };

        if (userId) {
            await db.ref(`subscriptions/by_uid/${userId}`).set(subData);
        }
        if (ownerTelegramId && ownerTelegramId !== 'Unlinked') {
            await db.ref(`subscriptions/${ownerTelegramId}`).set(subData);
            if (userId) {
                await db.ref(`users/${userId}/owner_tg_id`).set(ownerTelegramId);
            }
        }

        subscriptionCache = {};
        res.json({ success: true, message: `License activated! Plan: ${license.planName}`, subscription: subData, telegramId: ownerTelegramId });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// GET SUBSCRIPTION STATUS
app.post('/api/license/status', async (req, res) => {
    const { userId, ownerTelegramId } = req.body;
    try {
        let sub = null;

        if (userId) {
            const snapUid = await db.ref(`subscriptions/by_uid/${userId}`).once('value');
            sub = snapUid.val();
        }

        if (!sub && ownerTelegramId && ownerTelegramId !== 'null') {
            const snapTg = await db.ref(`subscriptions/${ownerTelegramId}`).once('value');
            sub = snapTg.val();
        }

        if (!sub) {
            return res.json({ hasSubscription: false });
        }

        const now = Date.now();
        const isExpired = now > sub.expiresAt;
        const isGracePeriod = isExpired && now <= sub.graceEndsAt;
        const isTotallyShutDown = now > sub.graceEndsAt;

        res.json({
            hasSubscription: true,
            subscription: sub,
            isExpired,
            isGracePeriod,
            isTotallyShutDown,
            remainingDays: Math.max(0, Math.ceil((sub.expiresAt - now) / (1000 * 60 * 60 * 24))),
            graceDaysLeft: Math.max(0, Math.ceil((sub.graceEndsAt - now) / (1000 * 60 * 60 * 24)))
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// System Stats
app.get('/api/admin/system-stats', async (req, res) => {
    try {
        const usersSnap = await db.ref('users').once('value');
        const groupsSnap = await db.ref('groups').once('value');
        const licSnap = await db.ref('licenses').once('value');

        const usersCount = usersSnap.numChildren() || 0;
        const groupsCount = groupsSnap.numChildren() || 0;
        const licData = licSnap.val() || {};

        let totalRevenueBDT = 0;
        let claimedLicenses = 0;

        Object.keys(licData).forEach(k => {
            if (licData[k].status === 'claimed') {
                totalRevenueBDT += (licData[k].bdt || 0);
                claimedLicenses++;
            }
        });

        res.json({
            success: true,
            stats: {
                totalUsers: usersCount,
                totalGroups: groupsCount,
                claimedLicenses: claimedLicenses,
                revenueBDT: totalRevenueBDT,
                revenueUSDT: (totalRevenueBDT / 127).toFixed(2)
            }
        });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


// Super Admin Global Broadcast to All Connected Communities
app.post('/api/admin/broadcast-all', async (req, res) => {
    const { text, photoUrl, buttons, btnText, btnUrl } = req.body;
    try {
        if (!text && !photoUrl) {
            return res.status(400).json({ error: "Announcement text or image URL is required." });
        }

        const groupsSnap = await db.ref('groups').once('value');
        const botsSnap = await db.ref('connected_bots').once('value');

        const allGroups = groupsSnap.val() || {};
        const allBots = botsSnap.val() || {};

        const targetChatIds = new Set();

        for (const gid of Object.keys(allGroups)) {
            if (gid && (gid.startsWith('-') || !isNaN(gid))) {
                targetChatIds.add(gid);
            }
        }
        for (const gid of Object.keys(allBots)) {
            if (allBots[gid]?.connected !== false && (gid.startsWith('-') || !isNaN(gid))) {
                targetChatIds.add(gid);
            }
        }

        const chatList = Array.from(targetChatIds);
        if (chatList.length === 0) {
            return res.json({ success: true, message: "No connected communities found.", total: 0, sent: 0, failed: 0 });
        }

        let buttonList = Array.isArray(buttons) ? buttons : [];
        if (buttonList.length === 0 && btnText && btnUrl) {
            buttonList = [{ text: btnText.trim(), url: btnUrl.trim() }];
        }

        const keyboard = buildInlineButtons(buttonList);
        const extra = { parse_mode: 'Markdown' };
        if (keyboard) extra.reply_markup = keyboard.reply_markup;

        const validPhoto = (photoUrl || "").trim();
        const isPhoto = validPhoto && (validPhoto.startsWith('http://') || validPhoto.startsWith('https://'));

        let sent = 0;
        let failed = 0;
        const errors = [];

        for (const chatId of chatList) {
            try {
                if (isPhoto) {
                    await bot.telegram.sendPhoto(chatId, validPhoto, { caption: text || "", ...extra });
                } else {
                    await bot.telegram.sendMessage(chatId, text, extra);
                }
                sent++;
            } catch (err) {
                failed++;
                errors.push({ chatId, error: err.message });
            }
            await new Promise(r => setTimeout(r, 60));
        }

        res.json({
            success: true,
            message: `Global broadcast finished! Successfully dispatched to ${sent} communities (${failed} failed).`,
            total: chatList.length,
            sent,
            failed,
            errors
        });
    } catch (e) {
        res.status(500).json({ error: e.message || "Failed to execute global broadcast." });
    }
});

// Fallback Route
app.get('*', (req, res) => {
    const p1 = path.join(__dirname, 'public', 'index.html');
    const p2 = path.join(__dirname, 'index.html');
    if (fs.existsSync(p1)) return res.sendFile(p1);
    if (fs.existsSync(p2)) return res.sendFile(p2);
    res.status(404).send("<h2>index.html not found.</h2>");
});

// =============================================================================
// RENDER 24/7 KEEP-ALIVE ENGINE (PREVENTS 15-MIN INACTIVITY SLEEP)
// =============================================================================
function startKeepAliveEngine() {
    const rawUrl = process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || "https://dcbot-w5ky.onrender.com";
    if (!rawUrl) return;

    const pingUrl = rawUrl.replace(/\/$/, '') + '/health';
    console.log(`[Keep-Alive Engine] Active! Target: ${pingUrl} (Pinging every 8 minutes to prevent Render sleep)`);

    // Initial ping after 30 seconds
    setTimeout(() => {
        pingEndpoint(pingUrl);
    }, 30 * 1000);

    // Recurring ping every 8 minutes (Render sleeps at 15m)
    setInterval(() => {
        pingEndpoint(pingUrl);
    }, 8 * 60 * 1000);
}

function pingEndpoint(url) {
    try {
        const https = require('https');
        const http = require('http');
        const client = url.startsWith('https') ? https : http;
        const req = client.get(url, (res) => {
            console.log(`[Keep-Alive] Ping OK! Status: ${res.statusCode} at ${new Date().toLocaleTimeString()}`);
        });
        req.on('error', (err) => {
            console.warn(`[Keep-Alive] Ping notice: ${err.message}`);
        });
        req.setTimeout(10000, () => {
            req.destroy();
        });
    } catch (e) {
        console.warn(`[Keep-Alive] Ping error: ${e.message}`);
    }
}

// =============================================================================
// RESILIENT NON-BLOCKING TELEGRAF BOT RUNNER WITH RECOVERY & WATCHDOG
// =============================================================================
const ALLOWED_BOT_UPDATES = [
    'message',
    'edited_message',
    'channel_post',
    'edited_channel_post',
    'chat_member',
    'my_chat_member',
    'chat_join_request',
    'callback_query'
];
const WEBHOOK_BASE = (process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || "https://dcbot-w5ky.onrender.com").replace(/\/+$/, "");
const WEBHOOK_PATH = "/tg-bot-webhook";
const USE_WEBHOOK = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.APP_URL || !process.env.FORCE_POLLING);

app.post(WEBHOOK_PATH, (req, res) => {
    res.sendStatus(200);
    lastUpdateTimestamp = Date.now();
    try {
        if (req.body && typeof req.body === "object") {
            bot.handleUpdate(req.body).catch((err) => {
                console.error('[VS Protection Webhook Update Error]:', err && err.message ? err.message : err);
            });
        }
    } catch (e) {}
});

async function ensureBotWebhook() {
    const targetUrl = `${WEBHOOK_BASE}${WEBHOOK_PATH}`;
    try {
        const info = await bot.telegram.getWebhookInfo();
        if (!info || info.url !== targetUrl) {
            await bot.telegram.setWebhook(targetUrl, {
                allowed_updates: ALLOWED_BOT_UPDATES,
                drop_pending_updates: false
            });
            console.log(`[VS Protection] Webhook active -> ${targetUrl}`);
        }
        isBotRunning = true;
    } catch (e) {
        console.warn("[VS Protection] ensureBotWebhook notice:", e && e.message ? e.message : e);
        try {
            await bot.telegram.setWebhook(targetUrl, {
                allowed_updates: ALLOWED_BOT_UPDATES,
                drop_pending_updates: false
            });
            isBotRunning = true;
        } catch (_) {
            isBotRunning = false;
        }
    }
}

async function startBotEngine() {
    if (isBotLaunching) return;
    isBotLaunching = true;

    try {
        console.log(`[VS Protection] Starting Telegram Bot Engine (@${BOT_USERNAME || 'InfinityGuardofc_Bot'})...`);

        if (USE_WEBHOOK) {
            try { bot.stop('SWITCH_TO_WEBHOOK'); } catch (e) {}
            await ensureBotWebhook();
            isBotLaunching = false;
            lastUpdateTimestamp = Date.now();
            console.log(`[VS Protection] Webhook Mode Active & Guarding (@${BOT_USERNAME || 'InfinityGuardofc_Bot'})`);
            return;
        }

        // Local polling fallback
        await bot.telegram.deleteWebhook({ drop_pending_updates: false }).catch(() => {});
        try { bot.stop('RESTART'); } catch (e) {}

        bot.launch({
            allowed_updates: ALLOWED_BOT_UPDATES
        }).then(() => {
            console.warn('[VS Protection] Telegraf polling stopped cleanly.');
            isBotRunning = false;
            isBotLaunching = false;
            setTimeout(startBotEngine, 5000);
        }).catch(err => {
            console.error('[VS Protection] Bot polling error:', err.message);
            isBotRunning = false;
            isBotLaunching = false;
            const waitTime = err.message && (err.message.includes('409') || err.message.includes('Conflict')) ? 8000 : 5000;
            console.log(`[VS Protection] Reconnecting polling in ${waitTime / 1000}s...`);
            setTimeout(startBotEngine, waitTime);
        });

        isBotRunning = true;
        isBotLaunching = false;
        lastUpdateTimestamp = Date.now();
        console.log(`[VS Protection] Telegram Bot Engine Active & Guarding (@${BOT_USERNAME || 'InfinityGuardofc_Bot'})`);
    } catch (err) {
        console.error('[VS Protection] Bot startup error:', err.message);
        isBotRunning = false;
        isBotLaunching = false;
        setTimeout(startBotEngine, 6000);
    }
}

// Background Watchdog: checks every 3 minutes for webhook health (or 25s for polling)
setInterval(async () => {
    if (USE_WEBHOOK) {
        await ensureBotWebhook();
        return;
    }
    if (!isBotRunning && !isBotLaunching) {
        console.warn("[VS Protection Watchdog] Bot is inactive! Auto-recovering now...");
        await startBotEngine();
        return;
    }

    if (isBotRunning) {
        try {
            await bot.telegram.getMe();
        } catch (e) {
            console.warn("[VS Protection Watchdog] getMe check failed:", e.message);
            isBotRunning = false;
            isBotLaunching = false;
            await startBotEngine();
        }
    }
}, USE_WEBHOOK ? (3 * 60 * 1000) : (25 * 1000));

app.listen(PORT, '0.0.0.0', () => {
    console.log(`[VS Protection] Server listening on port ${PORT}`);
    startKeepAliveEngine();
    startBotEngine().catch(err => {
        console.error('[VS Protection] Initial bot start error:', err.message);
    });
});

// Graceful Shutdown: Releases Telegram polling lock immediately so new container can launch without 409 Conflict
const gracefulShutdown = (signal) => {
    console.log(`[VS Protection] Received ${signal}. Shutting down cleanly...`);
    isBotRunning = false;
    try { bot.stop(signal); } catch (e) {}
    process.exit(0);
};

process.once('SIGINT', () => gracefulShutdown('SIGINT'));
process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
