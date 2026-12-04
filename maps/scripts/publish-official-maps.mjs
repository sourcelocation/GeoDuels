#!/usr/bin/env node

import { createHash } from "node:crypto";
import { appendFile, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

const DEFAULT_API_BASE = "https://geoduels.io";
const MIN_LOCATIONS = 5;

function usage() {
  return `Publish generated official maps as you, through the API the web client uses.

Usage:
  GEODUELS_ACCESS_TOKEN=<token> node maps/scripts/publish-official-maps.mjs --manifest <file> [options]

Options:
  --api-base <url>   API to publish to (default: ${DEFAULT_API_BASE})
  --only <list>      Comma-separated regions or codes to publish, e.g. VN,country:TH
  --journal <file>   Progress journal (default: <manifest>.published.jsonl)
  --publish          Write the maps; without it the script only prints its plan
  --help             Show this help

Each manifest entry names a JSON file of locations and the map it belongs to:
either "mapId", or "region" (country:VN, continent:EUROPE) for the official map
that stands for it. A map that has a region but no official map yet is created
from your account and marked official. Every other map gets its locations
replaced in place.

GEODUELS_ACCESS_TOKEN is the access token of a signed-in staff account that
manages maps. The script stops at the first map that fails, such as when the
token expires after a few minutes; running it again, with a fresh token if that
was the cause, picks up where it stopped.
`;
}

export function parseArgs(argv, env = process.env) {
  const options = { apiBase: DEFAULT_API_BASE, publish: false, only: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--publish") options.publish = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
      const value = argv[++i];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
      options[key] = value;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  if (options.help) return options;
  if (!options.manifest) throw new Error("--manifest is required");
  options.manifest = resolve(options.manifest);
  options.journal = resolve(options.journal || `${options.manifest}.published.jsonl`);
  options.only = parseOnly(options.only);
  options.accessToken = String(env.GEODUELS_ACCESS_TOKEN || "").trim();
  if (options.publish && !options.accessToken) throw new Error("GEODUELS_ACCESS_TOKEN is required with --publish");
  return options;
}

function parseOnly(value) {
  if (!value) return null;
  const only = value.split(",").map((entry) => entry.trim().toUpperCase()).filter(Boolean);
  if (only.length === 0) throw new Error("--only must name at least one region");
  return new Set(only);
}

// normalizeRegion writes a region as the API reports it: country:VN.
export function normalizeRegion(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const [kind, code, ...rest] = raw.split(":").map((part) => part.trim());
  if (rest.length > 0 || !["country", "continent"].includes(kind.toLowerCase()) || !code) {
    throw new Error(`region must be country:<code> or continent:<code>, got ${raw}`);
  }
  return `${kind.toLowerCase()}:${code.toUpperCase()}`;
}

export function manifestEntries(manifest, manifestDir) {
  const maps = Array.isArray(manifest) ? manifest : manifest?.maps;
  if (!Array.isArray(maps)) throw new Error("manifest must be an array or an object with a maps array");
  return maps.map((entry, index) => {
    const region = normalizeRegion(entry.region);
    const mapId = String(entry.mapId || "").trim();
    if (!region && !mapId) throw new Error(`manifest entry ${index} needs a region or a mapId`);
    if (!entry.file) throw new Error(`manifest entry ${index} needs a file`);
    return {
      key: mapId || region,
      region,
      mapId,
      file: isAbsolute(entry.file) ? entry.file : resolve(manifestDir, entry.file),
      displayName: String(entry.displayName || "").trim(),
      description: String(entry.description || "").trim(),
      difficulty: entry.difficulty || "normal",
      thumbnailKey: String(entry.thumbnailKey || "").trim(),
    };
  });
}

export function selected(entry, only) {
  if (!only) return true;
  const code = entry.region.split(":")[1] || "";
  return only.has(entry.key.toUpperCase()) || only.has(code);
}

// inspectLocations counts the rows the API keeps: in range, and not a repeat
// of an earlier coordinate or panorama.
export function inspectLocations(value) {
  const raw = Array.isArray(value) ? value : value?.customCoordinates;
  if (!Array.isArray(raw)) throw new Error("map JSON must be an array or include customCoordinates");
  const seenPanos = new Set();
  const seenCoords = new Set();
  let valid = 0;
  for (const row of raw) {
    const { lat, lng } = row || {};
    const panoId = String(row?.panoId || row?.extra?.panoId || "").trim();
    if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) continue;
    const coord = `${lat.toFixed(8)}:${lng.toFixed(8)}`;
    if (seenCoords.has(coord) || (panoId && (seenPanos.has(panoId) || panoId.length > 255))) continue;
    seenCoords.add(coord);
    if (panoId) seenPanos.add(panoId);
    valid += 1;
  }
  return { raw: raw.length, valid };
}

export function problemsOf(entry, counts) {
  const problems = [];
  if (counts.valid < MIN_LOCATIONS) problems.push(`only ${counts.valid} valid locations`);
  if (!entry.mapId && !entry.displayName) problems.push("no displayName to create the map with");
  if (!entry.mapId && !entry.thumbnailKey) problems.push("no thumbnailKey to create the map with");
  return problems;
}

// foldJournal reduces the journal to the latest known step per map.
export function foldJournal(text) {
  const state = new Map();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const step = JSON.parse(line);
    state.set(step.key, { ...state.get(step.key), ...step });
  }
  return state;
}

