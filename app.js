const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json({ limit: "1mb" }));

// -------------------------
// CONFIG
// -------------------------
const OLLAMA_URL = process.env.OLLAMA_URL || "http://localhost:11434/api/generate";
const MODEL_NAME = process.env.MODEL_NAME || "qwen2"; // set to an installed ollama tag
const TEMPERATURE = 0.25;

// Weighted rubric
const REVIEW_DIMENSIONS = [
  { key: "problem_depth", label: "Problem Depth", weight: 0.2 },
  { key: "solution_strength", label: "Solution Strength", weight: 0.2 },
  { key: "innovation", label: "Innovation", weight: 0.25 },
  { key: "scalability", label: "Scalability", weight: 0.2 },
  { key: "commercialization", label: "Commercialization Clarity", weight: 0.15 },
];

// Completeness (does NOT change overall score; affects funding only)
const COMPLETENESS = {
  minWordsTotalForFunding: 100, // slightly less strict than 120
};

// 3-tier selection thresholds
const TIERS = {
  // Mandatory startup eligibility
  minInnovation: 5.0,
  minScalability: 5.0,

  // Funding (strict)
  minOverallForFunding: 7.5,
  minInnovationForFunding: 7.0,
  minScalabilityForFunding: 6.0,
  minQualifiersForFunding: 3,

  // Incubation (relaxed + still selective)
  minOverallForIncubation: 5.5,
  minQualifiersForIncubation: 1, // ✅ relaxed
};

const QUALIFIERS = [
  "technology_leverage",
  "non_linear_scalability",
  "large_addressable_market",
  "defensibility_moat",
  "clear_monetization",
];

// Fast pre-filter keywords (kept conservative)
const TRADITIONAL_KEYWORDS = [
  "kirana",
  "grocery",
  "general store",
  "restaurant",
  "cafe",
  "dhaba",
  "salon",
  "parlour",
  "boutique",
  "coaching",
  "tuition",
  "beauty",
  "gym",
  "real estate",
  "broker",
  "property dealer",
  "trading",
  "distributor",
  "distribution",
  "reseller",
  "reselling",
  "wholesale",
  "retail",
  "franchise",
  "commission",
  "agent",
  "agency",
  "transport",
  "fleet",
  "construction",
  "hardware shop",
  "medical store",
  "pharmacy",
  "dairy",
  "milk booth",
];

const STARTUP_TECH_SIGNALS = [
  "saas",
  "platform",
  "api",
  "automation",
  "ai",
  "ml",
  "machine learning",
  "computer vision",
  "nlp",
  "llm",
  "data",
  "analytics",
  "workflow",
  "marketplace",
  "subscription",
  "recurring",
  "multi-tenant",
  "cloud",
  "integration",
  "iot",
  "embedded",
  "algorithm",
  "model",
  "proprietary",
  "patent",
];

const HYPERLOCAL_SIGNALS = [
  "only in my city",
  "local area",
  "nearby",
  "in my district",
  "in my village",
  "patna only",
  "one shop",
  "single outlet",
];

// -------------------------
// UTIL
// -------------------------
function safeLower(s) {
  return typeof s === "string" ? s.toLowerCase() : "";
}

function wordCount(text) {
  const t = (text || "").trim();
  if (!t) return 0;
  return t.split(/\s+/).filter(Boolean).length;
}

// sbNo = registration number (alphanumeric). Allow letters, digits, dash, underscore; 4..60 chars.
function parseSbNo(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z0-9_-]{4,60}$/.test(trimmed)) return trimmed;
  return null;
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((x) => typeof x === "string")
    .map((x) => x.trim())
    .filter(Boolean);
}

function clampScore(x) {
  const n = Number(x);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(10, Math.round(n * 10) / 10));
}

function computeWeightedOverall(ratings) {
  let totalWeight = 0;
  let weighted = 0;
  for (const dim of REVIEW_DIMENSIONS) {
    const r = ratings.find((x) => x.criterion_key === dim.key);
    const score = r ? Number(r.score) || 0 : 0;
    weighted += score * dim.weight;
    totalWeight += dim.weight;
  }
  if (!totalWeight) return 0;
  return Math.round((weighted / totalWeight) * 10) / 10;
}

function getScore(ratings, key) {
  return Number(ratings.find((r) => r.criterion_key === key)?.score ?? 0);
}

