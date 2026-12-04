import { enter, installMotion, moveIndicator, openDialog } from './motion.mjs';
import { drawInvitation, drawInvitationLink } from './draw-invitation.mjs';

const $ = id => document.getElementById(id);
const invitation = drawInvitation(location.href);
const status = message => { $('status').textContent = message; };
let revision = 0;
let currentViewer;
let currentCampaigns;
let filter = 'all';
const filters = [...document.querySelectorAll('[data-filter]')];
const dialog = $('host');
const reportDialog = $('report-dialog');
let reportedDrawId;

async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = data?.error ?? 'The Lucky Draw server could not answer this request.';
    throw new Error(data?.reference ? message + ' Reference ' + data.reference : message);
  }
  return data;
}

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

async function act(button, task, report = status) {
  button.disabled = true;
  report('');
  try { await task(); } catch (error) { report(error.message); }
  finally { button.disabled = false; }
}

function card(draw, viewer) {
  const node = element('article', '');
  node.className = 'surface draw-card';
  const edge = element('span', '');
  edge.className = 'light-edge';
  edge.setAttribute('aria-hidden', 'true');
  node.append(edge);
  node.append(element('h3', draw.title));
  if (draw.description) node.append(element('p', draw.description));
  if (draw.entry_mode === 'transfer') {
    const verified = Number(draw.verified_entries ?? 0);
    node.append(element('p', `${verified} / ${draw.minimum_entries} verified entries · ${draw.quantity_per_ticket} ${draw.entry_item} per entry`));
    if (Number(draw.pending_entries ?? 0) > 0) node.append(element('p', `${draw.pending_entries} transfers awaiting eligibility`));
    node.append(element('p', draw.closes_at
      ? 'Entries close ' + new Date(draw.closes_at).toLocaleString()
      : 'Waiting for the minimum verified entries.'));
  } else {
    node.append(element('p', `${draw.entry_count} entries · Closes ${new Date(draw.closes_at).toLocaleString()}`));
  }
  if (draw.cancelled_at !== null) {
    const result = element('p', 'Campaign cancelled.');
    result.className = 'result';
    node.append(result);
  } else if (draw.drawn_at !== null && draw.entry_mode === 'transfer' && draw.reveal_at && Number(draw.reveal_at) > Date.now()) {
    const result = element('p', 'Winners sealed · Results reveal ' + new Date(draw.reveal_at).toLocaleString());
    result.className = 'result';
    node.append(result);
  } else if (draw.drawn_at !== null) {
    const result = element('p', draw.winner_id ? `Winner: ${draw.winner_name} [${draw.winner_id}]` : 'Closed with no entries.');
    result.className = 'result';
    node.append(result);
  } else if (draw.entered) {
    node.append(element('p', 'Your entry is confirmed.'));
  } else if (draw.entry_mode !== 'transfer' && viewer && !draw.is_creator && draw.closes_at > Date.now()) {
    const enter = element('button', 'Enter free');
    enter.className = 'primary';
    enter.onclick = () => act(enter, async () => {
      await request('/api/draws/' + draw.id + '/enter', {});
      status('Your entry is confirmed.');
      await refresh();
    });
    node.append(enter);
  }
  if (draw.entry_mode === 'transfer' && viewer && draw.is_creator && draw.drawn_at === null && draw.cancelled_at === null) {
    const sync = element('button', 'Sync received transfers');
    sync.className = 'secondary';
    sync.onclick = () => act(sync, async () => {
      const result = await request('/api/draws/' + draw.id + '/sync', {});
      const summary = result.idle
        ? 'No new received logs to sync.'
        : `Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`;
      status(summary);
      await refresh();
    });
    node.append(sync);
  }
  const link = element('a', 'Shareable draw link');
  link.href = drawInvitationLink(location.href, draw.id);
  node.append(link);
  if (viewer && !draw.is_creator) {
    const report = element('button', 'Report draw');
    report.className = 'secondary';
    report.onclick = () => {
      reportedDrawId = draw.id;
      $('report-title').textContent = draw.title;
      $('report-status').textContent = '';
      $('report-form').reset();
      openDialog(reportDialog, report);
    };
    node.append(report);
  }
  return node;
}

