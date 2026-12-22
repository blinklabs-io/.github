import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROFILE_PATH = path.join(ROOT, "profile", "README.md");
const ASSET_DIR = path.join(ROOT, "profile", "assets");
const DATA_PATH = path.join(ROOT, "profile", "data", "activity.json");
const START_MARKER = "<!-- PROFILE_STATS:START -->";
const END_MARKER = "<!-- PROFILE_STATS:END -->";
const WEEK_SECONDS = 7 * 24 * 60 * 60;
const WINDOW_WEEKS = 12;
const LARGE_REPOSITORY_COMMIT_THRESHOLD = 10_000;
// GitHub reports these service accounts as ordinary User records rather than
// Bot records, so keep them out of the human contributor leaderboard explicitly.
const AUTOMATION_LOGINS = new Set(["chadaibbhot-git", "claude"]);

function requiredToken() {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is required to collect organization activity");
  return token;
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function github(pathname, { retries = 0 } = {}) {
  const response = await fetch(`https://api.github.com${pathname}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${requiredToken()}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "blinklabs-organization-profile",
    },
  });

  if (response.status === 202) {
    if (retries > 0) {
      await sleep((7 - retries) * 2_000);
      return github(pathname, { retries: retries - 1 });
    }
    throw new Error(`GitHub is still calculating statistics for ${pathname}`);
  }
  if (response.status === 204) return [];
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`GitHub API ${response.status} for ${pathname}: ${detail.slice(0, 500)}`);
  }
  return response.json();
}

export function filterRepositories(repositories) {
  return repositories
    .filter((repository) =>
      !repository.fork &&
      !repository.archived &&
      repository.size > 0 &&
      repository.name !== ".github"
    )
    .sort((left, right) => left.name.localeCompare(right.name));
}

async function listRepositories(org) {
  const repositories = [];
  for (let page = 1; ; page += 1) {
    const batch = await github(`/orgs/${org}/repos?type=public&sort=full_name&per_page=100&page=${page}`);
    repositories.push(...batch);
    if (batch.length < 100) break;
  }
  return filterRepositories(repositories);
}

function startOfUtcWeek(date) {
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  return start;
}

function isBot(login) {
  const normalized = login.toLowerCase();
  return AUTOMATION_LOGINS.has(normalized) ||
    normalized.endsWith("[bot]") ||
    normalized.includes("dependabot") ||
    normalized.includes("github-actions") ||
    /(^|[-_ ])bot($|[-_ ])/.test(normalized);
}

function isGitHubHandle(login) {
  return /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(login);
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function run() {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, run));
  return results;
}

export function aggregateActivity(repositories, contributorStats, now = new Date()) {
  const thisWeek = startOfUtcWeek(now);
  const firstWeek = new Date(thisWeek.getTime() - (WINDOW_WEEKS - 1) * WEEK_SECONDS * 1_000);
  const firstWeekSeconds = Math.floor(firstWeek.getTime() / 1_000);
  const weeks = Array.from({ length: WINDOW_WEEKS }, (_, index) => ({
    start: new Date((firstWeekSeconds + index * WEEK_SECONDS) * 1_000).toISOString().slice(0, 10),
    additions: 0,
    deletions: 0,
    commits: 0,
  }));
  const people = new Map();
  const projectTotals = [];

  for (let repoIndex = 0; repoIndex < repositories.length; repoIndex += 1) {
    const repository = repositories[repoIndex];
    const contributors = contributorStats[repoIndex] || [];
    // GitHub omits addition and deletion counts for repositories with at least
    // 10,000 commits. Preserve commit activity, but do not publish partial line
    // totals as though they covered the whole organization.
    const lifetimeCommits = contributors.reduce(
      (sum, contributor) => sum + (Number(contributor.total) || 0),
      0,
    );
    const project = {
      name: repository.name,
      url: repository.html_url,
      language: repository.language,
      stars: repository.stargazers_count,
      forks: repository.forks_count,
      lineMetricsComplete: lifetimeCommits < LARGE_REPOSITORY_COMMIT_THRESHOLD,
      additions: 0,
      deletions: 0,
      commits: 0,
    };

    for (const contributor of contributors) {
      const login = contributor.author?.login;
      let person = login ? people.get(login) : null;
      if (login && !person) {
        person = { login, url: contributor.author.html_url || null, commits: 0, additions: 0, deletions: 0 };
        people.set(login, person);
      }

      for (const week of contributor.weeks || []) {
        if (week.w < firstWeekSeconds) continue;
        const weekIndex = Math.floor((week.w - firstWeekSeconds) / WEEK_SECONDS);
        if (weekIndex < 0 || weekIndex >= WINDOW_WEEKS) continue;

        weeks[weekIndex].additions += week.a;
        weeks[weekIndex].deletions += Math.abs(week.d);
        weeks[weekIndex].commits += week.c;
        project.additions += week.a;
        project.deletions += Math.abs(week.d);
        project.commits += week.c;
        if (person) {
          person.additions += week.a;
          person.deletions += Math.abs(week.d);
          person.commits += week.c;
        }
      }
    }
    projectTotals.push(project);
  }

  const topRepositories = projectTotals
    .filter((repository) => repository.commits > 0)
    .sort((left, right) => right.commits - left.commits || right.additions - left.additions || left.name.localeCompare(right.name));
  const topContributors = [...people.values()]
    .filter((person) => isGitHubHandle(person.login) && !isBot(person.login) && person.commits > 0)
    .sort((left, right) => right.commits - left.commits || right.additions - left.additions || left.login.localeCompare(right.login));
  const languages = [...repositories.reduce((totals, repository) => {
    const language = repository.language || "Other";
    totals.set(language, (totals.get(language) || 0) + 1);
    return totals;
  }, new Map()).entries()]
    .map(([name, count]) => ({ name, repositories: count }))
    .sort((left, right) => right.repositories - left.repositories || left.name.localeCompare(right.name));
  const total = weeks.reduce((sum, week) => ({
    additions: sum.additions + week.additions,
    deletions: sum.deletions + week.deletions,
    commits: sum.commits + week.commits,
  }), { additions: 0, deletions: 0, commits: 0 });
  const repositoriesWithoutLineMetrics = projectTotals
    .filter((repository) => !repository.lineMetricsComplete)
    .map((repository) => repository.name);
  const lineMetricsComplete = repositoriesWithoutLineMetrics.length === 0;

  return {
    generatedAt: now.toISOString(),
    window: {
      weeks: WINDOW_WEEKS,
      start: firstWeek.toISOString().slice(0, 10),
      end: now.toISOString().slice(0, 10),
    },
    inclusion: {
      repositories: "Public, non-fork, non-archived, non-empty repositories; .github is excluded",
      activity: "Default-branch weekly contributor statistics reported by GitHub",
      contributors: "Automation accounts are included in project totals and excluded from the human leaderboard",
      lineMetrics: "GitHub omits additions and deletions for repositories with 10,000 or more commits; organization line totals are unavailable if any included repository reaches that threshold",
    },
    lineMetrics: {
      complete: lineMetricsComplete,
      unavailableForRepositories: repositoriesWithoutLineMetrics,
    },
    summary: {
      publicProjects: repositories.length,
      activeProjects: topRepositories.length,
      contributors: topContributors.length,
      commits: total.commits,
      additions: lineMetricsComplete ? total.additions : null,
      deletions: lineMetricsComplete ? total.deletions : null,
      linesChanged: lineMetricsComplete ? total.additions + total.deletions : null,
      stars: repositories.reduce((sum, repository) => sum + repository.stargazers_count, 0),
    },
    weeks,
    languages,
    topRepositories,
    topContributors,
    repositories: projectTotals,
  };
}

async function collectActivity(org, now) {
  const repositories = await listRepositories(org);
  const contributorStats = await mapWithConcurrency(repositories, 6, async (repository) => {
    process.stdout.write(`Collecting ${repository.name}... `);
    const stats = await github(`/repos/${org}/${repository.name}/stats/contributors`, { retries: 6 });
    console.log(`${stats.length} contributors`);
    return stats;
  });
  return aggregateActivity(repositories, contributorStats, now);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function compactNumber(value) {
  return new Intl.NumberFormat("en", {
    notation: value >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(value);
}

function fullNumber(value) {
  return new Intl.NumberFormat("en").format(value);
}

function svgFrame({ width, height, title, description, body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="title description">
  <title id="title">${escapeXml(title)}</title>
  <desc id="description">${escapeXml(description)}</desc>
  <style>
    .background { fill: #f8fafc; }
    .surface { fill: #ffffff; stroke: #dbe4f0; }
    .text { fill: #10203b; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .muted { fill: #5f6f89; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .grid { stroke: #dbe4f0; }
    .blue { fill: #4285f4; }
    .blue-soft { fill: #78a9ff; }
    .blue-soft-stroke { stroke: #78a9ff; }
    .coral { fill: #ef6a76; }
    @media (prefers-color-scheme: dark) {
      .background { fill: #0d1525; }
      .surface { fill: #141f33; stroke: #2b3c59; }
      .text { fill: #f4f7fb; }
      .muted { fill: #a8b6cb; }
      .grid { stroke: #2b3c59; }
    }
  </style>
  <rect class="background" width="${width}" height="${height}" rx="18"/>
  ${body}
</svg>`;
}

export function renderOverview(data) {
  const lineMetricsComplete = data.lineMetrics?.complete !== false;
  const cards = [
    ["Public projects", data.summary.publicProjects],
    ["Active projects", data.summary.activeProjects],
    ["Commits", data.summary.commits],
    ["Contributors", data.summary.contributors],
    lineMetricsComplete ? ["Lines changed", data.summary.linesChanged] : ["Stars", data.summary.stars],
  ];
  const cardBody = cards.map(([label, value], index) => {
    const x = 26 + index * 184;
    return `<g>
      <rect class="surface" x="${x}" y="68" width="172" height="104" rx="13"/>
      <rect class="blue" x="${x}" y="68" width="5" height="104" rx="3"/>
      <text class="text" x="${x + 18}" y="112" font-size="27" font-weight="700">${escapeXml(compactNumber(value))}</text>
      <text class="muted" x="${x + 18}" y="140" font-size="13">${escapeXml(label)}</text>
    </g>`;
  }).join("\n");

  return svgFrame({
    width: 960,
    height: 200,
    title: "Blink Labs open source overview",
    description: `Summary of public repositories and activity over ${data.window.weeks} weeks`,
    body: `<text class="text" x="26" y="36" font-size="20" font-weight="700">Open source at a glance</text>
      <text class="muted" x="934" y="36" font-size="12" text-anchor="end">Rolling ${data.window.weeks} weeks</text>
      ${cardBody}`,
  });
}

export function renderActivity(data) {
  const lineMetricsComplete = data.lineMetrics?.complete !== false;
  const chartLeft = 62;
  const chartWidth = 872;
  const baseline = 206;
  const maxHeight = 112;
  const slot = chartWidth / data.weeks.length;
  const maxLines = Math.max(1, ...data.weeks.flatMap((week) => [week.additions, week.deletions]));
  const maxCommits = Math.max(1, ...data.weeks.map((week) => week.commits));
  const bars = data.weeks.map((week, index) => {
    const x = chartLeft + index * slot + slot * 0.17;
    const width = slot * 0.28;
    const additionsHeight = Math.log1p(week.additions) / Math.log1p(maxLines) * maxHeight;
    const deletionsHeight = Math.log1p(week.deletions) / Math.log1p(maxLines) * maxHeight;
    return `${lineMetricsComplete ? `<rect class="blue" x="${x.toFixed(1)}" y="${(baseline - additionsHeight).toFixed(1)}" width="${width.toFixed(1)}" height="${additionsHeight.toFixed(1)}" rx="2"/>
      <rect class="coral" x="${(x + width + 3).toFixed(1)}" y="${baseline}" width="${width.toFixed(1)}" height="${deletionsHeight.toFixed(1)}" rx="2"/>` : ""}
      <text class="muted" x="${(chartLeft + index * slot + slot / 2).toFixed(1)}" y="350" font-size="10" text-anchor="middle">${escapeXml(week.start.slice(5))}</text>`;
  }).join("\n");
  const commitPoints = data.weeks.map((week, index) => [
    chartLeft + index * slot + slot / 2,
    174 - week.commits / maxCommits * 82,
  ]);
  const polyline = commitPoints.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const points = commitPoints.map(([x, y], index) => `<circle class="blue-soft" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4"><title>${data.weeks[index].commits} commits</title></circle>`).join("\n");

  return svgFrame({
    width: 960,
    height: 374,
    title: "Blink Labs weekly open source activity",
    description: "Weekly additions, deletions and commits on public project default branches",
    body: `<text class="text" x="26" y="36" font-size="20" font-weight="700">Code shipped each week</text>
      <circle class="blue-soft" cx="646" cy="31" r="5"/><text class="muted" x="657" y="35" font-size="12">Commits</text>
      ${lineMetricsComplete ? `<rect class="blue" x="728" y="25" width="10" height="10" rx="2"/><text class="muted" x="744" y="35" font-size="12">Lines added</text>
      <rect class="coral" x="822" y="25" width="10" height="10" rx="2"/><text class="muted" x="838" y="35" font-size="12">Lines removed</text>
      <text class="muted" x="934" y="56" font-size="10" text-anchor="end">Line bars use a log scale</text>` : `<text class="muted" x="934" y="35" font-size="11" text-anchor="end">Line totals unavailable for repositories with 10,000+ commits</text>`}
      <line class="grid" x1="${chartLeft}" y1="${baseline}" x2="934" y2="${baseline}"/>
      <line class="grid" x1="${chartLeft}" y1="70" x2="934" y2="70" stroke-dasharray="3 5"/>
      <line class="grid" x1="${chartLeft}" y1="328" x2="934" y2="328" stroke-dasharray="3 5"/>
      ${bars}
      <polyline points="${polyline}" fill="none" class="blue-soft-stroke" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
      ${points}`,
  });
}

function leaderboardRows(items, { x, y, width, value, label, colorClass }) {
  const topItems = items.slice(0, 8);
  const maxValue = Math.max(1, ...topItems.map(value));
  return topItems.map((item, index) => {
    const rowY = y + index * 34;
    const barWidth = Math.max(3, value(item) / maxValue * (width - 185));
    const fullLabel = label(item);
    const visibleLabel = fullLabel.length > 16 ? `${fullLabel.slice(0, 15)}…` : fullLabel;
    const title = visibleLabel === fullLabel ? "" : `<title>${escapeXml(fullLabel)}</title>`;
    return `<text class="text" x="${x}" y="${rowY}" font-size="12" font-weight="600">${escapeXml(visibleLabel)}${title}</text>
      <rect class="surface" x="${x + 130}" y="${rowY - 12}" width="${width - 180}" height="13" rx="6"/>
      <rect class="${colorClass}" x="${x + 130}" y="${rowY - 12}" width="${barWidth.toFixed(1)}" height="13" rx="6"/>
      <text class="muted" x="${x + width}" y="${rowY}" font-size="11" text-anchor="end">${escapeXml(fullNumber(value(item)))}</text>`;
  }).join("\n");
}

export function renderLeaderboard(data) {
  const verifiedContributors = data.topContributors.filter((person) => isGitHubHandle(person.login) && !isBot(person.login));
  return svgFrame({
    width: 960,
    height: 360,
    title: "Blink Labs project and contributor leaderboards",
    description: `Most active public projects and human contributors over ${data.window.weeks} weeks`,
    body: `<text class="text" x="26" y="37" font-size="20" font-weight="700">Where the work is happening</text>
      <text class="text" x="26" y="75" font-size="14" font-weight="700">Projects by commits</text>
      <text class="text" x="505" y="75" font-size="14" font-weight="700">Contributors by commits</text>
      ${leaderboardRows(data.topRepositories, { x: 26, y: 106, width: 420, value: (item) => item.commits, label: (item) => item.name, colorClass: "blue" })}
      ${leaderboardRows(verifiedContributors, { x: 505, y: 106, width: 429, value: (item) => item.commits, label: (item) => `@${item.login}`, colorClass: "blue-soft" })}`,
  });
}

export function replaceStatsBlock(readme, content) {
  const start = readme.indexOf(START_MARKER);
  const end = readme.indexOf(END_MARKER);
  if (start === -1 || end === -1 || end < start) {
    throw new Error("profile/README.md is missing the profile statistics markers");
  }
  return `${readme.slice(0, start + START_MARKER.length)}\n${content.trim()}\n${readme.slice(end)}`;
}

function renderReadmeBlock(data) {
  const updated = new Intl.DateTimeFormat("en", { dateStyle: "long", timeZone: "UTC" }).format(new Date(data.generatedAt));
  const totals = data.lineMetrics?.complete === false
    ? "Line totals unavailable for repositories with 10,000+ commits"
    : `${fullNumber(data.summary.additions)} lines added · ${fullNumber(data.summary.deletions)} lines removed`;
  return `<p align="center"><img src="./assets/overview.svg" width="100%" alt="Blink Labs open source overview"></p>

<p align="center"><img src="./assets/activity.svg" width="100%" alt="Twelve weeks of Blink Labs code activity"></p>

<p align="center"><img src="./assets/leaderboard.svg" width="100%" alt="Most active Blink Labs projects and contributors"></p>

<p align="center"><sub>Updated ${updated} UTC · Rolling ${data.window.weeks}-week window · ${totals}</sub></p>`;
}

export async function writeProfile(data) {
  await fs.mkdir(ASSET_DIR, { recursive: true });
  await fs.mkdir(path.dirname(DATA_PATH), { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(ASSET_DIR, "overview.svg"), renderOverview(data)),
    fs.writeFile(path.join(ASSET_DIR, "activity.svg"), renderActivity(data)),
    fs.writeFile(path.join(ASSET_DIR, "leaderboard.svg"), renderLeaderboard(data)),
    fs.writeFile(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`),
  ]);
  const readme = await fs.readFile(PROFILE_PATH, "utf8");
  await fs.writeFile(PROFILE_PATH, replaceStatsBlock(readme, renderReadmeBlock(data)));
}

async function main() {
  const org = process.env.PROFILE_ORG || "blinklabs-io";
  const now = process.env.PROFILE_NOW ? new Date(process.env.PROFILE_NOW) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error("PROFILE_NOW must be an ISO-8601 date");

  const dataIndex = process.argv.indexOf("--data");
  const data = dataIndex === -1
    ? await collectActivity(org, now)
    : JSON.parse(await fs.readFile(path.resolve(process.argv[dataIndex + 1]), "utf8"));

  await writeProfile(data);
  console.log(`Updated profile for ${org}: ${data.summary.commits} commits across ${data.summary.activeProjects} active projects`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
