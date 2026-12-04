import { drawInvitation, drawInvitationLink } from './draw-invitation.mjs';

const $ = id => document.getElementById(id);
const invitation = drawInvitation(location.href);
const status = message => { $('status').textContent = message; };
let revision = 0;

async function request(path, body) {
  const response = await fetch(path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

async function act(button, task) {
  button.disabled = true;
  status('');
  try { await task(); } catch (error) { status(error.message); }
  finally { button.disabled = false; }
}

function card(draw, viewer, host) {
  const node = element('article', '');
  node.append(element('h3', draw.title));
  if (draw.description) node.append(element('p', draw.description));
  node.append(element('p', `${draw.entry_count} entries · Closes ${new Date(draw.closes_at).toLocaleString()}`));
  if (draw.drawn_at !== null) {
    node.append(element('p', draw.winner_id ? `Winner: ${draw.winner_name} [${draw.winner_id}]` : 'Closed with no entries.'));
  } else if (draw.entered) {
    node.append(element('p', 'Your entry is confirmed.'));
  } else if (viewer && !host && draw.closes_at > Date.now()) {
    const enter = element('button', 'Enter free');
    enter.onclick = () => act(enter, async () => {
      await request('/api/draws/' + draw.id + '/enter', {});
      status('Your entry is confirmed.');
      await refresh();
    });
    node.append(enter);
  }
  const link = element('a', 'Shareable draw link');
  link.href = drawInvitationLink(location.href, draw.id);
  const share = element('p', '');
  share.append(link);
  node.append(share);
  return node;
}

async function refresh() {
  const requested = ++revision;
  const { viewer, host, campaigns } = await request(invitation ? '/api/draws?draw=' + invitation : '/api/draws');
  if (requested !== revision) return;
  $('login').hidden = Boolean(viewer);
  $('account').hidden = !viewer;
  $('host').hidden = !host;
  $('player').textContent = viewer ? `Signed in as ${viewer.name} [${viewer.id}]` : '';
  const ordered = [...campaigns].sort((a, b) => Number(b.id === invitation) - Number(a.id === invitation));
  $('draws').replaceChildren(...(ordered.length ? ordered.map(draw => card(draw, viewer, host)) : [element('p', 'No draws yet.')]));
}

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

$('create').onsubmit = event => {
  event.preventDefault();
  const form = event.currentTarget;
  const { title, description, closes } = form.elements;
  void act(event.submitter, async () => {
    await request('/api/draws', { title: title.value, description: description.value, closesAt: new Date(closes.value).valueOf() });
    form.reset();
    status('Draw created.');
    await refresh();
  });
};
refresh().catch(error => status(error.message));