async function readJournal(path) {
  try {
    return foldJournal(await readFile(path, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return new Map();
    throw error;
  }
}

// planEntry decides what publishing an entry takes: which map receives the
// locations, whether they still need uploading, and whether the map still
// needs marking official.
export function planEntry(entry, officialByRegion, journal) {
  const official = entry.region ? officialByRegion.get(entry.region) : undefined;
  const recorded = journal.get(entry.key);
  const mapId = entry.mapId || official?.id || recorded?.mapId || "";
  return {
    ...entry,
    mapId,
    upload: !(mapId && recorded?.mapId === mapId && recorded?.sha256 === entry.sha256),
    markOfficial: !entry.mapId && !official,
  };
}

export function officialMapsByRegion(maps) {
  const byRegion = new Map();
  for (const map of maps) {
    if (!map.official || !map.officialRegion) continue;
    const region = normalizeRegion(map.officialRegion);
    if (byRegion.has(region)) throw new Error(`two official maps stand for ${region}: ${byRegion.get(region).id} and ${map.id}`);
    byRegion.set(region, map);
  }
  return byRegion;
}

function client(options) {
  const headers = { Authorization: `Bearer ${options.accessToken}` };
  async function request(path, init) {
    const response = await fetch(new URL(path, options.apiBase), { ...init, headers: { ...headers, ...init?.headers } });
    if (response.status === 401) throw new Error("the access token expired or is not valid: export a fresh GEODUELS_ACCESS_TOKEN");
    if (!response.ok) throw new Error(`${init?.method || "GET"} ${path}: HTTP ${response.status} ${(await response.text()).trim()}`);
    return response.json();
  }
  function locationsForm(entry, bytes) {
    const body = new FormData();
    body.set("file", new Blob([bytes], { type: "application/json" }), basename(entry.file));
    return body;
  }
  return {
    listOfficialMaps: () => request("/api/maps?scope=official"),
    replaceLocations: (entry, bytes) => request(`/api/maps/${encodeURIComponent(entry.mapId)}/locations`, { method: "PUT", body: locationsForm(entry, bytes) }),
    createMap: (entry, bytes) => {
      const body = locationsForm(entry, bytes);
      body.set("displayName", entry.displayName);
      body.set("description", entry.description);
      body.set("visibility", "public");
      body.set("difficulty", entry.difficulty);
      body.set("thumbnailKey", entry.thumbnailKey);
      return request("/api/maps", { method: "POST", body });
    },
    markOfficial: (mapId, region) => request(`/api/maps/${encodeURIComponent(mapId)}/official`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ region }),
    }),
  };
}

// publishEntry uploads an entry's locations and marks its map official, as the
// plan asks, and returns the map's id.
async function publishEntry(api, entry, journalPath) {
  const record = (step) => appendFile(journalPath, `${JSON.stringify({ key: entry.key, at: new Date().toISOString(), ...step })}\n`, "utf8");
  let mapId = entry.mapId;
  if (entry.upload) {
    const bytes = await readFile(entry.file);
    const map = mapId ? await api.replaceLocations(entry, bytes) : await api.createMap(entry, bytes);
    mapId = map.id;
    await record({ mapId, sha256: entry.sha256, locationCount: map.locationCount });
    if (map.locationCount !== entry.counts.valid) {
      console.log(`[warn] ${entry.key}: the API kept ${map.locationCount} of ${entry.counts.valid} locations`);
    }
  }
  if (entry.markOfficial) {
    await api.markOfficial(mapId, entry.region);
    await record({ official: true });
  }
  return mapId;
}

function describe(entry) {
  const steps = [];
  if (entry.upload) steps.push(entry.mapId ? "replace locations" : "create map");
  if (entry.markOfficial) steps.push(`mark official as ${entry.region}`);
  return steps.length ? steps.join(", then ") : "up to date";
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  const manifest = JSON.parse(await readFile(options.manifest, "utf8"));
  const entries = manifestEntries(manifest, dirname(options.manifest)).filter((entry) => selected(entry, options.only));
  const blocked = [];
  for (const entry of entries) {
    const bytes = await readFile(entry.file);
    entry.sha256 = createHash("sha256").update(bytes).digest("hex");
    entry.counts = inspectLocations(JSON.parse(bytes.toString("utf8")));
    const problems = problemsOf(entry, entry.counts);
    if (problems.length) blocked.push(`${entry.key}: ${problems.join(", ")}`);
  }
  if (blocked.length) throw new Error(`Fix these entries first:\n  ${blocked.join("\n  ")}`);

  const api = client(options);
  const officialByRegion = officialMapsByRegion(await api.listOfficialMaps());
  const journal = await readJournal(options.journal);
  const plan = entries.map((entry) => planEntry(entry, officialByRegion, journal));
  for (const entry of plan) {
    console.log(`[plan] ${entry.key.padEnd(24)} ${String(entry.counts.valid).padStart(7)} locations: ${describe(entry)}`);
  }
  if (!options.publish) {
    console.log("Dry run. Pass --publish to write these maps.");
    return;
  }

  const pending = plan.filter((entry) => entry.upload || entry.markOfficial);
  for (const [index, entry] of pending.entries()) {
    try {
      console.log(`[done] ${entry.key} -> ${await publishEntry(api, entry, options.journal)}`);
    } catch (error) {
      throw new Error(`${entry.key}: ${error.message}\nStopped after ${index} of ${pending.length} maps. Run again to continue.`);
    }
  }
  console.log(`Published ${pending.length} maps; ${plan.length - pending.length} were already up to date.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
