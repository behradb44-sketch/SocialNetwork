// Online rooms: Socket.IO text chat and peer-to-peer voice via WebRTC.
let activeRoomId = "";
let activeRoom = null;
let activeRoomReplyTo = "";
let activeRoomInviteToken = "";
let activeRoomInviteLink = "";
let activeRoomFilter = "all";
let roomsSocket = null;
let localAudioStream = null;
let rtcIceServers = [{ urls: "stun:stun.l.google.com:19302" }];
let rtcConfigLoaded = false;
const peerConnections = new Map();
const ROOM_TYPES = {
  text: { title: "اتاق متنی", sub: "گفت‌وگو با پیام، پاسخ و واکنش", icon: "▤" },
  voice: { title: "اتاق صوتی", sub: "گفت‌وگوی زنده صوتی و ارسال پیام", icon: "◖" }
};

function roomApi(path, options = {}) { return api(path, options); }
function roomById(id) { return [...(state.rooms || []), ...(state.privateRooms || [])].find(room => room.id === id); }
function roomEscape(value = "") { return escapeHTML(value); }
function idSuffix() { return Math.random().toString(36).slice(2, 8); }

async function refreshRooms() {
  const list = document.getElementById("roomList");
  const workspace = document.getElementById("roomWorkspace");
  const browse = document.getElementById("roomBrowse");
  if (!list || !workspace || !browse || !currentUser) return;
  try {
    const data = await roomApi("/api/rooms");
    state.rooms = data.rooms || [];
    state.privateRooms = data.privateRooms || [];
    if (activeRoomId && activeRoom) {
      const found = [...state.rooms, ...state.privateRooms].find(room => room.id === activeRoomId);
      if (found) {
        browse.hidden = true; workspace.hidden = false;
        activeRoom = { ...activeRoom, ...found };
        renderRoomMembers();
        return;
      }
      leaveVoicePeers(); activeRoomId = ""; activeRoom = null; activeRoomReplyTo = ""; activeRoomInviteToken = ""; activeRoomInviteLink = "";
      toast("این اتاق منقضی شده و حذف شده است.");
    }
    workspace.hidden = true; browse.hidden = false;
    const rooms = state.rooms.filter(room => activeRoomFilter === "all" || room.type === activeRoomFilter);
    const privateRooms = state.privateRooms.filter(room => activeRoomFilter === "all" || room.type === activeRoomFilter);
    list.innerHTML = rooms.length ? rooms.map(room => {
      const meta = ROOM_TYPES[room.type];
      const count = (room.members || []).length;
      return `<article class="room-card">
        <div class="room-card-icon ${room.type}">${meta.icon}</div>
        <div class="room-card-info"><div class="room-card-title"><strong>${roomEscape(room.name)}</strong><span class="room-type-pill ${room.type}">${meta.title}</span>${room.isPrivate?'<span class="room-private-pill">🔒 خصوصی</span>':''}</div>
          <p>${meta.sub}</p><div class="room-card-meta"><span>♙ ${count} نفر آنلاین</span><span>• حذف خودکار: ${room.expiresAt ? new Date(room.expiresAt).toLocaleString("fa-IR", { hour: "2-digit", minute: "2-digit", month: "short", day: "numeric" }) : "۲۴ ساعت"}</span></div>
        </div><button class="outline-btn room-enter" data-room-enter="${room.id}">ورود</button>${room.owner===currentUser.id?`<button class="danger-btn room-delete" data-room-delete="${room.id}" title="حذف اتاق">حذف</button>`:""}</article>`;
    }).join("") : `<div class="empty-state">هنوز اتاقی ساخته نشده. اولین اتاق متنی یا صوتی رو بساز!</div>`;
    list.querySelectorAll("[data-room-enter]").forEach(button => button.onclick = () => openRoom(button.dataset.roomEnter));
    list.querySelectorAll("[data-room-delete]").forEach(button => button.onclick = () => deleteOwnedRoom(button.dataset.roomDelete));
    const privateArea = document.getElementById("privateRoomArea");
    const privateList = document.getElementById("privateRoomList");
    privateArea.hidden = !privateRooms.length;
    privateList.innerHTML = privateRooms.map(room => {
      const meta=ROOM_TYPES[room.type], count=(room.members||[]).length;
      return `<article class="room-card"><div class="room-card-icon ${room.type}">${meta.icon}</div><div class="room-card-info"><div class="room-card-title"><strong>${roomEscape(room.name)}</strong><span class="room-type-pill ${room.type}">${meta.title}</span><span class="room-private-pill">🔒 خصوصی</span></div><p>اتاق خصوصی · قابل مشاهده فقط برای اعضای مجاز</p><div class="room-card-meta"><span>♙ ${count} نفر آنلاین</span><span>• انقضا: ${new Date(room.expiresAt).toLocaleString("fa-IR",{hour:"2-digit",minute:"2-digit",month:"short",day:"numeric"})}</span></div></div><button class="outline-btn room-enter" data-room-enter="${room.id}">ورود</button>${room.owner===currentUser.id?`<button class="danger-btn room-delete" data-room-delete="${room.id}">حذف</button>`:""}</article>`;
    }).join("");
    privateList.querySelectorAll("[data-room-enter]").forEach(button=>button.onclick=()=>openRoom(button.dataset.roomEnter));
    privateList.querySelectorAll("[data-room-delete]").forEach(button=>button.onclick=()=>deleteOwnedRoom(button.dataset.roomDelete));
  } catch (error) { toast(error.message || "دریافت اتاق‌ها انجام نشد."); }
}
window.refreshRooms = refreshRooms;

