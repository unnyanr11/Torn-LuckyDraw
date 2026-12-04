import { enter, installMotion, moveIndicator, openDialog } from './motion.mjs';
import { drawInvitation, drawInvitationLink } from './draw-invitation.mjs';

const $ = id => document.getElementById(id);
const invitation = drawInvitation(location.href);
const status = message => { $('status').textContent = message; };
let revision = 0;
let currentViewer;
let currentCampaigns;
const viewStateKey = 'lucky-draw-view:' + location.pathname + location.search;
let savedViewState = {};
try { savedViewState = JSON.parse(sessionStorage.getItem(viewStateKey) || '{}'); } catch {}
let filter = ['all', 'open', 'closed'].includes(savedViewState.filter) ? savedViewState.filter : 'all';
let restoreScrollAfterFirstRender = Number.isFinite(savedViewState.scrollY);
const filters = [...document.querySelectorAll('[data-filter]')];

function saveViewState() {
  try {
    sessionStorage.setItem(viewStateKey, JSON.stringify({ filter, scrollY: window.scrollY }));
  } catch {}
}
window.addEventListener('pagehide', saveViewState);
window.addEventListener('scroll', saveViewState, { passive: true });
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

function campaignAudienceLabel(draw) {
  if (draw.audience === 'new_players') return 'New players only';
  if (draw.audience === 'faction') return draw.faction_id ? `Faction members · Faction #${draw.faction_id}` : 'Faction members';
  return 'All Torn players';
}

