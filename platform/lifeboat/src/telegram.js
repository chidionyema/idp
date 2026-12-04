// The one JavaScript door to the Telegram Bot API (idp#9228). Every JavaScript file in the estate
// that talks to Telegram builds its URL here, so catalog/founder-telegram-senders.json names one
// file per runtime instead of one per sender, and tests/test_founder_telegram_ratchet.py refuses a
// new file that names the API itself. The Python door is bin/estate-fleet-telegram.

export const TELEGRAM_HOST = "api.telegram.org";
export const TELEGRAM_API = `https://${TELEGRAM_HOST}`;

// The URL of one Bot API method. `base` is for tests that point a sender at a fake.
export function telegramMethodUrl(token, method, base = TELEGRAM_API) {
  return `${String(base).replace(/\/+$/, "")}/bot${token}/${method}`;
}