function connectRoomsSocket() {
  if (!window.io || !currentUser) return;
  if (roomsSocket?.connected) return;
  if (roomsSocket) roomsSocket.disconnect();
  roomsSocket = window.io({ withCredentials: true, reconnection: true, reconnectionAttempts: Infinity, timeout: 15000 });
  roomsSocket.on("connect", () => {
    if (activeRoomId) joinSocketRoom(activeRoomId);
    else handlePrivateRoomInvite();
  });
  roomsSocket.on("connect_error", () => toast("اتصال زنده برقرار نشد؛ اتصال اینترنت را بررسی کن."));
  roomsSocket.on("room:deleted", ({ roomId } = {}) => {
    if (activeRoomId !== roomId) { refreshRooms(); return; }
    leaveVoicePeers(); activeRoomId = ""; activeRoom = null; activeRoomReplyTo = ""; activeRoomInviteToken = ""; activeRoomInviteLink = "";
    document.getElementById("roomWorkspace").hidden = true; document.getElementById("roomBrowse").hidden = false;
    toast("صاحب اتاق، آن را حذف کرد."); refreshRooms();
  });
  roomsSocket.on("room:expired", ({ roomId } = {}) => {
    if (activeRoomId !== roomId) return;
    leaveVoicePeers();
    activeRoomId = ""; activeRoom = null; activeRoomReplyTo = ""; activeRoomInviteToken = ""; activeRoomInviteLink = "";
    const workspace = document.getElementById("roomWorkspace");
    const browse = document.getElementById("roomBrowse");
    if (workspace) workspace.hidden = true;
    if (browse) browse.hidden = false;
    toast("۲۴ ساعت اتاق تمام شد؛ اتاق و پیام‌هایش حذف شدند.");
    refreshRooms();
  });
  roomsSocket.on("disconnect", () => {
    if (activeRoomId) updateVoiceStatus("اتصال قطع شد؛ در حال تلاش برای اتصال دوباره...");
  });
  roomsSocket.on("room:members", members => {
    if (!activeRoom) return;
    activeRoom.members = members || [];
    renderRoomMembers();
  });
  roomsSocket.on("room:member-joined", member => {
    if (!activeRoom) return;
    activeRoom.members = [...(activeRoom.members || []).filter(x => x.id !== member.id), member];
    renderRoomMembers();
  });
  roomsSocket.on("room:message", message => {
    if (!activeRoom || activeRoom.id !== activeRoomId) return;
    message.author = message.author === currentUser.id ? "me" : message.author;
    if (!activeRoom.messages.some(item => item.id === message.id)) activeRoom.messages.push(message);
    renderRoomMessages(true);
  });
  roomsSocket.on("room:like-update", update => {
    const msg = activeRoom?.messages?.find(item => item.id === update.messageId);
    if (!msg) return;
    msg.likes = update.likes;
    if (update.userId === currentUser.id) msg.liked = update.liked;
    renderRoomMessages(false);
  });
  roomsSocket.on("rtc:signal", async ({ fromUserId, signal }) => {
    if (activeRoom?.type !== "voice") return;
    try { await handleRtcSignal(fromUserId, signal); }
    catch (error) { console.warn("WebRTC signal error", error); updateVoiceStatus("ارتباط صوتی این عضو برقرار نشد."); }
  });
}
window.connectRoomsSocket = connectRoomsSocket;

