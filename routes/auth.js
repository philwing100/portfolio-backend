const express = require('express');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const pool = require('../databaseConnection/database'); // Database connection
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
require('dotenv').config();

const router = express.Router();

const port = process.env.FRONTENDPORT || 3000;
const frontendPath = port == 3000 ? "http://localhost:8080" : "https://phillip-ring.vercel.app";
// Sessions last 4 days and slide: every refresh issues tokens valid for another 4 days.
// The frontend refreshes at least once a day, so an active user stays logged in.
const SESSION_TTL = '4d';
const SESSION_TTL_MS = 4 * 24 * 60 * 60 * 1000;
const refreshTokenSecret = process.env.JWT_REFRESH_SECRET || process.env.JWT_SECRET;

// Google OAuth strategy
passport.use(new GoogleStrategy({
  clientID: process.env.googleClientId,
  clientSecret: process.env.googleClientSecret,
  callbackURL: '/api/auth/google/callback',
  passReqToCallback: true,
  prompt: 'select_account'
},
  async function googleStrategy(req, accessToken, refreshToken, profile, done) {
    try {
      const googleId = profile.id;
      const email = profile.emails[0].value;

      // Check if the user already exists
      const { rows: results } = await pool.query('SELECT * FROM users WHERE google_id = $1', [googleId]);
      if (results.length > 0) {
        // If user exists, return user
        console.log('retrieving from db' + results[0]);
        return done(null, results[0]);
      } else {
        // If user does not exist, create new user
        await pool.query('INSERT INTO users (google_id, email) VALUES ($1, $2)', [googleId, email]);
        const { rows: newUserResults } = await pool.query('SELECT * FROM users WHERE google_id = $1', [googleId]);
        return done(null, newUserResults[0]);
      }
    } catch (err) {
      console.warn('Error during Google authentication:', err);
      return done(err);
    }
  }));

// Google login route
router.get('/google', passport.authenticate('google', {
  scope: ['email'],
  prompt: 'select_account',
  session: false 
}));

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const isSessionActive = (row) =>
  !!row &&
  !row.refresh_token_revoked &&
  (!row.refresh_token_expires || new Date(row.refresh_token_expires) > new Date());

// Accept "Bearer <token>" as well as the raw token the frontend sends today.
const readAccessToken = (req) => {
  const header = req.headers['authorization'];
  if (!header) return null;
  return header.replace(/^Bearer\s+/i, '').trim() || null;
};

const readRefreshToken = (req) =>
  req.cookies?.refreshToken || req.body?.refreshToken || req.headers['x-refresh-token'] || null;

const verifyJwt = (token, secret) =>
  new Promise((resolve) => {
    jwt.verify(token, secret, (err, decoded) => resolve(err ? null : decoded));
  });

const signTokens = ({ id, email, sid }) => ({
  accessToken: jwt.sign({ id, email, sid }, process.env.JWT_SECRET, { expiresIn: SESSION_TTL }),
  // jti makes every refresh token unique, so a rotated token can never equal the old one.
  refreshToken: jwt.sign({ id, email, sid }, refreshTokenSecret, { expiresIn: SESSION_TTL, jwtid: uuidv4() }),
});

const setRefreshCookie = (res, refreshToken) => {
  const isProduction = process.env.NODE_ENV === 'production';
  res.cookie('refreshToken', refreshToken, {
    httpOnly: true,
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    maxAge: SESSION_TTL_MS,
  });
};

// Create a session for req.user and hand out tokens. Used by the Google callback
// (redirect) and by the test harness (JSON).
async function issueSession(req, res, { redirect = true } = {}) {
  const user = { id: req.user.user_id, email: req.user.email };
  const sid = uuidv4();
  const { accessToken, refreshToken } = signTokens({ ...user, sid });
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
  const sessionData = JSON.stringify({
    userAgent: req.headers['user-agent'] || null,
    ip: req.ip || null,
  });

  try {
    await pool.query('SELECT upsert_session_with_refresh($1, $2, $3, $4, $5, $6)', [
      sid, user.id, expiresAt.getTime(), sessionData, sha256(refreshToken), expiresAt,
    ]);
  } catch (err) {
    console.warn('Error storing refresh token session:', err.message);
  }

  setRefreshCookie(res, refreshToken);

  if (!redirect) return res.json({ token: accessToken });
  return res.redirect(`${frontendPath}/login?token=${accessToken}`);
}

