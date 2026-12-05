import { enter, installMotion, moveIndicator, openDialog } from './motion.mjs';
import { drawInvitation, drawInvitationLink } from './draw-invitation.mjs';

const $ = id => document.getElementById(id);
const campaignPageId = location.pathname === '/campaign' ? new URL(location.href).searchParams.get('id') : null;
const invitation = campaignPageId || drawInvitation(location.href);
const isCampaignPage = Boolean(campaignPageId);
const status = message => { $('status').textContent = message; };
let revision = 0;
let currentViewer;
let currentIsAdmin = false;
let currentCampaigns;
let campaignPageOpened = false;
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
const notificationsDialog = $('notifications-dialog');
const notificationList = $('notifications-list');

$('open-admin-disputes').addEventListener('click', () => { void loadAdminDisputes(); });
$('close-admin-disputes').addEventListener('click', () => $('admin-disputes-dialog').close());
$('admin-dispute-filter').addEventListener('change', () => { void loadAdminDisputes(); });
async function loadAdminDisputes() {
  if (!currentIsAdmin) return;
  const root = $('admin-disputes-list');
  const statusNode = $('admin-disputes-status');
  root.replaceChildren(element('p', 'Loading private reports…'));
  if (!$('admin-disputes-dialog').open) $('admin-disputes-dialog').showModal();
  try {
    const filter = $('admin-dispute-filter').value;
    const data = await request('/api/admin/host-disputes?status=' + encodeURIComponent(filter));
    root.replaceChildren();
    if (!data.evidenceUploadsEnabled) statusNode.textContent = 'File uploads are not configured yet. Add SUPABASE_URL and SUPABASE_SECRET_KEY to the server environment.';
    if (!data.disputes.length) root.append(element('p', 'No disputes in this view.'));
    for (const dispute of data.disputes) {
      const item = element('article', '');
      item.className = 'admin-dispute-card';
      item.append(element('h3', dispute.campaign_title),
        element('p', 'Host: ' + dispute.host_name + ' · Torn #' + dispute.host_id),
        element('p', 'Reporter: Torn #' + dispute.reporter_id + ' · ' + dispute.category.replaceAll('_', ' ')),
        element('p', 'Submitted: ' + displayDate(dispute.created_at)),
        element('p', 'Status: ' + dispute.status.replaceAll('_', ' ')),
        element('p', dispute.details));
      const noteLabel = element('label', 'Private moderator note');
      const note = document.createElement('textarea');
      note.maxLength = 2000; note.value = dispute.admin_note || '';
      note.placeholder = 'Internal investigation notes (optional)';
      noteLabel.append(note); item.append(noteLabel);
      if (dispute.reviewed_at) item.append(element('small', 'Last reviewed: ' + displayDate(dispute.reviewed_at) + ' · Admin #' + dispute.reviewed_by));
      const actions = element('div', '');
      actions.className = 'form-actions';
      for (const [value, label] of [['under_review', 'Mark under review'], ['substantiated', 'Confirm concern'], ['unsubstantiated', 'Not substantiated']]) {
        const button = element('button', label);
        button.type = 'button'; button.className = value === 'substantiated' ? 'primary' : 'secondary';
        button.onclick = () => act(button, async () => {
          await request('/api/admin/host-disputes/' + encodeURIComponent(dispute.id) + '/review', {
            status: value, adminNote: note.value,
          });
          await loadAdminDisputes();
        }, message => { statusNode.textContent = message; });
        actions.append(button);
      }
      item.append(actions);
      const investigation = element('section', '');
      investigation.className = 'admin-investigation';
      investigation.append(element('h4', 'Investigation history'));
      const timeline = element('div', '');
      timeline.className = 'admin-investigation-timeline';
      timeline.append(element('p', 'Loading activity…'));
      investigation.append(timeline);
      const entryForm = document.createElement('form');
      entryForm.className = 'admin-investigation-form';
      const noteField = document.createElement('textarea');
      noteField.name = 'note'; noteField.maxLength = 4000;
      noteField.placeholder = 'Add a private investigation note (optional)';
      const labelField = document.createElement('input');
      labelField.name = 'evidenceLabel'; labelField.maxLength = 160;
      labelField.placeholder = 'Evidence title (required with link)';
      const urlField = document.createElement('input');
      urlField.name = 'evidenceUrl'; urlField.type = 'url'; urlField.maxLength = 2048;
      urlField.placeholder = 'https://… external evidence link (optional)';
      const fileField = document.createElement('input');
      fileField.name = 'evidenceFile'; fileField.type = 'file';
      fileField.accept = 'application/pdf,image/jpeg,image/png,image/webp';
      fileField.disabled = !data.evidenceUploadsEnabled;
      const fileHelp = element('small', data.evidenceUploadsEnabled ? 'Private upload · PDF, JPEG, PNG or WebP · maximum 8 MB · 10 files / 40 MB per dispute' : 'Private uploads unavailable until the server storage secret is configured.');
      const add = element('button', 'Add to investigation');
      add.type = 'submit'; add.className = 'secondary';
      entryForm.append(noteField, labelField, urlField, fileField, fileHelp, add);
      entryForm.onsubmit = event => {
        event.preventDefault();
        void act(add, async () => {
          const noteValue = noteField.value.trim();
          const urlValue = urlField.value.trim();
          const file = fileField.files?.[0];
          const labelValue = labelField.value.trim();
          if (noteValue || urlValue) {
            await request('/api/admin/host-disputes/' + encodeURIComponent(dispute.id) + '/activity', {
              note: noteValue, evidenceLabel: labelValue, evidenceUrl: urlValue,
            });
          }
          if (file) {
            if (!labelValue) throw new Error('Enter an evidence title before uploading a file.');
            if (file.size > 8 * 1024 * 1024) throw new Error('Evidence files must be 8 MB or smaller.');
            const response = await fetch('/api/admin/host-disputes/' + encodeURIComponent(dispute.id) + '/files', {
              method: 'POST', credentials: 'same-origin', cache: 'no-store',
              headers: { 'Content-Type': file.type, 'X-Evidence-Label': labelValue },
              body: file,
            });
            const result = await response.json().catch(() => null);
            if (!response.ok || !result) throw new Error(result?.error || 'Evidence upload failed.');
          }
          if (!noteValue && !urlValue && !file) throw new Error('Add an investigation note, external link or evidence file.');
          await loadAdminDisputes();
        }, message => { statusNode.textContent = message; });
      };
      investigation.append(entryForm);
      item.append(investigation);
      root.append(item);
      request('/api/admin/host-disputes/' + encodeURIComponent(dispute.id) + '/activity').then(({ activity }) => {
        timeline.replaceChildren();
        if (!activity.length) timeline.append(element('p', 'No investigation activity yet.'));
        for (const event of activity) {
          const entry = element('article', '');
          entry.className = 'admin-investigation-event';
          entry.append(element('strong', event.event_type.replaceAll('_', ' ')),
            element('small', event.actor_name + ' · ' + displayDate(event.created_at)));
          if (event.note) entry.append(element('p', event.note));
          if (event.previous_status && event.new_status) entry.append(element('p', event.previous_status + ' → ' + event.new_status));
          if (event.evidence_url) {
            const link = element('a', event.evidence_label || 'Open external evidence');
            link.href = event.evidence_url; link.target = '_blank'; link.rel = 'noopener noreferrer';
            entry.append(link);
          }
          if (event.has_file) {
            const link = element('a', (event.evidence_label || 'Download evidence') + ' · ' + (Number(event.evidence_size_bytes) / 1024 / 1024).toFixed(2) + ' MB');
            link.href = '/api/admin/host-disputes/' + encodeURIComponent(dispute.id) + '/files/' + encodeURIComponent(event.id) + '/download';
            link.setAttribute('download', '');
            entry.append(link);
          }
          timeline.append(entry);
        }
      }).catch(error => timeline.replaceChildren(element('p', error.message)));
    }
    statusNode.textContent = data.disputes.length === 100 ? 'Showing the latest 100 matching reports.' : '';
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-admin-mediator').addEventListener('click', () => { void loadAdminMediator(); });
$('close-admin-mediator').addEventListener('click', () => $('admin-mediator-dialog').close());
async function loadAdminMediator() {
  if (!currentIsAdmin) return;
  const root = $('admin-mediator-list');
  const statusNode = $('admin-mediator-status');
  root.replaceChildren(element('p', 'Loading mediator campaigns…'));
  if (!$('admin-mediator-dialog').open) $('admin-mediator-dialog').showModal();
  try {
    const data = await request('/api/admin/mediator/campaigns');
    root.replaceChildren();
    statusNode.textContent = data.mediator?.key_connected
      ? 'Mediator account: ' + data.mediator.player_name + ' [4317919] · Torn key connected'
      : 'Unnyan must sign in with his Torn API key before item log synchronization can work.';
    const poolAllocations = Array.isArray(data.poolAllocations) ? data.poolAllocations : [];
    if (poolAllocations.length) {
      root.append(element('h3', 'Private cash-pool allocations'), element('p', 'Administrator-only financial ledger. These values are never included in participant campaign pages.'));
      for (const allocation of poolAllocations) {
        const ledgerCard = element('article', '');
        ledgerCard.className = 'admin-dispute-card admin-mediator-card';
        ledgerCard.append(
          element('h3', allocation.title),
          element('p', 'Host: ' + (allocation.host_name || 'Torn player') + ' [' + allocation.creator_id + ']'),
          element('p', 'Total verified cash entries: ' + Number(allocation.total_entry_value).toLocaleString()),
          element('p', 'Winner distribution (' + allocation.distribution_percentage + '%): ' + Number(allocation.winner_distributed_value).toLocaleString()),
          element('p', 'Remaining amount: ' + Number(allocation.remaining_value).toLocaleString()),
          element('p', 'Unnyan share (20% of remainder): ' + Number(allocation.mediator_share_value).toLocaleString()),
          element('p', 'Host share (80% of remainder): ' + Number(allocation.host_share_value).toLocaleString())
        );
        root.append(ledgerCard);
      }
    }
    if (!data.campaigns.length) root.append(element('p', 'No item-based campaigns are currently using the mediator.'));
    for (const campaign of data.campaigns) {
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
 + Number(allocation.total_entry_value).toLocaleString()),
          element('p', 'Winner distribution (' + allocation.distribution_percentage + '%): 
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
 + Number(allocation.winner_distributed_value).toLocaleString()),
          element('p', 'Remaining amount: 
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
 + Number(allocation.remaining_value).toLocaleString()),
          element('p', 'Unnyan share (20% of remainder): 
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
 + Number(allocation.mediator_share_value).toLocaleString()),
          element('p', 'Host share (80% of remainder): 
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
 + Number(allocation.host_share_value).toLocaleString()),
        );
        root.append(ledgerCard);
      }
    }
    if (!data.campaigns.length) root.append(element('p', 'No item-based campaigns are currently using the mediator.'));
    for (const campaign of data.campaigns) {
      const card = element('article', '');
      card.className = 'admin-dispute-card admin-mediator-card';
      card.append(element('h3', campaign.title),
        element('p', 'Host: ' + (campaign.host_name || 'Torn player') + ' [ ' + campaign.creator_id + ' ]'),
        element('p', 'Entry asset: ' + campaign.entry_item + ' · Entry log owner: Torn #' + campaign.entry_log_owner_id),
        element('p', 'Saved entry logs: ' + campaign.entry_receipts + ' · Prize deposit logs: ' + campaign.prize_deposit_logs),
        element('p', 'Pending mediator refunds: ' + campaign.pending_mediator_refunds + ' · Pending item prizes: ' + campaign.pending_item_prizes));
      const entryInventory = Array.isArray(campaign.entry_inventory) ? campaign.entry_inventory : [];
      const prizeInventory = Array.isArray(campaign.prize_deposit_inventory) ? campaign.prize_deposit_inventory : [];
      const prizeRequirements = Array.isArray(campaign.mediator_prize_requirements) ? campaign.mediator_prize_requirements : JSON.parse(campaign.mediator_prize_requirements || '[]');
      if (entryInventory.length) {
        card.append(element('strong', 'Verified entry item receipts (gross)'));
        const list = element('ul', '');
        for (const asset of entryInventory) list.append(element('li', (asset.quantity || 0) + ' × ' + campaign.entry_item + ' (item #' + asset.item_id + ')'));
        card.append(list);
      }
      if (prizeInventory.length) {
        card.append(element('strong', 'Fixed prize item deposits received (gross)'));
        const list = element('ul', '');
        for (const asset of prizeInventory) {
          const itemName = prizeRequirements.find(item => Number(item.item_id) === Number(asset.item_id))?.item || ('Item #' + asset.item_id);
          list.append(element('li', (asset.quantity || 0) + ' × ' + itemName));
        }
        card.append(list);
      }
      const state = campaign.mediator_prize_status || 'not_required';
      card.append(element('p', 'Fixed item prize deposit: ' + state.replaceAll('_', ' ')));
      if (prizeRequirements.length) {
        const requirements = element('ul', '');
        requirements.className = 'detail-bullet-list';
        for (const item of prizeRequirements) {
          requirements.append(element('li', item.quantity + ' × ' + item.item + ' (item #' + item.item_id + ')'));
        }
        card.append(requirements);
      }
      if (state === 'awaiting_deposit' && campaign.mediator_prize_token) {
        const token = element('code', campaign.mediator_prize_token);
        token.className = 'campaign-entry-token';
        const copy = element('button', 'Copy host deposit token');
        copy.type = 'button'; copy.className = 'secondary';
        copy.onclick = async () => {
          try { await navigator.clipboard.writeText(campaign.mediator_prize_token); copy.textContent = 'Copied!'; }
          catch { token.classList.add('campaign-entry-token-selectable'); statusNode.textContent = 'Select and copy the deposit token.'; }
        };
        card.append(element('strong', 'Host deposit message token'), token, copy,
          element('p', 'The host must send the exact listed item quantities to Unnyan [4317919] and include this token. The campaign cannot accept entries until the incoming Torn log confirms the complete deposit.'));
      }
      if (campaign.mediator_prize_deposited_at) card.append(element('p', 'Deposit verified: ' + displayDate(campaign.mediator_prize_deposited_at)));
      if (campaign.entry_sync_error || campaign.mediator_sync_error) card.append(element('p', 'Sync warning: ' + (campaign.entry_sync_error || campaign.mediator_sync_error)));
      const actions = element('div', '');
      actions.className = 'form-actions';
      const sync = element('button', 'Sync mediator logs');
      sync.type = 'button'; sync.className = 'secondary';
      sync.onclick = () => act(sync, async () => {
        const result = await request('/api/admin/mediator/campaigns/' + encodeURIComponent(campaign.id) + '/sync', {});
        statusNode.textContent = 'Sync complete · ' + (result.entries?.matched ?? 0) + ' entry transfer(s) checked · fixed prize deposit: ' + (result.prizeDeposit?.status || 'not required');
        await loadAdminMediator();
        await refresh();
      }, message => { statusNode.textContent = message; });
      const open = element('button', 'Open campaign');
      open.type = 'button'; open.className = 'secondary';
      open.onclick = () => {
        $('admin-mediator-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      };
      actions.append(sync, open);
      card.append(actions);
      root.append(card);
    }
  } catch (error) {
    root.replaceChildren(element('p', error.message));
  }
}
$('open-notifications').addEventListener('click', () => { void loadNotifications(true); });
$('close-host-profile').addEventListener('click', () => $('host-profile-dialog').close());
$('close-notifications').addEventListener('click', () => notificationsDialog.close());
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
let feedbackCampaignId;
let disputeCampaignId;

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
  profile.href = '/host?id=' + encodeURIComponent(draw.creator_id);
  profile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(draw.creator_id, profile); });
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

