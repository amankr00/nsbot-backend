const express = require("express");
const cors = require("cors");
const { marked } = require("marked");
const { JSDOM } = require("jsdom");
const createDOMPurify = require("dompurify");

const app = express();

app.use(cors());
app.use(express.json());

// Create DOMPurify instance for safe HTML
const window = new JSDOM("").window;
const DOMPurify = createDOMPurify(window);

app.get("/", (req, res) => {
  res.send("Mac mini server is live and accessible from the internet!");
});


app.post("/prompt", async (req, res) => {
  try {
    const userPrompt = req.body.givePrompt;
    console.log("Prompt received:", userPrompt);

  
    const llmResponse = await fetch("http://localhost:11434/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "qwen2",
        prompt: userPrompt,
        stream: false,
        format: 'json'
      }),
    });

    const llmData = await llmResponse.json();
    let formattedResponse = llmData.response || "";

    const html = marked.parse(formattedResponse);
    const safeHTML = DOMPurify.sanitize(html);

    // Minor formatting cleanup
    formattedResponse = safeHTML
      .replace(/<\/p>/g, "\n")
      .replace(/<\/li>/g, "\n");

    res.json({
      model: llmData.model,
      thinking: llmData.thinking,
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


