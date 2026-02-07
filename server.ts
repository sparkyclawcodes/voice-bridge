/**
 * Voice Bridge Server
 *
 * WebSocket server that handles:
 *   Client mic audio (PCM) → listen (STT) → OpenClaw (LLM) → speak (TTS) → Client playback
 */

const PORT = 3000;
const LISTEN_WS = "ws://localhost:9801/ws/stream";
const SPEAK_WS = "ws://localhost:9800/ws/stream";

interface Session {
  sessionId: string;
  sttBuffer: Buffer[];
  processing: boolean;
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

/** Send text to speak server, get PCM audio chunks back */
async function textToSpeech(
  text: string,
  clientWs: any,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(SPEAK_WS);

    ws.onopen = () => {
      ws.send(
        JSON.stringify({ text, voice: "Vivian", language: "English" }),
      );
    };

    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data === "string") {
        // JSON control message — done signal
        const data = JSON.parse(event.data);
        if (data.done) {
          // Signal client that audio is complete
          clientWs.send(JSON.stringify({ type: "audio_done" }));
          ws.close();
          resolve();
        }
      } else {
        // Binary PCM audio chunk — forward to client
        const buf =
          event.data instanceof ArrayBuffer
            ? event.data
            : event.data instanceof Blob
              ? null // handle below
              : (event.data as any).buffer;

        if (buf) {
          clientWs.send(
            JSON.stringify({ type: "audio_chunk", sampleRate: 24000 }),
          );
          clientWs.send(buf);
        }
      }
    };

    ws.onerror = (err) => {
      console.error("TTS WS error:", err);
      reject(err);
    };
  });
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

  // Combine chunks and send to listen for transcription
  const allAudio = Buffer.concat(audioChunks);

  // Use REST endpoint for reliability (send as wav)
  const formData = new FormData();
  // Create a minimal WAV header for raw PCM
  const wavBuffer = createWav(allAudio, 16000);
  formData.append("file", new Blob([wavBuffer], { type: "audio/wav" }), "audio.wav");

  try {
    const sttResponse = await fetch("http://localhost:9801/transcribe", {
      method: "POST",
      body: formData,
    });

    const sttResult = (await sttResponse.json()) as { text: string };
    const transcript = sttResult.text?.trim();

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

    // Generate speech
    clientWs.send(JSON.stringify({ type: "status", status: "speaking" }));
    await textToSpeech(agentResponse, clientWs);
  } catch (err) {
    console.error("Pipeline error:", err);
    clientWs.send(
      JSON.stringify({ type: "error", message: String(err) }),
    );
  }

  clientWs.send(JSON.stringify({ type: "status", status: "idle" }));
  session.processing = false;
}

/** Create a WAV file from raw int16 PCM data */
function createWav(pcmData: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  const dataSize = pcmData.length;
  const fileSize = 36 + dataSize;

  header.write("RIFF", 0);
  header.writeUInt32LE(fileSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); // fmt chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32); // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcmData]);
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
