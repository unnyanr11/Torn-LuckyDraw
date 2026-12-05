import { enter, installMotion, moveIndicator, openDialog } from './motion.mjs';
import { drawInvitation, drawInvitationLink } from './draw-invitation.mjs';

const $ = id => document.getElementById(id);
const campaignPageId = location.pathname === '/campaign' ? new URL(location.href).searchParams.get('id') : null;
const invitation = campaignPageId || drawInvitation(location.href);
const isCampaignPage = Boolean(campaignPageId);
const status = message => { $('status').textContent = message; };
let revision = 0;
let currentViewer;
let currentCampaigns;
let campaignPageOpened = false;
const viewStateKey = 'lucky-draw-view:' + location.pathname + location.search;
let savedViewState = {};
try { savedViewState = JSON.parse(sessionStorage.getItem(viewStateKey) || '{}'); } catch {}
let filter = ['all', 'open', 'closed', 'saved'].includes(savedViewState.filter) ? savedViewState.filter : 'all';
let searchTerm = typeof savedViewState.searchTerm === 'string' ? savedViewState.searchTerm : '';
let sortMode = ['recommended', 'progress', 'closing', 'title'].includes(savedViewState.sortMode) ? savedViewState.sortMode : 'recommended';
let restoreScrollAfterFirstRender = Number.isFinite(savedViewState.scrollY);
const filters = [...document.querySelectorAll('[data-filter]')];

function saveViewState() {
  try {
    sessionStorage.setItem(viewStateKey, JSON.stringify({ filter, searchTerm, sortMode, scrollY: window.scrollY }));
  } catch {}
}
window.addEventListener('pagehide', saveViewState);
window.addEventListener('scroll', saveViewState, { passive: true });
const dialog = $('host');
const reportDialog = $('report-dialog');
const campaignDialog = $('campaign-dialog');
const notificationsDialog = $('notifications-dialog');
const adminReportsDialog = $('admin-reports-dialog');
const notificationList = $('notifications-list');

$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
$('open-admin-reports').addEventListener('click', () => { void loadAdminReports(true); });
$('close-admin-reports').addEventListener('click', () => adminReportsDialog.close());
async function loadAdminReports(open = false) {
  const list = $('admin-reports-list');
  list.replaceChildren(element('p', 'Loading reports…'));
  if (open && !adminReportsDialog.open) adminReportsDialog.showModal();
  try {
    const { reports } = await request('/api/admin/reports');
    list.replaceChildren();
    if (!reports.length) {
      list.append(element('p', 'No campaign reports have been submitted.'));
      return;
    }
    for (const report of reports) {
      const card = element('article', '');
      card.className = 'admin-report-card';
      const title = element('h3', report.campaign_title + ' · ' + (report.status === 'pending' ? 'Pending review' : report.status === 'reviewed_action' ? 'Action recorded' : 'Reviewed · no action'));
      const meta = element('p', 'Reported by ' + (report.reporter_name || report.reporter_id) + ' · Host ' + (report.host_name || report.host_id) + ' [' + report.host_id + '] · ' + new Date(report.created_at).toLocaleString());
      const details = element('p', report.details);
      card.append(title, meta, details);
      if (report.status !== 'pending') {
        card.append(element('p', 'Review: ' + (report.resolution_note || 'No note') + (report.reviewer_name ? ' · ' + report.reviewer_name : '')));
      } else {
        const actions = element('div', '');
        actions.className = 'admin-report-actions';
        for (const [status, label] of [['reviewed_action', 'Action taken'], ['reviewed_no_action', 'No action']]) {
          const button = element('button', label);
          button.className = 'secondary';
          button.onclick = () => {
            const note = window.prompt('Add an internal review note (5–1,000 characters):');
            if (note === null) return;
            void act(button, async () => {
              await request('/api/admin/reports/' + report.campaign_id + '/' + report.reporter_id + '/review', { status, note });
              await loadAdminReports(false);
            }, message => { $('admin-reports-status').textContent = message; });
          };
          actions.append(button);
        }
        card.append(actions);
      }
      list.append(card);
    }
  } catch (error) {
    list.replaceChildren(element('p', error.message));
  }
}

