const byId = (id) => document.getElementById(id);
const all = (selector) => document.querySelectorAll(selector);
const pretty = (value) => JSON.stringify(value, null, 2);

const starter = {
  id: 'pi_section_review',
  version: 1,
  description: 'Extract and validate PI sections from an existing normalized document.',
  inputs: { document: 'NormalizedDocument', taxonomy: 'SectionTaxonomy' },
  steps: [
    { id: 'sections', tool: 'section.extract', version: '1.0.0', inputs: {
      document: '${input.document}', taxonomy: '${input.taxonomy}',
    } },
    { id: 'validate', tool: 'output.validate', version: '1.0.0', inputs: {
      source: '${input.document}', sections: '${steps.sections.output.sections}',
    } },
  ],
  output: { sections: '${steps.sections.output}', validation: '${steps.validate.output}' },
};
const labels = {
  'claim.extract': ['Extract claims', '≋', 'claim'],
  'evidence.map': ['Map evidence', '↔', 'evidence'],
  'output.validate': ['Validate output', '✓', 'validate'],
  'section.extract': ['Extract PI sections', '▤', 'extract'],
};

let draft = structuredClone(starter);
let published = null;
let activeStep = null;
let settings = 'general';
let catalog = [];
let catalogStatus = 'loading';
let inputTypes = {};
let actionPending = false;
const editorText = new Map();
const outputEditor = Symbol('output');
const runs = new Map();
const terminal = new Set(['completed', 'failed']);
let selectedRun = null;
let pollTimer;
let pollVersion = 0;
let pendingSubmission;

function element(tag, className, content) {
  const result = document.createElement(tag);
  if (className) result.className = className;
  if (content !== undefined) result.textContent = content;
  return result;
}

function button(label, className, action) {
  const result = element('button', className, label);
  result.type = 'button';
  result.addEventListener('click', action);
  return result;
}

function field(label, control) {
  const result = element('label', '', label);
  result.append(control);
  return result;
}

function input(value, attributes, change, event = 'change') {
  const control = element('input');
  for (const [key, entry] of Object.entries(attributes)) control.setAttribute(key, entry);
  control.value = value ?? '';
  control.addEventListener(event, () => change(control.value, control));
  return control;
}