function buildApplicantText(answers) {
  const p = answers.problem_statement || "";
  const s = answers.solution || "";
  const i = answers.innovation || "";
  const t = answers.target_market || "";
  return [
    `Problem Statement:\n${p}`,
    `Solution:\n${s}`,
    `Innovation:\n${i}`,
    `Target Market:\n${t}`,
  ].join("\n\n");
}

/**
 * Conservative pre-filter: reject obvious traditional businesses ONLY if tech signals are absent.
 */
function preFilterTraditional(applicantText) {
  const text = safeLower(applicantText);

  const hitsTraditional = TRADITIONAL_KEYWORDS.filter((k) => text.includes(k));
  const hitsTech = STARTUP_TECH_SIGNALS.filter((k) => text.includes(k));
  const hitsHyperlocal = HYPERLOCAL_SIGNALS.filter((k) => text.includes(k));

  const reasons = [];

  if (hitsTraditional.length >= 2 && hitsTech.length === 0) {
    reasons.push(`Traditional keywords detected: ${hitsTraditional.slice(0, 8).join(", ")}`);
  }
  if (hitsHyperlocal.length >= 1 && hitsTech.length === 0) {
    reasons.push("Hyperlocal market signals with no explicit tech leverage.");
  }

  return { hardReject: reasons.length > 0, reasons, debug: { hitsTraditional, hitsTech, hitsHyperlocal } };
}

// -------------------------
// PROMPT (LESS STRICT, STILL CONTROLLED)
// -------------------------
const rubricLines = REVIEW_DIMENSIONS.map(
  (d, idx) => `${idx + 1}. ${d.key} (${d.label}): score 0-10 with a short reason.`
).join("\n");

const REVIEW_SYSTEM_PROMPT = `You are evaluating applications for a government startup program.

You will receive 4 answers:
1) Problem Statement
2) Solution
3) Innovation
4) Target Market

Your job:
- Decide if this is more like a "startup" or a "traditional" business.
- Score each rubric criterion 0-10 (be realistic; do not invent missing facts).
- Mark 5 startup qualifiers as true/false based only on what is explicitly written.

Definitions (simple):
- "startup": innovation-driven with potential to scale beyond one locality and grow faster than headcount.
- "traditional": local shop/service/trading/reselling/brokerage or manpower-linear business with limited differentiation.

Important rules:
- Innovation and Scalability are mandatory for startup eligibility.
  If Innovation < 5 OR Scalability < 5, set business_type = "traditional".
- If details are missing (pricing, buyer, rollout plan, proof, constraints), reduce scores and list missing points in risks_and_gaps.

Rubric (output in this order):
${rubricLines}

Startup qualifiers (output all):
- technology_leverage (explicit platform/software/AI/automation/data/IP OR clear engineered tech advantage)
- non_linear_scalability (revenue can scale faster than headcount)
- large_addressable_market (multi-district/state/national/global)
- defensibility_moat (data/IP/network effects/switching costs)
- clear_monetization (who pays + how revenue works)

Output rules:
- Return ONLY valid JSON (no markdown, no extra text).
- Use EXACT JSON shape:
{
  "sb_no": string,
  "business_type": "startup" | "traditional",
  "ratings": [
    { "criterion_key": string, "criterion_label": string, "score": number, "reason": string }
  ],
  "startup_qualifiers": {
    "technology_leverage": boolean,
    "non_linear_scalability": boolean,
    "large_addressable_market": boolean,
    "defensibility_moat": boolean,
    "clear_monetization": boolean
  },
  "strengths": [string],
  "risks_and_gaps": [string],
  "commercialization_path": [string],
  "summary": string
}

Constraints:
- ratings must include EACH criterion exactly once, in the rubric order.
- reason max 30 words.
- sb_no must match the sb Number in the prompt exactly.
`;

// -------------------------
// Robust JSON parse
// -------------------------
function tryParseJson(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch {}

  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) {
    const candidate = trimmed.slice(first, last + 1);
    try {
      return JSON.parse(candidate);
    } catch {}
  }
  return null;
}