async function showHostProfile(playerId, trigger) {
  const root = $('host-profile-content');
  root.replaceChildren(element('p', 'Loading host profile…'));
  openDialog($('host-profile-dialog'), trigger);
  try {
    const data = await request('/api/hosts/' + encodeURIComponent(playerId));
    const host = data.host, stats = data.stats, reliability = stats.reliability;
    root.replaceChildren();
    const intro = detailSection(root, host.player_name || 'Torn player', 'Public host profile · Torn player #' + host.player_id);
    const scoreText = reliability.score == null
      ? `Building history · ${reliability.verified} verified · ${reliability.overdue} overdue`
      : `${reliability.score}/100 · ${reliability.verified} verified of ${reliability.assessed} assessed outcomes`;
    detailItem(intro, 'Host reliability', scoreText);
    detailItem(intro, 'Completed campaigns', String(stats.completedCampaigns));
    detailItem(intro, 'Active campaigns', String(stats.activeCampaigns));
    detailItem(intro, 'Cancelled campaigns', String(stats.cancelledCampaigns));
    detailItem(intro, 'Participant rating', stats.ratingCount
      ? `${Number(stats.averageRating).toFixed(2)} / 5 · ${stats.ratingCount} anonymous rating${stats.ratingCount === 1 ? '' : 's'}`
      : 'No participant ratings yet');
    if (stats.confirmedDisputes > 0) detailItem(intro, 'Confirmed participant concerns', String(stats.confirmedDisputes));
    detailItem(intro, 'Verified refunds', String(reliability.verifiedRefunds));
    detailItem(intro, 'Verified prize deliveries', String(reliability.verifiedPrizes));
    detailItem(intro, 'Overdue obligations', String(reliability.overdue));
    if (reliability.pending) detailItem(intro, 'Still being verified', String(reliability.pending));
    const note = element('p', 'Reliability uses only app-verifiable refunds and prize deliveries. An obligation becomes overdue after 72 hours only when the recipient has a stored Torn API key. Newer obligations and those without a key remain pending. A score appears after at least three assessed outcomes.');
    note.className = 'form-note';
    intro.append(note);
    const history = detailSection(root, 'Campaign history',
      data.campaignsHasMore ? 'Showing the 20 most recent campaigns.' : 'Public campaign activity only.');
    if (!data.campaigns.length) history.append(element('p', 'No campaigns yet.'));
    for (const campaign of data.campaigns) {
      const row = element('article', '');
      row.className = 'host-campaign-row';
      const state = campaign.cancelled_at ? 'Cancelled' : campaign.drawn_at ? 'Finalized'
        : campaign.paused_at != null ? 'Paused'
          : campaign.closes_at && Number(campaign.closes_at) <= Date.now() ? 'Closing' : 'Open';
      row.append(element('strong', campaign.title), element('span', state),
        element('small', `${campaign.entry_mode === 'transfer' ? 'Verified transfer' : 'Free entry'} · ${campaign.participant_count} participants`));
      const open = element('button', 'View campaign');
      open.type = 'button'; open.className = 'secondary';
      open.addEventListener('click', () => {
        $('host-profile-dialog').close();
        void showCampaignDetails({ id: campaign.id }, open);
      });
      row.append(open); history.append(row);
    }
    if (data.recentRefunds.length) {
      const refunds = detailSection(root, 'Recent verified refunds', 'Anonymized recipient-log-confirmed refunds.');
      const list = element('ul', '');
      for (const item of data.recentRefunds) list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
      refunds.append(list);
    }
    const torn = element('a', 'Open Torn profile ↗');
    torn.href = 'https://www.torn.com/profiles.php?XID=' + encodeURIComponent(host.player_id);
    torn.target = '_blank'; torn.rel = 'noopener noreferrer'; root.append(torn);
  } catch (error) { root.replaceChildren(element('p', error.message)); }
}

