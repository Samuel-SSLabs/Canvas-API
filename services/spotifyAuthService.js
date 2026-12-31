import axios from "axios";
import * as OTPAuth from "otpauth";
import dotenv from "dotenv";

dotenv.config();

const SP_DC = process.env.SP_DC;
const SECRETS_URLS = [
  "https://raw.githubusercontent.com/xyloflake/spot-secrets-go/refs/heads/main/secrets/secretDict.json",
  "https://cdn.jsdelivr.net/gh/xyloflake/spot-secrets-go@main/secrets/secretDict.json"
];

// Global variables to store the current TOTP configuration
let currentTotp = null;
let currentTotpVersion = null;
let lastFetchTime = 0;
const FETCH_INTERVAL = 60 * 60 * 1000; // 1 hour in milliseconds

// Cache do accessToken em memória para evitar 2 requisições a cada música
let cachedAccessToken = null;
let cachedAccessTokenSpDc = null;
let cachedAccessTokenExpiresAt = 0;

// Evita inicialização duplicada do TOTP no startup
let totpInitPromise = null;
let totpIntervalStarted = false;

export function invalidateTokenCache() {
  cachedAccessToken = null;
  cachedAccessTokenSpDc = null;
  cachedAccessTokenExpiresAt = 0;
}

function obterSpDcAtual() {
  return (process.env.SP_DC || SP_DC || "").trim();
}

// Initialize TOTP secrets on startup (single-flight)
initializeTOTPSecrets();

async function initializeTOTPSecrets() {
  if (currentTotp) return;
  if (totpInitPromise) return totpInitPromise;

  totpInitPromise = (async () => {
    try {
      await updateTOTPSecrets();
    } catch (error) {
      console.error('Failed to initialize TOTP secrets:', error);
      useFallbackSecret();
    } finally {
      totpInitPromise = null;
    }

    if (!totpIntervalStarted && !process.env.VERCEL) {
      totpIntervalStarted = true;
      setInterval(updateTOTPSecrets, FETCH_INTERVAL);
    }
  })();

  return totpInitPromise;
}

async function updateTOTPSecrets() {
  try {
    const now = Date.now();
    if (now - lastFetchTime < FETCH_INTERVAL) {
      return; // Don't fetch too frequently
    }

    console.log('Fetching updated TOTP secrets...');
    const secrets = await fetchSecretsFromGitHub();
    const newestVersion = findNewestVersion(secrets);
    
    if (newestVersion && newestVersion !== currentTotpVersion) {
      const secretData = secrets[newestVersion];
      const totpSecret = createTotpSecret(secretData);
      
      currentTotp = new OTPAuth.TOTP({
        period: 30,
        digits: 6,
        algorithm: "SHA1",
        secret: totpSecret
      });
      
      currentTotpVersion = newestVersion;
      lastFetchTime = now;
      console.log(`TOTP secrets updated to version ${newestVersion}`);
    } else {
      console.log(`No new TOTP secrets found, using version ${newestVersion}`);
    }
  } catch (error) {
    console.error('Failed to update TOTP secrets:', error?.message || 'unknown_error');
    // Keep using current TOTP if available, otherwise use fallback
    if (!currentTotp) {
      useFallbackSecret();
    }
  }
}

async function fetchSecretsFromGitHub() {
  let lastErr = null;
  for (const url of SECRETS_URLS) {
    try {
      const response = await axios.get(url, {
        timeout: 4000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        }
      });
      if (response.data && typeof response.data === 'object') {
        return response.data;
      }
    } catch (error) {
      lastErr = error;
      console.error(`Failed to fetch secrets from ${new URL(url).hostname}:`, error?.message || 'unknown_error');
    }
  }
  throw lastErr || new Error('All TOTP secret sources failed');
}

function findNewestVersion(secrets) {
  const versions = Object.keys(secrets).map(Number);
  return Math.max(...versions).toString();
}

function createTotpSecret(data) {
  const mappedData = data.map((value, index) => value ^ ((index % 33) + 9));
  const hexData = Buffer.from(mappedData.join(""), "utf8").toString("hex");
  return OTPAuth.Secret.fromHex(hexData);
}

