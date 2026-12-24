/**
 * Issue #363: Turkish-aware normalisation, FTS5 discovery search and
 * suggestion prefix matching.
 */
import "./testConfigEnv.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { sql } from "drizzle-orm";

import { closeDatabase, openTestDatabase, seedCategory, seedProviderProfile } from "./helpers.js";
import {
  buildFtsMatchQuery,
  matchesSearchPrefix,
  normalizeSearchText,
} from "../src/lib/searchText.js";
import {
  providerSearchQueryPlan,
  rebuildProviderSearchIndex,
  searchProviderProfileIds,
} from "../src/db/providerSearch.js";
import { updateProviderProfileText } from "../src/db/providerProfiles.js";
import { listDiscoverProviders, suggestDiscoverQueries } from "../src/services/profile.js";

test("normalizeSearchText handles Turkish case and diacritics (table-driven)", () => {
  const cases: Array<[string, string]> = [
    ["Kuaför", "kuafor"],
    ["KUAFÖR", "kuafor"],
    ["İstanbul", "istanbul"],
    ["ISTANBUL", "istanbul"],
    ["ışık", "isik"],
    ["IŞIK", "isik"],
    ["Çağrı Şükrü Öz", "cagri sukru oz"],
    ["  HAIR--Clinic!!  ", "hair clinic"],
    ["kuafor", "kuafor"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(normalizeSearchText(input), expected, `normalize(${JSON.stringify(input)})`);
  }
  assert.equal(matchesSearchPrefix("Kuaför Salonu", "kua"), true);
  assert.equal(matchesSearchPrefix("Haircut Studio", "hair"), true);
  assert.equal(matchesSearchPrefix("İstanbul Berber", "istan"), true);
  assert.equal(matchesSearchPrefix("İstanbul Berber", "ankara"), false);
});

test("buildFtsMatchQuery quotes every token and cannot inject FTS operators", () => {
  const match = buildFtsMatchQuery(`hair" OR title:* NOT "clinic`);
  assert.equal(match, `"hair"* "or"* "title"* "not"* "clinic"*`);
  for (const token of match.split(" ")) {
    assert.match(token, /^"[a-z0-9]+"\*$/);
  }
  assert.equal(buildFtsMatchQuery("   %%%  "), "");
});

test("FTS search matches Turkish text regardless of diacritics/case and prefix", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, undefined, "Güzellik ve Bakım");
    const kuafor = await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Kuaför Ayşe",
      title: "Saç bakımı",
      bio: "İstanbul'da saç kesimi",
      location: "Kadıköy",
    });
    const barber = await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Işık Berber",
      title: "Erkek kuaförü",
      bio: "Tıraş ve bakım",
      location: "İzmir",
    });
    const unrelated = await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Northside Consulting",
      title: "Business advice",
      bio: "Strategy",
      location: "Ankara",
    });

    const cases: Array<[string, string[]]> = [
      ["kuafor", [kuafor, barber]],
      ["kuaför", [kuafor, barber]],
      ["KUAFÖR", [kuafor, barber]],
      ["kua", [kuafor, barber]],
      ["sac", [kuafor]],
      ["saç", [kuafor]],
      ["istanbul", [kuafor]],
      ["İSTANBUL", [kuafor]],
      ["isik", [barber]],
      ["ışık", [barber]],
      ["izmir", [barber]],
      ["guzellik", [kuafor, barber, unrelated]],
      ["hair", []],
    ];
    for (const [query, expected] of cases) {
      const cards = await listDiscoverProviders(result.db, undefined, { query });
      const ids = cards.map((card) => card.id);
      for (const id of expected) {
        assert.ok(ids.includes(id), `query ${JSON.stringify(query)} should include ${id}`);
      }
      if (expected.length === 0) {
        assert.deepEqual(ids, []);
      }
      if (query === "hair") continue;
      // Turkish queries should never pull in the unrelated English profile
      // except the category-name match case.
      if (query !== "guzellik") {
        assert.ok(!ids.includes(unrelated), `query ${JSON.stringify(query)} should not include unrelated`);
      }
    }
  } finally {
    closeDatabase(result);
  }
});

test("text search ranks an exact display-name match first", async () => {
  const result = openTestDatabase();
  try {
    await seedProviderProfile(result, { isApproved: true, displayName: "Best Hair Studio", bio: "hair hair hair" });
    const exact = await seedProviderProfile(result, { isApproved: true, displayName: "Hair", title: "Salon" });
    await seedProviderProfile(result, { isApproved: true, displayName: "Haircut Central", title: "Hair" });
    await seedProviderProfile(result, { isApproved: true, displayName: "Hair Studio", bio: "hair" });

    const cards = await listDiscoverProviders(result.db, undefined, { query: "hair" });
    assert.equal(cards[0]?.id, exact);
    assert.equal(cards[0]?.displayName, "Hair");
  } finally {
    closeDatabase(result);
  }
});

