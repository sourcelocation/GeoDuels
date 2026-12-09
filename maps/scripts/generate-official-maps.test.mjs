import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { countryConfig, countryName, manifestFor, parseArgs, targetFor, thumbnailFor } from "./generate-official-maps.mjs";

const readConfig = (name) => JSON.parse(readFileSync(new URL(`../config/${name}`, import.meta.url), "utf8"));
const catalog = { thumbnails: [{ key: "countries/vietnam", code: "VN" }, { key: "continents/europe" }] };

test("parseArgs needs an output folder and reads a country list", () => {
  assert.throws(() => parseArgs([]), /--out/);
  const options = parseArgs(["--out", "out", "--countries", "vn, th", "--skip-world"]);
  assert.deepEqual(options.countries, ["VN", "TH"]);
  assert.equal(options.skipWorld, true);
});

test("targetFor grows with the square root of coverage, within bounds", () => {
  assert.equal(targetFor(1), 100);
  assert.equal(targetFor(400), 1000);
  assert.equal(targetFor(17_477), 6610);
  assert.equal(targetFor(428_611), 20_000);
});

test("countryConfig narrows the template to one country, its size and its weights", () => {
  const template = readConfig("country.json");
  const config = countryConfig(template, "VN", 40_000, { "VN-HN": 3 });
  assert.deepEqual(config.countryCodes, ["VN"]);
  assert.equal(config.distributionStrategy.locationCountGoal, 10_000);
  assert.deepEqual(config.subdivisionDistribution, { VN: { "VN-HN": 3 } });
  assert.deepEqual(template.countryCodes, ["*"], "the template is left as it was");
  assert.equal(countryConfig(template, "BM", 50, undefined).subdivisionDistribution, undefined);
});

test("every map keeps three in four locations near dense coverage", () => {
  for (const name of ["world.json", "country.json"]) {
    const [informed, anywhere] = readConfig(name).globalLocationPreferenceFilters;
    assert.equal(informed.percentage, 75);
    assert.equal(informed.proximityFilter.locationsPath, "informed-seeds-locations.json");
    assert.equal(anywhere.fill, true);
  }
});

test("the World map's weights cover exactly its countries", () => {
  const world = readConfig("world.json");
  assert.deepEqual(Object.keys(world.countryDistribution), world.countryCodes);
  assert.deepEqual(Object.keys(world.subdivisionDistribution).filter((code) => !world.countryCodes.includes(code)), []);
});

test("thumbnailFor falls back to the continent and fails without one", () => {
  assert.equal(thumbnailFor("VN", catalog, {}), "countries/vietnam");
  assert.equal(thumbnailFor("XK", catalog, { XK: "continents/europe" }), "continents/europe");
  assert.throws(() => thumbnailFor("ZZ", catalog, {}), /no thumbnail/);
});

test("manifestFor lists countries by region and the World map by id", () => {
  const runs = [{ name: "world", output: "/out/world/world-locations.json" }, { name: "vn", country: "VN", output: "/out/vn/vn-locations.json" }];
  assert.deepEqual(manifestFor(runs, catalog, {}, "").maps.map((entry) => entry.region), ["country:VN"]);
  const [world, vietnam] = manifestFor(runs, catalog, {}, "world-id").maps;
  assert.deepEqual(world, { mapId: "world-id", file: "/out/world/world-locations.json" });
  assert.equal(vietnam.displayName, countryName("VN"));
  assert.equal(vietnam.thumbnailKey, "countries/vietnam");
});