function disconnectRoomsSocket() {
  leaveVoicePeers();
  if (roomsSocket) { roomsSocket.disconnect(); roomsSocket = null; }
  activeRoomId = ""; activeRoom = null; activeRoomReplyTo = ""; activeRoomInviteToken = ""; activeRoomInviteLink = "";
}
window.disconnectRoomsSocket = disconnectRoomsSocket;

function openCreateRoomModal() {
  openModal(`<h2 id="modalTitle">ساخت اتاق جدید</h2><p>اسم اتاق و نوع گفت‌وگو رو انتخاب کن.</p>
    <div class="field"><label>نام اتاق</label><input id="newRoomName" maxlength="36" placeholder="مثلاً دورهمی دوستانه" required></div>
    <div class="field"><label>نوع اتاق</label><div class="room-type-choices">
      <label><input type="radio" name="roomType" value="text" checked><span><b>▤ اتاق متنی</b><small>فقط پیام، پاسخ و واکنش</small></span></label>
      <label><input type="radio" name="roomType" value="voice"><span><b>◖ اتاق صوتی</b><small>میکروفون زنده و گفت‌وگوی متنی</small></span></label>
    </div></div>
    <div class="field room-privacy-field"><label class="room-private-choice"><input type="checkbox" id="newRoomPrivate"><span><b>🔒 اتاق خصوصی</b><small>در فهرست عمومی نمایش داده نمی‌شود؛ ورود فقط با لینک دعوت.</small></span></label></div>
    <div class="modal-actions"><button class="primary-btn" id="saveNewRoom">ساخت اتاق آنلاین</button><button class="secondary-btn" id="cancelNewRoom">انصراف</button></div>`);
  document.getElementById("cancelNewRoom").onclick = closeModal;
  document.getElementById("saveNewRoom").onclick = async () => {
    const name = document.getElementById("newRoomName").value.trim();
    const type = document.querySelector('input[name="roomType"]:checked')?.value || "text";
    const isPrivate = !!document.getElementById("newRoomPrivate")?.checked;
    if (!name) return toast("برای اتاق یک اسم انتخاب کن.");
    const button = document.getElementById("saveNewRoom"); button.disabled = true;
    try {
      const result = await roomApi("/api/rooms", { method: "POST", body: JSON.stringify({ name, type, isPrivate }) });
      closeModal(); await refreshRooms(); await openRoom(result.room.id, result.room.inviteToken || "", result.room.inviteLink || "");
      toast(isPrivate ? "اتاق خصوصی ساخته شد؛ لینک دعوت را کپی کن." : "اتاق آنلاین ساخته شد.");
    } catch (error) { toast(error.message); button.disabled = false; }
  };
}