function prizeSummary(draw) {
  const prizes = Array.isArray(draw.prizes) ? draw.prizes : [];
  if (!prizes.length) return 'Prize details not provided';
  if (draw.prize_mode === 'pool') {
    const allocated = prizes.reduce((sum, prize) => sum + Number(prize.percentage || 0), 0);
    const tiers = prizes.map((prize, index) => `Tier ${index + 1}: ${prize.percentage}% of the total entry pool`);
    if (allocated < 100) tiers.push(`${Number((100 - allocated).toFixed(2))}% not allocated to a prize tier`);
    return tiers.join(' · ');
  }
  return prizes.map((prize, index) => `Tier ${index + 1}: ${prize.quantity} × ${prize.item}`).join(' · ');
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
  const isHost = Boolean(viewer && draw.is_creator);
  if (!isHost) node.append(element('p', campaignAudienceLabel(draw)));
  if (draw.entry_mode === 'transfer' && !isHost) {
    const verified = Number(draw.verified_entries ?? 0);
    const info = element('div', '');
    info.className = 'campaign-card-info';
    const progress = element('div', '');
    progress.className = 'campaign-progress';
    progress.append(
      element('strong', `${verified} / ${draw.minimum_entries}`),
      element('span', 'verified entries'),
    );
    const asset = element('span', `${draw.quantity_per_ticket} ${draw.entry_item} per entry`);
    asset.className = 'campaign-chip campaign-chip-entry';
    info.append(progress, asset);
    if (Number(draw.pending_entries ?? 0) > 0) {
      const pending = element('span', `${draw.pending_entries} transfers awaiting eligibility`);
      pending.className = 'campaign-chip campaign-chip-pending';
      info.append(pending);
    }
    const timing = element('p', draw.closes_at
      ? 'Entries close ' + new Date(draw.closes_at).toLocaleString()
      : 'Waiting for the minimum verified entries.');
    timing.className = 'campaign-timing';
    info.append(timing);
    const deposit = element('div', '');
    deposit.className = 'campaign-deposit';
    deposit.append(element('span', 'ENTRY'), element('strong', draw.deposit_mode === 'range'
      ? `${draw.quantity_per_ticket}–${draw.maximum_deposit} ${draw.entry_item}`
      : `${draw.quantity_per_ticket} ${draw.entry_item}`));
    const rewards = element('div', '');
    rewards.className = 'campaign-rewards';
    rewards.append(element('span', 'REWARD BREAKDOWN'), element('p', prizeSummary(draw)));
    info.append(deposit, rewards);
    node.append(info);
  } else if (draw.entry_mode !== 'transfer') {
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
  const details = element('button', 'Campaign details');
  details.className = 'primary';
  details.onclick = () => showCampaignDetails(draw, details);
  node.append(details);
  if (draw.entry_mode === 'transfer' && draw.entry_token && !isHost) {
    const token = element('section', '');
    token.className = 'campaign-entry-code';
    token.append(element('span', 'TORN TRANSFER MESSAGE CODE'));
    token.append(element('strong', draw.entry_token));
    token.append(element('p', 'Paste this exact code into the message when sending your entry item.'));
    const copyToken = element('button', 'Copy code');
    copyToken.className = 'secondary campaign-copy-code';
    copyToken.type = 'button';
    copyToken.onclick = async () => {
      try {
        await navigator.clipboard.writeText(draw.entry_token);
        copyToken.textContent = 'Copied!';
        setTimeout(() => { copyToken.textContent = 'Copy code'; }, 1800);
      } catch {
        status('Select and copy the transfer code: ' + draw.entry_token);
      }
    };
    token.append(copyToken);
    node.append(token);
  }
  const shareUrl = drawInvitationLink(location.href, draw.id);
  const share = element('div', '');
  share.className = 'share-link';
  const link = element('a', shareUrl);
  link.href = shareUrl;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  const copy = element('button', 'Copy link');
  copy.className = 'secondary share-copy';
  copy.type = 'button';
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      copy.textContent = 'Copied!';
      status('Shareable draw link copied.');
      setTimeout(() => { copy.textContent = 'Copy link'; }, 1800);
    } catch {
      const field = document.createElement('textarea');
      field.value = shareUrl;
      field.setAttribute('readonly', '');
      field.style.position = 'fixed';
      field.style.opacity = '0';
      document.body.append(field);
      field.select();
      const copied = document.execCommand('copy');
      field.remove();
      if (copied) {
        copy.textContent = 'Copied!';
        status('Shareable draw link copied.');
        setTimeout(() => { copy.textContent = 'Copy link'; }, 1800);
      } else {
        status('Copy failed. Select and copy the shareable link.');
      }
    }
  };
  share.append(link, copy);
  node.append(share);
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
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    detailItem(overview, campaign.title, campaign.description || 'No description');
    detailItem(overview, 'Who can participate', campaignAudienceLabel(campaign));
    detailItem(overview,
      campaign.entry_mode === 'transfer'
        ? `${campaign.entry_item} · ${campaign.quantity_per_ticket} per entry · ${campaign.verified_entries ?? 0} / ${campaign.minimum_entries} verified`
        : `${campaign.entry_count ?? 0} free entries`,
      campaign.closes_at ? 'Closes ' + new Date(Number(campaign.closes_at)).toLocaleString() : 'Waiting for the minimum entry threshold');
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry eligibility', campaignAudienceLabel(campaign));
      if (campaign.audience === 'faction' && campaign.faction_id) {
        detailItem(overview, 'Required faction ID', String(campaign.faction_id));
      }
      detailItem(overview, 'Entry item', `${campaign.entry_item} (Torn item ID: ${campaign.entry_item_id ?? 'not recorded'})`);
      detailItem(overview, 'Entry deposit',
        campaign.deposit_mode === 'range'
          ? `Between ${campaign.quantity_per_ticket} and ${campaign.maximum_deposit} ${campaign.entry_item} per entry`
          : `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry`);
      detailItem(overview, 'Prize configuration',
        `${campaign.prize_mode === 'pool' ? 'Percentage of collected entry pool' : 'Fixed item prizes'} · ${prizeSummary(campaign)}`);
      detailItem(overview, 'Entry threshold',
        `${campaign.minimum_entries} verified entries required${campaign.days_after_threshold ? `; closes ${campaign.days_after_threshold} days after threshold is reached` : ''}`);
      detailItem(overview, 'Winner reveal delay',
        campaign.reveal_delay_hours ? `${campaign.reveal_delay_hours} hours after finalization` : 'Not specified');
      detailItem(overview, 'Closing policy', campaign.closing_policy || 'Not specified');
      detailItem(overview, 'Current entry pool', campaign.pool_quantity == null ? 'Not available' : String(campaign.pool_quantity));
      detailItem(overview, 'Campaign created', campaign.created_at ? new Date(campaign.created_at).toLocaleString() : 'Not available');
      if (campaign.threshold_reached_at) {
        detailItem(overview, 'Minimum threshold reached', new Date(Number(campaign.threshold_reached_at)).toLocaleString());
      }
      if (campaign.entry_verification) {
        detailItem(overview, 'Entry verification settings', typeof campaign.entry_verification === 'string'
          ? campaign.entry_verification : JSON.stringify(campaign.entry_verification, null, 2));
      }
      if (campaign.max_tickets_per_player) detailItem(overview, 'Entry limit per player', String(campaign.max_tickets_per_player));
      if (campaign.fair_entry_rules) {
        const rules = typeof campaign.fair_entry_rules === 'string'
          ? campaign.fair_entry_rules
          : JSON.stringify(campaign.fair_entry_rules, null, 2);
        detailItem(overview, 'Fair-entry rules', rules);
      }
    }
    if (campaign.reveal_at) detailItem(overview, 'Winner reveal', new Date(Number(campaign.reveal_at)).toLocaleString());
    if (campaign.cancellation_reason) detailItem(overview, 'Cancellation reason', campaign.cancellation_reason);
    if (data.entryToken) {
      const code = detailItem(overview, 'Your Torn transfer message code', data.entryToken);
      const instruction = element('p', 'Copy this exact code into the message field when sending the required item in Torn. Transfers without this code cannot be matched to this campaign.');
      code.append(instruction);
      const copyCode = element('button', 'Copy entry code');
      copyCode.className = 'secondary';
      copyCode.type = 'button';
      copyCode.onclick = async () => {
        try {
          await navigator.clipboard.writeText(data.entryToken);
          copyCode.textContent = 'Copied!';
        } catch {
          status('Select and copy the entry code manually: ' + data.entryToken);
        }
      };
      code.append(copyCode);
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
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost
          ? 'Every matching received-transfer log currently stored for this campaign. Logs are listed newest first.'
          : 'Only your own matching transfer logs are shown here.',
      );
      if (!data.receipts?.length) {
        receipts.append(element('p', 'No matching Torn logs have been saved for this campaign yet.'));
      }
      for (const receipt of data.receipts ?? []) {
        const timestamp = new Date(Number(receipt.received_at)).toLocaleString();
        const summary = [
          `Torn log ID: ${receipt.log_id}`,
          `Sender: ${receipt.sender_player_id}`,
          `Received: ${timestamp}`,
          `Type: ${receipt.kind}`,
          `Assets: ${JSON.stringify(receipt.assets)}`,
          `Status: ${receipt.state}`,
          receipt.reason ? `Reason: ${receipt.reason}` : '',
          receipt.message ? `Transfer message: ${receipt.message}` : '',
        ].filter(Boolean).join(' · ');
        const item = detailItem(receipts, `Player ${receipt.sender_player_id} · ${receipt.state}`, summary);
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
  if (restoreScrollAfterFirstRender) {
    restoreScrollAfterFirstRender = false;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      window.scrollTo({ top: Math.max(0, Number(savedViewState.scrollY) || 0), behavior: 'instant' });
    }));
  }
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
  saveViewState();
  renderDraws();
}));
filters.forEach(button => button.setAttribute('aria-pressed', String(button.dataset.filter === filter)));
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

