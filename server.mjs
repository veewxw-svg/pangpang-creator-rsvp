import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  SOCIAL_IDENTITY_VERSION,
  creatorIdentityKey,
  isGenericXhsCreatorName,
  isXhsPostReference,
  isUsableXhsPageAttempt,
  parseApifyXhsProfileItem,
  postIdentityKey,
  withPreservedSocialIdentity,
  withSocialIdentity
} from "./social-identity.mjs";
import {
  WORKFLOW_VERSION,
  activePlanDuplicateKey,
  isPlanRecord,
  isScheduledRecord,
  normalizeReviewStatus,
  validateWorkflowTransition,
  withWorkflow
} from "./rsvp-workflow.mjs";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number(process.env.PORT || 8787);
const runFile = promisify(execFile);
const dataDir = process.env.DATA_DIR || join(root, "data");
const recordsPath = join(dataDir, "records.json");
const backupDir = join(dataDir, "backups");
const outputDir = process.env.OUTPUT_DIR || join(root, "output");
const reportPath = join(outputDir, "pangpang_creator_report.png");
const reportScript = join(root, "generate_live_report_png.py");
const reportPdfPath = join(outputDir, "pangpang_creator_report.pdf");
const reportPdfScript = join(root, "generate_live_report_pdf.py");
const bundledPython = "/Users/Vee/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/bin/python3";
const pythonBin = process.env.PYTHON_BIN || (existsSync(bundledPython) ? bundledPython : "python3");
const databaseUrl = process.env.DATABASE_URL || process.env.POSTGRES_URL || "";
const recordsTable = process.env.RECORDS_TABLE || "creator_rsvp_records";
const stateTable = process.env.STATE_TABLE || "creator_rsvp_state";
const statePath = join(dataDir, "state.json");
const reportTimeZone = process.env.REPORT_TIME_ZONE || "Asia/Singapore";
const dailyReportTime = process.env.DAILY_REPORT_TIME || "21:30";
const apifyToken = process.env.APIFY_TOKEN || "";
const apifyInstagramActor = process.env.APIFY_IG_ACTOR || "apify/instagram-scraper";
const apifyXhsActor = process.env.APIFY_XHS_ACTOR || "zen-studio/rednote-user-profile-scraper";
let dbPoolPromise;
let dbReadyPromise;
let recordsWriteQueue = Promise.resolve();
let identityBackfillPromise;

const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".pdf": "application/pdf"
};

createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      writeCors(res, 204, { "Content-Type": "text/plain; charset=utf-8" });
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname === "/api/resolve-profile") {
      const target = url.searchParams.get("url") || "";
      const payload = withSocialIdentity({
        ...(await resolveProfile(target)),
        requestedUrl: target,
        identityVersion: SOCIAL_IDENTITY_VERSION
      });
      sendJson(res, payload);
      return;
    }

    if (url.pathname === "/api/records" && req.method === "GET") {
      const records = (await readRecords()).map((record) => withWorkflow(withSocialIdentity(record)));
      sendJson(res, { ok: true, storage: useDatabase() ? "database" : "file", identityVersion: SOCIAL_IDENTITY_VERSION, workflowVersion: WORKFLOW_VERSION, records });
      return;
    }

    if (url.pathname === "/api/health") {
      const records = await readRecords();
      sendJson(res, { ok: true, storage: useDatabase() ? "database" : "file", count: records.length, identityVersion: SOCIAL_IDENTITY_VERSION, workflowVersion: WORKFLOW_VERSION });
      return;
    }

    if (url.pathname === "/api/records" && req.method === "POST") {
      const body = await readJsonBody(req);
      const incomingRecords = Array.isArray(body.records)
        ? body.records.map((record) => withWorkflow(withSocialIdentity(record)))
        : [];
      const highlightIds = Array.isArray(body.highlightIds) ? body.highlightIds.map(String) : [];
      const removeIds = new Set(Array.isArray(body.removeIds) ? body.removeIds.map(String).filter(Boolean) : []);
      const result = await withRecordsWriteLock(async () => {
        const existingRecords = await readRecords();
        const isInitialLegacyImport = Boolean(body.legacyImport) && existingRecords.length === 0;
        const workflowError = isInitialLegacyImport ? "" : validateWorkflowChanges(existingRecords, incomingRecords);
        if (workflowError) return { workflowError };
        const existingIds = new Set(existingRecords.map((record) => String(record?.id || "")).filter(Boolean));
        const changedIds = new Set([
          ...highlightIds,
          ...incomingRecords
            .filter((record) => record?.id && !existingIds.has(String(record.id)))
            .map((record) => String(record.id))
        ]);
        const retainedRecords = existingRecords.filter((record) => !removeIds.has(String(record?.id || "")));
        const records = mergeRecords(retainedRecords, incomingRecords);
        const duplicate = findChangedDuplicate(records, changedIds);
        if (duplicate) return { duplicate };

        await writeRecords(records);
        const reportableIds = reportableHighlightIds(records, highlightIds);
        const notification = body.silent ? { skipped: true, reason: "silent update" } : await queueDailyChanges(reportableIds);
        return { records, notification };
      });

      if (result.workflowError) {
        sendJson(res, { ok: false, error: "INVALID_WORKFLOW_TRANSITION", message: result.workflowError }, 422);
        return;
      }

      if (result.duplicate) {
        sendJson(res, {
          ok: false,
          error: "DUPLICATE_RECORD",
          message: duplicateMessage(result.duplicate.record, result.duplicate.existing),
          duplicateId: String(result.duplicate.existing.id || "")
        }, 409);
        return;
      }

      sendJson(res, { ok: true, count: result.records.length, workflowVersion: WORKFLOW_VERSION, reportUrl: "/api/report.png", notification: result.notification });
      scheduleIdentityBackfill();
      return;
    }

    if (url.pathname === "/api/send-daily-report") {
      const token = process.env.DAILY_REPORT_TOKEN || "";
      const providedToken = url.searchParams.get("token") || req.headers["x-daily-report-token"] || "";
      const force = url.searchParams.get("force") === "1";
      if (force && (!token || providedToken !== token)) {
        writeCors(res, 403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
        return;
      }
      if (token && providedToken !== token) {
        writeCors(res, 403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden" }));
        return;
      }
      const result = await sendDailyReport({ force });
      sendJson(res, result);
      return;
    }

    if (url.pathname === "/api/report.png") {
      const records = await readRecords();
      const body = await generateReportPng(records);
      writeCors(res, 200, {
        "Content-Type": "image/png",
        "Cache-Control": "no-store"
      });
      res.end(body);
      return;
    }

    if (url.pathname === "/api/report.pdf") {
      const records = await readRecords();
      const body = await generateReportPdf(records);
      writeCors(res, 200, {
        "Content-Type": "application/pdf",
        "Cache-Control": "no-store",
        "Content-Disposition": "inline; filename=\"PangPang_creator_report.pdf\""
      });
      res.end(body);
      return;
    }

    const pathname = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
    const safePath = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
    const filePath = join(root, safePath);
    if (!filePath.startsWith(root)) throw new Error("Forbidden");
    const body = await readFile(filePath);
    writeCors(res, 200, { "Content-Type": mime[extname(filePath)] || "application/octet-stream" });
    res.end(body);
  } catch (error) {
    writeCors(res, 404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(String(error.message || error));
  }
}).listen(port, () => {
  console.log(`PangPang RSVP system: http://127.0.0.1:${port}/`);
  startDailyReportScheduler();
  scheduleIdentityBackfill(2500);
});

async function readRecords() {
  if (useDatabase()) return readDbRecords();
  return readFileRecords();
}

async function readFileRecords() {
  try {
    const data = await readFile(recordsPath, "utf8");
    const records = JSON.parse(data);
    return Array.isArray(records) ? records : [];
  } catch {
    return [];
  }
}

async function writeRecords(records) {
  if (useDatabase()) {
    await writeDbRecords(records);
    await backupRecordsSnapshot(records, "database");
    return;
  }
  await mkdir(dataDir, { recursive: true });
  await backupRecords();
  await writeFile(recordsPath, JSON.stringify(records, null, 2), "utf8");
}

function useDatabase() {
  return Boolean(databaseUrl);
}

async function getDbPool() {
  if (!dbPoolPromise) {
    dbPoolPromise = import("pg").then(({ Pool }) => {
      const pool = new Pool({
        connectionString: databaseUrl,
        ssl: shouldUseDatabaseSsl(databaseUrl) ? { rejectUnauthorized: false } : false
      });
      // 2026-12-09：数据库重启/维护时，空闲连接会报错；不处理会让整个进程崩溃。只记日志，下次查询自动重连。
      pool.on("error", (error) => {
        console.error("Postgres idle client error:", error?.message || error);
      });
      return pool;
    }).catch((error) => {
      dbPoolPromise = undefined;
      throw error;
    });
  }
  return dbPoolPromise;
}

function shouldUseDatabaseSsl(url) {
  return !/localhost|127\.0\.0\.1|::1/i.test(String(url || ""));
}

function quoteIdentifier(value) {
  return String(value || "").replace(/[^a-zA-Z0-9_]/g, "") || "creator_rsvp_records";
}

async function ensureDbReady() {
  if (!dbReadyPromise) {
    dbReadyPromise = (async () => {
      const pool = await getDbPool();
      const table = quoteIdentifier(recordsTable);
      const state = quoteIdentifier(stateTable);
      await pool.query(`
        create table if not exists ${table} (
          id text primary key,
          data jsonb not null,
          updated_at timestamptz not null default now()
        )
      `);
      await pool.query(`
        create table if not exists ${state} (
          key text primary key,
          value jsonb not null,
          updated_at timestamptz not null default now()
        )
      `);
      await migrateFileRecordsToDatabase();
    })().catch((error) => {
      // 2026-12-09：以前失败一次就把失败结果永久缓存，数据库恢复后网站仍一直报
      // "the database system is shutting down"，必须重启服务。现在失败后清掉，下次请求重试。
      dbReadyPromise = undefined;
      throw error;
    });
  }
  return dbReadyPromise;
}

async function migrateFileRecordsToDatabase() {
  const fileRecords = await readFileRecords();
  if (!fileRecords.length) return;
  const dbRecords = await readDbRecordsRaw();
  if (dbRecords.length) return;
  // 2026-12-09：部署时两个都带这把锁的实例可能同时迁移；加事务级锁，锁内再判一次空表，避免旧文件覆盖新数据。
  const table = quoteIdentifier(recordsTable);
  await withDbTransaction(async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext($1))", [`migrate:${table}`]);
    const check = await client.query(`select 1 from ${table} limit 1`);
    if (check.rows.length) return;
    await insertDbRecords(client, fileRecords);
  });
}

async function readDbRecords() {
  await ensureDbReady();
  return readDbRecordsRaw();
}

async function readDbRecordsRaw() {
  const pool = await getDbPool();
  const table = quoteIdentifier(recordsTable);
  const result = await pool.query(`select data from ${table} order by updated_at asc`);
  return result.rows.map((row) => row.data).filter(Boolean);
}

async function writeDbRecords(records) {
  await ensureDbReady();
  return writeDbRecordsRaw(records);
}

async function writeDbRecordsRaw(records) {
  await withDbTransaction((client) => insertDbRecords(client, records));
}

async function insertDbRecords(client, records) {
  const cleanRecords = Array.isArray(records) ? records.filter((record) => record && record.id) : [];
  const table = quoteIdentifier(recordsTable);
  for (const record of cleanRecords) {
    await client.query(
      `insert into ${table} (id, data, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (id) do update set data = excluded.data, updated_at = now()`,
      [String(record.id), JSON.stringify(record)]
    );
  }
}

