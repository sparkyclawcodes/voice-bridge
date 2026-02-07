/**
 * Voice Bridge Server
 *
 * WebSocket server that handles:
 *   Client mic audio (PCM) → listen (STT) → OpenClaw (LLM) → speak (TTS) → Client playback
 */

const PORT = 3000;

interface Session {
  sessionId: string;
  sttBuffer: Buffer[];
  processing: boolean;
  history: Array<{ role: "user" | "agent"; text: string }>;
}

const sessions = new Map<string, Session>();

/** Send text to OpenClaw agent, return response text */
async function askAgent(
  text: string,
  sessionId: string,
): Promise<string> {
  const proc = Bun.spawn(
    [
      "openclaw",
      "agent",
      "--agent",
      "main",
      "--local",
      "--session-id",
      sessionId,
      "--message",
      text,
      "--json",
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

  const output = await new Response(proc.stdout).text();
  await proc.exited;

  try {
    const result = JSON.parse(output);
    return result.payloads?.[0]?.text ?? "I didn't get a response.";
  } catch {
    console.error("OpenClaw parse error:", output.slice(0, 200));
    return "Sorry, something went wrong.";
  }
}

/** Use Haiku to determine TTS voice style from conversation context */
async function getInstruct(
  history: Array<{ role: "user" | "agent"; text: string }>,
): Promise<string> {
  const recent = history.slice(-6);
  const context = recent
    .map((h) => `${h.role === "user" ? "User" : "Agent"}: ${h.text}`)
    .join("\n");

  const prompt = `Given this conversation, suggest a very short TTS voice style instruction (2-5 words) for how the agent's last response should sound. Examples: "warm and friendly", "excited and enthusiastic", "calm and reassuring", "playful", "serious and concerned". Just output the instruction, nothing else.\n\n${context}`;

  const proc = Bun.spawn(["claude", "-p", "--model", "haiku"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  proc.stdin!.write(prompt);
  proc.stdin!.end();

  const output = await new Response(proc.stdout).text();
  await proc.exited;

  return output.trim().replace(/^["']|["']$/g, "");
}

/** Send text to speak server via REST, get full WAV back */
async function textToSpeech(
  text: string,
  instruct: string,
  clientWs: any,
): Promise<void> {
  const response = await fetch("http://localhost:9800/generate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text,
      voice: "Vivian",
      language: "English",
      instruct,
    }),
  });

  if (!response.ok) {
    throw new Error(`TTS failed: ${response.status} ${await response.text()}`);
  }

  const wavData = await response.arrayBuffer();
  console.log(`[TTS] Generated ${(wavData.byteLength / 1024).toFixed(1)}KB WAV, instruct="${instruct}"`);

  // Send full WAV to client as single binary message
  clientWs.send(JSON.stringify({ type: "audio_wav", size: wavData.byteLength }));
  clientWs.send(Buffer.from(wavData));
  clientWs.send(JSON.stringify({ type: "audio_done" }));
}

/** Process accumulated audio: STT → LLM → TTS */
async function processAudio(
  audioChunks: Buffer[],
  session: Session,
  clientWs: any,
): Promise<void> {
  if (audioChunks.length === 0) return;

  session.processing = true;
  clientWs.send(JSON.stringify({ type: "status", status: "transcribing" }));

  try {
    // Send raw PCM chunks to listen via WebSocket
    const transcript = await new Promise<string>((resolve, reject) => {
      const sttWs = new WebSocket("ws://localhost:9801/ws/stream");

      sttWs.onopen = () => {
        for (const chunk of audioChunks) {
          sttWs.send(chunk);
        }
        sttWs.send(JSON.stringify({ action: "done" }));
      };

      sttWs.onmessage = (event: MessageEvent) => {
        const data = JSON.parse(event.data as string);
        if (data.final) {
          sttWs.close();
          resolve(data.text?.trim() || "");
        }
      };

      sttWs.onerror = (err) => {
        reject(err);
      };
    });

    if (!transcript) {
      clientWs.send(JSON.stringify({ type: "status", status: "idle" }));
      session.processing = false;
      return;
    }

    console.log(`[STT] "${transcript}"`);
    clientWs.send(
      JSON.stringify({ type: "transcript", text: transcript }),
    );

    // Send to OpenClaw
    clientWs.send(JSON.stringify({ type: "status", status: "thinking" }));
    const agentResponse = await askAgent(transcript, session.sessionId);
    console.log(`[LLM] "${agentResponse}"`);
    clientWs.send(
      JSON.stringify({ type: "response", text: agentResponse }),
    );

    // Track conversation history
    session.history.push({ role: "user", text: transcript });
    session.history.push({ role: "agent", text: agentResponse });

    // Determine voice style from conversation context
    clientWs.send(JSON.stringify({ type: "status", status: "speaking" }));
    const instruct = await getInstruct(session.history);
    console.log(`[INSTRUCT] "${instruct}"`);

    // Generate speech
    await textToSpeech(agentResponse, instruct, clientWs);
  } catch (err) {
    console.error("Pipeline error:", err);
    clientWs.send(
      JSON.stringify({ type: "error", message: String(err) }),
    );
  }

  clientWs.send(JSON.stringify({ type: "status", status: "idle" }));
  session.processing = false;
}

// --- Server ---

const server = Bun.serve({
  port: PORT,
  async fetch(req, server) {
    const url = new URL(req.url);

    if (url.pathname === "/ws") {
      if (server.upgrade(req)) return undefined;
      return new Response("Upgrade failed", { status: 500 });
    }

    if (url.pathname === "/" || url.pathname === "/index.html") {
      return new Response(Bun.file("./public/index.html"), {
        headers: { "Content-Type": "text/html" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  websocket: {
    open(ws) {
      const sessionId = crypto.randomUUID();
      sessions.set(sessionId, {
        sessionId,
        sttBuffer: [],
        processing: false,
        history: [],
      });
      (ws as any)._sessionId = sessionId;
      ws.send(JSON.stringify({ type: "session", sessionId }));
      console.log(`[WS] Client connected, session ${sessionId}`);
    },

    message(ws, message) {
      const sessionId = (ws as any)._sessionId as string;
      const session = sessions.get(sessionId);
      if (!session) return;

      if (typeof message === "string") {
        try {
          const data = JSON.parse(message);
          if (data.action === "stop" && !session.processing) {
            // User released the button — process accumulated audio
            const chunks = [...session.sttBuffer];
            session.sttBuffer = [];
            processAudio(chunks, session, ws);
          }
        } catch {}
      } else {
        // Binary audio data — accumulate
        session.sttBuffer.push(Buffer.from(message as ArrayBuffer));
      }
    },

    close(ws) {
      const sessionId = (ws as any)._sessionId as string;
      sessions.delete(sessionId);
      console.log(`[WS] Client disconnected, session ${sessionId}`);
    },
  },
});

console.log(`Voice Bridge running on http://localhost:${PORT}`);
console.log(`Access via Tailnet: https://spark-db35.tail92852e.ts.net:${PORT}`);
