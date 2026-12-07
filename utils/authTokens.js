const jwt = require('jsonwebtoken');
const { getDatabase } = require('../database/init-mariadb');

// One place that issues sign-in tokens, so every login path (password, Google,
// email verification, registration, refresh) gets the same lifetime and claims.
//
// Lifetime: 30 days (JWT_TTL to override). The client trades a token older than a
// day for a fresh one (POST /api/auth/refresh), so anyone who opens the app at
// least once a month stays signed in; an untouched session lapses after 30 days.
//
// Revocation: tokens carry the account's token_version (`tv`). Bumping it (password
// change/reset) ends every older session. Tokens issued before this existed have no
// `tv` and are treated as version 0 until they expire on their own.
const TOKEN_TTL = process.env.JWT_TTL || '30d';

function signUserToken(user) {
    return jwt.sign(
        {
            userId: user.id,
            username: user.username,
            email: user.email,
            userRole: user.user_role || 'basic',
            subscriptionStatus: user.subscription_status || 'basic',
            tv: Number(user.token_version) || 0,
        },
        process.env.JWT_SECRET,
        { expiresIn: TOKEN_TTL }
    );
}

// token_version per user, cached briefly so the check costs ~nothing per request.
// pm2 runs several processes, each with its own cache: a revocation takes effect
// everywhere within CACHE_MS.
const CACHE_MS = 60 * 1000;
const cache = new Map(); // userId -> { tv, at } (tv null = no such user)

async function currentTokenVersion(userId) {
    const hit = cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.tv;
    const [rows] = await getDatabase().execute('SELECT token_version FROM users WHERE id = ?', [userId]);
    const tv = rows.length ? Number(rows[0].token_version) || 0 : null;
    cache.set(userId, { tv, at: Date.now() });
    return tv;
}

// Is this (already signature-verified) token still allowed? False if the account
// is gone or its sessions were ended since the token was issued.
async function isTokenCurrent(payload) {
    if (!payload || payload.userId == null) return false;
    const tv = await currentTokenVersion(payload.userId);
    if (tv === null) return false;
    return (Number(payload.tv) || 0) === tv;
}

// End every existing session for a user (returns the new version).
async function endAllSessions(pool, userId) {
    await pool.execute('UPDATE users SET token_version = token_version + 1 WHERE id = ?', [userId]);
    cache.delete(userId);
    const [rows] = await pool.execute('SELECT token_version FROM users WHERE id = ?', [userId]);
    return Number(rows[0]?.token_version) || 0;
}

module.exports = { signUserToken, isTokenCurrent, endAllSessions, TOKEN_TTL };
