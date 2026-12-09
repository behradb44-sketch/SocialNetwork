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
    const data = await api("/api/bootstrap");
    applyBootstrap(data);
    renderStories(); renderPosts(); renderProfile(); renderUsers(); renderThemePicker();
    if (document.getElementById("roomsView").classList.contains("active")) window.refreshRooms?.();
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
    <div class="auth-brand">S</div><h2>${register ? "ساخت حساب SocialNetwork" : "ورود به SocialNetwork"}</h2>
    <p class="muted">برای دیدن پست‌ها و پیوستن به اتاق‌ها وارد حساب شو.</p>
    <form id="authForm">
      ${register ? `<div class="field"><label>نام نمایشی</label><input id="authDisplayName" maxlength="32" autocomplete="nickname" value="${escapeHTML(legacyLocalState?.profile?.name || "")}" required></div><div class="field"><label>کد دعوت</label><input id="authInviteCode" maxlength="80" autocomplete="off" required></div>` : ""}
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
    if (register) { body.displayName = document.getElementById("authDisplayName").value.trim(); body.inviteCode = document.getElementById("authInviteCode").value.trim(); }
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
function switchView(id){document.querySelectorAll(".view").forEach(v=>v.classList.toggle("active",v.id===id));document.querySelectorAll(".nav-item").forEach(b=>b.classList.toggle("active",b.dataset.view===id));renderAll();window.scrollTo({top:0,behavior:"smooth"});}
document.querySelectorAll(".nav-item").forEach(b=>b.addEventListener("click",()=>switchView(b.dataset.view)));
document.getElementById("topProfileBtn").onclick=()=>switchView("homeView");
function renderAll(){applyTheme();renderStories();renderPosts();renderProfile();renderUsers();renderThemePicker();if(document.getElementById("roomsView")?.classList.contains("active"))window.refreshRooms?.();}
function renderStories(){
 const strip=document.getElementById("storyStrip"),grid=document.getElementById("storyGrid");
 const active=state.stories.filter(s=>Date.now()-s.time<DAY);
 strip.innerHTML=`<div class="story-person" id="quickAddStory"><div class="story-ring add"><div class="avatar">＋</div></div><span>استوری تو</span></div>`+active.map(s=>{const u=userById(s.user);return `<div class="story-person" data-story="${s.id}"><div class="story-ring"><div class="avatar">${u.avatar?`<img src="${u.avatar}">`:escapeHTML(u.name[0])}</div></div><span>${escapeHTML(u.name)}</span></div>`}).join("");
 grid.innerHTML=active.length?active.map(s=>{const u=userById(s.user);return `<div class="story-tile" data-story="${s.id}">${s.image?`<img src="${s.image}">`:""}<span class="tile-time">${timeAgo(s.time)}</span><span class="tile-name">${escapeHTML(u.name)}</span></div>`}).join(""):`<div class="empty-state">هنوز استوری فعالی وجود نداره. اولین استوری رو تو منتشر کن!</div>`;
 document.querySelectorAll("[data-story]").forEach(el=>el.onclick=()=>openStory(el.dataset.story));
 document.getElementById("quickAddStory").onclick=addStory;
 document.getElementById("myStoryStat").textContent=active.filter(s=>s.user==="me").length;
}
function renderPosts(){
 const q=(document.getElementById("postSearch").value||"").trim().toLowerCase();
 const posts=[...state.posts].sort((a,b)=>b.time-a.time).filter(p=>{const u=userById(p.user);return `${p.text} ${u.name} @${u.handle}`.toLowerCase().includes(q)});
 document.getElementById("postCount").textContent=`${posts.length} پست`;
 const feed=document.getElementById("postFeed");
 feed.innerHTML=posts.length?posts.map(p=>{const u=userById(p.user);const comments=p.comments||[];return `<article class="content-card post-card" data-post="${p.id}"><div class="post-top">${avatarHTML(u)}<div class="post-author"><strong>${escapeHTML(u.name)}</strong><span>@${escapeHTML(u.handle)} · ${timeAgo(p.time)}</span></div>${p.user==="me"?'<span class="muted small">پست تو</span>':""}</div>${p.text?`<div class="post-body">${escapeHTML(p.text)}</div>`:""}${p.image?`<img class="post-image" src="${p.image}" alt="تصویر پست">`:""}<div class="post-actions"><button class="action-btn ${p.myReaction==="like"?"active":""}" data-react="like">♡ پسندیدم <span>${p.reactions?.like||0}</span></button><button class="action-btn ${p.myReaction==="fire"?"active":""}" data-react="fire">🔥 <span>${p.reactions?.fire||0}</span></button><button class="action-btn ${p.myReaction==="clap"?"active":""}" data-react="clap">👏 <span>${p.reactions?.clap||0}</span></button><button class="action-btn" data-comments>↩ پاسخ‌ها (${comments.length})</button></div><div class="comments" ${comments.length?"":"hidden"}>${comments.map(c=>`<div class="comment"><b>${escapeHTML(c.name)}</b>${escapeHTML(c.text)}</div>`).join("")}<form class="comment-form"><input name="comment" placeholder="پاسخت رو بنویس..." maxlength="240" required><button>ارسال</button></form></div></article>`}).join(""):`<div class="empty-state">${q?"پستی با این عبارت پیدا نشد.":"هنوز پستی منتشر نشده. اولین پست رو تو بساز!"}</div>`;
 feed.querySelectorAll(".post-card").forEach(card=>{const p=state.posts.find(x=>x.id===card.dataset.post);card.querySelectorAll("[data-react]").forEach(btn=>btn.onclick=()=>{const r=btn.dataset.react;p.reactions=p.reactions||{};if(p.myReaction===r){p.reactions[r]=Math.max(0,(p.reactions[r]||0)-1);p.myReaction="";}else{if(p.myReaction)p.reactions[p.myReaction]=Math.max(0,(p.reactions[p.myReaction]||0)-1);p.reactions[r]=(p.reactions[r]||0)+1;p.myReaction=r;}save();renderPosts();});card.querySelector("[data-comments]").onclick=()=>{const c=card.querySelector(".comments");c.hidden=!c.hidden;};card.querySelector(".comment-form").onsubmit=e=>{e.preventDefault();const val=new FormData(e.target).get("comment").trim();if(!val)return;p.comments.push({id:"c"+Date.now()+Math.random().toString(36).slice(2,6),authorId:"me",name:state.profile.name,text:val,time:Date.now()});save();renderPosts();};});
 document.getElementById("myPostStat").textContent=state.posts.filter(p=>p.user==="me").length;
}
function renderProfile(){const p=state.profile;document.getElementById("profileName").textContent=p.name;document.getElementById("profileHandle").textContent="@"+p.handle;document.getElementById("profileBio").textContent=p.bio;document.getElementById("composerName").textContent=p.name;["profileAvatar","composerAvatar"].forEach(id=>{const el=document.getElementById(id);el.innerHTML=p.avatar?`<img src="${p.avatar}" alt="">`:escapeHTML(p.name[0]||"؟");});}
function renderUsers(){const q=(document.getElementById("userSearch").value||"").toLowerCase().replace("@","");const users=state.users.filter(u=>(u.name+" "+u.handle).toLowerCase().includes(q));document.getElementById("userResults").innerHTML=users.length?users.map(u=>`<div class="user-row">${avatarHTML(u)}<div class="user-bio"><strong>${escapeHTML(u.name)}</strong><span>@${escapeHTML(u.handle)} · ${escapeHTML(u.bio)}</span></div><button class="follow-btn" data-follow="${u.id}">${u.following?"دنبال می‌کنی":"دنبال کردن"}</button></div>`).join(""):`<div class="empty-state">کاربری پیدا نشد.</div>`;document.querySelectorAll("[data-follow]").forEach(b=>b.onclick=()=>{const u=userById(b.dataset.follow);u.following=!u.following;save();renderUsers();toast(u.following?"به فهرست دنبال‌شوندگان اضافه شد":"از فهرست دنبال‌شوندگان حذف شد");});}
document.getElementById("postSearch").addEventListener("input",renderPosts);
document.getElementById("userSearch").addEventListener("input",renderUsers);
async function readImage(file,callback){if(!file)return;if(!file.type.startsWith("image/")){toast("لطفاً یک فایل تصویری انتخاب کن.");return;}if(file.size>3*1024*1024){toast("حجم عکس باید کمتر از ۳ مگابایت باشه.");return;}const reader=new FileReader();reader.onload=async()=>{try{const result=await api("/api/media",{method:"POST",body:JSON.stringify({dataUrl:reader.result})});callback(result.url);}catch(error){toast(error.message||"آپلود عکس انجام نشد.");}};reader.readAsDataURL(file);}
document.getElementById("postImageInput").onchange=e=>readImage(e.target.files[0],src=>{pendingPostImage=src;document.getElementById("postImagePreview").src=src;document.getElementById("postImagePreviewWrap").hidden=false;document.getElementById("postImageName").textContent="عکس آماده‌ی انتشاره";});
document.getElementById("removePostImage").onclick=()=>{pendingPostImage="";document.getElementById("postImagePreviewWrap").hidden=true;document.getElementById("postImageInput").value="";};
document.getElementById("publishPostBtn").onclick=()=>{const text=document.getElementById("postText").value.trim();if(!text&&!pendingPostImage){toast("اول یک متن یا عکس اضافه کن.");return;}state.posts.push({id:"p"+Date.now()+"_"+Math.random().toString(36).slice(2,7),user:"me",text,image:pendingPostImage,time:Date.now(),reactions:{like:0,fire:0,clap:0},myReaction:"",comments:[]});save();document.getElementById("postText").value="";pendingPostImage="";document.getElementById("postImagePreviewWrap").hidden=true;document.getElementById("postImageInput").value="";document.getElementById("postImageName").textContent="فقط متن هم می‌تونی منتشر کنی";renderPosts();toast("پستت منتشر شد!");};
function openModal(content){document.getElementById("modalContent").innerHTML=content;document.getElementById("modalBackdrop").hidden=false;}
function closeModal(){if(authRequired&&!currentUser){toast("برای استفاده از برنامه ابتدا وارد حساب شو.");return;}document.getElementById("modalBackdrop").hidden=true;}
document.getElementById("modalClose").onclick=closeModal;document.getElementById("modalBackdrop").onclick=e=>{if(e.target.id==="modalBackdrop")closeModal();};
function addStory(){openModal(`<h2 id="modalTitle">استوری جدید</h2><p>یک عکس یا یک جمله کوتاه برای ۲۴ ساعت منتشر کن.</p><div class="field"><label>متن استوری</label><textarea id="storyText" rows="3" maxlength="180" placeholder="الان مشغول چه کاری هستی؟"></textarea></div><div class="field"><label>عکس (اختیاری)</label><input id="storyFile" type="file" accept="image/*"></div><div class="modal-actions"><button class="primary-btn" id="saveStory">انتشار استوری</button><button class="secondary-btn" id="cancelStory">انصراف</button></div>`);pendingStoryImage="";document.getElementById("storyFile").onchange=e=>readImage(e.target.files[0],src=>pendingStoryImage=src);document.getElementById("cancelStory").onclick=closeModal;document.getElementById("saveStory").onclick=()=>{const text=document.getElementById("storyText").value.trim();if(!text&&!pendingStoryImage){toast("متن یا عکس لازم داری.");return;}state.stories.push({id:"s"+Date.now()+"_"+Math.random().toString(36).slice(2,7),user:"me",text,image:pendingStoryImage,time:Date.now(),likes:0,liked:false,comments:[]});save();closeModal();renderStories();toast("استوری تا ۲۴ ساعت نمایش داده می‌شه.");};}
document.getElementById("addStoryBtn").onclick=addStory;
function openStory(id){
 const s=state.stories.find(x=>x.id===id);if(!s)return;
 s.likes=s.likes||0;s.comments=s.comments||[];
 const u=userById(s.user);
 const draw=()=>{
  openModal(`<h2>${escapeHTML(u.name)} <span class="muted small">· ${timeAgo(s.time)}</span></h2><div class="story-viewer">${s.image?`<img src="${s.image}" alt="استوری">`:""}<p>${escapeHTML(s.text||"")}</p></div><div class="story-social"><button class="action-btn story-like ${s.liked?"active":""}" id="storyLike">${s.liked?"♥":"♡"} لایک <span>${s.likes}</span></button><span class="muted small">${s.comments.length} نظر</span></div><div class="story-comments">${s.comments.length?s.comments.map(c=>`<div class="comment"><b>${escapeHTML(c.name)}</b>${escapeHTML(c.text)}</div>`).join(""):'<p class="muted small">هنوز نظری ثبت نشده؛ اولین نفر باش!</p>'}<form class="comment-form" id="storyCommentForm"><input name="comment" maxlength="180" placeholder="نظرت رو بنویس..." required><button>ارسال</button></form></div><p class="muted small story-expiry">این استوری پس از ۲۴ ساعت منقضی می‌شه.</p><div class="modal-actions"><button class="secondary-btn" id="storyDone">بستن</button></div>`);
  document.getElementById("storyLike").onclick=()=>{s.liked=!s.liked;s.likes=Math.max(0,s.likes+(s.liked?1:-1));save();draw();};
  document.getElementById("storyCommentForm").onsubmit=e=>{e.preventDefault();const value=new FormData(e.target).get("comment").trim();if(!value)return;s.comments.push({id:"sc"+Date.now()+Math.random().toString(36).slice(2,6),authorId:"me",name:state.profile.name,text:value,time:Date.now()});save();draw();};
  document.getElementById("storyDone").onclick=closeModal;
 };
 draw();
}
const themes={purple:{accent:"#9b8cff",accent2:"#6c5ce7",glow:"#29234d"},blue:{accent:"#65baff",accent2:"#347de0",glow:"#172d4d"},green:{accent:"#63d9a5",accent2:"#249b70",glow:"#173d35"},pink:{accent:"#ff91c8",accent2:"#d94e9b",glow:"#48213d"},orange:{accent:"#ffb36b",accent2:"#e47b35",glow:"#482d1b"},red:{accent:"#ff7888",accent2:"#d94a63",glow:"#451e2b"}};
function applyTheme(){const t=themes[state.theme]||themes.purple;const root=document.documentElement;root.style.setProperty("--accent",t.accent);root.style.setProperty("--accent2",t.accent2);root.style.setProperty("--glow",t.glow);document.querySelector('meta[name="theme-color"]')?.setAttribute("content",t.glow);}
function renderThemePicker(){const host=document.getElementById("themePicker");if(!host)return;const names={purple:"بنفش",blue:"آبی",green:"سبز",pink:"صورتی",orange:"نارنجی",red:"قرمز"};host.innerHTML=Object.entries(themes).map(([key,t])=>`<button class="theme-swatch ${state.theme===key?"selected":""}" data-theme="${key}" style="--swatch:${t.accent}" aria-label="تم ${names[key]}" title="${names[key]}"><span></span><small>${names[key]}</small></button>`).join("");host.querySelectorAll("[data-theme]").forEach(btn=>btn.onclick=()=>{state.theme=btn.dataset.theme;save();applyTheme();renderThemePicker();toast("رنگ تم تغییر کرد.");});}
document.getElementById("editProfileBtn").onclick=()=>{const p=state.profile;openModal(`<h2>ویرایش پروفایل</h2><p>اطلاعات نمایشی حسابت رو تغییر بده.</p><div class="field"><label>نام نمایشی</label><input id="editName" maxlength="30" value="${escapeHTML(p.name)}"></div><div class="field"><label>شناسه (بدون @)</label><input id="editHandle" maxlength="24" pattern="[a-zA-Z0-9_]{3,24}" value="${escapeHTML(p.handle)}"></div><div class="field"><label>درباره من</label><textarea id="editBio" rows="3" maxlength="120">${escapeHTML(p.bio)}</textarea></div><div class="field"><label>عکس پروفایل (اختیاری)</label><input id="editAvatar" type="file" accept="image/*"></div><div class="modal-actions"><button class="primary-btn" id="saveProfile">ذخیره تغییرات</button><button class="secondary-btn" id="cancelProfile">انصراف</button></div>`);let newAvatar=p.avatar;document.getElementById("editAvatar").onchange=e=>readImage(e.target.files[0],src=>newAvatar=src);document.getElementById("cancelProfile").onclick=closeModal;document.getElementById("saveProfile").onclick=()=>{const name=document.getElementById("editName").value.trim(),handle=document.getElementById("editHandle").value.trim().replace(/\s/g,""),bio=document.getElementById("editBio").value.trim();if(!name||! /^[a-z0-9_]{3,24}$/i.test(handle)){toast("نام لازم است و شناسه باید ۳ تا ۲۴ حرف انگلیسی، عدد یا _ باشد.");return;}state.profile={...p,name,handle,bio,avatar:newAvatar};save();closeModal();renderAll();toast("پروفایل به‌روزرسانی شد.");};};
document.getElementById("logoutBtn").onclick=()=>{openModal(`<h2>خروج از حساب</h2><p>از SocialNetwork خارج می‌شی. پست‌ها و استوری‌های ذخیره‌شده روی سرور باقی می‌مونن.</p><div class="modal-actions"><button class="primary-btn" id="confirmLogout">خروج</button><button class="secondary-btn" id="cancelLogout">انصراف</button></div>`);document.getElementById("cancelLogout").onclick=closeModal;document.getElementById("confirmLogout").onclick=async()=>{try{await api("/api/auth/logout",{method:"POST",body:"{}"});}catch{}currentUser=null;authRequired=true;if(onlinePollTimer)clearInterval(onlinePollTimer);window.disconnectRoomsSocket?.();state={profile:{...demo.profile},users:[],posts:[],stories:[],theme:state.theme,session:false};authModal("login");};};
startOnline();