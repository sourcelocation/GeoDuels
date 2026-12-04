#!/usr/bin/env node

import { spawn } from "node:child_process";
import { access, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const configDir = join(repoRoot, "maps", "config");
const SEEDS_FILE = "informed-seeds-locations.json";
// A country map grows with the square root of its coverage, counted as
// locations at least 1 km apart: a country with little coverage gets a small
// map sampled closely, and one with a lot a big map sampled sparsely.
const LOCATIONS_PER_ROOT_COVERAGE = 50;
const MIN_TARGET = 100;
const MAX_TARGET = 20_000;
// A map needs at least this many locations; the API refuses fewer.
const MIN_MAP_LOCATIONS = 5;

function usage() {
  return `Generate the official maps with Vali: the World map and one map per country.

Usage:
  node maps/scripts/generate-official-maps.mjs --out <dir> [options]

Options:
  --countries <list>    Comma-separated country codes (default: every country downloaded)
  --skip-world          Generate country maps only
  --world-map-id <id>   The World map's id, to publish it with the country maps
  --vali <path>         Vali executable (default: vali)
  --help                Show this help

Vali reads its data from VALI_DOWNLOAD_FOLDER, as after "vali download".

Every map follows maps/config: three in four locations lie within 2 km of
dense coverage (each country's "informed" seeds, generated first), the rest
anywhere. A country map's size follows its coverage: ${LOCATIONS_PER_ROOT_COVERAGE} locations per
square root of its locations 1 km apart, from ${MIN_TARGET} to ${MAX_TARGET}.

Each run that finished is kept, so running again generates only what is
missing, such as countries downloaded since. <out>/official-maps.json lists
the maps for maps/scripts/publish-official-maps.mjs.
`;
}

export function parseArgs(argv) {
  const options = { vali: "vali", skipWorld: false, countries: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--skip-world") options.skipWorld = true;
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
  if (!options.out) throw new Error("--out is required");
  options.out = resolve(options.out);
  if (options.countries) {
    options.countries = options.countries.split(",").map((code) => code.trim().toUpperCase()).filter(Boolean);
    if (options.countries.length === 0) throw new Error("--countries must name at least one country");
  }
  return options;
}

// targetFor is how many locations a country map with this coverage gets.
export function targetFor(coverage) {
  return Math.min(MAX_TARGET, Math.max(MIN_TARGET, Math.round(LOCATIONS_PER_ROOT_COVERAGE * Math.sqrt(coverage))));
}

// countryConfig is the country template for one country of this coverage,
// weighted by its own subdivision weights where there are any and Vali's
// defaults where not.
export function countryConfig(template, country, coverage, subdivisionWeights) {
  const config = structuredClone(template);
  config.countryCodes = [country];
  config.distributionStrategy = { ...config.distributionStrategy, locationCountGoal: targetFor(coverage) };
  if (subdivisionWeights) config.subdivisionDistribution = { [country]: subdivisionWeights };
  return config;
}

export function countryName(country) {
  return new Intl.DisplayNames(["en"], { type: "region" }).of(country) || country;
}

// thumbnailFor picks the country's own thumbnail, or its continent's where it
// has none yet.
export function thumbnailFor(country, catalog, continentThumbnails) {
  const own = catalog.thumbnails.find((item) => item.code?.toUpperCase() === country);
  const thumbnail = own?.key || continentThumbnails[country];
  if (!thumbnail) throw new Error(`${country} has no thumbnail: add one to maps/config/continent-thumbnails.json`);
  return thumbnail;
}

export function manifestFor(runs, catalog, continentThumbnails, worldMapId) {
  return {
    generatedAt: new Date().toISOString(),
    maps: runs.flatMap((run) => {
      if (run.country) {
        const name = countryName(run.country);
        return [{
          region: `country:${run.country}`,
          file: run.output,
          displayName: name,
          description: `Official GeoDuels ${name} country map!`,
          difficulty: "normal",
          thumbnailKey: thumbnailFor(run.country, catalog, continentThumbnails),
        }];
      }
      return worldMapId ? [{ mapId: worldMapId, file: run.output }] : [];
    }),
  };
}

async function readJson(path) {
  return JSON.parse(await readFile(path, "utf8"));
}

// combinedLocations joins Vali outputs, each a list of locations, into one.
async function combinedLocations(paths) {
  return (await Promise.all(paths.map(readJson))).flat();
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

// downloadedCountries lists the countries Vali finished downloading: it
// records each one's files in downloads.json once they are all in.
async function downloadedCountries() {
  const folder = process.env.VALI_DOWNLOAD_FOLDER;
  if (!folder) throw new Error("VALI_DOWNLOAD_FOLDER is not set");
  const entries = await readdir(join(folder, "Vali"), { withFileTypes: true });
  const countries = entries.filter((entry) => entry.isDirectory() && /^[A-Z]{2}$/.test(entry.name)).map((entry) => entry.name);
  const finished = await Promise.all(countries.map((country) => exists(join(folder, "Vali", country, "downloads.json"))));
  return countries.filter((_, index) => finished[index]).sort();
}

let activeChild = null;
let stopping = false;
process.on("SIGINT", () => {
  if (stopping) process.exit(130);
  stopping = true;
  activeChild?.kill("SIGINT");
});

function runVali(vali, dir, configName) {
  return new Promise((resolveRun, rejectRun) => {
    activeChild = spawn(vali, ["generate", "--file", configName], { cwd: dir, stdio: "inherit" });
    activeChild.on("error", rejectRun);
    activeChild.on("exit", (code, signal) => {
      activeChild = null;
      if (code === 0) resolveRun();
      else rejectRun(new Error(`vali exited with ${signal || code}`));
    });
  });
}

// generate runs one Vali config in its own directory, next to the informed
// seeds when it needs them, and returns its output; a finished run is kept.
async function generate(options, run) {
  const dir = join(options.out, run.name);
  const output = join(dir, `${run.name}-locations.json`);
  if (await exists(output)) {
    console.log(`[keep] ${run.name}`);
    return { ...run, output };
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  if (run.seeds) await symlink(run.seeds, join(dir, SEEDS_FILE));
  await writeFile(join(dir, `${run.name}.json`), `${JSON.stringify(run.config, null, 2)}\n`, "utf8");
  console.log(`[run ] ${run.name}`);
  await runVali(options.vali, dir, `${run.name}.json`);
  return { ...run, output };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }
  const [downloaded, seedsTemplate, coverageTemplate, worldConfig, countryTemplate, subdivisions, continentThumbnails, catalog] = await Promise.all([
    downloadedCountries(),
    readJson(join(configDir, "informed-seeds.json")),
    readJson(join(configDir, "coverage.json")),
    readJson(join(configDir, "world.json")),
    readJson(join(configDir, "country.json")),
    readJson(join(configDir, "country-subdivisions.json")),
    readJson(join(configDir, "continent-thumbnails.json")),
    readJson(join(repoRoot, "web", "shared", "mapthumbnails", "catalog.generated.json")),
  ]);
  const countries = options.countries || downloaded;
  const worldCountries = options.skipWorld ? [] : worldConfig.countryCodes;
  const missing = [...new Set([...countries, ...worldCountries])].filter((country) => !downloaded.includes(country));
  if (missing.length) throw new Error(`No downloaded data for ${missing.join(", ")}${options.skipWorld ? "" : " (pass --skip-world to leave the World map for later)"}`);
  countries.forEach((country) => thumbnailFor(country, catalog, continentThumbnails));

  const done = [];
  const failed = [];
  async function attempt(run) {
    if (stopping) return null;
    try {
      return await generate(options, run);
    } catch (error) {
      failed.push(run.name);
      console.error(`[fail] ${run.name}: ${error.message}`);
      return null;
    }
  }
  const seeds = new Map();
  for (const country of [...new Set([...countries, ...worldCountries])].sort()) {
    const run = await attempt({ name: `seeds-${country.toLowerCase()}`, config: { ...seedsTemplate, countryCodes: [country] } });
    if (run) seeds.set(country, run.output);
  }
  const tooSmall = [];
  for (const country of countries) {
    if (!seeds.has(country)) continue;
    const coverage = await attempt({ name: `coverage-${country.toLowerCase()}`, config: { ...coverageTemplate, countryCodes: [country] } });
    if (!coverage) continue;
    const run = await attempt({
      name: country.toLowerCase(),
      country,
      config: countryConfig(countryTemplate, country, (await readJson(coverage.output)).length, subdivisions[country]),
      seeds: seeds.get(country),
    });
    if (!run) continue;
    const found = (await readJson(run.output)).length;
    if (found < MIN_MAP_LOCATIONS) tooSmall.push(`${country} (${found})`);
    else done.push(run);
  }
  if (worldCountries.length && worldCountries.every((country) => seeds.has(country))) {
    const worldSeeds = join(options.out, "world-seeds.json");
    await writeFile(worldSeeds, JSON.stringify(await combinedLocations(worldCountries.map((country) => seeds.get(country)))), "utf8");
    const run = await attempt({ name: "world", config: worldConfig, seeds: worldSeeds });
    if (run) done.unshift(run);
  }
  const manifestPath = join(options.out, "official-maps.json");
  await writeFile(manifestPath, `${JSON.stringify(manifestFor(done, catalog, continentThumbnails, options.worldMapId), null, 2)}\n`, "utf8");
  console.log(`${done.length} maps ready; manifest: ${manifestPath}`);
  if (tooSmall.length) console.log(`Too little coverage for a map, so left out: ${tooSmall.join(", ")}`);
  if (!options.skipWorld && !options.worldMapId) console.log("The World map is left out of the manifest: pass --world-map-id to publish it.");
  if (stopping) throw new Error("Stopped. Run again to generate the rest.");
  if (failed.length) throw new Error(`${failed.length} maps failed: ${failed.join(", ")}. Run again to retry them.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(error.message || error);
    process.exit(1);
  });
}
