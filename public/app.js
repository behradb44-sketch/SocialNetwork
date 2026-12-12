const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));
const faNum = value => new Intl.NumberFormat("fa-IR").format(Number(value) || 0);
const KEY = "socialnetwork_local_v1";
const DAY = 24 * 60 * 60 * 1000;
const demo = {
  profile:{name:"بهراد",handle:"behrad",bio:"به دنیای من خوش اومدی ✨",avatar:""},
  users:[
    {id:"u1",name:"نیما رضایی",handle:"nima",bio:"علاقه‌مند به بازی و تکنولوژی",avatar:"",following:false},
    {id:"u2",name:"سارا احمدی",handle:"sara",bio:"طراحی، هنر و ایده‌های تازه",avatar:"",following:true},
    {id:"u3",name:"آرین محمدی",handle:"arian",bio:"هر روز یک چیز جدید یاد می‌گیرم",avatar:"",following:false},
    {id:"u4",name:"پارسا",handle:"parsa",bio:"گیم و برنامه‌نویسی 🎮",avatar:"",following:false}
  ],
  posts:[
    {id:"p1",user:"u1",text:"بالاخره پروژه جدیدم رو شروع کردم! امیدوارم به‌زودی بتونم نتیجه‌ش رو نشون بدم 🚀",image:"",time:Date.now()-3600000,reactions:{like:3,fire:2},myReaction:"",comments:[{name:"سارا",text:"منتظر دیدنش هستم!"}]},
    {id:"p2",user:"u2",text:"گاهی بهترین ایده‌ها وقتی میان که گوشی رو کنار می‌ذاری و یکم به اطرافت نگاه می‌کنی ✨",image:"",time:Date.now()-7200000,reactions:{like:5,heart:1},myReaction:"",comments:[]},
    {id:"p3",user:"u3",text:"امروز یک چیز جدید یاد گرفتم. قدم‌های کوچیک هم بالاخره آدم رو جلو می‌برن.",image:"",time:Date.now()-86400000,reactions:{like:2,clap:1},myReaction:"",comments:[]}
  ],
  stories:[
    {id:"s1",user:"u1",text:"یه روز عالی برای شروع یه پروژه تازه!",image:"",time:Date.now()-3600000},
    {id:"s2",user:"u2",text:"امروز پر از ایده‌های رنگارنگه 🌈",image:"",time:Date.now()-7200000},
    {id:"s3",user:"u3",text:"سلام به همه 👋",image:"",time:Date.now()-18000000}
  ],
  theme:"purple",
  session:true
};
let legacyLocalState = null;
try { legacyLocalState = JSON.parse(localStorage.getItem(KEY) || "null"); } catch {}
let state = loadState();
let currentUser = null;
let authRequired = true;
let syncTimer = null;
let onlinePollTimer = null;
let pendingPostImage = "";
let pendingStoryImage = "";
const STORY_DURATION_MS = 6500;
let storyViewerUserId = null;
let storyViewerIndex = 0;
let storyTimer = null;
let storyProgressTimer = null;
let storyStartedAt = 0;
let storyRemainingMs = STORY_DURATION_MS;
let storyPaused = false;
let storyCommentsOpen = false;
let storyPressStartedAt = 0;
let suppressStoryTap = false;
let storyEditor = null;
let dmSocket = null;
let activeDM = null;
let activeDMMessages = [];
let explorePage = 1;
let exploreHasMore = false;
let exploreSort = "recent";
let exploreDebounce = null;
let adminTab = "";
const staffRoles = ["owner", "administrator", "moderator", "support"];
const roleNames = { owner: "Owner", administrator: "Administrator", moderator: "Moderator", support: "Support", user: "کاربر" };
function loadState(){
  const oldProfile = legacyLocalState?.profile || demo.profile;
  return {
    profile: { ...oldProfile }, users: [], posts: [], stories: [],
    theme: localStorage.getItem("socialnetwork_theme") || legacyLocalState?.theme || "purple",
    rooms: [], session: false
  };
}
function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && !headers["Content-Type"]) headers["Content-Type"] = "application/json";
  return fetch(path, { credentials: "same-origin", ...options, headers }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || `خطای سرور (${response.status})`);
    return data;
  });
}
function save(){
  try { localStorage.setItem("socialnetwork_theme", state.theme || "purple"); } catch {}
  if (!currentUser) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(async () => {
    try {
      await api("/api/sync", { method: "POST", body: JSON.stringify({
        profile: state.profile,
        users: state.users,
        posts: state.posts,
        stories: state.stories
      }) });
    } catch (error) {
      toast(error.message || "ذخیره آنلاین انجام نشد.");
    }
  }, 180);
}
function applyBootstrap(data){
  const theme = state.theme || localStorage.getItem("socialnetwork_theme") || "purple";
  state.profile = data.profile;
  state.users = data.users || [];
  state.posts = data.posts || [];
  state.stories = data.stories || [];
  state.theme = theme;
  state.session = true;
}
async function refreshOnlineData(silent = true){
  if (!currentUser) return;
  try {
    if (!document.getElementById("modalBackdrop").hidden) return;
    const focused = document.activeElement;
    if (focused && ["INPUT", "TEXTAREA"].includes(focused.tagName)) return;
    const identity = await api("/api/auth/me");
    currentUser = identity.user;
    const data = await api("/api/bootstrap");
    applyBootstrap(data);
    renderStories(); renderPosts(); renderProfile(); renderUsers(); renderThemePicker();
    if (isStoryViewerOpen()) renderStoryViewer(false);
    if (document.getElementById("roomsView").classList.contains("active")) window.refreshRooms?.();
    if (document.getElementById("homeView").classList.contains("active")) { loadSupportData(); renderAdminPanel(); }
  } catch (error) { if (!silent) toast(error.message); }
}
async function migrateLegacyLocalData(){
  if (!legacyLocalState || legacyLocalState.profile?.handle?.toLowerCase() !== currentUser?.handle?.toLowerCase()) return;
  const uploadLegacyImage = async value => {
    if (!value || !String(value).startsWith("data:image/")) return value || "";
    const result = await api("/api/media", { method: "POST", body: JSON.stringify({ dataUrl: value }) });
    return result.url;
  };
  try {
    const oldPosts = (legacyLocalState.posts || []).filter(p => p.user === "me");
    const oldStories = (legacyLocalState.stories || []).filter(s => s.user === "me" && Date.now() - s.time < DAY);
    for (const item of oldPosts) item.image = await uploadLegacyImage(item.image);
    for (const item of oldStories) item.image = await uploadLegacyImage(item.image);
    if (oldPosts.length || oldStories.length) {
      state.posts.push(...oldPosts.map(p => ({ ...p, comments: [], reactions: { like: 0, fire: 0, clap: 0 }, myReaction: "" })));
      state.stories.push(...oldStories.map(s => ({ ...s, likes: 0, liked: false, comments: [] })));
      save();
      toast("پست‌ها و استوری‌های قبلی این مرورگر به حسابت منتقل شدند.");
    }
  } catch (error) { toast("انتقال بعضی عکس‌های قدیمی انجام نشد: " + error.message); }
  legacyLocalState = null;
}
function authModal(mode = "login"){
  const register = mode === "register";
  openModal(`<div class="auth-panel">
    <div class="auth-brand">P</div><h2>${register ? "ساخت حساب POSTER" : "ورود به POSTER"}</h2>
    <p class="muted">برای دیدن پست‌ها و پیوستن به اتاق‌ها وارد حساب شو.</p>
    <form id="authForm">
      ${register ? `<div class="field"><label>نام نمایشی</label><input id="authDisplayName" maxlength="32" autocomplete="nickname" value="${escapeHTML(legacyLocalState?.profile?.name || "")}" required></div>` : ""}
      <div class="field"><label>شناسه کاربری</label><input id="authUsername" maxlength="24" autocomplete="username" pattern="[a-zA-Z0-9_]{3,24}" value="${escapeHTML(legacyLocalState?.profile?.handle || "")}" required></div>
      <div class="field"><label>گذرواژه</label><input id="authPassword" type="password" minlength="8" maxlength="72" autocomplete="${register ? "new-password" : "current-password"}" required></div>
      <button class="primary-btn" id="authSubmit" type="submit">${register ? "ساخت حساب" : "ورود"}</button>
    </form>
    <p class="auth-switch">${register ? "قبلاً حساب ساخته‌ای؟" : "حساب نداری؟"} <button type="button" id="authSwitch">${register ? "ورود" : "ساخت حساب"}</button></p>
    <p class="auth-safety-note">برای امنیت، از نام کامل، شماره تلفن یا اطلاعات شخصی در شناسه و پروفایل استفاده نکن.</p>
  </div>`);
  document.getElementById("authSwitch").onclick = () => authModal(register ? "login" : "register");
  document.getElementById("authForm").onsubmit = async event => {
    event.preventDefault();
    const username = document.getElementById("authUsername").value.trim().toLowerCase();
    const password = document.getElementById("authPassword").value;
    const body = { username, password };
    const endpoint = register ? "/api/auth/register" : "/api/auth/login";
    if (register) body.displayName = document.getElementById("authDisplayName").value.trim();
    const submit = document.getElementById("authSubmit"); submit.disabled = true; submit.textContent = "در حال اتصال...";
    try {
      const result = await api(endpoint, { method: "POST", body: JSON.stringify(body) });
      currentUser = result.user; authRequired = false;
      const data = await api("/api/bootstrap"); applyBootstrap(data);
      await migrateLegacyLocalData();
      closeModal(); renderAll();
      connectRoomsWhenReady();
      if (onlinePollTimer) clearInterval(onlinePollTimer);
      onlinePollTimer = setInterval(() => refreshOnlineData(true), 12000);
      toast(register ? "حسابت ساخته شد؛ آنلاین شدی!" : "با موفقیت وارد شدی!");
    } catch (error) {
      toast(error.message);
      submit.disabled = false; submit.textContent = register ? "ساخت حساب" : "ورود";
    }
  };
}
async function startOnline(){
  try {
    const result = await api("/api/auth/me");
    currentUser = result.user; authRequired = false;
    const data = await api("/api/bootstrap"); applyBootstrap(data);
    await migrateLegacyLocalData();
    renderAll(); connectRoomsWhenReady();
    onlinePollTimer = setInterval(() => refreshOnlineData(true), 12000);
  } catch {
    authRequired = true;
    renderAll();
    authModal("login");
  }
}
function connectRoomsWhenReady(){
  const connect = () => { window.connectRoomsSocket?.(); window.refreshRooms?.(); };
  if (window.connectRoomsSocket) { connect(); return; }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", connect, { once: true });
  else setTimeout(connect, 0);
}
function toast(msg){const el=document.getElementById("toast");el.textContent=msg;el.classList.add("show");clearTimeout(toast.t);toast.t=setTimeout(()=>el.classList.remove("show"),2400);}
function userById(id){return id==="me"?state.profile:state.users.find(u=>u.id===id)||{name:"کاربر",handle:"user",avatar:""};}
function avatarHTML(user,extra=""){const letter=(user.name||"?").trim().charAt(0)||"?";return `<div class="avatar ${extra}">${user.avatar?`<img src="${user.avatar}" alt="">`:letter}</div>`;}
function timeAgo(t){const m=Math.max(1,Math.floor((Date.now()-t)/60000));if(m<60)return `${m} دقیقه پیش`;const h=Math.floor(m/60);if(h<24)return `${h} ساعت پیش`;return `${Math.floor(h/24)} روز پیش`;}
function escapeHTML(s=""){return String(s).replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));}
function switchView(id){document.querySelectorAll(".view").forEach(v=>v.classList.toggle("active",v.id===id));document.querySelectorAll(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.view===id));renderAll();if(id==="chatView"){connectDmSocket();loadDmInbox();}window.scrollTo({top:0,behavior:"smooth"});}
document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>switchView(b.dataset.view)));
document.getElementById("topProfileBtn").onclick=()=>switchView("homeView");
function renderAll(){applyTheme();renderStories();renderPosts();renderProfile();renderUsers();renderThemePicker();if(document.getElementById("roomsView")?.classList.contains("active"))window.refreshRooms?.();if(document.getElementById("homeView")?.classList.contains("active")){loadSupportData();renderAdminPanel();}if(document.getElementById("exploreView")?.classList.contains("active"))loadExplore(true);}
function getActiveStories(){
 return (state.stories||[]).filter(story=>Number(story.time)>0 && Date.now()-Number(story.time)<DAY).sort((a,b)=>a.time-b.time);
}
function getStoryGroups(){
 const groups=new Map();
 for(const story of getActiveStories()){
  const key=String(story.user);
  if(!groups.has(key))groups.set(key,{userId:key,stories:[],latest:0});
  const group=groups.get(key);group.stories.push(story);group.latest=Math.max(group.latest,Number(story.time)||0);
 }
 return [...groups.values()].sort((a,b)=>b.latest-a.latest);
}
function renderStories(){
 const strip=$("#storyStrip"),grid=$("#storyGrid");
 const groups=getStoryGroups();
 const bubbles=groups.map(group=>{
  const user=userById(group.userId),latest=group.stories[group.stories.length-1];
  const avatar=user.avatar?`<img src="${escapeHTML(user.avatar)}" alt="">`:escapeHTML((user.name||"?")[0]);
  const label=group.userId==="me"?"استوری من":user.name;
  return `<button class="story-person" type="button" data-story-user="${escapeHTML(group.userId)}" aria-label="استوری‌های ${escapeHTML(label)}"><span class="story-ring"><span class="avatar">${avatar}</span><span class="story-count-badge">${faNum(group.stories.length)}</span></span><span>${escapeHTML(label)}</span></button>`;
 }).join("");
 strip.innerHTML=`<button class="story-person add-story-person" id="quickAddStory" type="button"><span class="story-ring add"><span class="avatar">＋</span></span><span>استوری جدید</span></button>${bubbles}`;
 grid.innerHTML=groups.length?groups.map(group=>{
  const user=userById(group.userId),latest=group.stories[group.stories.length-1];
  const preview=latest.image?`<img src="${escapeHTML(latest.image)}" alt="پیش‌نمایش استوری ${escapeHTML(user.name)}">`:`<div class="story-tile-text">${escapeHTML(latest.text||"یک لحظه تازه ✨")}</div>`;
  return `<button class="story-tile story-group-tile" type="button" data-story-user="${escapeHTML(group.userId)}">${preview}<span class="tile-time">${timeAgo(latest.time)}</span><span class="tile-name">${escapeHTML(user.name)}</span><span class="tile-count">${faNum(group.stories.length)} استوری</span></button>`;
 }).join(""):`<div class="empty-state">هنوز استوری فعالی وجود نداره. اولین استوری رو تو بساز!</div>`;
 strip.querySelector("#quickAddStory").onclick=addStory;
 strip.querySelectorAll("[data-story-user]").forEach(button=>button.onclick=()=>openStoryGroup(button.dataset.storyUser));
 grid.querySelectorAll("[data-story-user]").forEach(button=>button.onclick=()=>openStoryGroup(button.dataset.storyUser));
 $("#myStoryStat").textContent=faNum((state.stories||[]).filter(s=>s.user==="me"&&Date.now()-s.time<DAY).length);
}

