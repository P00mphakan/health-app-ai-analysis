// api/_lib/coach-engine.js — Shared Sports Science + 3-Tier AI Coach Engine (Daily, Post-Workout & Multi-Turn Chat)
// Tier 1: Google Gemini API (supports same env var aliases used across Vercel projects)
// Tier 2: Local Ollama via Cloudflare Tunnel
// Tier 3: Deterministic Sports Science Rule-Based Fallback (works immediately with zero API keys)

export function getGeminiConfig() {
  const apiKey = (
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.VITE_GEMINI_API_KEY ||
    process.env.NEXT_PUBLIC_GEMINI_API_KEY ||
    ''
  ).trim();
  const model = (process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite').trim();
  return { apiKey, model };
}

function extractGeminiText(gData) {
  const parts = gData?.candidates?.[0]?.content?.parts || [];
  const answerPart = parts.find((p) => typeof p?.text === 'string' && !p.thought) || parts.find((p) => typeof p?.text === 'string');
  return answerPart?.text || null;
}

async function callGeminiGenerate({ apiKey, model, payload, timeoutMs = 8000 }) {
  // Prioritize fast low-latency gemini-3.1-flash-lite so serverless calls finish in ~1-2s,
  // falling back cleanly across models on 404/429/503/timeout.
  const candidates = Array.from(
    new Set(['gemini-3.1-flash-lite', model, 'gemini-3-flash-preview', 'gemini-3.8-flash'].filter(Boolean))
  );
  let lastError = 'gemini_failed';

  for (const m of candidates) {
    try {
      const bodyPayload =
        m.includes('3.8')
          ? {
              ...payload,
              generationConfig: {
                ...(payload.generationConfig || {}),
                thinkingConfig: { thinkingLevel: 'low' }
              }
            }
          : payload;

      const gRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(m)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify(bodyPayload)
        }
      );

      if (gRes.ok) {
        const gData = await gRes.json();
        const text = extractGeminiText(gData);
        if (text) return { ok: true, model: m, text };
        lastError = `${m}_empty_text`;
      } else {
        lastError = `${m}_http_${gRes.status}`;
        if (gRes.status === 401 || gRes.status === 403) break;
      }
    } catch (err) {
      lastError = `${m}:${err.message}`;
    }
  }
  return { ok: false, error: lastError };
}

export function getOllamaConfig() {
  const url = (process.env.OLLAMA_CF_URL || '').trim().replace(/\/$/, '');
  const model = (process.env.OLLAMA_MODEL || 'qwen2.5:14b').trim();
  return { url, model };
}

export function calcBanisterTRIMP(durationMin, avgHR, athlete) {
  const dur = Number(durationMin) || 0;
  const hr = Number(avgHR) || 0;
  if (dur <= 0 || hr <= 0) return 0;
  const rhr = Number(athlete?.resting_hr) || 55;
  const maxHR = Number(athlete?.max_hr) || 185;
  const hrr = Math.max(0, Math.min(1, (hr - rhr) / Math.max(20, maxHR - rhr)));
  const isFem = athlete?.sex === 'female';
  const k1 = isFem ? 0.86 : 0.64;
  const k2 = isFem ? 1.67 : 1.92;
  return +(dur * hrr * k1 * Math.exp(k2 * hrr)).toFixed(1);
}

export function normalizeSportType(rawSport) {
  const s = String(rawSport || 'running').toLowerCase();
  if (s.includes('run') || s.includes('jog') || s.includes('trail') || s.includes('treadmill')) return 'running';
  if (s.includes('badminton') || s.includes('racket')) return 'badminton';
  if (s.includes('soccer') || s.includes('football') || s.includes('futsal')) return 'football';
  if (s.includes('cycl') || s.includes('bik') || s.includes('spin')) return 'cycling';
  return 'other';
}

