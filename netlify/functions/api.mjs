// Netlify Function: server-side proxy for the music API.
// The API key never reaches the browser — set SUNO_API_KEY in Netlify env vars.
//
// Providers:
//   - sunoapi.org (default) and compatible ones like api.box (set SUNO_API_BASE=https://apibox.erweima.ai)
//   - kie.ai: set MUSIC_PROVIDER=kie. Its replies are translated into the sunoapi.org shape the front-end uses.
const PROVIDER = (process.env.MUSIC_PROVIDER || (/kie\.ai/i.test(process.env.SUNO_API_BASE || "") ? "kie" : "sunoapi")).toLowerCase();
const DEFAULT_BASE = PROVIDER === "kie" ? "https://api.kie.ai" : "https://api.sunoapi.org";
const SUNO_BASE = `${(process.env.SUNO_API_BASE || DEFAULT_BASE).replace(/\/+$/, "").replace(/\/api\/v1$/, "")}/api/v1`;
const MODELS = ["V6", "V6_WILD", "V6_MINI"];

const json = (status, body) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

async function suno(path, { method = "GET", body } = {}) {
  // Tolerate keys pasted with spaces, quotes or a leading "Bearer ".
  const key = (process.env.SUNO_API_KEY || "").trim().replace(/^["']|["']$/g, "").replace(/^Bearer\s+/i, "").trim();
  if (!key) {
    return { code: 500, msg: "Server is missing SUNO_API_KEY. Add it in Netlify environment variables." };
  }
  const res = await fetch(`${SUNO_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { code: res.status || 500, msg: text.slice(0, 300) || "Unexpected response from Suno API" };
  }
}

// Map a sunoapi.org envelope ({code,msg,data}) to an HTTP response.
function relay(result) {
  if (result && result.code === 200) return json(200, { ok: true, data: result.data });
  const code = Number(result?.code) || 500;
  const friendly = {
    400: "Invalid parameters.",
    401: `Unauthorized — the ${PROVIDER === "kie" ? "kie.ai" : "sunoapi.org"} API rejected SUNO_API_KEY.`,
    402: "Out of credits on the music API account.",
    422: "The request could not be processed. Check the inputs.",
    451: "Blocked: the prompt contains restricted content.",
    405: "Rate limit exceeded. Try again shortly.",
    413: "Prompt or lyrics too long.",
    429: "Out of credits on the Suno API account.",
    430: "Too many requests. Please slow down and retry.",
    455: "Suno API is under maintenance. Try again later.",
  }[code];
  const status = code >= 400 && code < 600 ? code : 502;
  return json(status, { ok: false, code, error: result?.msg || friendly || "Request failed", hint: friendly });
}

const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const num = (v, min, max) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
};

function buildGeneratePayload(input, callBackUrl) {
  const model = MODELS.includes(input.model) ? input.model : "V6";
  const customMode = Boolean(input.customMode);
  const instrumental = Boolean(input.instrumental);
  const payload = { customMode, instrumental, model, callBackUrl };

  if (!customMode) {
    const prompt = str(input.prompt, 3000);
    const style = str(input.style, 1000);
    if (!prompt && !style) throw new Error("Describe the song you want.");
    if (prompt) payload.prompt = prompt;
    if (style) payload.style = style;
    return payload;
  }

  const style = str(input.style, 1000);
  const lyrics = instrumental ? "" : str(input.lyrics, 5000);
  const negativeTags = str(input.negativeTags, 1000);
  if (!style && !lyrics && !negativeTags) throw new Error("Add a style or lyrics.");
  if (style) payload.style = style;
  if (lyrics) payload.lyrics = lyrics;
  if (negativeTags) payload.negativeTags = negativeTags;
  const title = str(input.title, 80);
  if (title) payload.title = title;
  if (!instrumental && (input.vocalGender === "m" || input.vocalGender === "f")) payload.vocalGender = input.vocalGender;

  const duration = num(input.duration, 10, 360);
  if (duration) payload.duration = Math.round(duration);
  const styleWeight = num(input.styleWeight, 0, 1);
  if (styleWeight !== undefined) payload.styleWeight = Math.round(styleWeight * 100) / 100;
  const weirdness = num(input.weirdnessConstraint, 0, 1);
  if (weirdness !== undefined) payload.weirdnessConstraint = Math.round(weirdness * 100) / 100;
  const variety = num(input.variety, 0, 4);
  if (variety !== undefined) payload.variety = Math.round(variety);
  return payload;
}

// ---------- kie.ai adapter ----------
// kie.ai uses POST /jobs/createTask + GET /jobs/recordInfo with snake_case inputs.

function toKieInput(p) {
  const map = {
    customMode: "custom_mode", negativeTags: "negative_tags", vocalGender: "vocal_gender",
    styleWeight: "style_weight", weirdnessConstraint: "weirdness_constraint",
  };
  const input = {};
  for (const [k, v] of Object.entries(p)) {
    if (k === "callBackUrl") continue;
    input[map[k] || k] = v;
  }
  // kie.ai requires a title in custom mode.
  if (input.custom_mode && !input.title) {
    const firstLine = (input.lyrics || "").split("\n").map((l) => l.trim()).find((l) => l && !/^\[.*\]$/.test(l));
    input.title = (firstLine || input.style || "Untitled").slice(0, 80);
  }
  return input;
}

const parseMaybe = (v) => {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { return v; }
};

// Find the first array of objects (anywhere inside obj) whose items satisfy test.
function findArray(obj, test, depth = 0) {
  obj = parseMaybe(obj);
  if (!obj || typeof obj !== "object" || depth > 6) return null;
  if (Array.isArray(obj)) {
    if (obj.length && obj.every((x) => x && typeof x === "object") && obj.some(test)) return obj;
    for (const x of obj) { const r = findArray(x, test, depth + 1); if (r) return r; }
    return null;
  }
  for (const v of Object.values(obj)) { const r = findArray(v, test, depth + 1); if (r) return r; }
  return null;
}

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== "") return o[k]; return ""; };

function kieTracks(d) {
  const isTrack = (x) => ["audio_url", "audioUrl", "stream_audio_url", "streamAudioUrl"].some((k) => k in x);
  const list = findArray({ response: d.response, result: d.resultJson }, isTrack) || [];
  return list.map((t) => ({
    id: pick(t, "id", "audioId", "audio_id"),
    audio_url: pick(t, "audio_url", "audioUrl", "source_audio_url", "sourceAudioUrl"),
    stream_audio_url: pick(t, "stream_audio_url", "streamAudioUrl", "source_stream_audio_url", "sourceStreamAudioUrl"),
    image_url: pick(t, "image_url", "imageUrl", "source_image_url", "sourceImageUrl"),
    prompt: pick(t, "prompt", "lyrics"),
    title: pick(t, "title"),
    tags: pick(t, "tags"),
    duration: Number(pick(t, "duration")) || 0,
  }));
}

function kieMusicStatus(d) {
  const tracks = kieTracks(d);
  const state = String(d.state || "").toLowerCase();
  let status = "PENDING";
  if (state === "success") status = "SUCCESS";
  else if (state === "fail") status = "GENERATE_AUDIO_FAILED";
  else if (tracks.some((t) => t.audio_url)) status = "FIRST_SUCCESS";
  else if (state === "generating" || tracks.length) status = "TEXT_SUCCESS";
  return {
    taskId: d.taskId,
    status,
    errorMessage: d.failMsg || null,
    response: { sunoData: tracks },
  };
}

function kieLyricsStatus(d) {
  const state = String(d.state || "").toLowerCase();
  const list = findArray({ response: d.response, result: d.resultJson }, (x) => typeof x.text === "string") || [];
  return {
    taskId: d.taskId,
    status: state === "success" ? "SUCCESS" : state === "fail" ? "GENERATE_LYRICS_FAILED" : "PENDING",
    errorMessage: d.failMsg || null,
    response: {
      data: list.map((x) => ({
        text: x.text,
        title: x.title || "",
        status: x.status === "failed" ? "failed" : "complete",
        errorMessage: x.error_message || x.errorMessage || "",
      })),
    },
  };
}

// Wrap a kie.ai envelope, transforming data only on success.
const mapOk = (result, fn) => (result?.code === 200 && result.data ? { ...result, data: fn(result.data) } : result);

const api = {
  credits: () =>
    PROVIDER === "kie" ? suno("/chat/credit") : suno("/generate/credit"),
  generate: (payload) =>
    PROVIDER === "kie"
      ? suno("/jobs/createTask", {
          method: "POST",
          body: { model: "ai-music-api/generate", callBackUrl: payload.callBackUrl, input: toKieInput(payload) },
        })
      : suno("/generate", { method: "POST", body: payload }),
  status: async (taskId) =>
    PROVIDER === "kie"
      ? mapOk(await suno(`/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`), kieMusicStatus)
      : suno(`/generate/record-info?taskId=${encodeURIComponent(taskId)}`),
  lyrics: (prompt, callBackUrl) =>
    PROVIDER === "kie"
      ? suno("/jobs/createTask", { method: "POST", body: { model: "ai-music-api/generate-lyrics", callBackUrl, input: { prompt } } })
      : suno("/lyrics", { method: "POST", body: { prompt, callBackUrl } }),
  lyricsStatus: async (taskId) =>
    PROVIDER === "kie"
      ? mapOk(await suno(`/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`), kieLyricsStatus)
      : suno(`/lyrics/record-info?taskId=${encodeURIComponent(taskId)}`),
};

function checkPassword(req) {
  const required = process.env.APP_PASSWORD;
  if (!required) return true;
  return req.headers.get("x-app-password") === required;
}

function countryOf(req, context) {
  const fromCtx = context?.geo?.country?.code;
  if (fromCtx) return fromCtx;
  const raw = req.headers.get("x-nf-geo");
  if (raw) {
    try { return JSON.parse(Buffer.from(raw, "base64").toString("utf8"))?.country?.code || ""; } catch {}
  }
  return req.headers.get("x-country") || "";
}

export default async (req, context) => {
  const url = new URL(req.url);
  const route = url.pathname.replace(/^\/(\.netlify\/functions\/api|api)\/?/, "").replace(/\/$/, "");
  const callBackUrl = `${url.origin}/api/callback`;

  try {
    // Suno posts results here; we poll instead, so just acknowledge.
    if (route === "callback") return json(200, { status: "received" });

    if (route === "config" && req.method === "GET") {
      return json(200, { ok: true, data: { passwordRequired: Boolean(process.env.APP_PASSWORD), country: countryOf(req, context) } });
    }

    if (!checkPassword(req)) return json(401, { ok: false, error: "Wrong or missing app password.", needPassword: true });

    if (route === "credits" && req.method === "GET") {
      return relay(await api.credits());
    }

    if (route === "generate" && req.method === "POST") {
      let payload;
      try {
        payload = buildGeneratePayload(await req.json(), callBackUrl);
      } catch (e) {
        return json(400, { ok: false, error: e.message });
      }
      return relay(await api.generate(payload));
    }

    if (route === "status" && req.method === "GET") {
      const taskId = url.searchParams.get("taskId");
      if (!taskId) return json(400, { ok: false, error: "taskId is required" });
      return relay(await api.status(taskId));
    }

    if (route === "lyrics" && req.method === "POST") {
      const { prompt } = await req.json();
      const p = str(prompt, 200);
      if (!p) return json(400, { ok: false, error: "Describe what the lyrics should be about." });
      return relay(await api.lyrics(p, callBackUrl));
    }

    if (route === "lyrics-status" && req.method === "GET") {
      const taskId = url.searchParams.get("taskId");
      if (!taskId) return json(400, { ok: false, error: "taskId is required" });
      return relay(await api.lyricsStatus(taskId));
    }

    return json(404, { ok: false, error: `Unknown route: ${route || "/"}` });
  } catch (err) {
    console.error(err);
    return json(502, { ok: false, error: "Could not reach the music API. Please try again." });
  }
};

export const config = { path: "/api/*" };