$('mark-all-read').addEventListener('click', () => act($('mark-all-read'), async () => {
  await request('/api/notifications/read-all', {});
  await loadNotifications(true);
}));
async function loadNotifications(open = false) {
  if (!currentViewer) return;
  const data = await request('/api/notifications');
  $('notification-count').textContent = data.unread ? '(' + data.unread + ')' : '';
  notificationList.replaceChildren();
  if (!data.notifications.length) notificationList.append(element('p', 'You have no notifications yet.'));
  for (const notification of data.notifications) {
    const item = element('article', '');
    item.className = 'notification-item' + (notification.read_at == null ? ' is-unread' : '');
    item.append(element('strong', notification.title), element('p', notification.message),
      element('time', displayDate(notification.created_at)));
    if (notification.read_at == null) {
      const mark = element('button', 'Mark as read');
      mark.className = 'secondary';
      mark.onclick = () => act(mark, async () => {
        await request('/api/notifications/' + encodeURIComponent(notification.id) + '/read', {});
        await loadNotifications(false);
      });
      item.append(mark);
    }
    if (notification.campaign_id) {
      const view = element('a', 'View campaign');
      view.href = '/campaign?id=' + encodeURIComponent(notification.campaign_id);
      item.append(view);
    }
    notificationList.append(item);
  }
  if (open && !notificationsDialog.open) notificationsDialog.showModal();
}
let reportedDrawId;

async function request(path, body) {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: body === undefined ? { 'Accept': 'application/json' } : {
      'Accept': 'application/json',
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) {
    const message = data?.error ?? `Backend request failed (${response.status} ${response.statusText || 'error'}). The API did not return JSON.`;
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
    return prizes.map((prize, index) => `Tier ${index + 1}: ${prize.percentage}% of the total entry pool`).join(' · ');
  }
  return prizes.map((prize, index) => `Tier ${index + 1}: ${prize.quantity} × ${prize.item}`).join(' · ');
}

function card(draw, viewer) {
  const node = element('article', '');
  node.className = 'surface draw-card draw-card-compact';
  const edge = element('span', '');
  edge.className = 'light-edge';
  edge.setAttribute('aria-hidden', 'true');
  node.append(edge);

  node.append(element('h3', draw.title));
  if (draw.description) {
    const description = element('p', draw.description);
    description.className = 'draw-card-description';
    node.append(description);
  }

  const host = element('div', '');
  host.className = 'draw-host';
  host.append(element('span', 'Hosted by'));
  const profile = element('a', `${draw.creator_name || 'Torn player'} [${draw.creator_id}]`);
  profile.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(draw.creator_id);
  profile.target = '_blank';
  profile.rel = 'noopener noreferrer';
  profile.className = 'draw-host-profile';
  host.append(profile);
  node.append(host);

  const state = draw.cancelled_at ? 'Cancelled'
    : draw.drawn_at ? 'Finalized'
      : draw.paused_at != null ? 'Paused'
        : draw.closes_at && Number(draw.closes_at) <= Date.now() ? 'Closing'
          : draw.entry_mode === 'transfer' && draw.threshold_reached_at ? 'Minimum reached' : 'Open';
  const badge = element('span', state);
  badge.className = 'campaign-state-badge state-' + state.toLowerCase().replaceAll(' ', '-');
  node.append(badge);

  const summary = element('div', '');
  summary.className = 'draw-card-summary';
  if (draw.entry_mode === 'transfer') {
    summary.append(element('span', `Entry: ${draw.quantity_per_ticket} ${draw.entry_item}`));
    const firstPrize = Array.isArray(draw.prizes) ? draw.prizes[0] : null;
    if (firstPrize) summary.append(element('span', draw.prize_mode === 'pool'
      ? `Prize: ${firstPrize.percentage}% of pool`
      : `Prize: ${firstPrize.quantity} × ${firstPrize.item}`));
  } else {
    summary.append(element('span', 'Free entry'));
    const firstPrize = Array.isArray(draw.prizes) ? draw.prizes[0] : null;
    if (firstPrize) summary.append(element('span', `Prize: ${firstPrize.quantity} × ${firstPrize.item}`));
  }
  if (draw.closes_at) summary.append(element('span', `Closes ${displayDate(draw.closes_at)}`));
  if (summary.childElementCount) node.append(summary);

  if (draw.entry_mode === 'transfer') {
    const total = Number(draw.verified_entries || 0);
    const required = Math.max(1, Number(draw.minimum_entries || 1));
    const percent = Math.min(100, total / required * 100);
    const progress = element('div', '');
    progress.className = 'campaign-progress';
    const meta = element('div', '');
    meta.className = 'campaign-progress-meta';
    meta.append(element('strong', `${total} / ${required} verified entries`));
    meta.append(element('span', `${Math.round(percent)}%`));
    const track = element('div', '');
    track.className = 'campaign-progress-track';
    const fill = element('span', '');
    fill.style.width = percent + '%';
    track.append(fill);
    progress.append(meta, track);
    node.append(progress);
  }

  const actions = element('div', '');
  actions.className = 'draw-card-actions';
  if (viewer) {
    const favorite = element('button', draw.is_favorite ? '★ Saved' : '☆ Save');
    favorite.type = 'button';
    favorite.className = 'secondary favorite-toggle';
    favorite.setAttribute('aria-pressed', String(Boolean(draw.is_favorite)));
    favorite.onclick = () => act(favorite, async () => {
      const result = await request('/api/draws/' + encodeURIComponent(draw.id) + '/favorite', { favorite: !draw.is_favorite });
      draw.is_favorite = result.favorite;
      favorite.textContent = result.favorite ? '★ Saved' : '☆ Save';
      favorite.setAttribute('aria-pressed', String(result.favorite));
    });
    actions.append(favorite);
  }
  const details = element('button', 'Campaign details');
  details.type = 'button';
  details.className = 'primary campaign-details-link';
  details.addEventListener('click', () => {
    window.location.assign('/campaign?id=' + encodeURIComponent(draw.id));
  });
  actions.append(details);
  node.append(actions);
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
  if (description) {
    const points = String(description).split(' · ').map(value => value.trim()).filter(Boolean);
    if (points.length > 1) {
      const list = element('ul', '');
      list.className = 'detail-bullet-list';
      for (const point of points) list.append(element('li', point));
      item.append(list);
    } else {
      item.append(element('p', description));
    }
  }
  root.append(item);
  return item;
}

