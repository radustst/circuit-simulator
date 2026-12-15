import './style.css';
import { Editor, Store, type Selection, type Tool } from './ui/editor';
import { Scope, CHANNEL_COLORS } from './ui/scope';
import { EXAMPLES } from './ui/examples';
import { connectivity, toNetlist, type AnalysisSettings, type Part, type PartType, type Schematic } from './ui/schematic';
import { drawSymbol } from './ui/symbols';
import { formatValue, parseNetlist, parseValue, NetlistError } from './engine/netlist';
import { simulate, Simulator, ConvergenceError, type SimulationResult } from './engine/simulator';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const STORAGE_KEY = 'nodal:sheet';

// ------------------------------------------------------------------ state

function loadInitial(): { doc: Schematic; exampleId: string | null } {
  const hash = location.hash.match(/^#c=(.+)$/);
  if (hash) {
    try {
      const json = decodeURIComponent(escape(atob(hash[1].replace(/-/g, '+').replace(/_/g, '/'))));
      return { doc: JSON.parse(json), exampleId: null };
    } catch {
      /* fall through to the saved sheet */
    }
  }
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const { doc, exampleId } = JSON.parse(saved);
      if (doc?.parts && doc?.wires && doc?.analysis) return { doc, exampleId };
    }
  } catch {
    /* storage may be unavailable */
  }
  return { doc: EXAMPLES[0].build(), exampleId: EXAMPLES[0].id };
}

const initial = loadInitial();
let exampleId = initial.exampleId;
const store = new Store(initial.doc);
const editor = new Editor($<HTMLCanvasElement>('editor'), store);
const scope = new Scope($<HTMLCanvasElement>('scope'));
/** Nets the user switched on or off on the scope; others follow the default (labelled nets on). */
const channelChoice = new Map<string, boolean>();
let lastResult: SimulationResult | null = null;

// ------------------------------------------------------------------ tools

const TOOLS: { tool: Tool; label: string; key: string }[] = [
  { tool: 'select', label: 'Select and move', key: 'S' },
  { tool: 'wire', label: 'Wire', key: 'W' },
  { tool: 'R', label: 'Resistor', key: 'R' },
  { tool: 'C', label: 'Capacitor', key: 'C' },
  { tool: 'L', label: 'Inductor', key: 'L' },
  { tool: 'V', label: 'Voltage source', key: 'V' },
  { tool: 'I', label: 'Current source', key: 'I' },
  { tool: 'D', label: 'Diode', key: 'D' },
  { tool: 'NPN', label: 'NPN transistor', key: 'Q' },
  { tool: 'PNP', label: 'PNP transistor', key: 'P' },
  { tool: 'OPAMP', label: 'Op-amp', key: 'O' },
  { tool: 'GND', label: 'Ground', key: 'G' },
  { tool: 'LABEL', label: 'Net label (names a wire and shows it on the scope)', key: 'N' },
];

function toolIcon(tool: Tool): string {
  const c = document.createElement('canvas');
  const s = 2;
  c.width = 36 * s;
  c.height = 28 * s;
  const ctx = c.getContext('2d')!;
  ctx.scale(s, s);
  ctx.strokeStyle = '#1b2b3a';
  ctx.fillStyle = '#1b2b3a';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  if (tool === 'select') {
    ctx.beginPath();
    ctx.moveTo(13, 5);
    ctx.lineTo(13, 22);
    ctx.lineTo(17, 18);
    ctx.lineTo(20, 24);
    ctx.lineTo(22.5, 23);
    ctx.lineTo(19.5, 17);
    ctx.lineTo(25, 17);
    ctx.closePath();
    ctx.lineWidth = 1.6;
    ctx.stroke();
  } else if (tool === 'wire') {
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(6, 21);
    ctx.lineTo(18, 21);
    ctx.lineTo(18, 7);
    ctx.lineTo(30, 7);
    ctx.stroke();
    [
      [6, 21],
      [30, 7],
    ].forEach(([x, y]) => {
      ctx.beginPath();
      ctx.arc(x, y, 2.5, 0, Math.PI * 2);
      ctx.fill();
    });
  } else if (tool === 'LABEL') {
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.roundRect(7, 6, 22, 11, 2);
    ctx.stroke();
    ctx.font = '700 8px Barlow, sans-serif';
    ctx.fillText('out', 11, 14.5);
    ctx.beginPath();
    ctx.moveTo(10, 17);
    ctx.lineTo(10, 23);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(10, 23, 2, 0, Math.PI * 2);
    ctx.fill();
  } else {
    const type = tool as PartType;
    const scale = type === 'OPAMP' ? 4.3 : type === 'GND' ? 9 : ['V', 'I', 'NPN', 'PNP'].includes(type) ? 5.6 : 7.5;
    ctx.translate(18, type === 'GND' ? 7 : 14);
    ctx.scale(scale, scale);
    ctx.lineWidth = 1.6 / scale;
    drawSymbol(ctx, { type, props: type === 'V' ? { wave: 'sin' } : {} });
  }
  return c.toDataURL();
}