function openRoom(id, inviteToken = "", inviteLink = "") {
  if (!roomsSocket) connectRoomsSocket();
  activeRoomId = id;
  activeRoomInviteToken = inviteToken || "";
  activeRoomInviteLink = inviteLink || "";
  activeRoom = { ...(roomById(id) || { id, name: "اتاق", type: "text", members: [], messages: [] }), inviteToken: activeRoomInviteToken, inviteLink: activeRoomInviteLink };
  activeRoom.messages = [];
  activeRoomReplyTo = "";
  joinSocketRoom(id);
  const browse = document.getElementById("roomBrowse");
  const workspace = document.getElementById("roomWorkspace");
  browse.hidden = true; workspace.hidden = false;
  renderRoomWorkspace();
}

function joinSocketRoom(roomId) {
  if (!roomsSocket || !roomsSocket.connected || !roomId) return;
  roomsSocket.emit("room:join", { roomId, inviteToken: activeRoomInviteToken }, async result => {
    if (!result?.ok) { toast(result?.error || "ورود به اتاق ناموفق بود."); return; }
    activeRoom = { ...activeRoom, ...result.room, members: result.members || [], messages: result.messages || [] };
    activeRoom.messages.forEach(message => { if (message.author !== "me" && message.author === currentUser.id) message.author = "me"; });
    renderRoomWorkspace();
    if (activeRoom.type === "voice") {
      updateVoiceStatus("متصل به اتاق صوتی؛ برای صحبت، میکروفون را روشن کن.");
      for (const member of activeRoom.members) if (member.id !== currentUser.id) await createPeerOffer(member.id);
    }
  });
}

function roomMessageHTML(message) {
  const reply = message.replyTo ? activeRoom.messages.find(item => item.id === message.replyTo) : null;
  return `<article class="room-message ${message.author === "me" ? "mine" : ""}" data-room-message="${message.id}">
    <div class="room-message-head"><b>${roomEscape(message.name || "کاربر")}</b><time>${new Date(message.time).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" })}</time></div>
    ${reply ? `<div class="room-reply-preview">در پاسخ به ${roomEscape(reply.name)}: ${roomEscape(reply.text).slice(0, 90)}</div>` : ""}
    <p>${roomEscape(message.text)}</p><div class="room-message-actions"><button data-room-reply="${message.id}">↩ پاسخ</button>
    <button data-room-like="${message.id}" class="${message.liked ? "liked" : ""}">${message.liked ? "♥" : "♡"} ${message.likes || 0}</button></div></article>`;
}