// 2026-12-09：借出的连接不受 pool.on("error") 保护，断线时会让进程崩溃；
// 借用期间单独监听，出错时 release(error) 让连接池丢掉这条坏连接。提交失败不自动重放。
async function withDbTransaction(work) {
  const pool = await getDbPool();
  const client = await pool.connect();
  let clientError = null;
  const onClientError = (error) => {
    clientError = error;
    console.error("Postgres client error during transaction:", error?.message || error);
  };
  client.on("error", onClientError);
  let releaseError;
  try {
    await client.query("begin");
    const result = await work(client);
    await client.query("commit");
    if (clientError) releaseError = clientError;
    return result;
  } catch (error) {
    releaseError = clientError || error;
    await client.query("rollback").catch(() => {});
    throw error;
  } finally {
    client.removeListener("error", onClientError);
    client.release(releaseError);
  }
}

async function backupRecords() {
  try {
    const existing = await readFile(recordsPath, "utf8");
    const current = JSON.parse(existing);
    if (!Array.isArray(current) || !current.length) return;
    await mkdir(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeFile(join(backupDir, `records-${stamp}.json`), existing, "utf8");
  } catch {
    // Backups are best-effort; saving should still work if no previous file exists.
  }
}

async function backupRecordsSnapshot(records, source = "records") {
  try {
    if (!Array.isArray(records) || !records.length) return;
    await mkdir(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await writeFile(join(backupDir, `${source}-${stamp}.json`), JSON.stringify(records, null, 2), "utf8");
  } catch {
    // Backups are best-effort; the database remains the source of truth.
  }
}

async function readState(key, fallback = null) {
  if (useDatabase()) {
    await ensureDbReady();
    const pool = await getDbPool();
    const table = quoteIdentifier(stateTable);
    const result = await pool.query(`select value from ${table} where key = $1`, [key]);
    return result.rows[0]?.value ?? fallback;
  }
  try {
    const raw = await readFile(statePath, "utf8");
    const state = JSON.parse(raw);
    return state?.[key] ?? fallback;
  } catch {
    return fallback;
  }
}

async function writeState(key, value) {
  if (useDatabase()) {
    await ensureDbReady();
    const pool = await getDbPool();
    const table = quoteIdentifier(stateTable);
    await pool.query(
      `insert into ${table} (key, value, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    );
    return;
  }
  // File mode: state.json holds every key, so serialize all writes and replace
  // the file atomically (a reader never sees a half-written file).
  await withLock("state-file", async () => {
    await mkdir(dataDir, { recursive: true });
    let state = {};
    try {
      state = JSON.parse(await readFile(statePath, "utf8"));
    } catch {
      state = {};
    }
    state[key] = value;
    const tmpPath = `${statePath}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(state, null, 2), "utf8");
    await rename(tmpPath, statePath);
  });
}

function reportDateKey(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: reportTimeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function readableReportDate(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: reportTimeZone,
    year: "2-digit",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `PP博主更新${get("day")}${get("month")}${get("year")}`;
}

function reportTimeParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: reportTimeZone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const get = (type) => Number(parts.find((part) => part.type === type)?.value || 0);
  return { hour: get("hour"), minute: get("minute") };
}

async function queueDailyChanges(highlightIds = []) {
  const ids = [...new Set((highlightIds || []).map(String).filter(Boolean))];
  if (!ids.length) return { queued: false, reason: "no changed records" };
  const key = "pendingDailyChanges";
  return withLock(key, async () => {
    const existing = Array.isArray(await readState(key, [])) ? await readState(key, []) : [];
    const merged = [...new Set([...existing.map(String), ...ids])];
    await writeState(key, merged);
    return { queued: true, day: reportDateKey(), changedCount: merged.length };
  });
}

function mergeRecords(existingRecords, incomingRecords) {
  const byId = new Map();
  for (const record of Array.isArray(existingRecords) ? existingRecords : []) {
    if (record && record.id) byId.set(String(record.id), withWorkflow(withSocialIdentity(record)));
  }
  for (const record of Array.isArray(incomingRecords) ? incomingRecords : []) {
    if (!record || !record.id) continue;
    const id = String(record.id);
    const existing = byId.get(id) || {};
    byId.set(id, mergeServerIdentity(existing, record));
  }
  return Array.from(byId.values());
}

function validateWorkflowChanges(existingRecords, incomingRecords) {
  const existingById = new Map(
    (Array.isArray(existingRecords) ? existingRecords : [])
      .filter((record) => record?.id)
      .map((record) => [String(record.id), withWorkflow(record)])
  );
  for (const rawRecord of Array.isArray(incomingRecords) ? incomingRecords : []) {
    if (!rawRecord?.id) continue;
    const record = withWorkflow(rawRecord);
    const existing = existingById.get(String(record.id));
    const error = validateWorkflowTransition(existing, record);
    if (error) return error;
  }
  return "";
}

function mergeServerIdentity(existing = {}, incoming = {}) {
  return withWorkflow(withPreservedSocialIdentity({ ...existing, ...incoming }, existing));
}

function withRecordsWriteLock(task) {
  const run = recordsWriteQueue.then(task, task);
  recordsWriteQueue = run.then(() => undefined, () => undefined);
  return run;
}

function scheduleIdentityBackfill(delayMs = 250) {
  if (identityBackfillPromise) return identityBackfillPromise;
  identityBackfillPromise = new Promise((resolve) => setTimeout(resolve, delayMs))
    .then(() => backfillMissingSocialIdentities())
    .catch((error) => {
      console.error("Identity backfill failed:", error.message || error);
      return { updated: 0, failed: 0 };
    })
    .finally(() => {
      identityBackfillPromise = undefined;
    });
  return identityBackfillPromise;
}

async function backfillMissingSocialIdentities() {
  const snapshot = await readRecords();
  const retryBefore = Date.now() - 24 * 60 * 60 * 1000;
  const targets = snapshot.filter((record) => {
    if (!record?.id || isInactiveRecord(record)) return false;
    const identified = withSocialIdentity(record);
    if (identified.creatorId || identified.platform !== "小红书") return false;
    if (!record.link && !record.postUrl) return false;
    if (record.identityResolvedAt) return true;
    const lastAttempt = Date.parse(record.identityLastAttemptAt || "");
    return !Number.isFinite(lastAttempt) || lastAttempt < retryBefore;
  }).slice(0, 20);
  if (!targets.length) return { updated: 0, failed: 0 };

  const updates = new Map();
  let failed = 0;
  for (const record of targets) {
    const targetUrl = record.link || record.postUrl || "";
    const attemptedAt = new Date().toISOString();
    const resolved = withSocialIdentity({
      ...(await resolveProfile(targetUrl)),
      requestedUrl: targetUrl
    });
    if (resolved.ok && resolved.creatorId) {
      updates.set(String(record.id), {
        creatorId: resolved.creatorId,
        creatorKey: resolved.creatorKey,
        postId: resolved.postId || record.postId || "",
        postKey: resolved.postKey || record.postKey || "",
        canonicalProfileUrl: resolved.canonicalProfileUrl || "",
        canonicalPostUrl: resolved.canonicalPostUrl || "",
        handle: record.handle || resolved.handle || "",
        name: record.name || resolved.name || "",
        followers: record.followers || resolved.followers || "",
        engagement: record.engagement || resolved.engagement || "",
        platform: resolved.platform || record.platform || "",
        identityLastAttemptAt: attemptedAt,
        identityResolvedAt: attemptedAt,
        identityError: ""
      });
    } else {
      failed += 1;
      updates.set(String(record.id), {
        identityLastAttemptAt: attemptedAt,
        identityError: resolved.message || "没有取得稳定博主 ID"
      });
    }
  }

  await withRecordsWriteLock(async () => {
    const current = await readRecords();
    const next = current.map((record) => {
      const update = updates.get(String(record?.id || ""));
      return update ? withWorkflow(withSocialIdentity({ ...record, ...update })) : withWorkflow(record);
    });
    await writeRecords(next);
  });
  return { updated: updates.size - failed, failed };
}

function findChangedDuplicate(records, changedIds) {
  const list = Array.isArray(records) ? records.filter((record) => record?.id) : [];
  const ids = changedIds instanceof Set ? changedIds : new Set(changedIds || []);
  for (const record of list) {
    if (!ids.has(String(record.id))) continue;
    const keys = duplicateKeys(record);
    if (!keys.length) continue;
    const existing = list.find((item) => {
      if (String(item.id) === String(record.id)) return false;
      const otherKeys = duplicateKeys(item);
      return otherKeys.some((key) => keys.includes(key));
    });
    if (existing) return { record, existing };
  }
  return null;
}

function duplicateKeys(record) {
  if (!record) return [];
  const keys = [];
  if (isPlanRecord(record)) {
    const plan = activePlanDuplicateKey(record, creatorIdentityKey(record));
    if (plan) keys.push(plan);
    return keys;
  }
  if (isInactiveRecord(record)) return [];
  const post = postIdentityKey(record);
  if (post) keys.push(`post:${post}`);

  const creator = creatorIdentityKey(record);
  const date = normalizeRecordText(record.dateISO || record.dateText || "");
  const time = normalizeRecordText(record.timeText || "");
  if (creator && record.type !== "post" && date && time) {
    keys.push(`booking:${creator}:${date}:${time}`);
  }
  return keys;
}

function canonicalRecordWebUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    let url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || !url.hostname) return "";
    let host = url.hostname.replace(/^www\./, "").toLowerCase();
    const redirectPath = url.searchParams.get("redirectPath") || "";
    if (/(?:xiaohongshu|rnote|rednote)\.com$/.test(host) && /^\/login\/?$/i.test(url.pathname) && redirectPath) {
      const nested = new URL(redirectPath);
      const nestedHost = nested.hostname.replace(/^www\./, "").toLowerCase();
      if (["http:", "https:"].includes(nested.protocol) && /(?:xiaohongshu|rnote|rednote)\.com$/.test(nestedHost)) {
        url = nested;
        host = url.hostname.replace(/^www\./, "").toLowerCase();
      }
    }
    if (/xiaohongshu\.com$|xhslink\.(?:com|cn)$|(?:rnote|rednote)\.com$/.test(host)) {
      url.protocol = "https:";
    }
    [
      "appuid", "apptime", "share_id", "wechatWid", "wechatOrigin",
      "xhsshare", "appshare", "shareRedId", "source", "exSource"
    ].forEach((key) => url.searchParams.delete(key));
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

function canonicalRecordCreatorUrl(value) {
  const safe = canonicalRecordWebUrl(value);
  if (!safe) return "";
  const url = new URL(safe);
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");
  if (/(?:xiaohongshu|rnote|rednote)\.com$/.test(host) && /^\/user\/profile\/[^/]+$/i.test(path)) {
    const creatorId = decodeURIComponent(path.split("/").filter(Boolean)[2] || "");
    return creatorId ? `https://www.xiaohongshu.com/user/profile/${encodeURIComponent(creatorId)}` : "";
  }
  if (/instagram\.com$/.test(host)) {
    const segment = path.split("/").filter(Boolean)[0] || "";
    if (segment && !["p", "reel", "reels", "explore", "accounts", "direct", "stories", "share"].includes(segment.toLowerCase())) {
      return safe;
    }
  }
  if (/tiktok\.com$/.test(host) && /^\/@[^/]+$/i.test(path)) return safe;
  if (/facebook\.com$/.test(host) && path && !/^\/(?:share|watch|reel|photo)/i.test(path)) return safe;
  return "";
}

