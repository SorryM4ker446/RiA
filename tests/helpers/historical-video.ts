import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { encodeMediaMessage } from "../../src/lib/media/message-codec";

// One second of black frames (16x16 VP8 at 4 fps). No codec tools are needed on the test machine.
const webm = Buffer.from("GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAH/EU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHGTbuMU6uEElTDZ1OsggEiTbuMU6uEHFO7a1OsggHp7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmoCrXsYMPQkBNgIRMYXZmV0GETGF2ZkSJiECPQAAAAAAAFlSua9euAQAAAAAAAE7XgQFzxYgAAAAAAAAAAZyBACK1nIN1bmSIgQCGhVZfVlA4g4EBI+ODhA7msoDgkLCBELqBEJqBAlWwhFW5gQFV7oEA7AEAAAAAAAACAAASVMNn0HNzzWPAi2PFiAAAAAAAAAABZ8iYRaOHRU5DT0RFUkSHi0xhdmMgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMS4wMDAwMDAwMDAAH0O2de3ngQCjo4EAAIAQAgCdASoQABAAAEcIhYWIhYSIAgIADA1gAP7/q1CAo5WBAPoAsQEABRCsABgAGFgv9AAIAACjlYEB9ACxAQAFEKwAGAAYWC/0AAgAAKOVgQLuALEBAAUQrAAYABhYL/QACAAAHFO7a5G7j7OBALeK94EB8YIBd/CBAw==", "base64");
// A recognizable MP4 header without a playable stream exercises the download fallback.
const brokenMp4 = Buffer.from([0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 0, 105, 115, 111, 109]);

/** Populate a stopped standalone test workspace as it was stored before video generation retired. */
export function seedHistoricalVideo(root: string, chatId?: string, link: "assetId" | "videoUrl" = "assetId") {
  const id = randomUUID();
  const owner = createHash("sha256").update("cmt4aw3vg0000v1j0gkv9bhei").digest("hex");
  const [ext, bytes] = chatId ? ["webm", webm] as const : ["mp4", brokenMp4] as const;
  const relativePath = `${owner}/${id}.${ext}`;
  const modelId = "retired/clip";
  const recipe = { type: "video", version: 1, modelId, prompt: "离线视频", inputImages: [], aspectRatio: "9:16", duration: 5, fps: 24 };
  const db = new DatabaseSync(join(root, "app.db"));
  try {
    mkdirSync(join(root, "media", owner), { recursive: true });
    writeFileSync(join(root, "media", relativePath), bytes);
    db.prepare("INSERT INTO media_assets (id,relativePath,mediaType,byteSize,kind,modelId,generation,sourceChatId) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, relativePath, "video/" + ext, bytes.length, "generated-video", modelId, JSON.stringify(recipe), chatId ?? null);
    if (chatId) {
      const preferences = { modelMode: "video", selectedChatModel: null, selectedImageModel: null, selectedVideoModel: { providerId: "openrouter", modelId } };
      db.prepare("UPDATE chats SET modelPreferences = ? WHERE id = ?").run(JSON.stringify(preferences), chatId);
      const message = randomUUID();
      const source = link === "videoUrl" ? { videoUrl: "/api/media/" + id } : { assetId: id };
      const content = encodeMediaMessage({ type: "video-result", ...source, text: recipe.prompt, modelId });
      const insert = db.prepare("INSERT INTO messages (id,chatId,role,content,createdAt) VALUES (?,?,?,?,?)");
      const createdAt = Date.now();
      insert.run(randomUUID(), chatId, "user", "旧版视频提示词", createdAt - 1);
      insert.run(message, chatId, "assistant", content, createdAt);
      if (link === "assetId") db.prepare("INSERT INTO message_media (messageId,assetId) VALUES (?,?)").run(message, id);
    }
    return id;
  } finally { db.close(); }
}