function canonical(value) {
  return JSON.stringify(value, (_, item) => isRecord(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toolName(name) {
  return labels[name]?.[0] ?? name;
}

function toolIcon(name) {
  const [, symbol = '◇', kind = ''] = labels[name] ?? [];
  const icon = element('span', 'tool-icon ' + kind, symbol);
  icon.setAttribute('aria-hidden', 'true');
  return icon;
}

function displayTitle(id) {
  const name = id.replaceAll('_', ' ').trim();
  if (!name) return 'Untitled workflow';
  const title = name.replace(/\bpi\b/gi, 'PI');
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function notice(message, error = false) {
  byId('notice-message').textContent = message;
  byId('notice').classList.toggle('error', error);
  byId('notice').hidden = false;
}

async function api(path, { data, key } = {}) {
  const headers = { Accept: 'application/json' };
  if (data !== undefined) headers['Content-Type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch('/api' + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers,
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) {
    let detail = result.detail;
    if (Array.isArray(detail)) {
      detail = detail.map((item) => [item.loc?.join('.'), item.msg].filter(Boolean).join(' — ')).join('\n');
    }
    if (isRecord(detail)) detail = detail.message;
    throw new Error(detail || 'Agent Studio returned HTTP ' + response.status);
  }
  return result;
}

function isPublished() {
  return editorText.size === 0 && published !== null && canonical(draft) === published;
}

function syncHeader() {
  const title = displayTitle(draft.id);
  const saved = isPublished();
  const state = byId('workflow-state');
  state.lastChild.textContent = saved ? ' Published' : ' Draft';
  state.classList.toggle('published', saved);
  byId('workflow-title').textContent = title;
  byId('rail-title').textContent = title;
  byId('workflow-description').textContent = draft.description || '';
  byId('workflow-description').hidden = !draft.description;
  byId('version-label').textContent = draft.version ? 'v' + draft.version : 'No version';
  byId('validate').disabled = actionPending;
  byId('publish').disabled = actionPending || saved;
  byId('open-run').disabled = actionPending || !saved;
  byId('publish').classList.toggle('primary', !saved);
  byId('open-run').classList.toggle('primary', saved);
  byId('open-run').title = saved ? '' : 'Publish this workflow version before running it';
}

function endpoint(text, symbol, tab) {
  const item = element('li');
  const control = button('', 'endpoint', () => showSettings(tab, true));
  const icon = element('span', '', symbol);
  icon.setAttribute('aria-hidden', 'true');
  control.append(icon, document.createTextNode(text));
  item.append(control);
  return item;
}

function renderCanvas() {
  const flow = byId('flow');
  const count = draft.steps.length;
  byId('step-count').textContent = count + (count === 1 ? ' step' : ' steps');
  flow.replaceChildren(endpoint('Workflow inputs', '⇥', 'inputs'));
  for (const step of draft.steps) {
    const item = element('li');
    const control = button('', 'node', () => {
      activeStep = step;
      renderCanvas();
      renderInspector();
      byId('inspector-heading').focus({ preventScroll: true });
      byId('step-inspector').scrollIntoView({ block: 'nearest' });
    });
    control.setAttribute('aria-pressed', String(activeStep === step));
    const text = element('span');
    text.append(element('span', 'node-title', toolName(step.tool)),
      element('span', 'node-caption', (step.id || 'unnamed') + ' · ' + step.tool));
    const arrow = element('span', 'node-arrow', '›');
    arrow.setAttribute('aria-hidden', 'true');
    control.append(toolIcon(step.tool), text, arrow);
    item.append(control);
    flow.append(item);
  }
  flow.append(endpoint('Workflow output', '⇤', 'output'));
}

function jsonEditor(key, label, value, onValid, { record = false } = {}) {
  const box = element('textarea', 'code');
  box.spellcheck = false;
  box.value = editorText.get(key) ?? pretty(value);
  if (editorText.has(key)) box.setAttribute('aria-invalid', 'true');
  box.addEventListener('input', () => {
    try {
      const parsed = JSON.parse(box.value);
      if (record && !isRecord(parsed)) throw new Error('Expected a JSON object');
      editorText.delete(key);
      box.removeAttribute('aria-invalid');
      onValid(parsed);
    } catch {
      editorText.set(key, box.value);
      box.setAttribute('aria-invalid', 'true');
      syncHeader();
    }
  });
  return field(label, box);
}

function showSettings(tab, scroll = false) {
  settings = tab;
  for (const control of all('[data-settings]')) {
    const active = control.dataset.settings === settings;
    control.classList.toggle('active', active);
    control.setAttribute('aria-pressed', String(active));
  }
  const panel = byId('settings-panel');
  panel.replaceChildren();
  if (tab === 'general') {
    const group = element('div', 'metadata-form');
    group.append(
      field('Workflow ID', input(draft.id, { maxlength: 128, pattern: '[a-z][a-z0-9_]*' }, (value) => {
        draft.id = value;
        syncHeader();
      }, 'input')),
      field('Version', input(draft.version, { type: 'number', min: 1, max: 2147483647 }, (value) => {
        draft.version = value === '' ? null : Number(value);
        syncHeader();
      }, 'input')),
      field('Description', input(draft.description, {}, (value) => {
        draft.description = value || null;
        syncHeader();
      }, 'input')),
    );
    panel.append(group);
  } else if (tab === 'inputs') {
    renderInputs(panel);
  } else {
    panel.append(jsonEditor(outputEditor, 'Output JSON', draft.output, (value) => {
      draft.output = value;
      syncHeader();
    }));
  }
  if (scroll) panel.scrollIntoView({ block: 'nearest' });
}

function renderInputs(panel) {
  if (!Object.keys(draft.inputs).length) panel.append(element('p', 'empty-message', 'This workflow has no inputs.'));
  const types = Object.keys(inputTypes);
  for (const [name, type] of Object.entries(draft.inputs)) {
    const row = element('div', 'input-row');
    const select = element('select');
    for (const option of new Set([type, ...types])) select.append(new Option(option, option, false, option === type));
    select.addEventListener('change', () => {
      draft.inputs[name] = select.value;
      syncHeader();
    });
    const rename = input(name, { pattern: '[a-z][a-z0-9_]*' }, (value, control) => {
      if (value === name) return;
      if (!/^[a-z][a-z0-9_]*$/.test(value) || Object.hasOwn(draft.inputs, value)) {
        control.value = name;
        notice('Choose a unique input name with lowercase letters, digits, or underscores.', true);
        return;
      }
      draft.inputs = Object.fromEntries(Object.entries(draft.inputs).map(([key, entry]) =>
        [key === name ? value : key, entry]));
      syncHeader();
      showSettings('inputs');
    });
    const remove = button('×', 'icon-button', () => {
      delete draft.inputs[name];
      syncHeader();
      showSettings('inputs');
    });
    remove.setAttribute('aria-label', 'Remove input ' + name);
    row.append(field('Input name', rename), field('Type for ' + name, select), remove);
    panel.append(row);
  }
  panel.append(button('＋ Add input', 'button', () => {
    let name = 'input';
    for (let suffix = 2; Object.hasOwn(draft.inputs, name); suffix++) name = 'input_' + suffix;
    draft.inputs[name] = 'str';
    syncHeader();
    showSettings('inputs');
  }));
}

function toolPriority(tool) {
  return ['section.extract', 'output.validate', 'claim.extract', 'evidence.map'].indexOf(tool.name);
}

function renderLibrary() {
  const list = byId('tool-list');
  list.replaceChildren();
  if (catalogStatus !== 'ready') {
    list.append(element('p', 'empty-message', catalogStatus === 'loading'
      ? 'Loading tools…' : 'Could not load the tool catalog.'));
    if (catalogStatus === 'error') list.append(button('Retry', 'button', loadCatalog));
    return;
  }
  const search = byId('tool-search').value.trim().toLowerCase();
  for (const tool of catalog) {
    const name = toolName(tool.name);
    if (![tool.name, tool.version, name, tool.description].join(' ').toLowerCase().includes(search)) continue;
    const card = button('', 'tool-card', () => addStep(tool));
    card.setAttribute('aria-label', 'Add ' + name + ' ' + tool.version);
    const text = element('span');
    text.append(element('span', 'tool-name', name),
      element('span', 'tool-version', tool.name + ' · ' + tool.version),
      element('span', 'tool-description', tool.description));
    card.append(toolIcon(tool.name), text, element('span', 'tool-add', '+'));
    list.append(card);
  }
  if (!list.childElementCount) {
    list.append(element('p', 'empty-message', search ? 'No tools match your search.' : 'No tools are registered.'));
  }
}

async function loadCatalog() {
  if (byId('reconnect').disabled) return;
  catalogStatus = 'loading';
  byId('reconnect').disabled = true;
  byId('connection-label').textContent = 'Connecting to API';
  byId('connection-dot').className = 'connection-dot';
  renderLibrary();
  try {
    const response = await api('/tools');
    catalog = response.tools.sort((a, b) => toolPriority(a) - toolPriority(b));
    inputTypes = response.workflow_input_types;
    catalogStatus = 'ready';
    byId('connection-label').textContent = 'API connected';
    byId('connection-dot').classList.add('online');
    if (settings === 'inputs') showSettings(settings);
  } catch (error) {
    catalogStatus = 'error';
    byId('connection-label').textContent = 'API unavailable';
    byId('connection-dot').classList.add('offline');
    notice(error.message, true);
  } finally {
    byId('reconnect').disabled = false;
    renderLibrary();
  }
}

function addStep(tool) {
  const base = tool.name.replaceAll('.', '_');
  let id = base;
  for (let suffix = 2; draft.steps.some((step) => step.id === id); suffix++) id = base + '_' + suffix;
  const inputs = Object.fromEntries((tool.input_schema.required ?? []).map((name) =>
    [name, Object.hasOwn(draft.inputs, name) ? '${input.' + name + '}' : null]));
  const step = { id, tool: tool.name, version: tool.version, inputs };
  draft.steps.push(step);
  activeStep = step;
  syncHeader();
  renderCanvas();
  renderInspector();
  byId('inspector-heading').focus({ preventScroll: true });
  byId('step-inspector').scrollIntoView({ block: 'nearest' });
}

const stepKeys = new WeakMap();

function referenceHelp(index) {
  const references = Object.keys(draft.inputs).map((name) => '${input.' + name + '}');
  for (const earlier of draft.steps.slice(0, index)) {
    const tool = catalog.find((entry) => entry.name === earlier.tool && entry.version === earlier.version);
    const source = 'steps.' + earlier.id + '.output';
    references.push('${' + source + '}');
    for (const property of Object.keys(tool?.output_schema.properties ?? {})) {
      references.push('${' + source + '.' + property + '}');
    }
  }
  if (!references.length) return null;
  const details = element('details');
  details.append(element('summary', '', 'Available references'),
    element('pre', '', references.join('\n')));
  return details;
}

function renderInspector() {
  const panel = byId('step-inspector');
  const step = activeStep;
  byId('library').hidden = Boolean(step);
  panel.hidden = !step;
  if (!step) return;
  if (!stepKeys.has(step)) stepKeys.set(step, { inputs: Symbol('inputs'), config: Symbol('config') });
  const keys = stepKeys.get(step);
  const index = draft.steps.indexOf(step);
  const tool = catalog.find((entry) => entry.name === step.tool && entry.version === step.version);
  const heading = element('div', 'step-heading');
  const text = element('div');
  const title = element('h2', '', toolName(step.tool));
  title.id = 'inspector-heading';
  title.tabIndex = -1;
  text.append(title, element('p', '', step.tool + ' · ' + step.version));
  heading.append(text);
  const form = element('div', 'step-form');
  const condition = typeof step.when === 'boolean' ? String(step.when) : step.when;
  form.append(
    field('Step ID', input(step.id, { pattern: '[a-z][a-z0-9_]*' }, (value) => {
      step.id = value;
      syncHeader();
      renderCanvas();
    }, 'input')),
    jsonEditor(keys.inputs, 'Input bindings JSON', step.inputs ?? {}, (value) => {
      step.inputs = value;
      syncHeader();
    }, { record: true }),
    field('Run when', input(condition, { placeholder: 'Always run' }, (value) => {
      const conditionText = value.trim();
      step.when = ['true', 'false'].includes(conditionText) ? conditionText === 'true' : conditionText || null;
      syncHeader();
    }, 'input')),
    field('Maximum attempts', input(step.retry?.max_attempts ?? 1, { type: 'number', min: 1, max: 5 }, (value) => {
      step.retry = { max_attempts: value === '' ? null : Number(value) };
      syncHeader();
    }, 'input')),
  );
  if (tool?.config_schema || Object.keys(step.config ?? {}).length) {
    form.append(jsonEditor(keys.config, 'Tool configuration JSON', step.config ?? {}, (value) => {
      step.config = value;
      syncHeader();
    }, { record: true }));
  }
  const references = referenceHelp(index);
  if (references) form.append(references);
  if (tool) {
    const details = element('details');
    details.append(element('summary', '', 'Tool schemas'), element('pre', '', pretty({
      input: tool.input_schema, output: tool.output_schema, config: tool.config_schema,
    })));
    form.append(details);
  }
  const controls = element('div', 'step-controls');
  function move(offset) {
    const neighbor = index + offset;
    [draft.steps[index], draft.steps[neighbor]] = [draft.steps[neighbor], draft.steps[index]];
    syncHeader();
    renderCanvas();
    renderInspector();
  }
  const up = button('↑ Move up', 'button', () => move(-1));
  const down = button('↓ Move down', 'button', () => move(1));
  up.disabled = index === 0;
  down.disabled = index === draft.steps.length - 1;
  controls.append(up, down, button('Remove', 'button danger', () => {
    editorText.delete(keys.inputs);
    editorText.delete(keys.config);
    draft.steps.splice(index, 1);
    activeStep = null;
    renderBuilder();
    byId('choose-tool').focus();
  }));
  form.append(controls);
  panel.replaceChildren(button('← Tool library', 'text-button', openLibrary), heading, form);
}

function openLibrary() {
  activeStep = null;
  renderCanvas();
  renderInspector();
  byId('tool-search').focus({ preventScroll: true });
  byId('tool-search').scrollIntoView({ block: 'nearest' });
}

function renderBuilder() {
  syncHeader();
  renderCanvas();
  showSettings(settings);
  renderInspector();
}

function setDraft(value, saved = false) {
  draft = value;
  published = saved ? canonical(value) : null;
  activeStep = null;
  editorText.clear();
  settings = 'general';
  renderBuilder();
}

function showView(view) {
  for (const control of all('[data-view]')) {
    const active = control.dataset.view === view;
    control.classList.toggle('current', active);
    if (active) control.setAttribute('aria-current', 'page');
    else control.removeAttribute('aria-current');
  }
  const builder = view === 'builder';
  byId('builder-view').hidden = !builder;
  byId('builder-actions').hidden = !builder;
  byId('runs-view').hidden = builder;
  byId('view-title').textContent = builder ? 'Workflow builder' : 'Runs';
  if (!builder) renderRuns();
}

async function sendDefinition(publish) {
  if (editorText.size) {
    notice('Fix invalid JSON in the workflow settings or step editors before continuing.', true);
    return;
  }
  const submitted = structuredClone(draft);
  actionPending = true;
  syncHeader();
  try {
    const result = await api(publish ? '/workflows' : '/workflows/validate', { data: submitted });
    if (publish) {
      if (canonical(draft) === canonical(submitted) && editorText.size === 0) {
        setDraft(result, true);
      }
      notice('Published ' + result.id + ' v' + result.version + '.');
    } else {
      notice('Definition is valid for ' + result.workflow_id + ' v' + result.workflow_version + '.');
    }
  } catch (error) {
    notice(error.message, true);
  } finally {
    actionPending = false;
    syncHeader();
  }
}

function renderRuns() {
  const list = byId('run-list');
  list.replaceChildren(element('h2', '', 'Recent runs'));
  for (const job of [...runs.values()].reverse()) {
    const control = button('', 'run-item', () => watchRun(job.job_id));
    control.setAttribute('aria-pressed', String(job.job_id === selectedRun));
    control.append(element('strong', '', displayTitle(job.workflow_id) + ' v' + job.workflow_version),
      element('small', 'status ' + job.status, job.status));
    list.append(control);
  }
  if (!runs.size) list.append(element('p', 'empty-message', 'No runs in this session.'));
  const details = byId('run-details');
  const active = runs.get(selectedRun);
  if (!active) {
    details.replaceChildren(element('p', 'empty-message', 'Queue a workflow or open an existing job.'));
    return;
  }
  details.replaceChildren(element('h2', '', displayTitle(active.workflow_id)),
    element('p', 'run-meta', active.job_id),
    element('p', 'status ' + active.status, active.status + ' · ' + active.attempts
      + (active.attempts === 1 ? ' attempt' : ' attempts')));
  if (active.error || active.refreshError) {
    details.append(element('p', 'form-error', active.error || active.refreshError));
  }
  if (active.result) {
    details.append(element('pre', '', pretty(active.result)));
  } else if (active.refreshError) {
    details.append(button('Refresh run', 'button', () => watchRun(active.job_id)));
  } else if (!terminal.has(active.status)) {
    details.append(element('p', 'empty-message', 'Waiting for the SQS worker to finish.'));
  }
}

function rememberJob(job) {
  const current = runs.get(job.job_id);
  runs.set(job.job_id, { ...current, ...job, refreshError: null });
}

function watchRun(id) {
  selectedRun = id;
  clearTimeout(pollTimer);
  const version = ++pollVersion;
  showView('runs');
  async function poll() {
    try {
      const job = await api('/jobs/' + id);
      if (version !== pollVersion) return;
      rememberJob(job);
      if (job.status === 'completed') {
        const result = await api('/jobs/' + id + '/result');
        if (version !== pollVersion) return;
        runs.get(id).result = result;
      } else if (!terminal.has(job.status)) {
        pollTimer = setTimeout(poll, 1500);
      }
    } catch (error) {
      if (version !== pollVersion) return;
      const job = runs.get(id);
      if (job) job.refreshError = error.message;
      else notice(error.message, true);
    }
    renderRuns();
  }
  void poll();
}

function openDialog(id) {
  const dialog = byId(id);
  dialog.querySelector('.form-error').textContent = '';
  if (id === 'json-dialog') dialog.querySelector('textarea').value = pretty(draft);
  dialog.showModal();
}

function formAction(id, action) {
  const form = byId(id);
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const submit = form.querySelector('button:not([type])');
    if (submit.disabled) return;
    const errorLine = form.querySelector('.form-error');
    errorLine.textContent = '';
    submit.disabled = true;
    try {
      await action(new FormData(form));
      form.closest('dialog').close();
    } catch (error) {
      errorLine.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
}

byId('new-workflow').addEventListener('click', () => {
  if (!isPublished() && (canonical(draft) !== canonical(starter) || editorText.size)
      && !window.confirm('Replace the current draft with a new workflow?')) return;
  setDraft({ id: 'new_workflow', version: 1, description: null, inputs: {}, steps: [], output: {} });
  showView('builder');
  byId('settings-panel').querySelector('input').focus();
});
byId('active-workflow').addEventListener('click', () => showView('builder'));
for (const control of all('[data-view]')) control.addEventListener('click', () => showView(control.dataset.view));
for (const control of all('[data-settings]')) control.addEventListener('click', () => showSettings(control.dataset.settings));
for (const control of all('[data-open]')) control.addEventListener('click', () => openDialog(control.dataset.open));
for (const control of all('[data-close]')) control.addEventListener('click', () => control.closest('dialog').close());
byId('reconnect').addEventListener('click', loadCatalog);
byId('choose-tool').addEventListener('click', openLibrary);
byId('tool-search').addEventListener('input', renderLibrary);
byId('validate').addEventListener('click', () => sendDefinition(false));
byId('publish').addEventListener('click', () => sendDefinition(true));
byId('dismiss-notice').addEventListener('click', () => { byId('notice').hidden = true; });

byId('open-run').addEventListener('click', () => {
  if (!isPublished() || editorText.size) {
    notice('Publish the current definition before running it.', true);
    return;
  }
  byId('run-target').textContent = displayTitle(draft.id) + ' · v' + draft.version;
  const names = Object.entries(draft.inputs).map(([name, type]) => name + ' (' + type + ')');
  byId('run-input-hint').textContent = names.length ? 'Required inputs — ' + names.join(', ') : 'This workflow takes no inputs.';
  const form = byId('run-form');
  form.reset();
  form.elements.inputs.value = pretty(Object.fromEntries(Object.keys(draft.inputs).map((name) => [name, null])));
  openDialog('run-dialog');
});

byId('inputs-file').addEventListener('change', async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  const form = byId('run-form');
  const errorLine = form.querySelector('.form-error');
  errorLine.textContent = '';
  if (file.size > 1024 * 1024) {
    errorLine.textContent = 'Choose an input file smaller than 1 MiB.';
    return;
  }
  try {
    form.elements.inputs.value = await file.text();
  } catch {
    errorLine.textContent = 'The input file could not be read.';
  }
});

formAction('load-form', async (fields) => {
  const value = await api('/workflows/' + encodeURIComponent(fields.get('id')) + '/versions/' + fields.get('version'));
  setDraft(value, true);
  showView('builder');
});

formAction('json-form', (fields) => {
  const value = JSON.parse(fields.get('definition'));
  if (!isRecord(value) || typeof value.id !== 'string' || !isRecord(value.inputs) || !Array.isArray(value.steps)
      || value.steps.some((step) => !isRecord(step) || typeof step.tool !== 'string'
        || (step.inputs !== undefined && !isRecord(step.inputs)))
      || !Object.hasOwn(value, 'output')) {
    throw new Error('Provide a workflow object with an ID, inputs, steps, and output.');
  }
  if (canonical(draft) !== canonical(value)) setDraft(value);
});

formAction('run-form', async (fields) => {
  if (!isPublished()) throw new Error('Publish the current definition before running it.');
  const inputs = JSON.parse(fields.get('inputs'));
  if (!isRecord(inputs)) throw new Error('Run inputs must be a JSON object.');
  const data = { workflow_id: draft.id, workflow_version: draft.version, inputs };
  const fingerprint = canonical(data);
  if (pendingSubmission?.fingerprint !== fingerprint) {
    pendingSubmission = { fingerprint, key: crypto.randomUUID() };
  }
  const job = await api('/jobs', { data, key: pendingSubmission.key });
  pendingSubmission = null;
  rememberJob(job);
  watchRun(job.job_id);
});

formAction('job-form', async (fields) => {
  const id = encodeURIComponent(fields.get('id').trim());
  const job = await api('/jobs/' + id);
  rememberJob(job);
  watchRun(job.job_id);
});

renderBuilder();
void loadCatalog();