function renderRoomWorkspace() {
  if (!activeRoom) return;
  const host = document.getElementById("roomWorkspace");
  const meta = ROOM_TYPES[activeRoom.type];
  if (!meta) return;
  const isVoice = activeRoom.type === "voice";
  host.innerHTML = `<div class="room-workspace-head"><button class="secondary-btn" id="roomBackBtn">← برگشت به اتاق‌ها</button>
    <div class="room-workspace-title"><span class="room-card-icon ${activeRoom.type}">${meta.icon}</span><div><h2>${roomEscape(activeRoom.name)} ${activeRoom.isPrivate?'<span class="room-private-pill">🔒 خصوصی</span>':''}</h2><p>${meta.title} · <span id="roomMemberCount">${(activeRoom.members || []).length}</span> نفر</p></div></div></div>
    ${activeRoom.isPrivate && activeRoom.owner===currentUser.id ? `<div class="private-invite-panel"><b>لینک دعوت روم خصوصی</b><p class="muted small">هرکس این لینک را داشته باشد تا پایان اعتبار روم می‌تواند وارد شود.</p>${activeRoomInviteLink?`<button class="secondary-btn" id="copyRoomInvite">کپی لینک دعوت</button>`:`<button class="secondary-btn" id="regenerateRoomInvite">ساخت/تعویض لینک دعوت</button>`}<small id="roomInviteHint" class="muted"></small></div>`:""}
    ${isVoice ? `<div class="voice-demo-warning voice-live-note"><span>◖</span><div><strong>اتصال صوتی زنده</strong><p id="voiceConnectionStatus">برای صحبت، اجازهٔ میکروفون را فعال کن. صدای اعضا با اتصال مستقیم مرورگرها منتقل می‌شود.</p></div></div>` : ""}
    <div class="room-members-line"><strong>اعضای آنلاین</strong><div id="roomMemberChips"></div></div>
    ${isVoice ? `<div class="voice-control-card"><div><b>میکروفون تو</b><p class="muted small" id="micStateText">خاموش</p></div><button class="mic-toggle" id="roomMicToggle">🔇 روشن کردن میکروفون</button></div><div id="remoteAudioBin" class="remote-audio-bin" aria-live="off"></div>` : ""}
    <div class="room-chat-panel"><div class="room-chat-title"><b>گفت‌وگو</b><span id="roomMessageCount">${activeRoom.messages.length} پیام</span></div>
      <div class="room-messages" id="roomMessages"></div>
      <div id="roomReplyHost"></div>
      <form class="room-send-form" id="roomSendForm"><input id="roomMessageInput" maxlength="500" autocomplete="off" placeholder="${isVoice ? "پیام متنی در اتاق صوتی..." : "پیام متنی بنویس..."}" required><button class="primary-btn">ارسال</button></form></div>
    <div class="room-footer-actions"><button class="secondary-btn" id="reportRoomBtn">گزارش روم</button>${activeRoom.owner===currentUser.id?'<button class="danger-btn" id="deleteOwnedRoomBtn">حذف روم</button>':''}<button class="secondary-btn" id="leaveRoomBtn">خروج از اتاق</button></div>`;
  renderRoomMembers(); renderRoomMessages(false); renderReplyBar();
  document.getElementById("roomBackBtn").onclick = leaveRoom;
  document.getElementById("leaveRoomBtn").onclick = leaveRoom;
  document.getElementById("deleteOwnedRoomBtn")?.addEventListener("click",()=>deleteOwnedRoom(activeRoom.id));
  document.getElementById("reportRoomBtn")?.addEventListener("click",()=>openReportForm("room",activeRoom.id));
  document.getElementById("copyRoomInvite")?.addEventListener("click",async()=>{try{await navigator.clipboard.writeText(activeRoomInviteLink);document.getElementById("roomInviteHint").textContent="لینک کپی شد.";}catch{document.getElementById("roomInviteHint").textContent=activeRoomInviteLink;}});
  document.getElementById("regenerateRoomInvite")?.addEventListener("click",async()=>{if(!confirm("لینک قبلی غیرفعال و لینک جدید ساخته شود؟"))return;try{const result=await roomApi(`/api/rooms/${encodeURIComponent(activeRoom.id)}/invite`,{method:"POST",body:"{}"});activeRoomInviteLink=result.inviteLink;document.getElementById("privateInviteLinkFallback")?.remove();const host=document.querySelector(".private-invite-panel");host.innerHTML=`<b>لینک دعوت روم خصوصی</b><p class="muted small">لینک قبلی باطل شد.</p><button class="secondary-btn" id="copyRoomInvite">کپی لینک دعوت</button><small id="roomInviteHint" class="muted"></small>`;document.getElementById("copyRoomInvite").onclick=async()=>{try{await navigator.clipboard.writeText(activeRoomInviteLink);document.getElementById("roomInviteHint").textContent="لینک کپی شد.";}catch{document.getElementById("roomInviteHint").textContent=activeRoomInviteLink;}};}catch(error){toast(error.message);}});
  document.getElementById("roomSendForm").onsubmit = event => {
    event.preventDefault();
    const input = document.getElementById("roomMessageInput"); const text = input.value.trim();
    if (!text || !roomsSocket?.connected) return toast("اتصال اتاق برقرار نیست.");
    roomsSocket.emit("room:message", { text, replyTo: activeRoomReplyTo }, result => {
      if (!result?.ok) toast(result?.error || "ارسال پیام ناموفق بود.");
      else { input.value = ""; activeRoomReplyTo = ""; renderReplyBar(); input.focus(); }
    });
  };
  host.querySelectorAll("[data-room-reply]").forEach(button => button.onclick = () => { activeRoomReplyTo = button.dataset.roomReply; renderReplyBar(); document.getElementById("roomMessageInput")?.focus(); });
  host.querySelectorAll("[data-room-like]").forEach(button => button.onclick = () => {
    if (!roomsSocket?.connected) return toast("اتصال اتاق برقرار نیست.");
    roomsSocket.emit("room:like", { messageId: button.dataset.roomLike }, result => { if (!result?.ok) toast(result?.error || "ثبت واکنش ناموفق بود."); });
  });
  document.getElementById("roomMicToggle")?.addEventListener("click", toggleMicrophone);
}

