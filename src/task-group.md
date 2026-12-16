---
title: Task Group Usage
toc: false
---

# Task Group Usage

```js
import {fetchTaskGroup, taskGraphMetadata, taskGroupBreakdown, workerPoolRates, TASKCLUSTER_URL, TASK_GROUP_ID_PATTERN} from "./_task-group.js";

const taskGroupId = new URLSearchParams(location.search).get("taskGroupId")?.trim() ?? "";
```

```js
display(html`<form class="task-group-form" method="get">
  <label for="task-group-id">Task group ID</label>
  <input id="task-group-id" name="taskGroupId" value=${taskGroupId} required
    pattern=${TASK_GROUP_ID_PATTERN} title="22 letters, digits, underscores, or hyphens"
    autocomplete="off" spellcheck="false">
  <button type="submit">Load task group</button>
</form>`);
```

```js
const loading = html`<p role="status">${taskGroupId ? "Loading task group…" : ""}</p>`;
if (taskGroupId) display(loading);

const result = taskGroupId ? await Promise.allSettled([
  fetchTaskGroup(taskGroupId),
  FileAttachment("data/task-group-worker-rates.parquet").parquet().then(workerPoolRates)
]).then(([group, pricing]) => {
  loading.hidden = true;
  if (group.status === "rejected") return {error: group.reason.message};
  const {rates, start, end} = pricing.value ?? {rates: new Map()};
  return {
    ...taskGroupBreakdown(group.value, rates),
    metadata: taskGraphMetadata(group.value, taskGroupId),
    start, end, pricingUnavailable: pricing.status === "rejected"
  };
}) : null;
```

```js
const dollars = new Intl.NumberFormat("en-US", {style: "currency", currency: "USD"});
const decimal = new Intl.NumberFormat("en-US", {maximumFractionDigits: 1});
const percentage = new Intl.NumberFormat("en-US", {style: "percent", maximumFractionDigits: 1});
const dateTime = new Intl.DateTimeFormat("en-US", {dateStyle: "medium", timeStyle: "short", timeZone: "UTC"});
const fmtCost = (cost) => cost == null ? "—" : cost > 0 && cost < 0.01 ? "<$0.01" : dollars.format(cost);
const fmtHours = (hours) => hours == null ? "—" : hours > 0 && hours < 0.1 ? "<0.1 h" : `${decimal.format(hours)} h`;

function fmtRuntime(hours) {
  if (hours == null) return "—";
  const seconds = Math.round(hours * 3600);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function costStatus({cost, hours, pricedHours, hasRate}) {
  if (cost == null) return hours > 0 || !hasRate ? "unknown" : "";
  return pricedHours < hours ? "partial" : "";
}

function usageChart(groups, {width, metric, label, fill, format}) {
  const rankedGroups = groups.toSorted((a, b) =>
    (b[metric] ?? -Infinity) - (a[metric] ?? -Infinity) || a.label.localeCompare(b.label)
  );
  const costNotes = metric === "cost" ? groups.filter(costStatus) : [];
  return Plot.plot({
    width,
    height: groups.length * 24 + 44,
    marginLeft: Math.min(width * 0.55, 245),
    marginRight: costNotes.length ? 52 : 24,
    ariaLabel: label,
    x: {label: null, grid: true, ticks: 4},
    y: {label: null, domain: rankedGroups.map(({label}) => label), tickSize: 0},
    marks: [
      Plot.barX(groups.filter((group) => group[metric] != null), {
        x: metric, y: "label", fill, insetTop: 3, insetBottom: 3,
        title: (group) => `${group.label}\n${format(group[metric])}`
      }),
      Plot.ruleX([0]),
      Plot.text(costNotes, {x: (group) => group.cost ?? 0, y: "label", text: costStatus, textAnchor: "start", dx: 5})
    ]
  });
}
```