const toolsEl = $('tools');
TOOLS.forEach(({ tool, label, key }, i) => {
  if (i === 2) toolsEl.append(Object.assign(document.createElement('div'), { className: 'tool-gap' }));
  const b = document.createElement('button');
  b.className = 'tool';
  b.dataset.tool = tool;
  b.title = `${label} (${key})`;
  b.setAttribute('aria-label', label);
  b.innerHTML = `<img alt="" src="${toolIcon(tool)}"><span class="key">${key}</span>`;
  b.addEventListener('click', () => editor.setTool(tool));
  toolsEl.append(b);
});

editor.onToolChange = (tool) => {
  toolsEl.querySelectorAll<HTMLButtonElement>('.tool').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.tool === tool)));
  const hints: Partial<Record<string, string>> = {
    select: 'Drag a part to move it. Drag empty space to pan, scroll to zoom. Hover a wire to see its voltage.',
    wire: 'Click to start a wire, click again to bend it. It ends when it reaches a pin or another wire. Esc stops.',
    LABEL: 'Click on a wire to name that net. Named nets appear on the scope.',
  };
  $('hint').textContent = hints[tool] ?? 'Click to place. Press Space to rotate before placing. Esc cancels.';
};
editor.onToolChange('select');

// -------------------------------------------------------------- examples

const exSelect = $<HTMLSelectElement>('examples');
exSelect.innerHTML =
  `<option value="">Your circuit</option>` + EXAMPLES.map((e) => `<option value="${e.id}">Example: ${e.title}</option>`).join('');
exSelect.value = exampleId ?? '';
exSelect.addEventListener('change', () => {
  const ex = EXAMPLES.find((e) => e.id === exSelect.value);
  if (!ex) return;
  exampleId = ex.id;
  channelChoice.clear();
  store.replace(ex.build());
  editor.select(null);
  requestAnimationFrame(() => editor.fit());
});

// ------------------------------------------------------------- inspector

const PART_TITLES: Record<PartType, string> = {
  R: 'Resistor',
  C: 'Capacitor',
  L: 'Inductor',
  V: 'Voltage source',
  I: 'Current source',
  D: 'Diode',
  NPN: 'NPN transistor',
  PNP: 'PNP transistor',
  OPAMP: 'Op-amp',
  GND: 'Ground',
  LABEL: 'Net label',
};

interface FieldDef {
  key: string;
  label: string;
  unit?: string;
  kind?: 'number' | 'text' | 'select';
  options?: [string, string][];
  positive?: boolean;
}