function renderRoomMembers() {
  if (!activeRoom) return;
  const host = document.getElementById("roomMemberChips");
  if (!host) return;
  const members = activeRoom.members || [];
  host.innerHTML = members.map(member => `<div class="room-member-chip">${roomEscape(member.name)} ${member.id === currentUser.id ? "(تو)" : ""}${activeRoom.type === "voice" ? `<span>${member.micOn ? "🎙" : "🔇"}</span>` : ""}</div>`).join("") || `<span class="muted small">هنوز عضوی آنلاین نیست.</span>`;
  const count = document.getElementById("roomMemberCount"); if (count) count.textContent = members.length;
}

function renderRoomMessages(scrollToBottom = false) {
  if (!activeRoom) return;
  const host = document.getElementById("roomMessages"); if (!host) return;
  const oldTop = host.scrollTop; const nearBottom = host.scrollHeight - host.scrollTop - host.clientHeight < 90;
  host.innerHTML = activeRoom.messages.length ? activeRoom.messages.map(roomMessageHTML).join("") : `<div class="empty-state">هنوز پیامی نیست. شروع‌کنندهٔ گفت‌وگو باش!</div>`;
  document.getElementById("roomMessageCount").textContent = `${activeRoom.messages.length} پیام`;
  host.querySelectorAll("[data-room-reply]").forEach(button => button.onclick = () => { activeRoomReplyTo = button.dataset.roomReply; renderReplyBar(); document.getElementById("roomMessageInput")?.focus(); });
  host.querySelectorAll("[data-room-like]").forEach(button => button.onclick = () => roomsSocket?.emit("room:like", { messageId: button.dataset.roomLike }, result => { if (!result?.ok) toast(result?.error || "واکنش ثبت نشد."); }));
  if (scrollToBottom || nearBottom) host.scrollTop = host.scrollHeight; else host.scrollTop = oldTop;
}

function renderReplyBar() {
  const host = document.getElementById("roomReplyHost"); if (!host || !activeRoom) return;
  const message = activeRoom.messages.find(item => item.id === activeRoomReplyTo);
  host.innerHTML = message ? `<div class="replying-to">پاسخ به ${roomEscape(message.name)}: ${roomEscape(message.text).slice(0, 75)}<button id="cancelRoomReply">×</button></div>` : "";
  document.getElementById("cancelRoomReply")?.addEventListener("click", () => { activeRoomReplyTo = ""; renderReplyBar(); });
}

function leaveRoom() {
  if (roomsSocket?.connected) roomsSocket.emit("room:leave");
  leaveVoicePeers();
  activeRoomId = ""; activeRoom = null; activeRoomReplyTo = ""; activeRoomInviteToken = ""; activeRoomInviteLink = "";
  document.getElementById("roomWorkspace").hidden = true;
  document.getElementById("roomBrowse").hidden = false;
  refreshRooms();
}

function updateVoiceStatus(text) {
  const el = document.getElementById("voiceConnectionStatus"); if (el) el.textContent = text;
}