function canonicalRecordPostUrl(value) {
  const safe = canonicalRecordWebUrl(value);
  if (!safe) return "";
  const url = new URL(safe);
  const host = url.hostname.replace(/^www\./, "").toLowerCase();
  const path = url.pathname.replace(/\/+$/, "");
  if (/xiaohongshu\.com$/.test(host) && /^\/(?:explore|discovery\/item)\/[^/]+$/i.test(path)) return safe;
  if (/xhslink\.com$/.test(host) && path) return safe;
  if (/instagram\.com$/.test(host) && /^\/(?:p|reel|reels)\/[^/]+$/i.test(path)) return safe;
  if (/tiktok\.com$/.test(host) && /\/video\/[^/]+$/i.test(path)) return safe;
  return "";
}

function canonicalRecordUrlIdentity(value) {
  if (!value) return "";
  const url = new URL(value);
  return `${url.hostname.replace(/^www\./, "").toLowerCase()}${url.pathname.replace(/\/+$/, "").toLowerCase()}`;
}

function normalizeRecordText(value) {
  return String(value || "").trim().toLowerCase().replace(/\s+/g, "");
}

function normalizedRecordStatus(status) {
  if (status === "已发布") return "已发布";
  if (status === "取消") return "取消";
  if (status === "爽约") return "爽约";
  return "新增";
}

function isArchivedRecord(record) {
  return Boolean(record?.archived || record?.cancelReason === "填错" || record?.cancelReason === "改约");
}

function isInactiveRecord(record) {
  const status = normalizedRecordStatus(record?.status);
  return isArchivedRecord(record) || status === "取消" || status === "爽约";
}

function reportableRecords(records) {
  return (Array.isArray(records) ? records : [])
    .filter((record) => isScheduledRecord(record) && !isArchivedRecord(record));
}

function reportableHighlightIds(records, highlightIds = []) {
  const visibleIds = new Set(reportableRecords(records).map((record) => String(record?.id || "")).filter(Boolean));
  return (highlightIds || []).map(String).filter((id) => visibleIds.has(id));
}

function duplicateMessage(record, existing) {
  const creator = existing?.name || existing?.handle || record?.name || record?.handle || "这位博主";
  if (isPlanRecord(record) || isPlanRecord(existing)) {
    const status = normalizeReviewStatus(existing?.reviewStatus) === "approved" ? "已批准，等待安排预约" : "正在等待店长审核";
    return `重复提醒：${creator} 已经在 Plan 里（${status}），本次没有重复保存。`;
  }
  const schedule = [existing?.dateText || existing?.dateISO, existing?.timeText].filter(Boolean).join(" ");
  return `重复提醒：${creator}${schedule ? ` · ${schedule}` : ""} 的相同记录已经存在，本次没有重复保存。`;
}

function generateReportPng(records, highlightIds = []) {
  return withLock("report-script", () => runReportPng(records, highlightIds));
}

async function runReportPng(records, highlightIds = []) {
  await mkdir(outputDir, { recursive: true });
  const reportRecordsPath = await writeReportRecordsSnapshot(reportableRecords(records), "report-records-png.json");
  await runFile(pythonBin, [reportScript], {
    env: {
      ...process.env,
      PANGPANG_RECORDS_JSON: reportRecordsPath,
      PANGPANG_REPORT_OUT: reportPath,
      PANGPANG_HIGHLIGHT_IDS: highlightIds.join(",")
    },
    maxBuffer: REPORT_SCRIPT_MAX_BUFFER,
    timeout: REPORT_SCRIPT_TIMEOUT_MS,
    killSignal: "SIGKILL"
  }).catch((error) => {
    throw reportScriptError("PNG report", error);
  });
  return readFile(reportPath);
}

// All report scripts run one at a time: they share output files, and running the
// PNG and PDF scripts together could push the 512MB instance over its limit.
// Returns the generated file's bytes, read while still holding the lock.
function generateReportPdf(records, highlightIds = [], reportDate = readableReportDate()) {
  return withLock("report-script", () => runReportPdf(records, highlightIds, reportDate));
}

async function runReportPdf(records, highlightIds, reportDate) {
  await mkdir(outputDir, { recursive: true });
  // Remove the previous report first, so a failed run can never re-send an old PDF.
  await rm(reportPdfPath, { force: true });
  await rm(`${reportPdfPath}.partial`, { force: true });
  const reportRecordsPath = await writeReportRecordsSnapshot(reportableRecords(records), "report-records-pdf.json");
  await runFile(pythonBin, [reportPdfScript], {
    env: {
      ...process.env,
      PANGPANG_RECORDS_JSON: reportRecordsPath,
      PANGPANG_REPORT_PDF_OUT: reportPdfPath,
      PANGPANG_HIGHLIGHT_IDS: highlightIds.join(","),
      PANGPANG_REPORT_DATE: reportDate
    },
    maxBuffer: REPORT_SCRIPT_MAX_BUFFER,
    timeout: REPORT_SCRIPT_TIMEOUT_MS,
    killSignal: "SIGKILL"
  }).catch((error) => {
    throw reportScriptError("PDF report", error);
  });
  return readFile(reportPdfPath);
}

const locks = new Map();

// Tiny in-process mutex: calls with the same key run one after another.
function withLock(key, fn) {
  const previous = locks.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(fn);
  locks.set(key, run.catch(() => {}));
  return run;
}

const REPORT_SCRIPT_TIMEOUT_MS = 10 * 60 * 1000;
// The scripts only print the output path; stderr is kept for error logs.
const REPORT_SCRIPT_MAX_BUFFER = 4 * 1024 * 1024;
// Resend allows ~40MB per email after base64; keep the raw PDF well under that.
const MAX_PDF_ATTACHMENT_BYTES = 25 * 1024 * 1024;

// Turn an execFile failure into one readable line for the Render log:
// exit code / signal (SIGKILL usually = out of memory) plus Python's stderr.
function reportScriptError(label, error) {
  const parts = [`${label} script failed`];
  const firstLine = String(error?.message || "").split("\n")[0].trim();
  if (firstLine) parts.push(firstLine);
  if (error?.killed || error?.signal) parts.push(`signal=${error.signal || "unknown"}${error.signal === "SIGKILL" ? " (killed: out of memory or timeout)" : ""}`);
  if (error?.code !== undefined && error?.code !== null) parts.push(`code=${error.code}`);
  const stderr = String(error?.stderr || "").trim();
  parts.push(stderr ? `stderr: ${stderr.slice(-4000)}` : "stderr: (empty)");
  const wrapped = new Error(parts.join(" | "));
  wrapped.cause = error;
  return wrapped;
}

async function writeReportRecordsSnapshot(records, filename) {
  const reportRecordsPath = join(outputDir, filename);
  await writeFile(reportRecordsPath, JSON.stringify(Array.isArray(records) ? records : [], null, 2), "utf8");
  return reportRecordsPath;
}

let dailyReportInFlight = null;

// Only one daily report run at a time: the scheduler ticks every minute and the
// PDF can take longer than that on a small instance.
function sendDailyReport(options = {}) {
  if (dailyReportInFlight) return dailyReportInFlight;
  dailyReportInFlight = runDailyReport(options).finally(() => {
    dailyReportInFlight = null;
  });
  return dailyReportInFlight;
}

async function runDailyReport({ force = false } = {}) {
  const day = reportDateKey();
  const lastSentDay = await readState("lastDailyReportDay", "");
  if (!force && lastSentDay === day) {
    return { ok: true, sent: false, reason: "already sent today", day };
  }
  // Read the queued change ids first (under the queue lock), then the records:
  // every id in this batch is then already in the records snapshot, so nothing
  // gets marked as sent without actually being in this email.
  const pendingRaw = await withLock("pendingDailyChanges", () => readState("pendingDailyChanges", []));
  const pendingIds = Array.isArray(pendingRaw) ? [...new Set(pendingRaw.map(String).filter(Boolean))] : [];
  const records = await readRecords();
  const changedIds = reportableHighlightIds(records, pendingIds);
  const result = await sendDailyReportEmail(records, changedIds, day);
  if (result.sent) {
    await writeState("lastDailyReportDay", day);
    // Only clear the changes this email covered; changes saved while it was
    // being generated/sent stay queued for the next report.
    const sentIds = new Set(pendingIds);
    await withLock("pendingDailyChanges", async () => {
      const current = await readState("pendingDailyChanges", []);
      const remaining = (Array.isArray(current) ? current : []).map(String).filter((id) => id && !sentIds.has(id));
      await writeState("pendingDailyChanges", remaining);
    });
  }
  return { ok: true, day, changedCount: changedIds.length, ...result };
}

async function sendDailyReportEmail(records, highlightIds = [], day = reportDateKey()) {
  if (process.env.SEND_EMAILS !== "1") {
    return { sent: false, reason: "email disabled" };
  }
  if (!process.env.RESEND_API_KEY || !process.env.NOTIFY_TO || !process.env.NOTIFY_FROM) {
    return { sent: false, reason: "missing email env" };
  }

  const hasChanges = highlightIds.length > 0;
  const summaryHtml = buildDailySummaryHtml(records, highlightIds);
  let pdf = null;
  let pdfNote = "";
  if (hasChanges) {
    try {
      pdf = await generateReportPdf(records, highlightIds, readableReportDate());
      if (pdf.length > MAX_PDF_ATTACHMENT_BYTES) {
        console.error(`Daily report PDF too large to attach: ${pdf.length} bytes`);
        pdf = null;
        pdfNote = "PDF 太大，这次没有附上；变动明细见下方。";
      }
    } catch (error) {
      console.error("Daily report PDF generation failed, sending email without PDF:", error.message || error);
      pdf = null;
      pdfNote = "PDF 生成失败，这次没有附 PDF；变动明细见下方。";
    }
  }
  const subject = hasChanges
    ? (process.env.NOTIFY_SUBJECT || `PangPang 博主探店预约日报 ${day}`)
    : `PangPang 博主探店预约日报 ${day}：今天没有改变`;
  const to = process.env.NOTIFY_TO.split(",").map((item) => item.trim()).filter(Boolean);
  const payload = {
    from: process.env.NOTIFY_FROM,
    to,
    subject,
    html: [
      "<div style=\"font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#1d1d1f\">",
      "<h2>PangPang 博主探店预约日报</h2>",
      pdfNote ? `<p style="color:#d70015"><b>${escapeHtml(pdfNote)}</b></p>` : "",
      hasChanges
        ? `<p>${day} 共有 ${highlightIds.length} 条变动，${pdf ? "最新全局表 PDF 已附在邮件里" : "最新全局表 PDF 这次没有附上"}。浅蓝=当天新增预约，浅绿=当天发帖更新，浅红=取消，浅橙=爽约。</p>`
        : `<p>${day} 今天没有改变。</p>`,
      hasChanges ? summaryHtml : "",
      hasChanges && pdf ? "<p>主页和帖子按钮放在 PDF 里，可直接点击打开。</p>" : "",
      "</div>"
    ].join("")
  };
  if (pdf) {
    payload.attachments = [{
        filename: `PangPang RSVP ${day}.pdf`,
        content: pdf.toString("base64")
    }];
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2 * 60 * 1000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error("Daily report email rejected by Resend:", response.status, JSON.stringify(result).slice(0, 1000));
    return { sent: false, status: response.status, result, pdfAttached: Boolean(pdf) };
  }
  return { sent: true, result, pdfAttached: Boolean(pdf), ...(pdfNote ? { pdfNote } : {}) };
}