function fieldsFor(part: Part): FieldDef[] {
  const name: FieldDef = { key: '__name', label: part.type === 'LABEL' ? 'Net name' : 'Name', kind: 'text' };
  switch (part.type) {
    case 'R':
      return [name, { key: 'value', label: 'Resistance', unit: 'Ω', positive: true }];
    case 'C':
      return [name, { key: 'value', label: 'Capacitance', unit: 'F', positive: true }];
    case 'L':
      return [name, { key: 'value', label: 'Inductance', unit: 'H', positive: true }];
    case 'V':
    case 'I': {
      const u = part.type === 'V' ? 'V' : 'A';
      const wave: FieldDef = { key: 'wave', label: 'Waveform', kind: 'select', options: [['dc', 'Constant (DC)'], ['sin', 'Sine'], ['pulse', 'Pulse / square']] };
      const ac: FieldDef = { key: 'ac', label: 'AC amplitude', unit: u };
      const w = part.props.wave;
      if (w === 'sin')
        return [name, wave, { key: 'ampl', label: 'Amplitude', unit: u }, { key: 'freq', label: 'Frequency', unit: 'Hz', positive: true }, { key: 'offset', label: 'Offset', unit: u }, ac];
      if (w === 'pulse')
        return [
          name,
          wave,
          { key: 'v1', label: 'Low', unit: u },
          { key: 'v2', label: 'High', unit: u },
          { key: 'period', label: 'Period', unit: 's', positive: true },
          { key: 'width', label: 'High time', unit: 's', positive: true },
          { key: 'delay', label: 'Delay', unit: 's' },
          { key: 'rise', label: 'Rise time', unit: 's' },
          { key: 'fall', label: 'Fall time', unit: 's' },
          ac,
        ];
      return [name, wave, { key: 'dc', label: 'Value', unit: u }, ac];
    }
    case 'D':
      return [name, { key: 'is', label: 'Saturation current', unit: 'A', positive: true }, { key: 'n', label: 'Ideality (N)', positive: true }];
    case 'NPN':
    case 'PNP':
      return [name, { key: 'bf', label: 'Current gain β', positive: true }, { key: 'is', label: 'Saturation current', unit: 'A', positive: true }];
    case 'OPAMP':
      return [name, { key: 'gain', label: 'Open-loop gain', positive: true }];
    case 'GND':
      return [];
    case 'LABEL':
      return [name];
  }
}

