// Dev proxy (api-magic-box) client: gives this machine's app a public URL at
// https://{user}[-{handle}].dev.bluehive.com.
//
// Registering only works from the internal network or VPN: the proxy sees this machine's address
// and forwards the URL to it. It sends an "Open dev tunnel?" push through MIE Auth; approve it on
// your phone. The tunnel is closed again (without a push) when the app exits.
//
// Environment:
//   MIEAUTH_USER    MIE Auth username, also your subdomain (default: your OS username)
//   DEV_PROXY_IP    forward to this address instead of the one the proxy sees you coming from
//   DEV_PROXY=0     skip the dev proxy and run on localhost only
//   DEV_PROXY_API   registration API (default: https://api-magic-box.dev.bluehive.com)
import { execSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';

const API = process.env.DEV_PROXY_API || 'https://api-magic-box.dev.bluehive.com';
const DEV_DOMAIN = 'dev.bluehive.com';
const TOKEN_FILE = path.join(os.homedir(), '.bluehive-dev-proxy.json');

function username() {
  return (process.env.MIEAUTH_USER || os.userInfo().username).trim().toLowerCase();
}

function hostUrl(handle) {
  return `https://${[username(), handle].filter(Boolean).join('-')}.${DEV_DOMAIN}`;
}

function call(pathname, params, timeoutMs) {
  const url = new URL(pathname, API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  url.searchParams.set('format', 'json');
  const lib = url.protocol === 'http:' ? http : https;
  return new Promise((resolve) => {
    // Settle exactly once, whatever happens to the connection (reset, timeout, cut-off response).
    const unreachable = (e) => resolve({ ok: false, status: 0, error: `could not reach ${url.origin}: ${e.message}` });
    const req = lib.get(url, { headers: { accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('error', unreachable);
      res.on('aborted', () => unreachable(new Error('connection closed before the response finished')));
      res.on('end', () => {
        let result;
        try {
          result = JSON.parse(body);
        } catch {
          // Not our API answering (an error page from a proxy, or DNS still pointing somewhere old).
          const text = body.trim();
          const readable = text && !text.startsWith('<') && text.length <= 300;
          result = { ok: false, error: readable ? text : `unexpected reply from ${url.origin} (HTTP ${res.statusCode}). If the dev proxy just moved, your DNS may be stale; try again in a few minutes.` };
        }
        resolve({ ...result, status: res.statusCode });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', unreachable);
  });
}

function readTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeTokens(tokens) {
  try {
    fs.writeFileSync(TOKEN_FILE, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  } catch (e) {
    console.warn(`dev proxy: could not save ${TOKEN_FILE}: ${e.message}`);
  }
}

/** Register ip:port with the dev proxy. Resolves to { url, removeToken, ... } or null if it didn't work. */
async function register({ port, handle } = {}) {
  if (process.env.DEV_PROXY === '0') return null;
  const params = { username: username(), port };
  if (handle) params.customHandle = handle;
  if (process.env.DEV_PROXY_IP) params.ip = process.env.DEV_PROXY_IP;
  console.log(`dev proxy: approve the "Open dev tunnel?" push in MIE Auth on your phone (user ${params.username}, port ${port})...`);
  const result = await call('/register-dev-system', params, 90000);
  if (!result.ok) {
    console.error(`dev proxy: ${result.error}`);
    if (result.status === 0) console.error('dev proxy: it is only reachable from the internal network or VPN. Are you connected?');
    return null;
  }
  console.log(`dev proxy: ${result.url} -> ${result.ip}:${result.port}`);
  writeTokens({ ...readTokens(), [result.url]: result.removeToken });
  return result;
}

/** Forget a saved token, but only if it is still the one we used (a newer registration may have replaced it). */
function forgetToken(url, token) {
  const tokens = readTokens();
  if (tokens[url] !== token) return;
  delete tokens[url];
  writeTokens(tokens);
}

/**
 * Close a tunnel. With a token (from this registration, or saved by an earlier one) there is no push;
 * without one it asks for a push approval.
 */
async function unregister({ handle, url = hostUrl(handle), token = readTokens()[url] } = {}) {
  let result;
  if (token) {
    result = await call('/remove-dev-system', { token }, 15000);
    // Keep the token if the proxy couldn't be reached, so `npm run unregister` can retry later.
    // A 404 means it is already gone or was replaced by a newer registration: nothing left to close.
    if (result.ok || result.status === 404) forgetToken(url, token);
    if (result.status === 404) {
      console.log(`dev proxy: ${url} was already closed or re-registered`);
      return true;
    }
  } else {
    const params = { username: username() };
    if (handle) params.customHandle = handle;
    console.log('dev proxy: approve the "Close dev tunnel?" push in MIE Auth on your phone...');
    result = await call('/remove-dev-system', params, 90000);
  }
  console.log(result.ok ? `dev proxy: closed ${url}` : `dev proxy: ${result.error}`);
  return Boolean(result.ok);
}

/** Run a command in the foreground; when it exits (including Ctrl+C), close the tunnel and exit. */
async function runAndUnregister(command, registration) {
  // Ctrl+C reaches meteor too; stay alive until it has exited so the tunnel can be closed.
  const wait = () => {};
  process.on('SIGINT', wait);
  process.on('SIGHUP', wait);
  let status = 0;
  try {
    execSync(command, { stdio: 'inherit' });
  } catch (e) {
    status = typeof e.status === 'number' ? e.status : 1;
  }
  // Use this run's own token, not the saved one: another terminal may have re-registered the same
  // URL since, and its tunnel must stay open.
  if (registration) await unregister({ url: registration.url, token: registration.removeToken });
  process.exit(status);
}

export { register, unregister, runAndUnregister, username };
