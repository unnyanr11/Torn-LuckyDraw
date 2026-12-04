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
const campaignDialog = $('campaign-dialog');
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
  const details = element('button', 'Campaign details');
  details.className = 'secondary';
  details.onclick = () => showCampaignDetails(draw, details);
  node.append(details);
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

function detailSection(root, heading, description = '') {
  const section = element('section', '');
  section.className = 'detail-section';
  section.append(element('h3', heading));
  if (description) section.append(element('p', description));
  root.append(section);
  return section;
}

function detailItem(root, title, description = '') {
  const item = element('div', '');
  item.className = 'detail-item';
  item.append(element('strong', title));
  if (description) item.append(element('p', description));
  root.append(item);
  return item;
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + draw.id);
    const campaign = data.campaign;
    root.replaceChildren();
    const overview = detailSection(root, 'Campaign status');
    detailItem(overview, campaign.title, campaign.description || 'No description');
    detailItem(overview,
      campaign.entry_mode === 'transfer'
        ? `${campaign.entry_item} · ${campaign.quantity_per_ticket} per entry · ${campaign.verified_entries ?? 0} / ${campaign.minimum_entries} verified`
        : `${campaign.entry_count ?? 0} free entries`,
      campaign.closes_at ? 'Closes ' + new Date(Number(campaign.closes_at)).toLocaleString() : 'Waiting for the minimum entry threshold');
    if (campaign.reveal_at) detailItem(overview, 'Winner reveal', new Date(Number(campaign.reveal_at)).toLocaleString());
    if (campaign.cancellation_reason) detailItem(overview, 'Cancellation reason', campaign.cancellation_reason);
    if (data.entryToken) {
      detailItem(overview, 'Transfer message token', data.entryToken + ' — include this exact token in every Torn transfer message');
    }
    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + new Date(Number(data.sync.checked_through) * 1000).toLocaleString()
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
    }
    if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost &&
        campaign.drawn_at === null && campaign.cancelled_at === null &&
        (campaign.closes_at == null || Number(campaign.closes_at) > Date.now())) {
      const enrollment = detailSection(root, 'Participation');
      if (data.enrolled) {
        detailItem(enrollment, 'You are enrolled', 'Send the required entry asset directly in Torn and include the campaign token above in the transfer message.');
      } else {
        const enroll = element('button', 'Enroll in campaign');
        enroll.className = 'primary';
        enroll.onclick = () => act(enroll, async () => {
          await request('/api/draws/' + draw.id + '/enroll', {});
          await showCampaignDetails(draw, trigger);
        });
        enrollment.append(enroll);
      }
    }
    if (data.isHost && campaign.entry_mode === 'transfer' && campaign.drawn_at === null && campaign.cancelled_at === null) {
      const actions = detailSection(root, 'Host actions');
      const sync = element('button', 'Sync received transfers');
      sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/draws/' + draw.id + '/sync', {});
        status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
        await showCampaignDetails(draw, trigger);
        await refresh();
      });
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          await request('/api/draws/' + draw.id + '/cancel', { note });
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(sync, cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (data.receipts?.length) {
      const receipts = detailSection(root, data.isHost ? 'Received transfers' : 'Your transfer receipts');
      for (const receipt of data.receipts) {
        const item = detailItem(receipts,
          `Player ${receipt.sender_player_id} · ${receipt.state}`,
          `${receipt.kind} · ${new Date(Number(receipt.received_at)).toLocaleString()} · ${JSON.stringify(receipt.assets)} · ${receipt.reason ?? ''}`);
        if (data.isHost && ['awaiting_eligibility', 'counted'].includes(receipt.state)) {
          const exclude = element('button', receipt.state === 'counted' ? 'Reject entry and queue refund' : 'Exclude and queue refund');
          exclude.className = 'secondary';
          exclude.onclick = () => {
            const note = window.prompt('Why should this transfer be excluded?');
            if (note === null) return;
            void act(exclude, async () => {
              await request('/api/draws/' + draw.id + '/receipts/' + encodeURIComponent(receipt.log_id) + '/exclude', { note });
              await showCampaignDetails(draw, trigger);
            });
          };
          item.append(exclude);
        }
      }
    }
    if (data.refunds?.length) {
      const refunds = detailSection(root, 'Refund queue');
      for (const refund of data.refunds) {
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${refund.refunded_at ? 'Refund recorded' : 'Refund required'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)} · ${refund.refund_reference ?? ''}`);
        if (data.isHost && refund.refunded_at == null) {
          const mark = element('button', 'Mark refund sent');
          mark.className = 'secondary';
          mark.onclick = () => {
            const reference = window.prompt('Enter the Torn refund transfer reference:');
            if (reference === null) return;
            void act(mark, async () => {
              await request('/api/draws/' + draw.id + '/refunds/' + encodeURIComponent(refund.log_id) + '/mark', { reference });
              await showCampaignDetails(draw, trigger);
            });
          };
          item.append(mark);
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      for (const winner of data.winners) {
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          winner.paid_at ? 'Prize sent · ' + (winner.payment_reference ?? '') : 'Prize not yet marked as sent');
        if (data.isHost && winner.paid_at == null) {
          const mark = element('button', 'Mark prize sent');
          mark.className = 'secondary';
          mark.onclick = () => {
            const reference = window.prompt('Enter the Torn prize transfer reference:');
            if (reference === null) return;
            void act(mark, async () => {
              await request('/api/draws/' + draw.id + '/winners/' + winner.prize_rank + '/paid', { reference });
              await showCampaignDetails(draw, trigger);
            });
          };
          item.append(mark);
        } else if (String(winner.player_id) === String(currentViewer?.id) && winner.paid_at && !winner.received_at) {
          const confirm = element('button', 'Confirm prize received');
          confirm.className = 'primary';
          confirm.onclick = () => act(confirm, async () => {
            await request('/api/draws/' + draw.id + '/winners/' + winner.prize_rank + '/received', {});
            await showCampaignDetails(draw, trigger);
          });
          item.append(confirm);
        } else if (winner.received_at) {
          item.append(element('p', 'Winner confirmed receipt.'));
        }
        if (data.isHost && campaign.reveal_at && Number(campaign.reveal_at) <= Date.now()) {
          const correct = element('button', 'Correct display name');
          correct.className = 'secondary';
          correct.onclick = () => {
            const name = window.prompt('Correct winner display name (player ID remains unchanged):', winner.player_name);
            if (name === null) return;
            const reason = window.prompt('Reason for the display-name correction:');
            if (reason === null) return;
            void act(correct, async () => {
              await request('/api/draws/' + draw.id + '/winners/' + winner.prize_rank + '/name', { name, reason });
              await showCampaignDetails(draw, trigger);
            });
          };
          item.append(correct);
        }
        if (data.isAdmin && campaign.reveal_at && Date.now() >= Number(campaign.reveal_at) - 86400000 && Date.now() < Number(campaign.reveal_at)) {
          const replace = element('button', 'Replace winner (admin)');
          replace.className = 'secondary';
          replace.onclick = () => {
            const replacementPlayerId = window.prompt('Enter the ID of another verified entrant:');
            if (replacementPlayerId === null) return;
            const reason = window.prompt('Internal audit reason for this replacement:');
            if (reason === null) return;
            void act(replace, async () => {
              await request('/api/draws/' + draw.id + '/winners/' + winner.prize_rank + '/override', {
                replacementPlayerId: Number(replacementPlayerId), reason,
              });
              await showCampaignDetails(draw, trigger);
            });
          };
          item.append(replace);
        }
      }
    } else if (campaign.drawn_at && campaign.reveal_at && Number(campaign.reveal_at) > Date.now()) {
      detailSection(root, 'Results sealed', 'Winners were selected and saved. They will be visible after the scheduled reveal time.');
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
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
$('close-campaign').onclick = () => campaignDialog.close();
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
const tierEditor = $('prize-tier-editor');
const tierSummary = $('prize-tier-summary');

function updateTierSummary() {
  const poolMode = createForm.elements.prizeMode.value === 'pool';
  const rows = [...tierEditor.querySelectorAll('.prize-tier-row')];
  if (poolMode) {
    const total = rows.reduce((sum, row) => sum + (Number(row.querySelector('[data-tier-value]').value) || 0), 0);
    tierSummary.textContent = `Total allocation: ${total.toFixed(2)}% of the collected pool · ${Math.max(0, 100 - total).toFixed(2)}% unallocated`;
    tierSummary.dataset.over = String(total > 100);
  } else {
    tierSummary.textContent = `${rows.length} fixed prize tier${rows.length === 1 ? '' : 's'} · each tier is awarded to a different verified player`;
    delete tierSummary.dataset.over;
  }
}

function addPrizeTier(value = {}) {
  if (tierEditor.children.length >= 50) {
    $('create-status').textContent = 'You can configure up to 50 prize tiers.';
    return;
  }
  const poolMode = createForm.elements.prizeMode.value === 'pool';
  const row = element('div', '');
  row.className = 'prize-tier-row';
  row.append(element('span', '#' + (tierEditor.children.length + 1)));
  if (poolMode) {
    const input = document.createElement('input');
    input.type = 'number'; input.min = '0.01'; input.max = '100'; input.step = '0.01';
    input.value = value.percentage ?? '10';
    input.placeholder = 'Percentage'; input.setAttribute('aria-label', 'Prize percentage');
    input.dataset.tierValue = 'true';
    row.append(input, element('span', '% of pool'));
  } else {
    const item = document.createElement('input');
    item.type = 'text'; item.maxLength = 100; item.required = true;
    item.placeholder = 'Prize item (e.g. Xanax)'; item.value = value.item ?? '';
    item.setAttribute('aria-label', 'Prize item'); item.dataset.tierItem = 'true';
    const quantity = document.createElement('input');
    quantity.type = 'number'; quantity.min = '1'; quantity.max = '1000000000000'; quantity.step = '1';
    quantity.value = value.quantity ?? '1'; quantity.required = true;
    quantity.placeholder = 'Quantity'; quantity.setAttribute('aria-label', 'Prize quantity');
    quantity.dataset.tierValue = 'true';
    row.append(item, quantity);
  }
  const remove = element('button', 'Remove');
  remove.type = 'button'; remove.className = 'secondary';
  remove.onclick = () => { row.remove(); renumberPrizeTiers(); };
  row.append(remove);
  tierEditor.append(row);
  updateTierSummary();
}

function renumberPrizeTiers() {
  [...tierEditor.children].forEach((row, index) => { row.firstElementChild.textContent = '#' + (index + 1); });
  updateTierSummary();
}

function renderPrizeTiers() {
  tierEditor.replaceChildren();
  const poolMode = createForm.elements.prizeMode.value === 'pool';
  addPrizeTier(poolMode ? { percentage: 50 } : { item: '', quantity: 1 });
  addPrizeTier(poolMode ? { percentage: 25 } : { item: '', quantity: 1 });
  updateTierSummary();
}

$('add-prize-tier').addEventListener('click', () => addPrizeTier());
tierEditor.addEventListener('input', updateTierSummary);
createForm.elements.prizeMode.addEventListener('change', renderPrizeTiers);
renderPrizeTiers();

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
      const rows = [...tierEditor.querySelectorAll('.prize-tier-row')];
      if (!rows.length) throw new Error('Add at least one prize tier.');
      const prizes = rows.map((row, index) => {
        if (prizeMode === 'pool') {
          const percentage = Number(row.querySelector('[data-tier-value]').value);
          if (!Number.isFinite(percentage) || percentage <= 0 || percentage > 100) {
            throw new Error(`Enter a valid percentage for prize tier #${index + 1}.`);
          }
          return { percentage };
        }
        const item = row.querySelector('[data-tier-item]').value.trim();
        const quantity = Number(row.querySelector('[data-tier-value]').value);
        if (!item || !Number.isSafeInteger(quantity) || quantity < 1) {
          throw new Error(`Enter an item and whole positive quantity for prize tier #${index + 1}.`);
        }
        return { item, quantity };
      });
      if (prizeMode === 'pool') {
        const total = prizes.reduce((sum, prize) => sum + prize.percentage, 0);
        if (total > 100.000001) throw new Error('Prize percentages cannot exceed 100% in total.');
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
    renderPrizeTiers();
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
