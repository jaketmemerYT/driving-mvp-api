const twilio = require('twilio');

const {
  TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER,
  TWILIO_NOTIFY_NUMBERS,
} = process.env;

function isTwilioConfigured() {
  return !!TWILIO_ACCOUNT_SID && !!TWILIO_AUTH_TOKEN && !!TWILIO_FROM_NUMBER;
}

function getNotifyNumbers() {
  if (!TWILIO_NOTIFY_NUMBERS) return [];
  return TWILIO_NOTIFY_NUMBERS
    .split(',')
    .map((n) => n.trim())
    .filter(Boolean);
}

async function sendSms(message, toNumbers) {
  if (!isTwilioConfigured()) {
    throw new Error('Twilio not configured');
  }

  const explicit = Array.isArray(toNumbers)
    ? toNumbers.map((n) => String(n).trim()).filter(Boolean)
    : [];
  const targets = explicit.length ? explicit : getNotifyNumbers();

  if (!targets.length) {
    throw new Error('No notification target numbers configured');
  }

  const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);
  const results = [];
  for (const to of targets) {
    const resp = await client.messages.create({
      body: message,
      from: TWILIO_FROM_NUMBER,
      to,
    });
    results.push({ to, sid: resp.sid, status: resp.status });
  }

  return results;
}

module.exports = {
  isTwilioConfigured,
  getNotifyNumbers,
  sendSms,
};
