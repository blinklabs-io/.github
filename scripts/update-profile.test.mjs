import test from "node:test";
import assert from "node:assert/strict";

import {
  aggregateActivity,
  filterRepositories,
  renderActivity,
  renderLeaderboard,
  renderOverview,
  replaceStatsBlock,
} from "./update-profile.mjs";

const repositories = [
  { name: "alpha", fork: false, archived: false, size: 10, html_url: "https://github.com/blinklabs-io/alpha", language: "Go", stargazers_count: 4, forks_count: 1 },
  { name: "fork", fork: true, archived: false, size: 10 },
  { name: "archive", fork: false, archived: true, size: 10 },
  { name: "empty", fork: false, archived: false, size: 0 },
  { name: ".github", fork: false, archived: false, size: 10 },
];

test("filters forks, archived, empty and profile repositories", () => {
  assert.deepEqual(filterRepositories(repositories).map((repository) => repository.name), ["alpha"]);
});

test("aggregates weekly repository and human contributor activity", () => {
  const filtered = filterRepositories(repositories);
  const sunday = Date.UTC(2026, 11, 20) / 1_000;
  const stats = [[
    { author: { login: "alice", html_url: "https://github.com/alice" }, weeks: [{ w: sunday, a: 120, d: -30, c: 4 }] },
    { author: { login: "dependabot[bot]", html_url: "https://github.com/apps/dependabot" }, weeks: [{ w: sunday, a: 5, d: -2, c: 1 }] },
    { author: { login: "release bot", html_url: null }, weeks: [{ w: sunday, a: 2, d: 0, c: 1 }] },
    { author: { login: "claude", html_url: "https://github.com/claude" }, weeks: [{ w: sunday, a: 3, d: 0, c: 1 }] },
    { author: { login: "Real Person", html_url: null }, weeks: [{ w: sunday, a: 1, d: 0, c: 1 }] },
    { author: null, weeks: [{ w: sunday, a: 7, d: -1, c: 1 }] },
  ]];
  const data = aggregateActivity(filtered, stats, new Date("2026-12-20T12:00:00Z"));

  assert.equal(data.summary.publicProjects, 1);
  assert.equal(data.summary.activeProjects, 1);
  assert.equal(data.summary.commits, 9);
  assert.equal(data.summary.contributors, 1);
  assert.equal(data.summary.additions, 138);
  assert.equal(data.summary.deletions, 33);
  assert.equal(data.topContributors[0].login, "alice");
  assert.equal(data.topRepositories[0].name, "alpha");
});

test("does not publish incomplete line totals for repositories with 10,000 commits", () => {
  const filtered = filterRepositories(repositories);
  const sunday = Date.UTC(2026, 11, 20) / 1_000;
  const stats = [[{
    total: 10_000,
    author: { login: "alice", html_url: "https://github.com/alice" },
    weeks: [{ w: sunday, a: 0, d: 0, c: 4 }],
  }]];
  const data = aggregateActivity(filtered, stats, new Date("2026-12-20T12:00:00Z"));

  assert.equal(data.summary.commits, 4);
  assert.equal(data.summary.additions, null);
  assert.equal(data.summary.deletions, null);
  assert.equal(data.summary.linesChanged, null);
  assert.deepEqual(data.lineMetrics.unavailableForRepositories, ["alpha"]);
  assert.match(renderActivity(data), /Line totals unavailable/);
});

test("renders accessible SVG dashboards without invalid values", () => {
  const filtered = filterRepositories(repositories);
  const data = aggregateActivity(filtered, [[]], new Date("2026-12-20T12:00:00Z"));

  for (const svg of [renderOverview(data), renderActivity(data), renderLeaderboard(data)]) {
    assert.match(svg, /^<svg/);
    assert.match(svg, /<title/);
    assert.doesNotMatch(svg, /NaN|Infinity/);
  }
});

test("truncates long leaderboard labels without losing the full label", () => {
  const data = aggregateActivity([], [], new Date("2026-12-20T12:00:00Z"));
  data.topRepositories = [{ name: "project-with-a-very-long-name", commits: 10 }];
  const svg = renderLeaderboard(data);

  assert.match(svg, /project-with-a-…/);
  assert.match(svg, /<title>project-with-a-very-long-name<\/title>/);
  assert.doesNotMatch(svg, />project-with-a-very-long-name<title>/);
});

test("replaces only the generated README block", () => {
  const original = `before\n<!-- PROFILE_STATS:START -->\nold\n<!-- PROFILE_STATS:END -->\nafter\n`;
  assert.equal(
    replaceStatsBlock(original, "new"),
    `before\n<!-- PROFILE_STATS:START -->\nnew\n<!-- PROFILE_STATS:END -->\nafter\n`,
  );
});