function renderPosts(){
 const q=(document.getElementById("postSearch").value||"").trim().toLowerCase();
 const posts=[...state.posts].sort((a,b)=>b.time-a.time).filter(p=>{const u=userById(p.user);return `${p.text} ${u.name} @${u.handle}`.toLowerCase().includes(q)});
 document.getElementById("postCount").textContent=`${posts.length} پست`;
 const feed=document.getElementById("postFeed");
 feed.innerHTML=posts.length?posts.map(p=>{const u=userById(p.user);const comments=p.comments||[];return `<article class="content-card post-card" data-post="${p.id}"><div class="post-top">${avatarHTML(u)}<div class="post-author"><strong>${escapeHTML(u.name)} ${u.verified?'<span class="verified-badge">✓</span>':''}</strong><span>@${escapeHTML(u.handle)} · ${timeAgo(p.time)}</span></div>${p.user==="me"?'<span class="muted small">پست تو</span>':""}</div>${p.text?`<div class="post-body">${escapeHTML(p.text)}</div>`:""}${p.image?`<img class="post-image" src="${p.image}" alt="تصویر پست">`:""}<div class="post-actions"><button class="action-btn ${p.myReaction==="like"?"active":""}" data-react="like">♡ پسندیدم <span>${p.reactions?.like||0}</span></button><button class="action-btn ${p.myReaction==="fire"?"active":""}" data-react="fire">🔥 <span>${p.reactions?.fire||0}</span></button><button class="action-btn ${p.myReaction==="clap"?"active":""}" data-react="clap">👏 <span>${p.reactions?.clap||0}</span></button><button class="action-btn" data-comments>↩ پاسخ‌ها (${comments.length})</button>${p.user!=="me"?`<button class="action-btn report-post-btn" data-post-report="${escapeHTML(p.id)}">گزارش</button>`:""}</div><div class="comments" ${comments.length?"":"hidden"}>${comments.map(c=>`<div class="comment"><b>${escapeHTML(c.name)}</b>${escapeHTML(c.text)}</div>`).join("")}<form class="comment-form"><input name="comment" placeholder="پاسخت رو بنویس..." maxlength="240" required><button>ارسال</button></form></div></article>`}).join(""):`<div class="empty-state">${q?"پستی با این عبارت پیدا نشد.":"هنوز پستی منتشر نشده. اولین پست رو تو بساز!"}</div>`;
 feed.querySelectorAll(".post-card").forEach(card=>{const p=state.posts.find(x=>x.id===card.dataset.post);card.querySelectorAll("[data-react]").forEach(btn=>btn.onclick=()=>{const r=btn.dataset.react;p.reactions=p.reactions||{};if(p.myReaction===r){p.reactions[r]=Math.max(0,(p.reactions[r]||0)-1);p.myReaction="";}else{if(p.myReaction)p.reactions[p.myReaction]=Math.max(0,(p.reactions[p.myReaction]||0)-1);p.reactions[r]=(p.reactions[r]||0)+1;p.myReaction=r;}save();renderPosts();});card.querySelector("[data-comments]").onclick=()=>{const c=card.querySelector(".comments");c.hidden=!c.hidden;};card.querySelector("[data-post-report]")?.addEventListener("click",()=>openReportForm("post",p.id));card.querySelector(".comment-form").onsubmit=e=>{e.preventDefault();const val=new FormData(e.target).get("comment").trim();if(!val)return;p.comments.push({id:"c"+Date.now()+Math.random().toString(36).slice(2,6),authorId:"me",name:state.profile.name,text:val,time:Date.now()});save();renderPosts();};});
 document.getElementById("myPostStat").textContent=state.posts.filter(p=>p.user==="me").length;
}
function renderProfile(){const p=state.profile;document.getElementById("profileName").textContent=p.name;document.getElementById("profileHandle").textContent="@"+p.handle;document.getElementById("profileBio").textContent=p.bio;document.getElementById("composerName").textContent=p.name;const badges=document.getElementById("profileBadges");if(badges)badges.innerHTML=`${currentUser?.verified?'<span class="verified-badge">✓ تیک آبی</span>':''}${currentUser?.role&&currentUser.role!=="user"?`<span class="role-badge ${currentUser.role}">${roleNames[currentUser.role]||"مدیر"}</span>`:''}`;["profileAvatar","composerAvatar"].forEach(id=>{const el=document.getElementById(id);el.innerHTML=p.avatar?`<img src="${escapeHTML(p.avatar)}" alt="">`:escapeHTML(p.name[0]||"؟");});document.getElementById("myFollowersStat").textContent=faNum(p.followersCount||0);document.getElementById("myFollowingStat").textContent=faNum(p.followingCount||0);}
function renderUsers(){const q=(document.getElementById("userSearch").value||"").toLowerCase().replace("@","");const users=state.users.filter(u=>(u.name+" "+u.handle).toLowerCase().includes(q));document.getElementById("userResults").innerHTML=users.length?users.map(u=>`<div class="user-row">${avatarHTML(u)}<div class="user-bio"><strong>${escapeHTML(u.name)} ${u.verified?'<span class="verified-badge">✓</span>':''}</strong><span>@${escapeHTML(u.handle)} · ${escapeHTML(u.bio)}</span><small class="user-follow-count">${faNum(u.followersCount||0)} دنبال‌کننده</small></div><button class="follow-btn" data-follow="${escapeHTML(u.id)}">${u.following?"دنبال می‌کنی":"دنبال کردن"}</button><button class="chat-user-btn" data-start-chat="${escapeHTML(u.handle)}" title="پیام خصوصی">✉</button><button class="report-user-btn" data-report-user="${escapeHTML(u.id)}" title="گزارش کاربر">گزارش</button></div>`).join(""):`<div class="empty-state">کاربری پیدا نشد.</div>`;document.querySelectorAll("[data-follow]").forEach(b=>b.onclick=async()=>{const u=userById(b.dataset.follow);if(!u||b.disabled)return;const next=!u.following;b.disabled=true;try{const result=await api(`/api/users/${encodeURIComponent(u.id)}/follow`,{method:"PUT",body:JSON.stringify({following:next})});u.following=result.following;u.followersCount=result.targetFollowers;state.profile.followingCount=result.followingCount;renderProfile();renderUsers();toast(u.following?"به فهرست دنبال‌شوندگان اضافه شد":"از فهرست دنبال‌شوندگان حذف شد");}catch(error){toast(error.message);}finally{const current=document.querySelector(`[data-follow="${CSS.escape(u.id)}"]`);if(current)current.disabled=false;}});document.querySelectorAll("[data-start-chat]").forEach(b=>b.onclick=()=>{switchView("chatView");startDmWith(b.dataset.startChat);});document.querySelectorAll("[data-report-user]").forEach(b=>b.onclick=()=>openReportForm("user",b.dataset.reportUser));}
document.getElementById("postSearch").addEventListener("input",renderPosts);
document.getElementById("userSearch").addEventListener("input",renderUsers);
async function readImage(file,callback){if(!file)return;if(!file.type.startsWith("image/")){toast("لطفاً یک فایل تصویری انتخاب کن.");return;}if(file.size>3*1024*1024){toast("حجم عکس باید کمتر از ۳ مگابایت باشه.");return;}const reader=new FileReader();reader.onload=async()=>{try{const result=await api("/api/media",{method:"POST",body:JSON.stringify({dataUrl:reader.result})});callback(result.url);}catch(error){toast(error.message||"آپلود عکس انجام نشد.");}};reader.readAsDataURL(file);}
document.getElementById("postImageInput").onchange=e=>readImage(e.target.files[0],src=>{pendingPostImage=src;document.getElementById("postImagePreview").src=src;document.getElementById("postImagePreviewWrap").hidden=false;document.getElementById("postImageName").textContent="عکس آماده‌ی انتشاره";});
document.getElementById("removePostImage").onclick=()=>{pendingPostImage="";document.getElementById("postImagePreviewWrap").hidden=true;document.getElementById("postImageInput").value="";};
document.getElementById("publishPostBtn").onclick=()=>{const text=document.getElementById("postText").value.trim();if(!text&&!pendingPostImage){toast("اول یک متن یا عکس اضافه کن.");return;}state.posts.push({id:"p"+Date.now()+"_"+Math.random().toString(36).slice(2,7),user:"me",text,image:pendingPostImage,time:Date.now(),reactions:{like:0,fire:0,clap:0},myReaction:"",comments:[]});save();document.getElementById("postText").value="";pendingPostImage="";document.getElementById("postImagePreviewWrap").hidden=true;document.getElementById("postImageInput").value="";document.getElementById("postImageName").textContent="فقط متن هم می‌تونی منتشر کنی";renderPosts();toast("پستت منتشر شد!");};
function openModal(content){document.getElementById("modalContent").innerHTML=content;document.getElementById("modalBackdrop").hidden=false;}
function closeModal(){if(authRequired&&!currentUser){toast("برای استفاده از برنامه ابتدا وارد حساب شو.");return;}document.getElementById("modalBackdrop").hidden=true;}
document.getElementById("modalClose").onclick=closeModal;document.getElementById("modalBackdrop").onclick=e=>{if(e.target.id==="modalBackdrop")closeModal();};
function addStory(){
 storyEditor={image:null,rotation:0,filter:"none",textLayers:[],stickers:[],strokes:[],drawMode:false,activeStroke:null,dragTarget:null};
 openModal(`<div class="story-editor" dir="rtl">
  <div class="story-editor-header"><div><span class="eyebrow">STORY STUDIO</span><h2 id="modalTitle">ویرایشگر استوری</h2><p class="muted small">عکس را انتخاب کن، متن و استیکر اضافه کن و قبل از انتشار پیش‌نمایش بگیر.</p></div><button class="editor-close" id="cancelStory" type="button" aria-label="بستن">×</button></div>
  <div class="story-editor-stage"><canvas id="storyEditorCanvas" width="720" height="1280" aria-label="پیش‌نمایش استوری"></canvas><span class="editor-stage-hint" id="editorStageHint">برای شروع یک عکس انتخاب کن یا استوری متنی بساز.</span><div class="story-editor-caption-preview" id="storyCaptionPreview" hidden></div></div>
  <div class="story-editor-caption"><label for="storyCaption">متن اصلی استوری (اختیاری)</label><textarea id="storyCaption" rows="2" maxlength="180" placeholder="یک کپشن کوتاه بنویس..."></textarea></div>
  <div class="story-editor-tools">
   <label class="editor-tool" for="storyFile"><span>▧</span> عکس<input id="storyFile" type="file" accept="image/*" hidden></label>
   <div class="editor-text-tool"><input id="storyLayerText" maxlength="70" placeholder="متن روی عکس"><input id="storyTextColor" type="color" value="#ffffff" aria-label="رنگ متن"><button id="addStoryText" type="button" class="editor-tool"><span>T</span> افزودن متن</button></div>
   <div class="editor-text-tool sticker-tool"><input id="storyStickerValue" maxlength="8" value="✨" placeholder="ایموجی"><button id="addStorySticker" type="button" class="editor-tool"><span>☺</span> استیکر</button></div>
   <button id="toggleStoryDraw" type="button" class="editor-tool"><span>✎</span> قلم</button>
   <label class="editor-filter">فیلتر<select id="storyFilter"><option value="none">اصلی</option><option value="contrast(1.16) saturate(1.25)">شفاف</option><option value="grayscale(1)">سیاه‌وسفید</option><option value="sepia(.35) saturate(1.2)">گرم</option><option value="brightness(1.12) saturate(.9)">روشن</option></select></label>
   <button id="rotateStoryImage" type="button" class="editor-tool"><span>⟳</span> چرخش</button>
   <button id="undoStoryEdit" type="button" class="editor-tool"><span>↶</span> واگرد</button>
  </div>
  <div class="story-editor-draw-tools" id="storyDrawTools" hidden><label>رنگ قلم <input id="storyDrawColor" type="color" value="#ffffff"></label><label>ضخامت <input id="storyDrawWidth" type="range" min="3" max="34" value="10"></label><span class="muted tiny">روی تصویر بکش؛ برای جابه‌جایی متن و استیکر آن‌ها را بکش.</span></div>
  <div class="story-editor-footer"><span class="muted tiny">استوری پس از ۲۴ ساعت حذف می‌شود.</span><button class="primary-btn" id="publishStory">انتشار استوری ↗</button></div>
 </div>`);
 const canvas=$("#storyEditorCanvas"),ctx=canvas.getContext("2d");
 const editor=storyEditor;
 const draw=()=>drawStoryEditorCanvas(canvas,editor);
 draw();
 $("#cancelStory").onclick=closeModal;
 $("#storyCaption").oninput=event=>{const preview=$("#storyCaptionPreview");preview.textContent=event.target.value;preview.hidden=!event.target.value.trim();if(event.target.value.trim())hideEditorHint();};
 $("#storyFile").onchange=event=>{
  const file=event.target.files?.[0];if(!file)return;
  if(!file.type.startsWith("image/")){toast("لطفاً یک فایل تصویری انتخاب کن.");event.target.value="";return;}
  if(file.size>15*1024*1024){toast("حجم عکس اصلی باید کمتر از ۱۵ مگابایت باشد.");event.target.value="";return;}
  const reader=new FileReader();reader.onload=()=>{const image=new Image();image.onload=()=>{editor.image=image;editor.rotation=0;$("#editorStageHint").hidden=true;draw();};image.onerror=()=>toast("خواندن تصویر ممکن نشد.");image.src=reader.result;};reader.readAsDataURL(file);
 };
 const hideEditorHint=()=>$("#editorStageHint").hidden=true;
 $("#addStoryText").onclick=()=>{const value=$("#storyLayerText").value.trim();if(!value)return toast("اول متن روی عکس رو بنویس.");hideEditorHint();editor.textLayers.push({text:value,x:360,y:620,color:$("#storyTextColor").value,size:48});$("#storyLayerText").value="";draw();};
 $("#addStorySticker").onclick=()=>{const value=$("#storyStickerValue").value.trim()||"✨";hideEditorHint();editor.stickers.push({text:value,x:360,y:790,size:88});draw();};
 $("#toggleStoryDraw").onclick=()=>{editor.drawMode=!editor.drawMode;$("#toggleStoryDraw").classList.toggle("active",editor.drawMode);$("#storyDrawTools").hidden=!editor.drawMode;canvas.classList.toggle("drawing",editor.drawMode);toast(editor.drawMode?"حالت نقاشی روشن شد.":"حالت نقاشی خاموش شد.");};
 $("#storyFilter").onchange=event=>{editor.filter=event.target.value;draw();};
 $("#rotateStoryImage").onclick=()=>{editor.rotation=(editor.rotation+90)%360;draw();};
 $("#undoStoryEdit").onclick=()=>{if(editor.strokes.length)editor.strokes.pop();else if(editor.stickers.length)editor.stickers.pop();else if(editor.textLayers.length)editor.textLayers.pop();else if(editor.rotation)editor.rotation=0;else return toast("چیزی برای واگرد وجود نداره.");draw();};
 const pointFromEvent=event=>{const rect=canvas.getBoundingClientRect();return {x:(event.clientX-rect.left)*canvas.width/rect.width,y:(event.clientY-rect.top)*canvas.height/rect.height};};
 canvas.onpointerdown=event=>{
  const point=pointFromEvent(event);canvas.setPointerCapture(event.pointerId);
  if(editor.drawMode){hideEditorHint();editor.activeStroke={color:$("#storyDrawColor").value,width:Number($("#storyDrawWidth").value),points:[point]};editor.strokes.push(editor.activeStroke);}
  else{
   const layers=[...editor.stickers.map(x=>({kind:"sticker",item:x})),...editor.textLayers.map(x=>({kind:"text",item:x}))].reverse();
   const found=layers.find(layer=>Math.abs(layer.item.x-point.x)<180&&Math.abs(layer.item.y-point.y)<100);
   editor.dragTarget=found||null;
   if(editor.dragTarget){editor.dragOffset={x:point.x-editor.dragTarget.item.x,y:point.y-editor.dragTarget.item.y};}
  }
  draw();
 };
 canvas.onpointermove=event=>{
  if(!editor.activeStroke&&!editor.dragTarget)return;
  const point=pointFromEvent(event);
  if(editor.activeStroke)editor.activeStroke.points.push(point);
  else{editor.dragTarget.item.x=point.x-editor.dragOffset.x;editor.dragTarget.item.y=point.y-editor.dragOffset.y;}
  draw();
 };
 const endCanvasPointer=()=>{editor.activeStroke=null;editor.dragTarget=null;};
 canvas.onpointerup=endCanvasPointer;canvas.onpointercancel=endCanvasPointer;canvas.onlostpointercapture=endCanvasPointer;
 $("#publishStory").onclick=async()=>{
  const caption=$("#storyCaption").value.trim();
  const hasArtwork=!!editor.image||editor.textLayers.length>0||editor.stickers.length>0||editor.strokes.length>0;
  if(!caption&&!hasArtwork)return toast("یک عکس، متن یا استیکر اضافه کن.");
  const button=$("#publishStory");button.disabled=true;button.textContent="در حال آماده‌سازی...";
  try{
   let imageUrl="";
   if(hasArtwork){
    const blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error("ساخت تصویر خروجی ممکن نشد.")),"image/jpeg",.86));
    if(blob.size>3*1024*1024)throw new Error("حجم تصویر ویرایش‌شده هنوز بیشتر از ۳ مگابایت است.");
    const dataUrl=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error("خواندن تصویر خروجی ناموفق بود."));reader.readAsDataURL(blob);});
    const uploaded=await api("/api/media",{method:"POST",body:JSON.stringify({dataUrl})});imageUrl=uploaded.url;
   }
   state.stories.push({id:"s"+Date.now()+"_"+Math.random().toString(36).slice(2,7),user:"me",text:caption,image:imageUrl,time:Date.now(),likes:0,liked:false,comments:[]});
   save();closeModal();storyEditor=null;renderStories();toast("استوری منتشر شد!");
  }catch(error){toast(error.message||"انتشار استوری انجام نشد.");button.disabled=false;button.textContent="انتشار استوری ↗";}
 };
}
document.getElementById("addStoryBtn").onclick=addStory;
function drawStoryEditorCanvas(canvas,editor){
 const ctx=canvas.getContext("2d"),width=canvas.width,height=canvas.height;
 ctx.clearRect(0,0,width,height);
 const gradient=ctx.createLinearGradient(0,0,width,height);gradient.addColorStop(0,"#4a3e79");gradient.addColorStop(.55,"#1b3146");gradient.addColorStop(1,"#10131f");ctx.fillStyle=gradient;ctx.fillRect(0,0,width,height);
 if(editor.image){
  const image=editor.image,rotated=editor.rotation%180!==0;
  const availableWidth=rotated?height:width,availableHeight=rotated?width:height;
  const scale=Math.min(availableWidth/image.width,availableHeight/image.height);
  ctx.save();ctx.translate(width/2,height/2);ctx.rotate(editor.rotation*Math.PI/180);ctx.filter=editor.filter;
  ctx.drawImage(image,-image.width*scale/2,-image.height*scale/2,image.width*scale,image.height*scale);ctx.restore();ctx.filter="none";
 }
 for(const stroke of editor.strokes){if(!stroke.points.length)continue;ctx.save();ctx.strokeStyle=stroke.color;ctx.lineWidth=stroke.width;ctx.lineCap="round";ctx.lineJoin="round";ctx.beginPath();ctx.moveTo(stroke.points[0].x,stroke.points[0].y);for(const point of stroke.points.slice(1))ctx.lineTo(point.x,point.y);ctx.stroke();ctx.restore();}
 for(const layer of editor.textLayers){ctx.save();ctx.font=`700 ${layer.size}px Vazirmatn, sans-serif`;ctx.textAlign="center";ctx.textBaseline="middle";ctx.shadowColor="#000a";ctx.shadowBlur=12;ctx.fillStyle=layer.color;wrapCanvasText(ctx,layer.text,layer.x,layer.y,620,layer.size*1.35);ctx.restore();}
 for(const sticker of editor.stickers){ctx.save();ctx.font=`${sticker.size}px sans-serif`;ctx.textAlign="center";ctx.textBaseline="middle";ctx.shadowColor="#0008";ctx.shadowBlur=10;ctx.fillText(sticker.text,sticker.x,sticker.y);ctx.restore();}
}
function wrapCanvasText(ctx,text,x,y,maxWidth,lineHeight){
 const words=String(text).split(/\s+/);let line="",lines=[];
 for(const word of words){const test=line?line+" "+word:word;if(ctx.measureText(test).width>maxWidth&&line){lines.push(line);line=word;}else line=test;}
 if(line)lines.push(line);const start=y-(lines.length-1)*lineHeight/2;lines.forEach((value,index)=>ctx.fillText(value,x,start+index*lineHeight));
}
function isStoryViewerOpen(){return !$("#storyViewer").hidden;}
function openStory(id){const story=state.stories.find(item=>item.id===id);if(story)openStoryGroup(story.user,id);}
function openStoryGroup(userId,startStoryId=""){
 const group=getStoryGroups().find(item=>item.userId===String(userId));if(!group)return;
 storyViewerUserId=group.userId;storyViewerIndex=Math.max(0,group.stories.findIndex(item=>item.id===startStoryId));
 storyCommentsOpen=false;storyRemainingMs=STORY_DURATION_MS;storyPaused=false;
 $("#storyViewer").hidden=false;document.body.classList.add("story-open");renderStoryViewer(true);
}
function currentViewerStories(){return getStoryGroups().find(group=>group.userId===storyViewerUserId)?.stories||[];}
function renderStoryViewer(restartTimer=false){
 const root=$("#storyViewer");if(root.hidden)return;
 const stories=currentViewerStories();
 if(!stories.length){closeStoryViewer();return;}
 storyViewerIndex=Math.min(storyViewerIndex,stories.length-1);
 const story=stories[storyViewerIndex],user=userById(story.user),comments=story.comments||[];
 const progress=stories.map((item,index)=>`<span class="story-progress-segment"><i data-story-progress="${index}" style="width:${index<storyViewerIndex?"100%":index===storyViewerIndex?"0%":"0%"}"></i></span>`).join("");
 root.innerHTML=`<div class="story-viewer-shell">
  <div class="story-viewer-progress">${progress}</div>
  <header class="story-viewer-header"><div class="story-viewer-user">${avatarHTML(user)}<div><b>${escapeHTML(user.name)} ${user.verified?'<span class="verified-badge">✓</span>':''}</b><small>${timeAgo(story.time)}</small></div></div><div class="story-viewer-header-actions">${story.user!=='me'?'<button class="story-viewer-report" id="reportStoryBtn" type="button">گزارش</button>':''}<button class="story-viewer-close" id="closeStoryViewer" type="button" aria-label="بستن">×</button></div></header>
  <div class="story-viewer-content" id="storyViewerContent">${story.image?`<img src="${escapeHTML(story.image)}" alt="استوری ${escapeHTML(user.name)}">`:""}${story.text?`<div class="story-viewer-caption">${escapeHTML(story.text)}</div>`:""}<button class="story-tap-zone previous" id="storyPrevious" type="button" aria-label="استوری قبلی"></button><button class="story-tap-zone next" id="storyNext" type="button" aria-label="استوری بعدی"></button></div>
  <footer class="story-viewer-actions"><button class="story-viewer-like ${story.liked?"liked":""}" id="storyViewerLike" type="button">${story.liked?"♥":"♡"} <span>${faNum(story.likes||0)}</span></button><button class="story-viewer-comment-button" id="openStoryComments" type="button">▢ <span>${faNum(comments.length)} نظر</span></button><span class="story-viewer-expiry">استوری ۲۴ ساعته</span></footer>
  <section class="story-comment-drawer" id="storyCommentDrawer" ${storyCommentsOpen?"":"hidden"}><div class="story-comment-drawer-head"><b>نظرها (${faNum(comments.length)})</b><button type="button" id="closeStoryComments">×</button></div><div class="story-comment-list">${comments.length?comments.map(comment=>`<div class="story-comment-item"><b>${escapeHTML(comment.name||"کاربر")}</b><p>${escapeHTML(comment.text)}</p></div>`).join(""):`<p class="muted small">هنوز نظری ثبت نشده؛ اولین نفر باش!</p>`}</div><form id="storyViewerCommentForm" class="story-viewer-comment-form"><input name="comment" maxlength="180" placeholder="نظرت رو بنویس..." required><button type="submit">ارسال</button></form></section>
 </div>`;
 $("#closeStoryViewer").onclick=closeStoryViewer;
 $("#storyPrevious").onclick=()=>handleStoryTap(-1);
 $("#storyNext").onclick=()=>handleStoryTap(1);
 $("#reportStoryBtn")?.addEventListener("click",()=>openReportForm("story",story.id));
 const content=$("#storyViewerContent");
 content.addEventListener("pointerdown",()=>{storyPressStartedAt=Date.now();suppressStoryTap=false;pauseStoryTimer();});
 $("#storyViewerLike").onclick=()=>{story.liked=!story.liked;story.likes=Math.max(0,(Number(story.likes)||0)+(story.liked?1:-1));save();renderStoryViewer(false);};
 $("#openStoryComments").onclick=()=>{storyCommentsOpen=!storyCommentsOpen;if(storyCommentsOpen)pauseStoryTimer();else resumeStoryTimer();renderStoryViewer(false);};
 $("#closeStoryComments")?.addEventListener("click",()=>{storyCommentsOpen=false;renderStoryViewer(false);resumeStoryTimer();});
 $("#storyViewerCommentForm")?.addEventListener("submit",event=>{event.preventDefault();const value=new FormData(event.currentTarget).get("comment").trim();if(!value)return;story.comments=story.comments||[];story.comments.push({id:"sc"+Date.now()+Math.random().toString(36).slice(2,6),authorId:"me",name:state.profile.name,text:value,time:Date.now()});save();storyCommentsOpen=true;renderStoryViewer(false);$("#storyViewerCommentForm input")?.focus();});
 if(restartTimer)startStoryTimer();else updateStoryProgress();
}
function startStoryTimer(){clearStoryTimers();storyRemainingMs=STORY_DURATION_MS;storyStartedAt=Date.now();storyPaused=false;updateStoryProgress();storyProgressTimer=setInterval(()=>{const elapsed=Date.now()-storyStartedAt;updateStoryProgress();if(elapsed>=storyRemainingMs)moveStory(1);},80);}
function clearStoryTimers(){if(storyTimer)clearTimeout(storyTimer);if(storyProgressTimer)clearInterval(storyProgressTimer);storyTimer=null;storyProgressTimer=null;}
function updateStoryProgress(){const elapsed=storyPaused?0:Date.now()-storyStartedAt;const percent=Math.min(100,((STORY_DURATION_MS-storyRemainingMs)+elapsed)/STORY_DURATION_MS*100);const bars=$$("[data-story-progress]");bars.forEach((bar,index)=>{bar.style.width=index<storyViewerIndex?"100%":index===storyViewerIndex?`${percent}%`:"0%";});}
function pauseStoryTimer(){if(storyPaused||!storyProgressTimer)return;storyRemainingMs=Math.max(0,storyRemainingMs-(Date.now()-storyStartedAt));storyPaused=true;clearStoryTimers();updateStoryProgress();}
function resumeStoryTimer(){if(!storyPaused||storyCommentsOpen||!isStoryViewerOpen())return;storyPaused=false;storyStartedAt=Date.now();storyProgressTimer=setInterval(()=>{const elapsed=Date.now()-storyStartedAt;const percent=Math.min(100,((STORY_DURATION_MS-storyRemainingMs)+elapsed)/STORY_DURATION_MS*100);const bar=$(`[data-story-progress="${storyViewerIndex}"]`);if(bar)bar.style.width=`${percent}%`;if(elapsed>=storyRemainingMs)moveStory(1);},80);}
function handleStoryTap(direction){
 if(suppressStoryTap){suppressStoryTap=false;return;}
 moveStory(direction);
}
function moveStory(direction){
 const groups=getStoryGroups();let groupIndex=groups.findIndex(group=>group.userId===storyViewerUserId);if(groupIndex<0)return closeStoryViewer();
 const stories=groups[groupIndex].stories;
 if(direction>0){if(storyViewerIndex<stories.length-1)storyViewerIndex++;else{groupIndex++;if(groupIndex>=groups.length)return closeStoryViewer();storyViewerUserId=groups[groupIndex].userId;storyViewerIndex=0;}}
 else{if(storyViewerIndex>0)storyViewerIndex--;else{groupIndex--;if(groupIndex<0)return closeStoryViewer();storyViewerUserId=groups[groupIndex].userId;storyViewerIndex=groups[groupIndex].stories.length-1;}}
 storyCommentsOpen=false;renderStoryViewer(true);
}
function closeStoryViewer(){clearStoryTimers();storyViewerUserId=null;storyViewerIndex=0;storyPaused=false;storyPressStartedAt=0;suppressStoryTap=false;$("#storyViewer").hidden=true;$("#storyViewer").innerHTML="";document.body.classList.remove("story-open");}
document.addEventListener("pointerup",()=>{if(!storyPressStartedAt)return;suppressStoryTap=Date.now()-storyPressStartedAt>=450;storyPressStartedAt=0;resumeStoryTimer();},true);
document.addEventListener("pointercancel",()=>{if(!storyPressStartedAt)return;storyPressStartedAt=0;suppressStoryTap=false;resumeStoryTimer();},true);
document.addEventListener("keydown",event=>{if(!isStoryViewerOpen())return;if(["INPUT","TEXTAREA"].includes(document.activeElement?.tagName))return;if(event.key==="Escape"){closeStoryViewer();}else if(event.key==="ArrowRight"){moveStory(1);}else if(event.key==="ArrowLeft"){moveStory(-1);}});
document.addEventListener("visibilitychange",()=>{if(document.hidden)pauseStoryTimer();else resumeStoryTimer();});

