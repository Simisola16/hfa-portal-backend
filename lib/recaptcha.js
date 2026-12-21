const CLOUDFLARE_SECRET_KEY = '0x4AAAAAAG7M4RGy3XvR9eUdWUE56yq7x9A';
const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

let warnedMissingSecret = false;

/**
 * Verifies a Cloudflare Turnstile response token against Cloudflare's siteverify API.
 */
export async function verifyRecaptchaToken(token, remoteIp) {
  const secret =
    process.env.TURNSTILE_SECRET_KEY ||
    process.env.RECAPTCHA_SECRET_KEY ||
    CLOUDFLARE_SECRET_KEY;

  if (!secret) {
    if (!warnedMissingSecret) {
      warnedMissingSecret = true;
      console.warn('[Turnstile] TURNSTILE_SECRET_KEY is not set; skipping server-side verification.');
    }
    return { ok: true, skipped: true };
  }

  if (!token || typeof token !== 'string' || !token.trim()) {
    return {
      ok: false,
      status: 400,
      error: 'Please complete the Cloudflare security verification.',
    };
  }

  try {
    const params = new URLSearchParams({
      secret,
      response: token.trim(),
    });
    if (remoteIp) {
      params.append('remoteip', remoteIp);
    }

    const res = await fetch(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!res.ok) {
      console.error('[Turnstile] Cloudflare siteverify HTTP error:', res.status);
      return {
        ok: false,
        status: 502,
        error: 'Unable to verify human check right now. Please try again.',
      };
    }

    const data = await res.json();
    if (!data.success) {
      console.warn('[Turnstile] Verification rejected:', data['error-codes'] || []);
      return {
        ok: false,
        status: 400,
        error: 'Human verification failed or expired. Please try again.',
      };
    }

    return { ok: true };
  } catch (err) {
    console.error('[Turnstile] Verification error:', err.message);
    return {
      ok: false,
      status: 502,
      error: 'Unable to verify human check right now. Please try again.',
    };
  }
}
