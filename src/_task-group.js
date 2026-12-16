export const TASKCLUSTER_URL = "https://firefox-ci-tc.services.mozilla.com";
// The Queue's URL parameters use the canonical base64url form of a UUIDv4.
export const TASK_GROUP_ID_PATTERN = String.raw`[A-Za-z0-9_\-]{8}[Q-T][A-Za-z0-9_\-][CGKOSWaeimquy26\-][A-Za-z0-9_\-]{10}[AQgw]`;

const taskGroupIdPattern = new RegExp(`^${TASK_GROUP_ID_PATTERN}$`);
const HOUR_MS = 3_600_000;
const PLATFORMS = [
  [/^android/i, "Android"],
  [/^(?:darwin|mac|osx)/i, "macOS"],
  [/^win/i, "Windows"],
  [/^linux/i, "Linux"],
  [/^ios/i, "iOS"],
  [/^freebsd/i, "FreeBSD"]
];

export async function fetchTaskGroup(id) {
  if (!taskGroupIdPattern.test(id)) throw new Error("Enter a valid 22-character Taskcluster task group ID.");

  const url = new URL(`/api/queue/v1/task-group/${id}/list`, TASKCLUSTER_URL);
  const tasks = new Map();
  do {
    const res = await fetch(url, {cache: "no-store", signal: AbortSignal.timeout(30_000)});
    if (res.status === 404) throw new Error("Task group not found. It may have expired.");
    if (!res.ok) throw new Error(`Taskcluster returned HTTP ${res.status}.`);
    const page = await res.json();
    for (const entry of page.tasks) tasks.set(entry.status.taskId, entry);
    if (!page.continuationToken) break;
    url.searchParams.set("continuationToken", page.continuationToken);
  } while (true);
  return [...tasks.values()];
}

function revisionInVcs(source, indexedRevision) {
  if (!URL.canParse(source)) return {revision: indexedRevision};
  const url = new URL(source);
  const github = url.origin === "https://github.com";
  const mercurial = url.origin === "https://hg.mozilla.org" || url.origin === "https://hg-edge.mozilla.org";
  const match = github ? url.pathname.match(/^(\/[^/]+\/[^/]+)\/(?:raw|blob)\/([a-f0-9]{40,64})\//i)
    : mercurial ? url.pathname.match(/^(\/.+)\/raw-file\/([a-f0-9]{40,64})\//i) : null;
  if (!match) return {revision: indexedRevision};

  const [, repository, sourceRevision] = match;
  const revision = indexedRevision ?? sourceRevision;
  const revisionUrl = github ? `${url.origin}${repository}/commit/${revision}`
    : `${url.origin}${repository}/pushloghtml?changeset=${revision}`;
  return {revision, revisionUrl};
}

export function taskGraphMetadata(tasks, groupId) {
  let root = tasks.find(({status}) => status.taskId === groupId)?.task;
  if (!root) {
    const decisions = tasks.filter(({task}) => task.tags?.kind === "decision-task");
    if (decisions.length === 1) root = decisions[0].task;
  }
  if (!root) return null;

  const routePattern = /^index\.([^.]+)\.v2\.([^.]+)\.revision\.([a-f0-9]{40,64})\.taskgraph\./i;
  const [, routeDomain, routeProject, revision] = (root.routes ?? []).find((route) => routePattern.test(route))?.match(routePattern) ?? [];
  const projectId = root.projectId === "none" ? undefined : root.projectId;
  return {
    createdFor: root.tags?.createdForUser,
    owner: root.metadata?.owner,
    project: root.tags?.project || routeProject || projectId,
    trustDomain: root.tags?.["trust-domain"] || routeDomain,
    created: root.created,
    trigger: root.extra?.tasks_for,
    ...revisionInVcs(root.metadata?.source, revision)
  };
}

export function workerPoolRates(rows) {
  const rates = new Map();
  let start, end;
  for (const row of rows) {
    if (!row.worker_pool || !Number.isFinite(row.usd_per_hour)) continue;
    rates.set(row.worker_pool, row.usd_per_hour);
    start = row.period_start;
    end = row.period_end;
  }
  return {rates, start, end};
}

function runHours(run, now) {
  const started = Date.parse(run.started);
  const ended = run.state === "running" ? now : Date.parse(run.resolved);
  return ended >= started ? (ended - started) / HOUR_MS : null;
}

function usageGroup(groups, label, rate) {
  if (!groups.has(label)) {
    groups.set(label, {label, runs: 0, hours: 0, pricedHours: 0, cost: null, hasRate: false});
  }
  const group = groups.get(label);
  if (rate != null) group.hasRate = true;
  return group;
}

function taskPlatform(task) {
  const tags = task.tags ?? {};
  // Target platform takes priority over the worker OS for cross-builds and emulators.
  for (const value of [tags["test-platform"], tags["build-platform"], task.extra?.treeherder?.machine?.platform, tags.os]) {
    const platform = value && PLATFORMS.find(([pattern]) => pattern.test(value));
    if (platform) return platform[1];
  }
  return "Unknown";
}

export function taskGroupBreakdown(tasks, rates, now = Date.now()) {
  const attempts = [];
  const pools = new Map();
  const kinds = new Map();
  const statuses = new Map();
  const platforms = new Map();
  const totals = {tasks: tasks.length, runs: 0, hours: 0, pricedHours: 0, cost: null};

  for (const {task, status} of tasks) {
    const {taskId, runs} = status;
    const pool = status.taskQueueId ?? `${status.provisionerId}/${status.workerType}`;
    const kind = task.tags?.kind?.trim() || "Unknown";
    const rate = rates.get(pool);
    const summaries = [totals, usageGroup(pools, pool, rate), usageGroup(kinds, kind, rate), usageGroup(platforms, taskPlatform(task), rate)];

    if (runs.length === 0) {
      usageGroup(statuses, status.state, rate);
      attempts.push({taskId, name: task.metadata.name, pool, runId: null, state: status.state, hours: null, cost: null});
    }
    for (const run of runs) {
      const runStatus = run.reasonResolved === "canceled" ? "canceled" : run.state;
      const hours = runHours(run, now);
      const cost = hours != null && rate != null ? hours * rate : null;
      attempts.push({taskId, name: task.metadata.name, pool, runId: run.runId, state: run.state, hours, cost});
      for (const summary of [...summaries, usageGroup(statuses, runStatus, rate)]) {
        summary.runs++;
        summary.hours += hours ?? 0;
        if (cost != null) {
          summary.cost = (summary.cost ?? 0) + cost;
          summary.pricedHours += hours;
        }
      }
    }
  }
  return {attempts, pools: [...pools.values()], kinds: [...kinds.values()], statuses: [...statuses.values()], platforms: [...platforms.values()], totals};
}
