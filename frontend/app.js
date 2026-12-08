const state = { user: null, page: 'home', authMode: 'login', stories: [], posts: [], chats: [], activeChatId: null, socket: null, toastTimer: null };
const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}
function initials(name = '') { return [...name.trim()].slice(0, 1).join('') || '؟'; }
function toFa(value) { return String(value).replace(/[0-9]/g, d => '۰۱۲۳۴۵۶۷۸۹'[Number(d)]); }
function timeAgo(value) {
  const date = new Date(value);
  const seconds = Math.max(0, Math.floor((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return 'همین الان';
  if (seconds < 3600) return `${toFa(Math.floor(seconds / 60))} دقیقه پیش`;
  if (seconds < 86400) return `${toFa(Math.floor(seconds / 3600))} ساعت پیش`;
  return date.toLocaleDateString('fa-IR', { month: 'short', day: 'numeric' });
}
function showToast(message) {
  const toast = $('#toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove('show'), 2600);
}
async function api(path, options = {}) {
  const response = await fetch(path, { credentials: 'same-origin', ...options,
    headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) } });
  let data = {};
  try { data = await response.json(); } catch (_) {}
  if (!response.ok) {
    const detail = Array.isArray(data.detail) ? data.detail.map(x => x.msg).join('، ') : data.detail;
    throw new Error(detail || `خطا (${response.status})`);
  }
  return data;
}
function jsonBody(data) { return JSON.stringify(data); }
function closeSocket() {
  if (state.socket) { state.socket.onclose = null; state.socket.close(); state.socket = null; }
}
function setPage(page) {
  state.page = page;
  $$('.page').forEach(section => section.classList.toggle('active-page', section.id === `page-${page}`));
  $$('.nav-item, .mobile-nav-item').forEach(button => button.classList.toggle('active', button.dataset.page === page));
  const titles = { home: 'خانه', chats: 'گفتگوها', stories: 'استوری‌ها', game: 'جرأت یا حقیقت', voice: 'اتاق صوتی', profile: 'پروفایل' };
  $('#page-title').textContent = titles[page] || 'SocialNetwork';
  if (page !== 'chats') closeSocket();
  if (page === 'chats') loadChats();
  if (page === 'stories') loadStories(true);
}
function setUser(user) {
  state.user = user;
  if (!user) {
    $('#auth-screen').classList.remove('hidden');
    $('#app-shell').classList.add('hidden');
    $('#mobile-nav').classList.add('hidden');
    return;
  }
  $('#auth-screen').classList.add('hidden');
  $('#app-shell').classList.remove('hidden');
  $('#mobile-nav').classList.remove('hidden');
  $('#welcome-name').textContent = user.display_name;
  $('#top-avatar').textContent = initials(user.display_name);
  $('#composer-avatar').textContent = initials(user.display_name);
  $('#right-avatar').textContent = initials(user.display_name);
  $('#profile-avatar').textContent = initials(user.display_name);
  $('#profile-name').textContent = user.display_name;
  $('#profile-username').textContent = `@${user.username}`;
  $('#right-name').textContent = user.display_name;
  $('#right-username').textContent = `@${user.username}`;
  loadHome();
}
async function loadHome() {
  await Promise.allSettled([loadFeed(), loadStories(false), loadChats()]);
}
function switchAuthMode(mode) {
  state.authMode = mode;
  $$('.auth-tab').forEach(tab => tab.classList.toggle('active', tab.dataset.authMode === mode));
  $('#display-name-wrap').classList.toggle('hidden', mode !== 'register');
  $('#password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  $('#auth-submit').innerHTML = mode === 'register' ? 'ساخت حساب <span>✦</span>' : 'ورود به حساب <span>←</span>';
  $('#auth-error').textContent = '';
}

$$('.auth-tab').forEach(button => button.addEventListener('click', () => switchAuthMode(button.dataset.authMode)));
$('#auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const error = $('#auth-error'); error.textContent = '';
  const submit = $('#auth-submit'); submit.disabled = true;
  const payload = { username: $('#username').value.trim(), password: $('#password').value };
  if (state.authMode === 'register') payload.display_name = $('#display-name').value.trim();
  try {
    const data = await api(`/api/auth/${state.authMode}`, { method: 'POST', body: jsonBody(payload) });
    setUser(data.user);
    showToast(state.authMode === 'register' ? 'حساب کاربری ساخته شد؛ خوش اومدی!' : 'خوش برگشتی!');
  } catch (err) { error.textContent = err.message; }
  finally { submit.disabled = false; }
});
$('#logout-button').addEventListener('click', async () => {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch (_) {}
  closeSocket(); setUser(null); showToast('از حساب خارج شدی.');
});
$('#top-avatar').addEventListener('click', () => setPage('profile'));

$$('[data-page]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)));

function makeAvatar(name, className = 'avatar') { return el('div', className, initials(name)); }
function renderFeed(posts) {
  state.posts = posts;
  const target = $('#feed-list'); target.replaceChildren();
  if (!posts.length) { target.append(el('div', 'empty-loading', 'هنوز نوشته‌ای منتشر نشده؛ اولین نوشته را تو منتشر کن!')); return; }
  posts.forEach(post => {
    const card = el('article', 'post-card');
    const head = el('div', 'post-author');
    head.append(makeAvatar(post.author.display_name));
    const info = el('div', 'post-author-info'); info.append(el('b', '', post.author.display_name), el('small', '', `@${post.author.username}`));
    head.append(info, el('span', 'post-time', timeAgo(post.created_at)));
    const body = el('p', 'post-body', post.body);
    const actions = el('div', 'post-actions');
    const react = el('button', `post-action ${post.my_reaction ? 'selected' : ''}`);
    react.type = 'button'; react.append(el('span', 'emoji', post.my_reaction || '💙'), document.createTextNode(toFa(Object.values(post.reactions || {}).reduce((a,b)=>a+b,0))));
    react.title = 'واکنش';
    react.addEventListener('click', async () => {
      try { const result = await api(`/api/posts/${post.id}/reaction`, { method: 'POST', body: jsonBody({ emoji: '💙' }) }); post.my_reaction = result.my_reaction; post.reactions = result.reactions; renderFeed(state.posts); }
      catch (err) { showToast(err.message); }
    });
    const commentButton = el('button', 'post-action', `◌  پاسخ‌ها (${toFa(post.comments_count)})`);
    commentButton.addEventListener('click', () => toggleComments(post, card));
    actions.append(react, commentButton);
    card.append(head, body, actions);
    target.append(card);
  });
}
async function loadFeed() {
  try { const data = await api('/api/posts'); renderFeed(data.posts); }
  catch (err) { $('#feed-list').replaceChildren(el('div', 'empty-loading', err.message)); }
}
$('#post-body').addEventListener('input', event => { $('#post-count').textContent = `${toFa(event.target.value.length)} / ۱۲۰۰`; });
$('#post-form').addEventListener('submit', async event => {
  event.preventDefault();
  const body = $('#post-body').value.trim(); if (!body) return;
  try { await api('/api/posts', { method: 'POST', body: jsonBody({ body }) }); $('#post-body').value = ''; $('#post-count').textContent = '۰ / ۱۲۰۰'; await loadFeed(); showToast('نوشته‌ات منتشر شد.'); }
  catch (err) { showToast(err.message); }
});
async function toggleComments(post, card) {
  const current = $('.post-comments', card);
  if (current) { current.remove(); return; }
  const wrap = el('div', 'post-comments'); wrap.append(el('div', 'comment-list', 'در حال دریافت پاسخ‌ها…'));
  const form = el('form', 'comment-form'); const input = el('input'); input.placeholder = 'پاسخت را بنویس…'; input.maxLength = 500; input.required = true;
  const send = el('button', '', 'ارسال'); send.type = 'submit'; form.append(input, send);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const body = input.value.trim(); if (!body) return;
    try { await api(`/api/posts/${post.id}/comments`, { method: 'POST', body: jsonBody({ body }) }); input.value = ''; post.comments_count += 1; await refreshComments(); }
    catch (err) { showToast(err.message); }
  });
  wrap.append(form); card.append(wrap);
  async function refreshComments() {
    const data = await api(`/api/posts/${post.id}/comments`); const list = $('.comment-list', wrap); list.replaceChildren();
    if (!data.comments.length) list.append(el('p', 'empty-small', 'اولین نفری باش که پاسخ می‌دهد.'));
    data.comments.forEach(comment => { const item = el('div', 'comment-item'); item.append(el('b', '', comment.author.display_name), document.createTextNode(comment.body)); list.append(item); });
  }
  refreshComments().catch(err => showToast(err.message));
}

function renderStories(stories, target) {
  target.replaceChildren();
  if (!stories.length) { target.append(el('div', 'empty-small', 'هنوز استوری فعالی وجود ندارد.')); return; }
  stories.forEach(story => {
    const card = el('button', target.id === 'story-strip' ? 'story-chip' : 'story-card');
    if (target.id === 'story-strip') {
      const ring = el('span', 'story-ring'); ring.append(el('span', 'story-ring-inner', initials(story.author.display_name)));
      card.append(ring, el('span', '', story.author.display_name));
    } else {
      card.append(el('small', '', `${story.author.display_name} · ${timeAgo(story.created_at)}`), el('p', '', story.body), el('small', '', `تا ${new Date(story.expires_at).toLocaleTimeString('fa-IR', { hour: '2-digit', minute: '2-digit' })}`));
    }
    card.addEventListener('click', () => openStory(story)); target.append(card);
  });
}
async function loadStories(includeGrid) {
  try {
    const data = await api('/api/stories'); state.stories = data.stories;
    renderStories(data.stories, $('#story-strip'));
    if (includeGrid || state.page === 'stories') renderStories(data.stories, $('#story-grid'));
  } catch (err) { $('#story-strip').replaceChildren(el('div', 'empty-small', err.message)); }
}
function openStory(story) {
  $('#modal-title').textContent = `استوری ${story.author.display_name}`;
  const content = el('div', 'story-view');
  const text = el('p', '', story.body); text.style.cssText = 'font-size:17px;line-height:2.2;white-space:pre-wrap;padding:22px 12px;background:linear-gradient(145deg,#354d77,#443766);border-radius:16px;text-align:center';
  content.append(text, el('p', 'modal-help', `منتشرشده ${timeAgo(story.created_at)} · حذف خودکار پس از ۲۴ ساعت`));
  showModal('استوری', content);
}
function showModal(title, content) {
  $('#modal-title').textContent = title; const root = $('#modal-content'); root.replaceChildren(content); $('#modal-root').classList.remove('hidden');
}
function closeModal() { $('#modal-root').classList.add('hidden'); $('#modal-content').replaceChildren(); }
$$('[data-close-modal]').forEach(button => button.addEventListener('click', closeModal));
function storyForm() {
  const form = el('form', 'modal-form'); const label = el('label', '', 'متن استوری');
  const input = el('textarea', 'modal-textarea'); input.maxLength = 240; input.required = true; input.placeholder = 'یک لحظه کوتاه را تعریف کن…';
  const hint = el('p', 'modal-help', 'این استوری پس از ۲۴ ساعت از فهرست نمایش حذف می‌شود.');
  const submit = el('button', 'primary-button wide', 'انتشار استوری'); submit.type = 'submit'; label.append(input); form.append(label, hint, submit);
  form.addEventListener('submit', async event => { event.preventDefault(); try { await api('/api/stories', { method: 'POST', body: jsonBody({ body: input.value.trim() }) }); closeModal(); await loadStories(true); showToast('استوری منتشر شد.'); } catch (err) { showToast(err.message); } });
  return form;
}
$('#new-story-button').addEventListener('click', () => showModal('ساخت استوری تازه', storyForm()));
function addStoryButton() {
  const button = el('button', 'story-chip add-story'); const ring = el('span', 'story-ring'); ring.append(el('span', 'story-ring-inner', '+')); button.append(ring, el('span', '', 'استوری تو'));
  button.addEventListener('click', () => showModal('ساخت استوری تازه', storyForm())); return button;
}
const oldRenderStories = renderStories;
// Keep the create-story shortcut at the start of the horizontal strip.
const renderStoriesWithAdd = (stories, target) => { oldRenderStories(stories, target); if (target.id === 'story-strip') target.prepend(addStoryButton()); };

async function loadChats() {
  try { const data = await api('/api/chats'); state.chats = data.chats; renderChats(); }
  catch (err) { $('#chat-list').replaceChildren(el('div', 'empty-small', err.message)); }
}
function renderChats() {
  const list = $('#chat-list'); list.replaceChildren();
  if (!state.chats.length) { list.append(el('div', 'empty-small', 'هنوز گفتگویی نداری.')); return; }
  state.chats.forEach(chat => {
    const other = chat.members.find(member => member.id !== state.user.id) || state.user;
    const button = el('button', `chat-list-item ${state.activeChatId === chat.id ? 'active' : ''}`);
    button.append(makeAvatar(chat.is_group ? 'گ' : other.display_name, 'avatar'));
    const info = el('span'); info.append(el('b', '', chat.title), el('small', '', chat.last_message)); button.append(info);
    button.addEventListener('click', () => openChat(chat)); list.append(button);
  });
}
async function openChat(chat) {
  state.activeChatId = chat.id; renderChats(); closeSocket();
  const windowNode = $('#chat-window'); windowNode.replaceChildren();
  const head = el('div', 'chat-window-head'); head.append(makeAvatar(chat.is_group ? 'گ' : chat.title)); const title = el('div'); title.append(el('b', '', chat.title), el('small', '', chat.is_group ? `${toFa(chat.members.length)} عضو` : 'گفتگوی خصوصی')); head.append(title);
  const messages = el('div', 'chat-messages'); messages.id = 'active-chat-messages';
  const form = el('form', 'chat-compose'); const input = el('input'); input.placeholder = 'پیامت را بنویس…'; input.maxLength = 2000; input.autocomplete = 'off'; const send = el('button', '', 'ارسال'); send.type = 'submit'; form.append(input, send);
  form.addEventListener('submit', event => { event.preventDefault(); const body = input.value.trim(); if (!body) return; if (!state.socket || state.socket.readyState !== WebSocket.OPEN) { showToast('اتصال گفتگو برقرار نیست؛ دوباره وارد شو.'); return; } state.socket.send(JSON.stringify({ body })); input.value = ''; });
  windowNode.append(head, messages, form);
  try {
    const data = await api(`/api/chats/${chat.id}/messages`); data.messages.forEach(message => appendMessage(message, messages)); messages.scrollTop = messages.scrollHeight;
  } catch (err) { showToast(err.message); }
  connectChatSocket(chat.id);
}
function appendMessage(message, target = $('#active-chat-messages')) {
  if (!target) return;
  const mine = message.sender?.id === state.user.id;
  const bubble = el('div', `message-bubble ${mine ? 'mine' : ''}`);
  bubble.append(document.createTextNode(message.body), el('small', '', mine ? 'تو' : message.sender?.display_name || 'کاربر'));
  target.append(bubble); target.scrollTop = target.scrollHeight;
}
function connectChatSocket(roomId) {
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  const socket = new WebSocket(`${scheme}://${location.host}/ws/chat/${roomId}`); state.socket = socket;
  socket.onmessage = event => {
    try { const data = JSON.parse(event.data); if (data.type === 'message') appendMessage(data.message); }
    catch (_) {}
  };
  socket.onclose = () => { if (state.socket === socket && state.page === 'chats') showToast('اتصال گفتگو قطع شد؛ دوباره گفتگو را باز کن.'); };
  socket.onerror = () => socket.close();
}
function newChatForm() {
  const form = el('form', 'modal-form');
  const titleLabel = el('label', '', 'نام گروه (برای گفتگوی خصوصی خالی بگذار)'); const titleInput = el('input', 'modal-input'); titleInput.maxLength = 60; titleInput.placeholder = 'مثلاً گروه دوستان'; titleLabel.append(titleInput);
  const usersLabel = el('label', '', 'نام کاربری اعضا'); const usersInput = el('input', 'modal-input'); usersInput.placeholder = 'مثلاً ali, sara'; usersInput.dir = 'ltr'; usersLabel.append(usersInput);
  const hint = el('p', 'modal-help', 'برای گفتگوی خصوصی یک نام کاربری بنویس. برای گروه، چند نام را با ویرگول جدا کن.');
  const error = el('p', 'form-error'); const submit = el('button', 'primary-button wide', 'ساخت گفتگو'); submit.type = 'submit'; form.append(titleLabel, usersLabel, hint, error, submit);
  form.addEventListener('submit', async event => {
    event.preventDefault(); const names = usersInput.value.split(',').map(x => x.trim()).filter(Boolean);
    try { const data = await api('/api/chats', { method: 'POST', body: jsonBody({ member_usernames: names, title: titleInput.value.trim() }) }); closeModal(); await loadChats(); const chat = state.chats.find(x => x.id === data.chat.id) || data.chat; openChat(chat); showToast('گفتگو ساخته شد.'); }
    catch (err) { error.textContent = err.message; }
  });
  return form;
}
$('#new-chat-button').addEventListener('click', () => showModal('شروع گفتگوی تازه', newChatForm()));

const gamePrompts = {
  truth: ['چه مهارتی را دوست داری یاد بگیری؟', 'آخرین چیزی که واقعاً خوشحالت کرد چه بود؟', 'اگر می‌توانستی یک روز در یک شهر دیگر زندگی کنی، کجا را انتخاب می‌کردی؟', 'کدام فیلم یا انیمیشن را می‌توانی چند بار ببینی؟', 'چه عادتی را دوست داری در خودت قوی‌تر کنی؟', 'بهترین خاطره‌ات از یک روز معمولی چیست؟', 'اگر یک قدرت خیالی داشتی، چه قدرتی انتخاب می‌کردی؟'],
  dare: ['در ۲۰ ثانیه یک داستان خنده‌دار سه‌جمله‌ای بساز.', 'اسم سه خوراکی موردعلاقه‌ات را با صدای گزارشگر مسابقه بگو.', 'یک شکلک انتخاب کن و با سه جمله داستانش را تعریف کن.', 'برای یک وسیله نزدیکت یک تبلیغ بامزه بساز.', 'یک تعریف واقعی و محترمانه از یکی از دوستانت بگو.', 'یک اسم عجیب برای یک سیاره خیالی انتخاب کن.', 'بدون استفاده از حرف «م»، یک جمله کوتاه بگو.']
};
let lastPrompt = '';
function choosePrompt(kind) {
  const pool = gamePrompts[kind].filter(item => item !== lastPrompt); const prompt = pool[Math.floor(Math.random() * pool.length)]; lastPrompt = prompt;
  $('#game-result-kind').textContent = kind === 'truth' ? 'حقیقت' : 'جرأت'; $('#game-result-text').textContent = prompt; $('#game-result').classList.remove('hidden');
}
$$('[data-game-choice]').forEach(button => button.addEventListener('click', () => choosePrompt(button.dataset.gameChoice)));
$('#next-game-button').addEventListener('click', () => choosePrompt($('#game-result-kind').textContent === 'حقیقت' ? 'truth' : 'dare'));

async function boot() {
  try { const data = await api('/api/auth/me'); setUser(data.user); }
  catch (_) { setUser(null); }
}
// Replace the story renderer with the version that includes the quick-create shortcut.
renderStories = renderStoriesWithAdd;
boot();
