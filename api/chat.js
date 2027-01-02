// Vercel serverless function: POST /api/chat
// Keeps the Anthropic API key server-side. The browser never sees it.

const SYSTEM_PROMPT = require('../data/knowledge.js');

// Limits, so visitors can't run up the API bill. Counts are kept in memory, so each
// running copy of this function has its own and a restart clears them. Two limits
// outside this file don't have that gap: the firewall rule on /api/chat in Vercel,
// and the monthly spend limit in the Anthropic Console (the hard stop on cost).
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PER_VISITOR_MINUTE = 6;
const PER_VISITOR_DAY = 40;
const EVERYONE_DAY = 300;
const MAX_MESSAGES = 10;       // how much of the chat is sent to the model
const MAX_QUESTION_CHARS = 600;
const MAX_REPLY_CHARS = 1500;  // earlier replies sent back as context
const MAX_TRACKED = 5000;      // visitors remembered at once

const counters = new Map(); // key -> { count, resetAt }

// Adds one to a counter and says whether it is now over its limit.
function over(key, limit, windowMs, now) {
  let c = counters.get(key);
  if (!c || c.resetAt <= now) {
    c = { count: 0, resetAt: now + windowMs };
    counters.set(key, c);
  }
  c.count += 1;
  return c.count > limit;
}

// Returns the message to show when a limit is reached, or null.
function limitReached(ip, now = Date.now()) {
  if (counters.size > MAX_TRACKED) {
    for (const [key, c] of counters) if (c.resetAt <= now) counters.delete(key);
  }
  if (over(`minute:${ip}`, PER_VISITOR_MINUTE, MINUTE, now)) return 'Too many messages. Wait a minute and try again.';
  if (over(`day:${ip}`, PER_VISITOR_DAY, DAY, now)) return "You've reached today's message limit. Email Sergio with anything else you'd like to know.";
  if (over('everyone', EVERYONE_DAY, DAY, now)) return 'The assistant has reached its daily limit. Please come back tomorrow.';
  return null;
}

// Browsers send the page's address as Origin on this request. Anything else is another
// website or a simple script.
function fromThisSite(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Use POST.' });
    return;
  }
  if (!fromThisSite(req)) {
    res.status(403).json({ error: 'The assistant only answers on this site.' });
    return;
  }

  const { messages } = req.body || {};
  if (!Array.isArray(messages) || messages.length === 0) {
    res.status(400).json({ error: 'Missing messages array.' });
    return;
  }
  const question = messages[messages.length - 1];
  if (question?.role !== 'user' || !String(question.content || '').trim()) {
    res.status(400).json({ error: 'Type a question first.' });
    return;
  }
  if (String(question.content).length > MAX_QUESTION_CHARS) {
    res.status(400).json({ error: `Please keep questions under ${MAX_QUESTION_CHARS} characters.` });
    return;
  }

  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const limited = limitReached(ip);
  if (limited) {
    res.status(429).json({ error: limited });
    return;
  }

  // Cap history so a long chat can't balloon token spend. The API needs a user message first.
  const trimmed = messages.slice(-MAX_MESSAGES).map((m) => {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    return { role, content: String(m?.content || '').slice(0, role === 'user' ? MAX_QUESTION_CHARS : MAX_REPLY_CHARS) };
  }).filter((m) => m.content.trim());
  while (trimmed[0].role === 'assistant') trimmed.shift();

  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set in this Vercel environment.');
    res.status(503).json({ error: 'The assistant is unavailable right now.' });
    return;
  }

  try {
    const response = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-5',
        // Sonnet 5 thinks by default; thinking tokens count toward max_tokens,
        // so leave headroom and keep effort low for short chat replies.
        max_tokens: 1024,
        output_config: { effort: 'low' },
        system: SYSTEM_PROMPT,
        messages: trimmed,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      // Check Vercel > Logs for this line: 401 = bad key, 400 with "credit balance" = billing, 429 = rate limit.
      console.error(`Anthropic API error ${response.status}:`, errText);
      res.status(502).json({ error: 'The assistant is unavailable right now.' });
      return;
    }

    const data = await response.json();
    const reply = data.content?.find((b) => b.type === 'text')?.text
      || 'Sorry, I lost my train of thought. Could you ask that again?';
    res.status(200).json({ reply });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Something went wrong.' });
  }
};