async function showCampaignDetails(draw, trigger) {
  const root = $('campaign-details-content');
  root.replaceChildren(element('p', 'Loading campaign details…'));
  openDialog(campaignDialog, trigger);
  try {
    const data = await request('/api/draws/' + encodeURIComponent(draw.id));
    const campaign = data.campaign;
    root.replaceChildren();
    root.classList.toggle('campaign-details-host', Boolean(data.isHost));
    const overview = detailSection(root, 'Campaign overview');
    const hostRow = element('div', '');
    hostRow.className = 'campaign-host-summary';
    hostRow.append(element('span', 'Hosted by'));
    const hostProfile = element('a', `${campaign.creator_name || 'Torn player'} [${campaign.creator_id}]`);
    hostProfile.href = '/host?id=' + encodeURIComponent(campaign.creator_id);
    hostProfile.addEventListener('click', event => { event.preventDefault(); void showHostProfile(campaign.creator_id, hostProfile); });
    hostRow.append(hostProfile);
    overview.append(hostRow);
    if (Number.isFinite(Number(campaign.host_completed_campaigns))) {
      detailItem(overview, 'Host history', `${campaign.host_completed_campaigns} completed campaigns · ${campaign.host_cancelled_campaigns || 0} cancelled`);
    }
    const reliability = campaign.host_reliability;
    if (reliability) {
      const assessed = Number(reliability.assessed || 0);
      const reliabilityText = reliability.score == null
        ? `Building history · ${reliability.verified} verified outcomes · ${reliability.overdue} overdue`
        : `${reliability.score}/100 · ${reliability.verified} verified of ${assessed} assessed outcomes`;
      detailItem(overview, 'Host reliability', reliabilityText);
      detailItem(overview, 'Verified refunds', String(reliability.verifiedRefunds || 0));
      detailItem(overview, 'Verified prize deliveries', String(reliability.verifiedPrizes || 0));
      detailItem(overview, 'Overdue obligations', `${reliability.overdueRefunds || 0} refunds · ${reliability.overduePrizes || 0} prizes`);
      if (Number(reliability.pending || 0) > 0) {
        detailItem(overview, 'Still being verified', `${reliability.pendingRefunds || 0} refunds · ${reliability.pendingPrizes || 0} prizes`);
      }
      if (data.hostRefundHistory?.length) {
        const history = detailSection(root, 'Recent verified refund history',
          'An anonymized record of refunds confirmed by recipients’ incoming Torn logs.');
        const list = element('ul', '');
        list.className = 'detail-bullet-list';
        for (const item of data.hostRefundHistory) {
          list.append(element('li', `${item.title} · verified ${displayDate(item.verified_at)}`));
        }
        history.append(list);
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
    if (campaign.entry_mode === 'transfer') {
      detailItem(overview, 'Entry requirement',
        `${campaign.quantity_per_ticket} ${campaign.entry_item} per entry${campaign.deposit_mode === 'range' && campaign.maximum_deposit ? ` (up to ${campaign.maximum_deposit})` : ''}`);
      if (campaign.mediator_enabled) {
        detailItem(overview, 'Item custody', 'All item entry transfers and item prizes for this campaign are routed through Unnyan [4317919], not the host.');
        const trustNotice = element('p', 'Important: this is a single-account, trust-based mediator arrangement, not insured or guaranteed escrow. The app verifies incoming transfers and checks outgoing transfers against recipients’ Torn logs, but it cannot force a manual payout or reverse a Torn transfer. Confirm the mediator account ID before sending items.');
        trustNotice.className = 'form-note mediator-trust-notice';
        overview.append(trustNotice);
      }
      if (campaign.mediator_prize_status && campaign.mediator_prize_status !== 'not_required') {
        detailItem(overview, 'Fixed item prizes', campaign.mediator_prize_status === 'ready'
          ? 'Received and verified by Unnyan.'
          : campaign.mediator_prize_status === 'review_required'
            ? 'Deposit needs administrator review. Enrollment is paused.'
            : 'Awaiting Unnyan’s verified incoming Torn log. Enrollment is not open yet.');
      }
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
      instructions.append(element('li', !campaign.mediator_enabled || String(campaign.entry_item).toLowerCase() === 'cash'
        ? `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to the campaign host.`
        : `Send ${campaign.quantity_per_ticket} ${campaign.entry_item} to Unnyan [4317919], the item mediator.`));
      instructions.append(element('li', 'Paste the code above into the Torn transfer message field.'));
      instructions.append(element('li', 'Use the same Torn account that enrolled in this campaign.'));
      tokenSection.append(instructions);
    } else if (campaign.entry_mode === 'transfer' && currentViewer && !data.isHost && !data.enrolled) {
      const tokenNotice = detailSection(root, 'Entry message code');
      tokenNotice.append(element('p', 'Enroll in this campaign first. Your unique transfer message code will appear here immediately after enrollment.'));
    }
    if (data.mediatorPrizeToken && (data.isHost || data.isAdmin)) {
      const deposit = detailSection(root, 'Host item-prize deposit',
        'Send the exact item quantities below from the host account to Unnyan [4317919]. The campaign will not accept entries until Unnyan’s incoming Torn log confirms the full deposit. Confirm the recipient ID carefully; transfers cannot be reversed by the app.');
      const token = element('code', data.mediatorPrizeToken);
      token.className = 'campaign-entry-token';
      const copy = element('button', 'Copy deposit token');
      copy.type = 'button'; copy.className = 'secondary';
      copy.onclick = async () => {
        try { await navigator.clipboard.writeText(data.mediatorPrizeToken); copy.textContent = 'Copied!'; }
        catch { token.classList.add('campaign-entry-token-selectable'); status('Select and copy the mediator deposit token.'); }
      };
      deposit.append(token, copy);
      const requirements = element('ul', '');
      requirements.className = 'detail-bullet-list';
      for (const prize of campaign.mediator_prize_requirements || []) {
        requirements.append(element('li', prize.quantity + ' × ' + prize.item + ' (item #' + prize.item_id + ')'));
      }
      deposit.append(requirements);
      detailItem(deposit, 'Deposit status', String(campaign.mediator_prize_status || 'awaiting_deposit').replaceAll('_', ' '));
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
      };
      for (const event of data.activity) {
        const item = element('li', '');
        const payload = event.payload || {};
        const detail = event.event_type === 'entry_verified'
          ? `${payload.playerName || 'Player'} · ${payload.quantity || ''} ${payload.item || ''}`
          : event.event_type === 'player_enrolled' ? (payload.playerName || 'Player enrolled') : '';
        item.append(element('strong', labels[event.event_type] || event.event_type.replaceAll('_', ' ')));
        if (detail) item.append(element('p', detail));
        item.append(element('time', displayDate(event.created_at)));
        timeline.append(item);
      }
      activitySection.append(timeline);
    }

    if (data.canReviewHost || data.hostFeedbackSubmitted || data.hostDisputeSubmitted) {
      const feedback = detailSection(root, 'Participant feedback',
        'Only anonymous rating totals and confirmed dispute counts appear on the public host profile. Your written notes are private to moderators.');
      if (data.hostFeedbackSubmitted) {
        detailItem(feedback, 'Your rating', 'You have already submitted feedback for this campaign.');
      } else if (data.canReviewHost) {
        const rate = element('button', 'Rate this host');
        rate.className = 'secondary';
        rate.onclick = () => {
          feedbackCampaignId = campaign.id;
          $('host-feedback-status').textContent = '';
          $('host-feedback-form').reset();
          openDialog($('host-feedback-dialog'), rate);
        };
        feedback.append(rate);
      }
      if (data.hostDisputeSubmitted) {
        detailItem(feedback, 'Private dispute', 'Your report is on file for moderator review.');
      } else if (data.canReviewHost) {
        const dispute = element('button', 'Report a host concern');
        dispute.className = 'secondary';
        dispute.onclick = () => {
          disputeCampaignId = campaign.id;
          $('host-dispute-status').textContent = '';
          $('host-dispute-form').reset();
          openDialog($('host-dispute-dialog'), dispute);
        };
        feedback.append(dispute);
      }
    }

    if (data.isHost && data.sync) {
      detailItem(overview, 'Log sync', data.sync.checked_through
        ? 'Checked through ' + displayDate(data.sync.checked_through)
        : 'No received logs checked yet');
      if (data.sync.last_error) detailItem(overview, 'Latest sync warning', data.sync.last_error);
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
        const detected = Boolean(data.entryDetected);
        const statusBadge = element('span', detected ? 'ENTRY DETECTED' : data.enrolled ? 'ENROLLED' : 'NOT ENROLLED');
        statusBadge.className = 'enrollment-status ' + (detected || data.enrolled ? 'is-enrolled' : 'is-not-enrolled');
        const statusRow = element('div', '');
        statusRow.className = 'enrollment-status-row';
        statusRow.append(statusBadge);
        statusRow.append(element('p', detected
          ? 'A matching incoming Torn transfer has been detected for your account.'
          : data.enrolled
            ? 'You are enrolled. Send the required asset using the campaign token shown above.'
            : 'Enroll first to receive your unique transfer message code.'));
        enrollment.append(statusRow);
        if (!data.enrolled && ['awaiting_deposit', 'review_required'].includes(campaign.mediator_prize_status)) {
          enrollment.append(element('p', 'Entry is temporarily locked until Unnyan verifies the host’s item-prize deposit.'));
        } else if (!data.enrolled && !campaign.cancelled_at && !campaign.drawn_at && (!campaign.closes_at || Number(campaign.closes_at) > Date.now())) {
          const enroll = element('button', 'Enroll and get transfer code');
          enroll.className = 'primary enrollment-action';
          enroll.onclick = () => act(enroll, async () => {
            await request('/api/draws/' + encodeURIComponent(campaign.id) + '/enroll', {});
            await showCampaignDetails(draw, trigger);
            await refresh();
          });
          enrollment.append(enroll);
        }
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
      let sync = null;
      if (!campaign.mediator_enabled || Number(data.sync?.owner_player_id) === Number(currentViewer?.id)) {
        sync = element('button', 'Sync received transfers');
        sync.disabled = campaign.paused_at != null;
        sync.className = 'secondary';
        sync.onclick = () => act(sync, async () => {
          const result = await request('/api/draws/' + draw.id + '/sync', {});
          status(`Sync checked ${result.matched ?? 0} matching transfers: ${result.counted ?? 0} counted, ${result.refunds ?? 0} flagged for refund, ${result.waiting ?? 0} awaiting eligibility.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      }
      const cancel = element('button', 'Cancel campaign');
      cancel.className = 'secondary';
      cancel.onclick = () => {
        const note = window.prompt('Why are you cancelling this campaign?');
        if (note === null) return;
        void act(cancel, async () => {
          const result = await request('/api/draws/' + draw.id + '/cancel', { note });
          status(`Campaign cancelled. ${result.refundsQueued ?? 0} refund task(s) queued; ${result.participantsNotified ?? 0} participant(s) notified.`);
          await showCampaignDetails(draw, trigger);
          await refresh();
        });
      };
      actions.append(pause, ...(sync ? [sync] : []), cancel);
    }
    if (data.submissions?.length) {
      const submissions = detailSection(root, data.isHost ? 'Verified entries' : 'Your entries');
      for (const submission of data.submissions) {
        detailItem(submissions,
          `${submission.player_name} [${submission.player_id}] · ${submission.quantity} ${campaign.entry_item ?? ''}`,
          `Status: ${submission.status} · ${new Date(Number(submission.created_at)).toLocaleString()}`);
      }
    }
    if (campaign.entry_mode === 'transfer' && (data.isHost || data.isAdmin || data.receipts?.length)) {
      const receipts = detailSection(
        root,
        data.isHost || data.isAdmin ? `All saved Torn logs (${data.receipts.length})` : 'Your saved transfer logs',
        data.isHost || data.isAdmin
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
      const refunds = detailSection(root, 'Refund status');
      for (const refund of data.refunds) {
        const verified = Boolean(refund.refund_verified_at);
        const ageHours = refund.refund_queued_at ? Math.max(0, (Date.now() - Number(refund.refund_queued_at)) / 3600000) : 0;
        const overdue = !verified && ageHours >= 24;
        const item = detailItem(refunds,
          `Player ${refund.sender_player_id} · ${refund.kind} · ${verified ? 'Received — verified from Torn logs' : overdue ? 'Pending over 24 hours' : 'Awaiting Torn log verification'}`,
          `${refund.reason} · ${JSON.stringify(refund.assets)}`);
        if ((data.isHost || data.isAdmin) && refund.refund_token) {
          const tokenLabel = element('strong', 'Refund message token');
          const token = element('code', refund.refund_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy refund token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(refund.refund_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the refund token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const refundFromMediator = Number(refund.refund_from_player_id || campaign.creator_id) === 4317919;
          item.append(element('p', refundFromMediator
            ? 'Unnyan must send these exact assets from Torn player #4317919 to this player and include the token. Receipt is marked complete only after the player’s incoming Torn log matches the token, sender and exact assets.'
            : 'Send the exact refund assets to this player in Torn and include this token in the transfer message. Receipt is marked complete only after the player’s incoming Torn log matches the token, your player ID, and the exact assets.'));
          if (verified && refund.refund_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + refund.refund_received_log_id));
          }
        } else if (!data.isHost) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log matched the refund token and expected assets.'
            : 'The app is checking your incoming Torn logs. No action is needed. Sign in with your Torn account to allow verification.'));
        }
        if (!verified && data.isHost && refund.refund_reminder_sent_at) {
          item.append(element('p', 'Reminder sent to host at ' + displayDate(refund.refund_reminder_sent_at)));
        }
        if (!verified && data.isHost && refund.refund_escalated_at) {
          item.append(element('p', 'Participant follow-up sent at ' + displayDate(refund.refund_escalated_at)));
        }
        if (!verified && overdue) {
          item.append(element('p', 'This refund has been pending for more than 24 hours. The status remains unverified until the recipient’s incoming Torn log confirms it.'));
        }
        if (verified) {
          item.append(element('p', `Verified at ${displayDate(refund.refund_verified_at)}${refund.refund_received_log_id ? ' · Torn log ' + refund.refund_received_log_id : ''}`));
        }
      }
    }
    if (data.winners?.length) {
      const winners = detailSection(root, 'Winners and prizes');
      if (campaign.winner_seed_commitment) {
        detailItem(winners, 'Draw fairness commitment', campaign.winner_seed_commitment);
        if (campaign.winner_seed) {
          detailItem(winners, 'Revealed draw seed', campaign.winner_seed);
          detailItem(winners, 'Verification', 'Hash the revealed seed with SHA-256 and compare it with the commitment above. The seed was committed before winner selection.');
        }
      }
      for (const winner of data.winners) {
        const verified = Boolean(winner.prize_verified_at);
        const item = detailItem(winners,
          `#${winner.prize_rank} · ${winner.player_name} [${winner.player_id}] · ${winner.quantity} ${winner.prize_item}`,
          verified ? 'Prize delivery verified from Torn logs' : 'Awaiting Torn log verification');
        if ((data.isHost || data.isAdmin) && winner.prize_token) {
          const tokenLabel = element('strong', 'Prize message token');
          const token = element('code', winner.prize_token);
          token.className = 'campaign-entry-token';
          const copyToken = element('button', 'Copy prize token');
          copyToken.className = 'secondary';
          copyToken.type = 'button';
          copyToken.onclick = async () => {
            try {
              await navigator.clipboard.writeText(winner.prize_token);
              copyToken.textContent = 'Copied!';
            } catch {
              token.classList.add('campaign-entry-token-selectable');
              status('Select and copy the prize token shown above.');
            }
          };
          item.append(tokenLabel, token, copyToken);
          const mediatorPrize = Number(winner.prize_sender_id) === 4317919;
          item.append(element('p', mediatorPrize
            ? 'Unnyan must send this exact prize from Torn player #4317919 to the winner and include this token. Delivery is marked complete only when the winner’s incoming Torn log matches the token, mediator sender ID, and exact item quantity.'
            : 'Send the exact prize to this winner in Torn and include this token in the transfer message. Delivery is marked complete only when the winner’s incoming Torn log matches this token, your player ID, and the exact prize asset and quantity.'));
          if (verified && winner.prize_received_log_id) {
            item.append(element('p', 'Verified incoming Torn log: ' + winner.prize_received_log_id));
          }
        } else if (String(winner.player_id) === String(currentViewer?.id)) {
          item.append(element('p', verified
            ? 'Your incoming Torn transfer log verified delivery of this prize.'
            : 'Prize delivery is awaiting verification from your incoming Torn logs. Sign in with your Torn account and keep your API key connected so the app can verify receipt automatically.'));
        } else if (!data.isHost && verified) {
          item.append(element('p', 'Prize delivery verified.'));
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
  const { viewer, isAdmin, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  currentIsAdmin = Boolean(isAdmin);
  $('open-admin-disputes').hidden = !currentIsAdmin;
  $('open-admin-mediator').hidden = !currentIsAdmin;
  if (requested !== revision) return;
  const previousViewerId = currentViewer?.id == null ? null : String(currentViewer.id);
  const nextViewerId = viewer?.id == null ? null : String(viewer.id);
  if (previousViewerId !== nextViewerId) campaignPageOpened = false;
  $('signin').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('open-create').hidden = !viewer;
  $('open-notifications').hidden = !viewer;
  $('player').textContent = viewer ? viewer.name + ' [' + viewer.id + ']' : '';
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
$('close-host-feedback').onclick = () => $('host-feedback-dialog').close();
$('close-host-dispute').onclick = () => $('host-dispute-dialog').close();
$('host-feedback-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = feedbackCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/feedback', {
      rating: Number(form.elements.rating.value), note: form.elements.note.value.trim(),
    });
    $('host-feedback-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your anonymous host rating has been submitted.');
  }, message => { $('host-feedback-status').textContent = message; });
};
$('host-dispute-form').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const id = disputeCampaignId;
  void act(event.submitter, async () => {
    await request('/api/draws/' + encodeURIComponent(id) + '/dispute', {
      category: form.elements.category.value, details: form.elements.details.value.trim(),
    });
    $('host-dispute-dialog').close();
    $('campaign-dialog').close();
    await showCampaignDetails({ id }, $('draws'));
    status('Your private dispute has been submitted for moderator review.');
  }, message => { $('host-dispute-status').textContent = message; });
};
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
$('close-signin').onclick = () => $('signin-dialog').close();
$('signin-dialog').addEventListener('click', event => {
  if (event.target === $('signin-dialog')) $('signin-dialog').close();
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
      ? 'Campaign created. Send ' + (created.mediatorPlayerId ? 'item entries to Unnyan [4317919]' : 'cash entries to the campaign host') + ' and include this exact message token: ' + created.entryToken
      : 'Draw created.');
    if (created.mediatorPrizeToken) {
      status('Campaign created but enrollment is locked. Send the listed fixed item prizes to Unnyan [4317919] with this deposit token: ' + created.mediatorPrizeToken);
    }
    await refresh();
    if (created.mediatorPlayerId && created.id) await showCampaignDetails({ id: created.id }, $('draws'));
  }, message => { $('create-status').textContent = message; });
};
refresh().then(() => {
  if (location.pathname === '/host') {
    const playerId = new URL(location.href).searchParams.get('id');
    if (playerId) void showHostProfile(playerId);
  }
}).catch(error => {
  status(error.message);
  $('draws').replaceChildren();
});