function buildDailySummaryHtml(records, highlightIds = []) {
  const changed = new Set((highlightIds || []).map(String));
  const groups = {
    added: [],
    published: [],
    cancelled: [],
    noShows: []
  };
  for (const record of Array.isArray(records) ? records : []) {
    if (isArchivedRecord(record)) continue;
    if (!changed.has(String(record?.id || ""))) continue;
    const status = normalizeStatusText(record.status);
    if (status === "爽约") groups.noShows.push(record);
    else if (status === "取消") groups.cancelled.push(record);
    else if (status === "已发布") groups.published.push(record);
    else groups.added.push(record);
  }
  const section = (title, items) => {
    const sortedItems = items.slice().sort(compareDailyBriefRecords);
    const rows = sortedItems.map((record) => `<li>${escapeHtml(recordBrief(record))}</li>`).join("");
    return `<div style="margin:14px 0 0"><b>${title}（${sortedItems.length}）</b>${sortedItems.length ? `<ul style="margin:8px 0 0 18px;padding:0;line-height:1.55">${rows}</ul>` : "<p style=\"margin:6px 0 0;color:#86868b\">无</p>"}</div>`;
  };
  return [
    "<div style=\"margin:16px 0;padding:14px 16px;background:#f5f5f7;border-radius:14px\">",
    "<h3 style=\"margin:0 0 8px;font-size:18px\">今日简报</h3>",
    section("新增/更新", groups.added),
    section("已发布", groups.published),
    section("取消", groups.cancelled),
    section("爽约", groups.noShows),
    "</div>"
  ].join("");
}

function compareDailyBriefRecords(left, right) {
  const dateDifference = dailyBriefDateValue(left) - dailyBriefDateValue(right);
  if (dateDifference) return dateDifference;
  const timeDifference = dailyBriefTimeValue(left?.timeText) - dailyBriefTimeValue(right?.timeText);
  if (timeDifference) return timeDifference;
  const leftName = String(left?.name || left?.handle || "");
  const rightName = String(right?.name || right?.handle || "");
  return leftName.localeCompare(rightName, "zh-CN", { numeric: true, sensitivity: "base" });
}

function dailyBriefDateValue(record) {
  const iso = String(record?.dateISO || "").trim();
  const isoMatch = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (isoMatch) {
    const value = validUtcDate(Number(isoMatch[1]), Number(isoMatch[2]), Number(isoMatch[3]));
    if (Number.isFinite(value)) return value;
  }

  const text = String(record?.dateText || "").trim();
  const monthNumbers = {
    jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
    may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9,
    september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12
  };
  const english = text.match(/\b(\d{1,2})\s+(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t)?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:[,\s]+(20\d{2}))?/i);
  if (english) {
    const year = Number(english[3] || reportDateKey().slice(0, 4));
    const month = monthNumbers[english[2].toLowerCase()];
    const value = validUtcDate(year, month, Number(english[1]));
    if (Number.isFinite(value)) return value;
  }

  const chinese = text.match(/(?:(20\d{2})年)?(\d{1,2})月(\d{1,2})日/);
  if (chinese) {
    const year = Number(chinese[1] || reportDateKey().slice(0, 4));
    const value = validUtcDate(year, Number(chinese[2]), Number(chinese[3]));
    if (Number.isFinite(value)) return value;
  }
  return Number.POSITIVE_INFINITY;
}

function validUtcDate(year, month, day) {
  const value = Date.UTC(year, month - 1, day);
  const date = new Date(value);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return Number.NaN;
  }
  return value;
}

function dailyBriefTimeValue(value) {
  const match = String(value || "").trim().toLowerCase().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/);
  if (!match) return Number.POSITIVE_INFINITY;
  let hour = Number(match[1]);
  const minute = Number(match[2] || 0);
  const suffix = match[3] || "";
  if (suffix === "pm" && hour < 12) hour += 12;
  if (suffix === "am" && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return Number.POSITIVE_INFINITY;
  return hour * 60 + minute;
}

function recordBrief(record) {
  const name = record.name || record.handle || "未识别账号";
  const bookingTime = [record.dateText, record.timeText].filter(Boolean).join(" ");
  const people = record.pax ? `${record.pax} pax` : "";
  const phone = record.phone ? `电话 ${record.phone}` : "";
  const platform = record.platform || "";
  const post = record.postMetricsText ? `帖子数据 ${record.postMetricsText}` : "";
  const postedAt = record.postDateText || "";
  const reason = record.cancelReason ? `处理原因 ${record.cancelReason}` : "";
  return [name, platform, bookingTime, people, phone, reason, postedAt ? `发帖 ${postedAt}` : "", post].filter(Boolean).join(" · ");
}

function normalizeStatusText(status) {
  const text = String(status || "").trim();
  if (text === "已发布" || text === "发布" || text === "发帖") return "已发布";
  if (text === "取消" || text === "已取消") return "取消";
  if (text === "爽约" || text === "未到店" || text === "no-show") return "爽约";
  return "新增";
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function startDailyReportScheduler() {
  const [targetHour, targetMinute] = dailyReportTime.split(":").map((part) => Number(part));
  if (!Number.isFinite(targetHour) || !Number.isFinite(targetMinute)) return;
  setInterval(async () => {
    try {
      if (process.env.SEND_EMAILS !== "1") return;
      const { hour, minute } = reportTimeParts();
      const nowMinutes = hour * 60 + minute;
      const targetMinutes = targetHour * 60 + targetMinute;
      if (nowMinutes < targetMinutes) return;
      await sendDailyReport();
    } catch (error) {
      console.error("Daily report failed:", error.message || error);
    }
  }, 60 * 1000);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};
  return JSON.parse(raw);
}