async function refresh() {
  const requested = ++revision;
  const { viewer, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  if (requested !== revision) return;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
  currentViewer = viewer;
  currentCampaigns = campaigns;
  renderDraws();
}

function renderDraws() {
  if (!currentCampaigns) return;
  const now = Date.now();
  const ordered = currentCampaigns.filter(draw => {
    const open = !draw.cancelled_at && draw.drawn_at === null && (draw.entry_mode === 'transfer' ? draw.closes_at === null || draw.closes_at > now : draw.closes_at > now);
    return filter === 'all' || (filter === 'open' ? open : !open);
  }).sort((a, b) => Number(b.id === invitation) - Number(a.id === invitation));
  const cards = ordered.map(draw => card(draw, currentViewer));
  const empty = element('p', filter === 'all' ? 'No draws yet.' : 'No ' + filter + ' draws.');
  empty.className = 'empty';
  $('draws').replaceChildren(...(cards.length ? cards : [empty]));
  enter(cards.slice(0, 10));
}

filters.forEach(button => button.addEventListener('click', () => {
  if (filter === button.dataset.filter) return;
  filter = button.dataset.filter;
  filters.forEach(option => option.setAttribute('aria-pressed', String(option === button)));
  moveIndicator($('indicator'), button);
  renderDraws();
}));
function alignFilter() {
  moveIndicator($('indicator'), filters.find(button => button.dataset.filter === filter));
}
alignFilter();
window.addEventListener('resize', alignFilter, { passive: true });
installMotion();
$('open-create').onclick = event => {
  $('create-status').textContent = '';
  openDialog(dialog, event.currentTarget);
};
$('close-create').onclick = () => dialog.close();
$('close-report').onclick = () => reportDialog.close();
$('report-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = reportedDrawId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + id + '/report', { details: form.elements.details.value.trim() });
    if (reportedDrawId === id && reportDialog.open) reportDialog.close();
    status('Your report is on file for review.');
  }, message => { $('report-status').textContent = message; });
};

function showRegistration(registering) {
  const shown = registering ? $('register') : $('login');
  const hidden = registering ? $('login') : $('register');
  hidden.elements.key.value = '';
  hidden.hidden = true;
  shown.hidden = false;
  $('signin-heading').textContent = registering ? 'Create your Lucky Draw account' : 'Sign in with Torn';
  status('');
  shown.elements[registering ? 'name' : 'key'].focus();
}
$('show-register').onclick = () => showRegistration(true);
$('show-login').onclick = () => showRegistration(false);
$('register').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const { key, name, tornId } = form.elements;
  const body = { key: key.value.trim(), name: name.value.trim(), tornId: tornId.value.trim() };
  key.value = '';
  void act(event.submitter, async () => {
    await request('/api/register', body);
    form.reset();
    showRegistration(false);
    status('Account created.');
    try { await refresh(); } catch (error) {
      status('Account created. ' + error.message);
    }
  });
};

$('login').onsubmit = event => {
  event.preventDefault();
  const field = event.currentTarget.elements.key;
  const key = field.value.trim();
  field.value = '';
  void act(event.submitter, async () => { await request('/api/login', { key }); await refresh(); });
};

$('logout').onclick = event => act(event.currentTarget, async () => {
  await request('/api/logout', {});
  await refresh();
});

const createForm = $('create');
const transferOptions = $('transfer-options');
const updateCreateMode = () => {
  const transfer = createForm.elements.entryMode.value === 'transfer';
  transferOptions.hidden = !transfer;
  for (const control of transferOptions.querySelectorAll('input, select, textarea')) {
    control.disabled = !transfer;
  }
  createForm.elements.closes.disabled = transfer;
  createForm.elements.closes.required = !transfer;
  $('closing-date-field').hidden = transfer;
  const ranged = transfer && createForm.elements.depositMode.value === 'range';
  $('maximum-deposit-field').hidden = !ranged;
  createForm.elements.maximumDeposit.disabled = !ranged;
  createForm.elements.maximumDeposit.required = ranged;
};
createForm.elements.entryMode.addEventListener('change', updateCreateMode);
createForm.elements.depositMode.addEventListener('change', updateCreateMode);
updateCreateMode();

$('create').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const { title, description, closes } = form.elements;
  void act(event.submitter, async () => {
    let body = { title: title.value, description: description.value };
    if (form.elements.entryMode.value === 'transfer') {
      const prizeMode = form.elements.prizeMode.value;
      const rawTiers = form.elements.prizeTiers.value.split(prizeMode === 'pool' ? /[,\s]+/ : ',').map(value => value.trim()).filter(Boolean);
      let prizes;
      if (prizeMode === 'pool') {
        prizes = rawTiers.map(percentage => ({ percentage: Number(percentage) }));
      } else {
        prizes = rawTiers.map(value => {
          const split = value.lastIndexOf(':');
          if (split < 1) throw new Error('Use Item:Quantity for each fixed prize tier.');
          return { item: value.slice(0, split).trim(), quantity: Number(value.slice(split + 1).trim()) };
        });
      }
      body = {
        ...body,
        entryMode: 'transfer',
        audience: form.elements.audience.value,
        entryItem: form.elements.entryItem.value.trim(),
        quantityPerTicket: Number(form.elements.quantityPerTicket.value),
        depositMode: form.elements.depositMode.value,
        maximumDeposit: Number(form.elements.maximumDeposit.value),
        minimumEntries: Number(form.elements.minimumEntries.value),
        daysAfterThreshold: Number(form.elements.daysAfterThreshold.value),
        revealDelayHours: Number(form.elements.revealDelayHours.value),
        prizeMode,
        prizes,
      };
    } else {
      body.closesAt = new Date(closes.value).valueOf();
    }
    const created = await request('/api/draws', body);
    form.reset();
    updateCreateMode();
    dialog.close();
    status(created.entryToken
      ? 'Campaign created. Include this exact token in each Torn transfer message: ' + created.entryToken
      : 'Draw created.');
    await refresh();
  }, message => { $('create-status').textContent = message; });
};
refresh().catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