function renderInspector(sel: Selection) {
  const el = $('inspector');
  const doc = store.doc;
  if (sel?.kind === 'part') {
    const part = doc.parts.find((p) => p.id === sel.id);
    if (!part) return renderInspector(null);
    const fields = fieldsFor(part);
    const nets = connectivity(doc).partNets.get(part.id) ?? [];
    const pinNames: Partial<Record<PartType, string[]>> = {
      NPN: ['collector', 'base', 'emitter'],
      PNP: ['collector', 'base', 'emitter'],
      OPAMP: ['− input', '+ input', 'output'],
      D: ['anode', 'cathode'],
      V: ['+', '−'],
    };
    const netInfo =
      part.type === 'GND' || part.type === 'LABEL'
        ? ''
        : `<p>Connected to ${nets
            .map((n, i) => `${pinNames[part.type]?.[i] ?? `pin ${i + 1}`}: <strong>${n === '0' ? 'ground' : n}</strong>`)
            .join(', ')}.</p>`;
    el.innerHTML = `<h2>${part.type === 'GND' ? 'Ground' : part.name}<small>${PART_TITLES[part.type]}</small></h2>${netInfo}<div class="fields"></div>
      <div class="inline-actions"><button class="ghost" data-act="rotate">Rotate (Space)</button><button class="ghost" data-act="delete">Delete (Del)</button></div>`;
    const box = el.querySelector('.fields')!;
    for (const f of fields) {
      const row = document.createElement('label');
      row.className = 'field';
      const current = f.key === '__name' ? part.name : part.props[f.key] ?? '';
      if (f.kind === 'select') {
        row.innerHTML = `<span>${f.label}</span><select data-key="${f.key}">${f.options!.map(([v, t]) => `<option value="${v}" ${v === current ? 'selected' : ''}>${t}</option>`).join('')}</select>`;
      } else {
        row.innerHTML = `<span>${f.label}${f.unit ? ` (${f.unit})` : ''}</span><input data-key="${f.key}" value="${current.replace(/"/g, '&quot;')}" autocomplete="off" spellcheck="false">`;
      }
      box.append(row);
    }
    box.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]').forEach((input) => {
      const key = input.dataset.key!;
      const def = fields.find((f) => f.key === key)!;
      const apply = () => {
        const value = input.value.trim();
        const row = input.closest('.field')!;
        row.querySelector('.field-error')?.remove();
        if (key !== '__name' && def.kind !== 'select') {
          const n = parseValue(value);
          const bad = !isFinite(n) || (def.positive && n <= 0);
          input.setAttribute('aria-invalid', String(bad));
          if (bad) {
            const msg = document.createElement('span');
            msg.className = 'field-error';
            msg.textContent = def.positive ? 'Enter a positive number, such as 4.7k or 100n.' : 'Enter a number, such as 5, 2.5m or -1.';
            row.append(msg);
            return;
          }
        }
        if (key === '__name') {
          if (!value) return;
          if (doc.parts.some((p) => p.id !== part.id && p.type !== 'LABEL' && part.type !== 'LABEL' && p.name.toLowerCase() === value.toLowerCase())) {
            input.setAttribute('aria-invalid', 'true');
            const msg = document.createElement('span');
            msg.className = 'field-error';
            msg.textContent = `${value} is already used by another part.`;
            row.append(msg);
            return;
          }
          input.setAttribute('aria-invalid', 'false');
        }
        store.mutate((d) => {
          const p = d.parts.find((q) => q.id === part.id)!;
          if (key === '__name') p.name = value.replace(/\s+/g, '_');
          else p.props[key] = value;
        });
        if (def.kind === 'select') renderInspector(sel);
      };
      input.addEventListener(def.kind === 'select' ? 'change' : 'change', apply);
      input.addEventListener('keydown', (e) => {
        if ((e as KeyboardEvent).key === 'Enter') {
          apply();
          (input as HTMLInputElement).blur();
        }
      });
    });
    el.querySelector('[data-act="rotate"]')!.addEventListener('click', () => editor.rotateSelection());
    el.querySelector('[data-act="delete"]')!.addEventListener('click', () => editor.deleteSelection());
    return;
  }
  if (sel?.kind === 'wire') {
    const net = connectivity(doc).wireNets.get(sel.id);
    el.innerHTML = `<h2>Wire<small>${net === '0' ? 'ground' : `net ${net}`}</small></h2>
      <p>To name this net and show it on the scope, place a net label on the wire (key N).</p>
      <div class="inline-actions"><button class="ghost" data-act="delete">Delete (Del)</button></div>`;
    el.querySelector('[data-act="delete"]')!.addEventListener('click', () => editor.deleteSelection());
    return;
  }
  const ex = EXAMPLES.find((e) => e.id === exampleId);
  el.innerHTML = `<h2>${ex ? ex.title : 'Your circuit'}</h2>
    ${ex ? `<p>${ex.blurb}</p>` : '<p>Click a part to change its values.</p>'}
    <ul class="keys">
      <li><kbd>R</kbd> <kbd>C</kbd> <kbd>L</kbd> <kbd>V</kbd> <kbd>D</kbd> place a part</li>
      <li><kbd>W</kbd> draw a wire, <kbd>N</kbd> name a net</li>
      <li><kbd>Space</kbd> rotate, <kbd>Del</kbd> delete</li>
      <li><kbd>Ctrl</kbd>+<kbd>Z</kbd> undo, <kbd>F</kbd> fit to screen</li>
    </ul>`;
}

editor.onSelect = renderInspector;
editor.onEditRequest = (id) => {
  editor.select({ kind: 'part', id });
  const input = $('inspector').querySelector<HTMLInputElement>('input[data-key]');
  const part = store.doc.parts.find((p) => p.id === id);
  const target = part && ['R', 'C', 'L'].includes(part.type) ? $('inspector').querySelector<HTMLInputElement>('input[data-key="value"]') : input;
  target?.focus();
  target?.select();
};

// -------------------------------------------------------------- analysis

const DEFAULTS: Record<AnalysisSettings['type'], AnalysisSettings> = {
  tran: { type: 'tran', tstop: '10m', tstep: '10u' },
  ac: { type: 'ac', fstart: '1', fstop: '1meg', points: '20' },
  op: { type: 'op' },
};