export function parseModelJson(rawText, mode) {
  if (!rawText || typeof rawText !== 'string') return null;
  let cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Extract outermost JSON object if the model added surrounding text
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const requiredKeys =
    mode === 'daily'
      ? ['verdict', 'status', 'load', 'plan', 'warning']
      : ['hrSection', 'perfSection', 'tacticsSection', 'nextDrill'];

  const normalized = {};
  for (const key of requiredKeys) {
    const val = parsed[key];
    let text = '';
    if (typeof val === 'string') {
      text = val.trim();
    } else if (Array.isArray(val)) {
      text = val
        .map((item, idx) => {
          const s = typeof item === 'string' ? item.trim() : item != null ? String(item).trim() : '';
          if (!s) return '';
          return /^\d+[\.\)]\s/.test(s) ? s : `${idx + 1}) ${s}`;
        })
        .filter(Boolean)
        .join(' ');
    } else if (typeof val === 'number') {
      text = String(val);
    }
    if (!text) return null;
    normalized[key] = text;
  }

  return normalized;
}

export async function runAiCoach({ mode, athlete, metrics, workout, pmc, recentWorkouts }) {
  const z = calcKarvonenSimple(athlete);
  const recentSummary = Array.isArray(recentWorkouts) && recentWorkouts.length
    ? recentWorkouts.slice(0, 10).map((w) => ({
        date: w.workout_date,
        sport: w.sport_type,
        title: w.title,
        dur_min: w.duration_min,
        dist_km: w.distance_km,
        avg_hr: w.avg_hr,
        max_hr: w.max_hr,
        trimp: w.trimp
      }))
    : [];

  const systemPrompt = `คุณคือโค้ชวิทยาศาสตร์การกีฬาส่วนตัวระดับมืออาชีพของ "${athlete?.name || 'นักกีฬา'}"
บุคลิกและสไตล์การตอบ:
- ใช้ภาษาไทยที่สุภาพ เป็นกันเอง เหมือนโค้ชส่วนตัวคุยกับนักกีฬาจริงๆ ลงท้ายด้วย "ครับ" และเรียกชื่อนักกีฬาอย่างเป็นธรรมชาติ (เช่น คุณ${athlete?.name || 'นักกีฬา'})
- อิงตัวเลขจริงทั้งหมด ห้ามเดาหรือแต่งตัวเลขที่ไม่มี แต่ต้อง "แปลความหมายของตัวเลขให้เห็นภาพแบบนักกีฬา" (เช่น ระดับความหนัก, การคุมแรง, การฟื้นตัวของหัวใจ, ฐานแอโรบิก vs แอนแอโรบิก)
- ชื่นชมจุดแข็งที่เห็นจากข้อมูลจริงอย่างจริงใจก่อนชี้จุดที่ควรระวังหรือพัฒนาต่อยอด
- เชื่อมโยงคำแนะนำเข้ากับกีฬาอื่นที่นักกีฬาเล่นเป็นประจำในประวัติซ้อมล่าสุด (เช่น หากเล่นแบดมินตัน/ฟุตบอลซึ่งได้โซน Anaerobic/HIIT สูงอยู่แล้ว ให้แนะนำเสริมฐาน Aerobic Zone 2 และวันพักที่เหมาะสม)
- ใช้ **ตัวหนา** เน้นคำสำคัญหรือตัวเลขหลัก และใช้หัวข้อย่อย (•) ให้อ่านง่าย สบายตา
- ตอบกลับเป็น JSON เท่านั้นตามโครงสร้างคีย์ที่กำหนด`;

  const userPrompt =
    mode === 'daily'
      ? `วิเคราะห์ความพร้อมประจำวันของนักกีฬาแบบเชิงลึกแต่กระชับอ่านง่าย:
ข้อมูลโปรไฟล์นักกีฬา: ${JSON.stringify({
          name: athlete.name,
          sex: athlete.sex,
          weight_kg: athlete.weight_kg,
          max_hr: athlete.max_hr,
          resting_hr: athlete.resting_hr,
          hrv_baseline: athlete.hrv_baseline,
          karvonen_zones_bpm: z
        })}
ค่าสุขภาพล่าสุด: ${JSON.stringify(metrics)}
ภาระสะสม (PMC/ACWR): ${JSON.stringify(pmc)}
ประวัติการซ้อมล่าสุด (10 รายการ): ${JSON.stringify(recentSummary)}

ตอบเป็น JSON ที่มีคีย์ต่อไปนี้เท่านั้น (แต่ละค่าเป็นข้อความภาษาไทย ใช้ **ตัวหนา** และขึ้นบรรทัดใหม่ด้วย \\n ได้):
{
  "verdict": "ใส่เต็มที่ได้ | ซ้อมเบาคุมโซน | พักฟื้น 100%",
  "status": "สรุปสภาพร่างกายวันนี้จาก HRV / RHR / การนอน เทียบฐาน 14 วัน (2-3 ประโยค อธิบายความหมายว่าฟื้นตัวระดับไหนแบบเข้าใจง่าย)",
  "load": "สรุปภาพรวมภาระสะสม ACWR / CTL / ATL / TSB เชื่อมโยงกับกิจกรรมในสัปดาห์ที่ผ่านมา (2-3 ประโยค)",
  "plan": "แผนซ้อมวันนี้แบบลงมือทำได้จริง ระบุกิจกรรม, ช่วง HR เป้าหมายเป็น bpm จาก Karvonen และระยะเวลา พร้อมเหตุผลสั้นๆ (2-3 ข้อขึ้นบรรทัดใหม่ด้วย •)",
  "warning": "จุดที่ต้องสังเกตและแนวทางฟื้นฟู (เช่น สัญญาณ Overtraining Check, การนอน, โภชนาการ หรือการบาลานซ์กับกีฬาหลัก 1-2 ประโยค)"
}`
      : `วิเคราะห์หลังการซ้อมแบบนักกีฬา (Post-Workout Coach Report) สไตล์ละเอียด อ่านเข้าใจง่าย และนำไปใช้ต่อได้จริง:
ข้อมูลโปรไฟล์นักกีฬา: ${JSON.stringify({
          name: athlete.name,
          sex: athlete.sex,
          weight_kg: athlete.weight_kg,
          max_hr: athlete.max_hr,
          resting_hr: athlete.resting_hr,
          karvonen_zones_bpm: z
        })}
ข้อมูล Workout เซสชันนี้: ${JSON.stringify(workout)}
ภาระสะสม (PMC/ACWR) หลังซ้อม: ${JSON.stringify(pmc)}
ประวัติซ้อมล่าสุดในสัปดาห์ (เพื่อดูสมดุลกีฬา): ${JSON.stringify(recentSummary)}

ตอบเป็น JSON ที่มีคีย์ต่อไปนี้เท่านั้น (แต่ละค่าเป็นข้อความภาษาไทย 2-4 ประโยคหรือ bullet ย่อยด้วย • และใช้ **ตัวหนา** เน้นจุดสำคัญได้):
{
  "hrSection": "วิเคราะห์ Heart Rate Zone และระบบหัวใจเชิงลึก (แช่โซนไหน, ระดับความหนัก Race Effort หรือ Aerobic Base, เทียบ Max/RHR และความหมายต่อความฟิต)",
  "perfSection": "ภาพรวมสมรรถนะและชีวกลศาสตร์ (Performance Overview — ระยะทาง, เวลา, Pace, Power & W/kg, รอบขา Cadence, EF, แคลอรี่, Aerobic/Anaerobic TE, TRIMP พร้อมแปลความหมายให้เห็นภาพว่าทำได้ดีจุดไหน)",
  "tacticsSection": "การบริหารแรง กลยุทธ์ และผลต่อโหลดสะสม (ความสม่ำเสมอของแรง, ผลต่อ ACWR/TSB, และแนะนำเวลาพักฟื้น 24-72 ชม. ที่เหมาะสมก่อนลงสนามหรือซ้อมหนักรอบถัดไป)",
  "nextDrill": "แผนพัฒนาต่อยอดและก้าวถัดไป 2-3 ข้อสั้นๆ แบบระบุตัวเลขชัดเจน (เช่น โซน HR เป้าหมายกี่ bpm, กี่นาที, และวิธีจัดสมดุลกับกีฬาอื่นที่เล่นประจำ)"
}`;

  const { apiKey: geminiKey, model: geminiModel } = getGeminiConfig();
  const { url: ollamaUrl, model: ollamaModel } = getOllamaConfig();
  let lastError = null;

  // ---- TIER 1: Google Gemini API (Primary) ----
  if (geminiKey) {
    const requiredKeys =
      mode === 'daily'
        ? ['verdict', 'status', 'load', 'plan', 'warning']
        : ['hrSection', 'perfSection', 'tacticsSection', 'nextDrill'];
    const responseSchema = {
      type: 'OBJECT',
      properties: Object.fromEntries(requiredKeys.map((k) => [k, { type: 'STRING' }])),
      required: requiredKeys
    };

    const gOut = await callGeminiGenerate({
      apiKey: geminiKey,
      model: geminiModel,
      timeoutMs: 18000,
      payload: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: {
          temperature: 0.45,
          maxOutputTokens: 1600,
          responseMimeType: 'application/json',
          responseSchema
        }
      }
    });

    if (gOut.ok) {
      try {
        const parsed = parseModelJson(gOut.text, mode);
        if (parsed) {
          return {
            provider: `google:${gOut.model}`,
            data: parsed
          };
        }
        lastError = 'gemini_invalid_json';
      } catch (err) {
        lastError = `gemini_json_parse:${err.message}`;
      }
    } else {
      lastError = gOut.error;
    }
    console.warn('Gemini failed:', lastError);
  }

  // ---- TIER 2: Local Ollama via Cloudflare Tunnel (Fallback) ----
  if (ollamaUrl) {
    try {
      const oRes = await fetch(`${ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(20000),
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          format: 'json',
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ]
        })
      });

      if (oRes.ok) {
        const oData = await oRes.json();
        const rawText = oData?.message?.content;
        const parsed = parseModelJson(rawText, mode);
        if (parsed) {
          return {
            provider: `ollama-cf:${ollamaModel}`,
            data: parsed
          };
        }
        lastError = 'ollama_invalid_json';
      } else {
        lastError = `ollama_http_${oRes.status}`;
      }
      console.warn('Ollama CF failed:', lastError);
    } catch (err) {
      lastError = err.message;
      console.warn('Ollama CF error:', err.message);
    }
  }

  // ---- TIER 3: Deterministic Rule-Based Fallback ----
  return {
    provider: 'rule-based-fallback',
    reason: !geminiKey && !ollamaUrl ? 'missing_api_key' : (lastError || 'provider_unavailable'),
    data: null
  };
}

function calcKarvonenSimple(athlete) {
  const rhr = Number(athlete?.resting_hr) || 55;
  const maxHr = Number(athlete?.max_hr) || 185;
  const hrr = Math.max(20, maxHr - rhr);
  return {
    z1: [Math.round(rhr + 0.5 * hrr), Math.round(rhr + 0.6 * hrr)],
    z2: [Math.round(rhr + 0.6 * hrr), Math.round(rhr + 0.7 * hrr)],
    z3: [Math.round(rhr + 0.7 * hrr), Math.round(rhr + 0.8 * hrr)],
    z4: [Math.round(rhr + 0.8 * hrr), Math.round(rhr + 0.9 * hrr)],
    z5: [Math.round(rhr + 0.9 * hrr), maxHr]
  };
}

/**
 * Smart Rule-Based Conversational Fallback (answers follow-up questions using the user's real telemetry)
 */
export function generateRuleBasedChatReply({ athlete, metrics, workout, pmc, recentWorkouts, message }) {
  const q = String(message || '').toLowerCase();
  const z = calcKarvonenSimple(athlete);
  const name = athlete?.name || 'นักกีฬา';
  const acwr = pmc?.acwr != null ? Number(pmc.acwr) : null;
  const tsb = pmc?.tsb != null ? Number(pmc.tsb) : 0;
  const ctl = pmc?.ctl != null ? Number(pmc.ctl) : 0;
  const atl = pmc?.atl != null ? Number(pmc.atl) : 0;
  const weight = Number(metrics?.weight_kg || athlete?.weight_kg || 60);

  if (/กิน|อาหาร|โปรตีน|คาร์บ|น้ำ|เกลือแร่|โภชนาการ|ฟื้นตัว|ฟื้นฟู|recovery/.test(q)) {
    const trimp = Number(workout?.trimp || 0);
    const proteinG = Math.round(weight * 1.6);
    const postCarbG = Math.round(weight * (trimp >= 120 ? 1.2 : 0.8));
    const postProtG = Math.round(weight * 0.35);
    return [
      `แผนฟื้นฟูและโภชนาการเฉพาะตัวของ ${name} (น้ำหนัก ${weight} กก.):`,
      `• หลังซ้อมภายใน 45 นาที: เติมคาร์บ ~${postCarbG} กรัม + โปรตีน ~${postProtG} กรัม และน้ำพร้อมเกลือแร่ 500–750 มล.`,
      `• เป้าโปรตีนทั้งวัน: ~${proteinG} กรัม/วัน เพื่อซ่อมแซมกล้ามเนื้อ`,
      `• การพักฟื้น: ${trimp >= 140 || (acwr && acwr > 1.5) ? 'งดซ้อมหนัก 48 ชม. ยืดน่อง/แฮมสตริง 10 นาที และนอนให้ได้ ≥ 7.5–8 ชม.' : 'ยืดเหยียดคูลดาวน์ 10 นาที วันถัดไปเน้น Zone 2 เบาๆ เพื่อช่วยระบายกรดแลคติก'}`
    ].join('\n');
  }

  if (/แบด|บอล|กีฬา|คอร์ท|ตี|เตะ|ไหวไหม/.test(q)) {
    if (acwr !== null && acwr > 1.5) {
      return `จากข้อมูลล่าสุดของ ${name}: ACWR อยู่ที่ ${acwr.toFixed(2)} (CTL ${ctl} / ATL ${atl}, TSB ${tsb}) ซึ่งเกินโซนปลอดภัย 1.30 — แนะนำ "งดเกมหนัก/สปรินต์" วันนี้ก่อนครับ ถ้าจำเป็นต้องลงคอร์ทให้เล่นแค่คุมจังหวะแบบไม่กระชากสุดตัว คุม HR เฉลี่ยไม่เกิน Z2–Z3 (${z.z2[1]}–${z.z3[0]} bpm) ไม่เกิน 45 นาที`;
    }
    if (acwr !== null && acwr > 1.3) {
      return `${name} มี ACWR ${acwr.toFixed(2)} (เริ่มตึง) — ลงตี/เล่นได้แต่ลดความหนักลง 30% เน้นเกมคู่ คุม HR ไม่แช่ Z4 (${z.z4[0]}+ bpm) และคูลดาวน์ยืดขาอย่างน้อย 10 นาทีหลังจบครับ`;
    }
    return `${name} โหลดสะสมอยู่ในเกณฑ์พร้อม (${acwr !== null ? `ACWR ${acwr.toFixed(2)}` : 'กำลังเก็บฐาน'}, TSB ${tsb}) — สามารถลงคอร์ทได้ครับ วอร์มอัพให้ HR แตะ Z2 (${z.z2[0]}–${z.z2[1]} bpm) 10 นาทีก่อนเล่นจริง`;
  }

  if (/acwr|โหลด|บาดเจ็บ|เสี่ยง|ctl|atl|tsb/.test(q)) {
    const status =
      acwr === null ? 'ยังอยู่ในช่วงเก็บฐานข้อมูล' :
      acwr > 1.5 ? 'โซนเสี่ยงสูง (>1.50)' :
      acwr > 1.3 ? 'โซนเฝ้าระวัง (1.30–1.50)' :
      acwr >= 0.8 ? 'Sweet Spot (0.80–1.30)' : 'Underload (<0.80)';
    return [
      `สถานะโหลดของ ${name}: ACWR ${acwr !== null ? acwr.toFixed(2) : '-'} (${status}) | CTL ${ctl} | ATL ${atl} | TSB ${tsb > 0 ? '+' : ''}${tsb}`,
      acwr !== null && acwr > 1.3
        ? `• วิธีลด ACWR ให้ปลอดภัย: ลด TRIMP รายวันลง 40–50% เป็นเวลา 2–3 วัน (พักเต็มวัน 1 วัน + เดินหรือ Easy Z1–Z2 < ${z.z2[1]} bpm) เพื่อกด ATL ลงโดยไม่เสียฐาน CTL`
        : `• โหลดอยู่ในกรอบดี สามารถเพิ่มปริมาณซ้อมได้ไม่เกิน 10% ต่อสัปดาห์`
    ].join('\n');
  }

  if (/hr|หัวใจ|โซน|zone|สูง|ต่ำ|เหนื่อย/.test(q)) {
    const woLine = workout
      ? `• เซสชัน "${workout.title || workout.sport_type}": Avg HR ${workout.avg_hr} bpm${workout.max_hr ? ` / Max ${workout.max_hr} bpm` : ''} (TRIMP ${workout.trimp})`
      : '';
    return [
      `โซนหัวใจ Karvonen เฉพาะตัวของ ${name} (RHR ${athlete?.resting_hr || 55} / Max ${athlete?.max_hr || 185}):`,
      `• Z1 Recovery: ${z.z1[0]}–${z.z1[1]} | Z2 Aerobic: ${z.z2[0]}–${z.z2[1]} | Z3 Tempo: ${z.z3[0]}–${z.z3[1]} | Z4 Anaerobic: ${z.z4[0]}–${z.z4[1]} | Z5 VO2Max: ${z.z5[0]}–${z.z5[1]} bpm`,
      woLine,
      `• แนะนำ: สัดส่วนซ้อม 80% ควรคุมให้อยู่ใน Z2 (${z.z2[0]}–${z.z2[1]} bpm) เพื่อขยายความอึดและลด HR ที่ความเร็วเดิม`
    ].filter(Boolean).join('\n');
  }

  if (/สรุป|7 วัน|สัปดาห์|ฟอร์ม|แนวโน้ม/.test(q)) {
    const list = Array.isArray(recentWorkouts) ? recentWorkouts.slice(0, 7) : [];
    const totalTrimp = list.reduce((a, w) => a + (Number(w.trimp) || 0), 0).toFixed(1);
    const totalDist = list.reduce((a, w) => a + (Number(w.distance_km) || 0), 0).toFixed(1);
    return [
      `สรุปล่าสุดของ ${name} (${list.length} เซสชันล่าสุด):`,
      `• TRIMP รวม ${totalTrimp} | ระยะทางรวม ${totalDist} กม.`,
      `• ภาระสะสม: CTL ${ctl} / ATL ${atl} / TSB ${tsb > 0 ? '+' : ''}${tsb} / ACWR ${acwr !== null ? acwr.toFixed(2) : '-'}`,
      `• สุขภาพล่าสุด: ${metrics?.sleep_hours != null ? `นอน ${metrics.sleep_hours} ชม.` : 'ยังไม่มีข้อมูลการนอน'} | ${metrics?.hrv != null ? `HRV ${metrics.hrv} ms` : 'รอ HRV'} | ${metrics?.resting_hr != null ? `RHR ${metrics.resting_hr} bpm` : 'รอ RHR'}`
    ].join('\n');
  }

  // Default: next-session / tomorrow training plan tailored to this athlete
  const advice =
    (acwr !== null && acwr > 1.5) || tsb < -20
      ? `พักฟื้น 100% หรือเดิน/ยืดเหยียดเบาๆ ไม่เกิน 20 นาที (คุม HR < ${z.z1[1]} bpm) เพราะ ACWR (${acwr?.toFixed(2) ?? '-'}) / TSB (${tsb}) ล้าสะสมสูง`
      : (acwr !== null && acwr > 1.3) || tsb < -10
      ? `ซ้อมเบา Easy Run / ปั่นคุมโซน Z2 (${z.z2[0]}–${z.z2[1]} bpm) 30–40 นาที ห้ามแช่ Z4`
      : `ร่างกายรับโหลดได้ แนะนำ Easy Z2 (${z.z2[0]}–${z.z2[1]} bpm) 40–50 นาที หรือ Tempo Z3 (${z.z3[0]}–${z.z3[1]} bpm) 20–30 นาที`;

  return [
    `คำแนะนำเฉพาะตัวสำหรับ ${name}:`,
    `• แผนซ้อมถัดไป: ${advice}`,
    workout ? `• อ้างอิงจากเซสชัน "${workout.title || workout.sport_type}" (Avg HR ${workout.avg_hr} bpm, TRIMP ${workout.trimp})` : '',
    `• ข้อมูลปัจจุบัน: CTL ${ctl} / ATL ${atl} / TSB ${tsb} / ACWR ${acwr !== null ? acwr.toFixed(2) : '-'}`
  ].filter(Boolean).join('\n');
}

export async function runAiCoachChat({ athlete, metrics, workout, pmc, recentWorkouts, report, history, message }) {
  const z = calcKarvonenSimple(athlete);
  const athleteName = athlete?.name || 'นักกีฬา';
  const systemPrompt = `คุณคือโค้ชวิทยาศาสตร์การกีฬาส่วนตัวระดับมืออาชีพของ "${athleteName}"

สไตล์การตอบและการจัดรูปแบบ (สำคัญมาก — ตอบให้มีคุณภาพเหมือนโค้ชส่วนตัวมืออาชีพ):
1. **น้ำเสียง:** สุภาพ เป็นกันเอง กระตือรือร้นและจริงใจ ใช้คำลงท้าย "ครับ" เรียกชื่อนักกีฬาอย่างเป็นธรรมชาติ (เช่น คุณ${athleteName}) ไม่แข็งทื่อเป็นหุ่นยนต์
2. **การวิเคราะห์เชิงลึก:** อิงตัวเลขจริงของนักกีฬาคนนี้เท่านั้น (ห้ามแต่งตัวเลขที่ไม่มี) แต่ต้อง **อธิบายความหมายของตัวเลขให้เห็นภาพ** เปรียบเทียบให้เข้าใจง่าย (เช่น โซนหัวใจ Aerobic vs Anaerobic, Running Economy, Power-to-Weight W/kg, Cardiac Drift, การฟื้นตัวของหัวใจ, หรือการเชื่อมโยงกับกีฬาหลักที่เล่น เช่น แบดมินตัน/ฟุตบอล/วิ่ง)
3. **โครงสร้าง Markdown ที่อ่านง่ายชัดเจน:**
   - เกริ่นภาพรวมสั้นๆ 1-2 ประโยคที่ตรงประเด็น
   - แบ่งหัวข้อด้วย \`### หัวข้อ\`
   - ใช้ **ตัวหนา** เน้นหัวข้อย่อยและตัวเลขสำคัญ
   - ใช้รายการ bullet (\`- **หัวข้อ:** อธิบาย...\`) หรือข้อ \`1.\`, \`2.\` สำหรับกฎเหล็ก/แนวทางปฏิบัติ
   - เมื่อต้องสรุปสถิติหลายค่า เปรียบเทียบโซน หรือจัดตารางซ้อมรายสัปดาห์ ให้สร้าง **ตาราง Markdown** (\`| หัวข้อ | ค่าที่วัดได้ | ความหมาย / ข้อสังเกต |\` หรือ \`| วัน | กิจกรรมแนะนำ | เป้าหมายหัวใจ (HR) | ระยะเวลา |\`)
4. **ปิดท้ายเชิงรุก:** จบคำตอบด้วยคำถามต่อยอดสั้นๆ 1 ประโยคที่ช่วยให้วางแผนต่อได้จริง (เช่น ถามเรื่องเป้าหมายเรซถัดไป หรือตารางวันเล่นกีฬาประจำสัปดาห์)

ข้อมูลโปรไฟล์นักกีฬา: ${JSON.stringify({
    name: athlete?.name,
    sex: athlete?.sex,
    weight_kg: athlete?.weight_kg,
    max_hr: athlete?.max_hr,
    resting_hr: athlete?.resting_hr,
    hrv_baseline: athlete?.hrv_baseline,
    karvonen_zones_bpm: z
  })}
ค่าสุขภาพล่าสุด: ${JSON.stringify(metrics || null)}
ภาระสะสม (PMC/ACWR): ${JSON.stringify(pmc || null)}
${workout ? `Workout ที่กำลังวิเคราะห์อยู่: ${JSON.stringify(workout)}` : ''}
${report ? `บทวิเคราะห์ก่อนหน้า: ${JSON.stringify(report)}` : ''}
${Array.isArray(recentWorkouts) && recentWorkouts.length ? `ประวัติซ้อมล่าสุด (${recentWorkouts.length} รายการ): ${JSON.stringify(recentWorkouts.slice(0, 10).map((w) => ({ date: w.workout_date, sport: w.sport_type, title: w.title, dur_min: w.duration_min, dist_km: w.distance_km, avg_hr: w.avg_hr, max_hr: w.max_hr, avg_power: w.avg_power, cadence: w.cadence, trimp: w.trimp })))}` : ''}`;

  const safeHistory = Array.isArray(history)
    ? history
        .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string' && h.content.trim())
        .slice(-10)
    : [];

  const { apiKey: geminiKey, model: geminiModel } = getGeminiConfig();
  const { url: ollamaUrl, model: ollamaModel } = getOllamaConfig();
  let lastError = null;

  // ---- TIER 1: Google Gemini Multi-Turn Chat ----
  if (geminiKey) {
    const contents = [
      ...safeHistory.map((h) => ({
        role: h.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: h.content.trim() }]
      })),
      { role: 'user', parts: [{ text: String(message || '').trim() }] }
    ];

    const gOut = await callGeminiGenerate({
      apiKey: geminiKey,
      model: geminiModel,
      timeoutMs: 22000,
      payload: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.5, maxOutputTokens: 2048 }
      }
    });

    if (gOut.ok && gOut.text.trim()) {
      return { provider: `google:${gOut.model}`, reply: gOut.text.trim() };
    }
    lastError = gOut.error || 'gemini_empty_reply';
  }

  // ---- TIER 2: Local Ollama via Cloudflare Tunnel ----
  if (ollamaUrl) {
    try {
      const oRes = await fetch(`${ollamaUrl}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(22000),
        body: JSON.stringify({
          model: ollamaModel,
          stream: false,
          messages: [
            { role: 'system', content: systemPrompt },
            ...safeHistory.map((h) => ({ role: h.role, content: h.content.trim() })),
            { role: 'user', content: String(message || '').trim() }
          ]
        })
      });

      if (oRes.ok) {
        const oData = await oRes.json();
        const reply = oData?.message?.content?.trim();
        if (reply) {
          return { provider: `ollama-cf:${ollamaModel}`, reply };
        }
        lastError = 'ollama_empty_reply';
      } else {
        lastError = `ollama_http_${oRes.status}`;
      }
    } catch (err) {
      lastError = err.message;
    }
  }

  // ---- TIER 3: Smart Rule-Based Sports Coach Reply (Always works!) ----
  return {
    provider: 'rule-based-coach',
    reason: !geminiKey && !ollamaUrl ? 'missing_api_key' : (lastError || 'provider_unavailable'),
    reply: generateRuleBasedChatReply({ athlete, metrics, workout, pmc, recentWorkouts, message })
  };
}