function rtcEmit(peerId, signal) {
  if (roomsSocket?.connected) roomsSocket.emit("rtc:signal", { toUserId: peerId, signal });
}
async function loadRtcConfig() {
  if (rtcConfigLoaded) return;
  try {
    const config = await roomApi("/api/rtc-config");
    if (Array.isArray(config.iceServers) && config.iceServers.length) rtcIceServers = config.iceServers;
    rtcConfigLoaded = true;
  } catch (error) { console.warn("Could not load optional TURN settings", error); }
}
function createPeerConnection(peerId) {
  const existing = peerConnections.get(peerId); if (existing) return existing;
  const pc = new RTCPeerConnection({ iceServers: rtcIceServers });
  const transceiver = localAudioStream
    ? pc.addTransceiver(localAudioStream.getAudioTracks()[0], { direction: "sendrecv" })
    : pc.addTransceiver("audio", { direction: "recvonly" });
  const peer = { pc, transceiver, candidates: [] };
  peerConnections.set(peerId, peer);
  pc.onicecandidate = event => { if (event.candidate) rtcEmit(peerId, { type: "candidate", candidate: event.candidate.toJSON() }); };
  pc.ontrack = event => {
    const bin = document.getElementById("remoteAudioBin"); if (!bin) return;
    let audio = document.getElementById("remote-audio-" + peerId);
    if (!audio) { audio = document.createElement("audio"); audio.id = "remote-audio-" + peerId; audio.autoplay = true; audio.playsInline = true; bin.appendChild(audio); }
    audio.srcObject = event.streams[0] || new MediaStream([event.track]);
    audio.play().catch(() => updateVoiceStatus("برای شنیدن صدا، یک بار روی صفحه ضربه یا کلیک کن."));
  };
  pc.onconnectionstatechange = () => {
    if (["failed", "disconnected"].includes(pc.connectionState)) updateVoiceStatus("ارتباط صوتی ناپایدار است؛ شبکه را بررسی کن.");
    else if (pc.connectionState === "connected") updateVoiceStatus("ارتباط صوتی برقرار است.");
  };
  return peer;
}
async function createPeerOffer(peerId) {
  if (!peerId || peerId === currentUser.id) return;
  const peer = createPeerConnection(peerId);
  if (peer.pc.signalingState !== "stable") return;
  const offer = await peer.pc.createOffer(); await peer.pc.setLocalDescription(offer);
  rtcEmit(peerId, { type: "offer", sdp: peer.pc.localDescription });
}
async function handleRtcSignal(peerId, signal) {
  const peer = createPeerConnection(peerId); const pc = peer.pc;
  if (signal.type === "offer") {
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
    rtcEmit(peerId, { type: "answer", sdp: pc.localDescription });
    for (const candidate of peer.candidates.splice(0)) await pc.addIceCandidate(candidate);
  } else if (signal.type === "answer") {
    await pc.setRemoteDescription(new RTCSessionDescription(signal.sdp));
    for (const candidate of peer.candidates.splice(0)) await pc.addIceCandidate(candidate);
  } else if (signal.type === "candidate" && signal.candidate) {
    const candidate = new RTCIceCandidate(signal.candidate);
    if (pc.remoteDescription) await pc.addIceCandidate(candidate); else peer.candidates.push(candidate);
  }
}
async function toggleMicrophone() {
  if (!activeRoom || activeRoom.type !== "voice") return;
  const button = document.getElementById("roomMicToggle"); if (!button) return;
  const currentTrack = localAudioStream?.getAudioTracks()[0];
  if (!currentTrack || !currentTrack.enabled) {
    try {
      if (!localAudioStream) localAudioStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      const track = localAudioStream.getAudioTracks()[0]; track.enabled = true;
      for (const [peerId, peer] of peerConnections) {
        await peer.transceiver.sender.replaceTrack(track);
        peer.transceiver.direction = "sendrecv";
        if (peer.pc.signalingState === "stable") {
          const offer = await peer.pc.createOffer(); await peer.pc.setLocalDescription(offer);
          rtcEmit(peerId, { type: "offer", sdp: peer.pc.localDescription });
        }
      }
      button.classList.add("on"); button.textContent = "🎙 خاموش کردن";
      document.getElementById("micStateText").textContent = "روشن؛ صدای میکروفون ارسال می‌شود.";
      roomsSocket?.emit("room:mic", { micOn: true });
      updateVoiceStatus("میکروفون روشن است. برای پایان، آن را خاموش کن.");
    } catch (error) {
      toast(error.name === "NotAllowedError" ? "اجازهٔ میکروفون داده نشد." : "دسترسی به میکروفون ممکن نیست؛ صفحه باید روی HTTPS یا localhost باشد.");
    }
  } else {
    currentTrack.enabled = false;
    for (const [peerId, peer] of peerConnections) {
      await peer.transceiver.sender.replaceTrack(null);
      peer.transceiver.direction = "recvonly";
      if (peer.pc.signalingState === "stable") {
        const offer = await peer.pc.createOffer(); await peer.pc.setLocalDescription(offer);
        rtcEmit(peerId, { type: "offer", sdp: peer.pc.localDescription });
      }
    }
    button.classList.remove("on"); button.textContent = "🔇 روشن کردن میکروفون";
    document.getElementById("micStateText").textContent = "خاموش";
    roomsSocket?.emit("room:mic", { micOn: false });
    updateVoiceStatus("میکروفون خاموش است؛ صدای اعضای دیگر همچنان پخش می‌شود.");
  }
}
function leaveVoicePeers() {
  for (const { pc } of peerConnections.values()) pc.close();
  peerConnections.clear();
  if (localAudioStream) { localAudioStream.getTracks().forEach(track => track.stop()); localAudioStream = null; }
}

