// Fake Google OAuth: consent page (auto-approves per /__fake/consent), /token, /revoke.
const store = require('./store');

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

module.exports = function register(app, { clientId, clientSecret }) {
  // Consent page. Instead of showing UI it decides immediately and redirects back.
  app.get('/o/oauth2/v2/auth', (req, res) => {
    const q = req.query;
    store.state.lastAuthRequest = { ...q };
    if (q.client_id !== clientId || !q.redirect_uri) return res.status(400).send('invalid_request');
    const back = (params) => res.redirect(`${q.redirect_uri}?${new URLSearchParams({ ...params, state: q.state || '' })}`);

    const consent = store.state.consent || {};
    if (consent.deny) return back({ error: 'access_denied' });
    const known = q.login_hint ? store.findUserByEmail(q.login_hint) : null;
    const sub = consent.sub || known?.sub || `g-${q.login_hint || 'user'}`;
    const email = consent.email || known?.email || q.login_hint || `${sub}@example.com`;
    store.ensureUser(sub, email);
    const scope = consent.scopes ? consent.scopes.join(' ') : String(q.scope || '');
    const code = store.nextId('code-');
    store.state.codes[code] = { sub, email, scope, redirectUri: q.redirect_uri, clientId: q.client_id };
    return back({ code });
  });

  app.post('/token', (req, res) => {
    const b = req.body || {};
    if (b.client_id !== clientId || b.client_secret !== clientSecret) {
      return res.status(401).json({ error: 'invalid_client' });
    }
    const issueAccess = (sub, scope, refreshToken) => {
      const token = store.nextId('ya29.fake-');
      store.state.accessTokens[token] = {
        sub, scope, refreshToken, expiresAt: Date.now() + store.state.accessTtlSeconds * 1000,
      };
      return token;
    };

    if (b.grant_type === 'authorization_code') {
      const code = store.state.codes[b.code];
      if (!code || code.redirectUri !== b.redirect_uri) return res.status(400).json({ error: 'invalid_grant' });
      delete store.state.codes[b.code]; // one-time use
      const refreshToken = store.nextId('1//fake-refresh-');
      store.state.refreshTokens[refreshToken] = { sub: code.sub, scope: code.scope, revoked: false };
      const idToken = [
        b64url({ alg: 'RS256', typ: 'JWT' }),
        b64url({ iss: 'https://accounts.google.com', aud: clientId, sub: code.sub, email: code.email, email_verified: true }),
        'fake-signature',
      ].join('.');
      return res.json({
        access_token: issueAccess(code.sub, code.scope, refreshToken),
        expires_in: store.state.accessTtlSeconds,
        refresh_token: refreshToken,
        scope: code.scope,
        token_type: 'Bearer',
        id_token: idToken,
      });
    }

    if (b.grant_type === 'refresh_token') {
      const rt = store.state.refreshTokens[b.refresh_token];
      if (!rt || rt.revoked) return res.status(400).json({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
      return res.json({
        access_token: issueAccess(rt.sub, rt.scope, b.refresh_token),
        expires_in: store.state.accessTtlSeconds,
        scope: rt.scope,
        token_type: 'Bearer',
      });
    }
    return res.status(400).json({ error: 'unsupported_grant_type' });
  });

  app.post('/revoke', (req, res) => {
    const token = req.body?.token || req.query.token;
    if (store.state.refreshTokens[token]) {
      store.state.refreshTokens[token].revoked = true;
      Object.entries(store.state.accessTokens)
        .filter(([, a]) => a.refreshToken === token)
        .forEach(([t]) => delete store.state.accessTokens[t]);
    } else if (store.state.accessTokens[token]) {
      delete store.state.accessTokens[token];
    } else {
      return res.status(400).json({ error: 'invalid_token' });
    }
    return res.json({});
  });
};
