const UPSTREAM = "https://aichat.org/api/chat";
const MODEL = process.env.MODEL || "anthropic/claude-haiku-4-5";

// هاد القيم كتجي من Environment Variables فـ Vercel (ماشي من الكود)
const CSRF = process.env.AICHAT_CSRF || "";
const COOKIE = process.env.AICHAT_COOKIE || "";

async function askAI(messages) {
  const r = await fetch(UPSTREAM, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "*/*",
      "X-CSRF-TOKEN": CSRF,
      Cookie: COOKIE,
      Origin: "https://aichat.org",
      Referer: "https://aichat.org/chat",
      "Accept-Language": "ar-MA,ar;q=0.8",
      "User-Agent":
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Mobile Safari/537.36",
    },
    body: JSON.stringify({ model: MODEL, messages }),
  });

  if (!r.ok) {
    const err = new Error(`Upstream error ${r.status}`);
    err.status = r.status;
    throw err;
  }

  // الرد جاي بصيغة SSE: كنجمعو كاع القطع ديال content
  const raw = await r.text();
  let out = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    const data = line.slice(6).trim();
    if (data === "[DONE]") continue;
    try {
      out += JSON.parse(data).choices?.[0]?.delta?.content ?? "";
    } catch (_) {}
  }
  return out;
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();

  const query = req.query || {};
  const body = req.body && typeof req.body === "object" ? req.body : {};

  let messages;
  if (Array.isArray(body.messages)) {
    messages = body.messages;
  } else {
    const text = body.message || query.message || query.q;
    if (text) messages = [{ role: "user", content: String(text) }];
  }

  if (!messages) {
    return res.status(400).json({
      error: "ورسل message. مثال: /api/chat?message=هاي",
    });
  }

  try {
    const response = await askAI(messages);
    return res.status(200).json({ response });
  } catch (e) {
    const status = e.status === 419 ? 502 : e.status || 500;
    return res.status(status).json({
      error: e.message,
      hint:
        e.status === 419
          ? "CSRF/Cookie سالاو، حدّثهم فـ Environment Variables"
          : undefined,
    });
  }
};
