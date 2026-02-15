const express = require("express");
const cors = require("cors");

const app = express();

app.use(cors());
app.use(express.json());

// Add or remove criteria from this array to evolve the scoring rubric.
const REVIEW_DIMENSIONS = [
  {
    key: "feasibility",
    label: "Feasibility",
    description: "Practicality with current technology, resources, and execution constraints.",
  },
  {
    key: "maturity",
    label: "Maturity",
    description: "How well-developed and implementation-ready the idea appears.",
  },
  {
    key: "commercialization_capability",
    label: "Commercialization Capability",
    description: "Ability to reach paying customers and become a sustainable business.",
  },
  {
    key: "novelty",
    label: "Novelty",
    description: "Differentiation and originality compared to common alternatives.",
  },
];

const rubricLineItems = REVIEW_DIMENSIONS.map(
  (dimension, idx) =>
    `${idx + 1}. ${dimension.key} (${dimension.label}): ${dimension.description}`
).join("\n");

const REVIEWER_SYSTEM_PROMPT = `You are an expert reviewer of short business/comprehension writeups.

Task:
- Review the user's text (typically around 200 words).
- Rate every rubric criterion from 0 to 10.
- Be critical, concrete, and commercially grounded.
- Classify the business as either "startup" or "traditional" (no score for this).

Scoring scale:
- 0-3: weak
- 4-6: moderate
- 7-8: strong
- 9-10: exceptional

Rubric criteria (score all):
${rubricLineItems}

Output rules:
- Return only valid JSON. No markdown, no extra text.
- Use this JSON shape exactly:
{
  "sv_no": string,
  "overall_score": number,
  "business_type": "traditional" | "startup",
  "ratings": [
    {
      "criterion_label": string,
      "score": number,
      "reason": string
    }
  ],
  "strengths": [string],
  "risks_and_gaps": [string],
  "commercialization_path": [string],
  "summary": string
}

Hard constraints:
- Include every criterion listed above exactly once in ratings, in the same order.
- Keep each reason concise (max 35 words).
- Compute overall_score as the average of all criterion scores, rounded to 1 decimal.
- Set sv_no exactly to the SV number provided in the prompt.
- business_type must be only "startup" or "traditional".
- If input is far from ~200 words, still evaluate and mention that limitation under risks_and_gaps.`;

function buildReviewerPrompt(userText, svNo) {
  return `SV Number: ${svNo}\n\nReview and score the following comprehension text.\n\nText:\n"""${userText}"""`;
}