const prizeTierRows = $('prize-tier-rows');
const prizeTierSummary = $('prize-tier-summary');

function makeTierInput(type, value, label, attributes = {}) {
  const input = document.createElement('input');
  input.type = type;
  input.value = String(value);
  input.setAttribute('aria-label', label);
  for (const [key, val] of Object.entries(attributes)) input.setAttribute(key, String(val));
  return input;
}

function renderPrizeTiers() {
  const mode = createForm.elements.prizeMode.value;
  const rows = [...prizeTierRows.children];
  const total = rows.reduce((sum, row) => sum + (mode === 'pool'
    ? (Number(row.querySelector('[data-prize-percent]').value) || 0)
    : 0), 0);
  prizeTierSummary.textContent = mode === 'pool'
    ? `Allocated: ${Number(total.toFixed(2))}% · Remaining: ${Number(Math.max(0, 100 - total).toFixed(2))}%`
    : `${rows.length} fixed prize tier${rows.length === 1 ? '' : 's'} configured.`;
  prizeTierSummary.classList.toggle('is-over-limit', mode === 'pool' && total > 100);
  for (const row of rows) row.querySelector('[data-remove-tier]').disabled = rows.length === 1;
}

function addPrizeTier({ percentage = 10, item = '', quantity = 1 } = {}) {
  if (prizeTierRows.children.length >= 50) return;
  const mode = createForm.elements.prizeMode.value;
  const row = document.createElement('div');
  row.className = 'prize-tier-row';
  if (mode === 'pool') {
    const label = document.createElement('label');
    label.textContent = 'Allocation (%)';
    const input = makeTierInput('number', percentage, 'Prize percentage', {
      min: '0.01', max: '100', step: '0.01', required: true, inputmode: 'decimal',
    });
    input.dataset.prizePercent = '';
    label.append(input);
    row.append(label);
  } else {
    const itemLabel = document.createElement('label');
    itemLabel.textContent = 'Prize item name';
    const itemInput = makeTierInput('text', item, 'Prize item name', {
      maxlength: '100', placeholder: 'e.g. Xanax', required: true,
    });
    itemInput.dataset.prizeItem = '';
    itemLabel.append(itemInput);
    const quantityLabel = document.createElement('label');
    quantityLabel.textContent = 'Quantity';
    const quantityInput = makeTierInput('number', quantity, 'Prize quantity', {
      min: '1', max: '1000000000', step: '1', required: true,
    });
    quantityInput.dataset.prizeQuantity = '';
    quantityLabel.append(quantityInput);
    row.append(itemLabel, quantityLabel);
  }
  const remove = element('button', 'Remove');
  remove.type = 'button';
  remove.className = 'secondary remove-tier';
  remove.dataset.removeTier = '';
  remove.addEventListener('click', () => { row.remove(); renderPrizeTiers(); });
  row.append(remove);
  row.addEventListener('input', renderPrizeTiers);
  prizeTierRows.append(row);
  renderPrizeTiers();
}

