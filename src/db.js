/**
 * db.js — Persistent data layer
 *
 * - When MONGODB_URI is set (Vercel / production): stores data in MongoDB Atlas.
 *   Data survives container restarts and cold starts indefinitely.
 * - When MONGODB_URI is not set (local dev): falls back to the JSON file in /data.
 *
 * Public API (unchanged from previous version):
 *   db.initialize()  — async, call once via middleware before handling requests
 *   db.load()        — sync, returns in-memory cached data
 *   db.save(data)    — sync, updates cache + fires async write to MongoDB or file
 *   db.nextId()      — sync, returns a unique string ID
 */

'use strict';

const fs   = require('fs');
const path = require('path');

// ── Seed / empty templates ──────────────────────────────────────────────────
const ORIGINAL_DB = path.join(__dirname, '..', 'data', 'db.json');
let SEED_DATA = null;
try { SEED_DATA = require('../data/db.json'); } catch (_) {}

const EMPTY = { users: [], accounts: [], leads: [], campaigns: [], logs: [] };

// ── In-memory cache ─────────────────────────────────────────────────────────
let cachedData  = null;
let initialized = false;

// ── MongoDB state ────────────────────────────────────────────────────────────
const MONGO_URI = process.env.MONGODB_URI;
const DB_NAME   = 'oureach_ai';
const DOC_ID    = 'appdata';

let mongoClient     = null;
let mongoCollection = null;

async function getMongoCollection() {
  if (mongoCollection) return mongoCollection;
  const { MongoClient } = require('mongodb');
  mongoClient = new MongoClient(MONGO_URI, {
    serverSelectionTimeoutMS: 5000,
    connectTimeoutMS: 5000
  });
  await mongoClient.connect();
  mongoCollection = mongoClient.db(DB_NAME).collection('appdata');
  return mongoCollection;
}

// ── File-based helpers (local dev fallback) ──────────────────────────────────
const isVercel  = !!(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
const FILE_PATH = isVercel ? path.join('/tmp', 'db.json') : ORIGINAL_DB;

function fileLoad() {
  try {
    if (!fs.existsSync(FILE_PATH)) {
      const seed = JSON.parse(JSON.stringify(SEED_DATA || EMPTY));
      fs.writeFileSync(FILE_PATH, JSON.stringify(seed, null, 2));
      return seed;
    }
    return JSON.parse(fs.readFileSync(FILE_PATH, 'utf-8'));
  } catch (_) {
    return JSON.parse(JSON.stringify(SEED_DATA || EMPTY));
  }
}

function fileSave(data) {
  try {
    const dir = path.dirname(FILE_PATH);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(FILE_PATH, JSON.stringify(data, null, 2));
  } catch (_) {}
}

// ── initialize() — call once before handling any request ────────────────────
async function initialize() {
  if (initialized) return;

  if (MONGO_URI) {
    // ── MongoDB path ──────────────────────────────────────────────────────
    try {
      const col = await getMongoCollection();
      const doc = await col.findOne({ _id: DOC_ID });

      if (doc) {
        // Existing data in MongoDB
        cachedData = {
          users:     doc.users     || [],
          accounts:  doc.accounts  || [],
          leads:     doc.leads     || [],
          campaigns: doc.campaigns || [],
          logs:      doc.logs      || []
        };

        // Merge any seed users not yet in Mongo (e.g. newly added in db.json)
        if (SEED_DATA && Array.isArray(SEED_DATA.users)) {
          for (const u of SEED_DATA.users) {
            if (!cachedData.users.some(x => x.id === u.id || x.email.toLowerCase() === u.email.toLowerCase())) {
              cachedData.users.push(u);
            }
          }
        }
      } else {
        // First run — seed Mongo from db.json
        cachedData = JSON.parse(JSON.stringify(SEED_DATA || EMPTY));
        await col.replaceOne(
          { _id: DOC_ID },
          { _id: DOC_ID, ...cachedData },
          { upsert: true }
        );
      }
      console.log('✅ Connected to MongoDB Atlas — data is now persistent.');
    } catch (err) {
      console.error('⚠️  MongoDB init failed, falling back to file:', err.message);
      cachedData = fileLoad();
    }
  } else {
    // ── File path (local dev) ─────────────────────────────────────────────
    cachedData = fileLoad();
    console.log('💾 Using local JSON file for storage (set MONGODB_URI to enable MongoDB).');
  }

  initialized = true;
}

// ── load() — synchronous, returns cached data ────────────────────────────────
function load() {
  // If called before initialize (shouldn't happen with middleware), return seed
  return cachedData || JSON.parse(JSON.stringify(SEED_DATA || EMPTY));
}

// ── save() — sync cache update + async write to MongoDB or file ──────────────
function save(data) {
  cachedData = data;

  if (MONGO_URI) {
    getMongoCollection()
      .then(col => col.replaceOne(
        { _id: DOC_ID },
        { _id: DOC_ID, ...data },
        { upsert: true }
      ))
      .catch(err => console.error('⚠️  MongoDB save error:', err.message));
  } else {
    fileSave(data);
  }
}

// ── nextId() ─────────────────────────────────────────────────────────────────
let _counter = Date.now();
function nextId() {
  _counter += 1;
  return String(_counter);
}

module.exports = { initialize, load, save, nextId };