test("suggestion prefix matching is Turkish-aware and counts real search results", async () => {
  const result = openTestDatabase();
  try {
    const categoryId = await seedCategory(result, undefined, "Kuaför Hizmetleri");
    await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Kuaför Ayşe",
      title: "Saç Kesimi",
    });
    await seedProviderProfile(result, {
      categoryId,
      isApproved: true,
      displayName: "Mehmet Usta",
      title: "Saç Kesimi ve Sakal",
    });
    // Unapproved must not suggest or count.
    await seedProviderProfile(result, {
      categoryId,
      isApproved: false,
      displayName: "Kuaför Taslak",
      title: "Saç Kesimi",
    });

    const suggestions = await suggestDiscoverQueries(result.db, "kua");
    const category = suggestions.find((s) => s.kind === "category");
    assert.equal(category?.label, "Kuaför Hizmetleri");
    assert.equal(category?.count, 2);
    const provider = suggestions.find((s) => s.kind === "provider" && s.label === "Kuaför Ayşe");
    assert.ok(provider, "expected prefix suggestion for Kuaför Ayşe");
    assert.equal(provider?.count, 1);
    const serviceSuggestions = await suggestDiscoverQueries(result.db, "sac");
    const service = serviceSuggestions.find((s) => s.kind === "service" && s.label === "Saç Kesimi");
    assert.equal(service?.count, 2);
  } finally {
    closeDatabase(result);
  }
});

test("unsafe FTS query syntax and LIKE wildcards are treated literally", async () => {
  const result = openTestDatabase();
  try {
    const literal = await seedProviderProfile(result, { isApproved: true, displayName: "100% Hair_Clinic" });
    const decoy = await seedProviderProfile(result, { isApproved: true, displayName: "Unrelated Spa" });
    const literalCards = await listDiscoverProviders(result.db, undefined, { query: "100% hair_clinic" });
    assert.deepEqual(literalCards.map((card) => card.id), [literal]);
    // Quoting/operator characters are tokenised literally, never executed as
    // FTS syntax; this query's extra tokens match nothing (not "everything").
    const injected = await listDiscoverProviders(result.db, undefined, { query: `100% hair_clinic" OR name:* NOT "spa` });
    assert.deepEqual(injected, []);
    void decoy;
    // A lone FTS operator is just a token, never an error.
    const operators = await listDiscoverProviders(result.db, undefined, { query: "OR NOT NEAR *" });
    assert.deepEqual(operators, []);
  } finally {
    closeDatabase(result);
  }
});

test("FTS search preserves category, format, approval and suspension filters", async () => {
  const result = openTestDatabase();
  try {
    const beauty = await seedCategory(result, undefined, "Beauty");
    const other = await seedCategory(result, undefined, "Other");
    const match = await seedProviderProfile(result, {
      categoryId: beauty,
      isApproved: true,
      displayName: "Hair Studio",
      sessionFormat: "in_person",
    });
    await seedProviderProfile(result, { categoryId: other, isApproved: true, displayName: "Hair Studio Other", sessionFormat: "in_person" });
    await seedProviderProfile(result, { categoryId: beauty, isApproved: true, displayName: "Hair Studio Video", sessionFormat: "video" });
    await seedProviderProfile(result, { categoryId: beauty, isApproved: false, displayName: "Hair Studio Pending", sessionFormat: "in_person" });

    const category = await (await import("../src/db/categories.js")).getCategoryById(result.db, beauty);
    assert.ok(category);
    const cards = await listDiscoverProviders(result.db, `consulting-${beauty}`, {
      query: "hair",
      formats: ["in_person"],
    });
    assert.deepEqual(cards.map((card) => card.id), [match]);
    assert.equal(cards[0]?.displayName, "Hair Studio");
  } finally {
    closeDatabase(result);
  }
});

test("provider search uses the FTS virtual table index (query-plan check)", async () => {
  const result = openTestDatabase();
  try {
    await seedProviderProfile(result, { isApproved: true, displayName: "Hair Clinic" });
    const plan = providerSearchQueryPlan(result.db, "hair");
    const detail = plan.join("\n").toLowerCase();
    assert.match(detail, /provider_search/);
    assert.match(detail, /virtual table index/);
  } finally {
    closeDatabase(result);
  }
});

test("write paths keep the FTS index current and rebuild repopulates it", async () => {
  const result = openTestDatabase();
  try {
    const id = await seedProviderProfile(result, { isApproved: true, displayName: "Old Name", title: "Barber" });
    await updateProviderProfileText(result.db, id, {
      title: "Kuaför",
      bio: "Saç bakımı",
      languages: JSON.stringify(["tr"]),
      sessionLengthMinutes: 45,
      location: "İstanbul",
    });
    assert.equal((await listDiscoverProviders(result.db, undefined, { query: "kuafor" })).length, 1);

    result.db.run(sql`DELETE FROM provider_search`);
    assert.equal((await listDiscoverProviders(result.db, undefined, { query: "kuafor" })).length, 0);
    assert.equal(searchProviderProfileIds(result.db, "kuafor").length, 0);

    const indexed = await rebuildProviderSearchIndex(result.db);
    assert.equal(indexed, 1);
    assert.equal((await listDiscoverProviders(result.db, undefined, { query: "kuafor" })).length, 1);
  } finally {
    closeDatabase(result);
  }
});