// -------------------------
// Normalization helpers (more tolerant key matching)
// -------------------------
function normalizeCriterionKey(raw) {
  const s = String(raw || "").toLowerCase().trim();
  if (!s) return null;

  // direct keys
  if (s === "problem_depth") return "problem_depth";
  if (s === "solution_strength") return "solution_strength";
  if (s === "innovation") return "innovation";
  if (s === "scalability") return "scalability";
  if (s === "commercialization") return "commercialization";

  // label-ish matches
  if (s.includes("problem")) return "problem_depth";
  if (s.includes("solution")) return "solution_strength";
  if (s.includes("innov")) return "innovation";
  if (s.includes("scale")) return "scalability";
  if (s.includes("commercial") || s.includes("monet")) return "commercialization";

  return null;
}

function normalizeRatings(parsed) {
  const src = isPlainObject(parsed) ? parsed : {};
  const arr = Array.isArray(src.ratings) ? src.ratings : [];

  const foundByKey = new Map();
  for (const item of arr) {
    if (!isPlainObject(item)) continue;
    const k = normalizeCriterionKey(item.criterion_key || item.key || item.criterion_label || item.label);
    if (!k) continue;
    if (foundByKey.has(k)) continue;
    foundByKey.set(k, item);
  }

  const out = [];
  for (const dim of REVIEW_DIMENSIONS) {
    const found = foundByKey.get(dim.key);
    const score = found ? clampScore(found.score) : 0;
    const reason =
      found && typeof found.reason === "string" && found.reason.trim()
        ? found.reason.trim().slice(0, 240)
        : "Insufficient detail in applicant answers.";
    out.push({
      criterion_key: dim.key,
      criterion_label: dim.label,
      score,
      reason,
    });
  }
  return out;
}

function normalizeQualifiers(parsed) {
  const src = isPlainObject(parsed) ? parsed : {};
  const q = isPlainObject(src.startup_qualifiers) ? src.startup_qualifiers : {};
  const norm = {};
  for (const k of QUALIFIERS) norm[k] = Boolean(q[k]);
  return norm;
}

function enforceVerdict({ sbNo, applicantText, parsed, rawResponse }) {
  const ratings = normalizeRatings(parsed);
  const qualifiers = normalizeQualifiers(parsed);

  const innovation = getScore(ratings, "innovation");
  const scalability = getScore(ratings, "scalability");
  const overall = computeWeightedOverall(ratings);

  const totalWords = wordCount(applicantText);
  const underSpecified = totalWords < COMPLETENESS.minWordsTotalForFunding;

  const enforceNotes = [];
  if (underSpecified) {
    enforceNotes.push(`Under-specified answers (total words: ${totalWords}). Funding may require clearer pricing, buyer, rollout and unit economics.`);
  }

  const qualifierCount = QUALIFIERS.reduce((n, k) => n + (qualifiers[k] ? 1 : 0), 0);

  // Startup eligibility
  let businessType = "startup";
  if (innovation < TIERS.minInnovation) {
    businessType = "traditional";
    enforceNotes.push(`Forced traditional: innovation < ${TIERS.minInnovation}.`);
  }
  if (scalability < TIERS.minScalability) {
    businessType = "traditional";
    enforceNotes.push(`Forced traditional: scalability < ${TIERS.minScalability}.`);
  }

  // Decision tiers
  let decision = "reject";
  if (businessType === "startup") {
    const fundingEligible =
      overall >= TIERS.minOverallForFunding &&
      innovation >= TIERS.minInnovationForFunding &&
      scalability >= TIERS.minScalabilityForFunding &&
      qualifierCount >= TIERS.minQualifiersForFunding;

    const incubationEligible =
      overall >= TIERS.minOverallForIncubation &&
      qualifierCount >= TIERS.minQualifiersForIncubation;

    if (fundingEligible) {
      decision = underSpecified ? "fit_for_incubation" : "fit_for_funding";
      if (underSpecified) enforceNotes.push("Downgraded to incubation due to missing commercial detail required for funding.");
    } else if (incubationEligible) {
      decision = "fit_for_incubation";
    } else {
      decision = "reject";
      enforceNotes.push(`Rejected: startup-eligible but not strong enough for funding/incubation (overall=${overall}, qualifiers=${qualifierCount}).`);
    }
  } else {
    decision = "reject";
  }

  const strengths = normalizeStringArray(parsed?.strengths);
  const risks = normalizeStringArray(parsed?.risks_and_gaps);
  const commercialization_path = normalizeStringArray(parsed?.commercialization_path);

  if (enforceNotes.length) risks.unshift(...enforceNotes);

  const summary =
    typeof parsed?.summary === "string" && parsed.summary.trim()
      ? parsed.summary.trim()
      : typeof rawResponse === "string" && rawResponse.trim()
      ? rawResponse.trim()
      : "No summary generated.";

  return {
    sb_no: sbNo,
    business_type: businessType,
    decision,
    overall_score: overall,
    innovation_score: innovation,
    scalability_score: scalability,
    qualifier_count: qualifierCount,
    under_specified: underSpecified,
    startup_qualifiers: qualifiers,
    ratings,
    strengths,
    risks_and_gaps: risks,
    commercialization_path,
    summary,
  };
}

