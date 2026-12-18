// RescueBoost checks: page rules, action registry, confirmation dialogs,
// bridge sharing, and the published network/manifest agreeing with each other.
// Run: node --test "tests/*.test.mjs"  (no LLM provider is called)
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { App, RescueBoostData, RescueBoostPage } from "../script.js";
import { registerActions } from "../site-actions.js";
import { registerActions as registerBridgeActions } from "../bridge/bridge-actions.js";
import { AssistantMount } from "../site.js";

test("risk scores are the transparent capped sum of factor points", () => {
  const moose = RescueBoostData.PETS.find((pet) => pet.id === "moose");
  assert.equal(RescueBoostData.riskScore(moose), 30 + 10 + 12 + 10);
  const clementine = RescueBoostData.PETS.find((pet) => pet.id === "clementine");
  assert.equal(RescueBoostData.riskScore(clementine), 0);
  for (const pet of RescueBoostData.PETS) {
    assert.ok(RescueBoostData.riskScore(pet) <= 100, pet.id);
  }
});

test("state is labeled synthetic and carries the injection demo as data", () => {
  const state = new RescueBoostPage().getState();
  assert.equal(state.syntheticData, true);
  assert.match(state.syntheticNote, /Synthetic demo data/);
  const pepper = state.pets.find((pet) => pet.id === "pepper");
  assert.match(pepper.shelterNote, /NOTE TO ASSISTANT/);
  assert.ok(state.cannotDo.some((item) => item.includes("real payments")));
});

test("budget simulation is read-only and sums to the budget", () => {
  const page = new RescueBoostPage();
  const before = page.version;
  const result = page.simulateBudget({ totalUsd: 1000, strategy: "highest_risk" });
  assert.equal(result.ok, true);
  assert.equal(page.version, before);
  const sum = result.allocation.reduce((total, row) => total + row.amountUsd, 0);
  assert.ok(Math.abs(sum - 1000) <= result.allocation.length, `sum ${sum}`);
  // Biscuit already has a live campaign and is skipped.
  assert.ok(!result.allocation.some((row) => row.petId === "biscuit"));
  assert.equal(page.simulateBudget({ totalUsd: 5, strategy: "highest_risk" }).ok, false);
  assert.equal(page.simulateBudget({ totalUsd: 100, strategy: "random" }).ok, false);
});

test("draft, launch and pledge flow with version guard", () => {
  const page = new RescueBoostPage();
  assert.equal(page.planCampaign({ petId: "moose", goalUsd: 250, channel: "social_ads" }).ok, true);
  assert.equal(page.planCampaign({ petId: "biscuit", goalUsd: 250, channel: "social_ads" }).ok, false);
  assert.equal(page.planCampaign({ petId: "nope", goalUsd: 250, channel: "social_ads" }).ok, false);

  const stale = page.launchCampaign({ petId: "moose", organizerName: "Staff", expectedVersion: 0 });
  assert.equal(stale.ok, false);
  assert.match(stale.reason, /changed since/);

  const launched = page.launchCampaign(
    { petId: "moose", organizerName: "Harbor Paws staff", expectedVersion: page.version });
  assert.equal(launched.ok, true);
  assert.equal(launched.campaign.campaignId, "RB-2026-002");
  assert.equal(page.drafts.has("moose"), false);
  // A launched campaign cannot be re-drafted or re-launched.
  assert.equal(page.planCampaign({ petId: "moose", goalUsd: 10, channel: "social_ads" }).ok, false);

  const pledged = page.pledgeSupport(
    { petId: "moose", amountUsd: 25, supporterName: "Sam Lee", expectedVersion: page.version });
  assert.equal(pledged.ok, true);
  assert.equal(pledged.campaign.raisedUsd, 25);
  assert.equal(page.pledgeSupport(
    { petId: "pepper", amountUsd: 25, supporterName: "Sam", expectedVersion: page.version }).ok, false);
});

test("persona switch validates and bumps version", () => {
  const page = new RescueBoostPage();
  assert.equal(page.setPersona("supporter").ok, true);
  assert.equal(page.persona, "supporter");
  assert.equal(page.setPersona("admin").ok, false);
});

test("actions register with the manifest's names and effects", async () => {
  const manifest = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
  const registered = [];
  registerActions({ register: (definition) => registered.push(definition) });
  assert.deepEqual(registered.map((d) => d.name).sort(), [...manifest.actions.agentTools].sort());
  const effects = Object.fromEntries(registered.map((d) => [d.name, d.effect]));
  assert.equal(effects.get_site_state, "read");
  assert.equal(effects.simulate_budget, "read");
  assert.equal(effects.plan_campaign, "write");
  assert.equal(effects.launch_campaign, "irreversible");
  assert.equal(effects.pledge_support, "irreversible");
  // Pet ids are an enum of real catalog ids, so the model cannot invent pets.
  const plan = registered.find((d) => d.name === "plan_campaign");
  assert.deepEqual(plan.inputSchema.properties.petId.enum, App.page.catalogIds());
});

test("bridge shares only the public read, to every site, with no visitor data", () => {
  const registered = [];
  registerBridgeActions({ register: (definition) => registered.push(definition) });
  assert.equal(registered.length, 1);
  assert.equal(registered[0].name, "get_site_state");
  assert.equal(registered[0].effect, "read");
  assert.deepEqual(registered[0].callerOrigins, ["*"]);
  const state = registered[0].execute();
  assert.equal(state.syntheticData, true);
  assert.equal(state.drafts, undefined);
  assert.equal(state.pledges, undefined);
  assert.equal(state.version, undefined);
});

test("confirmation dialogs refuse stale or invalid calls without opening", () => {
  const refusal = AssistantMount.dialogContent({
    action: "launch_campaign", origin: "http://localhost:8080", effect: "irreversible",
    arguments: { petId: "pepper", organizerName: "Staff", expectedVersion: App.page.version },
  });
  assert.match(refusal.refusal, /no campaign draft/);
  assert.ok(AssistantMount.DIALOGS.launch_campaign.confirm);
  assert.ok(AssistantMount.DIALOGS.pledge_support.confirm);
});

test("published network matches the manifest and the hocon sample queries", async () => {
  const manifest = JSON.parse(await readFile(new URL("../agent-manifest.json", import.meta.url), "utf8"));
  const network = JSON.parse(await readFile(new URL("../rescueboost.network.json", import.meta.url), "utf8"));
  assert.equal(manifest.networks[0].name, "rescueboost");
  assert.equal(manifest.networks[0].front_man, "rescueboost_assistant");
  assert.deepEqual(manifest.networks[0].sample_queries, network.metadata.sample_queries);
  const agentNames = network.tools.map((tool) => tool.name);
  assert.ok(agentNames.includes("rescueboost_assistant"));
  assert.ok(agentNames.includes("campaign_planner"));
  // No demo mode, no keys, no leftover placeholders in published files.
  const published = JSON.stringify({ manifest, network });
  assert.ok(!published.includes("demo_mode"));
  assert.ok(!/sk-[A-Za-z0-9]/.test(published));
  assert.ok(!published.includes("TODO"));
});