const themes={purple:{accent:"#9b8cff",accent2:"#6c5ce7",glow:"#29234d"},blue:{accent:"#65baff",accent2:"#347de0",glow:"#172d4d"},green:{accent:"#63d9a5",accent2:"#249b70",glow:"#173d35"},pink:{accent:"#ff91c8",accent2:"#d94e9b",glow:"#48213d"},orange:{accent:"#ffb36b",accent2:"#e47b35",glow:"#482d1b"},red:{accent:"#ff7888",accent2:"#d94a63",glow:"#451e2b"}};
function applyTheme(){const t=themes[state.theme]||themes.purple;const root=document.documentElement;root.style.setProperty("--accent",t.accent);root.style.setProperty("--accent2",t.accent2);root.style.setProperty("--glow",t.glow);document.querySelector('meta[name="theme-color"]')?.setAttribute("content",t.glow);}
function renderThemePicker(){const host=document.getElementById("themePicker");if(!host)return;const names={purple:"بنفش",blue:"آبی",green:"سبز",pink:"صورتی",orange:"نارنجی",red:"قرمز"};host.innerHTML=Object.entries(themes).map(([key,t])=>`<button class="theme-swatch ${state.theme===key?"selected":""}" data-theme="${key}" style="--swatch:${t.accent}" aria-label="تم ${names[key]}" title="${names[key]}"><span></span><small>${names[key]}</small></button>`).join("");host.querySelectorAll("[data-theme]").forEach(btn=>btn.onclick=()=>{state.theme=btn.dataset.theme;save();applyTheme();renderThemePicker();toast("رنگ تم تغییر کرد.");});}
document.getElementById("editProfileBtn").onclick=()=>{const p=state.profile,isOwner=currentUser?.role==="owner";openModal(`<h2>ویرایش پروفایل</h2><p>اطلاعات نمایشی حسابت رو تغییر بده.</p><div class="field"><label>نام نمایشی</label><input id="editName" maxlength="30" value="${escapeHTML(p.name)}" ${isOwner?"readonly":""}></div><div class="field"><label>شناسه (بدون @)</label><input id="editHandle" maxlength="24" pattern="[a-zA-Z0-9_]{3,24}" value="${escapeHTML(p.handle)}" ${isOwner?"readonly":""}></div>${isOwner?'<p class="muted tiny-note">نام BMP و شناسه @behradmplayer برای حساب Owner ثابت هستند.</p>':""}<div class="field"><label>درباره من</label><textarea id="editBio" rows="3" maxlength="120">${escapeHTML(p.bio)}</textarea></div><div class="field"><label>عکس پروفایل (اختیاری)</label><input id="editAvatar" type="file" accept="image/*"></div><div class="modal-actions"><button class="primary-btn" id="saveProfile">ذخیره تغییرات</button><button class="secondary-btn" id="cancelProfile">انصراف</button></div>`);let newAvatar=p.avatar;document.getElementById("editAvatar").onchange=e=>readImage(e.target.files[0],src=>newAvatar=src);document.getElementById("cancelProfile").onclick=closeModal;document.getElementById("saveProfile").onclick=()=>{const name=isOwner?"BMP":document.getElementById("editName").value.trim(),handle=isOwner?"behradmplayer":document.getElementById("editHandle").value.trim().replace(/\s/g,""),bio=document.getElementById("editBio").value.trim();if(!name||! /^[a-z0-9_]{3,24}$/i.test(handle)){toast("نام لازم است و شناسه باید ۳ تا ۲۴ حرف انگلیسی، عدد یا _ باشد.");return;}state.profile={...p,name,handle,bio,avatar:newAvatar};save();closeModal();renderAll();toast("پروفایل به‌روزرسانی شد.");};};
document.getElementById("logoutBtn").onclick=()=>{openModal(`<h2>خروج از حساب</h2><p>از POSTER خارج می‌شی. پست‌ها و استوری‌های ذخیره‌شده روی سرور باقی می‌مونن.</p><div class="modal-actions"><button class="primary-btn" id="confirmLogout">خروج</button><button class="secondary-btn" id="cancelLogout">انصراف</button></div>`);document.getElementById("cancelLogout").onclick=closeModal;document.getElementById("confirmLogout").onclick=async()=>{try{await api("/api/auth/logout",{method:"POST",body:"{}"});}catch{}currentUser=null;authRequired=true;if(onlinePollTimer)clearInterval(onlinePollTimer);window.disconnectRoomsSocket?.();if(dmSocket){dmSocket.disconnect();dmSocket=null;}activeDM=null;activeDMMessages=[];state={profile:{...demo.profile},users:[],posts:[],stories:[],theme:state.theme,session:false};authModal("login");};};
// ---- Explore ----
let explorePosts = [];
async function loadExplore(reset = false) {
  const feed = document.getElementById("exploreFeed");
  if (!feed || !currentUser) return;
  if (reset) { explorePage = 1; explorePosts = []; feed.innerHTML = '<div class="empty-state">در حال دریافت پست‌ها...</div>'; }
  const query = document.getElementById("exploreSearch")?.value?.trim() || "";
  try {
    const data = await api(`/api/explore/posts?q=${encodeURIComponent(query)}&sort=${exploreSort}&page=${explorePage}`);
    explorePosts = reset ? data.posts : [...explorePosts, ...data.posts];
    exploreHasMore = !!data.hasMore;
    document.getElementById("exploreHint").textContent = query ? `${faNum(explorePosts.length)} نتیجه` : (exploreSort === "popular" ? "پست‌های محبوب" : "پست‌های جدید");
    document.getElementById("exploreMore").hidden = !exploreHasMore;
    renderExploreFeed();
  } catch (error) { feed.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`; }
}
function renderExploreFeed() {
  const host = document.getElementById("exploreFeed");
  if (!host) return;
  host.innerHTML = explorePosts.length ? explorePosts.map(post => `<article class="content-card post-card explore-post" data-explore-post="${escapeHTML(post.id)}">
    <div class="post-top">${avatarHTML(post.user)}<div class="post-author"><strong>${escapeHTML(post.user.name)} ${post.user.verified?'<span class="verified-badge">✓</span>':''}</strong><span>@${escapeHTML(post.user.handle)} · ${timeAgo(post.time)}</span></div></div>
    ${post.text?`<div class="post-body">${escapeHTML(post.text)}</div>`:""}${post.image?`<img class="post-image" src="${escapeHTML(post.image)}" alt="تصویر پست">`:""}
    <div class="post-actions"><button class="action-btn ${post.myReaction==="like"?"active":""}" data-explore-react="like">♡ پسندیدم <span>${faNum(post.reactions?.like||0)}</span></button><button class="action-btn ${post.myReaction==="fire"?"active":""}" data-explore-react="fire">🔥 <span>${faNum(post.reactions?.fire||0)}</span></button><button class="action-btn ${post.myReaction==="clap"?"active":""}" data-explore-react="clap">👏 <span>${faNum(post.reactions?.clap||0)}</span></button><button class="action-btn" data-explore-comments>↩ نظرها (${faNum(post.comments)})</button><button class="action-btn report-post-btn" data-explore-report>گزارش</button></div>
    <div class="explore-comments" hidden><div class="explore-comment-list"></div><form class="comment-form explore-comment-form"><input name="comment" maxlength="240" placeholder="نظرت رو بنویس..." required><button>ارسال</button></form></div>
  </article>`).join("") : '<div class="empty-state">پستی با این مشخصات پیدا نشد.</div>';
  host.querySelectorAll(".explore-post").forEach(card => {
    const post = explorePosts.find(item => item.id === card.dataset.explorePost);
    card.querySelectorAll("[data-explore-react]").forEach(button => button.onclick = async () => {
      const next = post.myReaction === button.dataset.exploreReact ? "" : button.dataset.exploreReact;
      try { const result = await api(`/api/posts/${encodeURIComponent(post.id)}/reaction`, { method: "POST", body: JSON.stringify({ reaction: next }) }); post.myReaction = result.myReaction; post.reactions = result.reactions; renderExploreFeed(); }
      catch (error) { toast(error.message); }
    });
    card.querySelector("[data-explore-report]").onclick = () => openReportForm("post", post.id);
    card.querySelector("[data-explore-comments]").onclick = async () => {
      const section = card.querySelector(".explore-comments"); section.hidden = !section.hidden;
      if (!section.hidden && !section.dataset.loaded) {
        try { const result = await api(`/api/posts/${encodeURIComponent(post.id)}/comments`); section.querySelector(".explore-comment-list").innerHTML = result.comments.map(c => `<div class="comment"><b>${escapeHTML(c.name)}</b>${escapeHTML(c.text)}</div>`).join("") || '<p class="muted small">هنوز نظری ثبت نشده.</p>'; section.dataset.loaded = "1"; }
        catch (error) { toast(error.message); }
      }
    };
    card.querySelector(".explore-comment-form").onsubmit = async event => {
      event.preventDefault(); const input = event.currentTarget.elements.comment; const text = input.value.trim(); if (!text) return;
      try { const result = await api(`/api/posts/${encodeURIComponent(post.id)}/comments`, { method: "POST", body: JSON.stringify({ text }) }); const list = card.querySelector(".explore-comment-list"); const empty = list.querySelector("p"); if (empty) empty.remove(); list.insertAdjacentHTML("beforeend", `<div class="comment"><b>${escapeHTML(result.comment.name)}</b>${escapeHTML(result.comment.text)}</div>`); post.comments = Number(post.comments||0)+1; card.querySelector("[data-explore-comments]").textContent = `↩ نظرها (${post.comments})`; input.value = ""; }
      catch (error) { toast(error.message); }
    };
  });
}

// ---- Private text chat ----
function connectDmSocket() {
  if (!window.io || !currentUser || dmSocket?.connected) return;
  if (dmSocket) dmSocket.disconnect();
  dmSocket = window.io({ withCredentials: true, reconnection: true, reconnectionAttempts: Infinity, timeout: 15000 });
  dmSocket.on("dm:new-message", message => {
    if (activeDM?.id === message.conversationId) {
      if (!activeDMMessages.some(item => item.id === message.id)) activeDMMessages.push(message);
      renderDmConversation();
      api(`/api/dm/conversations/${encodeURIComponent(activeDM.id)}/messages`).catch(() => {});
    } else loadDmInbox();
  });
  dmSocket.on("dm:message-deleted", item => {
    if (activeDM?.id !== item.conversationId) return;
    const message = activeDMMessages.find(m => m.id === item.id); if (message) { message.text = "این پیام حذف شده است."; message.deleted = true; renderDmConversation(); }
  });
  dmSocket.on("dm:read", item => {
    if (activeDM?.id !== item.conversationId) return;
    activeDMMessages.forEach(m => { if (m.senderId === currentUser.id && m.time <= item.readAt) m.readAt = item.readAt; });
    renderDmConversation();
  });
  dmSocket.on("connect_error", () => { const status = document.getElementById("dmConnectionStatus"); if (status) status.textContent = "اتصال زنده برقرار نشد؛ ارسال با API همچنان ممکن است."; });
}
async function loadDmInbox() {
  const host = document.getElementById("dmInbox"); if (!host || !currentUser) return;
  try {
    const data = await api("/api/dm/conversations");
    host.innerHTML = data.conversations.length ? data.conversations.map(c => `<button class="dm-inbox-item ${activeDM?.id===c.id?"active":""}" data-dm-open="${escapeHTML(c.id)}"><span class="avatar">${escapeHTML((c.user.name||"?")[0])}</span><span class="dm-inbox-copy"><strong>${escapeHTML(c.user.name)} ${c.user.verified?'<span class="verified-badge">✓</span>':''}</strong><small>@${escapeHTML(c.user.handle)} · ${escapeHTML(c.lastMessage||"هنوز پیامی ارسال نشده")}</small></span>${c.unreadCount?`<b class="unread-badge">${faNum(c.unreadCount)}</b>`:""}</button>`).join("") : '<div class="empty-state">هنوز گفتگوی خصوصی نداری. از «گفت‌وگوی جدید» شروع کن.</div>';
    host.querySelectorAll("[data-dm-open]").forEach(button => button.onclick = () => openDmConversation(button.dataset.dmOpen));
  } catch (error) { host.innerHTML = `<div class="empty-state">${escapeHTML(error.message)}</div>`; }
}
async function startDmWith(username) {
  try { const result = await api("/api/dm/conversations", { method: "POST", body: JSON.stringify({ username }) }); await loadDmInbox(); await openDmConversation(result.conversation.id); }
  catch (error) { toast(error.message); }
}
function openNewDmModal() {
  openModal(`<h2 id="modalTitle">گفت‌وگوی جدید</h2><p>شناسه کاربری فرد موردنظر را وارد کن.</p><form id="newDmForm"><div class="field"><label>شناسه کاربری</label><input id="newDmUsername" maxlength="25" placeholder="مثلاً @nima" required></div><div class="modal-actions"><button class="primary-btn">شروع گفتگو</button><button class="secondary-btn" type="button" id="cancelNewDm">انصراف</button></div></form>`);
  document.getElementById("cancelNewDm").onclick = closeModal;
  document.getElementById("newDmForm").onsubmit = async event => { event.preventDefault(); const button = event.currentTarget.querySelector("button[type=submit],button:not([type])"); button.disabled = true; try { const user = document.getElementById("newDmUsername").value.trim(); closeModal(); await startDmWith(user); } catch (error) { toast(error.message); button.disabled = false; } };
}
async function openDmConversation(id) {
  try {
    const data = await api(`/api/dm/conversations/${encodeURIComponent(id)}/messages`);
    const list = await api("/api/dm/conversations");
    const row = list.conversations.find(c => c.id === id);
    if (!row) throw new Error("گفتگو در دسترس نیست.");
    activeDM = { id, user: row.user }; activeDMMessages = data.messages || [];
    document.getElementById("dmInbox").hidden = true;
    const view = document.getElementById("dmConversation"); view.hidden = false;
    renderDmConversation();
  } catch (error) { toast(error.message); }
}
function renderDmConversation() {
  const host = document.getElementById("dmConversation"); if (!host || !activeDM) return;
  host.innerHTML = `<div class="dm-chat-head"><button class="secondary-btn" id="dmBackBtn">← گفتگوها</button><div class="dm-chat-person">${avatarHTML(activeDM.user)}<div><strong>${escapeHTML(activeDM.user.name)} ${activeDM.user.verified?'<span class="verified-badge">✓</span>':''}</strong><small>@${escapeHTML(activeDM.user.handle)}</small></div></div><button class="outline-btn compact-outline" id="dmBlockBtn">مسدودسازی</button></div><div id="dmMessageList" class="dm-message-list">${activeDMMessages.length?activeDMMessages.map(m=>`<div class="dm-message ${m.senderId===currentUser.id?"mine":""}" data-dm-message="${escapeHTML(m.id)}"><p>${escapeHTML(m.text)}</p><small>${new Date(m.time).toLocaleTimeString("fa-IR",{hour:"2-digit",minute:"2-digit"})} ${m.senderId===currentUser.id?(m.readAt?"· دیده شد":"· ارسال شد"):""}</small>${m.senderId===currentUser.id&&!m.deleted?`<button data-dm-delete="${escapeHTML(m.id)}" title="حذف پیام">حذف</button>`:`<button data-dm-report="${escapeHTML(m.id)}" title="گزارش پیام">گزارش</button>`}</div>`).join(""):'<div class="empty-state">هنوز پیامی ردوبدل نشده است.</div>'}</div><form id="dmSendForm" class="dm-send-form"><input name="text" maxlength="2000" placeholder="پیام متنی بنویس..." autocomplete="off" required><button class="primary-btn">ارسال</button></form><p id="dmConnectionStatus" class="muted tiny-note">پیام‌ها فقط متنی‌اند و به‌صورت سرتاسری رمزگذاری نشده‌اند؛ طبق سیاست حریم خصوصی، Owner می‌تواند با ثبت دلیل، گفت‌وگو را برای بررسی ایمنی ببیند.</p>`;
  const list = document.getElementById("dmMessageList"); list.scrollTop = list.scrollHeight;
  document.getElementById("dmBackBtn").onclick = () => { activeDM = null; activeDMMessages = []; host.hidden = true; document.getElementById("dmInbox").hidden = false; loadDmInbox(); };
  document.getElementById("dmSendForm").onsubmit = async event => { event.preventDefault(); const input = event.currentTarget.elements.text; const text = input.value.trim(); if (!text) return; const button = event.currentTarget.querySelector("button"); button.disabled = true; try { const result = await api(`/api/dm/conversations/${encodeURIComponent(activeDM.id)}/messages`, { method: "POST", body: JSON.stringify({ text }) }); if (!activeDMMessages.some(m => m.id === result.message.id)) activeDMMessages.push(result.message); renderDmConversation(); } catch (error) { toast(error.message); } finally { button.disabled = false; document.querySelector('#dmSendForm input[name="text"]')?.focus(); } };
  document.getElementById("dmBlockBtn").onclick = async () => { if (!confirm(`حساب @${activeDM.user.handle} مسدود شود؟`)) return; try { await api(`/api/users/${encodeURIComponent(activeDM.user.id)}/block`, { method: "POST", body: "{}" }); toast("کاربر مسدود شد."); document.getElementById("dmBackBtn").click(); } catch (error) { toast(error.message); } };
  host.querySelectorAll("[data-dm-delete]").forEach(button => button.onclick = async () => { if (!confirm("این پیام برای هر دو طرف حذف شود؟")) return; try { await api(`/api/dm/messages/${encodeURIComponent(button.dataset.dmDelete)}`, { method: "DELETE" }); const m=activeDMMessages.find(x=>x.id===button.dataset.dmDelete); if(m){m.deleted=true;m.text="این پیام حذف شده است.";} renderDmConversation(); } catch (error) { toast(error.message); } });
  host.querySelectorAll("[data-dm-report]").forEach(button => button.onclick = () => openReportForm("dm_message", button.dataset.dmReport));
}
function openReportForm(targetType,targetId) {
  openModal(`<h2 id="modalTitle">گزارش محتوا</h2><p>گزارش فقط برای بررسی تیم مدیریت ثبت می‌شود.</p><form id="reportForm"><div class="field"><label>دلیل گزارش</label><textarea name="reason" minlength="5" maxlength="500" rows="3" required placeholder="توضیح بده چه مشکلی وجود دارد..."></textarea></div><div class="modal-actions"><button class="primary-btn">ارسال گزارش</button><button class="secondary-btn" type="button" id="cancelReport">انصراف</button></div></form>`);
  document.getElementById("cancelReport").onclick=closeModal;
  document.getElementById("reportForm").onsubmit=async e=>{e.preventDefault();try{await api("/api/reports",{method:"POST",body:JSON.stringify({targetType,targetId,reason:e.currentTarget.elements.reason.value})});closeModal();toast("گزارش ثبت شد.");}catch(error){toast(error.message);}};
}

// ---- Support tickets and account requests ----
async function loadSupportData() {
  if (!currentUser || !document.getElementById("supportSection")) return;
  try {
    const [tickets, requests] = await Promise.all([api("/api/support/tickets"), api("/api/requests")]);
    const ticketHost = document.getElementById("myTickets");
    ticketHost.innerHTML = tickets.tickets.length ? tickets.tickets.map(t => `<button class="ticket-row" data-open-ticket="${escapeHTML(t.id)}"><span><b>${escapeHTML(t.subject)}</b><small>${escapeHTML(t.status)} · ${new Date(t.updatedAt).toLocaleDateString("fa-IR")}</small></span><span>مشاهده ←</span></button>`).join("") : '<p class="muted small">هنوز تیکتی ثبت نکردی.</p>';
    ticketHost.querySelectorAll("[data-open-ticket]").forEach(button => button.onclick=()=>openTicket(button.dataset.openTicket));
    const requestHost = document.getElementById("myAccountRequests");
    requestHost.innerHTML = requests.requests.length ? requests.requests.slice(0,5).map(r=>`<div class="request-row"><span>${r.type==="verification"?"درخواست تیک آبی":`درخواست رتبه ${roleNames[r.role]||r.role}`}</span><b class="request-status ${r.status}">${r.status==="pending"?"در انتظار":r.status==="approved"?"تأیید شد":"رد شد"}</b></div>`).join("") : '<p class="muted tiny-note">درخواستی ثبت نشده است.</p>';
  } catch (error) { const host=document.getElementById("myTickets"); if(host)host.innerHTML=`<p class="muted small">${escapeHTML(error.message)}</p>`; }
}
function openNewTicket() {
  openModal(`<h2 id="modalTitle">ارسال تیکت پشتیبانی</h2><form id="newTicketForm"><div class="field"><label>موضوع</label><input name="subject" maxlength="100" required></div><div class="field"><label>دسته‌بندی</label><select name="category"><option value="technical">مشکل فنی</option><option value="report">گزارش تخلف</option><option value="verification">درخواست تیک آبی</option><option value="rank">درخواست رتبه</option><option value="other">سایر</option></select></div><div class="field"><label>توضیحات</label><textarea name="message" rows="4" maxlength="2000" required></textarea></div><div class="modal-actions"><button class="primary-btn">ارسال تیکت</button><button class="secondary-btn" type="button" id="cancelTicket">انصراف</button></div></form>`);
  document.getElementById("cancelTicket").onclick=closeModal;
  document.getElementById("newTicketForm").onsubmit=async e=>{e.preventDefault();const f=e.currentTarget;try{const result=await api("/api/support/tickets",{method:"POST",body:JSON.stringify({subject:f.elements.subject.value,message:f.elements.message.value,category:f.elements.category.value})});closeModal();await loadSupportData();toast("تیکت ثبت شد.");openTicket(result.id);}catch(error){toast(error.message);}};
}
async function openTicket(id) {
  try {
    const data = await api(`/api/support/tickets/${encodeURIComponent(id)}`);
    const staff = ["owner","support"].includes(currentUser.role);
    openModal(`<div class="ticket-detail"><h2 id="modalTitle">${escapeHTML(data.ticket.subject)}</h2><p class="muted small">وضعیت: ${escapeHTML(data.ticket.status)}</p><div class="ticket-thread">${data.messages.map(m=>`<div class="ticket-message ${m.isStaff?"staff":""}"><b>${escapeHTML(m.name)} ${m.isStaff?"· پشتیبانی":""}</b><p>${escapeHTML(m.text)}</p><small>${new Date(m.time).toLocaleString("fa-IR")}</small></div>`).join("")}</div>${staff?`<div class="field"><label>تغییر وضعیت</label><select id="ticketStatus"><option value="in_progress">در حال بررسی</option><option value="answered">پاسخ داده شد</option><option value="closed">بسته شد</option><option value="pending">در انتظار</option></select></div>`:""}<form id="ticketReplyForm"><div class="field"><label>پاسخ</label><textarea name="message" rows="3" maxlength="2000" required></textarea></div><div class="modal-actions"><button class="primary-btn">ارسال پاسخ</button><button class="secondary-btn" type="button" id="closeTicketView">بستن</button></div></form></div>`);
    document.getElementById("closeTicketView").onclick=closeModal;
    if(staff)document.getElementById("ticketStatus").value=data.ticket.status;
    document.getElementById("ticketReplyForm").onsubmit=async e=>{e.preventDefault();try{await api(`/api/support/tickets/${encodeURIComponent(id)}/messages`,{method:"POST",body:JSON.stringify({message:e.currentTarget.elements.message.value})});closeModal();await loadSupportData();openTicket(id);}catch(error){toast(error.message);}};
    if(staff)document.getElementById("ticketStatus").onchange=async e=>{try{await api(`/api/support/tickets/${encodeURIComponent(id)}`,{method:"PATCH",body:JSON.stringify({status:e.target.value})});toast("وضعیت تیکت به‌روزرسانی شد.");}catch(error){toast(error.message);}};
  } catch(error) { toast(error.message); }
}
function openAccountRequest(type) {
  const verification = type === "verification";
  openModal(`<h2 id="modalTitle">${verification?"درخواست تیک آبی":"درخواست رتبه مدیریتی"}</h2><p>${verification?"دلیل درخواست تأیید حساب را بنویس.":"رتبه موردنظر و دلیل درخواست را توضیح بده. تصمیم نهایی با Owner است."}</p><form id="accountRequestForm">${verification?"":`<div class="field"><label>رتبه درخواستی</label><select name="role"><option value="administrator">Administrator</option><option value="moderator">Moderator</option><option value="support">Support</option></select></div>`}<div class="field"><label>دلیل درخواست (حداقل ۲۰ نویسه)</label><textarea name="reason" minlength="20" maxlength="1000" rows="4" required></textarea></div><div class="modal-actions"><button class="primary-btn">ثبت درخواست</button><button class="secondary-btn" type="button" id="cancelAccountRequest">انصراف</button></div></form>`);
  document.getElementById("cancelAccountRequest").onclick=closeModal;
  document.getElementById("accountRequestForm").onsubmit=async e=>{e.preventDefault();const body={type,reason:e.currentTarget.elements.reason.value};if(!verification)body.role=e.currentTarget.elements.role.value;try{await api("/api/requests",{method:"POST",body:JSON.stringify(body)});closeModal();await loadSupportData();toast("درخواست برای Owner ارسال شد.");}catch(error){toast(error.message);}};
}

// ---- Role-specific admin panels ----
async function renderAdminPanel() {
  const panel = document.getElementById("adminPanel"); if(!panel)return;
  const role = currentUser?.role || "user";
  if(!staffRoles.includes(role)){panel.hidden=true;return;}
  panel.hidden=false;
  document.getElementById("adminRoleLabel").textContent=`پنل اختصاصی ${roleNames[role]||role}`;
  const allowed = role==="owner" ? [["users","کاربران"],["requests","درخواست‌ها"],["reports","گزارش‌ها"],["tickets","تیکت‌ها"],["chats","بررسی گفتگوها"],["audit","گزارش فعالیت مدیران"]] : role==="administrator" ? [["users","کاربران"],["reports","گزارش‌ها"]] : role==="moderator" ? [["reports","گزارش‌ها"]] : [["tickets","تیکت‌ها"]];
  if(!allowed.some(item=>item[0]===adminTab))adminTab=allowed[0][0];
  document.getElementById("adminTabs").innerHTML=allowed.map(([key,label])=>`<button class="admin-tab ${adminTab===key?"active":""}" data-admin-tab="${key}">${label}</button>`).join("");
  document.getElementById("adminTabs").querySelectorAll("[data-admin-tab]").forEach(button=>button.onclick=()=>{adminTab=button.dataset.adminTab;renderAdminPanel();});
  try {
    const data=await api("/api/admin/overview");
    document.getElementById("adminStats").innerHTML=[ ["کاربران",data.stats.users], ["پست‌ها",data.stats.posts], ["روم‌های فعال",data.stats.rooms], ...(data.stats.openTickets===null?[]:[["تیکت باز",data.stats.openTickets]]), ...(data.stats.openReports===null?[]:[["گزارش باز",data.stats.openReports]]), ...(data.stats.pendingRequests===null?[]:[["درخواست در انتظار",data.stats.pendingRequests]]) ].map(([label,value])=>`<div class="admin-stat"><b>${faNum(value)}</b><small>${label}</small></div>`).join("");
  } catch(error) { document.getElementById("adminStats").innerHTML=`<p class="muted small">${escapeHTML(error.message)}</p>`; }
  loadAdminTab(adminTab);
}
async function loadAdminTab(tab) {
  const host=document.getElementById("adminContent");if(!host)return;host.innerHTML='<div class="empty-state">در حال دریافت اطلاعات...</div>';
  try {
    if(tab==="users") {
      const data=await api("/api/admin/users");
      host.innerHTML=`<div class="admin-list">${data.users.map(u=>`<div class="admin-user-row"><div><b>${escapeHTML(u.name)} ${u.verified?'<span class="verified-badge">✓</span>':''}</b><small>@${escapeHTML(u.handle)} · ${roleNames[u.role]||u.role} · ${faNum(u.followers)} دنبال‌کننده</small><small>${u.banned?"مسدود":"فعال"}</small></div><div class="admin-row-actions">${u.role!=="owner"?`<button class="secondary-btn" data-user-ban="${u.id}" data-banned="${u.banned}">${u.banned?"رفع مسدودیت":"مسدودسازی"}</button>`:""}${currentUser.role==="owner"&&u.role!=="owner"?`<select data-user-role="${u.id}"><option value="user" ${u.role==="user"?"selected":""}>کاربر</option><option value="administrator" ${u.role==="administrator"?"selected":""}>Administrator</option><option value="moderator" ${u.role==="moderator"?"selected":""}>Moderator</option><option value="support" ${u.role==="support"?"selected":""}>Support</option></select>`:""}</div></div>`).join("")||'<p class="muted">کاربری پیدا نشد.</p>'}</div>`;
      host.querySelectorAll("[data-user-ban]").forEach(button=>button.onclick=async()=>{const reason=prompt("دلیل اقدام مدیریتی را بنویس:","رسیدگی به گزارش");if(reason===null)return;try{await api(`/api/admin/users/${button.dataset.userBan}/ban`,{method:"PATCH",body:JSON.stringify({banned:button.dataset.banned!=="true",reason,durationHours:button.dataset.banned!=="true"?24:0})});toast("وضعیت حساب تغییر کرد.");loadAdminTab("users");}catch(error){toast(error.message);}});
      host.querySelectorAll("[data-user-role]").forEach(select=>select.onchange=async()=>{try{await api(`/api/admin/users/${select.dataset.userRole}/role`,{method:"PATCH",body:JSON.stringify({role:select.value})});toast("رتبه کاربر به‌روزرسانی شد.");}catch(error){toast(error.message);renderAdminPanel();}});
    } else if(tab==="requests") {
      const data=await api("/api/admin/requests");host.innerHTML=data.requests.length?data.requests.map(r=>`<div class="admin-request-row"><div><b>${r.type==="verification"?"درخواست تیک آبی":`درخواست رتبه ${roleNames[r.role]||r.role}`}</b><small>@${escapeHTML(r.user.handle)} · ${escapeHTML(r.user.name)}</small><p>${escapeHTML(r.targetSummary||r.targetId)}</p><p>${escapeHTML(r.reason)}</p><small>${r.status}</small></div>${r.status==="pending"?`<div class="admin-row-actions"><button class="primary-btn" data-request-action="approve" data-request-id="${r.id}">تأیید</button><button class="secondary-btn" data-request-action="reject" data-request-id="${r.id}">رد</button></div>`:""}</div>`).join(""):'<div class="empty-state">درخواستی وجود ندارد.</div>';
      host.querySelectorAll("[data-request-action]").forEach(button=>button.onclick=async()=>{try{await api(`/api/admin/requests/${button.dataset.requestId}`,{method:"PATCH",body:JSON.stringify({decision:button.dataset.requestAction})});toast("درخواست بررسی شد.");loadAdminTab("requests");}catch(error){toast(error.message);}});
    } else if(tab==="reports") {
      const data=await api("/api/admin/reports");host.innerHTML=data.reports.length?data.reports.map(r=>`<div class="admin-request-row"><div><b>${escapeHTML(r.targetType)} · ${escapeHTML(r.targetId)}</b><small>گزارش از @${escapeHTML(r.reporter.handle)}</small><p>${escapeHTML(r.reason)}</p><small>${r.status}</small></div><div class="admin-row-actions"><button class="secondary-btn" data-report-status="reviewing" data-report-id="${r.id}">در حال بررسی</button><button class="secondary-btn" data-report-status="resolved" data-report-id="${r.id}">رسیدگی شد</button><button class="secondary-btn" data-report-status="dismissed" data-report-id="${r.id}">رد گزارش</button>${r.targetType==="post"&&["owner","administrator"].includes(currentUser.role)?`<button class="danger-btn" data-delete-post="${escapeHTML(r.targetId)}">حذف پست</button>`:""}${r.targetType==="story"&&["owner","administrator"].includes(currentUser.role)?`<button class="danger-btn" data-delete-story="${escapeHTML(r.targetId)}">حذف استوری</button>`:""}${r.targetType==="user"&&["owner","administrator","moderator"].includes(currentUser.role)?`<button class="danger-btn" data-ban-reported-user="${escapeHTML(r.targetId)}">مسدودسازی کاربر</button>`:""}</div></div>`).join(""):'<div class="empty-state">گزارش بازی وجود ندارد.</div>';
      host.querySelectorAll("[data-report-status]").forEach(button=>button.onclick=async()=>{try{await api(`/api/admin/reports/${button.dataset.reportId}`,{method:"PATCH",body:JSON.stringify({status:button.dataset.reportStatus})});loadAdminTab("reports");}catch(error){toast(error.message);}});
      host.querySelectorAll("[data-delete-post]").forEach(button=>button.onclick=async()=>{if(!confirm("این پست حذف شود؟"))return;try{await api(`/api/admin/posts/${button.dataset.deletePost}`,{method:"DELETE"});toast("پست حذف شد.");loadAdminTab("reports");}catch(error){toast(error.message);}});
      host.querySelectorAll("[data-delete-story]").forEach(button=>button.onclick=async()=>{if(!confirm("این استوری حذف شود؟"))return;try{await api(`/api/admin/stories/${button.dataset.deleteStory}`,{method:"DELETE"});toast("استوری حذف شد.");loadAdminTab("reports");}catch(error){toast(error.message);}});
      host.querySelectorAll("[data-ban-reported-user]").forEach(button=>button.onclick=async()=>{const reason=prompt("دلیل مسدودسازی کاربر گزارش‌شده را بنویس:");if(!reason||reason.trim().length<5)return toast("دلیل کافی وارد نشده است.");try{await api(`/api/admin/users/${button.dataset.banReportedUser}/ban`,{method:"PATCH",body:JSON.stringify({banned:true,reason,durationHours:24})});toast(currentUser.role==="moderator"?"کاربر برای ۲۴ ساعت محدود شد.":"کاربر مسدود شد.");loadAdminTab("reports");}catch(error){toast(error.message);}});
    } else if(tab==="tickets") {
      const data=await api("/api/support/tickets");host.innerHTML=data.tickets.map(t=>`<button class="ticket-row" data-admin-ticket="${t.id}"><span><b>${escapeHTML(t.subject)}</b><small>@${escapeHTML(t.username||currentUser.handle)} · ${escapeHTML(t.status)}</small></span><span>بازکردن ←</span></button>`).join("")||'<div class="empty-state">تیکتی وجود ندارد.</div>';
      host.querySelectorAll("[data-admin-ticket]").forEach(button=>button.onclick=()=>openTicket(button.dataset.adminTicket));
    } else if(tab==="chats") {
      const data=await api("/api/admin/dm/conversations");host.innerHTML=data.conversations.map(c=>`<div class="admin-request-row"><div><b>@${escapeHTML(c.a.username)} ↔ @${escapeHTML(c.b.username)}</b><small>${escapeHTML(c.a.name)} و ${escapeHTML(c.b.name)} · ${faNum(c.messageCount)} پیام</small></div><button class="secondary-btn" data-admin-chat="${c.id}">بررسی با ثبت دلیل</button></div>`).join("")||'<div class="empty-state">گفتگویی وجود ندارد.</div>';
      host.querySelectorAll("[data-admin-chat]").forEach(button=>button.onclick=async()=>{const reason=prompt("دلیل ضروری بررسی گفتگو را وارد کن (حداقل ۱۲ نویسه):");if(!reason||reason.trim().length<12)return toast("دلیل کافی وارد نشده است.");try{const result=await api(`/api/admin/dm/conversations/${button.dataset.adminChat}/messages?reason=${encodeURIComponent(reason)}`);openModal(`<h2 id="modalTitle">گفتگوی خصوصی · بررسی ثبت شد</h2><p class="muted small">دسترسی به این گفتگو در گزارش حسابرسی ثبت شد.</p><div class="ticket-thread">${result.messages.map(m=>`<div class="ticket-message"><b>@${escapeHTML(m.handle)} · ${escapeHTML(m.name)}</b><p>${escapeHTML(m.text)}</p><small>${new Date(m.time).toLocaleString("fa-IR")}</small></div>`).join("")||"پیامی وجود ندارد."}</div><div class="modal-actions"><button class="primary-btn" id="closeAdminChat">بستن</button></div>`);document.getElementById("closeAdminChat").onclick=closeModal;}catch(error){toast(error.message);}});
    } else if(tab==="audit") {
      const data=await api("/api/admin/audit");host.innerHTML=data.logs.map(log=>`<div class="audit-row"><b>${escapeHTML(log.action)}</b><small>${escapeHTML(log.actor)} · ${escapeHTML(log.targetType)} · ${escapeHTML(log.targetId)}</small><p>${escapeHTML(log.reason)}</p><time>${new Date(log.time).toLocaleString("fa-IR")}</time></div>`).join("")||'<div class="empty-state">رویداد مدیریتی ثبت نشده.</div>';
    }
  } catch(error) { host.innerHTML=`<div class="empty-state">${escapeHTML(error.message)}</div>`; }
}

// Wire page controls after all app components exist.
document.getElementById("newChatBtn")?.addEventListener("click", openNewDmModal);
document.getElementById("newTicketBtn")?.addEventListener("click", openNewTicket);
document.getElementById("requestVerifyBtn")?.addEventListener("click",()=>openAccountRequest("verification"));
document.getElementById("requestRoleBtn")?.addEventListener("click",()=>openAccountRequest("role"));
document.getElementById("exploreSearch")?.addEventListener("input",()=>{clearTimeout(exploreDebounce);exploreDebounce=setTimeout(()=>loadExplore(true),350);});
document.querySelectorAll("[data-explore-sort]").forEach(button=>button.addEventListener("click",()=>{exploreSort=button.dataset.exploreSort;document.querySelectorAll("[data-explore-sort]").forEach(item=>item.classList.toggle("active",item===button));loadExplore(true);}));
document.getElementById("exploreMore")?.addEventListener("click",()=>{if(!exploreHasMore)return;explorePage++;loadExplore(false);});


startOnline();