function useFallbackSecret() {
  // Fallback atualizado (versão 61) caso as fontes remotas estejam lentas ou indisponíveis (ex.: cold start na Vercel)
  const fallbackData = [44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120, 118, 80, 64, 78];
  const totpSecret = createTotpSecret(fallbackData);

  currentTotp = new OTPAuth.TOTP({
    period: 30,
    digits: 6,
    algorithm: "SHA1",
    secret: totpSecret
  });

  currentTotpVersion = "61";
  console.log('Using fallback TOTP secret v61');
}

export async function getToken(reason = "init", productType = "mobile-web-player", forceRefresh = false) {
  const spDc = obterSpDcAtual();
  if (!spDc) {
    invalidateTokenCache();
    throw new Error("SP_DC nao configurado");
  }

  const now = Date.now();
  if (
    !forceRefresh &&
    cachedAccessToken &&
    cachedAccessTokenSpDc === spDc &&
    now < cachedAccessTokenExpiresAt - 60000
  ) {
    return cachedAccessToken;
  }

  // Ensure we have a TOTP instance
  if (!currentTotp) {
    await initializeTOTPSecrets();
  }

  const payload = await generateAuthPayload(reason, productType, spDc);

  const url = new URL("https://open.spotify.com/api/token");
  Object.entries(payload).forEach(([key, value]) => url.searchParams.append(key, value));

  const response = await axios.get(url.toString(), {
    timeout: 8000,
    headers: {
      'User-Agent': userAgent(),
      'Origin': 'https://open.spotify.com/',
      'Referer': 'https://open.spotify.com/',
      'Cookie': `sp_dc=${spDc}`,
    },
  });

  const accessToken = response.data?.accessToken;
  if (!accessToken) {
    invalidateTokenCache();
    throw new Error("Resposta do Spotify sem accessToken");
  }

  const expMs = Number(response.data?.accessTokenExpirationTimestampMs);
  cachedAccessToken = accessToken;
  cachedAccessTokenSpDc = spDc;
  cachedAccessTokenExpiresAt = Number.isFinite(expMs) && expMs > now
    ? expMs
    : now + 50 * 60 * 1000;

  return accessToken;
}

export async function checkAuthStatus() {
  const spDc = obterSpDcAtual();
  if (!spDc) {
    return { configured: false, valid: false, reason: "missing_sp_dc" };
  }
  try {
    await getToken("init", "mobile-web-player", false);
    return {
      configured: true,
      valid: true,
      expiresAt: cachedAccessTokenExpiresAt || null,
    };
  } catch (err) {
    const status = err?.response?.status || 0;
    invalidateTokenCache();
    return {
      configured: true,
      valid: false,
      reason: status === 401 || status === 403 ? "expired_or_invalid" : "auth_error",
      status,
    };
  }
}

async function generateAuthPayload(reason, productType, spDc) {
  const localTime = Date.now();
  const serverTime = await getServerTime(spDc);

  return {
    reason,
    productType,
    totp: generateTOTP(localTime),
    totpVer: currentTotpVersion || "19",
    totpServer: generateTOTP(Math.floor(serverTime / 30))
  };
}

async function getServerTime(spDc) {
  try {
    const cookieAtual = spDc || obterSpDcAtual();
    const { data } = await axios.get("https://open.spotify.com/api/server-time", {
      timeout: 5000,
      headers: {
        'User-Agent': userAgent(),
        'Origin': 'https://open.spotify.com/',
        'Referer': 'https://open.spotify.com/',
        'Cookie': `sp_dc=${cookieAtual}`,
      },
    });

    const time = Number(data.serverTime);
    if (isNaN(time)) throw new Error("Invalid server time");
    return time * 1000;
  } catch {
    return Date.now();
  }
}

function generateTOTP(timestamp) {
  if (!currentTotp) {
    throw new Error("TOTP not initialized");
  }
  return currentTotp.generate({ timestamp });
}

function userAgent() {
  return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/127.0.0.0 Safari/537.36";
}