function resetPrizeTiers() {
  prizeTierRows.replaceChildren();
  if (createForm.elements.prizeMode.value === 'pool') {
    addPrizeTier({ percentage: 45 });
    addPrizeTier({ percentage: 20 });
    addPrizeTier({ percentage: 10 });
  } else {
    addPrizeTier({ item: 'Xanax', quantity: 1 });
    addPrizeTier({ item: 'Donator Pack', quantity: 1 });
  }
}

$('add-prize-tier').addEventListener('click', () => addPrizeTier());
createForm.elements.prizeMode.addEventListener('change', resetPrizeTiers);
resetPrizeTiers();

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
      const rows = [...prizeTierRows.children];
      if (!rows.length) throw new Error('Add at least one prize tier.');
      let prizes;
      if (prizeMode === 'pool') {
        prizes = rows.map(row => ({ percentage: Number(row.querySelector('[data-prize-percent]').value) }));
        if (prizes.some(prize => !Number.isFinite(prize.percentage) || prize.percentage <= 0 || prize.percentage > 100)) {
          throw new Error('Enter a percentage greater than 0 and no higher than 100 for every tier.');
        }
        const allocation = prizes.reduce((sum, prize) => sum + prize.percentage, 0);
        if (allocation > 100) throw new Error('Prize allocations cannot exceed 100%.');
      } else {
        prizes = rows.map(row => ({
          item: row.querySelector('[data-prize-item]').value.trim(),
          quantity: Number(row.querySelector('[data-prize-quantity]').value),
        }));
        if (prizes.some(prize => !prize.item || prize.item.length > 100 || !Number.isSafeInteger(prize.quantity) || prize.quantity < 1)) {
          throw new Error('Enter an item name and a whole-number quantity of at least 1 for every fixed prize tier.');
        }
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
    resetPrizeTiers();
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
