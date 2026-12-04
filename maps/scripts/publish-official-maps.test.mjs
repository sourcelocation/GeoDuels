import assert from "node:assert/strict";
import test from "node:test";
import {
  foldJournal,
  inspectLocations,
  manifestEntries,
  normalizeRegion,
  officialMapsByRegion,
  parseArgs,
  planEntry,
  problemsOf,
  selected,
} from "./publish-official-maps.mjs";

test("parseArgs takes the token from the environment and requires it to publish", () => {
  assert.throws(() => parseArgs(["--manifest", "m.json", "--publish"], {}), /GEODUELS_ACCESS_TOKEN/);
  const options = parseArgs(["--manifest", "m.json", "--publish", "--only", "vn, country:th"], { GEODUELS_ACCESS_TOKEN: " t " });
  assert.equal(options.accessToken, "t");
  assert.ok(options.journal.endsWith("m.json.published.jsonl"));
  assert.deepEqual([...options.only], ["VN", "COUNTRY:TH"]);
});

test("normalizeRegion writes regions as the API reports them", () => {
  assert.equal(normalizeRegion(" Country : vn "), "country:VN");
  assert.equal(normalizeRegion("continent:europe"), "continent:EUROPE");
  assert.equal(normalizeRegion(""), "");
  assert.throws(() => normalizeRegion("VN"), /country:<code>/);
  assert.throws(() => normalizeRegion("city:Paris"), /country:<code>/);
});

test("manifestEntries keys each entry by its map or region", () => {
  const thumbnail = "countries/vietnam";
  const entries = manifestEntries({ maps: [
    { region: "country:vn", file: "VN.json", displayName: "Vietnam", thumbnailKey: thumbnail },
    { mapId: "04eba14d", file: "/abs/world.json" },
  ] }, "/out");
  assert.deepEqual(entries.map(({ key, file }) => ({ key, file })), [
    { key: "country:VN", file: "/out/VN.json" },
    { key: "04eba14d", file: "/abs/world.json" },
  ]);
  assert.throws(() => manifestEntries([{ file: "x.json" }], "/out"), /region or a mapId/);
});

test("selected matches a region or its bare code", () => {
  const [vietnam] = manifestEntries([{ region: "country:VN", file: "VN.json" }], "/");
  assert.ok(selected(vietnam, null));
  assert.ok(selected(vietnam, new Set(["VN"])));
  assert.ok(selected(vietnam, new Set(["COUNTRY:VN"])));
  assert.ok(!selected(vietnam, new Set(["TH"])));
});

test("inspectLocations counts the rows the API keeps", () => {
  const row = { lat: 10, lng: 20, panoId: "a" };
  assert.deepEqual(inspectLocations([row, { ...row }, { lat: 91, lng: 0 }, { lat: 11, lng: 20, panoId: "a" }, { lat: 12, lng: 20 }]), { raw: 5, valid: 2 });
  assert.deepEqual(inspectLocations({ customCoordinates: [row] }), { raw: 1, valid: 1 });
});

test("problemsOf asks new maps for a name and thumbnail", () => {
  const [newMap] = manifestEntries([{ region: "country:VN", file: "VN.json" }], "/");
  assert.deepEqual(problemsOf(newMap, { valid: 4 }), ["only 4 valid locations", "no displayName to create the map with", "no thumbnailKey to create the map with"]);
  const [existing] = manifestEntries([{ mapId: "m", file: "w.json" }], "/");
  assert.deepEqual(problemsOf(existing, { valid: 5 }), []);
});

test("officialMapsByRegion refuses two official maps for one region", () => {
  const byRegion = officialMapsByRegion([
    { id: "a", official: true, officialRegion: "country:VN" },
    { id: "b", official: true },
    { id: "c", officialRegion: "country:TH" },
  ]);
  assert.deepEqual([...byRegion.keys()], ["country:VN"]);
  assert.throws(() => officialMapsByRegion([
    { id: "a", official: true, officialRegion: "country:VN" },
    { id: "b", official: true, officialRegion: "country:vn" },
  ]), /two official maps/);
});

test("planEntry replaces, creates, resumes and skips", () => {
  const [vietnam, thailand] = manifestEntries([
    { region: "country:VN", file: "VN.json" },
    { region: "country:TH", file: "TH.json" },
  ], "/").map((entry) => ({ ...entry, sha256: "new" }));
  const official = officialMapsByRegion([{ id: "vn-map", official: true, officialRegion: "country:VN" }]);

  const replace = planEntry(vietnam, official, new Map());
  assert.deepEqual([replace.mapId, replace.upload, replace.markOfficial], ["vn-map", true, false]);

  const create = planEntry(thailand, official, new Map());
  assert.deepEqual([create.mapId, create.upload, create.markOfficial], ["", true, true]);

  const uploadedNotOfficial = foldJournal(`${JSON.stringify({ key: "country:TH", mapId: "th-map", sha256: "new" })}\n`);
  const resume = planEntry(thailand, official, uploadedNotOfficial);
  assert.deepEqual([resume.mapId, resume.upload, resume.markOfficial], ["th-map", false, true]);

  const done = foldJournal([
    JSON.stringify({ key: "country:VN", mapId: "vn-map", sha256: "old" }),
    JSON.stringify({ key: "country:VN", mapId: "vn-map", sha256: "new" }),
  ].join("\n"));
  const skip = planEntry(vietnam, official, done);
  assert.deepEqual([skip.upload, skip.markOfficial], [false, false]);
});