function renderAnalysis() {
  const a = store.doc.analysis;
  document.querySelectorAll<HTMLButtonElement>('#analysis-type button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.type === a.type)));
  const box = $('analysis-fields');
  const f = (key: string, label: string, unit: string, value: string) =>
    `<label class="field"><span>${label} (${unit})</span><input data-akey="${key}" value="${value}" autocomplete="off" spellcheck="false"></label>`;
  if (a.type === 'tran') box.innerHTML = f('tstop', 'Run for', 's', a.tstop) + `<p>Sources follow their waveform. Results show each named net over time.</p>`;
  else if (a.type === 'ac') box.innerHTML = f('fstart', 'From', 'Hz', a.fstart) + f('fstop', 'To', 'Hz', a.fstop) + f('points', 'Per decade', 'points', a.points) + `<p>Sources with an AC amplitude drive a small-signal sweep. Results show gain and phase.</p>`;
  else box.innerHTML = `<p>Solves the steady DC state: every capacitor open, every inductor shorted. Results list each node voltage and branch current.</p>`;
  box.querySelectorAll<HTMLInputElement>('[data-akey]').forEach((input) =>
    input.addEventListener('change', () => {
      const n = parseValue(input.value);
      const bad = !isFinite(n) || n <= 0;
      input.setAttribute('aria-invalid', String(bad));
      if (bad) return;
      store.mutate((d) => {
        const an = d.analysis as Record<string, string>;
        an[input.dataset.akey!] = input.value.trim();
        if (d.analysis.type === 'tran') d.analysis.tstep = formatSpice(parseValue(d.analysis.tstop) / 1000);
      });
    }),
  );
}

function formatSpice(v: number): string {
  return formatValue(v, '', 4).replace('µ', 'u').replace('M', 'meg');
}

document.querySelectorAll<HTMLButtonElement>('#analysis-type button').forEach((b) =>
  b.addEventListener('click', () => {
    const type = b.dataset.type as AnalysisSettings['type'];
    if (store.doc.analysis.type === type) return;
    store.mutate((d) => (d.analysis = { ...DEFAULTS[type] }));
  }),
);

// ---------------------------------------------------------------- running

const statusEl = $('status');
function setStatus(text: string, error = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('error', error);
}

function selectedNets(nets: string[], labelled: Set<string>): string[] {
  return nets.filter((n) => channelChoice.get(n) ?? labelled.has(n));
}

function renderChannels(nets: string[], labelled: Set<string>) {
  const box = $('channels');
  box.innerHTML = '';
  const on = selectedNets(nets, labelled);
  editor.netColors.clear();
  on.forEach((n, i) => editor.netColors.set(n.toLowerCase(), CHANNEL_COLORS[i % CHANNEL_COLORS.length]));
  for (const n of nets) {
    const idx = on.indexOf(n);
    const b = document.createElement('button');
    b.className = 'chip';
    b.textContent = n;
    b.title = idx >= 0 ? `Hide ${n}` : `Show ${n}`;
    b.setAttribute('aria-pressed', String(idx >= 0));
    if (idx >= 0) b.style.setProperty('--chip', CHANNEL_COLORS[idx % CHANNEL_COLORS.length]);
    b.addEventListener('click', () => {
      channelChoice.set(n, idx < 0);
      showResult();
    });
    box.append(b);
  }
  editor.render();
}

function run(netlistText?: string) {
  const doc = store.doc;
  const text = netlistText ?? toNetlist(doc, exampleId ? EXAMPLES.find((e) => e.id === exampleId)?.title : 'Schematic');
  $<HTMLTextAreaElement>('netlist-text').value = netlistText ?? text;
  if (!netlistText && !doc.parts.some((p) => p.type !== 'GND' && p.type !== 'LABEL')) {
    lastResult = null;
    editor.dcVoltages = null;
    $('channels').innerHTML = '';
    $('op-table').hidden = true;
    scope.showMessage('Nothing to simulate yet.\nPlace a source and a few parts, then connect them with wires.');
    setStatus('');
    return;
  }
  try {
    const netlist = parseNetlist(text);
    if (!netlist.elements.some((e) => e.kind === 'V' || e.kind === 'I')) throw new NetlistError('The circuit has no source. Add a voltage or current source (V or I).');
    lastResult = simulate(netlist);
    try {
      const v = lastResult.op?.voltages ?? new Simulator(netlist).operatingPoint().result.voltages;
      editor.dcVoltages = { ...v, '0': 0 };
    } catch {
      editor.dcVoltages = null;
    }
    showResult(netlist.analyses[0]?.type);
  } catch (e) {
    lastResult = null;
    editor.dcVoltages = null;
    $('op-table').hidden = true;
    const msg =
      e instanceof NetlistError || e instanceof ConvergenceError
        ? e.message
        : `Simulation failed: ${(e as Error).message}`;
    const hint = /ground/.test(msg) ? 'Place a ground symbol (G) and wire it to the circuit.' : '';
    scope.showMessage(`${msg}${hint ? `\n${hint}` : ''}`);
    setStatus('Not simulated', true);
    editor.render();
  }
}

let shownType: string | undefined;
function showResult(type?: string) {
  if (type) shownType = type;
  const r = lastResult;
  if (!r) return;
  const labelled = new Set(store.doc.parts.filter((p) => p.type === 'LABEL').map((p) => p.name.trim()));
  const table = $('op-table');
  table.hidden = true;
  if (shownType === 'tran' && r.tran) {
    const nets = Object.keys(r.tran.signals).filter((s) => s.startsWith('V(')).map((s) => s.slice(2, -1));
    renderChannels(nets, labelled);
    const on = selectedNets(nets, labelled);
    scope.showTran(
      r.tran.time,
      on.map((n, i) => ({ label: n, color: CHANNEL_COLORS[i % CHANNEL_COLORS.length], y: r.tran!.signals[`V(${n})`] })),
    );
    if (!on.length) scope.showMessage('Pick a net above to show it, or name a wire with a net label (N).');
    setStatus(`${r.tran.time.length.toLocaleString('en')} time points in ${r.elapsedMs.toFixed(0)} ms`);
  } else if (shownType === 'ac' && r.ac) {
    const nets = Object.keys(r.ac.signals).filter((s) => s.startsWith('V(')).map((s) => s.slice(2, -1));
    renderChannels(nets, labelled);
    const on = selectedNets(nets, labelled);
    scope.showAc(
      r.ac.freq,
      on.map((n, i) => ({ label: n, color: CHANNEL_COLORS[i % CHANNEL_COLORS.length], ...r.ac!.signals[`V(${n})`] })),
    );
    if (!on.length) scope.showMessage('Pick a net above to show it, or name a wire with a net label (N).');
    const hasAc = store.doc.parts.some((p) => (p.type === 'V' || p.type === 'I') && parseValue(p.props.ac ?? '0') !== 0);
    setStatus(hasAc ? `${r.ac.freq.length} frequencies in ${r.elapsedMs.toFixed(0)} ms` : 'No source has an AC amplitude, so every gain is zero. Set one on a source.', !hasAc);
  } else if (r.op) {
    $('channels').innerHTML = '';
    editor.netColors.clear();
    editor.render();
    scope.showMessage('');
    const v = Object.entries(r.op.voltages).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
    const i = Object.entries(r.op.currents);
    table.innerHTML = `<div class="op-grid"><table><caption>Node voltages</caption>${v
      .map(([n, x]) => `<tr><td>${n}</td><td>${formatValue(x, 'V', 4)}</td></tr>`)
      .join('')}</table><table><caption>Currents</caption>${i
      // Currents below a nanoamp are leakage through the solver's tiny gmin conductances.
      .map(([n, x]) => `<tr><td>${n}</td><td>${formatValue(Math.abs(x) < 1e-9 ? 0 : x, 'A', 4)}</td></tr>`)
      .join('')}</table></div>`;
    table.hidden = false;
    const how = { newton: 'Newton-Raphson', 'gmin-stepping': 'gmin stepping', 'source-stepping': 'source stepping' }[r.op.strategy];
    setStatus(`Converged in ${r.op.iterations} iterations (${how}), ${r.elapsedMs.toFixed(1)} ms`);
  }
}

let timer = 0;
function scheduleRun() {
  if (!$<HTMLInputElement>('autorun').checked) return;
  clearTimeout(timer);
  timer = window.setTimeout(() => run(), 180);
}

$('run').addEventListener('click', () => run());

// ------------------------------------------------------------ store sync

function save() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ doc: store.doc, exampleId }));
  } catch {
    /* storage may be full or unavailable */
  }
}