function displayDate(value) {
  if (value == null || value === '') return 'Not available';
  const numeric = typeof value === 'number' || /^\\d+(?:\\.\\d+)?$/.test(String(value));
  const date = new Date(numeric ? (Number(value) < 1e12 ? Number(value) * 1000 : Number(value)) : value);
  return Number.isNaN(date.getTime()) ? 'Not available' : date.toLocaleString();
}

async function showCampaignDetails(draw, trigger, forceRefresh = false) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id) + (forceRefresh ? '?refresh=1' : ''));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(campaign.creator_id);
    hostProfile.target = '_blank';
    hostProfile.rel = 'noopener noreferrer';
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
      if (Number(campaign.host_prizes_awarded || 0) > 0) {
        detailItem(overview, 'Prize delivery history', `${campaign.host_prizes_received || 0} of ${campaign.host_prizes_awarded} prizes confirmed received`);
      }
      if (Number(campaign.host_refunds_due || 0) > 0) {
        detailItem(overview, 'Refund history', `${campaign.host_refunds_completed || 0} of ${campaign.host_refunds_due} refunds recorded as sent`);
      }
    }
    const statusText = campaign.cancelled_at ? 'Cancelled'
      : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused by host'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing'
            : campaign.entry_mode === 'transfer' && campaign.threshold_reached_at ? 'Minimum reached' : 'Open';
    const stateBadge = element('span', statusText);
    stateBadge.className = 'campaign-state-badge state-' + statusText.toLowerCase().replaceAll(' ', '-');
    overview.append(stateBadge);
    if (campaign.entry_mode === 'transfer') {
      const total = Number(campaign.verified_entries || 0);
      const required = Math.max(1, Number(campaign.minimum_entries || 1));
      const progress = element('div', '');
      progress.className = 'campaign-progress campaign-details-progress';
      const meta = element('div', '');
      meta.className = 'campaign-progress-meta';
      meta.append(element('strong', `${total} / ${required} verified entries`));
      meta.append(element('span', `${Math.min(100, Math.round(total / required * 100))}%`));
      const track = element('div', '');
      track.className = 'campaign-progress-track';
      const fill = element('span', '');
      fill.style.width = Math.min(100, total / required * 100) + '%';
      track.append(fill);
      progress.append(meta, track);
      overview.append(progress);
      detailItem(overview, 'Participants', String(campaign.participant_count ?? 0));
    }
    detailItem(overview, campaign.title, campaign.description || 'No description provided.');
    if (data.isHost && campaign.entry_mode === 'transfer') {
      const dashboard = detailSection(root, 'Host dashboard');
      const metrics = element('div', '');
      metrics.className = 'host-metric-grid';
      const metric = (label, value, note = '') => {
        const tile = element('div', '');
        tile.className = 'host-metric';
        tile.append(element('span', label), element('strong', value));
        if (note) tile.append(element('small', note));
        metrics.append(tile);
      };
      metric('Verified players', String(campaign.participant_count ?? 0));
      metric('Verified entries', String(campaign.verified_entries ?? 0), `Minimum: ${campaign.minimum_entries ?? 0}`);
      metric('Entry pool', `${Number(campaign.pool_quantity ?? 0).toLocaleString()} ${campaign.entry_item}`);
      const outstandingRefunds = (data.refunds || []).filter(refund => refund.refunded_at == null).length;
      metric('Refunds to complete', String(outstandingRefunds));
      dashboard.append(metrics);
      const apiStatus = element('div', '');
      apiStatus.className = 'host-api-status ' + (data.hostApiConnected ? 'is-connected' : 'is-disconnected');
      apiStatus.append(element('strong', data.hostApiConnected ? 'Torn API key connected' : 'Torn API key not connected'));
      apiStatus.append(element('p', data.hostApiConnected
        ? 'Campaign participation checks read the host’s received-transfer logs directly.'
        : 'Connect the host’s Torn API key to allow participants to verify transfers.'));
      dashboard.append(apiStatus);
    }
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      detailItem(overview, 'Verified entries',
        `${campaign.verified_entries ?? 0} of ${campaign.minimum_entries} required`);
      const prizes = detailSection(root, 'Rewards');
      const prizeRows = Array.isArray(campaign.prizes) ? campaign.prizes : [];
      if (prizeRows.length) {
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const [index, prize] of prizeRows.entries()) {
          const label = campaign.prize_mode === 'pool'
            ? `Tier ${index + 1}: ${prize.percentage}% of the entry pool`
            : `Tier ${index + 1}: ${prize.quantity} × ${prize.item}`;
          list.append(element('li', label));
        }
        prizes.append(list);
      } else {
        prizes.append(element('p', 'Prize details not provided.'));
      }
      detailItem(overview, 'Minimum entries', String(campaign.minimum_entries));
      if (campaign.closes_at) detailItem(overview, 'Closes', displayDate(campaign.closes_at));
      if (campaign.reveal_delay_hours) detailItem(overview, 'Winner reveal', `${campaign.reveal_delay_hours} hours after finalization`);
      if (campaign.audience === 'faction' && campaign.faction_id) {
        detailItem(overview, 'Required faction', `Faction #${campaign.faction_id}`);
      }
    } else {
      detailItem(overview, 'Entries', String(campaign.entry_count ?? 0));
      if (campaign.closes_at) detailItem(overview, 'Closes', displayDate(campaign.closes_at));
    }
    if (campaign.reveal_at) detailItem(overview, 'Reveal time', displayDate(campaign.reveal_at));
    if (campaign.cancellation_reason) detailItem(overview, 'Cancellation', campaign.cancellation_reason);

    if (data.entryToken) {
      const tokenSection = detailSection(root, 'Torn transfer message code',
        'You must include this exact code in the message when sending your entry item in Torn. Without it, the transfer cannot be matched to your entry.');
      const code = element('code', data.entryToken);
      code.className = 'campaign-entry-token';
      const codeRow = element('div', '');
      codeRow.className = 'campaign-entry-token-row';
      codeRow.append(code);
      const copyCode = element('button', 'Copy code');
      copyCode.className = 'secondary';
      copyCode.type = 'button';
      copyCode.onclick = async () => {
        try {
          await navigator.clipboard.writeText(data.entryToken);
          copyCode.textContent = 'Copied!';
        } catch {
          code.classList.add('campaign-entry-token-selectable');
          status('Select and copy the transfer code shown above.');
        }
      };
      codeRow.append(copyCode);
      tokenSection.append(codeRow);
      const instructions = element('ul', '');
      instructions.className = 'detail-bullet-list';
      instructions.append(element('li', `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Send the transfer from the Torn account you use to sign in here.'));
      tokenSection.append(instructions);
    }
    if (data.isHost && data.refundToken) {
      const refundSection = detailSection(root, 'Refund confirmation code',
        'Share this code with the participant as part of the refund instructions. Include it in the Torn transfer message so the recipient can verify the refund automatically.');
      const refundCode = element('code', data.refundToken);
      refundCode.className = 'campaign-entry-token';
      const refundRow = element('div', '');
      refundRow.className = 'campaign-entry-token-row';
      refundRow.append(refundCode);
      const copyRefund = element('button', 'Copy refund code');
      copyRefund.className = 'secondary';
      copyRefund.type = 'button';
      copyRefund.onclick = async () => {
        try {
          await navigator.clipboard.writeText(data.refundToken);
          copyRefund.textContent = 'Copied!';
        } catch {
          refundCode.classList.add('campaign-entry-token-selectable');
          status('Select and copy the refund code shown above.');
        }
      };
      refundRow.append(copyRefund);
      refundSection.append(refundRow);
      refundSection.append(element('p', 'The recipient must confirm the refund from their own Torn received-transfer logs. A host-side declaration alone does not complete it.'));
    }
    if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Sign in with your Torn account to view the campaign transfer code.'));
    }
    if (data.activity?.length) {
      const activitySection = detailSection(root, 'Campaign activity');
      const timeline = element('ol', '');
      timeline.className = 'campaign-activity-timeline';
      const labels = {
        campaign_created: 'Campaign created',
        player_enrolled: 'A player enrolled',
        entry_verified: 'Entry verified',
        campaign_paused: 'Campaign paused by host',
        campaign_resumed: 'Campaign resumed by host',
        campaign_cancelled: 'Campaign cancelled',
        draw_finalized: 'Winner selection completed',
        winner_prize_sent: 'Prize payment recorded',
        winner_prize_received: 'Winner confirmed prize receipt',
        refund_verified: 'Participant confirmed refund received',
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled')
            : event.event_type === 'draw_finalized'
              ? `${payload.eligiblePlayers} eligible players · ${payload.prizeTiers} prize tiers · SHA-256 seed commitment: ${payload.seedCommitment || 'Recorded'}`
              : event.event_type === 'winner_prize_sent' || event.event_type === 'winner_prize_received'
                ? `${payload.playerName || 'Winner'} · ${payload.quantity || ''} ${payload.item || ''}`
                : event.event_type === 'campaign_cancelled' ? (payload.reason || 'The host cancelled this campaign.')
                  : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }


    if (campaign.entry_mode === 'transfer' && !data.isHost) {
      const enrollment = detailSection(root, 'Participation');
      if (!currentViewer) {
        enrollment.append(element('p', 'Sign in with your Torn account to view the campaign transfer code and have your participation detected automatically.'));
        const signIn = element('button', 'Sign in');
        signIn.className = 'primary enrollment-action';
        signIn.onclick = () => {
          const dialog = $('signin-dialog');
          $('signin').hidden = false;
          showRegistration(false);
          if (dialog && !dialog.open) dialog.showModal();
          requestAnimationFrame(() => $('login')?.querySelector('input[name="key"]')?.focus({ preventScroll: true }));
        };
        enrollment.append(signIn);
      } else {
        const participation = data.participation || { state: data.enrolled ? 'successful' : 'awaiting_transfer' };
        const states = {
          successful: ['ENTRY SUCCESSFUL', 'is-enrolled', "Your transfer was found in the host's Torn logs and passed the campaign rules."],
          invalid: ['TRANSFER NOT VALID', 'is-not-enrolled', participation.reason || "The transfer did not meet this campaign's entry rules."],
          pending: ['CHECK REQUIRED', 'is-not-enrolled', participation.reason || 'The transfer needs an eligibility check before it can count.'],
          awaiting_transfer: ['AWAITING TRANSFER', 'is-not-enrolled', "No matching transfer was found in the host's Torn logs yet."],
          checking_incomplete: ['CHECK INCOMPLETE', 'is-not-enrolled', participation.reason || 'The host log history could not be fully checked.'],
          unavailable: ['CHECK TEMPORARILY UNAVAILABLE', 'is-not-enrolled', participation.reason || "The host's Torn logs could not be checked right now."],
        };
        const [label, style, explanation] = states[participation.state] || states.awaiting_transfer;
        const statusBadge = element('span', label);
        statusBadge.className = 'enrollment-status ' + style;
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', explanation));
        enrollment.append(statusRow);
        if (participation.transfer) {
          const assets = (participation.transfer.assets || []).map(asset =>
            asset.item_id ? `${asset.quantity} × item #${asset.item_id}` : `${asset.quantity} cash`);
          detailItem(enrollment, 'Detected transfer', assets.join(', '));
          detailItem(enrollment, 'Transfer date', displayDate(participation.transfer.timestamp));
        }
        if (participation.checkedAt) detailItem(enrollment, 'Last checked', displayDate(participation.checkedAt));
        const recheck = element('button', 'Check again');
        recheck.className = 'secondary';
        recheck.type = 'button';
        recheck.onclick = () => act(recheck, async () => {
          await showCampaignDetails(draw, trigger, true);
        });
        enrollment.append(recheck);
      }
    }
    if (data.isHost && campaign.entry_mode === 'transfer' && campaign.drawn_at === null && campaign.cancelled_at === null) {
      const actions = detailSection(root, 'Host actions');
      const pause = element('button', campaign.paused_at != null ? 'Resume campaign' : 'Pause campaign');
      pause.className = 'secondary';
      pause.onclick = () => act(pause, async () => {
        await request('/api/draws/' + encodeURIComponent(draw.id) + (campaign.paused_at != null ? '/resume' : '/pause'), {});
        await showCampaignDetails(draw, trigger);
        await refresh();
      });
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        if (!window.confirm('Cancel this campaign? Verified transfer entrants will be added to the refund queue.')) return;
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          await request('/api/draws/' + draw.id + '/cancel', { note });
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, cancel);
    }
    if (campaign.cancelled_at != null && campaign.cancellation_reason) {
      const cancelled = detailSection(root, 'Cancellation');
      cancelled.append(element('p', campaign.cancellation_reason));
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        const row = detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Recorded ${new Date(Number(submission.created_at)).toLocaleString()}`);
        const entryState = submission.refunded_at != null ? 'refunded' : String(submission.status).toLowerCase();
        const badge = element('span', entryState === 'refunded' ? 'REFUNDED' : entryState === 'approved' ? 'VERIFIED' : entryState.toUpperCase());
        badge.className = 'submission-status submission-status-' + entryState;
        row.append(badge);
      }
    }

    if (data.refunds?.length) {
      const refunds = detailSection(root, data.isHost || data.isAdmin ? 'Refund queue' : 'Your refund status');
      for (const refund of data.refunds) {
        const item = detailItem(refunds,
          `${data.isHost || data.isAdmin ? 'Player ' + refund.sender_player_id : 'Your transfer'} · ${refund.kind} · ${refund.refunded_at ? 'Refund recorded' : 'Refund required'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)} · ${refund.refund_reference ?? ''}`);
        if (!data.isHost && !data.isAdmin && refund.refunded_at == null) {
          const verifyRefund = element('button', 'Verify refund');
          verifyRefund.className = 'secondary';
          verifyRefund.onclick = () => act(verifyRefund, async () => {
            const result = await request('/api/draws/' + draw.id + '/refunds/' + encodeURIComponent(refund.log_id) + '/verify', {});
            if (result.verified) status('Refund confirmed from your Torn received-transfer logs.');
            else status(result.message || 'No matching refund was found yet.');
            await showCampaignDetails(draw, trigger);
          });
          item.append(verifyRefund);
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Selection method', 'Each prize tier selects one player uniformly from the remaining eligible players. A player cannot win more than one tier. Selection uses a cryptographic seed committed before the draw.');
          const verify = element('button', 'Verify seed commitment');
          verify.type = 'button';
          verify.className = 'secondary';
          const result = element('p', '');
          result.className = 'fairness-verification-result';
          verify.onclick = async () => {
            verify.disabled = true;
            result.textContent = 'Verifying…';
            try {
              if (!globalThis.crypto?.subtle) throw new Error('Secure SHA-256 verification is not available in this browser.');
              const bytes = new TextEncoder().encode(campaign.winner_seed);
              const digest = await crypto.subtle.digest('SHA-256', bytes);
              const actual = [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, '0')).join('');
              const valid = actual.toLowerCase() === String(campaign.winner_seed_commitment).toLowerCase();
              result.textContent = valid
                ? 'Verified: the revealed seed matches the commitment published before winner selection.'
                : 'Verification failed: the revealed seed does not match the published commitment.';
              result.classList.toggle('is-valid', valid);
              result.classList.toggle('is-invalid', !valid);
            } catch (error) {
              result.textContent = error.message;
              result.classList.remove('is-valid', 'is-invalid');
            } finally {
              verify.disabled = false;
            }
          };
          winners.append(verify, result);
        }
      }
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
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = true;
  $('landing-actions').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
  $('campaign-sort').value = sortMode;
  const savedFilter = filters.find(button => button.dataset.filter === 'saved');
  if (savedFilter) {
    savedFilter.hidden = !viewer;
    if (!viewer && filter === 'saved') {
      filter = 'all';
      filters.forEach(option => option.setAttribute('aria-pressed', String(option.dataset.filter === filter)));
    }
  }
  currentViewer = viewer;
  if (viewer) loadNotifications(false).catch(() => {});
  if (viewer && $('signin-dialog')?.open) $('signin-dialog').close();
  currentCampaigns = campaigns;
  renderDraws();
  if (isCampaignPage) {
    document.body.classList.add('campaign-page-mode');
    const selected = campaigns.find(campaign => campaign.id === campaignPageId);
    if (!selected) {
      $('draws').replaceChildren(element('p', 'This campaign could not be found.'));
    } else if (!campaignPageOpened) {
      campaignPageOpened = true;
      await showCampaignDetails(selected, $('draws'));
    }
  }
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
  const normalizedSearch = searchTerm.trim().toLocaleLowerCase();
  const ordered = currentCampaigns.filter(draw => {
    const open = !draw.cancelled_at && draw.drawn_at === null &&
      (draw.entry_mode === 'transfer' ? draw.closes_at === null || Number(draw.closes_at) > now : Number(draw.closes_at) > now);
    const matchesFilter = filter === 'all' || (filter === 'open' ? open : filter === 'closed' ? !open : Boolean(draw.is_favorite));
    const searchable = [draw.title, draw.description, draw.creator_name, draw.creator_id, draw.entry_item]
      .filter(value => value != null).join(' ').toLocaleLowerCase();
    return matchesFilter && (!normalizedSearch || searchable.includes(normalizedSearch));
  }).sort((a, b) => {
    const invited = Number(b.id === invitation) - Number(a.id === invitation);
    if (invited) return invited;
    if (sortMode === 'title') return String(a.title).localeCompare(String(b.title));
    if (sortMode === 'progress') {
      const progressA = a.entry_mode === 'transfer' ? Number(a.verified_entries || 0) / Math.max(1, Number(a.minimum_entries || 1)) : 0;
      const progressB = b.entry_mode === 'transfer' ? Number(b.verified_entries || 0) / Math.max(1, Number(b.minimum_entries || 1)) : 0;
      return progressB - progressA;
    }
    if (sortMode === 'closing') {
      const closeA = a.closes_at == null ? Number.POSITIVE_INFINITY : Number(a.closes_at);
      const closeB = b.closes_at == null ? Number.POSITIVE_INFINITY : Number(b.closes_at);
      return closeA - closeB;
    }
    const openA = !a.cancelled_at && a.drawn_at == null;
    const openB = !b.cancelled_at && b.drawn_at == null;
    return Number(openB) - Number(openA) ||
      Number(b.verified_entries || 0) - Number(a.verified_entries || 0);
  });
  const cards = ordered.map(draw => card(draw, currentViewer));
  const empty = element('p', normalizedSearch ? 'No campaigns match your search.' :
    filter === 'saved' ? 'You have not saved any campaigns yet.' :
      filter === 'all' ? 'No draws yet.' : 'No ' + filter + ' draws.');
  empty.className = 'empty';
  $('draws').replaceChildren(...(cards.length ? cards : [empty]));
  enter(cards.slice(0, 10));
}

$('campaign-search').value = searchTerm;
$('campaign-search').addEventListener('input', event => {
  searchTerm = event.currentTarget.value;
  saveViewState();
  renderDraws();
});
$('campaign-sort').value = sortMode;
$('campaign-sort').addEventListener('change', event => {
  sortMode = event.currentTarget.value;
  saveViewState();
  renderDraws();
});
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
function openSignin(registering = false) {
  showRegistration(registering);
  const signinDialog = $('signin-dialog');
  if (!signinDialog.open) signinDialog.showModal();
}
$('landing-signup').onclick = () => openSignin(true);
$('landing-signin').onclick = () => openSignin(false);
$('show-register').onclick = () => showRegistration(true);
$('show-login').onclick = () => showRegistration(false);
function dismissSignin() {
  if ($('signin-dialog').open) $('signin-dialog').close();
}
$('close-signin').onclick = dismissSignin;
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) dismissSignin();
});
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