async function deleteOwnedRoom(roomId) {
  if (!activeRoom && !roomById(roomId)) return;
  if (!confirm("این روم و تمام پیام‌ها و واکنش‌هایش برای همیشه حذف شوند؟")) return;
  try {
    await roomApi(`/api/rooms/${encodeURIComponent(roomId)}`, { method: "DELETE" });
    if (activeRoomId === roomId) {
      if (roomsSocket?.connected) roomsSocket.emit("room:leave");
      leaveVoicePeers(); activeRoomId=""; activeRoom=null; activeRoomReplyTo=""; activeRoomInviteToken=""; activeRoomInviteLink="";
      document.getElementById("roomWorkspace").hidden=true; document.getElementById("roomBrowse").hidden=false;
    }
    toast("روم و اطلاعات وابسته حذف شدند."); await refreshRooms();
  } catch (error) { toast(error.message || "حذف روم انجام نشد."); }
}

async function handlePrivateRoomInvite() {
  const params = new URLSearchParams(location.search);
  const token = params.get("roomInvite");
  if (!token || !currentUser) return;
  try {
    const result = await roomApi(`/api/rooms/invite/${encodeURIComponent(token)}`);
    history.replaceState({}, "", location.pathname + location.hash);
    await openRoom(result.room.id, result.inviteToken, "");
  } catch (error) { toast(error.message || "لینک دعوت معتبر نیست."); }
}

// Controls on the Rooms page
 document.getElementById("createRoomBtn")?.addEventListener("click", openCreateRoomModal);
 window.handlePrivateRoomInvite = handlePrivateRoomInvite;
 document.querySelectorAll("[data-room-filter]").forEach(button => button.addEventListener("click", () => {
   activeRoomFilter = button.dataset.roomFilter;
   document.querySelectorAll("[data-room-filter]").forEach(item => item.classList.toggle("active", item === button));
   refreshRooms();
 }));
 document.querySelector('[data-view="roomsView"]')?.addEventListener("click", () => refreshRooms());