store.onChange(() => {
  $<HTMLButtonElement>('undo').disabled = !store.canUndo;
  $<HTMLButtonElement>('redo').disabled = !store.canRedo;
  renderAnalysis();
  renderInspector(editor.selection);
  save();
  scheduleRun();
});

$('undo').addEventListener('click', () => store.undo());
$('redo').addEventListener('click', () => store.redo());
$('fit').addEventListener('click', () => editor.fit());
$('clear').addEventListener('click', () => {
  exampleId = null;
  exSelect.value = '';
  channelChoice.clear();
  store.replace({ parts: [], wires: [], analysis: { ...DEFAULTS.tran } });
  editor.fit();
});

function toast(text: string) {
  const t = Object.assign(document.createElement('div'), { className: 'toast', textContent: text });
  t.setAttribute('role', 'status');
  document.body.append(t);
  setTimeout(() => t.remove(), 2200);
}

$('share').addEventListener('click', async () => {
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(store.doc)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const url = `${location.origin}${location.pathname}#c=${b64}`;
  history.replaceState(null, '', url);
  try {
    await navigator.clipboard.writeText(url);
    toast('Link copied. Anyone who opens it gets this circuit.');
  } catch {
    toast('The link is in the address bar. Copy it from there.');
  }
});

// --------------------------------------------------------------- netlist