// Google callback route
router.get('/google/callback',
  passport.authenticate('google', {
    failureRedirect: '/api/auth/failure',
    session: false
  }),
  (req, res) => issueSession(req, res)
);

// Find the session a refresh request belongs to. Tries, in order:
//  1. the refresh token (httpOnly cookie, body or x-refresh-token header)
//  2. the current, still-valid access token's session id (`sid`). This keeps refresh
//     working when the browser blocks the cross-site refresh cookie in production.
async function findRefreshableSession(req) {
  const refreshToken = readRefreshToken(req);
  if (refreshToken) {
    const decoded = await verifyJwt(refreshToken, refreshTokenSecret);
    if (decoded) {
      const { rows } = await pool.query('SELECT * FROM get_session_by_refresh_hash($1)', [sha256(refreshToken)]);
      if (isSessionActive(rows?.[0])) return { session: rows[0], user: decoded };
    }
  }

  const accessToken = readAccessToken(req);
  if (accessToken) {
    const decoded = await verifyJwt(accessToken, process.env.JWT_SECRET);
    if (decoded?.sid) {
      const { rows } = await pool.query('SELECT * FROM sessions WHERE session_id = $1 LIMIT 1', [decoded.sid]);
      if (isSessionActive(rows?.[0]) && rows[0].user_id === decoded.id) return { session: rows[0], user: decoded };
    }
  }
  return null;
}

// Refresh: issue a new 4-day access token and rotate the session's refresh token.
router.post('/refresh', async (req, res) => {
  try {
    const found = await findRefreshableSession(req);
    if (!found) {
      return res.status(401).json({ message: 'Session expired or revoked' });
    }

    const { session, user } = found;
    const sid = session.session_id;
    const { accessToken, refreshToken } = signTokens({ id: user.id, email: user.email, sid });

    await pool.query('SELECT rotate_refresh_token($1, $2, $3)', [
      session.refresh_token_hash, sha256(refreshToken), new Date(Date.now() + SESSION_TTL_MS),
    ]);

    setRefreshCookie(res, refreshToken);
    return res.json({ token: accessToken });
  } catch (err) {
    console.warn('Error refreshing token:', err.message);
    return res.status(500).json({ message: 'Failed to refresh token' });
  }
});

// Failure route for Google login
router.get('/failure', (req, res) => {
  res.status(401).json({ message: 'Login failed' });
});

// Logout: revoke the session (found by refresh token or by the access token's sid).
router.post('/logout', async (req, res) => {
  try {
    const refreshToken = readRefreshToken(req);
    if (refreshToken) {
      await pool.query('SELECT revoke_refresh_token($1)', [sha256(refreshToken)]);
    }
    const accessToken = readAccessToken(req);
    const decoded = accessToken ? await verifyJwt(accessToken, process.env.JWT_SECRET) : null;
    if (decoded?.sid) {
      const { rows } = await pool.query('SELECT * FROM sessions WHERE session_id = $1 LIMIT 1', [decoded.sid]);
      if (rows?.[0]?.refresh_token_hash) {
        await pool.query('SELECT revoke_refresh_token($1)', [rows[0].refresh_token_hash]);
      }
    }
  } catch (err) {
    console.warn('Error revoking session:', err.message);
  }

  res.clearCookie('refreshToken');
  res.status(200).json({ message: 'Logged out successfully' });
});

// Check whether the access token is valid. 401 when missing, invalid or expired.
router.get('/check-auth', async (req, res) => {
  const token = readAccessToken(req);
  if (!token) {
    return res.status(401).json({ message: 'No token provided' });
  }
  const user = await verifyJwt(token, process.env.JWT_SECRET);
  if (!user) {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
  res.json({ user: { id: user.id, email: user.email, exp: user.exp } });
});

router.issueSession = issueSession;
router.readAccessToken = readAccessToken;
module.exports = router;