async function expandXhsShortLink(shortUrl) {
  let current = shortUrl;
  for (let i = 0; i < 5; i++) {
    try {
      const response = await fetch(current, { redirect: "manual", headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" } });
      const location = response.headers.get("location");
      if (!location || response.status < 300 || response.status >= 400) return current;
      current = new URL(location, current).href;
      if (/(?:xiaohongshu|rednote|rnote)\.com\/(?:user\/profile|explore|discovery\/item)\//i.test(current)) return current;
    } catch {
      return current;
    }
  }
  return current;
}

async function resolveProfile(target) {
  if (!/^https?:\/\//i.test(target)) {
    return { ok: false, message: "不是有效链接" };
  }

  try {
    let requestedUrl = canonicalRecordWebUrl(target) || target;
    // 2026-11-26：App 分享的主页链接带 xsec_token，服务器打开会被判 404「暂时无法浏览」；
    // rednote.com 主页也识别不出。先把短链展开、再把主页链接还原成干净的 xiaohongshu.com/user/profile/<id>。
    if (/xhslink\.(?:com|cn)/i.test(requestedUrl)) {
      requestedUrl = (await expandXhsShortLink(requestedUrl)) || requestedUrl;
    }
    const cleanXhsProfile = canonicalRecordCreatorUrl(requestedUrl);
    if (cleanXhsProfile && /xiaohongshu\.com\/user\/profile\//i.test(cleanXhsProfile)) {
      requestedUrl = cleanXhsProfile;
    }
    const requestedLooksXhs = /xiaohongshu\.com|xhslink\.(?:com|cn)|(?:rnote|rednote)\.com/i.test(requestedUrl);
    if (/rednote\.com/i.test(requestedUrl) && /\/explore\/[^/?#]+/i.test(requestedUrl)) {
      const rednotePost = await fetchRednotePostFallback(requestedUrl, requestedUrl);
      if (rednotePost.name || rednotePost.postTitle) {
        return {
          ok: true,
          finalUrl: requestedUrl,
          profileUrl: rednotePost.profileUrl || "",
          postUrl: requestedUrl,
          platform: "小红书",
          handle: rednotePost.handle || "",
          name: rednotePost.name || "",
          followers: "",
          engagement: "",
          following: "",
          postCount: "",
          postLikes: rednotePost.postLikes || "",
          postCollects: rednotePost.postCollects || "",
          postComments: rednotePost.postComments || "",
          postShares: rednotePost.postShares || "",
          postMetricsText: rednotePost.postMetricsText || "",
          redId: "",
          description: rednotePost.description || "",
          postTitle: rednotePost.postTitle || "",
          publishedAt: rednotePost.publishedAt || "",
          sourceTitle: rednotePost.sourceTitle || ""
        };
      }
      return {
        ok: false,
        finalUrl: requestedUrl,
        message: "RedNote 没有返回这篇帖子的公开作者资料。请重新复制一次带 xsec_token 的分享链接。"
      };
    }
    if (/instagram\.com|instagr\.am/i.test(requestedUrl) && apifyToken) {
      const apify = await fetchApifyInstagram(requestedUrl).catch((error) => ({ ok: false, message: error.message || String(error) }));
      if (apify.ok) return apify;
    }
    let page = await fetchPage(requestedUrl);
    let fetchedFinalUrl = page.finalUrl || requestedUrl;
    let finalUrl = canonicalRecordWebUrl(fetchedFinalUrl) || fetchedFinalUrl;
    const isXhsShortLink = /xhslink\.(?:com|cn)/i.test(requestedUrl);
    if (isXhsShortLink && finalUrl !== requestedUrl && xhsPageScore(page) < 3) {
      const directPage = await fetchPage(finalUrl).catch(() => null);
      if (directPage && xhsPageScore(directPage) > xhsPageScore(page)) {
        page = directPage;
        fetchedFinalUrl = page.finalUrl || finalUrl;
        finalUrl = canonicalRecordWebUrl(fetchedFinalUrl) || fetchedFinalUrl;
      }
    }
    if (/(?:rnote|rednote)\.com\/user\/profile\//i.test(finalUrl)) {
      const rednoteProfile = await fetchRednoteProfileFallback(finalUrl, requestedUrl);
      if (rednoteProfile.name) {
        return {
          ok: true,
          finalUrl,
          profileUrl: rednoteProfile.profileUrl || "",
          postUrl: "",
          platform: "小红书",
          handle: rednoteProfile.handle || "",
          name: rednoteProfile.name || "",
          followers: rednoteProfile.followers || "",
          engagement: rednoteProfile.engagement || "",
          following: "",
          postCount: "",
          postLikes: "",
          postCollects: "",
          postComments: "",
          postShares: "",
          postMetricsText: "",
          redId: "",
          description: rednoteProfile.description || "",
          postTitle: "",
          publishedAt: "",
          sourceTitle: rednoteProfile.sourceTitle || ""
        };
      }
    }
    const instagramJson = await fetchInstagramProfileJson(requestedUrl, finalUrl);
    const isRequestedXhsPost = /xiaohongshu\.com|xhslink\.(?:com|cn)|(?:rnote|rednote)\.com/i.test(`${requestedUrl} ${finalUrl}`)
      && [requestedUrl, finalUrl].some(isXhsPostReference);
    if (page.status >= 400) {
      if (instagramJson.name || instagramJson.followers || instagramJson.engagement) {
        return {
          ok: true,
          finalUrl,
          profileUrl: instagramJson.profileUrl || finalUrl,
          postUrl: "",
          platform: instagramJson.platform || "Instagram",
          handle: instagramJson.handle || "",
          name: instagramJson.name || "",
          followers: instagramJson.followers || "",
          engagement: instagramJson.engagement || "",
          following: instagramJson.following || "",
          postCount: instagramJson.postCount || "",
          postLikes: "",
          postCollects: "",
          postComments: "",
          postShares: "",
          postMetricsText: "",
          redId: "",
          description: instagramJson.description || "",
          postTitle: "",
          publishedAt: "",
          sourceTitle: ""
        };
      }
      if (isRequestedXhsPost) {
        const rednotePost = await fetchRednotePostFallback(finalUrl, requestedUrl);
        if (rednotePost.name || rednotePost.postTitle) {
          return {
            ok: true,
            finalUrl,
            profileUrl: rednotePost.profileUrl || "",
            postUrl: canonicalRecordPostUrl(finalUrl) || canonicalRecordPostUrl(requestedUrl) || finalUrl,
            platform: "小红书",
            handle: rednotePost.handle || "",
            name: rednotePost.name || "",
            followers: "",
            engagement: "",
            following: "",
            postCount: "",
            postLikes: rednotePost.postLikes || "",
            postCollects: rednotePost.postCollects || "",
            postComments: rednotePost.postComments || "",
            postShares: rednotePost.postShares || "",
            postMetricsText: rednotePost.postMetricsText || "",
            redId: "",
            description: rednotePost.description || "",
            postTitle: rednotePost.postTitle || "",
            publishedAt: rednotePost.publishedAt || "",
            sourceTitle: rednotePost.sourceTitle || ""
          };
        }
      }
      if (requestedLooksXhs && !isRequestedXhsPost && apifyToken) {
        const apify = await fetchApifyXhsProfile(finalUrl || requestedUrl)
          .catch((error) => ({ ok: false, message: error.message || String(error) }));
        if (apify.ok) return apify;
      }
      return {
        ok: false,
        finalUrl,
        status: page.status,
        message: `网页打开失败：HTTP ${page.status}。这个链接可能过期、不完整，或平台没有给公开页面。`
      };
    }
    const html = page.html;
    const meta = collectMeta(html);
    const ssr = parseXhsSsr(html);
    const xhsVisible = parseXhsVisibleProfile(html, meta);
    const xhsPost = parseXhsPost(html, meta, finalUrl);
    const instagram = parseInstagramMeta(meta, html, finalUrl);
    const isXhs = /xiaohongshu\.com|xhslink\.(?:com|cn)|(?:rnote|rednote)\.com/i.test(`${finalUrl} ${requestedUrl}`);
    const isXhsPost = isRequestedXhsPost;
    const isInstagramPost = /instagram\.com|instagr\.am/i.test(finalUrl) && /\/(?:p|reel|reels)\//i.test(finalUrl);
    const rednotePost = isXhsPost && !xhsPost.profileUrl
      ? await fetchRednotePostFallback(finalUrl, requestedUrl)
      : {};
    const rednoteProfile = isXhs && !isXhsPost && !(xhsVisible.name || xhsVisible.followers || ssr.name || ssr.followers)
      ? await fetchRednoteProfileFallback(finalUrl, requestedUrl)
      : {};
    const publishedAt = instagram.publishedAt || xhsPost.publishedAt || rednotePost.publishedAt || (isXhs ? "" : parsePublishedAt(html, meta));
    const combined = [meta.title, meta.description, meta.ogTitle, meta.ogDescription, stripTags(html).slice(0, 3000)].filter(Boolean).join("\n");
    const parsed = parseSharedText(combined, finalUrl);
    const titleName = cleanXhsTitle(meta.title || meta.ogTitle || "");
    const resolvedXhsName = firstUsableXhsCreatorName([
      rednotePost.name,
      xhsPost.name,
      ssr.name,
      xhsVisible.name,
      rednoteProfile.name,
      parsed.name,
      isXhsPost ? "" : titleName
    ]);
    const requestedProfileUrl = canonicalRecordCreatorUrl(requestedUrl) || canonicalRecordCreatorUrl(finalUrl);
    const resolvedProfileUrl = canonicalRecordCreatorUrl(
      instagramJson.profileUrl || instagram.profileUrl || xhsPost.profileUrl || rednotePost.profileUrl || (isInstagramPost ? "" : parsed.profileUrl) || ""
    );

    const result = {
      ok: true,
      finalUrl,
      profileUrl: resolvedProfileUrl || requestedProfileUrl,
      postUrl: instagram.postUrl || xhsPost.postUrl || canonicalRecordPostUrl(requestedUrl) || parsed.postUrl || rednotePost.postUrl || "",
      platform: instagramJson.platform || instagram.platform || parsed.platform,
      handle: instagramJson.handle || instagram.handle || xhsPost.handle || rednotePost.handle || rednoteProfile.handle || (isXhs || isInstagramPost ? "" : parsed.handle),
      name: instagramJson.name || instagram.name || resolvedXhsName,
      followers: instagramJson.followers || instagram.followers || ssr.followers || xhsVisible.followers || rednoteProfile.followers || (parsed.followers && parsed.followers !== "1" ? parsed.followers : ""),
      engagement: instagramJson.engagement || instagram.engagement || ssr.engagement || rednoteProfile.engagement || parsed.engagement,
      following: instagramJson.following || instagram.following || xhsVisible.following || "",
      postCount: instagramJson.postCount || instagram.postCount || "",
      postLikes: xhsPost.postLikes || rednotePost.postLikes || instagram.postLikes || "",
      postCollects: xhsPost.postCollects || rednotePost.postCollects || "",
      postComments: xhsPost.postComments || rednotePost.postComments || instagram.postComments || "",
      postShares: xhsPost.postShares || rednotePost.postShares || "",
      postMetricsText: xhsPost.postMetricsText || rednotePost.postMetricsText || instagram.postMetricsText || "",
      redId: xhsVisible.redId || ssr.redId || "",
      description: instagramJson.description || instagram.description || xhsPost.description || rednotePost.description || rednoteProfile.description || ssr.description || "",
      postTitle: instagram.postTitle || xhsPost.postTitle || rednotePost.postTitle || parsed.postTitle,
      publishedAt,
      sourceTitle: meta.title || meta.ogTitle || rednotePost.sourceTitle || ""
    };
    if (isXhs && isGenericXhsCreatorName(result.name)) result.name = "";
    if (isXhs && isGenericXhsCreatorName(result.postTitle)) result.postTitle = "";
    if (isXhs && !isXhsPost && !(result.name || result.followers || result.engagement || result.redId)) {
      if (apifyToken) {
        const apify = await fetchApifyXhsProfile(result.profileUrl || finalUrl || requestedUrl)
          .catch((error) => ({ ok: false, message: error.message || String(error) }));
        if (apify.ok) return apify;
      }
      return {
        ...result,
        ok: false,
        message: "小红书当前把主页转到了登录页，系统已拦住错误标题，但备用识别暂时没有返回资料。请稍后重试或手动填写。"
      };
    }
    return result;
  } catch (error) {
    return { ok: false, message: `打开网页失败：${error.message || error}` };
  }
}

async function fetchPage(target) {
  if (/instagram\.com|instagr\.am/i.test(target)) {
    return fetchPageWithCurl(target, { minimal: true });
  }
  if (/xiaohongshu\.com|xhslink\.com/i.test(target)) {
    const primary = await fetchPageWithCurl(target, {
      compressed: true,
      cookies: true,
      referer: "https://www.xiaohongshu.com/"
    });
    const primaryScore = xhsPageScore(primary);
    if (isUsableXhsPageAttempt(primaryScore, xhsPageHasReliablePostDate(primary))) return primary;

    const fallbackTarget = canonicalRecordWebUrl(primary.finalUrl) || target;
    let best = primary;
    const attempts = [
      {
        target: fallbackTarget,
        options: {
          compressed: true,
          cookies: true,
          maxTime: 8,
          noCache: true,
          referer: "https://www.xiaohongshu.com/"
        }
      },
      {
        target: fallbackTarget,
        options: {
          compressed: true,
          cookies: true,
          maxTime: 8,
          noCache: true,
          referer: "https://www.xiaohongshu.com/",
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"
        }
      },
      {
        target,
        options: {
          compressed: true,
          cookies: true,
          maxTime: 8,
          noCache: true,
          referer: "https://www.xiaohongshu.com/",
          userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"
        }
      }
    ];
    for (const attempt of attempts) {
      const page = await fetchPageWithCurl(attempt.target, attempt.options).catch(() => null);
      if (!page) continue;
      const pageScore = xhsPageScore(page);
      if (pageScore > xhsPageScore(best)) best = page;
      if (isUsableXhsPageAttempt(pageScore, xhsPageHasReliablePostDate(page))) return page;
    }
    return best;
  }

  try {
    const response = await fetch(target, {
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"
      }
    });
    return {
      status: response.status,
      finalUrl: response.url || target,
      html: await response.text()
    };
  } catch {
    return fetchPageWithCurl(target);
  }
}

async function fetchRednotePostFallback(finalUrl, requestedUrl = "") {
  const source = [finalUrl, requestedUrl].find((value) => /\/(?:explore|discovery\/item)\/[^/?#]+/i.test(String(value || ""))) || "";
  const noteId = decodeURIComponent(source.match(/\/(?:explore|discovery\/item)\/([^/?#]+)/i)?.[1] || "");
  if (!noteId) return {};

  try {
    const sourceUrl = new URL(source);
    const rednoteUrl = new URL(`https://www.rednote.com/explore/${encodeURIComponent(noteId)}`);
    const token = sourceUrl.searchParams.get("xsec_token") || "";
    if (token) rednoteUrl.searchParams.set("xsec_token", token);
    const page = await fetchPageWithCurl(rednoteUrl.href, {
      compressed: true,
      cookies: true,
      maxTime: 10,
      noCache: true,
      referer: "https://www.rednote.com/"
    });
    if (page.status >= 400 || !page.html) return {};
    return parseRednotePost(page.html, page.finalUrl || rednoteUrl.href, noteId);
  } catch {
    return {};
  }
}

async function fetchRednoteProfileFallback(finalUrl, requestedUrl = "") {
  const source = [finalUrl, requestedUrl]
    .map((value) => canonicalRecordWebUrl(value) || String(value || ""))
    .find((value) => /\/user\/profile\/[^/?#]+/i.test(value)) || "";
  const userId = decodeURIComponent(source.match(/\/user\/profile\/([^/?#]+)/i)?.[1] || "");
  if (!userId) return {};

  try {
    const sourceUrl = new URL(source);
    const rednoteUrl = new URL(`https://www.rednote.com/user/profile/${encodeURIComponent(userId)}`);
    ["xsec_token", "xsec_source"].forEach((key) => {
      const value = sourceUrl.searchParams.get(key) || "";
      if (value) rednoteUrl.searchParams.set(key, value);
    });
    const page = await fetchPageWithCurl(rednoteUrl.href, {
      compressed: true,
      cookies: true,
      maxTime: 10,
      noCache: true,
      referer: "https://www.rednote.com/"
    });
    if (page.status >= 400 || !page.html) return {};
    const meta = collectMeta(page.html);
    const sourceTitle = meta.ogTitle || meta.title || "";
    const name = firstUsableXhsCreatorName([
      String(sourceTitle).replace(/\s*-\s*rednote\s*$/i, "").trim()
    ]);
    const description = meta.ogDescription || meta.description || "";
    const followers = (
      description.match(/有\s*([\d.,]+\s*(?:万|千)?\+?)\s*位?粉丝/i)?.[1]
      || description.match(/([\d.,]+\s*[KMW万千]?\+?)\s+followers/i)?.[1]
      || ""
    ).replace(/\s+/g, "");
    return {
      name,
      handle: `@${userId}`,
      profileUrl: `https://www.xiaohongshu.com/user/profile/${userId}`,
      followers,
      engagement: "",
      description,
      sourceTitle
    };
  } catch {
    return {};
  }
}

async function fetchPageWithCurl(target, options = {}) {
  const maxTime = Number(options.maxTime || 15);
  const args = [
    "-L",
    "-sS",
    "--max-time",
    String(Number.isFinite(maxTime) && maxTime > 0 ? maxTime : 15),
  ];
  if (options.compressed) args.push("--compressed");
  if (options.cookies) args.push("-b", "");
  if (options.noCache) args.push("-H", "Cache-Control: no-cache", "-H", "Pragma: no-cache");
  if (!options.minimal) {
    args.push(
      "-A",
      options.userAgent || "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
      "-H",
      "Accept: text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "-H",
      "Accept-Language: zh-CN,zh;q=0.9,en;q=0.8"
    );
    if (options.referer) args.push("-e", options.referer);
  }
  args.push("-w", "\n__FINAL_URL__%{url_effective}\n__HTTP_CODE__%{http_code}", target);
  const { stdout } = await runFile("curl", args, { maxBuffer: 4 * 1024 * 1024 });
  const finalUrl = stdout.match(/\n__FINAL_URL__(.*)\n__HTTP_CODE__/)?.[1]?.trim() || target;
  const status = Number(stdout.match(/\n__HTTP_CODE__(\d+)/)?.[1] || 0);
  const html = stdout.replace(/\n__FINAL_URL__.*\n__HTTP_CODE__\d+\s*$/s, "");
  return { status, finalUrl, html };
}

function xhsPageScore(page) {
  if (!page?.html) return 0;
  const finalUrl = page.finalUrl || "";
  const meta = collectMeta(page.html);
  const ssr = parseXhsSsr(page.html);
  const post = parseXhsPost(page.html, meta, finalUrl);
  const titleName = cleanXhsTitle(meta.ogTitle || meta.title || "");
  let score = 0;

  if (canonicalRecordCreatorUrl(finalUrl) || canonicalRecordPostUrl(finalUrl)) score += 1;
  if (ssr.name || post.name) score += 4;
  else if (titleName && !isGenericXhsCreatorName(titleName)) score += 3;
  if (ssr.followers || ssr.engagement) score += 2;
  if (post.publishedAt && xhsPageHasReliablePostDate(page)) score += 2;
  if (/"basicInfo"\s*:|"nickname"\s*:|"userId"\s*:/i.test(page.html)) score += 1;
  return score;
}

function xhsPageHasReliablePostDate(page) {
  if (!page?.html) return false;
  const finalUrl = page.finalUrl || "";
  if (!canonicalRecordPostUrl(finalUrl)) return true;
  if (parseXhsExplicitPublishedText(page.html) || parseXhsVisibleDate(page.html)) return true;
  const noteId = decodeURIComponent(finalUrl.match(/\/(?:explore|discovery\/item)\/([^/?#]+)/i)?.[1] || "");
  const targetTimes = parseXhsTargetTimes(page.html, noteId);
  return Boolean(targetTimes.published || targetTimes.updated);
}

async function fetchApifyInstagram(target) {
  const actorId = apifyInstagramActor.replace("/", "~");
  const endpoint = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items?token=${encodeURIComponent(apifyToken)}`;
  const input = {
    directUrls: [target],
    resultsType: /\/(?:p|reel|reels)\//i.test(target) ? "posts" : "details",
    resultsLimit: 1
  };
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input)
  });
  const items = await response.json().catch(() => []);
  if (!response.ok) {
    const message = Array.isArray(items) ? "" : (items?.error?.message || items?.message || "");
    throw new Error(`Apify HTTP ${response.status}${message ? `: ${message}` : ""}`);
  }
  const item = Array.isArray(items) ? items[0] : items?.[0];
  if (!item || typeof item !== "object") return { ok: false, message: "Apify 没有返回 IG 数据" };
  return parseApifyInstagramItem(item, target);
}

async function fetchApifyXhsProfile(target) {
  const actorId = apifyXhsActor.replace("/", "~");
  const endpoint = `https://api.apify.com/v2/acts/${encodeURIComponent(actorId)}/run-sync-get-dataset-items?token=${encodeURIComponent(apifyToken)}`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ profileUrls: [target], includeNotes: false })
  });
  const items = await response.json().catch(() => []);
  if (!response.ok) {
    const message = Array.isArray(items) ? "" : (items?.error?.message || items?.message || "");
    throw new Error(`Apify XHS HTTP ${response.status}${message ? `: ${message}` : ""}`);
  }
  const item = Array.isArray(items) ? items[0] : items?.[0];
  return parseApifyXhsProfileItem(item, target);
}

function parseApifyInstagramItem(item, target) {
  const isPost = /\/(?:p|reel|reels)\//i.test(target) || item.type || item.shortCode || item.caption;
  const username = cleanInstagramUsername(
    item.ownerUsername || item.owner?.username || item.username || item.inputUrl?.match(/instagram\.com\/([^/?#]+)/i)?.[1] || ""
  );
  const fullName = item.ownerFullName || item.owner?.fullName || item.fullName || item.name || "";
  const profileUrl = username ? `https://www.instagram.com/${username}/` : (item.profileUrl || "");
  const postUrl = isPost ? (item.url || item.postUrl || target) : "";
  const followers = firstCount(item.followersCount, item.followers, item.followedByCount);
  const following = firstCount(item.followsCount, item.followingCount, item.following);
  const postCount = firstCount(item.postsCount, item.posts, item.mediaCount);
  const likes = firstCount(item.likesCount, item.likeCount, item.likes);
  const comments = firstCount(item.commentsCount, item.commentCount, item.comments);
  const plays = firstCount(item.videoPlayCount, item.videoViewCount, item.viewsCount, item.playCount);
  const publishedAt = normalizeApifyDate(item.timestamp || item.takenAtTimestamp || item.createdAt || item.date);

  return {
    ok: true,
    finalUrl: item.url || target,
    profileUrl: profileUrl || target,
    postUrl,
    platform: "Instagram",
    handle: username ? `@${username}` : "",
    name: fullName || username || "",
    followers,
    engagement: (postCount || following) ? `${postCount || "0"} posts · ${following || "0"} following` : "",
    following,
    postCount,
    postLikes: likes,
    postCollects: "",
    postComments: comments,
    postShares: "",
    postMetricsText: [
      likes ? `点赞 ${likes}` : "",
      comments ? `评论 ${comments}` : "",
      plays ? `播放 ${plays}` : ""
    ].filter(Boolean).join(" · "),
    redId: "",
    description: item.biography || item.caption || item.description || "",
    postTitle: item.caption || item.title || "",
    publishedAt,
    sourceTitle: "Apify Instagram Scraper",
    source: "apify"
  };
}

function cleanInstagramUsername(value) {
  const raw = String(value || "").trim().replace(/^@/, "");
  if (!raw || isInstagramReservedSegment(raw)) return "";
  return raw;
}

function firstCount(...values) {
  for (const value of values) {
    if (value === 0) return "0";
    if (value == null || value === "") continue;
    return normalizeNumber(value, "");
  }
  return "";
}

function normalizeApifyDate(value) {
  if (!value) return "";
  if (typeof value === "number") {
    const millis = value > 10_000_000_000 ? value : value * 1000;
    const date = new Date(millis);
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  }
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function collectMeta(html) {
  const get = (pattern) => (html.match(pattern)?.[1] || "").trim();
  return {
    title: decodeEntities(get(/<title[^>]*>([\s\S]*?)<\/title>/i)),
    description: decodeEntities(get(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["'][^>]*>/i) || get(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i)),
    ogTitle: decodeEntities(get(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["'][^>]*>/i) || get(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:title["'][^>]*>/i)),
    ogDescription: decodeEntities(get(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["'][^>]*>/i) || get(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:description["'][^>]*>/i)),
    articlePublishedTime: decodeEntities(get(/<meta[^>]+property=["']article:published_time["'][^>]+content=["']([^"']*)["'][^>]*>/i) || get(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']article:published_time["'][^>]*>/i))
  };
}

function parseSharedText(text, finalUrl) {
  const compact = text.replace(/\s+/g, " ").trim();
  const lower = compact.toLowerCase();
  const source = lower + finalUrl.toLowerCase();
  let platform = "";
  if (/xiaohongshu|xhslink|小红书/.test(source)) platform = "小红书";
  else if (/instagram\.com|instagr\.am|instagram/.test(source)) platform = "Instagram";
  const handleMatch = compact.match(/@([^\s:：,，的]+)/);
  const homeMatch = compact.match(/([^\s,，。|｜]{2,24})的个人主页/);
  const followerMatch = compact.match(/(?:粉丝|followers?)\s*[:：]?\s*([\d,.]+)\s*([万kKmM]?)/i)
    || compact.match(/([\d,.]+)\s*([万kKmM]?)\s*(?:粉丝|followers?)/i);
  const followingMatch = compact.match(/([\d,.]+)\s*([万kKmM]?)\s*following/i);
  const postsMatch = compact.match(/([\d,.]+)\s*([万kKmM]?)\s*posts?/i);
  const engagementMatch = compact.match(/(?:获赞与收藏|赞藏|获赞|总赞|likes?)\s*[:：]?\s*([\d,.]+)\s*([万kKmM]?)/i);
  const title = compact.split(/[-|｜]/)[0].trim().slice(0, 80);

  return {
    platform,
    profileUrl: /\/user\/profile\//.test(finalUrl) ? finalUrl : "",
    postUrl: isXhsPostReference(finalUrl) ? finalUrl : "",
    handle: handleMatch ? `@${handleMatch[1]}` : "",
    name: homeMatch ? homeMatch[1].replace(/^@/, "") : "",
    followers: followerMatch ? normalizeNumber(followerMatch[1], followerMatch[2]) : "",
    engagement: platform === "Instagram" && (postsMatch || followingMatch)
      ? `${postsMatch ? normalizeNumber(postsMatch[1], postsMatch[2]) : "0"} posts · ${followingMatch ? normalizeNumber(followingMatch[1], followingMatch[2]) : "0"} following`
      : (engagementMatch ? normalizeNumber(engagementMatch[1], engagementMatch[2]) : ""),
    postTitle: title
  };
}

function parseInstagramMeta(meta, html, finalUrl) {
  if (!/instagram\.com|instagr\.am/i.test(finalUrl)) return {};
  const read = (pattern) => decodeEntities((html.match(pattern)?.[1] || "").trim());
  const title = meta.ogTitle || meta.title || read(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)["'][^>]*>/i) || read(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const description = meta.ogDescription || meta.description || read(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']*)["'][^>]*>/i) || read(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i);
  const fallback = meta.description || description || read(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["'][^>]*>/i);
  const isPost = /\/(?:p|reel|reels)\//i.test(finalUrl);
  const titleMatch = title.match(/^(.+?)\s+\(@([^)]+)\)/);
  const descMatch = description.match(/-\s*(.+?)\s+\(@([^)]+)\)\s+on Instagram/i);
  const postTitleMatch = title.match(/^(.+?)\s+on Instagram\s*:/i) || description.match(/-\s*(.+?)\s+on Instagram\s*:/i);
  const stats = readInstagramStats([description, fallback, title, stripTags(html).slice(0, 3000)].filter(Boolean));
  const bioMatch = description.match(/on Instagram:\s*"([^"]*)"/i);
  const rawUrlHandle = finalUrl.match(/instagram\.com\/([^/?#]+)/i)?.[1] || "";
  const urlHandle = isInstagramReservedSegment(rawUrlHandle) ? "" : rawUrlHandle;
  const handle = titleMatch?.[2] || descMatch?.[2] || urlHandle;
  const following = stats.following || "";
  const postCount = stats.postCount || "";
  const publishedAt = parsePublishedAt(html, meta);
  const likeMatch = description.match(/([\d,.KMkm]+)\s+likes?/i);
  const commentMatch = description.match(/([\d,.KMkm]+)\s+comments?/i);
  const profileUrl = handle ? `https://www.instagram.com/${handle.replace(/^@/, "")}/` : finalUrl;

  return {
    platform: "Instagram",
    profileUrl,
    postUrl: isPost ? finalUrl : "",
    handle: handle ? `@${handle.replace(/^@/, "")}` : "",
    name: decodeEntities(titleMatch?.[1] || descMatch?.[1] || postTitleMatch?.[1] || ""),
    followers: stats.followers || "",
    following,
    postCount,
    postLikes: likeMatch ? normalizeNumber(likeMatch[1], "") : "",
    postComments: commentMatch ? normalizeNumber(commentMatch[1], "") : "",
    postMetricsText: [
      likeMatch ? `点赞 ${normalizeNumber(likeMatch[1], "")}` : "",
      commentMatch ? `评论 ${normalizeNumber(commentMatch[1], "")}` : ""
    ].filter(Boolean).join(" · "),
    engagement: (postCount || following) ? `${postCount || "0"} posts · ${following || "0"} following` : "",
    description: decodeEntities(bioMatch?.[1] || ""),
    postTitle: title.replace(/\s*•\s*Instagram.*/i, "").trim(),
    publishedAt
  };
}

async function fetchInstagramProfileJson(target, finalUrl) {
  const username = extractInstagramUsername(target) || extractInstagramUsername(finalUrl);
  if (!username) return {};
  try {
    const apiUrl = `https://www.instagram.com/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`;
    const json = await fetchInstagramJson(apiUrl);
    const user = json?.data?.user;
    if (!user) return {};
    const followers = user.edge_followed_by?.count;
    const following = user.edge_follow?.count;
    const postCount = user.edge_owner_to_timeline_media?.count;
    return {
      platform: "Instagram",
      profileUrl: `https://www.instagram.com/${user.username || username}/`,
      handle: user.username ? `@${user.username}` : `@${username}`,
      name: user.full_name || user.username || username,
      followers: Number.isFinite(followers) ? normalizeNumber(followers, "") : "",
      following: Number.isFinite(following) ? normalizeNumber(following, "") : "",
      postCount: Number.isFinite(postCount) ? normalizeNumber(postCount, "") : "",
      engagement: `${Number.isFinite(postCount) ? normalizeNumber(postCount, "") : "0"} posts · ${Number.isFinite(following) ? normalizeNumber(following, "") : "0"} following`,
      description: user.biography || ""
    };
  } catch {
    return {};
  }
}

async function fetchInstagramJson(apiUrl) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
    "Accept": "application/json",
    "x-ig-app-id": "936619743392459"
  };
  try {
    const response = await fetch(apiUrl, { headers });
    if (response.ok) return await response.json();
  } catch {
    // Fall through to curl. Instagram sometimes treats server fetch and curl differently.
  }
  const { stdout } = await runFile("curl", [
    "-L",
    "-sS",
    "--max-time",
    "15",
    "-A",
    headers["User-Agent"],
    "-H",
    `Accept: ${headers.Accept}`,
    "-H",
    `x-ig-app-id: ${headers["x-ig-app-id"]}`,
    apiUrl
  ], { maxBuffer: 4 * 1024 * 1024 });
  return JSON.parse(stdout);
}

function extractInstagramUsername(value) {
  const match = String(value || "").match(/instagram\.com\/([^/?#]+)/i);
  const username = match?.[1]?.replace(/^@/, "") || "";
  if (!username || isInstagramReservedSegment(username)) return "";
  return decodeURIComponent(username);
}

function isInstagramReservedSegment(value) {
  return ["accounts", "p", "reel", "reels", "explore", "stories", "tv"].includes(String(value || "").toLowerCase());
}

function readInstagramStats(sources) {
  const sourceList = Array.isArray(sources) ? sources : [sources];
  let compact = "";
  const readLabel = (label) => {
    const after = compact.match(new RegExp(`([\\d,.]+)\\s*([KkMm]?)\\s*${label}`, "i"));
    const before = compact.match(new RegExp(`${label}\\s*[:：]?\\s*([\\d,.]+)\\s*([KkMm]?)`, "i"));
    const match = after || before;
    return match ? normalizeNumber(match[1], match[2]) : "";
  };
  for (const source of sourceList) {
    compact = String(source || "").replace(/\s+/g, " ");
    const stats = {
      followers: readLabel("followers?"),
      following: readLabel("following"),
      postCount: readLabel("posts?")
    };
    if ([stats.followers, stats.following, stats.postCount].filter(Boolean).length >= 2) return stats;
  }
  return { followers: "", following: "", postCount: "" };
}

function parseXhsPost(html, meta, finalUrl) {
  if (!/xiaohongshu\.com|xhslink\.(?:com|cn)|(?:rnote|rednote)\.com/i.test(finalUrl) || !isXhsPostReference(finalUrl)) return {};
  const read = (pattern) => decodeEscaped(html.match(pattern)?.[1] || "");
  const postTitle = cleanXhsTitle(meta.ogTitle || meta.title || "");
  const name = read(/"user":\{[\s\S]{0,800}?"nickname":"((?:\\.|[^"])*)"/)
    || read(/"author":\{[\s\S]{0,800}?"nickname":"((?:\\.|[^"])*)"/)
    || read(/"nickname":"((?:\\.|[^"])*)","avatar"/);
  const userId = read(/"user":\{[\s\S]{0,800}?"userId":"([^"]+)"/)
    || read(/"author":\{[\s\S]{0,800}?"userId":"([^"]+)"/);
    const noteId = decodeURIComponent(finalUrl.match(/\/(?:explore|discovery\/item)\/([^/?#]+)/i)?.[1] || "");
    const publishedAt = parseXhsPublishedAt(html, meta, noteId);
  const counts = parseXhsPostCounts(html);
  return {
    name,
    handle: userId ? `@${userId}` : "",
    profileUrl: userId ? `https://www.xiaohongshu.com/user/profile/${userId}` : "",
    postUrl: finalUrl,
    postTitle,
    publishedAt,
    ...counts,
    description: meta.description || meta.ogDescription || ""
  };
}

function firstUsableXhsCreatorName(values) {
  for (const value of values || []) {
    const name = String(value || "").trim();
    if (isGenericXhsCreatorName(name)) continue;
    return name;
  }
  return "";
}

function parseRednotePost(html, finalUrl, noteId = "") {
  const scripts = Array.from(String(html || "").matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
  ));
  const articles = [];
  for (const match of scripts) {
    try {
      const parsed = JSON.parse(decodeEntities(match[1]).trim());
      const values = Array.isArray(parsed) ? parsed : [parsed];
      for (const value of values) {
        if (Array.isArray(value?.["@graph"])) articles.push(...value["@graph"]);
        else articles.push(value);
      }
    } catch {}
  }

  const article = articles.find((item) => {
    if (!item || !/article/i.test(String(item["@type"] || ""))) return false;
    const pageId = String(item.mainEntityOfPage?.["@id"] || item.url || "");
    return !noteId || !pageId || pageId.includes(noteId);
  }) || articles.find((item) => /article/i.test(String(item?.["@type"] || ""))) || {};

  const author = Array.isArray(article.author) ? article.author[0] : article.author;
  const name = firstUsableXhsCreatorName([
    typeof author === "string" ? author : author?.name
  ]);
  const profileUrl = canonicalRecordCreatorUrl(
    (typeof author === "object" ? (author?.url || author?.sameAs || "") : "")
      || findRednoteAuthorProfileUrl(html, name)
  );
  const postLikes = readMetaContent(html, "og:xhs:note_like");
  const postCollects = readMetaContent(html, "og:xhs:note_collect");
  const postComments = readMetaContent(html, "og:xhs:note_comment");
  const postShares = readMetaContent(html, "og:xhs:note_share");
  return {
    name,
    handle: "",
    profileUrl,
    postUrl: finalUrl,
    postTitle: cleanXhsTitle(String(article.headline || "")).replace(/\s*-\s*rednote\s*$/i, ""),
    publishedAt: "",
    postLikes,
    postCollects,
    postComments,
    postShares,
    postMetricsText: [
      postLikes ? `点赞 ${postLikes}` : "",
      postCollects ? `收藏 ${postCollects}` : "",
      postComments ? `评论 ${postComments}` : "",
      postShares ? `转发 ${postShares}` : ""
    ].filter(Boolean).join(" · "),
    description: String(article.description || ""),
    sourceTitle: String(article.headline || "")
  };
}

function findRednoteAuthorProfileUrl(html, authorName) {
  const name = String(authorName || "").trim();
  if (!name) return "";
  const source = String(html || "");
  const links = source.matchAll(/href=["'](?:https?:\/\/(?:www\.)?rednote\.com)?\/user\/profile\/([^"'/?#]+)[^"']*["']/gi);
  for (const match of links) {
    const nearby = decodeEntities(stripTags(source.slice(match.index || 0, (match.index || 0) + 1200)))
      .replace(/\s+/g, " ");
    if (!nearby.includes(name)) continue;
    return `https://www.xiaohongshu.com/user/profile/${decodeURIComponent(match[1])}`;
  }
  return "";
}

function readMetaContent(html, name) {
  const escaped = String(name || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const first = new RegExp(`<meta[^>]+(?:name|property)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`, "i");
  const second = new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:name|property)=["']${escaped}["'][^>]*>`, "i");
  return normalizeSocialCount(decodeEntities(html.match(first)?.[1] || html.match(second)?.[1] || ""));
}

function parseXhsPostCounts(html) {
  const source = decodeEntities(html);
  const readCount = (keys) => {
    for (const key of keys) {
      const patterns = [
        new RegExp(`"${key}"\\s*:\\s*"?([\\d,.万kKmM+]+)"?`, "i"),
        new RegExp(`"${key}"\\s*:\\s*\\{[^}]*"count"\\s*:\\s*"?([\\d,.万kKmM+]+)"?`, "i")
      ];
      for (const pattern of patterns) {
        const match = source.match(pattern);
        if (match?.[1]) return normalizeSocialCount(match[1]);
      }
    }
    return "";
  };
  const postLikes = readCount(["likedCount", "likeCount", "liked_count", "likes", "likesCount"]);
  const postCollects = readCount(["collectedCount", "collectCount", "collected_count", "favoriteCount", "favCount", "collects"]);
  const postComments = readCount(["commentCount", "commentsCount", "comment_count", "comments"]);
  const postShares = readCount(["shareCount", "share_count", "shares"]);
  return {
    postLikes,
    postCollects,
    postComments,
    postShares,
    postMetricsText: [
      postLikes ? `点赞 ${postLikes}` : "",
      postCollects ? `收藏 ${postCollects}` : "",
      postComments ? `评论 ${postComments}` : "",
      postShares ? `转发 ${postShares}` : ""
    ].filter(Boolean).join(" · ")
  };
}

function parseXhsPublishedAt(html, meta = {}, noteId = "") {
  const explicitTextDate = parseXhsExplicitPublishedText(html);
  if (explicitTextDate) return explicitTextDate;

  const targetTimes = parseXhsTargetTimes(html, noteId);
  if (targetTimes.published) return timestampToIso(targetTimes.published);
  if (targetTimes.updated) return timestampToIso(targetTimes.updated);

  const visibleDate = parseXhsVisibleDate(html);
  if (visibleDate) return visibleDate;

  return "";
}

function parseXhsTargetTimes(html, noteId) {
  if (!noteId) return { published: "", created: "", updated: "" };
  const marker = `"noteId":"${noteId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`;
  const index = html.search(new RegExp(marker, "i"));
  if (index < 0) {
    const uniqueUpdated = [...new Set([...html.matchAll(/"lastUpdateTime"\s*:\s*"?([0-9]{10,13})"?/ig)].map((match) => match[1]))];
    const uniqueCreated = [...new Set([...html.matchAll(/"time"\s*:\s*"?([0-9]{10,13})"?/ig)].map((match) => match[1]))];
    return {
      published: "",
      updated: uniqueUpdated.length === 1 ? uniqueUpdated[0] : "",
      created: uniqueCreated.length === 1 ? uniqueCreated[0] : ""
    };
  }

  const before = html.slice(Math.max(0, index - 6000), index + marker.length);
  const after = html.slice(index, Math.min(html.length, index + 30000));
  const scope = `${before}${after}`;
  const publicationKeys = [
    "firstPublishTime",
    "notePublishTime",
    "publishDateTime",
    "publishDate",
    "publish_time"
  ];
  let published = "";
  for (const key of publicationKeys) {
    published = scope.match(new RegExp(`"${key}"\\s*:\\s*"?([0-9]{10,13})"?`, "i"))?.[1] || "";
    if (published) break;
  }
  const updatedMatches = [...before.matchAll(/"lastUpdateTime"\s*:\s*"?([0-9]{10,13})"?/ig)];
  const updated = updatedMatches.at(-1)?.[1] || "";
  const created = after.match(/"time"\s*:\s*"?([0-9]{10,13})"?/i)?.[1] || "";
  return { published, created, updated };
}

function parseXhsNoteTime(html) {
  const patterns = [
    /"time"\s*:\s*([0-9]{10,13})\s*,\s*"lastUpdateTime"/i,
    /"tagList"\s*:\s*\[[\s\S]{0,6000}?\]\s*,\s*"time"\s*:\s*([0-9]{10,13})\s*,\s*"shareInfo"/i,
    /"note"\s*:\s*\{[\s\S]{0,250000}?"time"\s*:\s*([0-9]{10,13})\s*,\s*"shareInfo"/i,
    /"noteId"\s*:\s*"[^"]+"\s*,\s*"desc"\s*:[\s\S]{0,250000}?"time"\s*:\s*([0-9]{10,13})/i
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (match?.[1]) return match[1];
  }
  return "";
}

function parseXhsVisibleDate(html) {
  const source = decodeEntities(stripTags(html)).replace(/\s+/g, " ");
  const match = source.match(/(?:发布于|发表于|发布时间|发布)\s*[:：]?\s*(\d{1,2})-(\d{1,2})/i)
    || source.match(/(?:^|[\s·|｜])(\d{1,2})-(\d{1,2})\s+(?:新加坡|中国|上海|北京|广东|浙江|江苏|IP属地)(?=\s|$)/i);
  if (!match) return "";
  const serverTime = Number(html.match(/"serverTime"\s*:\s*([0-9]{10,13})/)?.[1] || "");
  const base = Number.isFinite(serverTime) && serverTime > 0 ? new Date(serverTime) : new Date();
  const year = base.getFullYear();
  return datePartsToIso(year, Number(match[1]), Number(match[2]));
}

function parseXhsExplicitPublishedText(html) {
  const source = decodeEntities(stripTags(html)).replace(/\s+/g, " ");
  const patterns = [
    /(?:发布于|发表于|发布时间|发布)\s*[:：]?\s*(20\d{2})[年./-]\s*(\d{1,2})[月./-]\s*(\d{1,2})(?:日)?(?:\s+(\d{1,2}):(\d{2}))?/i,
    /(?:发布于|发表于|发布时间|发布)\s*[:：]?\s*(\d{1,2})[月./-]\s*(\d{1,2})(?:日)?(?:\s+(\d{1,2}):(\d{2}))?/i
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const hasYear = match[1]?.length === 4;
    const year = hasYear ? Number(match[1]) : new Date().getFullYear();
    const month = Number(hasYear ? match[2] : match[1]);
    const day = Number(hasYear ? match[3] : match[2]);
    const hour = Number(hasYear ? match[4] || 12 : match[3] || 12);
    const minute = Number(hasYear ? match[5] || 0 : match[4] || 0);
    const iso = datePartsToIso(year, month, day, hour, minute);
    if (iso) return iso;
  }
  return "";
}

function findXhsNoteTimestamp(html, key) {
  const pattern = new RegExp(`"${key}"\\s*:\\s*"?([0-9]{10,13})"?`, "ig");
  let match;
  while ((match = pattern.exec(html))) {
    const start = Math.max(0, match.index - 900);
    const end = Math.min(html.length, match.index + 900);
    const context = html.slice(start, end);
    if (/lastUpdate|updateTime|updated|editTime|edited|更新时间|编辑于|修改/i.test(context)) continue;
    if (!/note|笔记|explore|desc|title|interact|liked|collect|comment|share/i.test(context)) continue;
    return match[1];
  }
  return "";
}

function datePartsToIso(year, month, day, hour = 12, minute = 0) {
  if (!year || !month || !day) return "";
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return "";
  return date.toISOString();
}

function parsePublishedAt(html, meta = {}) {
  const direct = [
    meta.articlePublishedTime,
    html.match(/<meta[^>]+itemprop=["']datePublished["'][^>]+content=["']([^"']+)["'][^>]*>/i)?.[1],
    html.match(/<meta[^>]+property=["']video:release_date["'][^>]+content=["']([^"']+)["'][^>]*>/i)?.[1],
    html.match(/<time[^>]+datetime=["']([^"']+)["'][^>]*>/i)?.[1],
    html.match(/"datePublished"\s*:\s*"([^"]+)"/i)?.[1],
    html.match(/"uploadDate"\s*:\s*"([^"]+)"/i)?.[1]
  ].filter(Boolean).map(decodeEntities).find(Boolean);
  if (direct) return direct;

  const timestamp = [
    html.match(/"taken_at_timestamp"\s*:\s*(\d{10,13})/i)?.[1],
    html.match(/"taken_at"\s*:\s*(\d{10,13})/i)?.[1],
    html.match(/"publishTime"\s*:\s*(\d{10,13})/i)?.[1]
  ].find(Boolean);
  if (!timestamp) return "";
  return timestampToIso(timestamp);
}

function timestampToIso(timestamp) {
  const ms = String(timestamp).length === 10 ? Number(timestamp) * 1000 : Number(timestamp);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : "";
}

function parseXhsSsr(html) {
  const read = (pattern) => decodeEscaped(html.match(pattern)?.[1] || "");
  const readInteraction = (label, type) => {
    const byLabel = html.match(new RegExp(`"name":"${label}","count":"([^"]+)"`));
    if (byLabel) return decodeEscaped(byLabel[1]);
    const byType = html.match(new RegExp(`"count":"([^"]+)","i18nCount":"[^"]*","type":"${type}"`));
    return byType ? decodeEscaped(byType[1]) : "";
  };

  return {
    name: read(/"basicInfo":\{[\s\S]*?"nickname":"([^"]+)"/),
    redId: read(/"basicInfo":\{[\s\S]*?"redId":"([^"]+)"/),
    description: read(/"basicInfo":\{[\s\S]*?"desc":"((?:\\.|[^"])*)"/),
    // 2026-11：小红书跳转 rednote.com 后，未登录只给区间（"fans":"1k+","likeAndCollect":"10k+"），不再给精确数
    followers: readInteraction("粉丝", "fans") || bucketCount(read(/"fans":"([^"]+)"/)),
    engagement: readInteraction("获赞与收藏", "interaction") || bucketCount(read(/"likeAndCollect":"([^"]+)"/))
  };
}

function bucketCount(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  const m = value.match(/^([\d.]+)\s*([kKwW万千]?)(\+?)$/);
  if (!m) return value;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  let text = value;
  if (unit === "k" || unit === "千") text = n >= 10 ? `${n / 10}万` : `${n}千`;
  else if (unit === "w" || unit === "万") text = `${n}万`;
  else text = m[1];
  return `${text}${m[3] ? "+" : ""}`;
}

function parseXhsVisibleProfile(html, meta = {}) {
  const sources = [
    meta.ogTitle,
    meta.title,
    meta.ogDescription,
    meta.description,
    stripTags(html).slice(0, 8000)
  ].filter(Boolean).map((value) => decodeEntities(value).replace(/\s+/g, " ").trim());
  const source = sources.join(" ");
  let name = "";
  for (const value of sources) {
    const personalHome = value.match(/^@?([^@|｜,，。]{1,40}?)\s*的个人主页/i);
    const xhsIntro = value.match(/^@?([^@|｜,，。]{1,24}?)\s*(?:在|于)[「“"]?小红书/i);
    const match = personalHome || xhsIntro;
    if (match?.[1]) {
      name = match[1].replace(/^@/, "").trim();
      break;
    }
  }
  if (!name) {
    const titleName = cleanXhsTitle(meta.ogTitle || meta.title || "").replace(/^@/, "").trim();
    if (titleName.length <= 40) name = titleName;
  }
  const followerMatch = source.match(/(?:有|拥有)\s*([\d,.]+)\s*([万kKmM]?)\s*位?粉丝/i);
  const followingMatch = source.match(/已关注\s*([\d,.]+)\s*([万kKmM]?)(?:人|位)?/i);
  const redIdMatch = source.match(/小红书号\s*[:：]?\s*([A-Za-z0-9_-]{3,32})/i);

  return {
    name: isGenericXhsCreatorName(name) ? "" : name,
    followers: followerMatch ? normalizeNumber(followerMatch[1], followerMatch[2]) : "",
    following: followingMatch ? normalizeNumber(followingMatch[1], followingMatch[2]) : "",
    redId: redIdMatch?.[1] || ""
  };
}

function decodeEscaped(text) {
  if (!text) return "";
  try {
    return JSON.parse(`"${text.replace(/"/g, '\\"')}"`);
  } catch {
    return text.replace(/\\u002F/g, "/").replace(/\\n/g, "\n");
  }
}

function cleanXhsTitle(title) {
  return title
    .replace(/\s*[-｜|]\s*小红书.*/i, "")
    .replace(/\s*小红书.*/i, "")
    .trim();
}

function normalizeNumber(value, unit) {
  const number = Number(String(value).replace(/,/g, ""));
  if (!Number.isFinite(number)) return `${value}${unit || ""}`;
  if (unit === "万") return String(Math.round(number * 10000)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (/k/i.test(unit)) return String(Math.round(number * 1000)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  if (/m/i.test(unit)) return String(Math.round(number * 1000000)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return String(Math.round(number)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function normalizeSocialCount(value) {
  const raw = String(value || "").trim();
  const match = raw.match(/^([\d,.]+)\s*([万kKmM+]*)$/);
  if (!match) return raw;
  const unit = match[2] || "";
  if (unit.includes("+")) return `${normalizeNumber(match[1], unit.replace("+", ""))}+`;
  return normalizeNumber(match[1], unit);
}

function stripTags(html) {
  return decodeEntities(html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "));
}

function decodeEntities(text) {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)));
}

function sendJson(res, payload, status = 200) {
  writeCors(res, status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function writeCors(res, status, headers = {}) {
  res.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Accept, Content-Type",
    ...headers
  });
}
