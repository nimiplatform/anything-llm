const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { PrismaClient } = require("@prisma/client");

const storage = fs.mkdtempSync(path.join(os.tmpdir(), "anythingllm-chat-files-"));
const dbPath = path.join(storage, "chat.db");
const prisma = new PrismaClient({
  datasources: { db: { url: `file:${dbPath}` } },
});
const logEvent = jest.fn();
jest.doMock("../../utils/prisma", () => prisma);
jest.doMock("../../models/eventLogs", () => ({ EventLogs: { logEvent } }));
jest.doMock("../../models/documents", () => ({}));
jest.doMock("../../utils/files", () => ({ directUploadsPath: storage }));
jest.doMock("../../utils/http", () => ({ safeJsonParse: JSON.parse }));
const { WorkspaceParsedFiles } = require("../../models/workspaceParsedFiles");

beforeAll(() => {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE workspaces (id INTEGER PRIMARY KEY);
      CREATE TABLE workspace_threads (id INTEGER PRIMARY KEY);
      CREATE TABLE users (id INTEGER PRIMARY KEY);
      INSERT INTO workspaces VALUES (1);
      INSERT INTO workspace_threads VALUES (2);
    `);
    db.exec(fs.readFileSync(path.join(__dirname,
      "../../prisma/migrations/20250808171557_init/migration.sql"), "utf8"));
  } finally {
    db.close();
  }
});

afterAll(async () => {
  await prisma.$disconnect();
  fs.rmSync(storage, { recursive: true, force: true });
});

const record = (filename) => ({
  filename,
  workspaceId: 1,
  threadId: 2,
  metadata: JSON.stringify({ location: filename, title: "Notes" }),
  tokenCountEstimate: 3,
});

test("a chat attachment is available immediately in its new Home thread", async () => {
  fs.writeFileSync(path.join(storage, "notes.json"), JSON.stringify({ pageContent: "A short note" }));
  const { files, error } = await WorkspaceParsedFiles.createMany([record("notes.json")]);
  expect(error).toBeNull();
  expect(files).toMatchObject([{ id: expect.any(Number), threadId: 2, tokenCountEstimate: 3 }]);
  const workspace = { id: 1 };
  expect(await WorkspaceParsedFiles.getContextFiles(workspace, { id: 2 })).toMatchObject([
    { pageContent: "A short note", token_count_estimate: 3 },
  ]);
  expect(await WorkspaceParsedFiles.getContextFiles(workspace)).toEqual([]);
});

test("a multi-part parse returns ordered rows and rolls back a failed batch", async () => {
  const batch = [record("first.json"), record("second.json")];
  const { files, error } = await WorkspaceParsedFiles.createMany(batch);
  expect(error).toBeNull();
  expect(files.map((file) => file.filename)).toEqual(["first.json", "second.json"]);
  logEvent.mockClear();
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    const failed = await WorkspaceParsedFiles.createMany([record("third.json"), batch[0]]);
    expect(failed.error).toBeTruthy();
    expect(failed.files).toBeNull();
    expect(await WorkspaceParsedFiles.get({ filename: "third.json" })).toBeNull();
    expect(logEvent).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