const dialog = $<HTMLDialogElement>('netlist-dialog');
$('netlist-btn').addEventListener('click', () => {
  $<HTMLTextAreaElement>('netlist-text').value = toNetlist(store.doc, exampleId ? EXAMPLES.find((e) => e.id === exampleId)?.title : 'Schematic');
  dialog.showModal();
});
$('netlist-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($<HTMLTextAreaElement>('netlist-text').value);
    toast('Netlist copied');
  } catch {
    toast('Select the text and copy it with Ctrl+C.');
  }
});
$('netlist-run').addEventListener('click', () => {
  dialog.close();
  $<HTMLInputElement>('autorun').checked = false;
  run($<HTMLTextAreaElement>('netlist-text').value);
  toast('Ran the edited netlist. Automatic reruns are off until you turn them back on.');
});

// -------------------------------------------------------------- keyboard

window.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || dialog.open) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 'z') {
    e.preventDefault();
    if (e.shiftKey) store.redo();
    else store.undo();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && k === 'y') {
    e.preventDefault();
    store.redo();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const map: Record<string, Tool> = { s: 'select', w: 'wire', r: 'R', c: 'C', l: 'L', v: 'V', i: 'I', d: 'D', q: 'NPN', p: 'PNP', o: 'OPAMP', g: 'GND', n: 'LABEL' };
  if (map[k]) {
    editor.setTool(map[k]);
  } else if (k === ' ') {
    e.preventDefault();
    editor.rotateSelection();
  } else if (k === 'delete' || k === 'backspace') {
    editor.deleteSelection();
  } else if (k === 'escape') {
    editor.cancel();
  } else if (k === 'f') {
    editor.fit();
  } else if (k === 'enter') {
    run();
  }
});

// ------------------------------------------------------------------ start

renderAnalysis();
renderInspector(null);
$<HTMLButtonElement>('undo').disabled = true;
$<HTMLButtonElement>('redo').disabled = true;
requestAnimationFrame(() => {
  editor.fit();
  run();
});
document.fonts?.ready.then(() => {
  editor.render();
  showResult();
});