```js
if (result?.error) {
  display(html`<p role="alert">${result.error}</p>`);
} else if (result) {
  const {totals, metadata, start, end, pricingUnavailable} = result;
  if (metadata) {
    const {createdFor, owner, project, trustDomain, created, trigger, revision, revisionUrl} = metadata;
    const createdAt = Date.parse(created);
    const revisionLabel = revision ? html`<code title=${revision}>${revision.slice(0, 12)}</code>` : null;
    const fields = [
      [createdFor ? "Created for" : "Owner", createdFor || owner],
      ["Project", project],
      ["Trust domain", trustDomain],
      ["Created", Number.isFinite(createdAt) ? html`<time datetime=${created}>${dateTime.format(createdAt)} UTC</time>` : null],
      ["Trigger", trigger],
      ["Revision", revisionUrl ? html`<a href=${revisionUrl}>${revisionLabel}</a>` : revisionLabel]
    ].filter(([, value]) => value);
    if (fields.length) display(html`<dl class="task-group-metadata" aria-label="Task graph metadata">
      ${fields.map(([label, value]) => html`<div><dt>${label}</dt><dd>${value}</dd></div>`)}
    </dl>`);
  }
  const groupUrl = `${TASKCLUSTER_URL}/tasks/groups/${taskGroupId}`;
  const profileUrl = `${TASKCLUSTER_URL}/api/web-server/v1/task-group/${taskGroupId}/profile`;
  const profilerUrl = `https://profiler.firefox.com/from-url/${encodeURIComponent(profileUrl)}`;
  display(html`<p class="task-group-links">
    <a href=${groupUrl}>View group in Taskcluster</a>
    <a href=${profilerUrl}>View group in Firefox Profiler</a>
  </p>`);

  if (!totals.tasks) {
    display(html`<p>This task group has no tasks.</p>`);
  } else {
    display(html`<div class="grid grid-cols-3 task-group-totals">
      <div class="card"><h2>Tasks</h2><span class="big">${totals.tasks.toLocaleString()}</span>
        <span class="muted">${totals.runs.toLocaleString()} attempts</span></div>
      <div class="card"><h2>Machine time</h2><span class="big">${fmtHours(totals.hours)}</span></div>
      <div class="card"><h2>Estimated cost</h2><span class="big">${fmtCost(totals.cost)}</span>
        <span class="muted">${totals.hours > 0 ? `${percentage.format(totals.pricedHours / totals.hours)} of machine time priced` : "No runtime recorded"}</span></div>
    </div>`);

    display(html`<p class="muted">Machine time sums all started attempts, including retries and elapsed time for running attempts.</p>`);
    if (pricingUnavailable || !start) {
      display(html`<p role="status">Worker-pool rates are unavailable. Runtime data is shown below.</p>`);
    } else {
      display(html`<p class="muted">Estimates multiply runtime by each pool’s billed cost per worker uptime hour (${start} through ${end}, UTC). Pools without a rate are excluded from the cost total. <a href="https://sql.telemetry.mozilla.org/queries/133427">Worker billing query</a></p>`);
    }
  }
}
```

```js
const groupControl = result?.totals?.tasks ? Inputs.select(["Worker pool", "Kind", "Status", "Platform"], {label: "Group by"}) : null;
if (groupControl) display(groupControl);
const groupBy = groupControl ? Generators.input(groupControl) : null;
```

```js
if (groupBy) {
  const groups = {"Worker pool": result.pools, Kind: result.kinds, Status: result.statuses, Platform: result.platforms}[groupBy];
  const dimension = groupBy.toLowerCase();
  display(html`<div class="grid grid-cols-1">
    <div class="card">
      <h3>Machine time (hours)</h3>
      ${resize((width) => usageChart(groups, {width, metric: "hours", label: `Machine time by ${dimension}`, fill: "#4e79a7", format: fmtHours}))}
    </div>
    <div class="card">
      <h3>Estimated cost (USD)</h3>
      ${resize((width) => usageChart(groups, {width, metric: "cost", label: `Estimated cost by ${dimension}`, fill: "#2a8a77", format: fmtCost}))}
    </div>
  </div>`);

  // Inputs.table leaves null cells blank. A numeric placeholder keeps the cost column sortable.
  const unknownCost = -Infinity;
  const rows = groups.map((group) => ({...group, cost: costStatus(group) === "unknown" ? unknownCost : group.cost}));
  display(Inputs.table(rows, {
    columns: ["label", "runs", "hours", "cost"],
    header: {label: groupBy, runs: "Task Runs", hours: "Machine time", cost: "Est. cost"},
    format: {
      hours: fmtHours,
      cost: (cost, i, data) => cost === unknownCost ? "unknown" : `${fmtCost(cost)}${costStatus(data[i]) === "partial" ? " (partial)" : ""}`
    },
    layout: "auto", select: false, sort: "hours", reverse: true
  }));
}
```

```js
const search = result?.attempts?.length ? Inputs.search(result.attempts, {
  label: "Filter tasks", placeholder: "Task name, ID, pool, or state", width: 440
}) : null;
if (search) {
  display(html`<h2 class="task-group-runs-heading">Task Runs</h2>`);
  display(search);
}
const filteredAttempts = search ? Generators.input(search) : null;
```

```js
if (filteredAttempts) {
  display(Inputs.table(filteredAttempts, {
    columns: ["name", "pool", "runId", "state", "hours", "cost"],
    header: {name: "Task", pool: "Worker pool", runId: "Run ID", state: "State", hours: "Runtime", cost: "Est. cost"},
    format: {
      name: (name, i, rows) => html`<a href=${`${TASKCLUSTER_URL}/tasks/${rows[i].taskId}`}>${name}</a>`,
      runId: (value) => value ?? "—", hours: fmtRuntime, cost: fmtCost
    },
    layout: "auto", rows: 20, select: false, sort: "hours", reverse: true
  }));
}
```

<style>
.task-group-form {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: .6rem;
  margin-bottom: 1rem;
}
.task-group-form input {
  width: 26ch;
  max-width: 100%;
}
.task-group-links {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: .25rem;
}
.task-group-metadata {
  display: flex;
  flex-wrap: wrap;
  gap: .75rem 1.5rem;
  margin: 0 0 1rem;
  font: .9rem/1.4 var(--sans-serif);
}
.task-group-metadata dt {
  color: var(--theme-foreground-muted);
}
.task-group-metadata dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.task-group-totals .muted {
  display: block;
  margin-top: .25rem;
}
.task-group-runs-heading {
  margin-top: 2rem;
}
</style>
