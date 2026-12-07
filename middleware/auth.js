const jwt = require('jsonwebtoken');
const { getDatabase } = require('../database/init-mariadb');
const { isTokenCurrent } = require('../utils/authTokens');

function authenticateToken(req, res, next) {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1]; // Bearer TOKEN

    if (!token) {
        return res.status(401).json({ error: 'Access token required' });
    }

    jwt.verify(token, process.env.JWT_SECRET, async (err, user) => {
        // Expired → 401 so the client drops the token and shows sign-in.
        if (err && err.name === 'TokenExpiredError') {
            return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
        }
        if (err) {
            return res.status(403).json({ error: 'Invalid or expired token' });
        }
        try {
            // Sessions ended by a password change/reset (token_version bumped).
            if (!(await isTokenCurrent(user))) {
                return res.status(401).json({ error: 'Your session has ended. Please sign in again.' });
            }
        } catch (e) {
            console.error('Token check failed:', e.message);
            return res.status(500).json({ error: 'Could not verify your session' });
        }
        req.user = user;
        next();
    });
}

function requireRole(roles) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const userRole = req.user.userRole || 'basic';
        
        if (!roles.includes(userRole)) {
            return res.status(403).json({ 
                error: 'Insufficient permissions', 
                required: roles, 
                current: userRole 
            });
        }

        next();
    };
}

function requireSubscription(levels = ['subscribed', 'admin']) {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const userSubscription = req.user.subscriptionStatus || 'basic';
        
        if (!levels.includes(userSubscription)) {
            return res.status(403).json({ 
                error: 'Subscription required', 
                message: 'This feature requires a subscription',
                required: levels,
                current: userSubscription
            });
        }

        next();
    };
}

// Admin gate. The JWT's role can be stale — a user promoted (or demoted) after
// their token was minted still carries the old role until it expires — so verify
// against the current role in the database, which is what /auth/user (and hence
// the UI's Admin tab) already reflects. Fail closed on any lookup error.
async function isAdmin(req, res, next) {
    if (!req.user) {
        return res.status(401).json({ error: 'Authentication required' });
    }
    try {
        const pool = getDatabase();
        const [rows] = await pool.execute('SELECT user_role FROM users WHERE id = ?', [req.user.userId]);
        const role = rows[0]?.user_role;
        if (role !== 'admin') {
            return res.status(403).json({ error: 'Admin access required' });
        }
        req.user.userRole = 'admin'; // keep downstream handlers consistent
        next();
    } catch (error) {
        console.error('isAdmin role check failed:', error);
        return res.status(403).json({ error: 'Admin access required' });
    }
}

module.exports = { 
    authenticateToken, 
    requireRole, 
    requireSubscription, 
    isAdmin 
};