function tryParseJson(raw) {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw !== "string") return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  try {
    return JSON.parse(trimmed);
  } catch (err) {
    void err;
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const candidate = trimmed.slice(firstBrace, lastBrace + 1);
    try {
      return JSON.parse(candidate);
    } catch (err) {
      void err;
    }
  }

  return null;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseSvNo(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function normalizeBusinessType(value) {
  if (typeof value !== "string") return "traditional";
  const normalized = value.trim().toLowerCase();
  if (normalized.includes("startup")) return "startup";
  if (normalized.includes("traditional")) return "traditional";
  return "traditional";
}

function normalizeCriterionKey(rawKey) {
  if (typeof rawKey !== "string") return null;
  const normalized = rawKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");

  if (!normalized) return null;
  if (normalized.includes("feasibility")) return "feasibility";
  if (normalized.includes("maturity")) return "maturity";
  if (normalized.includes("novelty") || normalized.includes("innovation")) return "novelty";
  if (normalized.includes("commercial")) return "commercialization_capability";
  return null;
}

function parseScoreValue(rawScore) {
  if (typeof rawScore === "number" && Number.isFinite(rawScore)) {
    return Math.max(0, Math.min(10, Math.round(rawScore * 10) / 10));
  }

  if (typeof rawScore === "string") {
    const match = rawScore.match(/-?\d+(\.\d+)?/);
    if (!match) return null;
    const num = Number(match[0]);
    if (!Number.isFinite(num)) return null;
    return Math.max(0, Math.min(10, Math.round(num * 10) / 10));
  }

  return null;
}

function toRatingCandidateArray(ratings, source) {
  const fromRatings =
    Array.isArray(ratings)
      ? ratings
      : isPlainObject(ratings)
      ? Object.entries(ratings).map(([key, value]) =>
          isPlainObject(value)
            ? { criterion_key: key, ...value }
            : { criterion_key: key, score: value }
        )
      : [];

  const fromTopLevel = isPlainObject(source)
    ? Object.entries(source)
        .filter(([key]) => normalizeCriterionKey(key))
        .map(([key, value]) =>
          isPlainObject(value)
            ? { criterion_key: key, ...value }
            : { criterion_key: key, score: value }
        )
    : [];

  return [...fromRatings, ...fromTopLevel];
}

function normalizeRatings(ratings, source) {
  const allowed = new Map(REVIEW_DIMENSIONS.map((dimension) => [dimension.key, dimension]));
  const ratingCandidates = toRatingCandidateArray(ratings, source);
  const seen = new Set();
  const byKey = [];

  for (const item of ratingCandidates) {
    if (!isPlainObject(item)) continue;

    const rawKey =
      item.criterion_key ??
      item.key ??
      item.criterion ??
      item.criterion_label ??
      item.label ??
      item.name ??
      item.dimension ??
      item.metric ??
      item.aspect;

    const key = normalizeCriterionKey(rawKey);
    if (!key) continue;
    if (!allowed.has(key) || seen.has(key)) continue;

    const criterion = allowed.get(key);
    const safeScore = parseScoreValue(item.score ?? item.rating ?? item.value ?? item.points);

    byKey.push({
      _criterion_key: key,
      criterion_label: criterion.label,
      score: safeScore == null ? 0 : safeScore,
      reason:
        typeof (item.reason ?? item.justification ?? item.rationale ?? item.comment ?? item.explanation) === "string" &&
        String(item.reason ?? item.justification ?? item.rationale ?? item.comment ?? item.explanation).trim()
          ? String(item.reason ?? item.justification ?? item.rationale ?? item.comment ?? item.explanation).trim()
          : "Insufficient supporting detail provided.",
    });
    seen.add(key);
  }

  // Ensure every criterion exists exactly once and is returned in configured order.
  return REVIEW_DIMENSIONS.map((criterion) => {
    const matched = byKey.find((rating) => rating._criterion_key === criterion.key);
    if (matched) {
      return {
        criterion_label: matched.criterion_label,
        score: matched.score,
        reason: matched.reason,
      };
    }

    return {
      criterion_label: criterion.label,
      score: 0,
      reason: "No score provided by model.",
    };
  });
}

function calculateOverallScore(ratings) {
  if (!Array.isArray(ratings) || ratings.length === 0) return 0;
  const total = ratings.reduce((sum, item) => sum + (Number(item.score) || 0), 0);
  return Math.round((total / ratings.length) * 10) / 10;
}

function normalizeReviewerResponse(parsedResponse, rawResponse, svNo) {
  const source = isPlainObject(parsedResponse) ? parsedResponse : {};
  const ratings = normalizeRatings(source.ratings, source);

  return {
    sv_no: svNo,
    overall_score: calculateOverallScore(ratings),
    business_type: normalizeBusinessType(source.business_type),
    ratings,
    strengths: normalizeStringArray(source.strengths),
    risks_and_gaps: normalizeStringArray(source.risks_and_gaps),
    commercialization_path: normalizeStringArray(source.commercialization_path),
    summary:
      typeof source.summary === "string" && source.summary.trim()
        ? source.summary.trim()
        : typeof rawResponse === "string" && rawResponse.trim()
        ? rawResponse.trim()
        : "No summary generated.",
  };
}

app.get("/", (req, res) => {
  res.send("Mac mini server is live and accessible from the internet!");
});


app.post("/prompt", async (req, res) => {
  try {
    const userPrompt = typeof req.body.givePrompt === "string" ? req.body.givePrompt.trim() : "";
    const svNo = parseSvNo(req.body.svNo);
    if (!userPrompt) {
      return res.status(400).json({ message: "Prompt is required." });
    }
    if (!svNo) {
      return res.status(400).json({ message: "svNo is required and must be numeric." });
    }

    console.log("Prompt received:", { svNo, promptPreview: userPrompt.slice(0, 120) });

    const llmResponse = await fetch("http://localhost:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen2",
        system: REVIEWER_SYSTEM_PROMPT,
        prompt: buildReviewerPrompt(userPrompt, svNo),
        stream: false,
        format: "json",
        options: {
          temperature: 0.2,
        },
      }),
    });

    if (!llmResponse.ok) {
      const errText = await llmResponse.text();
      throw new Error(`LLM API ${llmResponse.status}: ${errText}`);
    }

    const llmData = await llmResponse.json();
    const parsedResponse = tryParseJson(llmData.response);
    const formattedResponse = normalizeReviewerResponse(parsedResponse, llmData.response, svNo);

    res.json({
      model: llmData.model,
      thinking: llmData.thinking,
      sv_no: svNo,
      response: formattedResponse,
      total_duration: llmData.total_duration,
    });

    console.log("RESPONSE:", llmData.response);
  } catch (error) {
    console.error("LLM request failed:", error);
    res.status(500).json({ message: "Failed to get response from LLM" });
  }
});

const server = app.listen(3000, "0.0.0.0", () => {
  console.log("Server running on port 3000 and accessible to other devices");
});

server.timeout = 0;