function buildPrompt({ sbNo, answers }) {
  return `sb Number: ${sbNo}

Evaluate the applicant based ONLY on these answers:

Problem Statement:
${answers.problem_statement}

Solution:
${answers.solution}

Innovation:
${answers.innovation}

Target Market:
${answers.target_market}
`;
}

// -------------------------
// ROUTES
// -------------------------
app.get("/", (req, res) => {
  res.send("Startup Bihar selection server is live.");
});

app.post("/prompt", async (req, res) => {
  try {
    const sbNo = parseSbNo(req.body.sbNo);
    const answers = req.body.answers;
    console.log("sbNo: ", sbNo, "\nPrompt: ", answers)

    if (!sbNo) {
      return res.status(400).json({
        message: "sbNo (registration number) is required and must be alphanumeric (A-Z, 0-9, _ , -).",
      });
    }
    if (!isPlainObject(answers)) {
      return res.status(400).json({ message: "answers object is required." });
    }

    const required = ["problem_statement", "solution", "innovation", "target_market"];
    for (const k of required) {
      if (typeof answers[k] !== "string" || !answers[k].trim()) {
        return res.status(400).json({ message: `answers.${k} is required.` });
      }
    }

    const applicantText = buildApplicantText(answers);

    // PRE-FILTER (traditional only if no tech)
    const pre = preFilterTraditional(applicantText);
    if (pre.hardReject) {
      const response = {
        sb_no: sbNo,
        business_type: "traditional",
        decision: "reject",
        overall_score: 0,
        innovation_score: 0,
        scalability_score: 0,
        qualifier_count: 0,
        under_specified: true,
        startup_qualifiers: {
          technology_leverage: false,
          non_linear_scalability: false,
          large_addressable_market: false,
          defensibility_moat: false,
          clear_monetization: false,
        },
        ratings: REVIEW_DIMENSIONS.map((d) => ({
          criterion_key: d.key,
          criterion_label: d.label,
          score: 0,
          reason: "Rejected by pre-filter (traditional business signals; no explicit tech leverage).",
        })),
        strengths: [],
        risks_and_gaps: [
          "Rejected by pre-filter as traditional business (not eligible for incubation).",
          ...pre.reasons,
        ],
        commercialization_path: [],
        summary: "Rejected before LLM scoring due to strong traditional-business indicators without explicit tech leverage.",
      };

      return res.json({
        model: "prefilter",
        sb_no: sbNo,
        response,
        debug: { prefilter: pre.debug },
      });
    }

    // LLM call
    const payload = {
      model: MODEL_NAME,
      system: REVIEW_SYSTEM_PROMPT,
      prompt: buildPrompt({ sbNo, answers }),
      stream: false,
      format: "json",
      options: { temperature: TEMPERATURE },
    };

    const llmResponse = await fetch(OLLAMA_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    
    if (!llmResponse.ok) {
      const errText = await llmResponse.text();
      throw new Error(`LLM API ${llmResponse.status}: ${errText}`);
    }

    const llmData = await llmResponse.json();
    const parsed = tryParseJson(llmData.response);

    const enforced = enforceVerdict({
      sbNo,
      applicantText,
      parsed: isPlainObject(parsed) ? parsed : {},
      rawResponse: llmData.response,
    });

    console.log(JSON.parse(llmData.response))


    res.json({
      model: llmData.model,
      sb_no: sbNo,
      response: enforced,
      total_duration: llmData.total_duration,
    });
  } catch (error) {
    console.error("Request failed:", error);
    res.status(500).json({
      message: "Failed to process startup selection request.",
      error: String(error?.message || error),
    });
  }
});

// -------------------------
const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server running on port ${PORT}`);
});
server.timeout = 0;