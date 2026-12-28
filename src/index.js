import dotenv from "dotenv";
import { connectDB } from "./configs/database.ts";
import app from "./app.ts";
import https from "https";
import http from "http";

dotenv.config({
  path: "./.env",
});

const startServer = async () => {
  try {
    // await connectDB();
    const port = Number(process.env.PORT) || 3000;
    const host = process.env.HOST;
    const onReady = () => {
      console.log(`Server is running on ${host ? `${host}:` : "port "}${port}`);
      startKeepAlive(port);
    };
    if (host) {
      app.listen(port, host, onReady);
    } else {
      app.listen(port, onReady);
    }
  } catch (error) {
    console.error("Failed to start the server:", error);
    process.exit(1);
  }
};


const PING_INTERVAL_MS = 14 * 60 * 1000; // 14 minutes
const KEEP_ALIVE_REQUEST_TIMEOUT_MS = 10 * 1000; // 10 seconds

function startKeepAlive(port) {
  if (!process.env.RENDER_EXTERNAL_URL) {
    console.log("[keep-alive] Self-ping disabled (not on Render / no RENDER_EXTERNAL_URL set)");
    return;
  }
  const baseUrl = process.env.RENDER_EXTERNAL_URL;
  const pingUrl = `${baseUrl}/health`;

  setInterval(() => {
    const client = pingUrl.startsWith("https") ? https : http;
    const req = client.get(pingUrl, (res) => {
      console.log(`[keep-alive] Pinged ${pingUrl} → ${res.statusCode}`);
      res.resume();
    });
    req.setTimeout(KEEP_ALIVE_REQUEST_TIMEOUT_MS, () => {
      console.error(
        `[keep-alive] Ping to ${pingUrl} timed out after ${KEEP_ALIVE_REQUEST_TIMEOUT_MS}ms`
      );
      if (typeof req.abort === "function") {
        req.abort();
      } else {
        req.destroy();
      }
    });
    req.on("error", (err) => {
      console.error("[keep-alive] Ping failed:", err.message);
    });
  }, PING_INTERVAL_MS);

  console.log(`[keep-alive] Self-ping scheduled every 14 min → ${pingUrl}`);
}

startServer();



